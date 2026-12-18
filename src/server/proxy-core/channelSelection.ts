import * as routeRefreshWorkflow from '../services/routeRefreshWorkflow.js';
import {
  ensureProxyChannelAffinityLoaded,
  proxyChannelCoordinator,
} from '../services/proxyChannelCoordinator.js';
import { config } from '../config.js';
import {
  canRetryProxyChannelWithBudget,
  getProxyEffectiveFailoverBudgetMs,
  getProxyEffectiveMaxChannelRetries,
  getProxyMaxChannelRetries,
} from '../services/proxyChannelRetry.js';
import type { DownstreamRoutingPolicy } from '../services/downstreamPolicyTypes.js';
import { resolveDownstreamPolicyModel } from '../services/downstreamPolicyTypes.js';
import { tokenRouter } from '../services/tokenRouter.js';
import { logRouteSelection } from '../services/routeSelectionLog.js';

type SelectedChannel = Awaited<ReturnType<typeof tokenRouter.selectChannel>>;

export const TESTER_FORCED_CHANNEL_HEADER = 'x-metapi-tester-forced-channel-id';
export const TESTER_REQUEST_HEADER = 'x-metapi-tester-request';

function headerValueEquals(
  headers: Record<string, unknown> | undefined,
  expectedKey: string,
  expectedValue: string,
): boolean {
  if (!headers) return false;
  const normalizedExpectedKey = expectedKey.trim().toLowerCase();
  const normalizedExpectedValue = expectedValue.trim().toLowerCase();
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawKey.trim().toLowerCase() !== normalizedExpectedKey) continue;
    if (typeof rawValue === 'string' && rawValue.trim().toLowerCase() === normalizedExpectedValue) {
      return true;
    }
  }
  return false;
}

function isLoopbackClientIp(value: string | null | undefined): boolean {
  const trimmed = (value || '').trim();
  if (!trimmed) return false;
  if (trimmed === '::1' || trimmed === '127.0.0.1') return true;
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice('::ffff:'.length).trim() === '127.0.0.1';
  }
  return false;
}

export function normalizeForcedChannelId(value: unknown): number | null {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value.trim())
      : NaN;
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return null;
  return numeric;
}

type TesterRequestInput = {
  headers?: Record<string, unknown>;
  clientIp?: string | null;
};

export function isTrustedTesterRequest(input?: TesterRequestInput): boolean {
  if (!input) return false;
  if (!isLoopbackClientIp(input.clientIp)) return false;
  return headerValueEquals(input.headers, TESTER_REQUEST_HEADER, '1');
}

export function getTesterForcedChannelId(input?: TesterRequestInput): number | null {
  if (!isTrustedTesterRequest(input)) return null;
  const headers = input?.headers;
  if (!headers) return null;
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawKey.trim().toLowerCase() !== TESTER_FORCED_CHANNEL_HEADER) continue;
    return normalizeForcedChannelId(rawValue);
  }
  return null;
}

export function buildForcedChannelUnavailableMessage(forcedChannelId?: number | null): string {
  const normalizedForcedChannelId = normalizeForcedChannelId(forcedChannelId);
  if (normalizedForcedChannelId === null) {
    return 'No available channels for this model';
  }
  return `指定通道 #${normalizedForcedChannelId} 当前不可用，固定通道模式不会自动切换其他通道`;
}

/**
 * Final answer when no channel could be selected.
 *
 * Two very different situations used to share one 503: a model that is not
 * routed at all (a client/config error the SDK retries forever) and a routed
 * model whose channels are all cooling down or disabled (a real upstream
 * outage). A 404 with `model_not_found` tells SDKs to stop retrying, while
 * everything that cannot be PROVEN to be a missing route keeps the historical
 * 503 so a transient selection failure is never misreported as a bad model.
 */
export type NoChannelFailure = {
  status: 404 | 503;
  payload: {
    error: {
      message: string;
      type: 'invalid_request_error' | 'server_error';
      code?: 'model_not_found';
    };
  };
  /** 404 is a client/config error: it must not page the operator. */
  reportAllFailed: boolean;
};

export async function resolveNoChannelFailure(input: {
  requestedModel: string;
  downstreamPolicy: DownstreamRoutingPolicy;
  retryCount: number;
  forcedChannelId?: number | null;
}): Promise<NoChannelFailure> {
  const unavailable: NoChannelFailure = {
    status: 503,
    payload: {
      error: {
        message: buildForcedChannelUnavailableMessage(input.forcedChannelId),
        type: 'server_error',
      },
    },
    reportAllFailed: true,
  };
  // A forced channel that is unavailable is an operator action, and a request
  // that already burned attempts failed on the upstream — neither is a model
  // configuration problem.
  if (normalizeForcedChannelId(input.forcedChannelId) !== null) return unavailable;
  if (input.retryCount > 0) return unavailable;
  // Route tests and older builds may not expose the explanation entry point;
  // without it the route match is unprovable, so keep the 503.
  if (typeof tokenRouter.explainSelection !== 'function') return unavailable;

  try {
    const effectiveModel = resolveDownstreamPolicyModel(input.requestedModel, input.downstreamPolicy);
    const explanation = await tokenRouter.explainSelection(effectiveModel, [], input.downstreamPolicy);
    if (explanation && explanation.matched === false) {
      return {
        status: 404,
        payload: {
          error: {
            message: `Model not found: ${input.requestedModel}`,
            type: 'invalid_request_error',
            code: 'model_not_found',
          },
        },
        reportAllFailed: false,
      };
    }
  } catch {
    // Explanation is best-effort; an error here proves nothing about the route.
  }
  return unavailable;
}

export function canRetryChannelSelection(
  retryCount: number,
  forcedChannelId?: number | null,
  elapsedMs?: number | null,
  options?: {
    maxRetries?: number;
    budgetMs?: number;
  },
): boolean {
  if (normalizeForcedChannelId(forcedChannelId) !== null) return false;
  const maxRetries = options?.maxRetries ?? getProxyMaxChannelRetries();
  const budgetMs = options?.budgetMs;
  return canRetryProxyChannelWithBudget(retryCount, elapsedMs, budgetMs, maxRetries);
}

/** Resolve adaptive maxRetries + wall-clock budget from eligible candidate count. */
export function resolveProxyFailoverLimits(candidateCount: number): {
  maxRetries: number;
  budgetMs: number;
  attempts: number;
} {
  const maxRetries = getProxyEffectiveMaxChannelRetries(candidateCount);
  const budgetMs = getProxyEffectiveFailoverBudgetMs(candidateCount);
  return {
    maxRetries,
    budgetMs,
    attempts: maxRetries + 1,
  };
}

export async function selectProxyChannelForAttempt(input: {
  requestedModel: string;
  downstreamPolicy: DownstreamRoutingPolicy;
  excludeChannelIds: number[];
  retryCount: number;
  stickySessionKey?: string | null;
  forcedChannelId?: number | null;
  downstreamApiKeyId?: number | null;
  /** Request's estimated context requirement (input + output budget + margin). */
  requiredContextTokens?: number;
}): Promise<SelectedChannel> {
  await ensureProxyChannelAffinityLoaded();
  // Pass a context requirement through only when one exists: the common
  // no-requirement path keeps its historical argument shapes (pinned by
  // call-shape tests), and appending an empty options object would add noise
  // without changing behavior.
  const contextTokens = typeof input.requiredContextTokens === 'number'
    && Number.isFinite(input.requiredContextTokens)
    && input.requiredContextTokens > 0
    ? Math.trunc(input.requiredContextTokens)
    : undefined;
  const normalizedForcedChannelId = normalizeForcedChannelId(input.forcedChannelId);
  if (normalizedForcedChannelId !== null) {
    if (input.retryCount > 0) return null;
    return await tokenRouter.selectPreferredChannel(
      input.requestedModel,
      normalizedForcedChannelId,
      input.downstreamPolicy,
      input.excludeChannelIds,
    );
  }

  let selected: SelectedChannel = null;
  let refreshedRoutes = false;
  let preferredSource: 'sticky' | 'last_success' | null = null;
  let spreadSource: 'sticky' | 'last_success' | null = null;
  // Set when the session-sticky hit cap drops the binding: the model-level
  // last-success memory still points at the just-released channel (every
  // sticky success records it too), so falling through into it would silently
  // re-lock the same site and starve the weighted distribution. One request
  // must go through balanced-v2 instead.
  let stickyCapDropped = false;

  const refreshRoutesForFirstAttempt = async (): Promise<boolean> => {
    if (input.retryCount > 0 || refreshedRoutes) return false;
    refreshedRoutes = true;
    // Bounded on purpose: in the request path a wedged refresh pass must
    // never hold client traffic; on timeout we fall through with the existing
    // route state instead of hanging (see refreshModelsAndRebuildRoutesBounded).
    const refreshed = await routeRefreshWorkflow.refreshModelsAndRebuildRoutesBounded();
    if (!refreshed) {
      console.warn('[proxy/surface] route refresh did not complete (bounded) after empty selection');
    }
    return refreshed;
  };

  const tryPreferredChannel = async (
    preferredChannelId: number,
    source: 'sticky' | 'last_success',
  ): Promise<SelectedChannel> => {
    if (preferredChannelId <= 0 || input.excludeChannelIds.includes(preferredChannelId)) {
      return null;
    }
    const selectionOptions = contextTokens
      ? { yieldOnLowBalance: true, requiredContextTokens: contextTokens }
      : { yieldOnLowBalance: true };
    let preferred = await tokenRouter.selectPreferredChannel(
      input.requestedModel,
      preferredChannelId,
      input.downstreamPolicy,
      input.excludeChannelIds,
      selectionOptions,
    );
    if (!preferred) {
      const refreshSucceeded = await refreshRoutesForFirstAttempt();
      preferred = await tokenRouter.selectPreferredChannel(
        input.requestedModel,
        preferredChannelId,
        input.downstreamPolicy,
        input.excludeChannelIds,
        selectionOptions,
      );
      if (!preferred && refreshSucceeded) {
        if (source === 'sticky' && input.stickySessionKey) {
          proxyChannelCoordinator.clearStickyChannel(input.stickySessionKey, preferredChannelId);
        }
        if (source === 'last_success') {
          proxyChannelCoordinator.clearLastSuccessChannel({
            requestedModel: input.requestedModel,
            downstreamApiKeyId: input.downstreamApiKeyId,
            channelId: preferredChannelId,
          });
        }
      }
    }
    if (preferred) preferredSource = source;
    return preferred;
  };

  // Concurrency-spread (config.proxyConcurrencySpreadEnabled): when the
  // affinity channel (sticky / last-success) is already serving a request, a
  // second concurrent hop must not pile onto the same site. Prefer another
  // idle eligible candidate (different site first); when everything is busy
  // the router falls back to the least-loaded alternative; when no
  // alternative is dispatchable the historical affinity path below runs
  // unchanged. Serial traffic (affinity channel idle) never enters here.
  const tryConcurrentSpread = async (
    preferredChannelId: number,
    source: 'sticky' | 'last_success',
  ): Promise<SelectedChannel> => {
    if (!config.proxyConcurrencySpreadEnabled) return null;
    if (proxyChannelCoordinator.getChannelInFlightCount(preferredChannelId) <= 0) return null;
    const spread = await tokenRouter.selectSpreadChannel(
      input.requestedModel,
      preferredChannelId,
      input.downstreamPolicy,
      {
        excludeChannelIds: input.excludeChannelIds,
        ...(contextTokens ? { requiredContextTokens: contextTokens } : {}),
        channelLoad: (channelId: number) => proxyChannelCoordinator.getChannelInFlightCount(channelId),
      },
    );
    if (spread) spreadSource = source;
    return spread;
  };

  if (input.retryCount === 0) {
    // Probability-Guarded Routing: each first-hop request independently skips
    // sticky and last-success affinity with probability `probeRate`, forcing
    // a balanced-v2 weighted sample. This keeps short-session traffic
    // converging to the configured weights without waiting for a long sticky
    // hit-chain to reach its cap. The last-success anchor is unaffected:
    // failover paths (retryCount > 0) still prefer the known-good channel.
    const shouldProbe = !input.forcedChannelId
      && Math.random() < config.proxyRouteProbeRate;
    if (!shouldProbe && input.stickySessionKey) {
      const stickyChannelId = proxyChannelCoordinator.getStickyChannelId(input.stickySessionKey);
      if (stickyChannelId) {
        // Concurrency-spread first: spreading never consumes the sticky hit
        // count (the binding was not used), so once the burst ends the serial
        // sticky-chain behavior is exactly what it was.
        selected = await tryConcurrentSpread(stickyChannelId, 'sticky');
      }
      if (!selected && stickyChannelId) {
        const hitCount = proxyChannelCoordinator.incrementStickyHitCount(input.stickySessionKey);
        if (hitCount > config.proxyStickyMaxHits) {
          // Consecutive-hit cap reached: discard the session-level affinity so
          // dense same-key traffic re-enters balanced-v2 instead of
          // monopolizing one site. IMPORTANT: do NOT fall through into
          // last_success here — the model-level memory would point at the same
          // channel (it was successful before), silently re-locking the site
          // and starving the weighted distribution. Forcing balanced-v2 keeps
          // the long-run request mix aligned with the configured weights.
          proxyChannelCoordinator.clearStickyChannel(input.stickySessionKey, stickyChannelId);
          stickyCapDropped = true;
        } else {
          selected = await tryPreferredChannel(stickyChannelId, 'sticky');
        }
      }
    }
    if (!selected && !shouldProbe && !stickyCapDropped) {
      const lastSuccessChannelId = proxyChannelCoordinator.getLastSuccessChannelId({
        requestedModel: input.requestedModel,
        downstreamApiKeyId: input.downstreamApiKeyId,
      });
      if (lastSuccessChannelId) {
        const explore = proxyChannelCoordinator.shouldExploreFromLastSuccess({
          requestedModel: input.requestedModel,
          downstreamApiKeyId: input.downstreamApiKeyId,
          explorationInterval: config.proxyLastSuccessExplorationInterval,
        });
        if (!explore) {
          // Concurrency-spread: while the last-success channel is serving a
          // request, a second concurrent hop prefers another idle candidate
          // before reusing it. Null keeps the safety-net path below.
          selected = await tryConcurrentSpread(lastSuccessChannelId, 'last_success');
          if (!selected) {
            // Model-level last-success affinity is an event-driven safety net:
            // it has no hit-count cap (unlike the session-level sticky binding,
            // which re-balances to avoid one client monopolizing a channel).
            // A good channel stays preferred until it fails or an exploration
            // replaces it with another successful channel.
            selected = await tryPreferredChannel(lastSuccessChannelId, 'last_success');
          }
        }
      }
    }
  }

  if (!selected && input.retryCount > 0) {
    // Failover recovery anchor: when the current channel failed and we are
    // switching sites, prefer the model-level last-success memory so a good
    // channel (successful moments ago and not yet excluded) is tried before
    // falling back to weighted randomness. The surface already clears that
    // memory for the failing channel itself, so this only helps when another
    // healthy channel is known-good. This applies regardless of the first-hop
    // sticky cap: a failed attempt should always fall back to the known-good
    // anchor before burning more budget on random choices.
    const lastSuccessChannelId = proxyChannelCoordinator.getLastSuccessChannelId({
      requestedModel: input.requestedModel,
      downstreamApiKeyId: input.downstreamApiKeyId,
    });
    if (lastSuccessChannelId) {
      selected = await tryPreferredChannel(lastSuccessChannelId, 'last_success');
    }
  }

  if (!selected) {
    if (input.retryCount === 0) {
      selected = contextTokens
        ? await tokenRouter.selectChannel(input.requestedModel, input.downstreamPolicy, { requiredContextTokens: contextTokens })
        : await tokenRouter.selectChannel(input.requestedModel, input.downstreamPolicy);
    } else {
      selected = contextTokens
        ? await tokenRouter.selectNextChannel(
          input.requestedModel,
          input.excludeChannelIds,
          input.downstreamPolicy,
          { requiredContextTokens: contextTokens },
        )
        : await tokenRouter.selectNextChannel(
          input.requestedModel,
          input.excludeChannelIds,
          input.downstreamPolicy,
        );
    }
  }

  if (!selected && input.retryCount === 0 && !refreshedRoutes) {
    await refreshRoutesForFirstAttempt();
    selected = contextTokens
      ? await tokenRouter.selectChannel(input.requestedModel, input.downstreamPolicy, { requiredContextTokens: contextTokens })
      : await tokenRouter.selectChannel(input.requestedModel, input.downstreamPolicy);
  }

  const stickyHit = preferredSource === 'sticky' || !!(
    input.stickySessionKey
    && selected
    && proxyChannelCoordinator.getStickyChannelId(input.stickySessionKey) === selected.channel.id
  );
  logRouteSelection({
    requestedModel: input.requestedModel,
    selected,
    retryCount: input.retryCount,
    sticky: !spreadSource && (stickyHit || preferredSource === 'last_success'),
    forcedChannelId: input.forcedChannelId,
    reason: input.forcedChannelId
      ? 'forced'
      : preferredSource === 'sticky'
        ? 'sticky'
        : preferredSource === 'last_success'
          ? 'last_success'
          : spreadSource
            ? 'concurrent_spread'
            : (input.retryCount > 0 ? 'failover' : 'primary'),
  });

  return selected;
}
