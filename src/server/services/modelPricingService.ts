import type { RequestInit as UndiciRequestInit } from 'undici';
import { withSiteProxyRequestInit } from './siteProxy.js';
import {
  buildNewApiCookieCandidates,
  fetchJsonWithShieldCookieRetry,
  isShieldCooldownActive,
} from './platforms/newApiShield.js';
import {
  lookupModelsDevPrice,
  modelsDevCostToPricingModel,
} from './modelPriceCatalogService.js';
import { evaluateTieredExprInSandbox } from './tieredExprSandbox.js';
import { createBoundedCache } from '../shared/boundedCache.js';

const PRICE_CACHE_MAX_ENTRIES = 512;
const PRICE_CACHE_TTL_MS = 10 * 60 * 1000;
const PRICE_CACHE_FAILURE_TTL_MS = 60 * 1000;
const PRICING_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_GROUP = 'default';
const ONE_HUB_PER_CALL_RATIO = 0.002;
const ROUTING_REFERENCE_USAGE = {
  promptTokens: 500_000,
  completionTokens: 500_000,
  totalTokens: 1_000_000,
};

export interface PricingModel {
  modelName: string;
  quotaType: number;
  modelRatio: number;
  completionRatio: number;
  cacheRatio?: number;
  cacheCreationRatio?: number;
  modelPrice: number | { input: number; output: number } | null;
  enableGroups: string[];
  modelDescription?: string | null;
  tags?: string[];
  supportedEndpointTypes?: string[];
  ownerBy?: string | null;
  // NewAPI tiered_expr billing fields
  billingMode?: string | null;
  billingExpr?: string | null;
}

interface PricingData {
  models: Map<string, PricingModel>;
  groupRatio: Record<string, number>;
  /** NewAPI auto-group candidate order; `auto` is a marker, not a price. */
  autoGroups: string[];
}

export interface ProxyBillingPricingOverride {
  modelRatio: number;
  completionRatio: number;
  cacheRatio?: number;
  cacheCreationRatio?: number;
  groupRatio?: number;
}

interface PricingCacheEntry {
  fetchedAt: number;
  ttlMs: number;
  data: PricingData | null;
}

interface RoutingReferenceCostCacheEntry {
  fetchedAt: number;
  ttlMs: number;
  models: Map<string, PricingModel>;
  groupRatio: Record<string, number>;
  autoGroups: string[];
}

export interface EstimateProxyCostInput {
  site: {
    id: number;
    url: string;
    platform: string;
    apiKey?: string | null;
  };
  account: {
    id: number;
    accessToken?: string | null;
    apiToken?: string | null;
  };
  modelName: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  promptTokensIncludeCache?: boolean | null;
  /** Reasoning tokens, a subset of completionTokens: recorded, never billed twice. */
  reasoningTokens?: number;
  billingPricingOverride?: ProxyBillingPricingOverride | null;
  /** The upstream group the API key is bound to (e.g. "vercel glm").
   *  When present, billing resolves the group multiplier from this group
   *  instead of guessing from the model's enableGroups order. */
  tokenGroup?: string | null;
}

interface ModelGroupPricing {
  quotaType: number;
  /** Present when the upstream uses an expression rather than fixed ratios. */
  billingMode?: string | null;
  /** Catalog values are reference estimates, not fixed settlement prices. */
  referenceOnly?: boolean;
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheReadPerMillion?: number;
  cacheCreationPerMillion?: number;
  perCallInput?: number;
  perCallOutput?: number;
  perCallTotal?: number;
}

interface ModelPricingCatalogEntry {
  modelName: string;
  quotaType: number;
  modelDescription: string | null;
  tags: string[];
  supportedEndpointTypes: string[];
  ownerBy: string | null;
  enableGroups: string[];
  groupPricing: Record<string, ModelGroupPricing>;
}

interface ModelPricingCatalog {
  models: ModelPricingCatalogEntry[];
  groupRatio: Record<string, number>;
}

export interface ProxyBillingDetails {
  quotaType: number;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    billablePromptTokens: number;
    promptTokensIncludeCache: boolean | null;
    reasoningTokens: number;
  };
  pricing: {
    modelRatio: number;
    completionRatio: number;
    cacheRatio: number;
    cacheCreationRatio: number;
    groupRatio: number;
  };
  breakdown: {
    inputPerMillion: number;
    outputPerMillion: number;
    cacheReadPerMillion: number;
    cacheCreationPerMillion: number;
    inputCost: number;
    outputCost: number;
    cacheReadCost: number;
    cacheCreationCost: number;
    totalCost: number;
  };
}

const pricingCache = createBoundedCache<string, PricingCacheEntry>(PRICE_CACHE_MAX_ENTRIES);
const routingReferenceCostCache = createBoundedCache<string, RoutingReferenceCostCacheEntry>(PRICE_CACHE_MAX_ENTRIES);

function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n;
}

function toPositiveInt(value: unknown): number {
  return Math.max(0, Math.round(toNumber(value, 0)));
}

function roundCost(value: number): number {
  return Math.round(Math.max(0, value) * 1_000_000) / 1_000_000;
}

function normalizeModelPrice(value: unknown): number | { input: number; output: number } | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object') return null;

  const input = toNumber((value as any).input, Number.NaN);
  const output = toNumber((value as any).output, Number.NaN);
  if (Number.isNaN(input) && Number.isNaN(output)) return null;

  return {
    input: Number.isNaN(input) ? 0 : input,
    output: Number.isNaN(output) ? 0 : output,
  };
}

function normalizeGroupRatio(raw: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const ratio = toNumber(value, 1);
      // Keep 0 — a free group legitimately bills at 0×. Discard only
      // negatives/NaN, not the legitimate 0.
      if (ratio >= 0) result[key] = ratio;
    }
  }

  if (Object.keys(result).length === 0) {
    result[DEFAULT_GROUP] = 1;
  } else if (!(DEFAULT_GROUP in result)) {
    result[DEFAULT_GROUP] = 1;
  }

  return result;
}

function normalizeStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || '').trim()).filter(Boolean);
  }

  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [];
}

function normalizeRatio(value: unknown, fallback: number): number {
  const ratio = toNumber(value, Number.NaN);
  if (Number.isFinite(ratio) && ratio >= 0) return ratio;
  return fallback;
}

function normalizePricingModels(rawModels: unknown[]): Map<string, PricingModel> {
  const models = new Map<string, PricingModel>();

  for (const raw of rawModels) {
    if (!raw || typeof raw !== 'object') continue;

    const modelName = String((raw as any).model_name || '').trim();
    if (!modelName) continue;

    const quotaType = toPositiveInt((raw as any).quota_type);
    // Keep an explicit 0: free models/groups bill at 0× and must not be
    // inflated to 1× (the fallback path already preserves 0 the same way).
    const modelRatio = normalizeRatio((raw as any).model_ratio, 1);
    const completionRatio = normalizeRatio((raw as any).completion_ratio, 1);
    // Absence stays absent: most relay pricing tables quote no cache
    // dimension at all, and a stored 1 would hide that from the models.dev
    // fallback (a cache read priced at the full input rate is the single
    // biggest source of overstated cost on cache-heavy agent traffic).
    const rawCacheRatio = (raw as any).cache_ratio ?? (raw as any).cacheRatio;
    const cacheRatio = rawCacheRatio != null ? normalizeRatio(rawCacheRatio, 1) : undefined;
    const rawCacheCreationRatio = (raw as any).cache_creation_ratio
      ?? (raw as any).cacheCreationRatio
      ?? (raw as any).create_cache_ratio
      ?? (raw as any).createCacheRatio;
    const cacheCreationRatio = rawCacheCreationRatio != null
      ? normalizeRatio(rawCacheCreationRatio, 1)
      : undefined;
    const enableGroupsRaw = (raw as any).enable_groups;
    const enableGroups = Array.isArray(enableGroupsRaw)
      ? enableGroupsRaw.map((item: unknown) => String(item || '').trim()).filter(Boolean)
      : [DEFAULT_GROUP];
    const modelDescriptionRaw = (raw as any).model_description;
    const modelDescription = typeof modelDescriptionRaw === 'string'
      ? (modelDescriptionRaw.trim() || null)
      : null;
    const tags = normalizeStringArray((raw as any).tags);
    const supportedEndpointTypes = normalizeStringArray((raw as any).supported_endpoint_types);
    const ownerByRaw = (raw as any).owner_by;
    const ownerBy = typeof ownerByRaw === 'string' ? (ownerByRaw.trim() || null) : null;

    // NewAPI tiered_expr billing (billing_mode, billing_expr)
    const billingMode = (raw as any).billing_mode ?? null;
    const rawBillingExpr = (raw as any).billing_expr;
    // An empty/whitespace expression is not a pricing contract — treat it as
    // absent so the catalog falls back to ratio pricing instead of compiling
    // an empty string on every evaluation.
    const billingExpr = billingMode === 'tiered_expr'
      && typeof rawBillingExpr === 'string'
      && rawBillingExpr.trim().length > 0
      ? rawBillingExpr.trim()
      : null;

    models.set(modelName, {
      modelName,
      quotaType,
      modelRatio,
      completionRatio,
      cacheRatio,
      cacheCreationRatio,
      modelPrice: normalizeModelPrice((raw as any).model_price),
      enableGroups: enableGroups.length > 0 ? enableGroups : [DEFAULT_GROUP],
      modelDescription,
      tags,
      supportedEndpointTypes,
      ownerBy,
      billingMode,
      billingExpr,
    });
  }

  return models;
}

function unwrapPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  if ('data' in (payload as any)) return (payload as any).data;
  return payload;
}

function normalizeCommonPricingPayload(payload: unknown): PricingData | null {
  const maybeData = unwrapPayload(payload);
  if (!Array.isArray(maybeData)) return null;

  const models = normalizePricingModels(maybeData);
  if (models.size === 0) return null;

  const groupRatio = normalizeGroupRatio(
    (payload as any)?.group_ratio ?? (payload as any)?.base_group_ratio,
  );
  const autoGroupsRaw = (payload as any)?.auto_groups;
  const autoGroups = Array.isArray(autoGroupsRaw)
    ? autoGroupsRaw.map((item: unknown) => String(item || '').trim()).filter(Boolean)
    : [];
  return { models, groupRatio, autoGroups };
}

async function fetchJson(url: string, options?: UndiciRequestInit): Promise<unknown> {
  const { fetch } = await import('undici');
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    controller.abort();
  }, PRICING_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      ...(await withSiteProxyRequestInit(url, {
        ...options,
        signal: controller.signal,
        body: options?.body ?? undefined,
        headers: {
          'Content-Type': 'application/json',
          ...options?.headers,
        },
      })),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const text = await response.text();
    if (!text) return null;

    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error(`pricing fetch timeout (${Math.round(PRICING_FETCH_TIMEOUT_MS / 1000)}s)`);
    }
    throw error;
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
  }
}

function normalizeUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function buildTokenCandidates(input: EstimateProxyCostInput): string[] {
  const candidates = [
    input.account.accessToken,
    input.account.apiToken,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);

  return Array.from(new Set(candidates));
}

async function fetchCommonPricing(baseUrl: string, token?: string, _sitePlatform?: string): Promise<PricingData | null> {
  if (isShieldCooldownActive(baseUrl)) return null;
  const shouldTryShieldCookie = !!token && token.includes('=');
  if (shouldTryShieldCookie) {
    const payload = await fetchJsonViaNewApiShield(`${baseUrl}/api/pricing`, token!);
    const data = normalizeCommonPricingPayload(payload);
    if (data) return data;
    if (isShieldCooldownActive(baseUrl)) return null;
  }

  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const payload = await fetchJson(`${baseUrl}/api/pricing`, { headers });
  return normalizeCommonPricingPayload(payload);
}

function getCacheKey(input: EstimateProxyCostInput): string {
  return `${input.site.id}:${input.account.id}`;
}

/**
 * Drop cached price catalogs for a site and/or account. The cache key carries
 * only (siteId, accountId), so after editing a site URL/platform or rotating
 * credentials the old catalog would otherwise keep pricing requests for up to
 * the TTL (10 min, or 1 h while stale-while-revalidate keeps serving it).
 */
export function invalidateModelPricingCache(
  filter: { siteId?: number | null; accountId?: number | null } = {},
): void {
  const { siteId, accountId } = filter;
  if (siteId == null && accountId == null) {
    pricingCache.clear();
    routingReferenceCostCache.clear();
    return;
  }
  const matches = (key: string): boolean => {
    const [rawSiteId, rawAccountId] = key.split(':');
    if (siteId != null && Number(rawSiteId) !== Number(siteId)) return false;
    if (accountId != null && Number(rawAccountId) !== Number(accountId)) return false;
    return true;
  };
  for (const key of Array.from(pricingCache.keys())) {
    if (matches(key)) pricingCache.delete(key);
  }
  for (const key of Array.from(routingReferenceCostCache.keys())) {
    if (matches(key)) routingReferenceCostCache.delete(key);
  }
}

function normalizeModelKey(modelName: string): string {
  return modelName.trim().toLowerCase();
}

function syncRoutingReferenceCostCache(
  key: string,
  fetchedAt: number,
  ttlMs: number,
  data: PricingData | null,
): void {
  if (!data) {
    routingReferenceCostCache.delete(key);
    return;
  }

  routingReferenceCostCache.set(key, {
    fetchedAt,
    ttlMs,
    models: data.models,
    groupRatio: data.groupRatio,
    autoGroups: data.autoGroups,
  });
}

async function fetchPricingData(input: EstimateProxyCostInput): Promise<PricingData | null> {
  const baseUrl = normalizeUrl(input.site.url);
  const tokenCandidates = buildTokenCandidates(input);

  const fetcher = (baseUrl: string, token?: string) => fetchCommonPricing(baseUrl, token, input.site.platform);

  for (const token of tokenCandidates) {
    try {
      const data = await fetcher(baseUrl, token);
      if (data && data.models.size > 0) return data;
    } catch {}
  }

  // Some sites expose pricing publicly.
  try {
    const data = await fetcher(baseUrl, undefined);
    if (data && data.models.size > 0) return data;
  } catch {}

  return null;
}

// Single-flight for cache misses: concurrent readers on the same site:account
// share one upstream fetch instead of stampeding /api/pricing N times.
const pricingInFlight = new Map<string, Promise<PricingData | null>>();

async function fetchPricingDataDeduped(key: string, input: EstimateProxyCostInput): Promise<PricingData | null> {
  const existing = pricingInFlight.get(key);
  if (existing) return existing;
  const flight = (async () => {
    try {
      return await fetchPricingData(input);
    } finally {
      pricingInFlight.delete(key);
    }
  })();
  pricingInFlight.set(key, flight);
  return flight;
}

// Keep a failed background refresh from turning a once-cached price into a
// permanent truth. The retry interval stays short, while stale data is only
// served for a bounded window before a cold fetch is required again.
const PRICE_CACHE_MAX_STALE_MS = 60 * 60 * 1000;
const pricingRefreshInFlight = new Map<string, Promise<PricingData | null>>();

async function refreshPricingDataCache(input: EstimateProxyCostInput): Promise<PricingData | null> {
  const key = getCacheKey(input);
  const existing = pricingRefreshInFlight.get(key);
  if (existing) return existing;
  const task = (async () => {
    // Explicit refreshes and expired background refreshes share this flight.
    const data = await fetchPricingDataDeduped(key, input);
    const now = Date.now();
    if (data) {
      pricingCache.set(key, { fetchedAt: now, ttlMs: PRICE_CACHE_TTL_MS, data });
      syncRoutingReferenceCostCache(key, now, PRICE_CACHE_TTL_MS, data);
    } else {
      const cached = pricingCache.get(key);
      const stillUsable = cached?.data && now - cached.fetchedAt < PRICE_CACHE_MAX_STALE_MS;
      if (stillUsable) {
        // Schedule a retry shortly without losing the age of the old value.
        cached.ttlMs = Math.max(cached.ttlMs, now - cached.fetchedAt + PRICE_CACHE_FAILURE_TTL_MS);
      } else {
        pricingCache.set(key, { fetchedAt: now, ttlMs: PRICE_CACHE_FAILURE_TTL_MS, data: null });
        syncRoutingReferenceCostCache(key, now, PRICE_CACHE_FAILURE_TTL_MS, null);
      }
    }
    return data;
  })();
  pricingRefreshInFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (pricingRefreshInFlight.get(key) === task) pricingRefreshInFlight.delete(key);
  }
}

async function getPricingDataCached(input: EstimateProxyCostInput): Promise<PricingData | null> {
  const key = getCacheKey(input);
  const now = Date.now();
  const cached = pricingCache.get(key);
  if (cached && now - cached.fetchedAt < cached.ttlMs) {
    if (cached.data && !routingReferenceCostCache.has(key)) {
      syncRoutingReferenceCostCache(key, cached.fetchedAt, cached.ttlMs, cached.data);
    }
    return cached.data;
  }
  if (cached?.data && now - cached.fetchedAt < PRICE_CACHE_MAX_STALE_MS) {
    // Stale-while-revalidate: don't hold a user request on a slow catalog.
    // Keep routing's reference-cost view aligned with the stale catalog until
    // the bounded stale window ends; the background refresh will replace it.
    syncRoutingReferenceCostCache(key, cached.fetchedAt, PRICE_CACHE_MAX_STALE_MS, cached.data);
    void refreshPricingDataCache(input).catch(() => {});
    return cached.data;
  }
  return refreshPricingDataCache(input);
}

export function getCachedModelRoutingReferenceCost(input: {
  siteId: number;
  accountId: number;
  modelName: string;
  tokenGroup?: string | null;
}): number | null {
  const key = `${input.siteId}:${input.accountId}`;
  const cached = routingReferenceCostCache.get(key);
  if (!cached) return null;

  if (Date.now() - cached.fetchedAt >= cached.ttlMs) {
    return null;
  }

  const model = resolveModelInMap(cached.models, input.modelName);
  if (!model) return null;

  // Bill the routing reference at the token's bound group ratio, mirroring
  // real billing. A 0× free group must yield a (near-)zero reference cost —
  // never test the ratio truthiness, check key presence.
  let cost: number;
  try {
    cost = calculateModelUsageCost(
      model,
      ROUTING_REFERENCE_USAGE,
      cached.groupRatio,
      input.tokenGroup ?? null,
      cached.autoGroups,
    );
  } catch (error) {
    // A single upstream model with an expression this build cannot evaluate
    // (unknown variable, syntax below our grammar) must not take down the whole
    // caller: this is a reference cost used for routing/balance estimates, not
    // settlement. Callers already treat null as "no price known" and fall back.
    console.warn(
      `[modelPricingService] routing reference cost unavailable for ${input.modelName} (site ${input.siteId}):`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
  // Keep an exact 0 (free group) as a valid reference cost; only a negative
  // or non-finite value counts as "no price".
  if (!Number.isFinite(cost) || cost < 0) {
    return null;
  }

  return cost;
}

/** Case-insensitive model lookup: catalog keys keep their original casing
 * (GPT-4o, Claude-3.5-Sonnet), so a lowercased key alone must not be trusted. */
function resolveModelInMap(models: Map<string, PricingModel>, modelName: string): PricingModel | null {
  const exact = models.get(modelName);
  if (exact) return exact;
  const normalized = normalizeModelKey(modelName);
  for (const [name, model] of models.entries()) {
    if (normalizeModelKey(name) === normalized) return model;
  }
  return null;
}

function resolveModel(modelName: string, data: PricingData): PricingModel | null {
  const exact = data.models.get(modelName);
  if (exact) return exact;

  const lower = modelName.toLowerCase();
  for (const [name, model] of data.models.entries()) {
    if (name.toLowerCase() === lower) return model;
  }

  return null;
}

function resolveGroupMultiplier(
  model: PricingModel,
  groupRatio: Record<string, number>,
  tokenGroup?: string | null,
  autoGroups?: string[],
): number {
  const normalizedGroup = tokenGroup?.trim();
  if (normalizedGroup === 'auto') {
    // NewAPI's `auto` is a marker: the key tries auto_groups in order and
    // NewAPI bills at the first group the model is enabled in. group_ratio.auto
    // is only a placeholder (usually 1) and must never be the settlement rate.
    // Resolve the same way as a plain key whose group is not in group_ratio.
    const candidates = (autoGroups && autoGroups.length > 0)
      ? autoGroups
      : model.enableGroups;
    // Auto tries candidates in priority order, but only groups the model is
    // actually enabled in (and that the pricing table knows a ratio for).
    for (const group of candidates) {
      if (group !== 'auto' && model.enableGroups.includes(group) && groupRatio[group] !== undefined) {
        return groupRatio[group];
      }
    }
    // If auto_groups is absent, fall back to any enabled group with a ratio.
    for (const group of model.enableGroups) {
      if (group !== 'auto' && groupRatio[group] !== undefined) return groupRatio[group];
    }
    if (groupRatio[DEFAULT_GROUP] !== undefined) return groupRatio[DEFAULT_GROUP];
    return 1;
  }

  // When the API key's bound group is known (synced from upstream /api/token/),
  // use that group's ratio directly — it reflects which channel the request
  // actually routes through, not just which groups the model is listed in.
  if (normalizedGroup && groupRatio[normalizedGroup] !== undefined) {
    return groupRatio[normalizedGroup];
  }

  // Fallback: pick the first of the model's enableGroups that has a ratio.
  // NOTE: group ratios may legitimately be 0 (e.g. free groups). Never test
  // truthiness here — check key presence explicitly, or a 0× ratio silently
  // falls back to the default multiplier (1) and bills free traffic.
  if (model.enableGroups.includes(DEFAULT_GROUP) && groupRatio[DEFAULT_GROUP] !== undefined) {
    return groupRatio[DEFAULT_GROUP];
  }

  for (const group of model.enableGroups) {
    if (groupRatio[group] !== undefined) return groupRatio[group];
  }

  const first = groupRatio[DEFAULT_GROUP];
  return first !== undefined ? first : 1;
}

function calculatePerCallCost(
  modelPrice: number | { input: number; output: number } | null,
  multiplier: number,
): number {
  if (typeof modelPrice === 'number') {
    return modelPrice * multiplier;
  }

  if (modelPrice && typeof modelPrice === 'object') {
    // Object pricing follows the input ratio.
    return toNumber(modelPrice.input, 0) * multiplier * ONE_HUB_PER_CALL_RATIO;
  }

  return 0;
}

function calculatePerCallPricing(
  modelPrice: number | { input: number; output: number } | null,
  multiplier: number,
): { input?: number; output?: number; total: number } {
  if (typeof modelPrice === 'number') {
    const total = roundCost(modelPrice * multiplier);
    return { total };
  }

  if (modelPrice && typeof modelPrice === 'object') {
    const input = roundCost(toNumber(modelPrice.input, 0) * multiplier * ONE_HUB_PER_CALL_RATIO);
    const output = roundCost(toNumber(modelPrice.output, 0) * multiplier * ONE_HUB_PER_CALL_RATIO);
    return {
      input,
      output,
      total: input,
    };
  }

  return { total: 0 };
}

function buildPricingOverrideModel(
  modelName: string,
  pricingOverride: ProxyBillingPricingOverride,
): { model: PricingModel; groupRatio: Record<string, number> } {
  const groupRatio = normalizeRatio(pricingOverride.groupRatio, 1);
  return {
    model: {
      modelName,
      quotaType: 0,
      modelRatio: normalizeRatio(pricingOverride.modelRatio, 1),
      completionRatio: normalizeRatio(pricingOverride.completionRatio, 1),
      cacheRatio: normalizeRatio(pricingOverride.cacheRatio, 1),
      cacheCreationRatio: normalizeRatio(pricingOverride.cacheCreationRatio, 1),
      modelPrice: null,
      enableGroups: [DEFAULT_GROUP],
    },
    groupRatio: { [DEFAULT_GROUP]: groupRatio },
  };
}

function normalizeUsageBreakdownInput(usage: {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  promptTokensIncludeCache?: boolean | null;
  reasoningTokens?: number;
}) {
  const promptTokens = toPositiveInt(usage.promptTokens);
  const completionTokens = toPositiveInt(usage.completionTokens);
  const totalTokensRaw = toPositiveInt(usage.totalTokens);
  const totalTokens = Math.max(totalTokensRaw, promptTokens + completionTokens);
  const cacheReadTokens = toPositiveInt(usage.cacheReadTokens);
  const cacheCreationTokens = toPositiveInt(usage.cacheCreationTokens);
  const promptTokensIncludeCache = usage.promptTokensIncludeCache ?? null;
  // Visibility only: the split is already inside completionTokens, so the
  // output cost below keeps charging the full completion count exactly once.
  const reasoningTokens = Math.min(toPositiveInt(usage.reasoningTokens), completionTokens);
  const hasSplit = promptTokens > 0 || completionTokens > 0;
  const effectivePromptTokens = hasSplit ? promptTokens : totalTokens;
  const billablePromptTokens = promptTokensIncludeCache === false
    ? effectivePromptTokens
    : Math.max(0, effectivePromptTokens - cacheReadTokens - cacheCreationTokens);

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheReadTokens,
    cacheCreationTokens,
    billablePromptTokens,
    promptTokensIncludeCache,
    reasoningTokens,
  };
}

/**
 * Fill a missing cache dimension of a site-quoted model from the models.dev
 * catalog. `cacheRead / input` is a scale-invariant ratio, so it prices the
 * cache against the SITE's own input price instead of the catalog's absolute
 * price. Without this, a relay table without `cache_ratio` (most of them)
 * bills every cache read at the full input rate — the dominant overstatement
 * on cache-heavy agent conversations, where 99%+ of the prompt is cache.
 */
function withModelsDevCacheRatios(model: PricingModel): PricingModel {
  if (model.cacheRatio != null && model.cacheCreationRatio != null) return model;
  const cost = lookupModelsDevPrice(model.modelName);
  if (!cost || !(cost.input > 0)) return model;
  const patch: PricingModel = { ...model };
  if (patch.cacheRatio == null && cost.cacheRead != null && cost.cacheRead > 0) {
    patch.cacheRatio = cost.cacheRead / cost.input;
  }
  if (patch.cacheCreationRatio == null && cost.cacheWrite != null && cost.cacheWrite > 0) {
    patch.cacheCreationRatio = cost.cacheWrite / cost.input;
  }
  if (patch.cacheRatio == null && patch.cacheCreationRatio == null) return model;
  return patch;
}

export function calculateModelUsageBreakdown(
  rawModel: PricingModel,
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    promptTokensIncludeCache?: boolean | null;
  },
  groupRatio: Record<string, number>,
  tokenGroup?: string | null,
  autoGroups?: string[],
): ProxyBillingDetails | null {
  const model = withModelsDevCacheRatios(rawModel);
  if (model.quotaType === 1) {
    return null;
  }

  const multiplier = resolveGroupMultiplier(model, groupRatio, tokenGroup, autoGroups);
  const normalizedUsage = normalizeUsageBreakdownInput(usage);

  // NewAPI tiered_expr billing: evaluate the expression. The breakdown's
  // per-million fields derive from the matched tier's effective cost per
  // million tokens (expr output ÷ 1e6 × groupRatio), and totalCost is the
  // exact settlement amount, mirroring NewAPI ComputeTieredQuota.
  if (model.billingMode === 'tiered_expr' && model.billingExpr) {
    const params = buildTieredParams(normalizedUsage);
    const { cost } = evaluateTieredExpr(model.billingExpr, params);
    const perMillionFactor = multiplier / 1_000_000;
    const totalTokens = Math.max(1, normalizedUsage.promptTokens + normalizedUsage.completionTokens);
    const averagePerMillion = roundCost((cost * perMillionFactor) / (totalTokens / 1_000_000));
    return {
      quotaType: model.quotaType,
      usage: normalizedUsage,
      pricing: {
        modelRatio: model.modelRatio,
        completionRatio: model.completionRatio,
        cacheRatio: model.cacheRatio ?? 1,
        cacheCreationRatio: model.cacheCreationRatio ?? 1,
        groupRatio: multiplier,
      },
      breakdown: {
        inputPerMillion: averagePerMillion,
        outputPerMillion: averagePerMillion,
        cacheReadPerMillion: averagePerMillion,
        cacheCreationPerMillion: averagePerMillion,
        inputCost: roundCost((normalizedUsage.billablePromptTokens / 1_000_000) * averagePerMillion),
        outputCost: roundCost((normalizedUsage.completionTokens / 1_000_000) * averagePerMillion),
        cacheReadCost: 0,
        cacheCreationCost: 0,
        totalCost: roundCost((cost * multiplier) / 1_000_000),
      },
    };
  }

  const cacheRatio = model.cacheRatio ?? 1;
  const cacheCreationRatio = model.cacheCreationRatio ?? 1;
  const inputPerMillion = roundCost(model.modelRatio * 2 * multiplier);
  const outputPerMillion = roundCost(model.modelRatio * model.completionRatio * 2 * multiplier);
  const cacheReadPerMillion = roundCost(model.modelRatio * cacheRatio * 2 * multiplier);
  const cacheCreationPerMillion = roundCost(model.modelRatio * cacheCreationRatio * 2 * multiplier);
  const inputCost = roundCost((normalizedUsage.billablePromptTokens / 1_000_000) * inputPerMillion);
  const outputCost = roundCost((normalizedUsage.completionTokens / 1_000_000) * outputPerMillion);
  const cacheReadCost = roundCost((normalizedUsage.cacheReadTokens / 1_000_000) * cacheReadPerMillion);
  const cacheCreationCost = roundCost((normalizedUsage.cacheCreationTokens / 1_000_000) * cacheCreationPerMillion);
  const totalCost = roundCost(inputCost + outputCost + cacheReadCost + cacheCreationCost);

  return {
    quotaType: model.quotaType,
    usage: normalizedUsage,
    pricing: {
      modelRatio: model.modelRatio,
      completionRatio: model.completionRatio,
      cacheRatio,
      cacheCreationRatio,
      groupRatio: multiplier,
    },
    breakdown: {
      inputPerMillion,
      outputPerMillion,
      cacheReadPerMillion,
      cacheCreationPerMillion,
      inputCost,
      outputCost,
      cacheReadCost,
      cacheCreationCost,
      totalCost,
    },
  };
}

// ---- Tiered expression billing (NewAPI billing_mode=tiered_expr) ----
// formula (v1): $ = exprOutput × GroupRatio / 1_000_000
// where exprOutput is evaluated from expressions like
//   len <= 272000 ? tier("<=272K", p * 1 + c * 6 + cr * 0.1) : tier(">272K", p * 2 + c * 9 + cr * 0.2)
// QuotaPerUnit = 500000 ($0.002/1K tokens), 1_000_000 = QuotaPerUnit × 2

interface TieredBillingParams {
  p: number;   // prompt tokens (text-only)
  c: number;   // completion tokens (text-only)
  len: number;  // total input length for tier condition
  cr: number;   // cache read tokens
  cc: number;   // cache creation tokens
  cc1h: number; // one-hour cache creation tokens
  cc12h: number; // twelve-hour cache creation tokens (OpenAI long-lived)
  img: number;  // image input tokens
  img_cr: number; // image cache read tokens (split out of cr/img by NewAPI)
  img_o: number; // image output tokens
  ai: number;   // audio input tokens
  ao: number;   // audio output tokens
  imageCount: number; // billing quantity for per-image prices (upstream default 1)
}

interface TieredBillingResult {
  cost: number; // raw expression output (before group multiplier)
  tier: string; // matched tier name
}

function evaluateTieredExpr(expr: string, params: TieredBillingParams): TieredBillingResult {
  // Evaluated in a `node:vm` realm, not with `new Function`: the expression is
  // third-party input from the upstream `/api/pricing` response, and `new
  // Function` would run it with `process`/`require`/`fetch` in scope.
  // The sandbox speaks the upstream names (snake_case `image_count`), so map the
  // internal camelCase field explicitly — spreading params would silently drop it.
  const { cost, tier } = evaluateTieredExprInSandbox(expr, {
    ...params,
    image_count: params.imageCount,
  });
  return { cost, tier };
}

function buildTieredParams(usage: {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  billablePromptTokens: number;
  promptTokensIncludeCache: boolean | null;
}): TieredBillingParams {
  // NewAPI's `p` is the uncached prompt: the usage's prompt count includes
  // cache reads on OpenAI-shaped usage, so charging `p` plus `cr` again
  // double-bills the cached prefix (and `len` still needs the full input).
  const totalInputTokens = usage.promptTokensIncludeCache === false
    ? usage.promptTokens + usage.cacheReadTokens + usage.cacheCreationTokens
    : usage.promptTokens;
  return {
    p: usage.billablePromptTokens,
    c: usage.completionTokens,
    len: totalInputTokens + usage.completionTokens,
    cr: usage.cacheReadTokens,
    cc: usage.cacheCreationTokens,
    cc1h: 0,
    cc12h: 0,
    img: 0,
    img_cr: 0,
    img_o: 0,
    ai: 0,
    ao: 0,
    imageCount: 1,
  };
}

export function calculateModelUsageCost(
  model: PricingModel,
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    promptTokensIncludeCache?: boolean | null;
  },
  groupRatio: Record<string, number>,
  tokenGroup?: string | null,
  autoGroups?: string[],
): number {
  // NewAPI tiered_expr billing: evaluate the expression instead of using modelRatio × multiplier
  if (model.billingMode === 'tiered_expr' && model.billingExpr) {
    const normalized = normalizeUsageBreakdownInput(usage);
    const params = buildTieredParams(normalized);
    const { cost } = evaluateTieredExpr(model.billingExpr, params);
    const multiplier = resolveGroupMultiplier(model, groupRatio, tokenGroup, autoGroups);
    // formula: $ = cost × GroupRatio / 1_000_000
    // (QuotaPerUnit=500000, 1e6 = QuotaPerUnit × 2, same as NewAPI)
    return roundCost((cost * multiplier) / 1_000_000);
  }

  const multiplier = resolveGroupMultiplier(model, groupRatio, tokenGroup, autoGroups);

  if (model.quotaType === 1) {
    return roundCost(calculatePerCallCost(model.modelPrice, multiplier));
  }

  return calculateModelUsageBreakdown(model, usage, groupRatio, tokenGroup, autoGroups)?.breakdown.totalCost ?? 0;
}

function deriveTieredReferencePricing(
  model: PricingModel,
  multiplier: number,
): Pick<ModelGroupPricing, 'inputPerMillion' | 'outputPerMillion' | 'cacheReadPerMillion' | 'cacheCreationPerMillion'> | null {
  try {
    // Evaluate the expression at one million tokens per component. This
    // produces a useful linear reference without pretending it is the exact
    // settlement price for every context/cache tier.
    const evaluate = (values: Partial<TieredBillingParams>) => evaluateTieredExpr(model.billingExpr || '', {
      p: values.p ?? 0,
      c: values.c ?? 0,
      len: values.len ?? 1_000_000,
      cr: values.cr ?? 0,
      cc: values.cc ?? 0,
      cc1h: values.cc1h ?? 0,
      cc12h: values.cc12h ?? 0,
      img: values.img ?? 0,
      img_cr: values.img_cr ?? 0,
      img_o: values.img_o ?? 0,
      ai: values.ai ?? 0,
      ao: values.ao ?? 0,
      imageCount: values.imageCount ?? 1,
    }).cost;
    return {
      inputPerMillion: roundCost((evaluate({ p: 1_000_000 }) * multiplier) / 1_000_000),
      outputPerMillion: roundCost((evaluate({ c: 1_000_000 }) * multiplier) / 1_000_000),
      cacheReadPerMillion: roundCost((evaluate({ cr: 1_000_000 }) * multiplier) / 1_000_000),
      cacheCreationPerMillion: roundCost((evaluate({ cc: 1_000_000 }) * multiplier) / 1_000_000),
    };
  } catch {
    return null;
  }
}

function buildModelPricingCatalogFromData(pricingData: PricingData): ModelPricingCatalog {
  const groups = Array.from(new Set([DEFAULT_GROUP, ...Object.keys(pricingData.groupRatio)]));
  const defaultMultiplier = pricingData.groupRatio[DEFAULT_GROUP] !== undefined
    ? pricingData.groupRatio[DEFAULT_GROUP]
    : 1;

  const models: ModelPricingCatalogEntry[] = Array.from(pricingData.models.values())
    .map((model) => {
      const allowedGroups = Array.from(new Set([...(model.enableGroups || []), DEFAULT_GROUP]));
      const modelGroups = groups.filter((group) => allowedGroups.includes(group));
      const effectiveGroups = modelGroups.length > 0 ? modelGroups : [DEFAULT_GROUP];

      const groupPricing = effectiveGroups.reduce<Record<string, ModelGroupPricing>>((acc, group) => {
        const multiplier = pricingData.groupRatio[group] !== undefined
          ? pricingData.groupRatio[group]
          : defaultMultiplier;
        if (model.quotaType === 1) {
          const perCall = calculatePerCallPricing(model.modelPrice, multiplier);
          acc[group] = {
            quotaType: 1,
            perCallInput: perCall.input,
            perCallOutput: perCall.output,
            perCallTotal: perCall.total,
          };
          return acc;
        }

        if (model.billingMode === 'tiered_expr' && model.billingExpr) {
          const reference = deriveTieredReferencePricing(model, multiplier);
          if (reference) {
            acc[group] = {
              quotaType: 0,
              billingMode: 'tiered_expr',
              referenceOnly: true,
              ...reference,
            };
            return acc;
          }
        }

        const priced = withModelsDevCacheRatios(model);
        acc[group] = {
          quotaType: 0,
          inputPerMillion: roundCost(model.modelRatio * 2 * multiplier),
          outputPerMillion: roundCost(model.modelRatio * model.completionRatio * 2 * multiplier),
          cacheReadPerMillion: roundCost(model.modelRatio * (priced.cacheRatio ?? 1) * 2 * multiplier),
          cacheCreationPerMillion: roundCost(model.modelRatio * (priced.cacheCreationRatio ?? 1) * 2 * multiplier),
        };
        return acc;
      }, {});

      return {
        modelName: model.modelName,
        quotaType: model.quotaType,
        modelDescription: model.modelDescription || null,
        tags: model.tags || [],
        supportedEndpointTypes: model.supportedEndpointTypes || [],
        ownerBy: model.ownerBy || null,
        enableGroups: model.enableGroups || [DEFAULT_GROUP],
        groupPricing,
      };
    })
    .sort((a, b) => a.modelName.localeCompare(b.modelName));

  return {
    models,
    groupRatio: pricingData.groupRatio,
  };
}

export async function fetchModelPricingCatalog(input: EstimateProxyCostInput): Promise<ModelPricingCatalog | null> {
  const pricingData = await getPricingDataCached(input);
  if (!pricingData) return null;
  return buildModelPricingCatalogFromData(pricingData);
}

export async function refreshModelPricingCatalog(input: EstimateProxyCostInput): Promise<ModelPricingCatalog | null> {
  const pricingData = await refreshPricingDataCache(input);
  if (!pricingData) return null;
  return buildModelPricingCatalogFromData(pricingData);
}

export function fallbackTokenCost(totalTokens: number, _platform: string): number {
  return roundCost(toPositiveInt(totalTokens) / 500_000);
}

export async function estimateProxyCost(input: EstimateProxyCostInput): Promise<number> {
  const promptTokens = toPositiveInt(input.promptTokens);
  const completionTokens = toPositiveInt(input.completionTokens);
  const totalTokens = toPositiveInt(input.totalTokens || (promptTokens + completionTokens));
  const usage = {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheReadTokens: input.cacheReadTokens,
    cacheCreationTokens: input.cacheCreationTokens,
    promptTokensIncludeCache: input.promptTokensIncludeCache,
    reasoningTokens: input.reasoningTokens,
  };

  try {
    if (input.billingPricingOverride) {
      const pricingOverride = buildPricingOverrideModel(input.modelName, input.billingPricingOverride);
      return calculateModelUsageCost(pricingOverride.model, usage, pricingOverride.groupRatio);
    }

    const pricingData = await getPricingDataCached(input);
    if (!pricingData) {
      return estimateWithModelsDevOrFallback(input, usage, totalTokens);
    }

    const model = resolveModel(input.modelName, pricingData);
    if (!model) {
      return estimateWithModelsDevOrFallback(input, usage, totalTokens);
    }

    return calculateModelUsageCost(model, usage, pricingData.groupRatio, input.tokenGroup, pricingData.autoGroups);
  } catch {
    return fallbackTokenCost(totalTokens, input.site.platform);
  }
}

function resolveModelsDevPricingModel(modelName: string): PricingModel | null {
  const cost = lookupModelsDevPrice(modelName);
  if (!cost) return null;
  return modelsDevCostToPricingModel(modelName, cost);
}

export function estimateWithModelsDevOrFallback(
  input: EstimateProxyCostInput,
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    promptTokensIncludeCache?: boolean | null;
    reasoningTokens?: number;
  },
  totalTokens: number,
): number {
  const modelsDevModel = resolveModelsDevPricingModel(input.modelName);
  if (modelsDevModel) {
    return calculateModelUsageCost(modelsDevModel, usage, { default: 1 });
  }
  return fallbackTokenCost(totalTokens, input.site.platform);
}

async function fetchJsonViaNewApiShield(url: string, token: string): Promise<unknown> {
  for (const cookie of buildNewApiCookieCandidates(token)) {
    const result = await fetchJsonWithShieldCookieRetry(url, {
      headers: { Cookie: cookie },
    });
    if (result.data) return result.data;
  }

  return null;
}

export async function buildProxyBillingDetails(input: EstimateProxyCostInput): Promise<ProxyBillingDetails | null> {
  const promptTokens = toPositiveInt(input.promptTokens);
  const completionTokens = toPositiveInt(input.completionTokens);
  const totalTokens = toPositiveInt(input.totalTokens || (promptTokens + completionTokens));
  const usage = {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheReadTokens: input.cacheReadTokens,
    cacheCreationTokens: input.cacheCreationTokens,
    promptTokensIncludeCache: input.promptTokensIncludeCache,
    reasoningTokens: input.reasoningTokens,
  };

  try {
    if (input.billingPricingOverride) {
      const pricingOverride = buildPricingOverrideModel(input.modelName, input.billingPricingOverride);
      return calculateModelUsageBreakdown(pricingOverride.model, usage, pricingOverride.groupRatio, input.tokenGroup);
    }

    const pricingData = await getPricingDataCached(input);
    if (!pricingData) {
      return buildModelsDevBillingDetails(input.modelName, usage);
    }

    const model = resolveModel(input.modelName, pricingData);
    if (!model || model.quotaType === 1) {
      return buildModelsDevBillingDetails(input.modelName, usage);
    }

    return calculateModelUsageBreakdown(model, usage, pricingData.groupRatio, input.tokenGroup, pricingData.autoGroups);
  } catch {
    return null;
  }
}

function buildModelsDevBillingDetails(
  modelName: string,
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    promptTokensIncludeCache?: boolean | null;
  },
): ProxyBillingDetails | null {
  const modelsDevModel = resolveModelsDevPricingModel(modelName);
  if (!modelsDevModel) return null;
  return calculateModelUsageBreakdown(modelsDevModel, usage, { default: 1 });
}
