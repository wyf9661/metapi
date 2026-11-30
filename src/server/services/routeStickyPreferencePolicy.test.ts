import { describe, expect, it, vi } from 'vitest';
import {
  computeBalanceCoverage,
  computeBalanceFactor,
  rankShadowCandidates,
  type ShadowCandidateInput,
} from './routeScoringShadow.js';
import {
  resolveEffectiveUnitCost,
  resolvePreferredBalanceCoverage,
} from './routeStickyPreferencePolicy.js';

const mockedCatalogRoutingCost = vi.hoisted(() => vi.fn<() => number | null>(() => null));

vi.mock('./modelPricingService.js', async () => {
  const actual = await vi.importActual<typeof import('./modelPricingService.js')>('./modelPricingService.js');
  return {
    ...actual,
    getCachedModelRoutingReferenceCost: mockedCatalogRoutingCost,
  };
});

function candidate(partial: {
  configured?: number | null;
  balance?: number | null;
  successCount?: number;
  totalCost?: number;
  tokenGroup?: string | null;
}) {
  return {
    account: {
      id: 1,
      extraConfig: null,
      apiToken: null,
      accessToken: 'session-token',
      balance: partial.balance ?? 0,
      unitCost: partial.configured ?? null,
      lastBalanceRefresh: '2026-11-30T00:00:00.000Z',
    },
    channel: {
      id: 1,
      successCount: partial.successCount ?? 0,
      totalCost: partial.totalCost ?? 0,
      sourceModel: 'uscn-si',
    },
    token: { tokenGroup: partial.tokenGroup ?? null },
    site: { id: 1 },
  };
}

function shadowInput(unitCost: number, costSource: ShadowCandidateInput['costSource'], balance: number): ShadowCandidateInput {
  return {
    channelId: 1,
    siteId: 1,
    siteName: 's1',
    accountId: 1,
    accountUsername: null,
    balance,
    balanceKnown: true,
    credentialKind: 'session',
    channelWeight: 10,
    successCount: 50,
    failCount: 5,
    unitCost,
    costSource,
    runtimeHealth: 1,
    historicalHealth: 1,
    recentSuccessRate: 0.95,
    recentSampleCount: 10,
    loadMultiplier: 1,
    manualSiteWeight: 1,
    connectivity: null,
    protocolAffinity: 1,
    ttftEwmaMs: null,
    tpsEwma: null,
  };
}

describe('resolveEffectiveUnitCost free pricing', () => {
  it('keeps an explicit configured 0 exact instead of reading a paid session as 余额不足', () => {
    mockedCatalogRoutingCost.mockReturnValue(0.02);
    const free = candidate({ configured: 0, balance: 0 });

    const cost = resolveEffectiveUnitCost(free, 'uscn-si');
    expect(cost).toEqual({ unitCost: 0, source: 'configured' });

    const coverage = computeBalanceCoverage(free.account.balance, cost.unitCost);
    expect(coverage).toBe(Number.POSITIVE_INFINITY);
    expect(computeBalanceFactor(coverage).exclusion).toBeNull();
    expect(resolvePreferredBalanceCoverage(free, 'uscn-si')).toBe(Number.POSITIVE_INFINITY);

    const ranked = rankShadowCandidates(
      [shadowInput(cost.unitCost, cost.source, free.account.balance)],
      { probabilityFloor: 0.05 },
    );
    expect(ranked.excluded).toEqual([]);
    expect(ranked.candidates[0]?.factors.exclusion).toBeNull();
  });

  it('keeps a catalog 0 exact so a zero-balance free-group account stays eligible', () => {
    mockedCatalogRoutingCost.mockReturnValue(0);
    const free = candidate({ configured: null, balance: 0, tokenGroup: 'free' });

    const cost = resolveEffectiveUnitCost(free, 'uscn-si');
    expect(cost).toEqual({ unitCost: 0, source: 'catalog' });
    expect(computeBalanceFactor(computeBalanceCoverage(0, cost.unitCost)).exclusion).toBeNull();
  });

  it('still applies the minimum effective cost to positive configured and catalog prices', () => {
    mockedCatalogRoutingCost.mockReturnValue(0.02);
    expect(resolveEffectiveUnitCost(candidate({ configured: 5e-7 }), 'uscn-si'))
      .toEqual({ unitCost: 1e-6, source: 'configured' });

    mockedCatalogRoutingCost.mockReturnValue(5e-7);
    expect(resolveEffectiveUnitCost(candidate({ configured: null }), 'uscn-si'))
      .toEqual({ unitCost: 1e-6, source: 'catalog' });
  });

  it('still excludes a genuinely paid session account with a zero balance', () => {
    mockedCatalogRoutingCost.mockReturnValue(0.02);
    const paid = candidate({ configured: 0.02, balance: 0 });
    const cost = resolveEffectiveUnitCost(paid, 'uscn-si');

    const ranked = rankShadowCandidates([shadowInput(cost.unitCost, cost.source, paid.account.balance)]);
    expect(ranked.excluded).toContainEqual({ channelId: 1, reason: '余额不足' });
  });
});
