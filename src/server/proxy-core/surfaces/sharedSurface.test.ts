import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Response as UndiciResponse } from 'undici';
import { EMPTY_DOWNSTREAM_ROUTING_POLICY } from '../../services/downstreamPolicyTypes.js';
import { config } from '../../config.js';

const selectChannelMock = vi.fn();
const selectNextChannelMock = vi.fn();
const selectPreferredChannelMock = vi.fn();
const selectSpreadChannelMock = vi.fn();
const recordFailureMock = vi.fn();
const refreshModelsAndRebuildRoutesMock = vi.fn();
const composeProxyLogMessageMock = vi.fn();
const formatUtcSqlDateTimeMock = vi.fn();
const insertProxyLogMock = vi.fn();
const resolveChannelProxyUrlMock = vi.fn();
const withSiteRecordProxyRequestInitMock = vi.fn();
const dispatchRuntimeRequestMock = vi.fn();
const reportProxyAllFailedMock = vi.fn();
const reportTokenExpiredMock = vi.fn();
const resetTokenExpiredSightingsMock = vi.fn();
const isTokenExpiredErrorMock = vi.fn();
const shouldRetryProxyRequestMock = vi.fn();
const recordOauthQuotaHeadersSnapshotMock = vi.fn();
const recordOauthQuotaResetHintMock = vi.fn();
const recordSuccessMock = vi.fn();
const resolveProxyUsageWithSelfLogFallbackMock = vi.fn();
const resolveProxyLogBillingMock = vi.fn();
const refreshOauthAccessTokenSingleflightMock = vi.fn();
const getStickyChannelIdMock = vi.fn();
const getLastSuccessChannelIdMock = vi.fn();
const rememberLastSuccessChannelMock = vi.fn();
const clearLastSuccessChannelMock = vi.fn();
const bindStickyChannelMock = vi.fn();
const clearStickyChannelMock = vi.fn();
const acquireChannelLeaseMock = vi.fn();
const buildStickySessionKeyMock = vi.fn();
const getChannelInFlightCountMock = vi.fn();
const shouldExploreFromLastSuccessMock = vi.fn();
const incrementStickyHitCountMock = vi.fn(() => 1);
const consoleWarnMock = vi.spyOn(console, 'warn').mockImplementation(() => {});
const consoleErrorMock = vi.spyOn(console, 'error').mockImplementation(() => {});
const mathRandomMock = vi.spyOn(Math, 'random');

vi.mock('../../services/tokenRouter.js', () => ({
  tokenRouter: {
    selectChannel: (...args: unknown[]) => selectChannelMock(...args),
    selectNextChannel: (...args: unknown[]) => selectNextChannelMock(...args),
    selectPreferredChannel: (...args: unknown[]) => selectPreferredChannelMock(...args),
    selectSpreadChannel: (...args: unknown[]) => selectSpreadChannelMock(...args),
    recordFailure: (...args: unknown[]) => recordFailureMock(...args),
    recordSuccess: (...args: unknown[]) => recordSuccessMock(...args),
  },
}));

vi.mock('../../services/proxyChannelCoordinator.js', () => ({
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
    acquireChannelLease: (...args: unknown[]) => acquireChannelLeaseMock(...args),
    buildStickySessionKey: (...args: unknown[]) => buildStickySessionKeyMock(...args),
  },
}));

vi.mock('../../services/routeRefreshWorkflow.js', () => ({
  refreshModelsAndRebuildRoutes: (...args: unknown[]) => refreshModelsAndRebuildRoutesMock(...args),
  refreshModelsAndRebuildRoutesBounded: async (...args: unknown[]) => {
    try {
      await refreshModelsAndRebuildRoutesMock(...args);
      return true;
    } catch {
      return false;
    }
  },
}));

vi.mock('../../services/proxyLogMessage.js', async (importOriginal) => {
  // keep composeProxyLogMessage mocked (call arguments are asserted below) but
  // expose the real pure locator so the failure path behaves like production
  const actual = await importOriginal<typeof import('../../services/proxyLogMessage.js')>();
  return {
    composeProxyLogMessage: (...args: unknown[]) => composeProxyLogMessageMock(...args),
    proxyLogFailureLocator: actual.proxyLogFailureLocator,
  };
});

vi.mock('../../services/localTimeService.js', () => ({
  formatUtcSqlDateTime: (...args: unknown[]) => formatUtcSqlDateTimeMock(...args),
}));

vi.mock('../../services/proxyLogStore.js', () => ({
  insertProxyLog: (...args: unknown[]) => insertProxyLogMock(...args),
}));

vi.mock('../../services/siteProxy.js', () => ({
  resolveChannelProxyUrl: (...args: unknown[]) => resolveChannelProxyUrlMock(...args),
  withSiteRecordProxyRequestInit: (...args: unknown[]) => withSiteRecordProxyRequestInitMock(...args),
}));

vi.mock('../../services/runtimeDispatch.js', () => ({
  dispatchRuntimeRequest: (...args: unknown[]) => dispatchRuntimeRequestMock(...args),
}));

vi.mock('../../services/alertService.js', () => ({
  reportProxyAllFailed: (...args: unknown[]) => reportProxyAllFailedMock(...args),
  reportTokenExpired: (...args: unknown[]) => reportTokenExpiredMock(...args),
  resetTokenExpiredSightings: (...args: unknown[]) => resetTokenExpiredSightingsMock(...args),
}));

vi.mock('../../services/alertRules.js', () => ({
  isTokenExpiredError: (...args: unknown[]) => isTokenExpiredErrorMock(...args),
}));

vi.mock('../../services/proxyRetryPolicy.js', () => ({
  shouldRetryProxyRequest: (...args: unknown[]) => shouldRetryProxyRequestMock(...args),
  shouldAbortSameSiteEndpointFallback: () => false,
  canRetryInPlaceForRecoveringFailure: () => false,
  shouldInPlaceRetryEmptyContentOnce: () => false,
}));

vi.mock('../../services/proxyUsageFallbackService.js', () => ({
  resolveProxyUsageWithSelfLogFallback: (...args: unknown[]) => resolveProxyUsageWithSelfLogFallbackMock(...args),
}));

vi.mock('../../services/proxyBilling.js', () => ({
  resolveProxyLogBilling: (...args: unknown[]) => resolveProxyLogBillingMock(...args),
}));

describe('selectSurfaceChannelForAttempt', () => {
  afterAll(() => {
    consoleWarnMock.mockRestore();
    consoleErrorMock.mockRestore();
    mathRandomMock.mockRestore();
  });

  beforeEach(() => {
    selectChannelMock.mockReset();
    selectNextChannelMock.mockReset();
    selectPreferredChannelMock.mockReset();
    recordFailureMock.mockReset();
    refreshModelsAndRebuildRoutesMock.mockReset();
    composeProxyLogMessageMock.mockReset();
    formatUtcSqlDateTimeMock.mockReset();
    insertProxyLogMock.mockReset();
    resolveChannelProxyUrlMock.mockReset();
    withSiteRecordProxyRequestInitMock.mockReset();
    dispatchRuntimeRequestMock.mockReset();
    reportProxyAllFailedMock.mockReset();
    reportTokenExpiredMock.mockReset();
    resetTokenExpiredSightingsMock.mockReset();
    isTokenExpiredErrorMock.mockReset();
    shouldRetryProxyRequestMock.mockReset();
    recordOauthQuotaHeadersSnapshotMock.mockReset();
    recordOauthQuotaResetHintMock.mockReset();
    recordSuccessMock.mockReset();
    resolveProxyUsageWithSelfLogFallbackMock.mockReset();
    resolveProxyLogBillingMock.mockReset();
    refreshOauthAccessTokenSingleflightMock.mockReset();
    getStickyChannelIdMock.mockReset();
    getLastSuccessChannelIdMock.mockReset();
    rememberLastSuccessChannelMock.mockReset();
    clearLastSuccessChannelMock.mockReset();
    bindStickyChannelMock.mockReset();
    clearStickyChannelMock.mockReset();
    acquireChannelLeaseMock.mockReset();
    buildStickySessionKeyMock.mockReset();
    selectSpreadChannelMock.mockReset();
    getChannelInFlightCountMock.mockReset();
    getChannelInFlightCountMock.mockReturnValue(0);
    shouldExploreFromLastSuccessMock.mockReset();
    shouldExploreFromLastSuccessMock.mockReturnValue(false);
    incrementStickyHitCountMock.mockReset();
    incrementStickyHitCountMock.mockReturnValue(1);
    consoleWarnMock.mockClear();
    consoleErrorMock.mockClear();
    mathRandomMock.mockReturnValue(0.99);
    getLastSuccessChannelIdMock.mockReturnValue(null);
  });

  it('refreshes models and retries selectChannel on the first attempt when no channel is available', async () => {
    const selected = { channel: { id: 11 } };
    selectChannelMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(selected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
    });

    expect(result).toBe(selected);
    expect(selectChannelMock).toHaveBeenCalledTimes(2);
    expect(selectNextChannelMock).not.toHaveBeenCalled();
    expect(refreshModelsAndRebuildRoutesMock).toHaveBeenCalledTimes(1);
  });

  it('passes the estimated context requirement through to channel selection', async () => {
    const selected = { channel: { id: 22 } };
    selectChannelMock.mockResolvedValueOnce(selected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      requiredContextTokens: 150000,
    });

    expect(result).toBe(selected);
    expect(selectChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
      { requiredContextTokens: 150000 },
    );
  });

  it('uses selectNextChannel on retry attempts without refreshing models', async () => {
    const selected = { channel: { id: 22 } };
    selectNextChannelMock.mockResolvedValueOnce(selected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [11],
      retryCount: 1,
    });

    expect(result).toBe(selected);
    expect(selectChannelMock).not.toHaveBeenCalled();
    expect(selectNextChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      [11],
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
    );
    expect(refreshModelsAndRebuildRoutesMock).not.toHaveBeenCalled();
  });

  it('prefers the sticky session channel on the first attempt when it is still eligible', async () => {
    const selected = { channel: { id: 55 } };
    getStickyChannelIdMock.mockReturnValueOnce(55);
    selectPreferredChannelMock.mockResolvedValueOnce(selected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      stickySessionKey: 'sticky-session',
    });

    expect(result).toBe(selected);
    expect(selectPreferredChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      55,
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
      [],
      { yieldOnLowBalance: true },
    );
    expect(selectChannelMock).not.toHaveBeenCalled();
    expect(clearStickyChannelMock).not.toHaveBeenCalled();
  });

  it('spreads to an idle alternative while the sticky channel is already in flight', async () => {
    const spreadSelected = { channel: { id: 66 } };
    getStickyChannelIdMock.mockReturnValue(55);
    getChannelInFlightCountMock.mockImplementation((channelId: number) => (channelId === 55 ? 1 : 0));
    selectSpreadChannelMock.mockResolvedValueOnce(spreadSelected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      stickySessionKey: 'sticky-session',
    });

    expect(result).toBe(spreadSelected);
    expect(selectSpreadChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      55,
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
      expect.objectContaining({
        excludeChannelIds: [],
        channelLoad: expect.any(Function),
      }),
    );
    expect(selectPreferredChannelMock).not.toHaveBeenCalled();
    // The spread hop never used the sticky binding: its hit chain must not advance.
    expect(incrementStickyHitCountMock).not.toHaveBeenCalled();
    expect(clearStickyChannelMock).not.toHaveBeenCalled();
  });

  it('falls back to the sticky channel when no spread alternative is dispatchable', async () => {
    const stickySelected = { channel: { id: 55 } };
    getStickyChannelIdMock.mockReturnValue(55);
    getChannelInFlightCountMock.mockImplementation((channelId: number) => (channelId === 55 ? 2 : 0));
    selectSpreadChannelMock.mockResolvedValueOnce(null);
    selectPreferredChannelMock.mockResolvedValueOnce(stickySelected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      stickySessionKey: 'sticky-session',
    });

    expect(result).toBe(stickySelected);
    expect(selectSpreadChannelMock).toHaveBeenCalledTimes(1);
    expect(selectPreferredChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      55,
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
      [],
      { yieldOnLowBalance: true },
    );
    expect(incrementStickyHitCountMock).toHaveBeenCalledTimes(1);
  });

  it('keeps serial sticky behavior when the affinity channel is idle', async () => {
    const stickySelected = { channel: { id: 55 } };
    getStickyChannelIdMock.mockReturnValue(55);
    getChannelInFlightCountMock.mockReturnValue(0);
    selectPreferredChannelMock.mockResolvedValueOnce(stickySelected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      stickySessionKey: 'sticky-session',
    });

    expect(result).toBe(stickySelected);
    expect(selectSpreadChannelMock).not.toHaveBeenCalled();
    expect(selectPreferredChannelMock).toHaveBeenCalledTimes(1);
  });

  it('does not spread when the concurrency-spread switch is off', async () => {
    const originalSpreadEnabled = config.proxyConcurrencySpreadEnabled;
    config.proxyConcurrencySpreadEnabled = false;
    try {
      const stickySelected = { channel: { id: 55 } };
      getStickyChannelIdMock.mockReturnValue(55);
      getChannelInFlightCountMock.mockReturnValue(4);
      selectPreferredChannelMock.mockResolvedValueOnce(stickySelected);

      const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
      const result = await selectSurfaceChannelForAttempt({
        requestedModel: 'gpt-5.2',
        downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
        excludeChannelIds: [],
        retryCount: 0,
        stickySessionKey: 'sticky-session',
      });

      expect(result).toBe(stickySelected);
      expect(selectSpreadChannelMock).not.toHaveBeenCalled();
      expect(selectPreferredChannelMock).toHaveBeenCalledTimes(1);
    } finally {
      config.proxyConcurrencySpreadEnabled = originalSpreadEnabled;
    }
  });

  it('spreads off the last-success channel when the sticky binding is gone', async () => {
    const spreadSelected = { channel: { id: 88 } };
    getStickyChannelIdMock.mockReturnValue(null);
    getLastSuccessChannelIdMock.mockReturnValue(77);
    getChannelInFlightCountMock.mockImplementation((channelId: number) => (channelId === 77 ? 1 : 0));
    selectSpreadChannelMock.mockResolvedValueOnce(spreadSelected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
    });

    expect(result).toBe(spreadSelected);
    expect(shouldExploreFromLastSuccessMock).toHaveBeenCalledTimes(1);
    expect(selectSpreadChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      77,
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
      expect.objectContaining({
        excludeChannelIds: [],
        channelLoad: expect.any(Function),
      }),
    );
    expect(selectPreferredChannelMock).not.toHaveBeenCalled();
  });

  it('uses the forced tester channel before sticky or automatic selection', async () => {
    const selected = { channel: { id: 88 } };
    selectPreferredChannelMock.mockResolvedValueOnce(selected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      stickySessionKey: 'sticky-session',
      forcedChannelId: 88,
    });

    expect(result).toBe(selected);
    expect(selectPreferredChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      88,
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
      [],
    );
    expect(getStickyChannelIdMock).not.toHaveBeenCalled();
    expect(selectChannelMock).not.toHaveBeenCalled();
    expect(selectNextChannelMock).not.toHaveBeenCalled();
    expect(refreshModelsAndRebuildRoutesMock).not.toHaveBeenCalled();
  });

  it('does not refresh or fall back when the forced tester channel is unavailable', async () => {
    selectPreferredChannelMock.mockResolvedValueOnce(null);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      forcedChannelId: 91,
    });

    expect(result).toBeNull();
    expect(selectPreferredChannelMock).toHaveBeenCalledWith(
      'gpt-5.2',
      91,
      EMPTY_DOWNSTREAM_ROUTING_POLICY,
      [],
    );
    expect(selectChannelMock).not.toHaveBeenCalled();
    expect(selectNextChannelMock).not.toHaveBeenCalled();
    expect(refreshModelsAndRebuildRoutesMock).not.toHaveBeenCalled();
  });

  it('refreshes and retries the sticky preferred channel before clearing a stale binding', async () => {
    const selected = { channel: { id: 22 } };
    getStickyChannelIdMock.mockReturnValueOnce(55);
    selectPreferredChannelMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    selectChannelMock.mockResolvedValueOnce(selected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      stickySessionKey: 'sticky-session',
    });

    expect(result).toBe(selected);
    expect(refreshModelsAndRebuildRoutesMock).toHaveBeenCalledTimes(1);
    expect(selectPreferredChannelMock).toHaveBeenCalledTimes(2);
    expect(clearStickyChannelMock).toHaveBeenCalledWith('sticky-session', 55);
    expect(selectChannelMock).toHaveBeenCalledWith('gpt-5.2', EMPTY_DOWNSTREAM_ROUTING_POLICY);
  });

  it('keeps the sticky binding when route refresh recovers the preferred channel', async () => {
    const selected = { channel: { id: 55 } };
    getStickyChannelIdMock.mockReturnValueOnce(55);
    selectPreferredChannelMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(selected);

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
      stickySessionKey: 'sticky-session',
    });

    expect(result).toBe(selected);
    expect(refreshModelsAndRebuildRoutesMock).toHaveBeenCalledTimes(1);
    expect(selectPreferredChannelMock).toHaveBeenCalledTimes(2);
    expect(clearStickyChannelMock).not.toHaveBeenCalled();
    expect(selectChannelMock).not.toHaveBeenCalled();
  });

  it('logs refresh failures and still retries selection once on the first attempt', async () => {
    const selected = { channel: { id: 33 } };
    selectChannelMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(selected);
    refreshModelsAndRebuildRoutesMock.mockRejectedValueOnce(new Error('refresh failed'));

    const { selectSurfaceChannelForAttempt } = await import('./sharedSurface.js');
    const result = await selectSurfaceChannelForAttempt({
      requestedModel: 'gpt-5.2',
      downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
      excludeChannelIds: [],
      retryCount: 0,
    });

    expect(result).toBe(selected);
    expect(selectChannelMock).toHaveBeenCalledTimes(2);
    expect(consoleWarnMock).toHaveBeenCalledWith(
      '[proxy/surface] route refresh did not complete (bounded) after empty selection',
    );
  });

  it('writes proxy logs through the shared log formatter and store', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);

    const { writeSurfaceProxyLog } = await import('./sharedSurface.js');
    await writeSurfaceProxyLog({
      warningScope: 'chat',
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33 },
        actualModel: 'upstream-model',
      },
      modelRequested: 'gpt-5.2',
      status: 'failed',
      httpStatus: 502,
      latencyMs: 1200,
      errorMessage: 'upstream failed',
      retryCount: 1,
      downstreamPath: '/v1/chat/completions',
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      estimatedCost: 0.42,
      billingDetails: { source: 'test' },
      upstreamPath: '/v1/responses',
      usageSource: 'self-log',
      clientContext: {
        clientKind: 'codex',
        clientAppId: 'app-id',
        clientAppName: 'App',
        clientConfidence: 'high' as unknown as undefined,
        sessionId: 'sess-1',
        traceHint: 'trace-1',
      },
      downstreamApiKeyId: 44,
    });

    expect(composeProxyLogMessageMock).toHaveBeenCalledWith({
      clientKind: 'codex',
      sessionId: 'sess-1',
      traceHint: 'trace-1',
      traceId: null,
      downstreamPath: '/v1/chat/completions',
      upstreamPath: '/v1/responses',
      usageSource: 'self-log',
      errorCode: 'upstream_5xx',
      // Locator: this fixture's selected channel has no site object, so only the
      // upstream status is known. The composer renders [status:] on the row.
      siteLabel: null,
      upstreamStatus: 502,
      errorMessage: 'upstream failed',
    });
    expect(insertProxyLogMock).toHaveBeenCalledWith({
      routeId: 22,
      channelId: 11,
      accountId: 33,
      downstreamApiKeyId: 44,
      modelRequested: 'gpt-5.2',
      modelActual: 'upstream-model',
      status: 'failed',
      httpStatus: 502,
      isStream: null,
      firstByteLatencyMs: null,
      latencyMs: 1200,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      estimatedCost: 0.42,
      billingDetails: { source: 'test' },
      clientFamily: 'codex',
      clientAppId: 'app-id',
      clientAppName: 'App',
      clientConfidence: 'high',
      requestTraceId: null,
      tokenId: null,
      errorMessage: 'normalized error',
      retryCount: 1,
      createdAt: '2026-03-21 22:00:00',
    });
  });

  it('builds runtime dispatch requests with site proxy initialization', async () => {
    const site = { url: 'https://upstream.example.com' };
    const request = {
      endpoint: 'responses' as const,
      path: '/v1/responses',
      headers: { authorization: 'Bearer test' },
      body: { model: 'gpt-5.2', input: 'hello' },
      runtime: { executor: 'default' as const },
    };
    resolveChannelProxyUrlMock.mockReturnValue('http://proxy.example.com');
    withSiteRecordProxyRequestInitMock.mockImplementation(async (_site, init, proxyUrl) => ({
      ...init,
      proxyUrl,
    }));
    dispatchRuntimeRequestMock.mockResolvedValue('ok');

    const { createSurfaceDispatchRequest } = await import('./sharedSurface.js');
    const dispatchRequest = createSurfaceDispatchRequest({
      site,
      accountExtraConfig: '{"proxyUrl":"http://proxy.example.com"}',
    });
    const result = await dispatchRequest(request, 'https://target.example.com/v1/responses');

    expect(result).toBe('ok');
    expect(resolveChannelProxyUrlMock).toHaveBeenCalledWith(
      site,
      '{"proxyUrl":"http://proxy.example.com"}',
    );
    expect(dispatchRuntimeRequestMock).toHaveBeenCalledTimes(1);
    const dispatchArg = dispatchRuntimeRequestMock.mock.calls[0]?.[0];
    expect(dispatchArg.siteUrl).toBe('https://upstream.example.com');
    expect(dispatchArg.targetUrl).toBe('https://target.example.com/v1/responses');
    expect(dispatchArg.request).toBe(request);
    return dispatchArg.buildInit('https://target.example.com/v1/responses', {
      headers: { authorization: 'Bearer test' },
      body: { model: 'gpt-5.2', input: 'hello' },
    }).then((init: Record<string, unknown>) => {
      expect(withSiteRecordProxyRequestInitMock).toHaveBeenCalledWith(site, {
        method: 'POST',
        headers: { authorization: 'Bearer test' },
        body: JSON.stringify({ model: 'gpt-5.2', input: 'hello' }),
      }, 'http://proxy.example.com');
      expect(init).toEqual({
        method: 'POST',
        headers: { authorization: 'Bearer test' },
        body: JSON.stringify({ model: 'gpt-5.2', input: 'hello' }),
        proxyUrl: 'http://proxy.example.com',
      });
    });
  });

  it('retries retryable upstream HTTP failures through the shared failure toolkit', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(true);
    isTokenExpiredErrorMock.mockReturnValue(false);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'chat',
      downstreamPath: '/v1/chat/completions',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: 44,
    });

    const result = await toolkit.handleUpstreamFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { name: 'Codex OAuth' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      status: 429,
      errText: 'quota exceeded',
      rawErrText: '{"error":"quota exceeded"}',
      latencyMs: 1200,
      retryCount: 0,
    });

    expect(result).toEqual({ action: 'retry', excludeSiteId: null });
    expect(recordFailureMock).toHaveBeenCalledWith(11, {
      status: 429,
      errorText: '{"error":"quota exceeded"}',
      modelName: 'upstream-model',
    });
    expect(reportProxyAllFailedMock).not.toHaveBeenCalled();
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({
      channelId: 11,
      accountId: 33,
      downstreamApiKeyId: 44,
      modelRequested: 'gpt-5.2',
      modelActual: 'upstream-model',
      status: 'failed',
      httpStatus: 429,
      latencyMs: 1200,
      errorMessage: 'normalized error',
      retryCount: 0,
    }));
  });

  it('estimates cost for failed attempts that already consumed tokens', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(false);
    isTokenExpiredErrorMock.mockReturnValue(false);
    resolveProxyLogBillingMock.mockResolvedValue({
      estimatedCost: 0.042,
      billingDetails: { source: 'estimate' },
    });

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'chat',
      downstreamPath: '/v1/chat/completions',
      maxRetries: 1,
      clientContext: null,
      downstreamApiKeyId: null,
    });

    await toolkit.handleDetectedFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'relay-user' },
        site: { id: 55, name: 'MotoMoto' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.6-terra',
      modelName: 'upstream-model',
      failure: { status: 502, reason: 'Upstream returned empty content' },
      latencyMs: 323,
      retryCount: 1,
      promptTokens: 1200,
      completionTokens: 0,
      totalTokens: 1200,
    });

    // The relay may bill consumed prompt tokens even though no output was
    // produced; the failed row must carry the best-effort estimate.
    expect(resolveProxyLogBillingMock).toHaveBeenCalledWith(expect.objectContaining({
      modelName: 'upstream-model',
      parsedUsage: expect.objectContaining({
        promptTokens: 1200,
        completionTokens: 0,
        totalTokens: 1200,
      }),
    }));
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      estimatedCost: 0.042,
      billingDetails: { source: 'estimate' },
    }));

    // Attempts without token usage skip the estimate entirely (no pricing call).
    resolveProxyLogBillingMock.mockClear();
    insertProxyLogMock.mockClear();
    await toolkit.handleDetectedFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'relay-user' },
        site: { id: 55, name: 'MotoMoto' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.6-terra',
      modelName: 'upstream-model',
      failure: { status: 502, reason: 'Upstream returned HTTP 502' },
      latencyMs: 100,
      retryCount: 1,
    });
    expect(resolveProxyLogBillingMock).not.toHaveBeenCalled();
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      // Unknown cost stays NULL: 0 is a legitimate "known free" value and the
      // usage aggregator must not re-price an unknown row from its tokens.
      estimatedCost: null,
    }));
  });

  it('keeps retryable failures on the retry path even when quota hint recording fails', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(true);
    isTokenExpiredErrorMock.mockReturnValue(false);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'chat',
      downstreamPath: '/v1/chat/completions',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: null,
    });

    await expect(toolkit.handleUpstreamFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { name: 'Codex OAuth' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      status: 429,
      errText: 'quota exceeded',
      rawErrText: '{"error":"quota exceeded"}',
      latencyMs: 1200,
      retryCount: 0,
    })).resolves.toEqual({ action: 'retry', excludeSiteId: null });
  });

  it('returns a terminal upstream error response and reports token expiration when retries stop', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(false);
    isTokenExpiredErrorMock.mockReturnValue(true);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'responses',
      downstreamPath: '/v1/responses',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: null,
    });

    const result = await toolkit.handleUpstreamFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { id: 55, name: 'Codex OAuth' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      status: 401,
      errText: 'expired token',
      rawErrText: 'expired token',
      latencyMs: 900,
      retryCount: 2,
    });

    expect(result).toMatchObject({
      action: 'respond',
      status: 401,
      payload: {
        error: {
          type: 'upstream_error',
        },
      },
    });
    expect(reportTokenExpiredMock).toHaveBeenCalledWith({
      accountId: 33,
      siteId: 55,
      username: 'oauth-user',
      siteName: 'Codex OAuth',
      detail: 'HTTP 401',
      proxyTokenId: null,
    });
    expect(reportProxyAllFailedMock).toHaveBeenCalledWith({
      model: 'gpt-5.2',
      reason: 'upstream returned HTTP 401',
      outcome: 'request_failed',
      attemptedChannels: 3,
      configuredAttempts: 3,
    });
  });

  it('preserves the failed proxy key identity while retrying a relay 401', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-11-10 07:47:18');
    insertProxyLogMock.mockResolvedValue(undefined);
    isTokenExpiredErrorMock.mockReturnValue(true);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'chat',
      downstreamPath: '/v1/chat/completions',
      maxRetries: 2,
    });
    const outcome = await toolkit.handleUpstreamFailure({
      selected: {
        channel: { id: 11, routeId: 22, tokenId: 229 },
        account: { id: 33, username: 'relay-user' },
        site: { id: 55, name: 'relay' },
      },
      requestedModel: 'deepseek-flash',
      modelName: 'deepseek-flash',
      status: 401,
      errText: 'Invalid token',
      latencyMs: 20,
      retryCount: 0,
    });

    expect(outcome).toMatchObject({ action: 'retry' });
    expect(recordFailureMock).toHaveBeenCalledWith(11, expect.objectContaining({ status: 401 }));
    expect(reportTokenExpiredMock).toHaveBeenCalledWith(expect.objectContaining({ accountId: 33, proxyTokenId: 229 }));
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', httpStatus: 401 }));
  });

  it('returns terminal failures even when final alerting throws', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(false);
    isTokenExpiredErrorMock.mockReturnValue(true);
    reportTokenExpiredMock.mockRejectedValue(new Error('token alert failed'));

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'responses',
      downstreamPath: '/v1/responses',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: null,
    });

    await expect(toolkit.handleUpstreamFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { name: 'Codex OAuth' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      status: 401,
      errText: 'expired token',
      rawErrText: 'expired token',
      latencyMs: 900,
      retryCount: 2,
    })).resolves.toMatchObject({
      action: 'respond',
      status: 401,
      payload: {
        error: {
          type: 'upstream_error',
        },
      },
    });
  });

  it('handles detected proxy failures through the shared failure toolkit', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(false);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'chat',
      downstreamPath: '/v1/chat/completions',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: null,
    });

    const result = await toolkit.handleDetectedFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { name: 'Codex OAuth' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      failure: {
        status: 500,
        reason: 'upstream failure',
      },
      latencyMs: 700,
      retryCount: 2,
      promptTokens: 12,
      completionTokens: 4,
      totalTokens: 16,
      upstreamPath: '/v1/responses',
    });

    expect(result).toMatchObject({
      action: 'respond',
      status: 500,
      payload: {
        error: {
          message: 'upstream failure',
          type: 'upstream_error',
        },
      },
    });
    expect(recordFailureMock).toHaveBeenCalledWith(11, {
      status: 500,
      errorText: 'upstream failure',
      modelName: 'upstream-model',
    });
    expect(reportProxyAllFailedMock).toHaveBeenCalledWith({
      model: 'gpt-5.2',
      reason: 'upstream failure',
      outcome: 'request_failed',
      attemptedChannels: 3,
      configuredAttempts: 3,
    });
  });

  it('returns a terminal 502 for exhausted network failures through the shared failure toolkit', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'responses',
      downstreamPath: '/v1/responses',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: null,
    });

    const result = await toolkit.handleExecutionError({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { name: 'Codex OAuth' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      errorMessage: 'socket hang up',
      latencyMs: 650,
      retryCount: 2,
    });

    expect(result).toMatchObject({
      action: 'respond',
      status: 502,
      payload: {
        error: {
          message: 'socket hang up',
          type: 'upstream_error',
          code: 'upstream_5xx',
        },
      },
    });
    expect(recordFailureMock).toHaveBeenCalledWith(11, {
      errorText: 'socket hang up',
      modelName: 'upstream-model',
    });
    expect(reportProxyAllFailedMock).toHaveBeenCalledWith({
      model: 'gpt-5.2',
      reason: 'socket hang up',
      outcome: 'request_failed',
      attemptedChannels: 3,
      configuredAttempts: 3,
    });
  });

  it('does not advance the failover streak for same-retryCount in-place grace retries', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(true);
    isTokenExpiredErrorMock.mockReturnValue(false);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'chat',
      downstreamPath: '/v1/chat/completions',
      maxRetries: 3,
      clientContext: null,
      downstreamApiKeyId: 44,
    });
    const selected = {
      channel: { id: 11, routeId: 22 },
      account: { id: 33, username: 'oauth-user' },
      site: { id: 55, name: 'relay' },
      actualModel: 'gpt-5.2',
    };
    const failure = {
      selected,
      requestedModel: 'gpt-5.2',
      modelName: 'gpt-5.2',
      status: 502,
      errText: 'Upstream returned HTTP 502',
      rawErrText: 'Cloudflare 502: Bad gateway',
      latencyMs: 500,
    };
    // Fresh channel attempt (retryCount 0): streak becomes 1, still retryable.
    const first = await toolkit.handleUpstreamFailure({ ...failure, retryCount: 0 });
    expect(first.action).toBe('retry');
    // In-place grace retry of the SAME channel keeps retryCount unchanged: its
    // failure must NOT push the streak to the stop threshold while healthy
    // candidates remain untried.
    const second = await toolkit.handleUpstreamFailure({ ...failure, retryCount: 0 });
    expect(second.action).toBe('retry');
    expect(reportProxyAllFailedMock).not.toHaveBeenCalled();
  });

  it('still stops failover after two distinct fresh channels fail with low-value failures', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(true);
    isTokenExpiredErrorMock.mockReturnValue(false);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'chat',
      downstreamPath: '/v1/chat/completions',
      maxRetries: 3,
      clientContext: null,
      downstreamApiKeyId: 44,
    });
    const selected = {
      channel: { id: 11, routeId: 22 },
      account: { id: 33, username: 'oauth-user' },
      site: { id: 55, name: 'relay' },
      actualModel: 'gpt-5.2',
    };
    const failure = {
      selected,
      requestedModel: 'gpt-5.2',
      modelName: 'gpt-5.2',
      status: 502,
      errText: 'Upstream returned HTTP 502',
      rawErrText: 'Cloudflare 502: Bad gateway',
      latencyMs: 500,
    };
    const first = await toolkit.handleUpstreamFailure({ ...failure, retryCount: 0 });
    expect(first.action).toBe('retry');
    // A later attempt on a DIFFERENT fresh channel advances retryCount: the
    // streak now reaches the stop threshold and failover must terminate.
    const second = await toolkit.handleUpstreamFailure({ ...failure, retryCount: 1 });
    expect(second.action).toBe('respond');
    expect(reportProxyAllFailedMock).toHaveBeenCalled();
  });

  it('records stream failures with error text even without a runtime status code', async () => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-03-21 22:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);

    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    const toolkit = createSurfaceFailureToolkit({
      warningScope: 'responses',
      downstreamPath: '/v1/responses',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: null,
    });

    await toolkit.recordStreamFailure({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { name: 'Codex OAuth' },
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      errorMessage: 'stream exploded',
      latencyMs: 450,
      retryCount: 1,
    });

    expect(recordFailureMock).toHaveBeenCalledWith(11, {
      errorText: 'stream exploded',
      modelName: 'upstream-model',
    });
  });

  it('records shared success bookkeeping with usage fallback, billing, and success logging', async () => {
    resolveProxyUsageWithSelfLogFallbackMock.mockResolvedValue({
      promptTokens: 20,
      completionTokens: 8,
      totalTokens: 28,
      recoveredFromSelfLog: true,
      estimatedCostFromQuota: 0.42,
      selfLogBillingMeta: null,
      usageSource: 'self-log',
    });
    resolveProxyLogBillingMock.mockResolvedValue({
      estimatedCost: 0.42,
      billingDetails: { source: 'pricing-test' },
    });
    const logSuccess = vi.fn().mockResolvedValue(undefined);
    const recordDownstreamCost = vi.fn();

    const { recordSurfaceSuccess } = await import('./sharedSurface.js');
    const result = await recordSurfaceSuccess({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api', name: 'Codex OAuth' },
        tokenValue: 'live-token',
        tokenName: 'default',
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      parsedUsage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: null,
      },
      requestStartedAtMs: 1000,
      latencyMs: 250,
      retryCount: 1,
      upstreamPath: '/v1/responses',
      logSuccess,
      recordDownstreamCost,
    });

    expect(resolveProxyUsageWithSelfLogFallbackMock).toHaveBeenCalledWith({
      site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api', name: 'Codex OAuth' },
      account: { id: 33, username: 'oauth-user' },
      tokenValue: 'live-token',
      tokenName: 'default',
      modelName: 'upstream-model',
      requestStartedAtMs: 1000,
      requestEndedAtMs: 1250,
      localLatencyMs: 250,
      upstreamUsagePresent: true,
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      },
    });
    expect(resolveProxyLogBillingMock).toHaveBeenCalledWith({
      site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api', name: 'Codex OAuth' },
      account: { id: 33, username: 'oauth-user' },
      modelName: 'upstream-model',
      parsedUsage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: null,
      },
      resolvedUsage: {
        promptTokens: 20,
        completionTokens: 8,
        totalTokens: 28,
        recoveredFromSelfLog: true,
        estimatedCostFromQuota: 0.42,
        selfLogBillingMeta: null,
        usageSource: 'self-log',
      },
      tokenGroup: null,
    });
    expect(recordSuccessMock).toHaveBeenCalledWith(11, 250, 0.42, 'upstream-model');
    expect(recordDownstreamCost).toHaveBeenCalledWith(0.42);
    expect(logSuccess).toHaveBeenCalledWith({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api', name: 'Codex OAuth' },
        tokenValue: 'live-token',
        tokenName: 'default',
        actualModel: 'upstream-model',
      },
      modelRequested: 'gpt-5.2',
      status: 'success',
      httpStatus: 200,
      isStream: null,
      firstByteLatencyMs: null,
      latencyMs: 250,
      errorMessage: null,
      retryCount: 1,
      promptTokens: 20,
      completionTokens: 8,
      totalTokens: 28,
      usageSource: 'self-log',
      estimatedCost: 0.42,
      billingDetails: { source: 'pricing-test' },
      upstreamPath: '/v1/responses',
    });
    expect(result).toEqual({
      resolvedUsage: {
        promptTokens: 20,
        completionTokens: 8,
        totalTokens: 28,
        recoveredFromSelfLog: true,
        estimatedCostFromQuota: 0.42,
        selfLogBillingMeta: null,
        usageSource: 'self-log',
      },
      estimatedCost: 0.42,
      billingDetails: { source: 'pricing-test' },
    });
  });

  it('feeds mapped-model successes into the requested-model first-byte window', async () => {
    const { recordSurfaceSuccess } = await import('./sharedSurface.js');
    const { clearPerformanceShadowMetrics, listPerformanceShadowAttempts, getPerformanceShadowMetrics } = await import('../../services/performanceShadow.js');
    const { resolveSurfaceFirstByteWindowMs } = await import('../surfaceFirstByteWindow.js');
    const originalTimeout = config.proxyFirstByteTimeoutSec;
    clearPerformanceShadowMetrics();
    config.proxyFirstByteTimeoutSec = 120;
    resolveProxyUsageWithSelfLogFallbackMock.mockResolvedValue({
      promptTokens: 5, completionTokens: 3, totalTokens: 8,
      recoveredFromSelfLog: false, estimatedCostFromQuota: 0,
      selfLogBillingMeta: null, usageSource: 'upstream',
    });
    resolveProxyLogBillingMock.mockResolvedValue({ estimatedCost: 0, billingDetails: null });
    try {
      for (let i = 0; i < 8; i += 1) {
        await recordSurfaceSuccess({
          selected: {
            channel: { id: 11, routeId: 22 },
            account: { id: 33 },
            site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api' },
            tokenValue: 'fixture-token', actualModel: 'upstream-model-variant',
          },
          requestedModel: 'requested-model', modelName: 'upstream-model-variant',
          parsedUsage: {
            promptTokens: 5, completionTokens: 3, totalTokens: 8,
            cacheReadTokens: 0, cacheCreationTokens: 0, promptTokensIncludeCache: null,
          },
          isStream: true, firstByteLatencyMs: 2_000, latencyMs: 4_000,
          requestStartedAtMs: Date.now() - 4_000, retryCount: 0,
          logSuccess: vi.fn().mockResolvedValue(undefined),
        });
      }
      const key = { routeId: 22, siteId: 44, modelName: 'requested-model', isStream: true };
      expect(listPerformanceShadowAttempts(key)).toHaveLength(8);
      expect(getPerformanceShadowMetrics(key)?.sampleCount).toBe(8);
      expect(resolveSurfaceFirstByteWindowMs(key)).toBeLessThan(120_000);
      expect(recordSuccessMock).toHaveBeenCalledWith(11, 4_000, 0, 'upstream-model-variant');
    } finally {
      config.proxyFirstByteTimeoutSec = originalTimeout;
      clearPerformanceShadowMetrics();
    }
  });

  it('logs unknown usage as null tokens while preserving success bookkeeping', async () => {
    resolveProxyUsageWithSelfLogFallbackMock.mockResolvedValue({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      recoveredFromSelfLog: false,
      estimatedCostFromQuota: 0,
      selfLogBillingMeta: null,
      usageSource: 'unknown',
    });
    resolveProxyLogBillingMock.mockResolvedValue({
      estimatedCost: 0,
      billingDetails: null,
    });
    const logSuccess = vi.fn().mockResolvedValue(undefined);

    const { recordSurfaceSuccess } = await import('./sharedSurface.js');
    await recordSurfaceSuccess({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api', name: 'Upstream' },
        tokenValue: 'live-token',
        tokenName: 'default',
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      parsedUsage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: null,
      },
      requestStartedAtMs: 1000,
      latencyMs: 250,
      retryCount: 0,
      upstreamPath: '/v1/chat/completions',
      logSuccess,
    });

    expect(resolveProxyUsageWithSelfLogFallbackMock).toHaveBeenCalledWith(expect.objectContaining({
      upstreamUsagePresent: false,
    }));
    expect(logSuccess).toHaveBeenCalledWith(expect.objectContaining({
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      usageSource: 'unknown',
    }));
  });

  it.each([229, null])('only resets the successful proxy key %s', async (tokenId) => {
    resolveProxyUsageWithSelfLogFallbackMock.mockResolvedValue({
      promptTokens: 10, completionTokens: 5, totalTokens: 15,
      recoveredFromSelfLog: false, estimatedCostFromQuota: 0,
      selfLogBillingMeta: null, usageSource: 'upstream',
    });
    resolveProxyLogBillingMock.mockResolvedValue({ estimatedCost: 0, billingDetails: null });
    const { recordSurfaceSuccess } = await import('./sharedSurface.js');

    await recordSurfaceSuccess({
      selected: {
        channel: { id: 11, routeId: 22, tokenId },
        account: { id: 33, username: 'relay-user' },
        site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api' },
        tokenValue: 'test-token', tokenName: 'default', actualModel: 'upstream-model',
      },
      requestedModel: 'test-model', modelName: 'upstream-model',
      parsedUsage: {
        promptTokens: 10, completionTokens: 5, totalTokens: 15,
        cacheReadTokens: 0, cacheCreationTokens: 0, promptTokensIncludeCache: null,
      },
      requestStartedAtMs: 1000, latencyMs: 250, retryCount: 0,
      logSuccess: vi.fn().mockResolvedValue(undefined),
    });

    expect(resetTokenExpiredSightingsMock).toHaveBeenCalledTimes(1);
    expect(resetTokenExpiredSightingsMock).toHaveBeenCalledWith(33, tokenId);
  });

  it('treats success metrics as best-effort when requested', async () => {
    resolveProxyUsageWithSelfLogFallbackMock.mockRejectedValueOnce(new Error('billing failed'));
    const logSuccess = vi.fn().mockResolvedValue(undefined);
    const recordDownstreamCost = vi.fn();

    const { recordSurfaceSuccess } = await import('./sharedSurface.js');
    const result = await recordSurfaceSuccess({
      selected: {
        channel: { id: 11, routeId: 22 },
        account: { id: 33, username: 'oauth-user' },
        site: { id: 44, url: 'https://upstream.example.com', platform: 'new-api', name: 'Codex OAuth' },
        tokenValue: 'live-token',
        tokenName: 'default',
        actualModel: 'upstream-model',
      },
      requestedModel: 'gpt-5.2',
      modelName: 'upstream-model',
      parsedUsage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: null,
      },
      requestStartedAtMs: 1000,
      latencyMs: 250,
      retryCount: 1,
      upstreamPath: '/v1/responses',
      logSuccess,
      recordDownstreamCost,
      bestEffortMetrics: {
        errorLabel: '[proxy/chat] failed to record success metrics',
      },
    });

    expect(consoleErrorMock).toHaveBeenCalledWith(
      '[proxy/chat] failed to record success metrics',
      expect.any(Error),
    );
    expect(recordSuccessMock).toHaveBeenCalledWith(11, 250, 0, 'upstream-model');
    expect(recordDownstreamCost).toHaveBeenCalledWith(0);
    expect(logSuccess).toHaveBeenCalledWith(expect.objectContaining({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      estimatedCost: 0,
      billingDetails: null,
    }));
    expect(result).toEqual({
      resolvedUsage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        recoveredFromSelfLog: false,
        estimatedCostFromQuota: 0,
        selfLogBillingMeta: null,
        usageSource: 'upstream',
      },
      estimatedCost: 0,
      billingDetails: null,
    });
  });
});

describe('clearSurfaceStickyChannel', () => {
  it('clears the session sticky binding but preserves model-level last-success', async () => {
    const { clearSurfaceStickyChannel } = await import('./sharedSurface.js');

    clearSurfaceStickyChannel({
      stickySessionKey: 'session-1',
      selected: { channel: { id: 55 } },
      requestedModel: 'gpt-5.2',
      downstreamApiKeyId: 7,
    });

    // Session sticky is dropped…
    expect(clearStickyChannelMock).toHaveBeenCalledWith('session-1', 55);
    // …but last-success must survive so the recovery pass / next hop can
    // still fall back to the channel that most recently worked for this model.
    expect(clearLastSuccessChannelMock).not.toHaveBeenCalled();
  });
});

describe('clearSurfaceChannelAffinity', () => {
  it('drops the session sticky binding and the model-level last-success hint together', async () => {
    const { clearSurfaceChannelAffinity } = await import('./sharedSurface.js');

    clearSurfaceChannelAffinity({
      stickySessionKey: 'session-1',
      selected: { channel: { id: 55 } },
      requestedModel: 'gpt-5.2',
      downstreamApiKeyId: 7,
    });

    expect(clearStickyChannelMock).toHaveBeenCalledWith('session-1', 55);
    expect(clearLastSuccessChannelMock).toHaveBeenCalledWith({
      requestedModel: 'gpt-5.2',
      downstreamApiKeyId: 7,
      channelId: 55,
    });
  });
});

describe('wireStreamCancelOnClientDisconnect', () => {
  it('cancels the upstream reader when the client disconnects mid-stream', async () => {
    const { wireStreamCancelOnClientDisconnect } = await import('./sharedSurface.js');
    const cancelFn = vi.fn(async () => { });
    const listeners: Record<string, () => void> = {};
    const fakeRaw = {
      writableEnded: false,
      destroyed: false,
      on: vi.fn((event: string, listener: () => void) => { listeners[event] = listener; }),
      removeListener: vi.fn((event: string) => { delete listeners[event]; }),
    };
    const reply = { raw: fakeRaw } as any;

    const unwire = wireStreamCancelOnClientDisconnect(reply, () => cancelFn);

    // Client aborts the connection: close fires with writableEnded false.
    fakeRaw.writableEnded = false;
    fakeRaw.destroyed = true;
    listeners['close']();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelFn).toHaveBeenCalledTimes(1);

    unwire();
    expect(fakeRaw.removeListener).toHaveBeenCalledWith('close', expect.any(Function));
  });

  it('does not cancel when the response finished normally', async () => {
    const { wireStreamCancelOnClientDisconnect } = await import('./sharedSurface.js');
    const cancelFn = vi.fn(async () => { });
    const listeners: Record<string, () => void> = {};
    const fakeRaw = {
      writableEnded: false,
      destroyed: false,
      on: vi.fn((event: string, listener: () => void) => { listeners[event] = listener; }),
      removeListener: vi.fn((event: string) => { delete listeners[event]; }),
    };
    const reply = { raw: fakeRaw } as any;

    const unwire = wireStreamCancelOnClientDisconnect(reply, () => cancelFn);

    // Normal completion: end() set writableEnded before close fires.
    fakeRaw.writableEnded = true;
    listeners['close']();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelFn).not.toHaveBeenCalled();

    unwire();
  });

  it('removes the listener so a later close does not cancel after normal completion', async () => {
    const { wireStreamCancelOnClientDisconnect } = await import('./sharedSurface.js');
    const cancelFn = vi.fn(async () => { });
    const listeners: Record<string, () => void> = {};
    const fakeRaw = {
      writableEnded: false,
      destroyed: false,
      on: vi.fn((event: string, listener: () => void) => { listeners[event] = listener; }),
      removeListener: vi.fn((event: string) => { delete listeners[event]; }),
    };
    const reply = { raw: fakeRaw } as any;

    const unwire = wireStreamCancelOnClientDisconnect(reply, () => cancelFn);
    unwire();

    fakeRaw.writableEnded = false;
    listeners['close']?.();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelFn).not.toHaveBeenCalled();
  });
});

describe('conversation turn-cap terminal handling', () => {
  const XINGCHI_TURN_ERROR = '当前会话模型已回复 105 轮，达到上限。This conversation has reached 105 model turns.';

  const turnSelected = {
    channel: { id: 11, routeId: 22 },
    account: { id: 33, username: 'oauth-user' },
    site: { id: 7, name: 'Xingchi' },
    actualModel: 'gpt-6.1-sol',
  };

  beforeEach(() => {
    composeProxyLogMessageMock.mockReturnValue('normalized error');
    formatUtcSqlDateTimeMock.mockReturnValue('2026-12-17 12:00:00');
    insertProxyLogMock.mockResolvedValue(undefined);
    shouldRetryProxyRequestMock.mockReturnValue(true);
    isTokenExpiredErrorMock.mockReturnValue(false);
    recordFailureMock.mockReset();
  });

  async function makeToolkit() {
    const { createSurfaceFailureToolkit } = await import('./sharedSurface.js');
    return createSurfaceFailureToolkit({
      warningScope: 'responses',
      downstreamPath: '/v1/responses',
      maxRetries: 2,
      clientContext: null,
      downstreamApiKeyId: 44,
    });
  }

  it('answers 409 context_length_exceeded for a turn-cap rejection instead of failing over', async () => {
    const toolkit = await makeToolkit();
    const result = await toolkit.handleUpstreamFailure({
      selected: turnSelected,
      requestedModel: 'gpt-6.1-sol',
      modelName: 'gpt-6.1-sol',
      status: 400,
      errText: XINGCHI_TURN_ERROR,
      rawErrText: XINGCHI_TURN_ERROR,
      latencyMs: 800,
      retryCount: 0,
      sentModelTurns: 105,
    });

    expect(result.action).toBe('respond');
    if (result.action !== 'respond') return;
    expect(result.status).toBe(409);
    expect(result.payload.error.code).toBe('context_length_exceeded');
    expect(result.payload.error.type).toBe('invalid_request_error');
    expect(result.payload.error.message).toContain('请压缩上下文后重试');
    expect(result.payload.error.message).toContain('Xingchi');
    // A turn cap is a conversation-shape verdict, not channel health: no
    // failure cooldown mark, but the failed log row is still kept.
    expect(recordFailureMock).not.toHaveBeenCalled();
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({
      channelId: 11,
      status: 'failed',
      httpStatus: 400,
    }));
    expect(reportProxyAllFailedMock).not.toHaveBeenCalled();
  });

  it('answers 409 at 422 too — no channel_model cooldown for a healthy site', async () => {
    const toolkit = await makeToolkit();
    const result = await toolkit.handleUpstreamFailure({
      selected: turnSelected,
      requestedModel: 'gpt-6.1-sol',
      modelName: 'gpt-6.1-sol',
      status: 422,
      errText: 'Maximum of 40 turns per conversation exceeded.',
      rawErrText: 'Maximum of 40 turns per conversation exceeded.',
      latencyMs: 700,
      retryCount: 0,
    });

    expect(result.action).toBe('respond');
    if (result.action !== 'respond') return;
    expect(result.status).toBe(409);
    expect(result.payload.error.code).toBe('context_length_exceeded');
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('keeps the normal failover path for a non-turn 400 (control)', async () => {
    const toolkit = await makeToolkit();
    const result = await toolkit.handleUpstreamFailure({
      selected: turnSelected,
      requestedModel: 'gpt-6.1-sol',
      modelName: 'gpt-6.1-sol',
      status: 400,
      errText: 'Invalid request',
      rawErrText: 'Invalid request',
      latencyMs: 300,
      retryCount: 0,
    });

    expect(result.action).toBe('retry');
  });

  it('handleDetectedFailure: a turn verdict before output starts is terminal 409', async () => {
    const toolkit = await makeToolkit();
    const result = await toolkit.handleDetectedFailure({
      selected: turnSelected,
      requestedModel: 'gpt-6.1-sol',
      modelName: 'gpt-6.1-sol',
      failure: { status: 400, reason: XINGCHI_TURN_ERROR },
      latencyMs: 900,
      retryCount: 0,
      sentModelTurns: 105,
    });

    expect(result.action).toBe('respond');
    if (result.action !== 'respond') return;
    expect(result.status).toBe(409);
    expect(result.payload.error.code).toBe('context_length_exceeded');
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('handleDetectedFailure: output already started keeps the normal path', async () => {
    const toolkit = await makeToolkit();
    const result = await toolkit.handleDetectedFailure({
      selected: turnSelected,
      requestedModel: 'gpt-6.1-sol',
      modelName: 'gpt-6.1-sol',
      failure: { status: 400, reason: XINGCHI_TURN_ERROR },
      latencyMs: 900,
      retryCount: 0,
      outputStarted: true,
      sentModelTurns: 105,
    });

    expect(result.action).toBe('retry');
  });
});
