const WAPILOT_BASE = 'https://api.wapilot.net/api/v2';

export interface WapilotInstanceInfo {
  instanceId: string; // instance_uniquename (required by WAPilot v2 path params)
  name?: string;
  phone?: string;
  status?: string;
  type?: string;
}

let cachedInstance: { token: string; instance: WapilotInstanceInfo; cachedAt: number } | null = null;
const CACHE_TTL_MS = 15 * 60 * 1000;

export function normalizeWapilotChatId(phoneOrChatId: string): string {
  const raw = String(phoneOrChatId || '').trim();
  if (!raw) return '';

  // Preserve explicit WhatsApp JID suffixes (@lid, @c.us, @s.whatsapp.net) verbatim!
  if (raw.includes('@')) {
    const [left, domain] = raw.split('@');
    const digits = left.replace(/[^\d]/g, '');
    if (!digits) return raw;
    return `${digits}@${domain.trim()}`;
  }

  let digits = raw.replace(/[^\d]/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  // Auto-normalize Egyptian local numbers (01xxxxxxxxx -> 201xxxxxxxxx)
  if (digits.length === 11 && digits.startsWith('01')) {
    digits = `2${digits}`;
  }

  // WhatsApp Linked IDs (LIDs) are 14–15+ digits (whereas real E.164 phone numbers are <= 13 digits).
  // Sending a bare 14–15 digit LID without @lid causes WAPilot to route it as a fake phone number!
  if (digits.length >= 14) {
    return `${digits}@lid`;
  }

  return digits;
}

export function extractInstanceList(rawPayload: any): WapilotInstanceInfo[] {
  const candidates = Array.isArray(rawPayload)
    ? rawPayload
    : Array.isArray(rawPayload?.data)
    ? rawPayload.data
    : Array.isArray(rawPayload?.instances)
    ? rawPayload.instances
    : Array.isArray(rawPayload?.data?.instances)
    ? rawPayload.data.instances
    : [];

  return candidates
    .map((item: any): WapilotInstanceInfo | null => {
      const uniqueName = String(
        item?.instance_uniquename ||
          item?.instance_id ||
          item?.unique_name ||
          item?.uid ||
          ''
      ).trim();
      if (!uniqueName) return null;
      return {
        instanceId: uniqueName,
        name: String(item?.name || item?.instance_name || item?.title || uniqueName),
        phone: String(item?.phone || item?.phone_number || item?.wid || '').replace(/@.*/, '') || undefined,
        status: String(item?.status || item?.connection_status || item?.state || 'connected'),
        type: String(item?.type || item?.provider || item?.channel || 'qr'),
      };
    })
    .filter((x: WapilotInstanceInfo | null): x is WapilotInstanceInfo => x !== null);
}

export async function listWapilotInstances(apiToken: string): Promise<WapilotInstanceInfo[]> {
  const res = await fetch(`${WAPILOT_BASE}/instances`, {
    method: 'GET',
    headers: {
      token: apiToken,
      Accept: 'application/json',
    },
  });

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = data?.message || data?.error || `WAPilot API error (HTTP ${res.status})`;
    throw new Error(String(errMsg));
  }

  return extractInstanceList(data);
}

export async function resolveWapilotConfig(overrides?: {
  apiToken?: string;
  instanceId?: string;
}): Promise<{ apiToken: string; instanceId: string; instance?: WapilotInstanceInfo }> {
  const apiToken = (overrides?.apiToken || process.env.WAPILOT_API_TOKEN || '').trim();
  const explicitInstance = (overrides?.instanceId || process.env.WAPILOT_INSTANCE_ID || '').trim();

  if (!apiToken) {
    throw new Error('لم يتم تهيئة رمز WAPilot API Token في الإعدادات أو في متغيرات Vercel (WAPILOT_API_TOKEN).');
  }

  // If explicit instance_uniquename is provided and non-numeric, use it directly
  if (explicitInstance && !/^\d+$/.test(explicitInstance)) {
    return { apiToken, instanceId: explicitInstance };
  }

  if (
    cachedInstance &&
    cachedInstance.token === apiToken &&
    Date.now() - cachedInstance.cachedAt < CACHE_TTL_MS
  ) {
    return {
      apiToken,
      instanceId: cachedInstance.instance.instanceId,
      instance: cachedInstance.instance,
    };
  }

  const instances = await listWapilotInstances(apiToken);
  if (instances.length === 0) {
    throw new Error('رمز WAPilot صالح ولكن لا توجد أي جلسة واتساب (Instance) مربوطة في حسابك حالياً.');
  }

  const chosen =
    (explicitInstance ? instances.find((i) => i.instanceId === explicitInstance) : undefined) ||
    instances.find((i) => /connect|open|active|ready|online/i.test(i.status || '')) ||
    instances[0];

  cachedInstance = { token: apiToken, instance: chosen, cachedAt: Date.now() };
  return { apiToken, instanceId: chosen.instanceId, instance: chosen };
}

export { WAPILOT_BASE };
