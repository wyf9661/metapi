import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { fetch } from 'undici';
import { config, resolveProxyStreamIdleTimeoutMs } from '../../config.js';
import { tokenRouter } from '../../services/tokenRouter.js';
import { reportProxyAllFailed, reportTokenExpired } from '../../services/alertService.js';
import { isTokenExpiredError } from '../../services/alertRules.js';
import { shouldRetryProxyRequest } from '../../services/proxyRetryPolicy.js';
import { resolveProxyUsageWithSelfLogFallback } from '../../services/proxyUsageFallbackService.js';
import { parseProxyUsage } from '../../services/proxyUsageParser.js';
import { ensureModelAllowedForDownstreamKey, getDownstreamRoutingPolicy, recordDownstreamCostUsage } from './downstreamPolicy.js';
import { withSiteRecordProxyRequestInit } from '../../services/siteProxy.js';
import { getProxyUrlFromExtraConfig } from '../../services/accountExtraConfig.js';
import { composeProxyLogMessage, proxyLogFailureLocator } from '../../services/proxyLogMessage.js';
import { formatUtcSqlDateTime } from '../../services/localTimeService.js';
import { resolveProxyLogBilling } from './proxyBilling.js';
import { getProxyAuthContext } from '../../middleware/auth.js';
import { buildUpstreamUrl } from './upstreamUrl.js';
import { detectDownstreamClientContext, type DownstreamClientContext } from '../../proxy-core/downstreamClientContext.js';
import { insertProxyLog } from '../../services/proxyLogStore.js';
import { setRequestTraceIdHeader, resolveRequestTraceId } from '../../services/requestTraceId.js';
import { MAX_JSON_UPSTREAM_BODY_TEXT_CHARS, readRuntimeResponseText } from '../../proxy-core/executors/types.js';
import { wireReplyGoneAbortSignal } from '../../proxy-core/surfaces/sharedSurface.js';
import { fetchWithObservedFirstByte, getObservedResponseMeta } from '../../proxy-core/firstByteTimeout.js';
import { getProxyMaxChannelRetries } from '../../services/proxyChannelRetry.js';
import { runWithSiteApiEndpointPool, SiteApiEndpointRequestError } from '../../services/siteApiEndpointService.js';
import {
  resolveNoChannelFailure,
  canRetryChannelSelection,
  getTesterForcedChannelId,
  resolveProxyFailoverLimits,
  selectProxyChannelForAttempt,
} from '../../proxy-core/channelSelection.js';

export async function embeddingsProxyRoute(app: FastifyInstance) {
  app.post('/v1/embeddings', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as any;
    const requestedModel = body?.model;
    if (!requestedModel) {
      return reply.code(400).send({ error: { message: 'model is required', type: 'invalid_request_error' } });
    }
    if (!await ensureModelAllowedForDownstreamKey(request, reply, requestedModel)) return;
    const downstreamPolicy = getDownstreamRoutingPolicy(request);
    const forcedChannelId = getTesterForcedChannelId({
      headers: request.headers as Record<string, unknown>,
      clientIp: request.ip,
    });
    const downstreamApiKeyId = getProxyAuthContext(request)?.keyId ?? null;
    const downstreamPath = '/v1/embeddings';
    const clientContext = detectDownstreamClientContext({
      downstreamPath,
      headers: request.headers as Record<string, unknown>,
      body,
    });
    const firstByteTimeoutMs = Math.max(0, Math.trunc((config.proxyFirstByteTimeoutSec || 0) * 1000));
    const requestTraceId = resolveRequestTraceId(request.headers);
    setRequestTraceIdHeader(reply, requestTraceId);

    let maxRetries = getProxyMaxChannelRetries();
    let failoverBudgetMs = 0;
    try {
      const eligibleCount = await tokenRouter.countEligibleChannels(requestedModel, downstreamPolicy);
      const limits = resolveProxyFailoverLimits(eligibleCount);
      maxRetries = limits.maxRetries;
      failoverBudgetMs = limits.budgetMs;
    } catch {
      // Keep the static fallback when candidate counting is unavailable.
    }
    const excludeChannelIds: number[] = [];
    let retryCount = 0;
    // Bound upstream body reads: abort on downstream disconnect and idle stalls.
    const bodyReadGuards = {
      idleTimeoutMs: resolveProxyStreamIdleTimeoutMs(),
      signal: wireReplyGoneAbortSignal(reply),
    };

    while (retryCount <= maxRetries) {
      const selected = await selectProxyChannelForAttempt({
        requestedModel,
        downstreamPolicy,
        excludeChannelIds,
        retryCount,
        forcedChannelId,
      });

      if (!selected) {
        const noChannel = await resolveNoChannelFailure({
          requestedModel,
          downstreamPolicy,
          retryCount,
          forcedChannelId,
        });
        if (noChannel.reportAllFailed) {
          await reportProxyAllFailed({
            model: requestedModel,
            reason: forcedChannelId ? noChannel.payload.error.message : 'No available channels after retries',
          });
        }
        return reply.code(noChannel.status).send(noChannel.payload);
      }
      excludeChannelIds.push(selected.channel.id);
      const upstreamModel = selected.actualModel || requestedModel;
      const forwardBody = { ...body, model: upstreamModel };
      const startTime = Date.now();
      try {
        const { upstream, text, firstByteLatencyMs } = await runWithSiteApiEndpointPool(selected.site, async (target) => {
          const attemptStartedAtMs = Date.now();
          const targetUrl = buildUpstreamUrl(target.baseUrl, '/v1/embeddings');
          const response = await fetchWithObservedFirstByte(
            async (signal) => fetch(targetUrl, withSiteRecordProxyRequestInit(selected.site, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${selected.tokenValue}`,
              },
              body: JSON.stringify(forwardBody),
              signal,
            }, getProxyUrlFromExtraConfig(selected.account.extraConfig))),
            {
              firstByteTimeoutMs,
              startedAtMs: attemptStartedAtMs,
            },
          );
          const observedFirstByteLatencyMs = getObservedResponseMeta(response)?.firstByteLatencyMs ?? null;
          const status = response.status;
          let responseText = '';
          try {
            responseText = await readRuntimeResponseText(response, {
              ...bodyReadGuards,
              ...(response.ok ? { maxChars: MAX_JSON_UPSTREAM_BODY_TEXT_CHARS, rejectOnOverflow: true } : {}),
            });
          } catch (error) {
            if (!response.ok) {
              throw new SiteApiEndpointRequestError('unknown error', {
                status,
                firstByteLatencyMs: observedFirstByteLatencyMs,
                cause: error,
              });
            }
            throw error;
          }
          if (!response.ok) {
            throw new SiteApiEndpointRequestError(responseText || 'unknown error', {
              status,
              rawErrText: responseText || null,
              firstByteLatencyMs: observedFirstByteLatencyMs,
            });
          }
          return {
            upstream: response,
            text: responseText,
            firstByteLatencyMs: observedFirstByteLatencyMs,
          };
        });

        let data: any = {};
        try { data = JSON.parse(text); } catch { data = {}; }
        const latency = Date.now() - startTime;
        const parsedUsage = parseProxyUsage(data);
        const resolvedUsage = await resolveProxyUsageWithSelfLogFallback({
          site: selected.site,
          account: selected.account,
          tokenValue: selected.tokenValue,
          tokenName: selected.tokenName,
          modelName: selected.actualModel || requestedModel,
          requestStartedAtMs: startTime,
          requestEndedAtMs: startTime + latency,
          localLatencyMs: latency,
          usage: {
            promptTokens: parsedUsage.promptTokens,
            completionTokens: parsedUsage.completionTokens,
            totalTokens: parsedUsage.totalTokens,
          },
        });
        const { estimatedCost, billingDetails } = await resolveProxyLogBilling({
          site: selected.site,
          account: selected.account,
          modelName: selected.actualModel || requestedModel,
          parsedUsage,
          resolvedUsage,
        });

        await recordTokenRouterEventBestEffort('record channel success', () => (
          tokenRouter.recordSuccess(selected.channel.id, latency, estimatedCost, upstreamModel)
        ));
        recordDownstreamCostUsage(request, estimatedCost);
        logProxy(
          selected, requestedModel, 'success', upstream.status, latency, null, retryCount, downstreamApiKeyId,
          resolvedUsage.promptTokens, resolvedUsage.completionTokens, resolvedUsage.totalTokens, estimatedCost, billingDetails, clientContext, downstreamPath,
          resolvedUsage.usageSource, false, firstByteLatencyMs,
          requestTraceId,
        );
        return reply.code(upstream.status).send(data);
      } catch (err) {
        const errMessage = err instanceof Error ? err.message : String(err);
        const status = err instanceof SiteApiEndpointRequestError ? (err.status || 0) : 0;
        const errorText = errMessage || 'network failure';
        const firstByteLatencyMs = err instanceof SiteApiEndpointRequestError ? err.firstByteLatencyMs : null;
        await recordTokenRouterEventBestEffort('record channel failure', () => tokenRouter.recordFailure(selected.channel.id, {
          status,
          errorText,
          modelName: upstreamModel,
        }));
        logProxy(
          selected,
          requestedModel,
          'failed',
          status,
          Date.now() - startTime,
          errorText,
          retryCount,
          downstreamApiKeyId,
          0,
          0,
          0,
          0,
          null,
          clientContext,
          downstreamPath,
          null,
          false,
          firstByteLatencyMs,
          requestTraceId,
        );
        if (status > 0 && isTokenExpiredError({ status, message: errorText })) {
          const siteId = selected.site?.id ?? 0;
          await reportTokenExpired({
            accountId: selected.account.id,
            siteId,
            username: selected.account.username,
            siteName: selected.site.name,
            detail: `HTTP ${status}`,
            proxyTokenId: selected.channel.tokenId ?? null,
          });
        }
        if ((status > 0 ? shouldRetryProxyRequest(status, errorText) : true) && canRetryChannelSelection(retryCount, forcedChannelId, null, { maxRetries, budgetMs: failoverBudgetMs })) {
          retryCount++;
          continue;
        }
        await reportProxyAllFailed({
          model: requestedModel,
          reason: errorText || 'network failure',
        });
        return reply.code(status || 502).send({
          error: {
            message: status > 0 ? errorText : `Upstream error: ${errorText}`,
            type: 'upstream_error',
          },
        });
      }
    }
  });
}

async function logProxy(
  selected: any,
  modelRequested: string,
  status: string,
  httpStatus: number,
  latencyMs: number,
  errorMessage: string | null,
  retryCount: number,
  downstreamApiKeyId: number | null = null,
  promptTokens = 0,
  completionTokens = 0,
  totalTokens = 0,
  estimatedCost = 0,
  billingDetails: unknown = null,
  clientContext: DownstreamClientContext | null = null,
  downstreamPath = '/v1/embeddings',
  usageSource: 'upstream' | 'self-log' | 'unknown' | null = null,
  isStream = false,
  firstByteLatencyMs: number | null = null,
  requestTraceId: string | null = null,
) {
  try {
    const createdAt = formatUtcSqlDateTime(new Date());
    const normalizedErrorMessage = composeProxyLogMessage({
      clientKind: clientContext?.clientKind && clientContext.clientKind !== 'generic'
        ? clientContext.clientKind
        : null,
      sessionId: clientContext?.sessionId || null,
      traceHint: clientContext?.traceHint || null,
      traceId: requestTraceId || null,
      downstreamPath,
      ...proxyLogFailureLocator({
        status,
        siteName: selected.site?.name ?? null,
        upstreamStatus: httpStatus,
      }),
      usageSource,
      errorMessage,
    });
    await insertProxyLog({
      routeId: selected.channel.routeId,
      channelId: selected.channel.id,
      accountId: selected.account.id,
      downstreamApiKeyId,
      tokenId: selected.channel.tokenId ?? null,
      modelRequested,
      modelActual: selected.actualModel || modelRequested,
      status,
      httpStatus,
      isStream,
      firstByteLatencyMs,
      latencyMs,
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCost,
      billingDetails,
      clientFamily: clientContext?.clientKind || null,
      clientAppId: clientContext?.clientAppId || null,
      clientAppName: clientContext?.clientAppName || null,
      clientConfidence: clientContext?.clientConfidence || null,
      errorMessage: normalizedErrorMessage,
      requestTraceId: requestTraceId || null,
      retryCount,
      createdAt,
    });
  } catch (error) {
    console.warn('[proxy/embeddings] failed to write proxy log', error);
  }
}

async function recordTokenRouterEventBestEffort(
  label: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    console.warn(`[proxy/embeddings] failed to ${label}`, error);
  }
}

