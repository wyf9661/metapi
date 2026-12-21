import { beforeEach, describe, expect, it, vi } from 'vitest';

// Empty-content failures ("Upstream returned empty content",
// "(reasoning only)", exhausted output budget, malformed tool call) are a
// request-level verdict, not a site/channel defect. recordFailure must skip
// the channel cooldown / failure-count / site-runtime-health marks so a
// healthy site's routing probability is not dragged down. The failed
// proxy-log row is written separately by the caller, so it stays observable.

const updateCalls: Array<{ table: unknown; values: Record<string, unknown> }> = [];
let mockRow: Record<string, any> | null = null;
const recordSiteRuntimeFailureMock = vi.fn();
const patchCachedChannelMock = vi.fn();
const invalidateRouteScopedCacheMock = vi.fn();
const refreshBalanceMock = vi.fn();

vi.mock('../db/index.js', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          innerJoin: () => ({
            where: () => ({
              get: async () => mockRow,
            }),
          }),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        updateCalls.push({ table, values });
        return { where: () => ({ run: async () => undefined }) };
      },
    }),
  },
  schema: {
    routeChannels: {
      id: 'rc_id',
      accountId: 'rc_account_id',
      tokenId: 'rc_token_id',
      routeId: 'rc_route_id',
      cooldownUntil: 'rc_cooldown_until',
      lastFailAt: 'rc_last_fail_at',
      consecutiveFailCount: 'rc_consecutive_fail_count',
      cooldownLevel: 'rc_cooldown_level',
      sourceModel: 'rc_source_model',
    },
    accounts: { id: 'acc_id', siteId: 'acc_site_id' },
    tokenRoutes: { id: 'tr_id', modelPattern: 'tr_model_pattern' },
    modelAvailability: { accountId: 'ma_account_id', modelName: 'ma_model_name', connectivity: 'ma_connectivity' },
    tokenModelAvailability: { tokenId: 'tma_token_id', modelName: 'tma_model_name', connectivity: 'tma_connectivity' },
  },
}));

vi.mock('drizzle-orm', () => ({
  and: () => ({}),
  eq: () => ({}),
  inArray: () => ({}),
  isNull: () => ({}),
  sql: () => ({}),
}));

vi.mock('./tokenRouterRuntimeHealthStore.js', () => ({
  ensureSiteRuntimeHealthStateLoaded: async () => undefined,
  recordSiteRuntimeFailure: (...args: unknown[]) => recordSiteRuntimeFailureMock(...args),
  recordSiteRuntimeSuccess: vi.fn(),
  persistSiteRuntimeHealthState: vi.fn(),
  clearRuntimeHealthStatesForChannels: vi.fn(),
}));

vi.mock('./tokenRouterRouteCache.js', () => ({
  patchCachedChannel: (...args: unknown[]) => patchCachedChannelMock(...args),
  invalidateRouteScopedCache: (...args: unknown[]) => invalidateRouteScopedCacheMock(...args),
  invalidateTokenRouterCache: vi.fn(),
}));

vi.mock('./balanceService.js', () => ({
  refreshBalance: (...args: unknown[]) => refreshBalanceMock(...args),
}));

function makeRow() {
  return {
    route_channels: {
      id: 11,
      accountId: 33,
      routeId: 22,
      tokenId: null,
      failCount: 2,
      consecutiveFailCount: 1,
      cooldownLevel: 0,
      cooldownUntil: null,
      lastFailAt: null,
      successCount: 5,
      totalLatencyMs: 1000,
      totalCost: 0.5,
      sourceModel: null,
    },
    accounts: {
      id: 33,
      siteId: 7,
      extraConfig: null,
      apiToken: 'tok',
      accessToken: 'acc',
      balance: 100,
    },
    token_routes: {
      id: 22,
      modelPattern: '*',
      strategy: null,
    },
  };
}

async function loadRecordFailure() {
  const mod = await import('./tokenRouterFailureRecording.js');
  return mod.recordFailure;
}

describe('recordFailure — empty-content skips routing-health marks', () => {
  beforeEach(() => {
    updateCalls.length = 0;
    mockRow = makeRow();
    recordSiteRuntimeFailureMock.mockClear();
    patchCachedChannelMock.mockClear();
    invalidateRouteScopedCacheMock.mockClear();
    refreshBalanceMock.mockClear();
  });

  it('skips every mark for a plain empty-content failure', async () => {
    const recordFailure = await loadRecordFailure();
    await recordFailure(11, {
      status: 502,
      errorText: 'Upstream returned empty content',
      modelName: 'gpt-4o-mini',
    });

    expect(recordSiteRuntimeFailureMock).not.toHaveBeenCalled();
    expect(patchCachedChannelMock).not.toHaveBeenCalled();
    expect(updateCalls).toHaveLength(0);
    expect(refreshBalanceMock).not.toHaveBeenCalled();
    expect(invalidateRouteScopedCacheMock).not.toHaveBeenCalled();
  });

  it('skips every mark for a reasoning-only empty-content failure', async () => {
    const recordFailure = await loadRecordFailure();
    await recordFailure(11, {
      status: 502,
      errorText: 'Upstream returned empty content (reasoning only)',
      modelName: 'gpt-4o-mini',
    });

    expect(recordSiteRuntimeFailureMock).not.toHaveBeenCalled();
    expect(patchCachedChannelMock).not.toHaveBeenCalled();
    expect(updateCalls).toHaveLength(0);
  });

  it('still records marks for a real upstream failure (control)', async () => {
    const recordFailure = await loadRecordFailure();
    await recordFailure(11, {
      status: 502,
      errorText: 'Upstream returned HTTP 502: bad gateway',
      modelName: 'gpt-4o-mini',
    });

    // The channel cooldown row and the site runtime health mark both fire.
    expect(updateCalls.length).toBeGreaterThanOrEqual(1);
    expect(updateCalls[0]!.values.failCount).toBe(3);
    expect(recordSiteRuntimeFailureMock).toHaveBeenCalledTimes(1);
    expect(patchCachedChannelMock).toHaveBeenCalledTimes(1);
  });
});