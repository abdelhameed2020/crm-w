import type { IncomingMessage, ServerResponse } from 'http';
import {
  getFirestoreDoc,
  hasServiceAccountConfig,
  updateOutboundMessagesReceipt,
  upsertFirestoreDoc,
} from '../_lib/firestoreRest.js';

interface VercelRequest extends IncomingMessage {
  query: Record<string, string | string[] | undefined>;
  body?: any;
}

interface VercelResponse extends ServerResponse {
  status(code: number): VercelResponse;
  json(data: unknown): void;
}

function mapWapilotAckToStatus(msgObj: any): 'sent' | 'delivered' | 'read' | 'failed' | null {
  const rawAck = msgObj?.ack;
  if (typeof rawAck === 'number' || (typeof rawAck === 'string' && /^-?\d+$/.test(rawAck.trim()))) {
    const num = Number(rawAck);
    if (num < 0) return 'failed';
    if (num === 1) return 'sent';
    if (num === 2) return 'delivered';
    if (num >= 3) return 'read'; // 3 = READ, 4 = PLAYED
  }

  const name = String(msgObj?.ackName || msgObj?.status || msgObj?.state || '').toUpperCase();
  if (!name) return null;
  if (name.includes('READ') || name.includes('PLAYED') || name.includes('SEEN')) return 'read';
  if (name.includes('DELIVER') || name.includes('DEVICE')) return 'delivered';
  if (name.includes('SENT') || name.includes('SERVER')) return 'sent';
  if (name.includes('FAIL') || name.includes('ERROR')) return 'failed';
  return null;
}

function normalizePhoneFromChatId(raw: string): { cleanPhone: string; digits: string } | null {
  const value = String(raw || '').trim();
  if (!value) return null;
  // Skip WhatsApp group chats, newsletters, and status broadcasts
  if (value.includes('@g.us') || value.includes('status@broadcast') || value.includes('@newsletter')) {
    return null;
  }
  const digits = value.split('@')[0].replace(/[^\d]/g, '');
  if (digits.length < 8) return null;
  return { cleanPhone: `+${digits}`, digits };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Health, server config status, and last-received webhook diagnostics
  if (req.method === 'GET') {
    let lastWebhook: Record<string, any> | null = null;
    try {
      lastWebhook = await getFirestoreDoc('settings', 'wapilot_webhook_debug');
    } catch {
      lastWebhook = null;
    }

    return res.status(200).json({
      status: 'ok',
      service: 'OmniCRM WAPilot Webhook',
      eventsSupported: ['message', 'message.any', 'message.ack', 'message.status'],
      hasWapilotToken: Boolean((process.env.WAPILOT_API_TOKEN || '').trim()),
      hasWapilotInstanceId: Boolean((process.env.WAPILOT_INSTANCE_ID || '').trim()),
      hasServiceAccount: hasServiceAccountConfig(),
      lastWebhook,
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const receivedAt = Date.now();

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
    const topKeys = body && typeof body === 'object' ? Object.keys(body).slice(0, 12) : [];

    // Support WAPilot v2 ({ event, instance_id, message }), WAHA ({ event, payload }), and Baileys ({ data: { key, message } }) shapes
    const msgObj =
      body?.message ||
      body?.payload ||
      body?.data?.message ||
      body?.data?.payload ||
      body?.data ||
      {};

    // 1. Handle delivery & read receipt events (WAHA/WAPilot `message.ack` / `message.status` / `ack`)
    const isAckEvent =
      event === 'message.ack' ||
      event === 'message_ack' ||
      event === 'ack' ||
      event.includes('status') ||
      (msgObj?.ack !== undefined && !msgObj?.body && !msgObj?.text && !msgObj?.media);

    if (isAckEvent) {
      const targetStatus = mapWapilotAckToStatus(msgObj);
      const ackChatRaw = String(
        msgObj?.to ||
          msgObj?.chat_id ||
          msgObj?.from ||
          msgObj?.remoteJid ||
          msgObj?.key?.remoteJid ||
          body?.chat_id ||
          ''
      );
      const ackAltRaw = String(
        msgObj?._data?.Info?.SenderAlt ||
          msgObj?._data?.key?.remoteJidAlt ||
          msgObj?.phone ||
          ''
      );
      const ackNorm =
        (ackAltRaw && !ackAltRaw.includes('@lid') ? normalizePhoneFromChatId(ackAltRaw) : null) ||
        normalizePhoneFromChatId(ackChatRaw);

      let updatedCount = 0;
      if (targetStatus && ackNorm) {
        const convId = `conv_wa_${ackNorm.digits}`;
        const customerId = `cust_${ackNorm.digits}`;
        const rawTs = Number(msgObj?.timestamp || body?.timestamp || 0);
        const ackTs = rawTs > 1e12 ? rawTs : rawTs > 1e9 ? rawTs * 1000 : Date.now();
        const extId = String(msgObj?.id || msgObj?.message_id || msgObj?.key?.id || '').trim() || undefined;

        updatedCount = await updateOutboundMessagesReceipt({
          conversationId: convId,
          customerId,
          targetStatus,
          externalMessageId: extId,
          upToTimestamp: ackTs + 5000,
        });
      }

      await upsertFirestoreDoc('settings', 'wapilot_webhook_debug', {
        receivedAt,
        event,
        topKeys,
        ackRawChatId: ackChatRaw,
        ackTargetStatus: targetStatus || 'unknown',
        updatedCount,
        status: 'ack_processed',
      }).catch(() => {});

      return res.status(200).json({
        received: true,
        event,
        targetStatus,
        updatedCount,
      });
    }

    const isMessageEvent =
      event.includes('message') ||
      Boolean(body?.message) ||
      Boolean(body?.payload?.body) ||
      Boolean(body?.payload?.text) ||
      Boolean(body?.data?.message) ||
      Boolean(msgObj?.key?.remoteJid);

    if (!isMessageEvent) {
      await upsertFirestoreDoc('settings', 'wapilot_webhook_debug', {
        receivedAt,
        event,
        topKeys,
        status: 'ignored_non_message_event',
      }).catch(() => {});
      return res.status(200).json({ received: true, ignored: true, event });
    }

    const instanceId = String(
      body?.instance_id ||
        body?.instance ||
        body?.session ||
        body?.data?.instance_id ||
        process.env.WAPILOT_INSTANCE_ID ||
        'default'
    ).trim();

    const isFromMe = Boolean(
      msgObj?.fromMe ||
        msgObj?.from_me ||
        msgObj?.is_from_me ||
        msgObj?.key?.fromMe ||
        msgObj?.direction === 'outbound'
    );

    // For outbound echoes (fromMe), recipient is often in `to` or `chat_id`; for inbound, sender is in `chat_id` / `from` / `remoteJid`
    const rawChatId = String(
      (isFromMe ? msgObj?.to || msgObj?.chat_id : '') ||
        msgObj?.chat_id ||
        msgObj?.from ||
        msgObj?.remoteJid ||
        msgObj?.key?.remoteJid ||
        msgObj?.sender ||
        body?.chat_id ||
        body?.from ||
        ''
    );

    const normalized = normalizePhoneFromChatId(rawChatId);
    if (!normalized) {
      await upsertFirestoreDoc('settings', 'wapilot_webhook_debug', {
        receivedAt,
        event,
        topKeys,
        rawChatId,
        status: 'ignored_invalid_or_group_chat_id',
      }).catch(() => {});
      return res.status(200).json({ received: true, ignored: true, reason: 'non_direct_chat' });
    }

    // Check if WAHA/Baileys payload also carries a real phone number (SenderAlt / senderPn / remoteJidAlt) alongside @lid
    const altPhoneRaw = String(
      msgObj?._data?.Info?.SenderAlt ||
        msgObj?._data?.key?.senderPn ||
        msgObj?._data?.key?.remoteJidAlt ||
        msgObj?.senderPn ||
        msgObj?.phone ||
        ''
    );
    const altNormalized =
      rawChatId.includes('@lid') && altPhoneRaw && !altPhoneRaw.includes('@lid')
        ? normalizePhoneFromChatId(altPhoneRaw)
        : null;

    const { cleanPhone, digits } = altNormalized || normalized;
    const preservedWapilotChatId = altNormalized
      ? `${altNormalized.digits}@c.us`
      : rawChatId.includes('@')
      ? rawChatId.trim()
      : digits.length >= 14
      ? `${digits}@lid`
      : digits;

    const rawTimestamp = Number(msgObj?.timestamp || msgObj?.messageTimestamp || body?.timestamp || 0);
    const timestamp =
      rawTimestamp > 1e12
        ? rawTimestamp
        : rawTimestamp > 1e9
        ? rawTimestamp * 1000
        : Date.now();

    const rawMid = String(
      msgObj?.id ||
        msgObj?.message_id ||
        msgObj?.key?.id ||
        msgObj?.wamid ||
        `wp_${timestamp}_${Math.random().toString(36).slice(2, 7)}`
    );
    const sanitizedMid = rawMid.replace(/[^a-zA-Z0-9_-]/g, '_');

    const mediaCandidate =
      msgObj?.media_url ||
      msgObj?.mediaUrl ||
      msgObj?.media?.url ||
      msgObj?.image?.url ||
      (typeof msgObj?.image === 'string' ? msgObj.image : '') ||
      msgObj?.video?.url ||
      msgObj?.audio?.url ||
      msgObj?.document?.url ||
      msgObj?.file?.url ||
      '';
    const mediaUrl = String(mediaCandidate).startsWith('http') ? String(mediaCandidate) : '';

    const rawType = String(msgObj?.type || msgObj?.message_type || '').toLowerCase();
    let messageType: 'text' | 'image' | 'video' | 'audio' | 'document' = 'text';
    if (rawType.includes('image') || msgObj?.image || msgObj?.message?.imageMessage) messageType = 'image';
    else if (rawType.includes('video') || msgObj?.video || msgObj?.message?.videoMessage) messageType = 'video';
    else if (
      rawType.includes('audio') ||
      rawType.includes('voice') ||
      rawType.includes('ptt') ||
      msgObj?.audio ||
      msgObj?.message?.audioMessage
    )
      messageType = 'audio';
    else if (
      rawType.includes('doc') ||
      rawType.includes('file') ||
      msgObj?.document ||
      msgObj?.file ||
      msgObj?.message?.documentMessage
    )
      messageType = 'document';

    const content =
      String(
        msgObj?.text?.body ||
          (typeof msgObj?.text === 'string' ? msgObj.text : '') ||
          msgObj?.body ||
          msgObj?.caption ||
          msgObj?.message?.conversation ||
          msgObj?.message?.extendedTextMessage?.text ||
          msgObj?.message?.imageMessage?.caption ||
          (typeof msgObj?.message === 'string' ? msgObj.message : '') ||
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
          msgObj?._data?.notifyName ||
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
    const convOk = await upsertFirestoreDoc('conversations', convId, {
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
        wapilotChatId: preservedWapilotChatId,
      },
      createdAt: existingConv?.createdAt || timestamp,
      updatedAt: timestamp,
    });

    const msgOk = await upsertFirestoreDoc('messages', msgId, {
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

    // When a customer sends a reply, all earlier outbound replies in this chat have definitely been read!
    if (!isFromMe) {
      await updateOutboundMessagesReceipt({
        conversationId: convId,
        customerId,
        targetStatus: 'read',
        upToTimestamp: timestamp,
      }).catch(() => {});
    }

    await upsertFirestoreDoc('settings', 'wapilot_webhook_debug', {
      receivedAt,
      event,
      topKeys,
      rawChatId,
      preservedWapilotChatId,
      parsedPhone: cleanPhone,
      payloadKeys: msgObj && typeof msgObj === 'object' ? Object.keys(msgObj).slice(0, 15) : [],
      isFromMe,
      convOk,
      msgOk,
      status: convOk && msgOk ? 'saved' : 'firestore_write_failed',
    }).catch(() => {});

    return res.status(200).json({ received: true, messageId: msgId, conversationId: convId, saved: convOk && msgOk });
  } catch (err: any) {
    console.error('[WAPilotWebhook] Error processing inbound event:', err);
    await upsertFirestoreDoc('settings', 'wapilot_webhook_debug', {
      receivedAt,
      status: 'exception',
      error: err?.message || 'Processing error',
    }).catch(() => {});
    return res.status(200).json({ received: true, error: err?.message || 'Processing error' });
  }
}
