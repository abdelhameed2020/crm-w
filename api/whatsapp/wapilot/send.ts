import type { IncomingMessage, ServerResponse } from 'http';
import { verifyFirebaseIdToken } from '../../_lib/firestoreRest.js';
import {
  normalizeWapilotChatId,
  resolveWapilotConfig,
  WAPILOT_BASE,
} from '../../_lib/wapilot.js';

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

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Missing Firebase token' });
  }
  const idToken = authHeader.split('Bearer ')[1].trim();

  try {
    const {
      recipientPhone,
      content,
      mediaUrl,
      mediaType,
      mediaBase64,
      fileName,
      mimeType,
      apiToken,
      instanceId,
      idempotencyKey,
    } = req.body || {};

    if (!recipientPhone || (!content && !mediaUrl && !mediaBase64)) {
      return res.status(400).json({
        success: false,
        error: 'رقم المستلم ومحتوى الرسالة أو المرفق مطلوبان.',
      });
    }

    const [isValidUser, wapilotCfg] = await Promise.all([
      verifyFirebaseIdToken(idToken),
      resolveWapilotConfig({ apiToken, instanceId }),
    ]);

    if (!isValidUser) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Firebase token' });
    }

    const chatId = normalizeWapilotChatId(recipientPhone);
    if (!chatId || chatId.length < 8) {
      return res.status(400).json({
        success: false,
        error: `رقم الهاتف غير صالح للإرسال عبر WAPilot: ${recipientPhone}`,
      });
    }

    const baseHeaders: Record<string, string> = {
      token: wapilotCfg.apiToken,
      Accept: 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': String(idempotencyKey).slice(0, 255) } : {}),
    };

    const instPath = encodeURIComponent(wapilotCfg.instanceId);

    // 1. Media attachment (base64 upload or public URL)
    if (mediaBase64 || mediaUrl) {
      const mType =
        mediaType === 'image' || mediaType === 'video' || mediaType === 'audio'
          ? mediaType
          : 'document';

      const route =
        mType === 'image'
          ? 'send-image'
          : mType === 'video'
          ? 'send-video'
          : mType === 'audio'
          ? 'send-voice'
          : 'send-file';

      const endpoint = `${WAPILOT_BASE}/${instPath}/${route}`;
      const caption =
        content && !String(content).startsWith('[صورة]') && !String(content).startsWith('[ملف')
          ? String(content).trim()
          : '';

      let wpRes: Response;
      let wpData: any = {};

      const formatWapilotError = (data: any, status: number): string => {
        const base = data?.message || data?.error || `WAPilot media send failed (HTTP ${status})`;
        if (data?.errors && typeof data.errors === 'object') {
          const details = Object.entries(data.errors)
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
            .join(' | ');
          if (details) return `${base} (${details})`;
        }
        return String(base);
      };

      if (mediaBase64 && !mediaUrl) {
        const clean = String(mediaBase64).includes(',')
          ? String(mediaBase64).split(',')[1]
          : String(mediaBase64);
        const safeMime = mimeType || (mType === 'image' ? 'image/jpeg' : 'application/octet-stream');
        const safeName = fileName || `attachment.${mType === 'image' ? 'jpg' : 'bin'}`;
        const buffer = Buffer.from(clean, 'base64');
        const blob = new Blob([buffer], { type: safeMime });

        // Try multipart/form-data with standard `media` field first, then retry with `file` if 422 validation fails
        const tryMultipart = async (field: string) => {
          const form = new FormData();
          form.append('chat_id', chatId);
          if (caption) form.append('caption', caption);
          form.append(field, blob, safeName);
          const r = await fetch(endpoint, { method: 'POST', headers: baseHeaders, body: form });
          const d: any = await r.json().catch(() => ({}));
          return { r, d };
        };

        let attempt = await tryMultipart('media');
        if (!attempt.r.ok && attempt.r.status === 422) {
          attempt = await tryMultipart('file');
        }
        if (!attempt.r.ok && attempt.r.status === 422) {
          // Last attempt: JSON payload with base64 media object / data URI
          const dataUri = `data:${safeMime};base64,${clean}`;
          const r = await fetch(endpoint, {
            method: 'POST',
            headers: { ...baseHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: chatId,
              media: dataUri,
              media_url: dataUri,
              file: { mimetype: safeMime, filename: safeName, data: clean },
              ...(caption ? { caption } : {}),
            }),
          });
          const d: any = await r.json().catch(() => ({}));
          attempt = { r, d };
        }
        wpRes = attempt.r;
        wpData = attempt.d;
      } else {
        wpRes = await fetch(endpoint, {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            media_url: mediaUrl,
            media: mediaUrl,
            url: mediaUrl,
            ...(caption ? { caption } : {}),
            ...(fileName ? { filename: fileName } : {}),
          }),
        });
        wpData = await wpRes.json().catch(() => ({}));
      }

      if (!wpRes.ok || wpData?.error || wpData?.success === false || wpData?.ok === false) {
        return res.status(wpRes.ok ? 400 : wpRes.status).json({
          success: false,
          error: formatWapilotError(wpData, wpRes.status),
          wapilotResponse: wpData,
        });
      }

      return res.status(200).json({
        success: true,
        externalMessageId: String(wpData?.message_id || wpData?.id || wpData?.data?.id || `wp_${Date.now()}`),
        deliveredAt: Date.now(),
      });
    }

    // 2. Standard Text Message (POST /api/v2/{instance_id}/send-message)
    const endpoint = `${WAPILOT_BASE}/${instPath}/send-message`;
    const wpRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: String(content),
      }),
    });

    const wpData: any = await wpRes.json().catch(() => ({}));
    const isExplicitFailure =
      !wpRes.ok ||
      Boolean(wpData?.error) ||
      wpData?.success === false ||
      wpData?.ok === false ||
      String(wpData?.status || '').toLowerCase() === 'error' ||
      String(wpData?.status || '').toLowerCase() === 'failed';

    if (isExplicitFailure) {
      return res.status(wpRes.ok ? 400 : wpRes.status).json({
        success: false,
        error:
          wpData?.message ||
          wpData?.error ||
          `فشل إرسال الرسالة عبر WAPilot (HTTP ${wpRes.status})`,
        wapilotResponse: wpData,
      });
    }

    return res.status(200).json({
      success: true,
      externalMessageId: String(
        wpData?.message_id || wpData?.id || wpData?.data?.message_id || wpData?.data?.id || `wp_${Date.now()}`
      ),
      wapilotStatus: wpData?.status || wpData?.data?.status || 'queued',
      instanceId: wapilotCfg.instanceId,
      chatId,
      deliveredAt: Date.now(),
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'حدث خطأ أثناء إرسال الرسالة عبر WAPilot API',
    });
  }
}
