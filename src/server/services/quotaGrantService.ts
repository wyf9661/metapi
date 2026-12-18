import {
  computeGrantSummary,
  parseSiteQuotaGrantConfig,
  resolveGrantUrl,
  type GrantSummary,
  type SiteQuotaGrantConfig,
} from '../shared/siteQuotaGrant.js';
import { getCredentialModeFromExtraConfig, resolveProxyUrlFromExtraConfig } from './accountExtraConfig.js';
import { withSiteRecordProxyRequestInit } from './siteProxy.js';
import { fetchWithManagementTimeout } from './platforms/upstreamRequestTimeout.js';

const MAX_RESPONSE_BYTES = 64 * 1024;
type Site = Parameters<typeof withSiteRecordProxyRequestInit>[0] & { url: string };
type Account = { accessToken: string; extraConfig: string | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

type BoundedResponse = {
  headers: { get(name: string): string | null };
  body?: { getReader(): { read(): Promise<{ value?: Uint8Array; done: boolean }>; cancel(): Promise<void> } } | null;
};

async function readBoundedJson(response: BoundedResponse): Promise<Record<string, unknown>> {
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('response size');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('response size');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isRecord(parsed)) throw new Error('invalid JSON object');
  return parsed;
}

/**
 * Fetch a site's quota-grant document using the account's web session. The
 * request is same-origin, bounded, timeout-limited, and strips all credential
 * headers from site custom headers before attaching the account token.
 */
// Init/response are intentionally loose: platform adapters use undici types
// while the default path uses DOM ones. A provided fetcher returns the parsed
// JSON payload directly (it owns transport/HTTP error handling); the default
// path fetches a Response and bounded-reads it.
export type GrantFetcher = (url: string, init: unknown) => Promise<unknown>;

export async function readQuotaGrant(params: {
  site: Site;
  account: Account;
  config: SiteQuotaGrantConfig | string;
  now?: Date;
  /**
   * New-API platform user id. Modified forks scope /api/user/* reads to the
   * bearer token; passing the id also sets the New-API-User identity header,
   * which several forks require for admin-scoped reads.
   */
  platformUserId?: number;
  /**
   * Optional transport override. Platform adapters pass their shield/cookie
   * aware fetch here so sites that reject plain bearer reads still work; the
   * default is a bounded direct fetch.
   */
  fetcher?: GrantFetcher;
}): Promise<GrantSummary> {
  const config = typeof params.config === 'string' ? parseSiteQuotaGrantConfig(params.config) : params.config;
  if (!config || !config.enabled) throw new Error('quota grant disabled');

  const credentialMode = getCredentialModeFromExtraConfig(params.account.extraConfig);
  if (credentialMode === 'apikey') throw new Error('session credential required for quota grant');
  const token = (params.account.accessToken || '').trim();
  if (!token) throw new Error('missing web session token');

  const url = resolveGrantUrl(params.site.url, config.request.path);
  const init = withSiteRecordProxyRequestInit(params.site, {
    method: 'GET',
    headers: { accept: 'application/json', ...(config.request.headers || {}) },
    signal: AbortSignal.timeout(15_000),
    redirect: 'manual',
  }, resolveProxyUrlFromExtraConfig(params.account.extraConfig));
  const headers = new Headers(init.headers as HeadersInit);
  for (const key of [
    'authorization', 'cookie', 'host', 'proxy-authorization', 'x-api-key', 'api-key',
    'x-auth-token', 'new-api-user', 'veloera-user', 'voapi-user', 'user-id', 'x-user-id',
    'rix-api-user', 'neo-api-user', 'x-forwarded-for', 'x-real-ip',
  ]) headers.delete(key);
  headers.set('authorization', `Bearer ${token}`);
  if (typeof params.platformUserId === 'number' && Number.isFinite(params.platformUserId)) {
    headers.set('new-api-user', String(Math.trunc(params.platformUserId)));
  }
  const requestInit = {
    ...init,
    headers: Object.fromEntries(headers),
    redirect: 'manual' as const,
  };
  let payload: Record<string, unknown>;
  if (params.fetcher) {
    // A platform fetcher (e.g. the shield/cookie-aware adapter path) returns
    // the parsed JSON payload directly and throws on transport/HTTP errors,
    // so there is no Response to bound-read here.
    const parsed = await params.fetcher(url, requestInit);
    if (!isRecord(parsed)) throw new Error('grant response is not a JSON object');
    payload = parsed;
  } else {
    const response = (await fetchWithManagementTimeout(url, requestInit)) as BoundedResponse & { ok: boolean; status: number };
    if (!response.ok) throw new Error(`grant HTTP ${response.status}`);
    payload = await readBoundedJson(response);
  }
  return computeGrantSummary(payload, config, params.now ?? new Date());
}
