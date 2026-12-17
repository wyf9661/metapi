import { formatUtcSqlDateTime } from '../../services/localTimeService.js';
import type { FastifyReply } from 'fastify';
import { resolveChannelProxyUrl, withSiteRecordProxyRequestInit } from '../../services/siteProxy.js';
import type { SiteProxyConfigLike } from '../../services/siteProxy.js';
import { tokenRouter } from '../../services/tokenRouter.js';
import { resolveProxyUsageWithSelfLogFallback } from '../../services/proxyUsageFallbackService.js';
import type { DownstreamRoutingPolicy } from '../../services/downstreamPolicyTypes.js';
import { reportProxyAllFailed, reportTokenExpired, resetTokenExpiredSightings } from '../../services/alertService.js';
import { isTokenExpiredError } from '../../services/alertRules.js';
import { canRetryInPlaceForRecoveringFailure } from '../../services/proxyRetryPolicy.js';
import {
  createFailoverStreakState,
  noteFailoverFailureAndShouldStop,
  type FailoverStreakState,
} from '../../services/proxyChannelRetry.js';
import {
  buildProxyFailureDisposition,
  shouldExcludeSiteForRequestFailure,
  type ProxyFailureDisposition,
} from '../../services/siteFailureClassification.js';
import { mapUpstreamErrorForClient } from '../../shared/siteProtocolProfile.js';
import { detectConversationTurnRejection } from '../../shared/conversationTurnSignals.js';
import { composeProxyLogMessage, proxyLogFailureLocator } from '../../services/proxyLogMessage.js';
import { resolveProxyLogBilling } from '../../services/proxyBilling.js';
import type { DownstreamClientContext } from '../downstreamClientContext.js';
import { insertProxyLog } from '../../services/proxyLogStore.js';
import { dispatchRuntimeRequest } from '../../services/runtimeDispatch.js';
import type { BuiltEndpointRequest } from '../orchestration/endpointFlow.js';
import { proxyChannelCoordinator } from '../../services/proxyChannelCoordinator.js';
import { recordPerformanceShadowSample, recordPerformanceShadowAttempt } from '../../services/performanceShadow.js';
import { parseUpstreamRetryHint } from '../../services/upstreamRetryAfter.js';
import { parseLocalFirstByteTimeoutBudgetMs } from '../firstByteTimeout.js';
import {
  lookupSiteConversationTurnLimit,
  observeContextOverflowFailure,
  observeConversationTurnCapFailure,
  observeSuccessfulPromptUsage,
} from '../../services/siteContextCapabilityService.js';
import {
  selectChannelSkippingCappedConversation,
  type ConversationCapLookup,
} from '../conversationCapSelection.js';
import { selectProxyChannelForAttempt } from '../channelSelection.js';

type SelectedChannel = Awaited<ReturnType<typeof tokenRouter.selectChannel>>;
type SurfaceWarningScope = 'chat' | 'responses' | 'gemini';

type SurfaceSelectedChannel = {
  channel: { routeId: number | null; id: number; tokenId?: number | null };
  account: { id: number; username?: string | null };
  site: { id?: number | null; name?: string | null };
  actualModel?: string | null;
  requestOverrideRules?: unknown;
  routeId?: number | null;
  tokenGroup?: string | null;
};

type SurfaceFailureResponse = {
  action: 'respond';
  status: number;
  payload: {
    error: {
      message: string;
      type: string;
      code?: string;
    };
  };
};

/**
 * The terminal client answer for a conversation that outgrew a relay's
 * per-conversation turn cap and packing could not rescue it: the same
 * context_length_exceeded verdict the xingchi plugin learned in production,
 * so pi/codex-style clients compact their own context and retry. The wording
 * avoids quota vocabulary (上限/余额/额度) so a magpie in front of metapi does
 * not mistake the 409 for a failQuota member error, and 409 itself is outside
 * magpie's retryable/context-overflow statuses — the group neither retries nor
 * switches members; the client's own compaction is the recovery.
 */
export function buildConversationTurnLimitErrorPayload(
  siteName: string | null | undefined,
  detail: string,
): { error: { message: string; type: string; code: string } } {
  const label = String(siteName || '').trim() || '上游';
  return {
    error: {
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
      message: `context_length_exceeded: ${label} 当前会话的模型回复轮次已满，请压缩上下文后重试（${detail}）。`,
    },
  };
}

type SurfaceFailureOutcome =
  | { action: 'retry'; excludeSiteId?: number | null; inPlace?: boolean; minuteRateLimitRetry?: boolean }
  | SurfaceFailureResponse;

type SurfaceSuccessSelectedChannel = SurfaceSelectedChannel & {
  account: Record<string, unknown> & {
    id: number;
    username?: string | null;
    accessToken?: string | null;
    apiToken?: string | null;
    extraConfig?: string | null;
    platformUserId?: number | null;
  };
  site: Record<string, unknown> & {
    id: number;
    url: string;
    platform: string;
    apiKey?: string | null;
    proxyUrl?: string | null;
    name?: string | null;
  };
  tokenValue: string;
  tokenName?: string | null;
};

type SurfaceUsageSummary = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  promptTokensIncludeCache: boolean | null;
};

type SurfaceResolvedUsageSummary = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  recoveredFromSelfLog: boolean;
  estimatedCostFromQuota: number;
  selfLogBillingMeta: import('../../services/proxyUsageFallbackService.js').SelfLogBillingMeta | null;
  usageSource: 'upstream' | 'self-log' | 'unknown';
};

function lookupChannelConversationCap(
  selected: SelectedChannel,
  requestedModel: string,
): ConversationCapLookup | null {
  if (!selected) return null;
  const known = lookupSiteConversationTurnLimit(selected.site.id, [
    selected.channel.sourceModel,
    requestedModel,
  ]);
  return known ? { cap: known.cap, matchedName: known.matchedName } : null;
}

export async function selectSurfaceChannelForAttempt(input: {
  requestedModel: string;
  downstreamPolicy: DownstreamRoutingPolicy;
  excludeChannelIds: number[];
  retryCount: number;
  stickySessionKey?: string | null;
  forcedChannelId?: number | null;
  downstreamApiKeyId?: number | null;
  /** Request's estimated context requirement (input + output budget + margin). */
  requiredContextTokens?: number;
  /** Assistant replies this request already carries (conversation length). */
  requiredTurns?: number;
}): Promise<SelectedChannel> {
  const requiredTurns = Math.trunc(Number(input.requiredTurns) || 0);
  if (requiredTurns <= 0) return await selectProxyChannelForAttempt(input);
  // A site whose learned per-conversation turn cap this request has already
  // reached answers every further request with the same terminal 4xx, so
  // asking it again is pure waste. Unknown caps never skip (fail-open): the
  // first rejection teaches the value and the next request skips that site
  // from the start. Bounded, and a fully-capped pool falls back to the
  // historical choice instead of inventing a new failure mode.
  return await selectChannelSkippingCappedConversation<SelectedChannel>({
    requestedModel: input.requestedModel,
    excludeChannelIds: input.excludeChannelIds,
    requiredTurns,
    select: (excludeChannelIds) => (
      excludeChannelIds === input.excludeChannelIds
        ? selectProxyChannelForAttempt(input)
        : selectProxyChannelForAttempt({ ...input, excludeChannelIds })
    ),
    lookupCap: (selected, requestedModel) => lookupChannelConversationCap(selected, requestedModel),
  });
}

export function buildSurfaceStickySessionKey(input: {
  clientContext?: DownstreamClientContext | null;
  requestedModel: string;
  downstreamPath: string;
  downstreamApiKeyId?: number | null;
}): string | null {
  return proxyChannelCoordinator.buildStickySessionKey({
    clientKind: input.clientContext?.clientKind || null,
    sessionId: input.clientContext?.sessionId || null,
    requestedModel: input.requestedModel,
    downstreamPath: input.downstreamPath,
    downstreamApiKeyId: input.downstreamApiKeyId,
  });
}

export function getSurfaceStickyPreferredChannelId(stickySessionKey?: string | null): number | null {
  if (!stickySessionKey) return null;
  return proxyChannelCoordinator.getStickyChannelId(stickySessionKey) ?? null;
}

export function bindSurfaceStickyChannel(input: {
  stickySessionKey?: string | null;
  selected: {
    channel: { id: number };
    account?: { extraConfig?: string | null; oauthProvider?: string | null } | null;
  };
  requestedModel?: string | null;
  downstreamApiKeyId?: number | null;
}): void {
  proxyChannelCoordinator.bindStickyChannel(
    input.stickySessionKey,
    input.selected.channel.id,
    input.selected.account || undefined,
  );
  proxyChannelCoordinator.rememberLastSuccessChannel({
    requestedModel: input.requestedModel,
    downstreamApiKeyId: input.downstreamApiKeyId,
    channelId: input.selected.channel.id,
  });
}

export function clearSurfaceStickyChannel(input: {
  stickySessionKey?: string | null;
  selected: {
    channel: { id: number };
  };
  requestedModel?: string | null;
  downstreamApiKeyId?: number | null;
}): void {
  // Only drop the session-level sticky binding; the model-level last-success
  // memory is a separate hint and is not touched here. Failure paths that
  // intend to invalidate BOTH hints must call clearSurfaceChannelAffinity()
  // instead — keeping the two calls apart is how some chat branches ended up
  // clearing only the sticky binding and leaving a failed channel as the
  // preferred hop for the same model.
  proxyChannelCoordinator.clearStickyChannel(
    input.stickySessionKey,
    input.selected.channel.id,
  );
}

/**
 * Invalidate every routing hint pointing at the channel an attempt just failed
 * on: the session-level sticky binding and the model-level last-success
 * memory. `bindSurfaceStickyChannel` writes both on success, so a failure has
 * to drop both — otherwise the next request for the same model re-enters the
 * pool anchored to the channel that just died.
 */
export function clearSurfaceChannelAffinity(input: {
  stickySessionKey?: string | null;
  selected: {
    channel: { id: number };
  };
  requestedModel?: string | null;
  downstreamApiKeyId?: number | null;
}): void {
  clearSurfaceStickyChannel(input);
  proxyChannelCoordinator.clearLastSuccessChannel({
    requestedModel: input.requestedModel,
    downstreamApiKeyId: input.downstreamApiKeyId,
    channelId: input.selected.channel.id,
  });
}

export async function acquireSurfaceChannelLease(input: {
  stickySessionKey?: string | null;
  selected: {
    channel: { id: number };
    account?: { extraConfig?: string | null; oauthProvider?: string | null } | null;
  };
}) {
  return await proxyChannelCoordinator.acquireChannelLease({
    // Only session-addressable requests should consume the guarded per-channel
    // lease pool. Requests without a stable downstream session key should keep
    // the pre-sticky-session parallel behavior instead of contending globally.
    channelId: input.stickySessionKey ? input.selected.channel.id : 0,
    accountExtraConfig: input.selected.account?.extraConfig,
    accountOauthProvider: input.selected.account?.oauthProvider,
  });
}

export function buildSurfaceChannelBusyMessage(waitMs: number): string {
  return waitMs > 0
    ? `Channel busy: waited ${waitMs}ms for an available session slot`
    : 'Channel busy: no session slot available';
}

export async function writeSurfaceProxyLog(input: {
  warningScope: string;
  selected: {
    channel: { routeId: number | null; id: number | null; tokenId?: number | null };
    account: { id: number | null };
    /** Site identity for the [site:] failure locator (name only; no DB read). */
    site?: { id?: number | null; name?: string | null } | null;
    actualModel?: string | null;
  };
  modelRequested: string;
  status: string;
  httpStatus: number;
  isStream?: boolean | null;
  firstByteLatencyMs?: number | null;
  latencyMs: number;
  errorMessage: string | null;
  retryCount: number;
  downstreamPath: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  estimatedCost?: number;
  billingDetails?: unknown;
  upstreamPath?: string | null;
  usageSource?: 'upstream' | 'self-log' | 'unknown' | null;
  clientContext?: DownstreamClientContext | null;
  downstreamApiKeyId?: number | null;
  errorCode?: string | null;
  traceId?: string | null;
}): Promise<void> {
  try {
    const createdAt = formatUtcSqlDateTime(new Date());
    const inferredErrorCode = input.errorCode
      || (input.status === 'failed' && input.errorMessage
        ? mapUpstreamErrorForClient(input.httpStatus || 502, input.errorMessage).code
        : null);
    const normalizedErrorMessage = composeProxyLogMessage({
      clientKind: input.clientContext?.clientKind && input.clientContext.clientKind !== 'generic'
        ? input.clientContext.clientKind
        : null,
      sessionId: input.clientContext?.sessionId || null,
      traceHint: input.clientContext?.traceHint || null,
      traceId: input.traceId || null,
      downstreamPath: input.downstreamPath,
      upstreamPath: input.upstreamPath || null,
      usageSource: input.usageSource || null,
      errorCode: inferredErrorCode,
      ...proxyLogFailureLocator({
        status: input.status,
        siteName: input.selected.site?.name ?? null,
        upstreamStatus: input.httpStatus,
      }),
      errorMessage: input.errorMessage,
    });
    await insertProxyLog({
      routeId: input.selected.channel.routeId,
      channelId: input.selected.channel.id,
      accountId: input.selected.account.id,
      downstreamApiKeyId: input.downstreamApiKeyId ?? null,
      modelRequested: input.modelRequested,
      modelActual: input.selected.actualModel ?? null,
      status: input.status,
      httpStatus: input.httpStatus,
      isStream: input.isStream ?? null,
      firstByteLatencyMs: input.firstByteLatencyMs ?? null,
      latencyMs: input.latencyMs,
      promptTokens: input.promptTokens ?? null,
      completionTokens: input.completionTokens ?? null,
      totalTokens: input.totalTokens ?? null,
      // Preserve "unknown" as null: aggregation must not re-price it from
      // tokens, and 0 is a legitimate free-model value.
      estimatedCost: input.estimatedCost ?? null,
      billingDetails: input.billingDetails ?? null,
      clientFamily: input.clientContext?.clientKind || null,
      clientAppId: input.clientContext?.clientAppId || null,
      clientAppName: input.clientContext?.clientAppName || null,
      clientConfidence: input.clientContext?.clientConfidence || null,
      errorMessage: normalizedErrorMessage,
      requestTraceId: input.traceId || null,
      tokenId: input.selected.channel.tokenId ?? null,
      retryCount: input.retryCount,
      createdAt,
    });
  } catch (error) {
    console.warn(`[proxy/${input.warningScope}] failed to write proxy log`, error);
  }
}

/**
 * Propagate a downstream client disconnect to the upstream stream reader.
 *
 * While streaming a hijacked SSE response, `reply.raw` emits 'close' both when
 * the response finishes normally AND when the client disconnects (closes the
 * tab, kills the app, loses the network). Without this, the upstream body
 * reader keeps pulling tokens that nobody will ever receive — burning upstream
 * quota on long streams (Codex, chat with reasoning, etc.).
 *
 * `getCancel` returns a function that cancels the upstream reader when the
 * client really disconnected. Returns a cleanup that MUST be called when the
 * stream completes normally so the listener does not leak.
 */
export function wireStreamCancelOnClientDisconnect(
  reply: FastifyReply,
  getCancel: () => ((() => void | Promise<unknown>) | null | undefined),
): () => void {
  const raw = reply.raw as { on?: (event: string, listener: () => void) => void; removeListener?: (event: string, listener: () => void) => void; writableEnded?: boolean; destroyed?: boolean };
  if (!raw || typeof raw.on !== 'function') return () => { };
  let cancelled = false;
  const onClose = () => {
    // Normal completion: writableEnded is set by reply.raw.end(); a client
    // disconnect leaves the response unfinished (writableEnded false) or the
    // socket destroyed. Only then cancel the upstream reader.
    if (raw.writableEnded) return;
    if (cancelled) return;
    cancelled = true;
    const cancelFn = getCancel();
    if (cancelFn) {
      void Promise.resolve().then(() => cancelFn()).catch(() => { });
    }
  };
  raw.on('close', onClose);
  return () => {
    try {
      raw.removeListener?.('close', onClose);
    } catch {
      // ignore
    }
  };
}

/**
 * Abort signal that fires when the downstream reply is gone mid-request.
 *
 * Non-stream body reads have no `wireStreamCancelOnClientDisconnect` wiring
 * (that only fires for hijacked SSE replies). This closes the same gap for
 * plain JSON bodies: if the client disconnects while the upstream body is
 * still being read, the read is cancelled instead of running to completion
 * (or hanging forever on a stalled upstream).
 */
export function wireReplyGoneAbortSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const raw = reply?.raw as {
    on?: (event: string, listener: () => void) => void;
    writableEnded?: boolean;
    destroyed?: boolean;
  } | undefined;
  if (!raw || typeof raw.on !== 'function') return controller.signal;
  const onClose = (): void => {
    if (raw.writableEnded) return;
    controller.abort(new Error('client disconnected'));
  };
  raw.on('close', onClose);
  return controller.signal;
}

export function createSurfaceDispatchRequest(input: {
  site: SiteProxyConfigLike & { url: string };
  accountExtraConfig?: string | null;
  siteUrl?: string;
}) {
  const channelProxyUrl = resolveChannelProxyUrl(input.site, input.accountExtraConfig);
  return (
    request: BuiltEndpointRequest,
    targetUrl?: string,
    signal?: AbortSignal,
  ) => (
    dispatchRuntimeRequest({
      siteUrl: input.siteUrl ?? input.site.url,
      targetUrl,
      signal,
      request,
      buildInit: (_requestUrl, requestForFetch) => withSiteRecordProxyRequestInit(input.site, {
        method: 'POST',
        headers: requestForFetch.headers,
        body: JSON.stringify(requestForFetch.body),
      }, channelProxyUrl),
    })
  );
}

export async function recordSurfaceSuccess(input: {
  selected: SurfaceSuccessSelectedChannel;
  requestedModel: string;
  modelName: string;
  parsedUsage: SurfaceUsageSummary;
  upstreamUsagePresent?: boolean;
  upstreamHeaders?: { get(name: string): string | null } | null;
  requestStartedAtMs: number;
  isStream?: boolean | null;
  firstByteLatencyMs?: number | null;
  latencyMs: number;
  retryCount: number;
  upstreamPath?: string | null;
  logSuccess: (args: {
    selected: SurfaceSelectedChannel;
    modelRequested: string;
    status: string;
    httpStatus: number;
    isStream?: boolean | null;
    firstByteLatencyMs?: number | null;
    latencyMs: number;
    errorMessage: string | null;
    retryCount: number;
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
    usageSource?: 'upstream' | 'self-log' | 'unknown';
    estimatedCost?: number;
    billingDetails?: unknown;
    upstreamPath?: string | null;
  }) => Promise<void>;
  recordDownstreamCost?: (estimatedCost: number) => void;
  bestEffortMetrics?: {
    errorLabel: string;
  };
}): Promise<{
  resolvedUsage: SurfaceResolvedUsageSummary;
  estimatedCost: number;
  billingDetails: unknown;
}> {
  const hasUpstreamUsage = input.upstreamUsagePresent ?? (
    input.parsedUsage.totalTokens > 0
    || input.parsedUsage.promptTokens > 0
    || input.parsedUsage.completionTokens > 0
  );
  let resolvedUsage: SurfaceResolvedUsageSummary = {
    promptTokens: input.parsedUsage.promptTokens,
    completionTokens: input.parsedUsage.completionTokens,
    totalTokens: input.parsedUsage.totalTokens,
    recoveredFromSelfLog: false,
    estimatedCostFromQuota: 0,
    selfLogBillingMeta: null,
    usageSource: hasUpstreamUsage ? 'upstream' : 'unknown',
  };
  let estimatedCost = 0;
  let billingDetails: unknown = null;

  try {
    resolvedUsage = await resolveProxyUsageWithSelfLogFallback({
      site: input.selected.site,
      account: input.selected.account,
      tokenValue: input.selected.tokenValue,
      tokenName: input.selected.tokenName,
      modelName: input.modelName,
      requestStartedAtMs: input.requestStartedAtMs,
      requestEndedAtMs: input.requestStartedAtMs + input.latencyMs,
      localLatencyMs: input.latencyMs,
      upstreamUsagePresent: hasUpstreamUsage,
      usage: {
        promptTokens: input.parsedUsage.promptTokens,
        completionTokens: input.parsedUsage.completionTokens,
        totalTokens: input.parsedUsage.totalTokens,
      },
    });
    const billing = await resolveProxyLogBilling({
      site: input.selected.site,
      account: input.selected.account,
      modelName: input.modelName,
      parsedUsage: input.parsedUsage,
      resolvedUsage,
      // The token row carries the upstream group binding (synced from
      // /api/token/); prefer it over the model's enableGroups ordering.
      tokenGroup: (input.selected as { token?: { tokenGroup?: string | null } | null }).token?.tokenGroup
        ?? input.selected.tokenGroup ?? null,
    });
    estimatedCost = billing.estimatedCost;
    billingDetails = billing.billingDetails;
  } catch (error) {
    if (!input.bestEffortMetrics) {
      throw error;
    }
    console.error(input.bestEffortMetrics.errorLabel, error);
  }

  tokenRouter.recordSuccess(
    input.selected.channel.id,
    input.latencyMs,
    estimatedCost,
    input.modelName,
  );
  // Context capability learning: a successful upstream call whose usage was
  // reported proves the site handled at least this many input tokens.
  if (resolvedUsage.usageSource === 'upstream' && input.selected.site?.id != null) {
    void observeSuccessfulPromptUsage({
      siteId: input.selected.site.id,
      modelName: input.modelName,
      promptTokens: resolvedUsage.promptTokens,
    }).catch((error) => {
      console.warn('[site-context] failed to record successful prompt usage', error);
    });
  }
  recordPerformanceShadowSample({
    key: {
      routeId: input.selected.channel.routeId,
      siteId: input.selected.site.id,
      modelName: input.requestedModel,
      isStream: input.isStream === true,
    },
    latencyMs: input.latencyMs,
    firstByteLatencyMs: input.firstByteLatencyMs,
    completionTokens: resolvedUsage.completionTokens,
  });
  // Keep the raw attempt too: the EWMA above cannot describe a relay that fans
  // out to several internal upstreams (mixture distribution), while the window
  // estimator reads the survival curve built from these attempts.
  recordPerformanceShadowAttempt({
    key: {
      routeId: input.selected.channel.routeId,
      siteId: input.selected.site.id,
      modelName: input.requestedModel,
      isStream: input.isStream === true,
    },
    outcome: 'success',
    firstByteLatencyMs: input.firstByteLatencyMs,
  });
  // A proxy success validates only the API key used, not sibling keys or the management session.
  if (input.selected.account?.id != null) {
    resetTokenExpiredSightings(input.selected.account.id, input.selected.channel.tokenId ?? null);
  }
  input.recordDownstreamCost?.(estimatedCost);
  const logTokens = resolvedUsage.usageSource === 'unknown'
    ? {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    }
    : {
      promptTokens: resolvedUsage.promptTokens,
      completionTokens: resolvedUsage.completionTokens,
      totalTokens: resolvedUsage.totalTokens,
    };
  await input.logSuccess({
    selected: input.selected,
    modelRequested: input.requestedModel,
    status: 'success',
    httpStatus: 200,
    isStream: input.isStream ?? null,
    firstByteLatencyMs: input.firstByteLatencyMs ?? null,
    latencyMs: input.latencyMs,
    errorMessage: null,
    retryCount: input.retryCount,
    promptTokens: logTokens.promptTokens,
    completionTokens: logTokens.completionTokens,
    totalTokens: logTokens.totalTokens,
    usageSource: resolvedUsage.usageSource,
    estimatedCost,
    billingDetails,
    upstreamPath: input.upstreamPath,
  });

  return {
    resolvedUsage,
    estimatedCost,
    billingDetails,
  };
}

/**
 * Capacity-gate key for a short-window rate limit. The bucket belongs to the
 * upstream pool serving (site, actual model) — not to a downstream session — so
 * every request for that pair queues behind the same window.
 */
export function buildMinuteRateLimitKey(selected: {
  site?: { id?: number | null; url?: string | null; name?: string | null } | null;
  actualModel?: string | null;
}): string | null {
  const siteId = selected.site?.id;
  const siteKey = typeof siteId === 'number' && Number.isFinite(siteId) && siteId > 0
    ? String(Math.trunc(siteId))
    // Fall back to the site identity the call site actually carries; the gate
    // only has to be stable for the same upstream, not parseable.
    : String(selected.site?.url || selected.site?.name || '').trim().toLowerCase();
  const model = String(selected.actualModel || '').trim().toLowerCase();
  if (!siteKey || !model) return null;
  return `${siteKey}:${model}`;
}

function buildMinuteRateLimitLogSuffix(waitMs: number): string {
  return ` [rate-limit-wait:${Math.max(0, Math.trunc(waitMs))}ms]`;
}

export function createSurfaceFailureToolkit(input: {
  warningScope: SurfaceWarningScope;
  downstreamPath: string;
  maxRetries: number;
  clientContext?: DownstreamClientContext | null;
  downstreamApiKeyId?: number | null;
  traceId?: string | null;
  /**
   * Optional request-scoped failover streak. When consecutive low-value failures
   * accumulate, stop channel failover early even if maxRetries remain.
   */
  failoverStreak?: FailoverStreakState;
  /**
   * Short backoff (ms) for transient-recovering failures (403 blocks, 429, 5xx).
   * When the failover budget is exhausted, one in-place retry after this delay
   * is allowed so recovery windows are observed instead of failing fast.
   * 0 = disabled (legacy immediate-fail behavior).
   */
  backoffMs?: number;
}) {
  const failoverStreak = input.failoverStreak ?? createFailoverStreakState();
  /**
   * retryCount of the last attempt that burned a FRESH channel candidate.
   * Same-channel in-place grace retries keep retryCount unchanged, so a
   * matching value on the next failure means no new candidate was burned —
   * such failures must not advance the low-value failover streak.
   */
  let lastFreshFailRetryCount: number | null = null;
  const log = async (args: {
    selected: SurfaceSelectedChannel;
    modelRequested: string;
    status: string;
    httpStatus: number;
    isStream?: boolean | null;
    firstByteLatencyMs?: number | null;
    latencyMs: number;
    errorMessage: string | null;
    retryCount: number;
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
    usageSource?: 'upstream' | 'self-log' | 'unknown';
    estimatedCost?: number;
    billingDetails?: unknown;
    upstreamPath?: string | null;
  }) => {
    await writeSurfaceProxyLog({
      warningScope: input.warningScope,
      selected: args.selected,
      modelRequested: args.modelRequested,
      status: args.status,
      httpStatus: args.httpStatus,
      isStream: args.isStream ?? null,
      firstByteLatencyMs: args.firstByteLatencyMs ?? null,
      latencyMs: args.latencyMs,
      errorMessage: args.errorMessage,
      retryCount: args.retryCount,
      downstreamPath: input.downstreamPath,
      promptTokens: args.promptTokens,
      completionTokens: args.completionTokens,
      totalTokens: args.totalTokens,
      usageSource: args.usageSource,
      estimatedCost: args.estimatedCost,
      billingDetails: args.billingDetails,
      upstreamPath: args.upstreamPath,
      clientContext: input.clientContext,
      downstreamApiKeyId: input.downstreamApiKeyId,
      traceId: input.traceId,
    });
    // Feed the attempt back into the window estimator. A timeout is a CENSORED
    // observation (`T >= window`), and censoring is exactly what the survival
    // curve needs — without it the estimator never learns that the current
    // window is too tight, which is how a site got stuck at 30s while its real
    // first byte had drifted to 40s at peak load.
    const key = {
      routeId: args.selected.channel.routeId,
      siteId: args.selected.site?.id ?? null,
      modelName: args.modelRequested,
      isStream: args.isStream === true,
    };
    if (key.siteId != null && key.siteId > 0) {
      // Only a window WE expired is a censored observation. A peer running this
      // same code answers with its own sentinel as an HTTP 408 body, which
      // reaches here as `Upstream returned HTTP 408: first byte timeout (8s)`:
      // that is the upstream's wall, so it must not feed our curve.
      const budgetMs = parseLocalFirstByteTimeoutBudgetMs(args.errorMessage);
      if (budgetMs !== null) {
        recordPerformanceShadowAttempt({
          key: { ...key, siteId: key.siteId },
          outcome: 'timeout',
          budgetMs,
        });
      } else {
        recordPerformanceShadowAttempt({
          key: { ...key, siteId: key.siteId },
          outcome: 'error',
        });
      }
    }
  };

  /**
   * Best-effort cost estimate for a FAILED attempt that already consumed
   * tokens upstream (prompt tokens burned before an empty-content failure, a
   * truncated stream that still metered input): the relay may bill those
   * tokens even though no output reached the client, so record the estimated
   * spend on the failed row instead of hiding it behind estimated_cost = 0.
   * Returns null when no tokens were consumed or pricing is unavailable.
   */
  const resolveAttemptUsageCost = async (args: {
    selected: SurfaceSelectedChannel;
    modelName: string;
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
  }): Promise<{ estimatedCost: number; billingDetails: unknown } | null> => {
    const promptTokens = Math.max(0, Math.trunc(args.promptTokens ?? 0));
    const completionTokens = Math.max(0, Math.trunc(args.completionTokens ?? 0));
    if (promptTokens <= 0 && completionTokens <= 0) return null;
    const totalTokens = Math.max(0, Math.trunc(args.totalTokens ?? 0))
      || promptTokens + completionTokens;
    try {
      const billing = await resolveProxyLogBilling({
        // The failure toolkit's channel shape narrows `site`; the runtime
        // object is the same record the success path passes in full.
        site: args.selected.site as { id: number; url: string; platform: string; apiKey?: string | null },
        account: args.selected.account,
        modelName: args.modelName,
        parsedUsage: {
          promptTokens,
          completionTokens,
          totalTokens,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          promptTokensIncludeCache: null,
          reasoningTokens: 0,
        },
        resolvedUsage: {
          promptTokens,
          completionTokens,
          totalTokens,
          recoveredFromSelfLog: false,
          estimatedCostFromQuota: 0,
          selfLogBillingMeta: null,
        },
        tokenGroup: (args.selected as { token?: { tokenGroup?: string | null } | null }).token?.tokenGroup
          ?? args.selected.tokenGroup ?? null,
      });
      if (!Number.isFinite(billing.estimatedCost) || billing.estimatedCost <= 0) return null;
      return { estimatedCost: billing.estimatedCost, billingDetails: billing.billingDetails };
    } catch {
      return null;
    }
  };

  const maybeRetry = (
    retryCount: number,
    status: number,
    errorText?: string | null,
    selected?: SurfaceSelectedChannel,
    disposition: ProxyFailureDisposition = buildProxyFailureDisposition({ status, errorText }),
  ) => {
    if (retryCount >= input.maxRetries) {
      // Budget exhausted: allow exactly one in-place retry after the backoff
      // window for transient-recovering failures (403 blocks / 429 / 5xx that
      // clear within seconds). Callers sleep `input.backoffMs` before retrying
      // the same channel instead of failing fast.
      if (canRetryInPlaceForRecoveringFailure(retryCount, status, errorText, input.backoffMs ?? 0)) {
        return { action: 'retry' as const, excludeSiteId: null, inPlace: true };
      }
      return null;
    }
    // A full per-minute bucket: resend on the same channel once after waiting for
    // the window. Not an excluded site and not counted toward the low-value
    // streak — the channel is healthy, this request just lost a race for quota.
    if (disposition.retrySameChannelAfterWait === true) {
      return { action: 'retry' as const, excludeSiteId: null, minuteRateLimitRetry: true };
    }
    if (!disposition.retryChannel) return null;
    // Advance the low-value streak only for failures of FRESH channel
    // attempts. Same-channel in-place grace retries keep retryCount
    // unchanged; counting their failures toward the streak stops failover
    // after a single grace retry fails even though no new candidate was
    // burned and healthy candidates remain untried (2026-09-06: Fengwind 502
    // -> in-place retry 502 -> streak-2 stop left a healthy PM channel
    // untried on route 6708).
    const isFreshChannelAttempt = lastFreshFailRetryCount === null
      || retryCount !== lastFreshFailRetryCount;
    lastFreshFailRetryCount = retryCount;
    if (isFreshChannelAttempt && noteFailoverFailureAndShouldStop(failoverStreak, status, errorText)) {
      return null;
    }
    const excludeSiteId = selected && shouldExcludeSiteForRequestFailure({
      status,
      errorText,
    })
      ? (selected.site?.id ?? null)
      : null;
    return { action: 'retry' as const, excludeSiteId };
  };

  const runBestEffort = (label: string, fn: () => Promise<unknown>) => {
    void Promise.resolve()
      .then(fn)
      .catch((error) => {
        console.warn(`[proxy/${input.warningScope}] failed to ${label}`, error);
      });
  };

  return {
    log,
    /**
     * Record a failure mark for the selected channel without writing a proxy
     * log row or deciding the retry. Paths that already log and decide locally
     * (e.g. the channel-lease timeout) still must leave a cooldown mark,
     * otherwise the router immediately reselects the same saturated channel.
     */
    async recordChannelFailure(args: {
      selected: SurfaceSelectedChannel;
      modelName: string;
      status: number;
      errorText: string;
    }): Promise<void> {
      const disposition = buildProxyFailureDisposition({
        status: args.status,
        errorText: args.errorText,
        modelName: args.modelName,
      });
      if (!disposition.incrementFailure) return;
      await tokenRouter.recordFailure(args.selected.channel.id, {
        status: args.status,
        errorText: args.errorText,
        modelName: args.modelName,
      });
    },
    async handleUpstreamFailure(args: {
      selected: SurfaceSelectedChannel;
      requestedModel: string;
      modelName: string;
      status: number;
      errText: string;
      rawErrText?: string | null;
      isStream?: boolean | null;
      firstByteLatencyMs?: number | null;
      latencyMs: number;
      retryCount: number;
      /** The failed response's headers, when the caller still has them. */
      upstreamHeaders?: { get(name: string): string | null } | null;
      /**
       * Milliseconds this attempt already spent waiting for the channel's
       * per-minute window. Recorded in the failure log so an operator can tell
       * "waited and retried" apart from "a slow rejection", without letting the
       * log parser add extra retries for the same text.
       */
      rateLimitWaitMs?: number;
      /**
       * Model actions the rejected request carried — clamps a bare rejected
       * count when learning the turn budget (see proposeConversationTurnBudget).
       */
      sentModelTurns?: number | null;
    }): Promise<SurfaceFailureOutcome> {
      const rawErrText = args.rawErrText || args.errText;
      const disposition = buildProxyFailureDisposition({
        status: args.status,
        errorText: rawErrText,
        modelName: args.modelName,
      });
      // A turn-cap rejection is a conversation-shape verdict about site×model,
      // not channel health: it must not burn a failure cooldown (a healthy site
      // refused a too-long conversation) and it must not fail over to another
      // channel with the same over-long body. The in-endpoint repack retry
      // already ran upstream of here; a rejection that reaches this handler is
      // terminal — answer context_length_exceeded so the client compacts.
      const turnRejection = detectConversationTurnRejection(args.status, rawErrText);
      runBestEffort('observe context overflow', () => observeContextOverflowFailure({
        siteId: args.selected.site.id,
        modelName: args.modelName,
        status: args.status,
        errorText: rawErrText,
      }));
      if (!turnRejection) {
        runBestEffort('observe conversation turn cap', () => observeConversationTurnCapFailure({
          siteId: args.selected.site.id,
          modelName: args.modelName,
          status: args.status,
          errorText: rawErrText,
        }));
      }
      if (disposition.incrementFailure && !turnRejection) {
        const retryAfterMs = parseUpstreamRetryHint(args.upstreamHeaders).retryAfterMs;
        await tokenRouter.recordFailure(args.selected.channel.id, {
          status: args.status,
          errorText: rawErrText,
          modelName: args.modelName,
          ...(retryAfterMs != null ? { retryAfterMs } : {}),
        });
      }
      await log({
        selected: args.selected,
        modelRequested: args.requestedModel,
        status: 'failed',
        httpStatus: args.status,
        isStream: args.isStream ?? null,
        firstByteLatencyMs: args.firstByteLatencyMs ?? null,
        latencyMs: args.latencyMs,
        errorMessage: disposition.class === 'minute_rate_limit' && (args.rateLimitWaitMs ?? 0) > 0
          ? `${args.errText}${buildMinuteRateLimitLogSuffix(args.rateLimitWaitMs!)}`
          : args.errText,
        retryCount: args.retryCount,
      });
      if (isTokenExpiredError({ status: args.status, message: args.errText })) {
        const siteId = args.selected.site.id ?? 0;
        runBestEffort('report token expired', () => reportTokenExpired({
          accountId: args.selected.account.id,
          siteId,
          username: args.selected.account.username,
          siteName: args.selected.site.name,
          detail: `HTTP ${args.status}`,
          proxyTokenId: args.selected.channel.tokenId ?? null,
        }));
      }

      if (turnRejection) {
        runBestEffort('observe conversation turn cap', () => observeConversationTurnCapFailure({
          siteId: args.selected.site.id,
          modelName: args.modelName,
          status: args.status,
          errorText: rawErrText,
          sentModelTurns: args.sentModelTurns,
        }));
        return {
          action: 'respond',
          status: 409,
          payload: buildConversationTurnLimitErrorPayload(
            args.selected.site.name,
            '上游已拒绝本次会话的轮次，压缩后仍无法继续',
          ),
        };
      }

      const retry = maybeRetry(args.retryCount, args.status, args.errText, args.selected, disposition);
      if (retry) return retry;

      runBestEffort('report terminal proxy failure', () => reportProxyAllFailed({
        model: args.requestedModel,
        reason: `upstream returned HTTP ${args.status}`,
        // Attempt-cap exhaustion is not "all channels failed" — the route may still
        // have many unused channels. Keep this events-only via request_failed.
        outcome: 'request_failed',
        attemptedChannels: args.retryCount + 1,
        configuredAttempts: input.maxRetries + 1,
      }));

      const mapped = mapUpstreamErrorForClient(args.status, args.errText);
      return {
        action: 'respond',
        status: mapped.status ?? args.status,
        payload: {
          error: {
            message: mapped.message,
            type: 'upstream_error',
            code: mapped.code,
          },
        },
      };
    },

    async handleDetectedFailure(args: {
      selected: SurfaceSelectedChannel;
      requestedModel: string;
      modelName: string;
      failure: { status: number; reason: string };
      isStream?: boolean | null;
      firstByteLatencyMs?: number | null;
      latencyMs: number;
      retryCount: number;
      promptTokens?: number | null;
      completionTokens?: number | null;
      totalTokens?: number | null;
      upstreamPath?: string | null;
      /** The failed response's headers, when the caller still has them. */
      upstreamHeaders?: { get(name: string): string | null } | null;
      /**
       * Milliseconds this attempt already spent waiting for the channel's
       * per-minute window (0 on the first rejection). Logged so an operator can
       * tell "waited, retried, still limited" from a plain slow rejection.
       */
      rateLimitWaitMs?: number;
      /**
       * True once reply bytes may already be on the wire: an in-band turn-cap
       * verdict detected after output started cannot become a fresh HTTP error
       * response, so it must not take the terminal-409 branch.
       */
      outputStarted?: boolean | null;
      /** Model actions the failed request carried (clamps a bare count). */
      sentModelTurns?: number | null;
    }): Promise<SurfaceFailureOutcome> {
      const disposition = buildProxyFailureDisposition({
        status: args.failure.status,
        errorText: args.failure.reason,
        modelName: args.modelName,
      });
      // Same conversation-shape verdict as handleUpstreamFailure — see the
      // comment there. outputStarted keeps an in-band detection on the normal
      // path: bytes already flowing cannot be replaced by a 409.
      const turnRejection = args.outputStarted === true
        ? null
        : detectConversationTurnRejection(args.failure.status, args.failure.reason);
      runBestEffort('observe context overflow', () => observeContextOverflowFailure({
        siteId: args.selected.site.id,
        modelName: args.modelName,
        status: args.failure.status,
        errorText: args.failure.reason,
      }));
      if (!turnRejection) {
        runBestEffort('observe conversation turn cap', () => observeConversationTurnCapFailure({
          siteId: args.selected.site.id,
          modelName: args.modelName,
          status: args.failure.status,
          errorText: args.failure.reason,
        }));
      }
      if (disposition.incrementFailure && !turnRejection) {
        // Believe the vendor when it says how long to wait (Retry-After /
        // ratelimit-reset). Undefined when the caller had no response to read;
        // the cooldown then stays on the local backoff alone. The field is
        // omitted rather than set to null so existing call-shape assertions
        // keep seeing exactly {status, errorText, modelName}.
        const retryAfterMs = parseUpstreamRetryHint(args.upstreamHeaders).retryAfterMs;
        await tokenRouter.recordFailure(args.selected.channel.id, {
          status: args.failure.status,
          errorText: args.failure.reason,
          modelName: args.modelName,
          ...(retryAfterMs != null ? { retryAfterMs } : {}),
        });
      }
      const attemptCost = await resolveAttemptUsageCost({
        selected: args.selected,
        modelName: args.modelName,
        promptTokens: args.promptTokens,
        completionTokens: args.completionTokens,
        totalTokens: args.totalTokens,
      });
      await log({
        selected: args.selected,
        modelRequested: args.requestedModel,
        status: 'failed',
        httpStatus: args.failure.status,
        isStream: args.isStream ?? null,
        firstByteLatencyMs: args.firstByteLatencyMs ?? null,
        latencyMs: args.latencyMs,
        errorMessage: disposition.class === 'minute_rate_limit' && (args.rateLimitWaitMs ?? 0) > 0
          ? `${args.failure.reason}${buildMinuteRateLimitLogSuffix(args.rateLimitWaitMs!)}`
          : args.failure.reason,
        retryCount: args.retryCount,
        promptTokens: args.promptTokens,
        completionTokens: args.completionTokens,
        totalTokens: args.totalTokens,
        estimatedCost: attemptCost?.estimatedCost,
        billingDetails: attemptCost?.billingDetails,
        upstreamPath: args.upstreamPath,
      });

      if (turnRejection) {
        runBestEffort('observe conversation turn cap', () => observeConversationTurnCapFailure({
          siteId: args.selected.site.id,
          modelName: args.modelName,
          status: args.failure.status,
          errorText: args.failure.reason,
          sentModelTurns: args.sentModelTurns,
        }));
        return {
          action: 'respond',
          status: 409,
          payload: buildConversationTurnLimitErrorPayload(
            args.selected.site.name,
            '上游已拒绝本次会话的轮次，压缩后仍无法继续',
          ),
        };
      }

      const retryDetected = maybeRetry(
        args.retryCount,
        args.failure.status,
        args.failure.reason,
        args.selected,
        disposition,
      );
      if (retryDetected) return retryDetected;

      runBestEffort('report terminal proxy failure', () => reportProxyAllFailed({
        model: args.requestedModel,
        reason: args.failure.reason,
        // Attempt-cap exhaustion is not "all channels failed" — the route may still
        // have many unused channels. Keep this events-only via request_failed.
        outcome: 'request_failed',
        attemptedChannels: args.retryCount + 1,
        configuredAttempts: input.maxRetries + 1,
      }));

      const mappedDetected = mapUpstreamErrorForClient(args.failure.status, args.failure.reason);
      return {
        action: 'respond',
        status: mappedDetected.status ?? args.failure.status,
        payload: {
          error: {
            message: mappedDetected.message,
            type: 'upstream_error',
            code: mappedDetected.code,
          },
        },
      };
    },

    async handleExecutionError(args: {
      selected: SurfaceSelectedChannel;
      requestedModel: string;
      modelName: string;
      errorMessage: string;
      isStream?: boolean | null;
      firstByteLatencyMs?: number | null;
      latencyMs: number;
      retryCount: number;
    }): Promise<SurfaceFailureOutcome> {
      const disposition = buildProxyFailureDisposition({
        status: 0,
        errorText: args.errorMessage,
        modelName: args.modelName,
      });
      if (disposition.incrementFailure) {
        await tokenRouter.recordFailure(args.selected.channel.id, {
          errorText: args.errorMessage,
          modelName: args.modelName,
        });
      }
      await log({
        selected: args.selected,
        modelRequested: args.requestedModel,
        status: 'failed',
        httpStatus: 0,
        isStream: args.isStream ?? null,
        firstByteLatencyMs: args.firstByteLatencyMs ?? null,
        latencyMs: args.latencyMs,
        errorMessage: args.errorMessage,
        retryCount: args.retryCount,
      });

      const retryExec = maybeRetry(args.retryCount, 0, args.errorMessage, args.selected, disposition);
      if (retryExec) return retryExec;

      runBestEffort('report terminal proxy failure', () => reportProxyAllFailed({
        model: args.requestedModel,
        reason: args.errorMessage || 'network failure',
        // Attempt-cap exhaustion is not "all channels failed" — the route may still
        // have many unused channels. Keep this events-only via request_failed.
        outcome: 'request_failed',
        attemptedChannels: args.retryCount + 1,
        configuredAttempts: input.maxRetries + 1,
      }));

      const mappedExecution = mapUpstreamErrorForClient(502, args.errorMessage || 'network failure');
      return {
        action: 'respond',
        status: 502,
        payload: {
          error: {
            message: mappedExecution.message,
            type: 'upstream_error',
            code: mappedExecution.code,
          },
        },
      };
    },

    async recordStreamFailure(args: {
      selected: SurfaceSelectedChannel;
      requestedModel: string;
      modelName: string;
      errorMessage: string | null;
      isStream?: boolean | null;
      firstByteLatencyMs?: number | null;
      latencyMs: number;
      retryCount: number;
      promptTokens?: number | null;
      completionTokens?: number | null;
      totalTokens?: number | null;
      upstreamPath?: string | null;
      httpStatus?: number;
      runtimeFailureStatus?: number | null;
    }) {
      const errorMessage = args.errorMessage || 'stream processing failed';
      if (typeof args.runtimeFailureStatus === 'number') {
        await tokenRouter.recordFailure(args.selected.channel.id, {
          status: args.runtimeFailureStatus,
          errorText: errorMessage,
          modelName: args.modelName,
        });
      } else {
        await tokenRouter.recordFailure(args.selected.channel.id, {
          errorText: errorMessage,
          modelName: args.modelName,
        });
      }
      const attemptCost = await resolveAttemptUsageCost({
        selected: args.selected,
        modelName: args.modelName,
        promptTokens: args.promptTokens,
        completionTokens: args.completionTokens,
        totalTokens: args.totalTokens,
      });
      await log({
        selected: args.selected,
        modelRequested: args.requestedModel,
        status: 'failed',
        httpStatus: args.httpStatus ?? 200,
        isStream: args.isStream ?? null,
        firstByteLatencyMs: args.firstByteLatencyMs ?? null,
        latencyMs: args.latencyMs,
        errorMessage,
        retryCount: args.retryCount,
        promptTokens: args.promptTokens,
        completionTokens: args.completionTokens,
        totalTokens: args.totalTokens,
        estimatedCost: attemptCost?.estimatedCost,
        billingDetails: attemptCost?.billingDetails,
        upstreamPath: args.upstreamPath,
      });
    },
  };
}
