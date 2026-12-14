import type { IncomingMessage, ServerResponse } from 'http';
import {
  FirestoreQuotaExceededError,
  getFirestoreDoc,
  listConversationMessageIds,
  upsertFirestoreDoc,
  verifyFirebaseIdToken,
  verifyServiceAccountAccess,
} from '../_lib/firestoreRest.js';
import { resolveMessengerPage } from '../_lib/metaMessenger.js';

const GRAPH_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
let webhookSubscribedForPageId = '';
// In-memory cache of last synced Meta message ID per conversation (saves 100% of Firestore reads on unchanged polls)
const warmSyncedMidCache = new Map<string, string>();

interface VercelRequest extends IncomingMessage {
  body?: any;
}

interface VercelResponse extends ServerResponse {
  status(code: number): VercelResponse;
  json(data: unknown): void;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const pageAccessToken = (process.env.META_MESSENGER_PAGE_ACCESS_TOKEN || '').trim();
  if (!pageAccessToken) {
    return res.status(503).json({
      success: false,
      error: 'META_MESSENGER_PAGE_ACCESS_TOKEN is not configured on Vercel server',
    });
  }

  // Require valid Firebase Auth Bearer ID token
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Missing Firebase token' });
  }
  const idToken = authHeader.split('Bearer ')[1].trim();

  try {
    const limitConversations = Math.min(50, Math.max(1, Number(req.body?.limitConversations) || 25));
    const messagesPerThread = limitConversations <= 15 ? 10 : 25;

    // Verify Firebase token and resolve Page Access Token in parallel
    const [isValidUser, resolvedPage] = await Promise.all([
      verifyFirebaseIdToken(idToken),
      resolveMessengerPage(),
    ]);
    if (!isValidUser) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Firebase token' });
    }

    const pageId = resolvedPage.pageId;
    const pageName = resolvedPage.pageName;
    const effectivePageToken = resolvedPage.pageAccessToken;

    const richFields = [
      'id',
      'updated_time',
      'participants',
      `messages.limit(${messagesPerThread}){id,message,created_time,from,to,attachments{id,mime_type,name,size,image_data,video_data,file_url},sticker,shares}`,
    ].join(',');

    const minimalFields = [
      'id',
      'updated_time',
      'participants',
      `messages.limit(${messagesPerThread}){id,message,created_time,from}`,
    ].join(',');

    const buildUrl = (fields: string) =>
      `${GRAPH_BASE}/${encodeURIComponent(pageId)}/conversations?platform=messenger&fields=${encodeURIComponent(fields)}&limit=${limitConversations}&access_token=${encodeURIComponent(effectivePageToken)}`;

    let graphRes = await fetch(buildUrl(richFields));
    let graphData: any = await graphRes.json();

    if ((!graphRes.ok || graphData.error) && graphData?.error?.code === 100) {
      graphRes = await fetch(buildUrl(minimalFields));
      graphData = await graphRes.json();
    }

    if (!graphRes.ok || graphData.error) {
      return res.status(graphRes.status || 400).json({
        success: false,
        error: graphData?.error?.message || 'Failed to fetch Messenger conversations from Meta Graph API',
        metaError: graphData?.error,
      });
    }

    const threads: any[] = Array.isArray(graphData.data) ? graphData.data : [];

    // Best-effort once per cold start: ensure the Facebook Page is subscribed to our App Webhook for real-time inbound delivery
    if (webhookSubscribedForPageId !== pageId) {
      webhookSubscribedForPageId = pageId;
      fetch(
        `${GRAPH_BASE}/${encodeURIComponent(pageId)}/subscribed_apps?subscribed_fields=${encodeURIComponent('messages,messaging_postbacks,message_deliveries,message_reads')}&access_token=${encodeURIComponent(effectivePageToken)}`,
        { method: 'POST' }
      ).catch(() => {});
    }

    // Fetch embedded messages directly if any thread came back without messages.data
    await Promise.all(
      threads.map(async (thread) => {
        if ((!Array.isArray(thread.messages?.data) || thread.messages.data.length === 0) && thread.id) {
          try {
            const msgUrl = `${GRAPH_BASE}/${encodeURIComponent(thread.id)}/messages?fields=${encodeURIComponent('id,message,created_time,from,attachments{id,mime_type,name,size,image_data,video_data,file_url},sticker')}&limit=${messagesPerThread}&access_token=${encodeURIComponent(effectivePageToken)}`;
            const mRes = await fetch(msgUrl);
            const mData: any = await mRes.json();
            if (mRes.ok && Array.isArray(mData.data)) {
              thread.messages = { data: mData.data };
            }
          } catch {
            // Ignore single thread message fallback error
          }
        }
      })
    );

    // Verify Firebase Service Account can actually mint an OAuth token before attempting server-side Firestore sync.
    // If missing or misconfigured, seamlessly fall back to returning threads so the authenticated client persists them!
    const saCheck = await verifyServiceAccountAccess();
    if (!saCheck.ok) {
      return res.status(200).json({
        success: true,
        syncedOnServer: false,
        pageId,
        pageName,
        totalThreadsChecked: threads.length,
        serverWarning: saCheck.error,
        threads,
      });
    }

    // Persist directly to Firestore on server when service account is verified
    let importedConversations = 0;
    let importedMessages = 0;
    let quotaExceededError: string | null = null;
    const serverErrors: string[] = [];

    // Process threads in parallel and short-circuit unchanged conversations immediately
    await Promise.all(
      threads.map(async (thread) => {
        try {
          if (quotaExceededError) return;
          const participants: any[] = thread.participants?.data || [];
          const customerParticipant =
            participants.find((p) => String(p.id) !== pageId) || participants[0];
          if (!customerParticipant?.id || String(customerParticipant.id) === pageId) return;

          const psid = String(customerParticipant.id);
          const customerName = String(customerParticipant.name || `عميل ماسنجر (${psid.slice(-4)})`);
          const customerId = `cust_fb_${psid}`;
          const convId = `conv_fb_${psid}`;

          const rawMessages: any[] = Array.isArray(thread.messages?.data)
            ? [...thread.messages.data].reverse()
            : [];

          const latestMsg = rawMessages[rawMessages.length - 1];
          const latestTs = latestMsg?.created_time
            ? new Date(latestMsg.created_time).getTime()
            : thread.updated_time
            ? new Date(thread.updated_time).getTime()
            : Date.now();
          const latestMid = latestMsg?.id ? String(latestMsg.id) : '';

          // Zero-read fast path: if warm server memory already synced this exact latest Meta mid, skip without touching Firestore!
          if (latestMid && warmSyncedMidCache.get(convId) === latestMid) {
            return;
          }

          // Check existing conversation FIRST — short-circuit ONLY when the latest Meta mid was already synced
          const existingConv = await getFirestoreDoc('conversations', convId);
          const existingLastTs = Number(existingConv?.lastMessageTimestamp) || 0;
          const lastSyncedFbMid = String(existingConv?.metadata?.lastSyncedFbMid || '');
          if (
            existingConv &&
            latestMid &&
            lastSyncedFbMid === latestMid &&
            existingConv.metadata?.messengerPsid
          ) {
            warmSyncedMidCache.set(convId, latestMid);
            return;
          }

          const latestSenderIsCustomer = latestMsg
            ? String(latestMsg.from?.id || '') !== pageId
            : true;
          const latestSnippet =
            (latestMsg?.message && String(latestMsg.message).trim()) ||
            (latestMsg?.sticker ? '[ملصق]' : '') ||
            (latestMsg?.attachments?.data?.length ? '[مرفق من ماسنجر]' : '') ||
            'محادثة ماسنجر';

          const [existingCustomer, existingMsgLookup] = await Promise.all([
            getFirestoreDoc('customers', customerId),
            listConversationMessageIds(convId),
          ]);

          if (!existingCustomer) {
            const custOk = await upsertFirestoreDoc('customers', customerId, {
              id: customerId,
              name: customerName,
              leadStatus: 'new',
              tags: ['ماسنجر'],
              sourceChannel: 'messenger',
              notesCount: 0,
              dealsCount: 0,
              dealsTotalValue: 0,
              customFields: { messengerPsid: psid, pageId },
              createdAt: latestTs,
              updatedAt: latestTs,
              lastContactedAt: latestTs,
            });
            if (!custOk) serverErrors.push(`Failed writing customer ${customerId}`);
          }

          // Inspect all messages in the fetched window and skip any already present by docId OR externalMessageId
          let newCustomerMsgs = 0;
          let newMsgs = 0;

          await Promise.all(
            rawMessages.map(async (m) => {
              if (!m.id) return;
              const rawMid = String(m.id);
              const sanitizedMid = rawMid.replace(/[^a-zA-Z0-9_-]/g, '_');
              const msgId = `msg_fb_${sanitizedMid}`;

              if (existingMsgLookup.docIds.has(msgId) || existingMsgLookup.externalIds.has(rawMid)) {
                return;
              }

              const isPageSender = String(m.from?.id || '') === pageId;
              const msgTs = m.created_time ? new Date(m.created_time).getTime() : latestTs;

              const attachmentsData: any[] = m.attachments?.data || [];
              const mediaList: any[] = [];
              let messageType = 'text';

              for (const att of attachmentsData) {
                const mime = String(att.mime_type || '');
                const mediaUrl = att.image_data?.url || att.video_data?.url || att.file_url || '';
                if (!mediaUrl) continue;

                let mType = 'document';
                if (mime.startsWith('image/') || att.image_data) mType = 'image';
                else if (mime.startsWith('video/') || att.video_data) mType = 'video';
                else if (mime.startsWith('audio/')) mType = 'audio';

                if (mediaList.length === 0) messageType = mType;
                mediaList.push({
                  url: mediaUrl,
                  type: mType,
                  ...(att.name ? { fileName: att.name } : {}),
                  ...(att.size ? { fileSize: att.size } : {}),
                  ...(mime ? { mimeType: mime } : {}),
                });
              }

              if (mediaList.length === 0 && typeof m.sticker === 'string' && m.sticker.startsWith('http')) {
                messageType = 'image';
                mediaList.push({ url: m.sticker, type: 'image', fileName: 'sticker.png' });
              }

              const content =
                (m.message && String(m.message).trim()) ||
                (messageType === 'image'
                  ? m.sticker
                    ? '[ملصق]'
                    : '[صورة]'
                  : messageType === 'video'
                  ? '[فيديو]'
                  : messageType === 'audio'
                  ? '[رسالة صوتية]'
                  : mediaList.length > 0
                  ? '[ملف من ماسنجر]'
                  : '[رسالة ماسنجر]');

              const ok = await upsertFirestoreDoc('messages', msgId, {
                id: msgId,
                conversationId: convId,
                customerId,
                channel: 'messenger',
                senderType: isPageSender ? 'employee' : 'customer',
                senderId: String(m.from?.id || (isPageSender ? pageId : psid)),
                senderName: String(m.from?.name || (isPageSender ? pageName : customerName)),
                content,
                messageType,
                ...(mediaList.length > 0 ? { media: mediaList, mediaUrl: mediaList[0].url } : {}),
                status: isPageSender ? 'sent' : 'delivered',
                timestamp: msgTs,
                externalMessageId: rawMid,
              });

              if (ok) {
                importedMessages += 1;
                newMsgs += 1;
                if (!isPageSender) newCustomerMsgs += 1;
              } else {
                serverErrors.push(`Failed writing message ${msgId}`);
              }
            })
          );

          if (!existingConv) {
            const convOk = await upsertFirestoreDoc('conversations', convId, {
              id: convId,
              customerId,
              customerName: existingCustomer?.name || customerName,
              channel: 'messenger',
              channelAccountId: pageId,
              status: 'open',
              priority: 'normal',
              unreadCount: latestSenderIsCustomer ? Math.max(1, newCustomerMsgs) : 0,
              lastMessageSnippet: latestSnippet,
              lastMessageTimestamp: latestTs,
              lastMessageSenderType: latestSenderIsCustomer ? 'customer' : 'employee',
              tags: ['messenger'],
              queueStatus: 'waiting_for_agent',
              metadata: {
                messengerPsid: psid,
                fbThreadId: thread.id,
                pageId,
                pageName,
                ...(latestMid ? { lastSyncedFbMid: latestMid } : {}),
              },
              createdAt: latestTs,
              updatedAt: latestTs,
            });
            if (convOk) {
              importedConversations += 1;
              if (latestMid) warmSyncedMidCache.set(convId, latestMid);
            } else {
              serverErrors.push(`Failed writing conversation ${convId}`);
            }
          } else {
            const shouldUpdatePreview = latestTs >= existingLastTs;
            const convOk = await upsertFirestoreDoc('conversations', convId, {
              ...(shouldUpdatePreview
                ? {
                    lastMessageSnippet: latestSnippet,
                    lastMessageTimestamp: latestTs,
                    lastMessageSenderType: latestSenderIsCustomer ? 'customer' : 'employee',
                  }
                : {}),
              ...(newCustomerMsgs > 0
                ? {
                    status: 'open',
                    unreadCount: (Number(existingConv.unreadCount) || 0) + newCustomerMsgs,
                  }
                : {}),
              metadata: {
                ...(existingConv.metadata || {}),
                messengerPsid: psid,
                fbThreadId: thread.id,
                pageId,
                pageName,
                ...(latestMid ? { lastSyncedFbMid: latestMid } : {}),
              },
              updatedAt: Date.now(),
            });
            if (convOk) {
              if (latestMid) warmSyncedMidCache.set(convId, latestMid);
            } else {
              serverErrors.push(`Failed updating conversation ${convId}`);
            }
          }
        } catch (err: any) {
          if (err instanceof FirestoreQuotaExceededError) {
            quotaExceededError = err.message;
            return;
          }
          console.error('[MessengerServerSync] Thread sync error:', err);
          serverErrors.push(err?.message || 'Unknown server sync error');
        }
      })
    );

    if (quotaExceededError) {
      return res.status(429).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: quotaExceededError,
      });
    }

    // Self-healing fallback: if server-side Firestore writes encountered any errors, return threads for client-side persistence!
    if (serverErrors.length > 0 && importedMessages === 0 && importedConversations === 0) {
      return res.status(200).json({
        success: true,
        syncedOnServer: false,
        pageId,
        pageName,
        totalThreadsChecked: threads.length,
        serverWarning: serverErrors[0],
        threads,
      });
    }

    return res.status(200).json({
      success: true,
      syncedOnServer: true,
      pageId,
      pageName,
      totalThreadsChecked: threads.length,
      importedConversations,
      importedMessages,
      ...(serverErrors.length > 0 ? { serverWarning: serverErrors[0] } : {}),
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Internal server error during Messenger sync',
    });
  }
}
