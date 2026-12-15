import crypto from 'crypto';

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

let cachedToken: { token: string; expiresAt: number } | null = null;

function parseServiceAccount(): ServiceAccount | null {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (!raw) return null;
  let trimmed = raw.trim();

  // Strip accidental surrounding single/double quotes from env dashboard copy-paste
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.startsWith('{') || /^[A-Za-z0-9+/=\s]+$/.test(inner)) {
      trimmed = inner;
    }
  }

  const candidates = [trimmed];

  // Also support Base64-encoded service account JSON (common in Vercel env vars)
  if (!trimmed.startsWith('{')) {
    try {
      candidates.push(Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8'));
    } catch {
      // Ignore base64 decode failure
    }
  }

  // Also try fixing raw unescaped newlines inside private_key if pasted raw into Vercel UI
  if (trimmed.startsWith('{') && trimmed.includes('\n')) {
    candidates.push(trimmed.replace(/\r?\n/g, '\\n'));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && parsed.project_id && parsed.client_email && parsed.private_key) {
        return {
          project_id: String(parsed.project_id).trim(),
          client_email: String(parsed.client_email).trim(),
          private_key: String(parsed.private_key).replace(/\\n/g, '\n'),
        };
      }
    } catch {
      // Try next candidate
    }
  }

  console.error('[FirestoreRest] FIREBASE_SERVICE_ACCOUNT_KEY is set but could not be parsed as valid Service Account JSON.');
  return null;
}

export function hasServiceAccountConfig(): boolean {
  return parseServiceAccount() !== null;
}

export async function verifyServiceAccountAccess(): Promise<{ ok: boolean; error?: string }> {
  const sa = parseServiceAccount();
  if (!sa) {
    return { ok: false, error: 'FIREBASE_SERVICE_ACCOUNT_KEY is missing or could not be parsed as JSON/Base64.' };
  }
  try {
    await getGoogleAccessToken(sa);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to obtain Google OAuth access token from Service Account.' };
  }
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getGoogleAccessToken(sa: ServiceAccount): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt > nowSec + 60) {
    return cachedToken.token;
  }

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      exp: nowSec + 3600,
      iat: nowSec,
    })
  );

  const unsigned = `${header}.${claim}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(unsigned);
  const signature = base64UrlEncode(sign.sign(sa.private_key.replace(/\\n/g, '\n')));
  const jwt = `${unsigned}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  const tokenData: any = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(tokenData.error_description || 'Failed to obtain Google OAuth token');
  }

  cachedToken = {
    token: tokenData.access_token,
    expiresAt: nowSec + (tokenData.expires_in || 3600),
  };

  return tokenData.access_token;
}

function toFirestoreValue(val: unknown): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.filter((v) => v !== undefined).map((v) => toFirestoreValue(v)),
      },
    };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(val: Record<string, any>): any {
  if (!val) return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) {
    return (val.arrayValue?.values || []).map((v: any) => fromFirestoreValue(v));
  }
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) {
      out[k] = fromFirestoreValue(v as any);
    }
    return out;
  }
  return null;
}

const STATUS_RANK: Record<string, number> = {
  failed: 0,
  sending: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

/**
 * Upgrades outbound message status monotonically (sending -> sent -> delivered -> read)
 * for a given conversation (optionally matching a specific externalMessageId or all outbound messages up to a timestamp).
 */
export async function updateOutboundMessagesReceipt(params: {
  conversationId: string;
  customerId?: string;
  targetStatus: 'sent' | 'delivered' | 'read' | 'failed';
  externalMessageId?: string;
  upToTimestamp?: number;
}): Promise<number> {
  const sa = parseServiceAccount();
  if (!sa) return 0;

  const targetRank = STATUS_RANK[params.targetStatus] ?? 0;

  try {
    const token = await getGoogleAccessToken(sa);
    const url = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents:runQuery`;

    const queryMessagesByField = async (fieldPath: string, value: string) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'messages' }],
            where: {
              fieldFilter: {
                field: { fieldPath },
                op: 'EQUAL',
                value: { stringValue: value },
              },
            },
            select: {
              fields: [
                { fieldPath: 'senderType' },
                { fieldPath: 'status' },
                { fieldPath: 'timestamp' },
                { fieldPath: 'externalMessageId' },
              ],
            },
            limit: 120,
          },
        }),
      });
      if (!res.ok) return [] as any[];
      return (await res.json()) as any[];
    };

    let rows = await queryMessagesByField('conversationId', params.conversationId);
    const hasDocs = rows.some((r) => Boolean(r?.document?.name));
    if (!hasDocs && params.customerId) {
      rows = await queryMessagesByField('customerId', params.customerId);
    }

    const candidates: Array<{
      docId: string;
      currentStatus: string;
      ts: number;
      extId: string;
    }> = [];

    for (const row of rows) {
      const doc = row?.document;
      if (!doc?.name) continue;
      const senderType = doc.fields?.senderType?.stringValue || '';
      if (senderType !== 'employee') continue;

      const docNameParts = String(doc.name).split('/');
      const docId = docNameParts[docNameParts.length - 1];
      const currentStatus = doc.fields?.status?.stringValue || 'sent';
      const ts = Number(doc.fields?.timestamp?.integerValue || doc.fields?.timestamp?.doubleValue || 0);
      const extId = doc.fields?.externalMessageId?.stringValue || '';
      candidates.push({ docId, currentStatus, ts, extId });
    }

    if (candidates.length === 0) return 0;

    // 1. Try exact externalMessageId match first (if provided)
    let toUpdate = params.externalMessageId
      ? candidates.filter(
          (c) =>
            c.extId === params.externalMessageId ||
            c.docId === `msg_wp_${params.externalMessageId!.replace(/[^a-zA-Z0-9_-]/g, '_')}` ||
            c.docId === `msg_fb_${params.externalMessageId!.replace(/[^a-zA-Z0-9_-]/g, '_')}`
        )
      : [];

    // 2. For READ / DELIVERED watermarks or when externalMessageId doesn't match queue ID,
    // upgrade all eligible outbound messages up to upToTimestamp (exact WhatsApp behavior: reading chat marks all prior messages read)
    if (toUpdate.length === 0 || params.targetStatus === 'read') {
      const cutoff = params.upToTimestamp || Date.now() + 60_000;
      const watermarkMatches = candidates.filter((c) => c.ts <= cutoff);
      const mergedMap = new Map<string, (typeof candidates)[0]>();
      for (const item of [...toUpdate, ...watermarkMatches]) {
        mergedMap.set(item.docId, item);
      }
      toUpdate = Array.from(mergedMap.values());
    }

    // Filter to strictly monotonic status upgrades (never downgrade read -> delivered)
    const eligible = toUpdate.filter((c) => {
      if (params.targetStatus === 'failed') {
        return c.currentStatus === 'sending' || c.currentStatus === 'sent';
      }
      const currentRank = STATUS_RANK[c.currentStatus] ?? 0;
      return targetRank > currentRank;
    });

    if (eligible.length === 0) return 0;

    const now = Date.now();
    // Cap batch to the 25 most recent eligible messages to stay fast and conserve writes
    const recentEligible = eligible.sort((a, b) => b.ts - a.ts).slice(0, 25);

    const results = await Promise.all(
      recentEligible.map((item) =>
        upsertFirestoreDoc('messages', item.docId, {
          status: params.targetStatus,
          ...(params.targetStatus === 'delivered' ? { deliveredAt: now } : {}),
          ...(params.targetStatus === 'read' ? { readAt: now } : {}),
        })
      )
    );

    return results.filter(Boolean).length;
  } catch (err) {
    console.warn('[FirestoreRest] updateOutboundMessagesReceipt error:', err);
    return 0;
  }
}

export async function listConversationMessageIds(
  conversationId: string
): Promise<{ docIds: Set<string>; externalIds: Set<string> }> {
  const docIds = new Set<string>();
  const externalIds = new Set<string>();
  const sa = parseServiceAccount();
  if (!sa) return { docIds, externalIds };

  try {
    const token = await getGoogleAccessToken(sa);
    const url = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents:runQuery`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'messages' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'conversationId' },
              op: 'EQUAL',
              value: { stringValue: conversationId },
            },
          },
          select: {
            fields: [{ fieldPath: 'id' }, { fieldPath: 'externalMessageId' }],
          },
          limit: 200,
        },
      }),
    });

    if (!res.ok) return { docIds, externalIds };
    const rows: any[] = await res.json();
    for (const row of rows) {
      const doc = row?.document;
      if (!doc?.name) continue;
      const docNameParts = String(doc.name).split('/');
      const docId = docNameParts[docNameParts.length - 1];
      if (docId) docIds.add(docId);
      const extId = doc.fields?.externalMessageId?.stringValue;
      if (extId) externalIds.add(String(extId));
    }
  } catch {
    // Fallback to empty sets (individual doc check will still protect idempotency)
  }

  return { docIds, externalIds };
}

export class FirestoreQuotaExceededError extends Error {
  constructor(message = 'تم الوصول للحد اليومي المجاني لقاعدة بيانات Firebase Firestore (429 Quota Exceeded). يرجى الترقية إلى خطة Blaze في Firebase Console أو انتظار تصفير الحصة اليومية.') {
    super(message);
    this.name = 'FirestoreQuotaExceededError';
  }
}

export async function getFirestoreDoc(collection: string, docId: string): Promise<Record<string, any> | null> {
  const sa = parseServiceAccount();
  if (!sa) return null;
  const token = await getGoogleAccessToken(sa);
  const url = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/${collection}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 429) {
    throw new FirestoreQuotaExceededError();
  }
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const data: any = await res.json();
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(data.fields || {})) {
    out[k] = fromFirestoreValue(v as any);
  }
  return out;
}

export async function upsertFirestoreDoc(
  collection: string,
  docId: string,
  payload: Record<string, unknown>
): Promise<boolean> {
  const sa = parseServiceAccount();
  if (!sa) {
    console.error(`[FirestoreRest] Cannot upsert ${collection}/${docId}: FIREBASE_SERVICE_ACCOUNT_KEY is missing or invalid.`);
    return false;
  }
  const token = await getGoogleAccessToken(sa);

  const fields: Record<string, any> = {};
  const fieldPaths: string[] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
      fieldPaths.push(`updateMask.fieldPaths=${encodeURIComponent(k)}`);
    }
  }

  const query = fieldPaths.length ? `?${fieldPaths.join('&')}` : '';
  const url = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/${collection}/${encodeURIComponent(docId)}${query}`;

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });

  if (res.status === 429) {
    throw new FirestoreQuotaExceededError();
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error(`[FirestoreRest] PATCH ${collection}/${docId} failed (${res.status}):`, errText);
    return false;
  }

  return true;
}

const verifiedTokenCache = new Map<string, number>();
const VERIFIED_TOKEN_TTL_MS = 5 * 60 * 1000;

export async function verifyFirebaseIdToken(idToken: string): Promise<boolean> {
  const cachedUntil = verifiedTokenCache.get(idToken);
  if (cachedUntil && cachedUntil > Date.now()) {
    return true;
  }

  const apiKey = process.env.VITE_FIREBASE_API_KEY;
  if (!apiKey || apiKey.includes('your_')) {
    return true; // Skip check only if API key env is not set
  }
  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return false;
    const data: any = await res.json();
    const valid = Array.isArray(data.users) && data.users.length > 0;
    if (valid) {
      if (verifiedTokenCache.size > 200) {
        verifiedTokenCache.clear();
      }
      verifiedTokenCache.set(idToken, Date.now() + VERIFIED_TOKEN_TTL_MS);
    }
    return valid;
  } catch {
    return false;
  }
}
