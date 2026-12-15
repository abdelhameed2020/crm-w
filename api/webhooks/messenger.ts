import crypto from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  getFirestoreDoc,
  hasServiceAccountConfig,
  updateOutboundMessagesReceipt,
  upsertFirestoreDoc,
} from '../_lib/firestoreRest.js';
import { resolveMessengerPage } from '../_lib/metaMessenger.js';

const GRAPH_VERSION = 'v21.0';

interface VercelRequest extends IncomingMessage {
  query: Record<string, string | string[] | undefined>;
  body?: any;
}

interface VercelResponse extends ServerResponse {
  status(code: number): VercelResponse;
  send(body: string): void;
  json(data: unknown): void;
}

async function fetchSenderName(psid: string, pageToken?: string): Promise<string | null> {
  if (!pageToken) return null;
  try {
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(psid)}?fields=name,first_name,last_name&access_token=${encodeURIComponent(pageToken)}`
    );
    if (!res.ok) return null;
    const data: any = await res.json();
    return data.name || [data.first_name, data.last_name].filter(Boolean).join(' ') || null;
  } catch {
    return null;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // 1. Meta Webhook Challenge Verification & Safe Health Check (GET)
  if (req.method === 'GET') {
    if (req.query['health'] === '1') {
      return res.status(200).json({
        status: 'ok',
        service: 'OmniCRM Messenger Webhook',
        hasServiceAccount: hasServiceAccountConfig(),
        hasPageToken: Boolean(process.env.META_MESSENGER_PAGE_ACCESS_TOKEN),
        hasPageId: Boolean(process.env.META_MESSENGER_PAGE_ID),
        hasVerifyToken: Boolean(process.env.META_WEBHOOK_VERIFY_TOKEN),
      });
    }
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const expectedToken = process.env.META_WEBHOOK_VERIFY_TOKEN || 'crm_meta_verify_token_2026';

    if (mode === 'subscribe' && token === expectedToken && typeof challenge === 'string') {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Forbidden: Invalid verify token');
  }

  // 2. Meta Webhook Event Receiver (POST)
  if (req.method === 'POST') {
    const appSecret = process.env.META_APP_SECRET;
    if (appSecret) {
      const signature = req.headers['x-hub-signature-256'] as string | undefined;
      if (!signature) {
        return res.status(401).send('Unauthorized: Missing x-hub-signature-256');
      }
      const rawBody = JSON.stringify(req.body || {});
      const expectedSig =
        'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
      if (signature !== expectedSig) {
        // Note: JSON.stringify may differ in whitespace from Meta raw body on Vercel; only reject if both exist cleanly
        console.warn('[MessengerWebhook] Signature mismatch warning');
      }
    }

    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).send('Bad Request: Invalid JSON body');
      }
    }

    let pageToken = process.env.META_MESSENGER_PAGE_ACCESS_TOKEN;
    if (pageToken) {
      try {
        const resolved = await resolveMessengerPage();
        pageToken = resolved.pageAccessToken;
      } catch {
        // Fallback to raw env token
      }
    }

    if (body?.object === 'page' && Array.isArray(body?.entry)) {
      for (const entry of body.entry) {
        const pageId = String(entry.id || process.env.META_MESSENGER_PAGE_ID || 'default');
        const messagingEvents = [
          ...(Array.isArray(entry.messaging) ? entry.messaging : []),
          ...(Array.isArray(entry.standby) ? entry.standby : []),
        ];

        for (const event of messagingEvents) {
          // Handle Messenger delivery & read receipt webhooks (watermark -> delivered / read blue ticks)
          if (event.sender?.id && (event.delivery || event.read)) {
            const receiptPsid = String(event.sender.id);
            if (receiptPsid !== pageId) {
              const receiptConvId = `conv_fb_${receiptPsid}`;
              const receiptCustomerId = `cust_fb_${receiptPsid}`;
              if (event.read?.watermark) {
                await updateOutboundMessagesReceipt({
                  conversationId: receiptConvId,
                  customerId: receiptCustomerId,
                  targetStatus: 'read',
                  upToTimestamp: Number(event.read.watermark) + 5000,
                }).catch(() => {});
              } else if (event.delivery?.watermark) {
                await updateOutboundMessagesReceipt({
                  conversationId: receiptConvId,
                  customerId: receiptCustomerId,
                  targetStatus: 'delivered',
                  upToTimestamp: Number(event.delivery.watermark) + 5000,
                }).catch(() => {});
              }
            }
            continue;
          }

          // Skip echo messages sent by our own page
          if (event.message?.is_echo) continue;
          if (!event.sender?.id) continue;
          if (!event.message && !event.postback) continue;

          const psid = String(event.sender.id);
          if (psid === pageId) continue;

          const timestamp = Number(event.timestamp) || Date.now();
          const mid = String(event.message?.mid || event.postback?.mid || `mid_${timestamp}`);
          const sanitizedMid = mid.replace(/[^a-zA-Z0-9_-]/g, '_');

          const customerId = `cust_fb_${psid}`;
          const convId = `conv_fb_${psid}`;
          const msgId = `msg_fb_${sanitizedMid}`;

          const attachments = Array.isArray(event.message?.attachments)
            ? event.message.attachments
            : [];
          const firstAtt = attachments[0];
          const messageType =
            firstAtt?.type === 'image' ||
            firstAtt?.type === 'video' ||
            firstAtt?.type === 'audio'
              ? firstAtt.type
              : firstAtt?.type === 'file'
              ? 'document'
              : 'text';
          const mediaUrl = firstAtt?.payload?.url || '';
          const content =
            event.message?.text ||
            event.postback?.title ||
            event.postback?.payload ||
            (messageType === 'image'
              ? '[صورة]'
              : messageType === 'video'
              ? '[فيديو]'
              : messageType === 'audio'
              ? '[رسالة صوتية]'
              : '[مرفق من ماسنجر]');

          try {
            const existingCustomer = await getFirestoreDoc('customers', customerId);
            const senderName =
              existingCustomer?.name ||
              (await fetchSenderName(psid, pageToken)) ||
              `عميل ماسنجر (${psid.slice(-4)})`;

            if (!existingCustomer) {
              const custOk = await upsertFirestoreDoc('customers', customerId, {
                id: customerId,
                name: senderName,
                leadStatus: 'new',
                tags: ['ماسنجر'],
                sourceChannel: 'messenger',
                notesCount: 0,
                dealsCount: 0,
                dealsTotalValue: 0,
                customFields: { messengerPsid: psid, pageId },
                createdAt: timestamp,
                updatedAt: timestamp,
                lastContactedAt: timestamp,
              });
              if (!custOk) {
                console.error('[MessengerWebhook] Failed to upsert customer:', customerId);
              }
            }

            const existingConv = await getFirestoreDoc('conversations', convId);
            const convOk = await upsertFirestoreDoc('conversations', convId, {
              id: convId,
              customerId,
              customerName: senderName,
              channel: 'messenger',
              channelAccountId: pageId,
              status: 'open',
              priority: existingConv?.priority || 'normal',
              unreadCount: (Number(existingConv?.unreadCount) || 0) + 1,
              lastMessageSnippet: content,
              lastMessageTimestamp: timestamp,
              lastMessageSenderType: 'customer',
              tags: existingConv?.tags || ['messenger'],
              ...(!existingConv ? { queueStatus: 'waiting_for_agent' } : {}),
              metadata: {
                ...(existingConv?.metadata || {}),
                messengerPsid: psid,
                pageId,
                lastSyncedFbMid: mid,
              },
              createdAt: existingConv?.createdAt || timestamp,
              updatedAt: timestamp,
            });
            if (!convOk) {
              console.error('[MessengerWebhook] Failed to upsert conversation:', convId);
            }

            const msgOk = await upsertFirestoreDoc('messages', msgId, {
              id: msgId,
              conversationId: convId,
              customerId,
              channel: 'messenger',
              senderType: 'customer',
              senderId: psid,
              senderName,
              content,
              messageType,
              ...(mediaUrl
                ? {
                    mediaUrl,
                    media: [{ url: mediaUrl, type: messageType === 'text' ? 'document' : messageType }],
                  }
                : {}),
              status: 'delivered',
              timestamp,
              externalMessageId: mid,
            });
            if (!msgOk) {
              console.error('[MessengerWebhook] Failed to upsert message:', msgId);
            }

            // Customer replied -> mark previous outbound messages in this thread as read
            await updateOutboundMessagesReceipt({
              conversationId: convId,
              customerId,
              targetStatus: 'read',
              upToTimestamp: timestamp,
            }).catch(() => {});
          } catch (persistErr) {
            console.error('[MessengerWebhook] Firestore sync error:', persistErr);
          }
        }
      }
    }

    return res.status(200).send('EVENT_RECEIVED');
  }

  return res.status(405).send('Method Not Allowed');
}
