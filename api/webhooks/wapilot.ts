import type { IncomingMessage, ServerResponse } from 'http';
import { getFirestoreDoc, upsertFirestoreDoc } from '../_lib/firestoreRest.js';

interface VercelRequest extends IncomingMessage {
  query: Record<string, string | string[] | undefined>;
  body?: any;
}

interface VercelResponse extends ServerResponse {
  status(code: number): VercelResponse;
  json(data: unknown): void;
}

function normalizePhoneFromChatId(raw: string): { cleanPhone: string; digits: string } | null {
  const value = String(raw || '').trim();
  if (!value) return null;
  // Skip WhatsApp group chats and status broadcasts
  if (value.includes('@g.us') || value.includes('status@broadcast') || value.includes('@newsletter')) {
    return null;
  }
  const digits = value.split('@')[0].replace(/[^\d]/g, '');
  if (digits.length < 8) return null;
  return { cleanPhone: `+${digits}`, digits };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Health / URL verification check
  if (req.method === 'GET') {
    return res.status(200).json({
      status: 'ok',
      service: 'OmniCRM WAPilot Webhook',
      eventsSupported: ['message', 'message.any'],
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({ error: 'Invalid JSON payload' });
      }
    }

    const event = String(body?.event || body?.type || 'message').toLowerCase();
    // Accept 'message', 'message.any', 'message.received', or direct message object payloads
    const isMessageEvent =
      event === 'message' ||
      event === 'message.any' ||
      event === 'message.received' ||
      Boolean(body?.message) ||
      Boolean(body?.data?.message);

    if (!isMessageEvent) {
      return res.status(200).json({ received: true, ignored: true, event });
    }

    const msgObj = body?.message || body?.data?.message || body?.payload || body?.data || {};
    const instanceId = String(
      body?.instance_id ||
        body?.instance ||
        body?.data?.instance_id ||
        process.env.WAPILOT_INSTANCE_ID ||
        'default'
    ).trim();

    const rawChatId = String(
      msgObj?.chat_id ||
        msgObj?.from ||
        msgObj?.remoteJid ||
        body?.chat_id ||
        body?.from ||
        ''
    );

    const normalized = normalizePhoneFromChatId(rawChatId);
    if (!normalized) {
      return res.status(200).json({ received: true, ignored: true, reason: 'non_direct_chat' });
    }

    const { cleanPhone, digits } = normalized;
    const isFromMe = Boolean(msgObj?.fromMe || msgObj?.from_me || msgObj?.is_from_me || msgObj?.direction === 'outbound');

    const rawTimestamp = Number(msgObj?.timestamp || body?.timestamp || 0);
    const timestamp =
      rawTimestamp > 1e12
        ? rawTimestamp
        : rawTimestamp > 1e9
        ? rawTimestamp * 1000
        : Date.now();

    const rawMid = String(
      msgObj?.id || msgObj?.message_id || msgObj?.wamid || `wp_${timestamp}_${Math.random().toString(36).slice(2, 7)}`
    );
    const sanitizedMid = rawMid.replace(/[^a-zA-Z0-9_-]/g, '_');

    const mediaUrl = String(
      msgObj?.media_url ||
        msgObj?.mediaUrl ||
        msgObj?.image?.url ||
        msgObj?.image ||
        msgObj?.video?.url ||
        msgObj?.audio?.url ||
        msgObj?.document?.url ||
        msgObj?.file?.url ||
        ''
    ).startsWith('http')
      ? String(
          msgObj?.media_url ||
            msgObj?.mediaUrl ||
            msgObj?.image?.url ||
            msgObj?.image ||
            msgObj?.video?.url ||
            msgObj?.audio?.url ||
            msgObj?.document?.url ||
            msgObj?.file?.url
        )
      : '';

    const rawType = String(msgObj?.type || msgObj?.message_type || '').toLowerCase();
    let messageType: 'text' | 'image' | 'video' | 'audio' | 'document' = 'text';
    if (rawType.includes('image') || msgObj?.image) messageType = 'image';
    else if (rawType.includes('video') || msgObj?.video) messageType = 'video';
    else if (rawType.includes('audio') || rawType.includes('voice') || rawType.includes('ptt') || msgObj?.audio)
      messageType = 'audio';
    else if (rawType.includes('doc') || rawType.includes('file') || msgObj?.document || msgObj?.file)
      messageType = 'document';

    const content =
      String(
        msgObj?.text?.body ||
          (typeof msgObj?.text === 'string' ? msgObj.text : '') ||
          msgObj?.body ||
          msgObj?.caption ||
          msgObj?.message ||
          ''
      ).trim() ||
      (messageType === 'image'
        ? '[صورة]'
        : messageType === 'video'
        ? '[فيديو]'
        : messageType === 'audio'
        ? '[رسالة صوتية]'
        : messageType === 'document'
        ? '[ملف مرفق]'
        : '[رسالة واتساب]');

    const customerId = `cust_${digits}`;
    const convId = `conv_wa_${digits}`;
    const msgId = `msg_wp_${sanitizedMid}`;
    const accountId = `wa_wapilot_${instanceId}`;

    // Idempotency check
    const existingMsg = await getFirestoreDoc('messages', msgId);
    if (existingMsg) {
      return res.status(200).json({ received: true, duplicate: true });
    }

    const existingCustomer = await getFirestoreDoc('customers', customerId);
    const senderName =
      existingCustomer?.name ||
      String(
        msgObj?.pushName ||
          msgObj?.notifyName ||
          msgObj?.sender_name ||
          msgObj?.contact?.name ||
          body?.contact?.name ||
          ''
      ).trim() ||
      `عميل واتساب (${cleanPhone})`;

    if (!existingCustomer) {
      await upsertFirestoreDoc('customers', customerId, {
        id: customerId,
        name: senderName,
        phone: cleanPhone,
        leadStatus: 'new',
        tags: ['whatsapp', 'wapilot'],
        sourceChannel: 'whatsapp',
        notesCount: 0,
        dealsCount: 0,
        dealsTotalValue: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastContactedAt: timestamp,
      });
    }

    const existingConv = await getFirestoreDoc('conversations', convId);
    await upsertFirestoreDoc('conversations', convId, {
      id: convId,
      customerId,
      customerName: senderName,
      customerPhone: cleanPhone,
      channel: 'whatsapp',
      channelAccountId: accountId,
      status: 'open',
      priority: existingConv?.priority || 'normal',
      unreadCount: isFromMe
        ? Number(existingConv?.unreadCount) || 0
        : (Number(existingConv?.unreadCount) || 0) + 1,
      lastMessageSnippet: content,
      lastMessageTimestamp: timestamp,
      lastMessageSenderType: isFromMe ? 'employee' : 'customer',
      tags: existingConv?.tags || ['whatsapp'],
      ...(!existingConv ? { queueStatus: 'waiting_for_agent' } : {}),
      metadata: {
        ...(existingConv?.metadata || {}),
        provider: 'wapilot',
        wapilotInstanceId: instanceId,
      },
      createdAt: existingConv?.createdAt || timestamp,
      updatedAt: timestamp,
    });

    await upsertFirestoreDoc('messages', msgId, {
      id: msgId,
      conversationId: convId,
      customerId,
      channel: 'whatsapp',
      senderType: isFromMe ? 'employee' : 'customer',
      senderId: isFromMe ? accountId : customerId,
      senderName: isFromMe ? 'واتساب (WAPilot)' : senderName,
      content,
      messageType,
      ...(mediaUrl
        ? {
            mediaUrl,
            media: [{ url: mediaUrl, type: messageType === 'text' ? 'document' : messageType }],
          }
        : {}),
      status: isFromMe ? 'sent' : 'delivered',
      timestamp,
      externalMessageId: rawMid,
    });

    return res.status(200).json({ received: true, messageId: msgId, conversationId: convId });
  } catch (err: any) {
    console.error('[WAPilotWebhook] Error processing inbound event:', err);
    // Return 200 to prevent infinite webhook retries while logging the error clearly
    return res.status(200).json({ received: true, error: err?.message || 'Processing error' });
  }
}
