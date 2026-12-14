import type { IncomingMessage, ServerResponse } from 'http';
import { verifyFirebaseIdToken } from '../../_lib/firestoreRest.js';
import { listWapilotInstances } from '../../_lib/wapilot.js';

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
  const isValidUser = await verifyFirebaseIdToken(idToken);
  if (!isValidUser) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Firebase token' });
  }

  try {
    const apiToken = String(req.body?.apiToken || process.env.WAPILOT_API_TOKEN || '').trim();
    const preferredInstanceId = String(req.body?.instanceId || process.env.WAPILOT_INSTANCE_ID || '').trim();

    if (!apiToken) {
      return res.status(400).json({
        success: false,
        error: 'يرجى إدخال WAPilot API Token أولاً.',
      });
    }

    const instances = await listWapilotInstances(apiToken);
    if (instances.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'تم التحقق من التوكن بنجاح ولكن لا توجد أي جلسة واتساب (Instance) نشطة في حساب WAPilot.',
        instances: [],
      });
    }

    const selected =
      (preferredInstanceId ? instances.find((i) => i.instanceId === preferredInstanceId) : undefined) ||
      instances.find((i) => /connect|open|active|ready|online/i.test(i.status || '')) ||
      instances[0];

    return res.status(200).json({
      success: true,
      selectedInstance: selected,
      instances,
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: err?.message || 'فشل الاتصال بـ WAPilot API. تأكد من صحة التوكن.',
    });
  }
}
