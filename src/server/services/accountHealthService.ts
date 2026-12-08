import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import {
  getCredentialModeFromExtraConfig,
  hasOauthProvider,
  mergeAccountExtraConfig,
} from './accountExtraConfig.js';
import { deleteAdminSnapshot } from './adminSnapshotStore.js';
import { clearSnapshotCache } from './snapshotCacheService.js';

export type RuntimeHealthState = 'healthy' | 'unhealthy' | 'degraded' | 'unknown' | 'disabled';

export type RuntimeHealthInfo = {
  state: RuntimeHealthState;
  reason: string;
  source: string;
  checkedAt: string | null;
};

const VALID_RUNTIME_HEALTH_STATES = new Set<RuntimeHealthState>([
  'healthy',
  'unhealthy',
  'degraded',
  'unknown',
  'disabled',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseObject(value: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!value) return {};
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeRuntimeHealthState(value: unknown): RuntimeHealthState | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!VALID_RUNTIME_HEALTH_STATES.has(normalized as RuntimeHealthState)) return null;
  return normalized as RuntimeHealthState;
}

function normalizeRuntimeHealthRecord(raw: unknown): RuntimeHealthInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const state = normalizeRuntimeHealthState(source.state);
  if (!state) return null;

  const reason = typeof source.reason === 'string'
    ? source.reason.trim().slice(0, 500)
    : '';
  const checkedAt = typeof source.checkedAt === 'string' && source.checkedAt.trim()
    ? source.checkedAt.trim()
    : null;
  const eventSource = typeof source.source === 'string' && source.source.trim()
    ? source.source.trim().slice(0, 64)
    : 'unknown';

  return {
    state,
    reason: reason || defaultHealthReason(state),
    source: eventSource,
    checkedAt,
  };
}

function defaultHealthReason(state: RuntimeHealthState): string {
  switch (state) {
    case 'healthy':
      return '运行状态正常';
    case 'unhealthy':
      return '最近一次检查失败';
    case 'degraded':
      return '运行状态波动';
    case 'disabled':
      return '账号或站点已禁用';
    case 'unknown':
    default:
      return '尚未检测';
  }
}

export function extractRuntimeHealth(extraConfig?: string | Record<string, unknown> | null): RuntimeHealthInfo | null {
  const parsed = parseObject(extraConfig);
  return normalizeRuntimeHealthRecord(parsed.runtimeHealth);
}

function isProxyOnlyAuthFailure(
  health: RuntimeHealthInfo | null,
  sessionCapable?: boolean,
): boolean {
  if (!health || sessionCapable !== false) return false;
  if (health.state !== 'unhealthy') return false;
  return (health.source || '').toLowerCase() === 'auth';
}

export function buildRuntimeHealthForAccount(input: {
  accountStatus?: string | null;
  siteStatus?: string | null;
  extraConfig?: string | Record<string, unknown> | null;
  sessionCapable?: boolean;
  hasDiscoveredModels?: boolean;
}): RuntimeHealthInfo {
  const accountStatus = (input.accountStatus || 'active').toLowerCase();
  const siteStatus = (input.siteStatus || 'active').toLowerCase();

  if (accountStatus === 'disabled' || siteStatus === 'disabled') {
    return {
      state: 'disabled',
      reason: defaultHealthReason('disabled'),
      source: 'system',
      checkedAt: null,
    };
  }

  if (accountStatus === 'expired') {
    const credentialMode = getCredentialModeFromExtraConfig(input.extraConfig);
    const usesOauthCredential = hasOauthProvider({ extraConfig: input.extraConfig });
    return {
      state: 'unhealthy',
      reason: usesOauthCredential
        ? '连接凭证已过期，请更新凭证'
        : credentialMode === 'apikey'
          ? '连接已过期，请更新 API Key'
          : (credentialMode === 'session'
            ? '访问令牌已过期'
            : '连接凭证已过期，请更新凭证'),
      source: 'auth',
      checkedAt: null,
    };
  }

  const stored = extractRuntimeHealth(input.extraConfig);
  const ignoreStoredProxyOnlyAuthFailure = isProxyOnlyAuthFailure(stored, input.sessionCapable);
  if (
    stored
    && !ignoreStoredProxyOnlyAuthFailure
    && !(input.sessionCapable === false && input.hasDiscoveredModels && stored.state === 'unknown')
  ) {
    return stored;
  }

  if (input.sessionCapable === false && input.hasDiscoveredModels) {
    return {
      state: 'healthy',
      reason: '模型探测成功',
      source: 'model-discovery',
      checkedAt: stored?.checkedAt || null,
    };
  }

  return {
    state: 'unknown',
    reason: defaultHealthReason('unknown'),
    source: 'none',
    checkedAt: null,
  };
}

function buildRuntimeHealthPatch(input: {
  state: RuntimeHealthState;
  reason?: string | null;
  source?: string | null;
  checkedAt?: string | null;
}): RuntimeHealthInfo {
  const state = normalizeRuntimeHealthState(input.state) || 'unknown';
  const reason = (input.reason || '').trim().slice(0, 500) || defaultHealthReason(state);
  const source = (input.source || '').trim().slice(0, 64) || 'manual';
  const checkedAt = (input.checkedAt || '').trim() || new Date().toISOString();

  return {
    state,
    reason,
    source,
    checkedAt,
  };
}

function applyRuntimeHealthToExtraConfig(extraConfig: string | null | undefined, health: RuntimeHealthInfo): string {
  return mergeAccountExtraConfig(extraConfig, {
    runtimeHealth: health,
  });
}

export async function setAccountRuntimeHealth(
  accountId: number,
  input: {
    state: RuntimeHealthState;
    reason?: string | null;
    source?: string | null;
    checkedAt?: string | null;
  },
): Promise<RuntimeHealthInfo | null> {
  try {
    const query = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)) as any;
    const account = typeof query?.get === 'function' ? await query.get() : null;
    if (!account) return null;

    const health = buildRuntimeHealthPatch(input);
    const nextExtraConfig = applyRuntimeHealthToExtraConfig(account.extraConfig, health);

    await db.update(schema.accounts)
      .set({
        extraConfig: nextExtraConfig,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.accounts.id, accountId))
      .run();

    await invalidateRuntimeHealthSnapshots();

    return health;
  } catch (error) {
    // A silently swallowed write failure here looks exactly like "the status
    // never recovers" from the UI — leave a trace instead of guessing.
    console.warn('[accountHealth] failed to persist runtime health', accountId, error);
    return null;
  }
}

/**
 * Runtime health is embedded in the accounts overview snapshot, and the
 * dashboard / site summaries are built from the same account rows, so every
 * health write must drop those snapshots — in-memory and persisted — or a
 * fresh recovery stays hidden behind a cached `degraded` until the TTL
 * expires.  Mirrors accountsOverviewService.invalidateAccountsSnapshot().
 */
async function invalidateRuntimeHealthSnapshots(): Promise<void> {
  clearSnapshotCache('accounts-snapshot');
  clearSnapshotCache('dashboard-summary');
  clearSnapshotCache('dashboard-insights');
  clearSnapshotCache('site-stats');
  try {
    await deleteAdminSnapshot({ namespace: 'accounts-snapshot', key: 'all' });
  } catch (error) {
    // Best-effort: the in-memory clear above already forces a rebuild.
    console.warn('[accountHealth] failed to drop persisted accounts snapshot', error);
  }
}

/**
 * Re-derive an API-key (proxy-only) account's runtime health from what the model
 * list actually contains.
 *
 * These accounts have no session to probe, so the batch health refresh used to
 * SKIP them and the row kept whatever the last model discovery wrote — a failed
 * discovery therefore stayed "模型获取失败：未获取到可用模型" forever, even after the
 * operator fixed the list by hand. Availability is the only honest signal here:
 * a non-empty available model list is healthy, an empty one is not.
 */
export async function refreshModelDiscoveryRuntimeHealth(
  accountId: number,
): Promise<RuntimeHealthInfo | null> {
  const account = await db
    .select()
    .from(schema.accounts)
    .innerJoin(schema.sites, eq(schema.accounts.siteId, schema.sites.id))
    .where(eq(schema.accounts.id, accountId))
    .get();
  if (!account) return null;

  const availableModels = await db
    .select({ id: schema.modelAvailability.id })
    .from(schema.modelAvailability)
    .where(eq(schema.modelAvailability.accountId, accountId))
    .all();
  const availableCount = availableModels.length;

  // Deliberately drop the stored snapshot: `buildRuntimeHealthForAccount` prefers
  // whatever is already saved, which is exactly the stale failure we are here to
  // replace. Credential mode still comes from the rest of extra_config, so an
  // expired API key keeps its own wording.
  const extraConfigWithoutHealth = (() => {
    const parsed = parseObject(account.accounts.extraConfig);
    if (!parsed.runtimeHealth) return account.accounts.extraConfig;
    const { runtimeHealth: _omit, ...rest } = parsed;
    return JSON.stringify(rest);
  })();
  const derived = buildRuntimeHealthForAccount({
    accountStatus: account.accounts.status,
    siteStatus: account.sites.status,
    extraConfig: extraConfigWithoutHealth,
    sessionCapable: false,
    hasDiscoveredModels: availableCount > 0,
  });
  const state = derived.state === 'unknown' ? 'unhealthy' : derived.state;
  // Lifecycle verdicts (disabled / expired credential) keep their own wording;
  // anything else is about the model list.
  const lifecycleReason = derived.state === 'disabled' || derived.source === 'auth';

  return await setAccountRuntimeHealth(accountId, {
    state,
    reason: state === 'healthy'
      ? `可用模型 ${availableCount} 个`
      : (lifecycleReason ? derived.reason : '模型获取失败：未获取到可用模型'),
    source: 'model-discovery',
    checkedAt: new Date().toISOString(),
  });
}

/**
 * Aggregated per-site health is built from these rows; changing them must go
 * through setAccountRuntimeHealth so the snapshot caches are dropped.
 */
export type SiteAccountHealthInput = {
  /** Account lifecycle status ('active' | 'disabled' | ...; null treated as active). */
  status?: string | null;
  /** Persisted runtime-health snapshot of the account (null = never checked). */
  health: RuntimeHealthInfo | null | undefined;
};

// 严重度越高数字越大；聚合时取全组最严重状态（顺序无关）。
const SITE_HEALTH_SEVERITY: Record<RuntimeHealthState, number> = {
  unknown: 0,
  disabled: 1,
  healthy: 2,
  degraded: 3,
  unhealthy: 4,
};

function newerCheckedAt(a: string | null, b: string | null): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * Aggregate per-account runtime-health snapshots into the site-level label.
 *
 * Rules (order-independent, unlike the previous first-row-wins loop):
 * - Only ACTIVE accounts participate in the health verdict. Disabled accounts
 *   are ignored unless every account is disabled (then the site shows disabled).
 * - Among active accounts the most severe snapshot wins
 *   (unhealthy > degraded > healthy > unknown).
 * - Ties keep the most recently checked snapshot so the label reflects the
 *   freshest evidence.
 * - No active account (or no snapshots at all) -> unknown ("尚未检测").
 */
export function aggregateSiteRuntimeHealth(
  accounts: SiteAccountHealthInput[],
): RuntimeHealthInfo {
  const active = accounts.filter(
    (row) => (row.status || 'active').trim().toLowerCase() !== 'disabled',
  );

  if (active.length === 0) {
    // 全部禁用（或无账号）：显示禁用/未检测，遗留快照不参与判定。
    const anyAccount = accounts.length > 0;
    return {
      state: anyAccount ? 'disabled' : 'unknown',
      reason: anyAccount ? '账号或站点已禁用' : '尚未检测',
      source: 'aggregate',
      checkedAt: null,
    };
  }

  let winner: RuntimeHealthInfo | null = null;
  let winnerSeverity = -1;
  for (const row of active) {
    const health = row.health ?? null;
    if (!health) continue;
    const severity = SITE_HEALTH_SEVERITY[health.state] ?? 0;
    if (
      severity > winnerSeverity ||
      (severity === winnerSeverity &&
        winner &&
        newerCheckedAt(health.checkedAt, winner.checkedAt) === health.checkedAt &&
        health.checkedAt !== winner.checkedAt)
    ) {
      winner = health;
      winnerSeverity = severity;
    }
  }

  if (!winner) {
    return {
      state: 'unknown',
      reason: '尚未检测',
      source: 'aggregate',
      checkedAt: null,
    };
  }

  return { ...winner };
}
