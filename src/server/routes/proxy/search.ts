import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { fetch } from 'undici';
import { config, resolveProxyStreamIdleTimeoutMs } from '../../config.js';
import { tokenRouter } from '../../services/tokenRouter.js';
import { reportProxyAllFailed, reportTokenExpired } from '../../services/alertService.js';
import { isTokenExpiredError } from '../../services/alertRules.js';
import { shouldRetryProxyRequest } from '../../services/proxyRetryPolicy.js';
import { ensureModelAllowedForDownstreamKey, getDownstreamRoutingPolicy, recordDownstreamCostUsage } from './downstreamPolicy.js';
import { withSiteRecordProxyRequestInit } from '../../services/siteProxy.js';
import { getProxyUrlFromExtraConfig } from '../../services/accountExtraConfig.js';
import { composeProxyLogMessage, proxyLogFailureLocator } from '../../services/proxyLogMessage.js';
import { formatUtcSqlDateTime } from '../../services/localTimeService.js';
import { getProxyAuthContext } from '../../middleware/auth.js';
import { buildUpstreamUrl } from './upstreamUrl.js';
import { detectDownstreamClientContext, type DownstreamClientContext } from '../../proxy-core/downstreamClientContext.js';
import { MAX_JSON_UPSTREAM_BODY_TEXT_CHARS, readRuntimeResponseText } from '../../proxy-core/executors/types.js';
import { wireReplyGoneAbortSignal } from '../../proxy-core/surfaces/sharedSurface.js';
import { insertProxyLog } from '../../services/proxyLogStore.js';
import { setRequestTraceIdHeader, resolveRequestTraceId } from '../../services/requestTraceId.js';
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
const DEFAULT_SEARCH_MODEL = '__search';
const DEFAULT_MAX_RESULTS = 10;
const MAX_MAX_RESULTS = 20;

export async function searchProxyRoute(app: FastifyInstance) {
  app.post('/v1/search', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!query) {
      return reply.code(400).send({
        error: { message: 'query is required', type: 'invalid_request_error' },
      });
    }
    if (body.stream === true) {
      return reply.code(400).send({
        error: { message: 'search does not support streaming', type: 'invalid_request_error' },
      });
    }
    const rawMaxResults = body.max_results;
    const maxResults = rawMaxResults == null
      ? DEFAULT_MAX_RESULTS
      : (typeof rawMaxResults === 'number' && Number.isInteger(rawMaxResults)
        ? rawMaxResults
        : NaN);
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_MAX_RESULTS) {
      return reply.code(400).send({
        error: {
          message: `max_results must be an integer between 1 and ${MAX_MAX_RESULTS}`,
          type: 'invalid_request_error',
        },
      });
    }

    const requestedModel = typeof body.model === 'string' && body.model.trim().length > 0
      ? body.model.trim()
      : DEFAULT_SEARCH_MODEL;

    if (!await ensureModelAllowedForDownstreamKey(request, reply, requestedModel)) return;
    const downstreamPolicy = getDownstreamRoutingPolicy(request);
    const forcedChannelId = getTesterForcedChannelId({
      headers: request.headers as Record<string, unknown>,
      clientIp: request.ip,
    });
    const downstreamApiKeyId = getProxyAuthContext(request)?.keyId ?? null;
    const downstreamPath = '/v1/search';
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
      const forwardBody = {
        ...body,
        max_results: maxResults,
        model: upstreamModel,
      };
      const startTime = Date.now();

      try {
        const { upstream, text, firstByteLatencyMs } = await runWithSiteApiEndpointPool(selected.site, async (target) => {
          const attemptStartedAtMs = Date.now();
          const targetUrl = buildUpstreamUrl(target.baseUrl, '/v1/search');
          const response = await fetchWithObservedFirstByte(
            async (signal) => fetch(targetUrl, withSiteRecordProxyRequestInit(selected.site, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${selected.tokenValue}`,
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
          const responseText = await readRuntimeResponseText(response, {
            ...bodyReadGuards,
            ...(response.ok ? { maxChars: MAX_JSON_UPSTREAM_BODY_TEXT_CHARS, rejectOnOverflow: true } : {}),
          });
          if (!response.ok) {
            throw new SiteApiEndpointRequestError(responseText || 'unknown error', {
              status: response.status,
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
        try { data = JSON.parse(text); } catch { data = { data: [] }; }

        const latency = Date.now() - startTime;
        await recordTokenRouterEventBestEffort('record channel success', () => (
          tokenRouter.recordSuccess(selected.channel.id, latency, 0, upstreamModel)
        ));
        recordDownstreamCostUsage(request, 0);
        logProxy(
          selected,
          requestedModel,
          'success',
          upstream.status,
          latency,
          null,
          retryCount,
          downstreamApiKeyId,
          clientContext,
          downstreamPath,
          false,
          firstByteLatencyMs,
          requestTraceId,
        );
        return reply.code(upstream.status).send(data);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const status = error instanceof SiteApiEndpointRequestError ? (error.status || 0) : 0;
        const errorText = errorMessage || 'network error';
        const firstByteLatencyMs = error instanceof SiteApiEndpointRequestError ? error.firstByteLatencyMs : null;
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
          clientContext,
          downstreamPath,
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
          retryCount += 1;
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
  clientContext: DownstreamClientContext | null = null,
  downstreamPath = '/v1/search',
  isStream = false,
  firstByteLatencyMs: number | null = null,
  requestTraceId: string | null = null,
) {
  try {
    const createdAt = formatUtcSqlDateTime(new Date());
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
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedCost: 0,
      errorMessage: composeProxyLogMessage({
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
        errorMessage,
      }),
      requestTraceId: requestTraceId || null,
      clientFamily: clientContext?.clientKind || null,
      clientAppId: clientContext?.clientAppId || null,
      clientAppName: clientContext?.clientAppName || null,
      clientConfidence: clientContext?.clientConfidence || null,
      retryCount,
      createdAt,
    });
  } catch (error) {
    console.warn('[proxy/search] failed to write proxy log', error);
  }
}

async function recordTokenRouterEventBestEffort(
  label: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    console.warn(`[proxy/search] failed to ${label}`, error);
  }
}
