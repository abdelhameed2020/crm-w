import type { IncomingMessage, ServerResponse } from 'http';
import { verifyFirebaseIdToken } from '../_lib/firestoreRest.js';
import { resolveMessengerPage } from '../_lib/metaMessenger.js';

const GRAPH_VERSION = 'v21.0';

interface VercelRequest extends IncomingMessage {
  body?: any;
}

interface VercelResponse extends ServerResponse {
  status(code: number): VercelResponse;
  json(data: unknown): void;
}

function isThreadControlError(errData: any): boolean {
  const err = errData?.error;
  if (!err) return false;
  const subcode = Number(err.error_subcode);
  if (subcode === 2018065 || subcode === 2018109) return true;
  const msg = String(err.message || '');
  return Number(err.code) === 10 && /controlling this thread|يتحكم حالياً|thread control|handover/i.test(msg);
}

async function tryTakeThreadControl(
  pageId: string,
  pageAccessToken: string,
  recipientId: string
): Promise<boolean> {
  try {
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(pageId)}/take_thread_control?access_token=${encodeURIComponent(pageAccessToken)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientId },
        metadata: 'Human agent reply from OmniCRM',
      }),
    });
    const data: any = await res.json();
    return res.ok && !data.error;
  } catch {
    return false;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const pageAccessToken = process.env.META_MESSENGER_PAGE_ACCESS_TOKEN;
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
    const { recipientId, pageId: requestedPageId, content, mediaUrl, mediaType, mediaBase64, fileName, mimeType } = req.body || {};
    if (!recipientId || (!content && !mediaUrl && !mediaBase64)) {
      return res.status(400).json({
        success: false,
        error: 'recipientId and message content or media are required',
      });
    }

    // Verify Firebase token and resolve Page Access Token in parallel for minimum latency
    const [isValidUser, resolvedPage] = await Promise.all([
      verifyFirebaseIdToken(idToken),
      resolveMessengerPage(requestedPageId),
    ]);
    if (!isValidUser) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Firebase token' });
    }

    const endpoint = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(resolvedPage.pageId)}/messages?access_token=${encodeURIComponent(resolvedPage.pageAccessToken)}`;

    if (mediaBase64) {
      const type =
        mediaType === 'image' || mediaType === 'video' || mediaType === 'audio' ? mediaType : 'file';
      const clean = String(mediaBase64).includes(',')
        ? String(mediaBase64).split(',')[1]
        : String(mediaBase64);
      const buffer = Buffer.from(clean, 'base64');
      const blob = new Blob([buffer], { type: mimeType || 'application/octet-stream' });

      const buildFormData = () => {
        const formData = new FormData();
        formData.append('recipient', JSON.stringify({ id: recipientId }));
        formData.append('messaging_type', 'RESPONSE');
        formData.append(
          'message',
          JSON.stringify({
            attachment: {
              type,
              payload: { is_reusable: true },
            },
          })
        );
        formData.append('filedata', blob, fileName || 'attachment');
        return formData;
      };

      let uploadRes = await fetch(endpoint, { method: 'POST', body: buildFormData() });
      let uploadData: any = await uploadRes.json();

      if ((!uploadRes.ok || uploadData.error) && isThreadControlError(uploadData)) {
        const tookControl = await tryTakeThreadControl(
          resolvedPage.pageId,
          resolvedPage.pageAccessToken,
          recipientId
        );
        if (tookControl) {
          uploadRes = await fetch(endpoint, { method: 'POST', body: buildFormData() });
          uploadData = await uploadRes.json();
        }
      }

      if (!uploadRes.ok || uploadData.error) {
        const errMsg = isThreadControlError(uploadData)
          ? 'تطبيق آخر (مثل وكيل الذكاء الاصطناعي Business AI أو Page Inbox) يتحكم حالياً في المحادثة. من إعدادات صفحة فيسبوك ← المراسلة المتقدمة (Advanced Messaging) ← Handover Protocol، اجعل تطبيق الـ CRM هو المستلم الأساسي (Primary Receiver) أو أوقف وكيل الذكاء الاصطناعي للمحادثة.'
          : uploadData?.error?.message || 'Messenger attachment send failed';
        return res.status(uploadRes.status || 400).json({
          success: false,
          error: errMsg,
        });
      }

      if (content && !String(content).startsWith('[صورة]') && !String(content).startsWith('[ملف')) {
        await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipient: { id: recipientId },
            messaging_type: 'RESPONSE',
            message: { text: content },
          }),
        });
      }

      return res.status(200).json({
        success: true,
        externalMessageId: uploadData.message_id,
        deliveredAt: Date.now(),
      });
    }

    const messagePayload =
      mediaUrl && mediaType
        ? {
            attachment: {
              type:
                mediaType === 'image' || mediaType === 'video' || mediaType === 'audio'
                  ? mediaType
                  : 'file',
              payload: { url: mediaUrl, is_reusable: true },
            },
          }
        : { text: content };

    const sendJsonMessage = () =>
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: recipientId },
          messaging_type: 'RESPONSE',
          message: messagePayload,
        }),
      });

    let metaRes = await sendJsonMessage();
    let metaData: any = await metaRes.json();

    if ((!metaRes.ok || metaData.error) && isThreadControlError(metaData)) {
      const tookControl = await tryTakeThreadControl(
        resolvedPage.pageId,
        resolvedPage.pageAccessToken,
        recipientId
      );
      if (tookControl) {
        metaRes = await sendJsonMessage();
        metaData = await metaRes.json();
      }
    }

    if (!metaRes.ok || metaData.error) {
      const errMsg = isThreadControlError(metaData)
        ? 'تطبيق آخر (مثل وكيل الذكاء الاصطناعي Business AI أو Page Inbox) يتحكم حالياً في المحادثة. من إعدادات صفحة فيسبوك ← المراسلة المتقدمة (Advanced Messaging) ← Handover Protocol، اجعل تطبيق الـ CRM هو المستلم الأساسي (Primary Receiver) أو أوقف وكيل الذكاء الاصطناعي للمحادثة.'
        : metaData?.error?.message || 'Messenger Graph API send failed';
      return res.status(metaRes.status || 400).json({
        success: false,
        error: errMsg,
      });
    }

    return res.status(200).json({
      success: true,
      externalMessageId: metaData.message_id,
      deliveredAt: Date.now(),
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Internal server error while sending Messenger message',
    });
  }
}
