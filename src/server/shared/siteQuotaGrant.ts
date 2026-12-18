import { z } from 'zod';

/**
 * Declarative "quota grant" reader.
 *
 * Some new-api derivatives hand out timed quota instead of permanent balance:
 * a check-in mints a quota "grant" that carries an amount and an expiry. On
 * these sites the daily grant is the routing allowance: when every unexpired
 * grant is spent (or about to expire), the account stops receiving routed
 * traffic and the permanent balance is left untouched (gate "B"). A site may
 * explicitly opt into overflowing to the permanent balance instead.
 *
 * The reader is intentionally protocol-agnostic: it knows only how to fetch a
 * JSON document, pick a list (or a single object) of grant items, read an
 * amount and an expiry from each item, and sum the unexpired amounts. All
 * site-specific differences (paths, field names, units) live in config values,
 * never in code.
 */

const forbiddenSegments = new Set(['__proto__', 'prototype', 'constructor']);
export const quotaGrantFieldPath = z.string().max(160)
  .refine(
    (value) => value.split('.').every((part) => /^[a-zA-Z_][\w-]*$/.test(part) && !forbiddenSegments.has(part)),
    'Invalid grant field path',
  );

function validPath(value: string): boolean {
  return value.startsWith('/') && !value.startsWith('//')
    && !/[\\\s\x00-\x1f\x7f]/.test(value)
    && !/%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i.test(value);
}

const endpointPath = z.string().min(1).max(2048).refine(validPath, 'Use a root-relative path without credentials');
const safeHeaderNames = new Set(['user-agent', 'accept-language', 'origin', 'referer', 'x-requested-with']);
const headersSchema = z.record(z.string(), z.string().max(500).refine((value) => !/[\r\n\x00]/.test(value)))
  .refine(
    (headers) => Object.keys(headers).length <= 8 && Object.keys(headers).every((key) => safeHeaderNames.has(key.toLowerCase())),
    'Unsupported grant request header',
  );

export const QUOTA_GRANT_MODES = ['sum-unexpired'] as const;
export type QuotaGrantMode = typeof QUOTA_GRANT_MODES[number];

/**
 * `itemsPath` points either to an array of grant items or to a single item
 * object (both shapes are normalised to a list by the reader). `amountPath`
 * and `expiresAtPath` are evaluated relative to each item.
 */
export const siteQuotaGrantConfigSchema = z.object({
  version: z.literal(1),
  enabled: z.literal(true),
  mode: z.literal('sum-unexpired'),
  request: z.object({
    method: z.literal('GET'),
    path: endpointPath,
    headers: headersSchema.optional(),
  }).strict(),
  itemsPath: quotaGrantFieldPath,
  amountPath: quotaGrantFieldPath,
  expiresAtPath: quotaGrantFieldPath,
  // Raw amount unit -> USD conversion. new-api stores quota units where
  // 500000 units = 1 USD. Defaults to that, but is configurable so a
  // differently-scaled site can supply its own divisor.
  divisor: z.number().finite().positive().max(1_000_000_000).default(500_000),
  // Optional cap for a single grant amount after conversion; guards against a
  // malformed upstream value ballooning the spendable balance.
  maxAmount: z.number().finite().positive().max(1_000_000_000).optional(),
  // Treat a grant as unusable this many seconds before it actually expires, so
  // routing never picks an account whose grant is about to vanish mid-flight.
  expiryBufferSeconds: z.number().int().min(0).max(86_400).default(0),
  // Gate "B": stop routing once the unexpired grants no longer cover this many
  // expected requests. Defaults to 2 — the user explicitly prefers dropping
  // out early over letting traffic spill into the permanent balance.
  reserveRequests: z.number().int().min(0).max(100).default(2),
  // The exception to gate "B": when true, traffic may overflow into the
  // permanent balance after the grants are spent. Default false — grants only.
  allowPermanentOverflow: z.boolean().default(false),
}).strict();

export type SiteQuotaGrantConfig = z.infer<typeof siteQuotaGrantConfigSchema>;

function assertBounded(value: unknown, depth = 0): void {
  if (depth > 12) throw new Error('Grant configuration is too deeply nested');
  if (Array.isArray(value)) {
    if (value.length > 30) throw new Error('Grant configuration list is too large');
    for (const item of value) assertBounded(item, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (forbiddenSegments.has(key)) throw new Error('Invalid grant configuration property');
      assertBounded(item, depth + 1);
    }
  }
}

export function parseSiteQuotaGrantConfig(input: unknown): SiteQuotaGrantConfig | null {
  if (input == null || input === '') return null;
  const value = typeof input === 'string' ? JSON.parse(input) as unknown : input;
  const serialized = JSON.stringify(value);
  if (!serialized || serialized.length > 16_000) throw new Error('Quota grant configuration exceeds 16 KB');
  assertBounded(value);
  return siteQuotaGrantConfigSchema.parse(value);
}

/** Convenience builder used by the setup UI and tests. */
export function createQuotaGrantConfig(input: {
  path: string;
  itemsPath: string;
  amountPath: string;
  expiresAtPath: string;
  divisor?: number;
  maxAmount?: number;
  expiryBufferSeconds?: number;
  reserveRequests?: number;
  allowPermanentOverflow?: boolean;
  headers?: Record<string, string>;
}): SiteQuotaGrantConfig {
  return siteQuotaGrantConfigSchema.parse({
    version: 1,
    enabled: true,
    mode: 'sum-unexpired',
    request: { method: 'GET', path: input.path, ...(input.headers ? { headers: input.headers } : {}) },
    itemsPath: input.itemsPath,
    amountPath: input.amountPath,
    expiresAtPath: input.expiresAtPath,
    ...(input.divisor != null ? { divisor: input.divisor } : {}),
    ...(input.maxAmount != null ? { maxAmount: input.maxAmount } : {}),
    ...(input.expiryBufferSeconds != null ? { expiryBufferSeconds: input.expiryBufferSeconds } : {}),
    ...(input.reserveRequests != null ? { reserveRequests: input.reserveRequests } : {}),
    ...(input.allowPermanentOverflow != null ? { allowPermanentOverflow: input.allowPermanentOverflow } : {}),
  });
}

/** Safe nested field read; never walks prototype/forbidden segments. */
export function getQuotaGrantField(input: unknown, path: string): unknown {
  let current = input;
  for (const key of path.split('.')) {
    if (forbiddenSegments.has(key) || !current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, key)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function asItemList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.slice(0, 500);
  if (value && typeof value === 'object') return [value];
  return [];
}

/**
 * Interpret an expiry timestamp. Accepts Unix seconds or milliseconds, and
 * ISO date strings. Anything unparseable makes the grant expire immediately
 * (fail closed: an unknown expiry must never keep a grant spendable).
 */
export function parseGrantExpiryMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // new-api uses Unix seconds (~1.7e9); milliseconds are ~1.7e12.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value.trim());
    if (Number.isFinite(numeric)) return parseGrantExpiryMs(numeric);
    const parsed = Date.parse(value.trim());
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export type GrantBucket = { amount: number; expiresAt: number };
export type GrantSummary = {
  amount: number;
  activeCount: number;
  totalCount: number;
  expiresAt: number | null; // ms of the nearest still-active grant
  buckets: GrantBucket[];
  bufferMs: number;
  reserveRequests: number;
  allowPermanentOverflow: boolean;
};

/**
 * Sum every grant whose expiry is strictly in the future (beyond the buffer).
 * Amounts are divided by `divisor` and optional per-grant `maxAmount` cap
 * applied. This is the only algorithm in the pipeline; per-site differences
 * are all config paths/values.
 */
export function computeGrantSummary(payload: unknown, config: SiteQuotaGrantConfig, now = new Date()): GrantSummary {
  const items = asItemList(getQuotaGrantField(payload, config.itemsPath));
  const nowMs = now.getTime();
  const bufferMs = (config.expiryBufferSeconds || 0) * 1000;
  let amount = 0;
  let activeCount = 0;
  let nearestExpiry: number | null = null;
  const buckets: GrantBucket[] = [];

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawAmount = Number(getQuotaGrantField(item, config.amountPath));
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) continue;
    const expiryMs = parseGrantExpiryMs(getQuotaGrantField(item, config.expiresAtPath));
    if (expiryMs == null || expiryMs <= nowMs + bufferMs) continue;

    let converted = rawAmount / config.divisor;
    if (config.maxAmount != null && converted > config.maxAmount) converted = config.maxAmount;
    if (!Number.isFinite(converted) || converted <= 0) continue;
    converted = Math.round(converted * 1_000_000) / 1_000_000;
    amount += converted;
    activeCount += 1;
    if (nearestExpiry == null || expiryMs < nearestExpiry) nearestExpiry = expiryMs;
    if (buckets.length < 50) buckets.push({ amount: converted, expiresAt: expiryMs });
  }

  const rounded = Math.round(amount * 1_000_000) / 1_000_000;
  return {
    amount: rounded,
    activeCount,
    totalCount: items.length,
    expiresAt: nearestExpiry,
    buckets,
    bufferMs,
    reserveRequests: config.reserveRequests ?? 2,
    allowPermanentOverflow: config.allowPermanentOverflow ?? false,
  };
}

export type CachedGrantState = {
  buckets: GrantBucket[];
  bufferMs: number;
  reserveRequests: number;
  allowPermanentOverflow: boolean;
};

/** Read the cached grant state from an account's extraConfig; null when absent. */
export function readCachedGrantState(extraConfig: string | null | undefined): CachedGrantState | null {
  if (!extraConfig) return null;
  try {
    const parsed = JSON.parse(extraConfig) as Record<string, unknown>;
    const grant = parsed?.quotaGrant;
    if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return null;
    const list = (grant as Record<string, unknown>).buckets;
    if (!Array.isArray(list)) return null;
    const rawBuffer = Number((grant as Record<string, unknown>).bufferMs);
    const rawReserve = Number((grant as Record<string, unknown>).reserveRequests);
    const buckets: GrantBucket[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const amount = Number((item as Record<string, unknown>).amount);
      const expiresAt = Number((item as Record<string, unknown>).expiresAt);
      if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(expiresAt)) continue;
      if (buckets.length < 50) buckets.push({ amount, expiresAt });
    }
    return {
      buckets,
      bufferMs: Number.isFinite(rawBuffer) && rawBuffer > 0 ? rawBuffer : 0,
      reserveRequests: Number.isFinite(rawReserve) && rawReserve >= 0 ? Math.trunc(rawReserve) : 2,
      allowPermanentOverflow: (grant as Record<string, unknown>).allowPermanentOverflow === true,
    };
  } catch {
    return null;
  }
}

export function activeGrantAmount(buckets: GrantBucket[] | null | undefined, nowMs = Date.now(), bufferMs = 0): number {
  if (!buckets || buckets.length === 0) return 0;
  const cutoff = nowMs + (Number.isFinite(bufferMs) && bufferMs > 0 ? bufferMs : 0);
  let total = 0;
  for (const bucket of buckets) {
    if (bucket.expiresAt > cutoff) total += bucket.amount;
  }
  return Math.round(total * 1_000_000) / 1_000_000;
}

export type RouteGateInput = {
  account: { balance?: number | null; extraConfig?: string | null };
  nowMs?: number;
  /** Estimated spend since the last upstream grant sync (request-granular). */
  spentSinceSync?: number;
  /** Expected cost of one request, used by the reserve floor. */
  unitCost?: number | null;
};

/**
 * The balance a routing decision may spend for this account.
 *
 * - Accounts without a grant cache behave exactly as before (`balance`).
 * - Grant accounts (gate "B", default): only unexpired grants count, minus the
 *   request-granular local spend and a reserve of `reserveRequests` expected
 *   requests. The permanent balance is never touched.
 * - `allowPermanentOverflow: true` (explicit site exception): the permanent
 *   balance joins the gate after the grants.
 *
 * The returned value may be negative, which callers treat as "excluded".
 */
export function resolveRouteGateBalance(input: RouteGateInput): number | null {
  const account = input.account;
  const base = typeof account.balance === 'number' && Number.isFinite(account.balance) ? account.balance : null;
  const state = readCachedGrantState(account.extraConfig);
  if (!state) return base;

  const nowMs = input.nowMs ?? Date.now();
  const grant = activeGrantAmount(state.buckets, nowMs, state.bufferMs);
  const spent = Number.isFinite(input.spentSinceSync) && (input.spentSinceSync ?? 0) > 0 ? (input.spentSinceSync as number) : 0;
  const reserveCost = state.reserveRequests > 0
    ? state.reserveRequests * Math.max(0, Number.isFinite(input.unitCost ?? NaN) ? (input.unitCost as number) : 0)
    : 0;
  const gateBase = state.allowPermanentOverflow ? grant + (base ?? 0) : grant;
  const gate = Math.round((gateBase - spent - reserveCost) * 1_000_000) / 1_000_000;
  // Floor at 0: a spent-out grant must read as "nothing routable", not a debt.
  return Math.max(0, gate);
}

/** Build the URL for a grant request, enforcing same-origin. */
export function resolveGrantUrl(base: string, path: string): string {
  if (!validPath(path)) throw new Error('Invalid grant path');
  const origin = new URL(base);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password) {
    throw new Error('Invalid site origin');
  }
  const target = new URL(path, origin.origin);
  if (target.origin !== origin.origin || target.username || target.password || target.hash) {
    throw new Error('Grant request must remain on the site origin');
  }
  return target.toString();
}
