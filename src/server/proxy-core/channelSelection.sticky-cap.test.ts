import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  getStickyChannelIdMock,
  incrementStickyHitCountMock,
  getChannelInFlightCountMock,
  shouldExploreFromLastSuccessMock,
  getLastSuccessChannelIdMock,
  rememberLastSuccessChannelMock,
  clearLastSuccessChannelMock,
  bindStickyChannelMock,
  clearStickyChannelMock,
  selectChannelMock,
  selectNextChannelMock,
  selectPreferredChannelMock,
  selectSpreadChannelMock,
  configMock,
} = vi.hoisted(() => ({
  getStickyChannelIdMock: vi.fn(),
  incrementStickyHitCountMock: vi.fn(),
  getChannelInFlightCountMock: vi.fn(),
  shouldExploreFromLastSuccessMock: vi.fn(),
  getLastSuccessChannelIdMock: vi.fn(),
  rememberLastSuccessChannelMock: vi.fn(),
  clearLastSuccessChannelMock: vi.fn(),
  bindStickyChannelMock: vi.fn(),
  clearStickyChannelMock: vi.fn(),
  selectChannelMock: vi.fn(),
  selectNextChannelMock: vi.fn(),
  selectPreferredChannelMock: vi.fn(),
  selectSpreadChannelMock: vi.fn(),
  configMock: {
    proxyStickySessionEnabled: true,
    proxyStickyMaxHits: 5,
    proxyRouteProbeRate: 0,
    proxyConcurrencySpreadEnabled: false,
    proxyLastSuccessExplorationInterval: 10,
  },
}));

vi.mock('../services/tokenRouter.js', () => ({
  tokenRouter: {
    selectChannel: (...args: unknown[]) => selectChannelMock(...args),
    selectNextChannel: (...args: unknown[]) => selectNextChannelMock(...args),
    selectPreferredChannel: (...args: unknown[]) => selectPreferredChannelMock(...args),
    selectSpreadChannel: (...args: unknown[]) => selectSpreadChannelMock(...args),
  },
}));

vi.mock('../services/proxyChannelCoordinator.js', () => ({
  ensureProxyChannelAffinityLoaded: vi.fn(async () => {}),
  proxyChannelCoordinator: {
    getStickyChannelId: (...args: unknown[]) => getStickyChannelIdMock(...args),
    incrementStickyHitCount: (...args: unknown[]) => incrementStickyHitCountMock(...args),
    getChannelInFlightCount: (...args: unknown[]) => getChannelInFlightCountMock(...args),
    shouldExploreFromLastSuccess: (...args: unknown[]) => shouldExploreFromLastSuccessMock(...args),
    getLastSuccessChannelId: (...args: unknown[]) => getLastSuccessChannelIdMock(...args),
    incrementLastSuccessHitCount: vi.fn(() => 1),
    rememberLastSuccessChannel: (...args: unknown[]) => rememberLastSuccessChannelMock(...args),
    clearLastSuccessChannel: (...args: unknown[]) => clearLastSuccessChannelMock(...args),
    bindStickyChannel: (...args: unknown[]) => bindStickyChannelMock(...args),
    clearStickyChannel: (...args: unknown[]) => clearStickyChannelMock(...args),
  },
}));

vi.mock('../config.js', () => ({ config: configMock }));

vi.mock('../services/routeRefreshWorkflow.js', () => ({
  refreshModelsAndRebuildRoutesBounded: vi.fn(async () => true),
}));

vi.mock('../services/routeSelectionLog.js', () => ({ logRouteSelection: vi.fn() }));

import { selectProxyChannelForAttempt } from './channelSelection.js';

const channelA = { channel: { id: 11 } } as never;
const balancedSelection = { channel: { id: 22 } } as never;

const baseInput = {
  requestedModel: 'gpt-test',
  downstreamPolicy: {} as never,
  excludeChannelIds: [] as number[],
  stickySessionKey: 'session-1',
  retryCount: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  getChannelInFlightCountMock.mockReturnValue(0);
  shouldExploreFromLastSuccessMock.mockReturnValue(false);
  selectChannelMock.mockResolvedValue(balancedSelection);
  selectPreferredChannelMock.mockResolvedValue(channelA);
  selectNextChannelMock.mockResolvedValue(balancedSelection);
  selectSpreadChannelMock.mockResolvedValue(null);
});

describe('selectProxyChannelForAttempt: sticky hit cap vs last-success re-lock', () => {
  it('uses the sticky channel while under the cap', async () => {
    getStickyChannelIdMock.mockReturnValue(11);
    incrementStickyHitCountMock.mockReturnValue(3);
    const selected = await selectProxyChannelForAttempt(baseInput);
    expect(selected).toBe(channelA);
    expect(selectPreferredChannelMock).toHaveBeenCalled();
  });

  it('forces balanced-v2 when the cap drops the binding, even though last-success points at the same channel', async () => {
    getStickyChannelIdMock.mockReturnValue(11);
    incrementStickyHitCountMock.mockReturnValue(6); // > proxyStickyMaxHits (5)
    getLastSuccessChannelIdMock.mockReturnValue(11); // same channel — the re-lock trap

    const selected = await selectProxyChannelForAttempt(baseInput);

    expect(clearStickyChannelMock).toHaveBeenCalledWith('session-1', 11);
    // The bug: last_success would re-select channel 11 here. The fix skips it.
    expect(selectPreferredChannelMock).not.toHaveBeenCalled();
    expect(shouldExploreFromLastSuccessMock).not.toHaveBeenCalled();
    expect(selectChannelMock).toHaveBeenCalled();
    expect(selected).toBe(balancedSelection);
  });

  it('still allows last-success on a normal first hop below the cap', async () => {
    getStickyChannelIdMock.mockReturnValue(null); // no binding
    getLastSuccessChannelIdMock.mockReturnValue(11);
    shouldExploreFromLastSuccessMock.mockReturnValue(false);

    const selected = await selectProxyChannelForAttempt(baseInput);

    expect(shouldExploreFromLastSuccessMock).toHaveBeenCalled();
    expect(selectPreferredChannelMock).toHaveBeenCalledWith('gpt-test', 11, baseInput.downstreamPolicy, [], { yieldOnLowBalance: true });
    expect(selected).toBe(channelA);
  });

  it('explores balanced-v2 when last-success exploration is due', async () => {
    getStickyChannelIdMock.mockReturnValue(null);
    getLastSuccessChannelIdMock.mockReturnValue(11);
    shouldExploreFromLastSuccessMock.mockReturnValue(true);

    const selected = await selectProxyChannelForAttempt(baseInput);

    expect(selectPreferredChannelMock).not.toHaveBeenCalled();
    expect(selected).toBe(balancedSelection);
  });
});
