const GRAPH_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

export interface ResolvedMessengerPage {
  pageId: string;
  pageName: string;
  pageAccessToken: string;
}

let cachedPage: (ResolvedMessengerPage & { sourceToken: string; cachedAt: number }) | null = null;
const CACHE_TTL_MS = 30 * 60 * 1000;

/**
 * Resolves a dedicated Facebook Page ID and Page Access Token from META_MESSENGER_PAGE_ACCESS_TOKEN.
 * Works seamlessly whether META_MESSENGER_PAGE_ACCESS_TOKEN is:
 *  - a direct Page Access Token, OR
 *  - a Meta Business System User Token (automatically exchanges via /{pageId}?fields=access_token or /me/accounts).
 */
export async function resolveMessengerPage(preferredPageId?: string): Promise<ResolvedMessengerPage> {
  const rawToken = (process.env.META_MESSENGER_PAGE_ACCESS_TOKEN || '').trim();
  const cleanPreferred = (preferredPageId || '').trim();
  const normalizedPreferred = cleanPreferred && cleanPreferred !== 'default' ? cleanPreferred : '';
  const envPageId = normalizedPreferred || (process.env.META_MESSENGER_PAGE_ID || '').trim();

  if (!rawToken) {
    throw new Error('META_MESSENGER_PAGE_ACCESS_TOKEN is not configured on Vercel server');
  }

  // Reuse cached Page ID & Page Access Token immediately for the same source token
  if (
    cachedPage &&
    cachedPage.sourceToken === rawToken &&
    Date.now() - cachedPage.cachedAt < CACHE_TTL_MS
  ) {
    return {
      pageId: cachedPage.pageId,
      pageName: cachedPage.pageName,
      pageAccessToken: cachedPage.pageAccessToken,
    };
  }

  // 1. If we have a Page ID, try fetching /{pageId}?fields=id,name,access_token directly
  if (envPageId) {
    try {
      const res = await fetch(
        `${GRAPH_BASE}/${encodeURIComponent(envPageId)}?fields=id,name,access_token&access_token=${encodeURIComponent(rawToken)}`
      );
      const data: any = await res.json();
      if (res.ok && !data.error && data.id) {
        const resolved: ResolvedMessengerPage = {
          pageId: String(data.id),
          pageName: String(data.name || 'صفحة فيسبوك'),
          pageAccessToken:
            typeof data.access_token === 'string' && data.access_token.trim()
              ? data.access_token.trim()
              : rawToken,
        };
        cachedPage = { ...resolved, sourceToken: rawToken, cachedAt: Date.now() };
        return resolved;
      }
    } catch {
      // Fall through to /me/accounts discovery
    }
  }

  // 2. Discover pages via /me/accounts (handles System User tokens & User tokens)
  let accountsErrMsg = '';
  try {
    const accRes = await fetch(
      `${GRAPH_BASE}/me/accounts?fields=id,name,access_token&limit=25&access_token=${encodeURIComponent(rawToken)}`
    );
    const accData: any = await accRes.json();
    if (accRes.ok && Array.isArray(accData.data) && accData.data.length > 0) {
      const matched =
        accData.data.find((p: any) => String(p.id) === envPageId) || accData.data[0];
      if (matched?.id) {
        const resolved: ResolvedMessengerPage = {
          pageId: String(matched.id),
          pageName: String(matched.name || 'صفحة فيسبوك'),
          pageAccessToken:
            typeof matched.access_token === 'string' && matched.access_token.trim()
              ? matched.access_token.trim()
              : rawToken,
        };
        cachedPage = { ...resolved, sourceToken: rawToken, cachedAt: Date.now() };
        return resolved;
      }
    } else if (accData?.error?.message) {
      accountsErrMsg = String(accData.error.message);
    }
  } catch {
    // Fall through to /me check
  }

  // 3. Check if rawToken is ALREADY a direct Page Access Token via /me
  try {
    const meRes = await fetch(
      `${GRAPH_BASE}/me?fields=id,name,category&access_token=${encodeURIComponent(rawToken)}`
    );
    const meData: any = await meRes.json();
    if (meRes.ok && meData?.id && (Boolean(meData.category) || accountsErrMsg.includes('node type (Page)'))) {
      const resolved: ResolvedMessengerPage = {
        pageId: String(meData.id),
        pageName: String(meData.name || 'صفحة فيسبوك'),
        pageAccessToken: rawToken,
      };
      cachedPage = { ...resolved, sourceToken: rawToken, cachedAt: Date.now() };
      return resolved;
    }
  } catch {
    // Ignore
  }

  // 4. Last fallback if envPageId was provided
  if (envPageId) {
    return {
      pageId: envPageId,
      pageName: 'صفحة فيسبوك',
      pageAccessToken: rawToken,
    };
  }

  throw new Error(
    'Could not resolve a Facebook Page Access Token from META_MESSENGER_PAGE_ACCESS_TOKEN. Ensure the Page is assigned to the System User with Full Control.'
  );
}
