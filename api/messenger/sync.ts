import type { IncomingMessage, ServerResponse } from 'http';
import {
  getFirestoreDoc,
  hasServiceAccountConfig,
  upsertFirestoreDoc,
  verifyFirebaseIdToken,
} from '../_lib/firestoreRest.js';

const GRAPH_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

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
  const isValidUser = await verifyFirebaseIdToken(idToken);
  if (!isValidUser) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Firebase token' });
  }

  try {
    const limitConversations = Math.min(50, Math.max(1, Number(req.body?.limitConversations) || 25));

    // Resolve Page ID and Page Name cleanly from Meta Graph API
    let pageId = (process.env.META_MESSENGER_PAGE_ID || '').trim();
    let pageName = 'صفحة فيسبوك';

    try {
      const meTarget = pageId ? encodeURIComponent(pageId) : 'me';
      const meRes = await fetch(
        `${GRAPH_BASE}/${meTarget}?fields=id,name&access_token=${encodeURIComponent(pageAccessToken)}`
      );
      const meData: any = await meRes.json();
      if (meRes.ok && meData?.id) {
        pageId = String(meData.id);
        if (meData.name) pageName = String(meData.name);
      }
    } catch {
      // Proceed with env pageId
    }

    if (!pageId) {
      return res.status(503).json({
        success: false,
        error: 'META_MESSENGER_PAGE_ID is not configured and could not be resolved from token',
      });
    }

    const richFields = [
      'id',
      'updated_time',
      'participants',
      'messages.limit(25){id,message,created_time,from,to,attachments{id,mime_type,name,size,image_data,video_data,file_url},sticker,shares}',
    ].join(',');

    const minimalFields = [
      'id',
      'updated_time',
      'participants',
      'messages.limit(25){id,message,created_time,from}',
    ].join(',');

    const buildUrl = (fields: string) =>
      `${GRAPH_BASE}/${encodeURIComponent(pageId)}/conversations?platform=messenger&fields=${encodeURIComponent(fields)}&limit=${limitConversations}&access_token=${encodeURIComponent(pageAccessToken)}`;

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

    // If Firebase Service Account is not configured on Vercel, return threads so the authenticated client persists them
    if (!hasServiceAccountConfig()) {
      return res.status(200).json({
        success: true,
        syncedOnServer: false,
        pageId,
        pageName,
        totalThreadsChecked: threads.length,
        threads,
      });
    }

    // Persist directly to Firestore on server when service account is available
    let importedConversations = 0;
    let importedMessages = 0;

    for (const thread of threads) {
      try {
        const participants: any[] = thread.participants?.data || [];
        const customerParticipant =
          participants.find((p) => String(p.id) !== pageId) || participants[0];
        if (!customerParticipant?.id || String(customerParticipant.id) === pageId) continue;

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
        const latestSenderIsCustomer = latestMsg
          ? String(latestMsg.from?.id || '') !== pageId
          : true;
        const latestSnippet =
          (latestMsg?.message && String(latestMsg.message).trim()) ||
          (latestMsg?.sticker ? '[ملصق]' : '') ||
          (latestMsg?.attachments?.data?.length ? '[مرفق من ماسنجر]' : '') ||
          'محادثة ماسنجر';

        const existingCustomer = await getFirestoreDoc('customers', customerId);
        if (!existingCustomer) {
          await upsertFirestoreDoc('customers', customerId, {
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
        }

        let newCustomerMsgs = 0;
        let newMsgs = 0;

        for (const m of rawMessages) {
          if (!m.id) continue;
          const rawMid = String(m.id);
          const sanitizedMid = rawMid.replace(/[^a-zA-Z0-9_-]/g, '_');
          const msgId = `msg_fb_${sanitizedMid}`;

          const existingMsg = await getFirestoreDoc('messages', msgId);
          if (existingMsg) continue;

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
          }
        }

        const existingConv = await getFirestoreDoc('conversations', convId);
        if (!existingConv) {
          await upsertFirestoreDoc('conversations', convId, {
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
            },
            createdAt: latestTs,
            updatedAt: latestTs,
          });
          importedConversations += 1;
        } else if (newMsgs > 0 || latestTs > (Number(existingConv.lastMessageTimestamp) || 0)) {
          await upsertFirestoreDoc('conversations', convId, {
            lastMessageSnippet: latestSnippet,
            lastMessageTimestamp: Math.max(latestTs, Number(existingConv.lastMessageTimestamp) || 0),
            lastMessageSenderType: latestSenderIsCustomer ? 'customer' : 'employee',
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
            },
            updatedAt: Date.now(),
          });
        }
      } catch (err) {
        console.error('[MessengerServerSync] Thread sync error:', err);
      }
    }

    return res.status(200).json({
      success: true,
      syncedOnServer: true,
      pageId,
      pageName,
      totalThreadsChecked: threads.length,
      importedConversations,
      importedMessages,
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Internal server error during Messenger sync',
    });
  }
}
