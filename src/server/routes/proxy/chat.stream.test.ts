import { zstdCompressSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../config.js';
import { INTERNAL_TRANSPORT_NONCE, INTERNAL_TRANSPORT_NONCE_HEADER } from '../../proxy-core/internalTransportMarker.js';
import { resetUpstreamEndpointRuntimeState } from '../../services/upstreamEndpointRuntimeMemory.js';
import { proxyChannelCoordinator } from '../../services/proxyChannelCoordinator.js';

const fetchMock = vi.fn();
const selectChannelMock = vi.fn();
const selectNextChannelMock = vi.fn();
const recordSuccessMock = vi.fn();
const recordFailureMock = vi.fn();
const refreshModelsAndRebuildRoutesMock = vi.fn();
const reportProxyAllFailedMock = vi.fn();
const reportTokenExpiredMock = vi.fn();
const resetTokenExpiredSightingsMock = vi.fn();
const estimateProxyCostMock = vi.fn(async (_arg?: any) => 0);
const buildProxyBillingDetailsMock = vi.fn(async (_arg?: any) => null);
const fetchModelPricingCatalogMock = vi.fn(async (_arg?: any): Promise<any> => null);
const resolveProxyUsageWithSelfLogFallbackMock = vi.fn(async ({ usage }: any) => ({
  ...usage,
  estimatedCostFromQuota: 0,
  recoveredFromSelfLog: false,
}));
const dbInsertMock = vi.fn((_arg?: any) => ({
  values: () => ({
    run: () => undefined,
  }),
}));

vi.mock('undici', async () => {
  const actual = await vi.importActual<typeof import('undici')>('undici');
  return {
    ...actual,
    fetch: (...args: unknown[]) => fetchMock(...args),
  };
});

vi.mock('../../services/tokenRouter.js', () => ({
  tokenRouter: {
    selectChannel: (...args: unknown[]) => selectChannelMock(...args),
    selectNextChannel: (...args: unknown[]) => selectNextChannelMock(...args),
    selectPreferredChannel: async () => null,
    recordSuccess: (...args: unknown[]) => recordSuccessMock(...args),
    recordFailure: (...args: unknown[]) => recordFailureMock(...args),
  },
}));

vi.mock('../../services/modelService.js', () => ({
  refreshModelsAndRebuildRoutes: (...args: unknown[]) => refreshModelsAndRebuildRoutesMock(...args),
}));

vi.mock('../../services/alertService.js', () => ({
  reportProxyAllFailed: (...args: unknown[]) => reportProxyAllFailedMock(...args),
  reportTokenExpired: (...args: unknown[]) => reportTokenExpiredMock(...args),
  resetTokenExpiredSightings: (...args: unknown[]) => resetTokenExpiredSightingsMock(...args),
}));

vi.mock('../../services/alertRules.js', () => ({
  isTokenExpiredError: () => false,
}));

vi.mock('../../services/modelPricingService.js', () => ({
  estimateProxyCost: (arg: any) => estimateProxyCostMock(arg),
  buildProxyBillingDetails: (arg: any) => buildProxyBillingDetailsMock(arg),
  fetchModelPricingCatalog: (arg: any) => fetchModelPricingCatalogMock(arg),
}));

vi.mock('../../services/proxyRetryPolicy.js', () => ({
  resolveFailoverBackoffMs: () => 0,
  sleepMs: async () => undefined,
  shouldGraceRetryInPlaceOnce: () => false,
  shouldInPlaceRetryEmptyContentOnce: () => false,
  canRetryInPlaceForRecoveringFailure: () => false,
  isRecoveringTransientFailure: () => false,
  shouldRetryProxyRequest: () => false,
  shouldAbortSameSiteEndpointFallback: () => false,
  RETRYABLE_TIMEOUT_PATTERNS: [/(request timed out|connection timed out|read timeout|\btimed out\b)/i],
  // Real arithmetic for the per-minute bucket wait (the decision itself is
  // covered by proxyRetryPolicy.test.ts).
  MINUTE_RATE_LIMIT_MAX_WAIT_MS: 15_000,
  MINUTE_RATE_LIMIT_DEFAULT_WAIT_MS: 5_000,
  resolveMinuteRateLimitRetryWaitMs: ({ alreadyRetried, waitedMs, upstreamRetryAfterMs, budgetMs }: any) => {
    if (alreadyRetried) return 0;
    const budget = Math.max(0, Math.trunc(budgetMs ?? 15_000)) - Math.max(0, Math.trunc(waitedMs || 0));
    if (budget <= 0) return 0;
    const hint = typeof upstreamRetryAfterMs === 'number' && upstreamRetryAfterMs > 0 ? upstreamRetryAfterMs : 5_000;
    return Math.min(hint, budget);
  },
}));

vi.mock('../../services/proxyUsageFallbackService.js', () => ({
  resolveProxyUsageWithSelfLogFallback: (arg: any) => resolveProxyUsageWithSelfLogFallbackMock(arg),
}));

vi.mock('../../db/index.js', () => ({
  runtimeDbDialect: 'sqlite',
  hasProxyLogRequestTraceIdColumn: async () => true,
  db: {
    insert: (arg: any) => dbInsertMock(arg),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            all: async () => [],
          }),
        }),
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({
          run: async () => undefined,
        }),
      }),
    }),
  },
  hasProxyLogBillingDetailsColumn: async () => false,
  hasProxyLogClientColumns: async () => false,
  hasProxyLogDownstreamApiKeyIdColumn: async () => false,
  hasProxyLogStreamTimingColumns: async () => false,
  schema: {
    proxyLogs: {},
    siteApiEndpoints: {
      id: {},
      siteId: {},
      sortOrder: {},
    },
  },
}));

describe('chat proxy stream behavior', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const { chatProxyRoute, claudeMessagesProxyRoute } = await import('./chat.js');
    const { responsesProxyRoute } = await import('./responses.js');
    const { searchProxyRoute } = await import('./search.js');
    app = Fastify();
    await app.register(chatProxyRoute);
    await app.register(claudeMessagesProxyRoute);
    await app.register(responsesProxyRoute);
    await app.register(searchProxyRoute);
  });

  beforeEach(() => {
    fetchMock.mockReset();
    selectChannelMock.mockReset();
    selectNextChannelMock.mockReset();
    recordSuccessMock.mockReset();
    recordFailureMock.mockReset();
    refreshModelsAndRebuildRoutesMock.mockReset();
    reportProxyAllFailedMock.mockReset();
    reportTokenExpiredMock.mockReset();
    resetTokenExpiredSightingsMock.mockReset();
    estimateProxyCostMock.mockClear();
    buildProxyBillingDetailsMock.mockClear();
    fetchModelPricingCatalogMock.mockReset();
    resolveProxyUsageWithSelfLogFallbackMock.mockClear();
    dbInsertMock.mockClear();
    resetUpstreamEndpointRuntimeState();

    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'demo-site', url: 'https://upstream.example.com' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });
    selectNextChannelMock.mockReturnValue(null);
    fetchModelPricingCatalogMock.mockResolvedValue(null);
    (config as any).codexHeaderDefaults = {
      userAgent: '',
      betaFeatures: '',
    };
    (config as any).payloadRules = {
      default: [],
      defaultRaw: [],
      override: [],
      overrideRaw: [],
      filter: [],
    };
    (config as any).disableCrossProtocolFallback = false;
    (config as any).openAiServiceTierRules = undefined;
    config.proxyEmptyContentFailEnabled = false;
    config.proxyErrorKeywords = [];
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('fails over to the next channel when a chat stream upstream answers 400 Invalid request', async () => {
    // Production shape: the relay processes the request for ~80s and then
    // rejects it with a bare 400 "Invalid request". The attempt must switch
    // channels instead of ending the request, so the session can continue on
    // a healthy channel.
    selectNextChannelMock.mockReturnValueOnce({
      channel: { id: 12, routeId: 22 },
      site: { name: 'healthy-site', url: 'https://healthy.example.com' },
      account: { id: 34, username: 'healthy-user' },
      tokenValue: 'fixture-token',
      actualModel: 'upstream-gpt',
    });
    // The production relay answers after ~80s. Reproduce that wait so the
    // failover budget decision sees the real elapsed time.
    const slowReject = async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return new Response(JSON.stringify({
        error: { message: 'Invalid request', type: 'invalid_request_error', code: 'invalid_request' },
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    };
    fetchMock
      .mockImplementationOnce(slowReject)
      .mockImplementation(async () => new Response(JSON.stringify({
        id: 'chatcmpl-after-400',
        object: 'chat.completion',
        model: 'upstream-gpt',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok after 400' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hello there' }],
      },
    });

    expect(selectNextChannelMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('ok after 400');
  });

  it('waits for a full per-minute bucket and resends on the same channel instead of failing over', async () => {
    // Production shape: the relay answers 502 with the shared pool's token
    // rate-limit message, then serves the same channel once the window passes.
    // The same-site protocol cascade runs first; once it is exhausted the request
    // must WAIT + resend on this channel, not spend a failover candidate.
    const waitSpy = vi.spyOn(proxyChannelCoordinator, 'awaitMinuteRateLimitWindow').mockResolvedValue(5_000);
    const limited = () => new Response(JSON.stringify({
      error: { message: 'Your requests to upstream-gpt for upstream-gpt in eastus2 have exceeded token rate limit.' },
    }), { status: 502, headers: { 'content-type': 'application/json' } });
    const serve = () => new Response(JSON.stringify({
      id: 'chatcmpl-after-wait',
      object: 'chat.completion',
      created: 1_706_000_000,
      model: 'upstream-gpt',
      choices: [{ index: 0, message: { role: 'assistant', content: 'served after the window' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    try {
      fetchMock.mockReset();
      // 1st round: every protocol endpoint of that channel is rate limited.
      fetchMock.mockImplementationOnce(limited).mockImplementationOnce(limited).mockImplementationOnce(limited);
      // 2nd round (after the wait): the same channel serves.
      fetchMock.mockImplementation(serve);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()?.choices?.[0]?.message?.content).toBe('served after the window');
      expect(waitSpy).toHaveBeenCalledTimes(1);
      expect(waitSpy.mock.calls[0]?.[0]).toMatchObject({ key: expect.stringContaining(':upstream-gpt'), waitMs: 5_000 });
      // Nothing about this failure changes the chosen channel.
      expect(selectChannelMock).toHaveBeenCalledTimes(1);
      expect(selectNextChannelMock).not.toHaveBeenCalled();
      expect(recordSuccessMock).toHaveBeenCalledTimes(1);
    } finally {
      waitSpy.mockRestore();
    }
  });

  it('waits at most once and then hands the request to the normal failover', async () => {
    const waitSpy = vi.spyOn(proxyChannelCoordinator, 'awaitMinuteRateLimitWindow').mockResolvedValue(5_000);
    const limited = () => new Response(JSON.stringify({
      error: { message: 'Your requests to upstream-gpt for upstream-gpt in eastus2 have exceeded token rate limit.' },
    }), { status: 502, headers: { 'content-type': 'application/json' } });
    try {
      fetchMock.mockReset();
      fetchMock.mockImplementation(limited);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
      });

      // One wait for the window, then no more: a still-full bucket is upstream
      // state and the request must be answered instead of blocking on it.
      expect(waitSpy).toHaveBeenCalledTimes(1);
      expect(response.statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      waitSpy.mockRestore();
    }
  });

  it('converts non-SSE upstream streaming responses into SSE events', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl-demo',
      object: 'chat.completion',
      created: 1_706_000_000,
      model: 'upstream-gpt',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'hello from upstream' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['x-request-id']).toMatch(/^r_[0-9a-f]{12}$/);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('data: ');
    expect(response.body).toContain('"chat.completion.chunk"');
    expect(response.body).toContain('hello from upstream');
    expect(response.body).toContain('data: [DONE]');
    expect(recordSuccessMock).toHaveBeenCalledTimes(1);
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('decodes zstd-compressed non-stream chat responses before serializing downstream JSON', async () => {
    const payload = JSON.stringify({
      id: 'chatcmpl-zstd',
      object: 'chat.completion',
      created: 1_706_000_000,
      model: 'upstream-gpt',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: '你好，来自 zstd 非流式响应' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    });
    fetchMock.mockResolvedValue(new Response(zstdCompressSync(Buffer.from(payload)), {
      status: 200,
      headers: {
        'content-encoding': 'zstd',
        'content-type': 'application/json; charset=utf-8',
      },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()?.choices?.[0]?.message?.content).toBe('你好，来自 zstd 非流式响应');
  });

  it('decodes zstd-compressed non-SSE streaming chat responses before SSE conversion', async () => {
    const payload = JSON.stringify({
      id: 'chatcmpl-zstd-stream',
      object: 'chat.completion',
      created: 1_706_000_000,
      model: 'upstream-gpt',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: '你好，来自 zstd 流式回退' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    });
    fetchMock.mockResolvedValue(new Response(zstdCompressSync(Buffer.from(payload)), {
      status: 200,
      headers: {
        'content-encoding': 'zstd',
        'content-type': 'application/json; charset=utf-8',
      },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('"chat.completion.chunk"');
    expect(response.body).toContain('你好，来自 zstd 流式回退');
    expect(response.body).not.toContain('(�/�');
    expect(response.body).toContain('data: [DONE]');
  });

  it('decodes zstd-compressed native SSE chat streams before converting downstream chunks', async () => {
    fetchMock.mockResolvedValue(new Response(zstdCompressSync(Buffer.from([
      'data: {"id":"chatcmpl-zstd-native","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-zstd-native","model":"upstream-gpt","choices":[{"delta":{"content":"你好，来自 zstd 原生 SSE"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-zstd-native","model":"upstream-gpt","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''))), {
      status: 200,
      headers: {
        'content-encoding': 'zstd',
        'content-type': 'text/event-stream; charset=utf-8',
      },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('"chat.completion.chunk"');
    expect(response.body).toContain('你好，来自 zstd 原生 SSE');
    expect(response.body).not.toContain('(�/�');
    expect(response.body).toContain('data: [DONE]');
  });

  it('returns upstream_error for empty non-stream chat responses when empty-content failure is enabled', async () => {
    config.proxyEmptyContentFailEnabled = true;

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl-empty',
      object: 'chat.completion',
      created: 1_706_000_000,
      model: 'upstream-gpt',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: '' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 6, completion_tokens: 0, total_tokens: 6 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()?.error?.type).toBe('upstream_error');
    expect(response.json()?.error?.message).toContain('empty content');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP upstream_error instead of hijacking when streamed chat requests receive empty non-SSE payloads', async () => {
    config.proxyEmptyContentFailEnabled = true;

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl-empty-stream',
      object: 'chat.completion',
      created: 1_706_000_000,
      model: 'upstream-gpt',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: '' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 4, completion_tokens: 0, total_tokens: 4 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.headers['content-type']).not.toContain('text/event-stream');
    expect(response.json()?.error?.type).toBe('upstream_error');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP upstream_error when streamed chat SSE yields only empty deltas before DONE', async () => {
    config.proxyEmptyContentFailEnabled = true;

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-empty-sse","choices":[{"delta":{}}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.headers['content-type']).not.toContain('text/event-stream');
    expect(response.json()?.error?.type).toBe('upstream_error');
    expect(response.json()?.error?.message).toContain('empty content');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { contentType: 'text/event-stream', upstream: 'native SSE' },
    { contentType: 'text/plain', upstream: 'mislabelled SSE' },
  ])('returns an HTTP error before committing an empty Responses $upstream stream', async ({ contentType }) => {
    config.proxyEmptyContentFailEnabled = true;
    fetchMock.mockImplementation(async () => new Response([
      'event: response.created',
      `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_empty_recovery', status: 'in_progress', output: [] } })}`,
      '',
      'event: response.completed',
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_empty_recovery', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 } } })}`,
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n'), { status: 200, headers: { 'content-type': contentType } }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: { model: 'gpt-4o-mini', stream: true, input: 'a normal request' },
    });

    expect(response.statusCode, response.body).toBe(502);
    expect(response.headers['content-type']).not.toContain('text/event-stream');
    expect(response.json().error.message).toContain('empty content');
    expect(response.body).not.toContain('response.completed');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalled();
  });

  it('fails over an empty Responses stream before any downstream output', async () => {
    config.proxyEmptyContentFailEnabled = true;
    selectNextChannelMock.mockReturnValueOnce({
      channel: { id: 12, routeId: 22 },
      site: { name: 'healthy-site', url: 'https://healthy.example.com' },
      account: { id: 34, username: 'healthy-user' },
      tokenValue: 'fixture-token', actualModel: 'upstream-gpt',
    });
    fetchMock
      .mockImplementationOnce(async () => new Response([
        'event: response.created',
        `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_empty_attempt', status: 'in_progress', output: [] } })}`,
        '',
        'event: response.completed',
        `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_empty_attempt', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 } } })}`,
        '',
        '',
      ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      .mockImplementation(async () => new Response(JSON.stringify({
        id: 'resp_healthy_attempt', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'recovered answer' }] }],
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await app.inject({
      method: 'POST', url: '/v1/responses',
      payload: { model: 'gpt-4o-mini', stream: true, input: 'a normal request' },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('recovered answer');
    expect(response.body).not.toContain('resp_empty_attempt');
    expect(response.body).not.toContain('response.failed');
    expect(selectNextChannelMock).toHaveBeenCalledTimes(1);
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
    expect(recordSuccessMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('streams reasoning live and fails with empty content when only reasoning arrives before DONE', async () => {
    config.proxyEmptyContentFailEnabled = true;

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-reasoning-only","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-reasoning-only","choices":[{"index":0,"delta":{"reasoning_content":"thinking about the question"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-reasoning-only","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    // Reasoning streams to the client as it arrives (live thinking display):
    // the response is committed before the stream outcome is known.
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('"reasoning_content":"thinking about the question"');
    // The attempt is still recorded as a failure and the channel is penalized:
    // no deliverable answer was produced.
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(recordFailureMock.mock.calls)).toContain('reasoning only');
    // The committed stream still ends normally. An open-ended SSE stream is a
    // broken stream to every OpenAI-compatible SDK, and the client aborts the
    // whole turn on it (downgrade / exit) even though the proxy already knows
    // the attempt failed and the channel is cooled. A terminal frame keeps the
    // session alive; the failure stays visible in the proxy logs.
    expect(response.body).toContain('data: [DONE]');
    expect(response.body).not.toContain('upstream_error');
  });

  it('streams reasoning followed by the final answer when visible output arrives', async () => {
    config.proxyEmptyContentFailEnabled = true;

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-reasoning-answer","choices":[{"index":0,"delta":{"reasoning_content":"thinking about the question"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-reasoning-answer","choices":[{"index":0,"delta":{"content":"final visible answer"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-reasoning-answer","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('final visible answer');
    expect(response.body).toContain('thinking about the question');
    expect(response.body.indexOf('thinking about the question'))
      .toBeLessThan(response.body.indexOf('final visible answer'));
    expect(response.body).toContain('data: [DONE]');
    expect(recordSuccessMock).toHaveBeenCalledTimes(1);
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('returns HTTP upstream_error when streamed chat SSE carries prompt usage but no assistant output', async () => {
    config.proxyEmptyContentFailEnabled = true;

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-empty-usage","choices":[{"delta":{}}],"usage":{"prompt_tokens":42203,"completion_tokens":0,"total_tokens":42203}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-5.4',
        stream: true,
        messages: [{ role: 'user', content: 'long prompt' }],
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.headers['content-type']).not.toContain('text/event-stream');
    expect(response.json()?.error?.type).toBe('upstream_error');
    expect(response.json()?.error?.message).toContain('empty content');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP upstream_error when streamed chat SSE carries completion usage but no assistant output', async () => {
    config.proxyEmptyContentFailEnabled = true;

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-empty-completion-usage","choices":[{"delta":{}}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-5.4',
        stream: true,
        messages: [{ role: 'user', content: 'long prompt' }],
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.headers['content-type']).not.toContain('text/event-stream');
    expect(response.json()?.error?.type).toBe('upstream_error');
    expect(response.json()?.error?.message).toContain('empty content');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it('keeps streamed non-SSE chat fallback successful when the final payload has visible output but zero completion usage', async () => {
    config.proxyEmptyContentFailEnabled = true;

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl-visible-zero-usage',
      object: 'chat.completion',
      created: 1_706_000_000,
      model: 'upstream-gpt',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'visible answer despite zero output usage' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 11, completion_tokens: 0, total_tokens: 11 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-5.4',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('visible answer despite zero output usage');
    expect(response.body).toContain('data: [DONE]');
    expect(recordSuccessMock).toHaveBeenCalledTimes(1);
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('returns clear 400 when /v1/chat/completions receives responses-style input without messages', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body?.error?.type).toBe('invalid_request_error');
    expect(body?.error?.message).toContain('/v1/responses');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sets anti-buffering SSE headers for streamed chat responses', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.headers['cache-control']).toContain('no-transform');
    expect(response.headers['x-accel-buffering']).toBe('no');
    expect(response.body).toContain('"chat.completion.chunk"');
    expect(response.body).toContain('"delta":{"role":"assistant","content":"hello"}');
    expect(response.body).toContain('data: [DONE]');
  });

  it('normalizes inline think tags into reasoning_content for /v1/chat/completions streams', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think","model":"upstream-gpt","choices":[{"delta":{"content":"<think>plan quietly</think>"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think","model":"upstream-gpt","choices":[{"delta":{"content":"visible answer"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think","model":"upstream-gpt","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'show your work and answer' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('"reasoning_content":"plan quietly"');
    expect(response.body).toContain('"content":"visible answer"');
    expect(response.body).not.toContain('<think>');
    expect(response.body).not.toContain('</think>');
    expect(response.body).toContain('data: [DONE]');
  });

  it('tracks split inline think tags across SSE chunks for /v1/chat/completions streams', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think-split","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think-split","model":"upstream-gpt","choices":[{"delta":{"content":"<thin"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think-split","model":"upstream-gpt","choices":[{"delta":{"content":"k>plan "},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think-split","model":"upstream-gpt","choices":[{"delta":{"content":"quietly</th"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think-split","model":"upstream-gpt","choices":[{"delta":{"content":"ink>visible "},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think-split","model":"upstream-gpt","choices":[{"delta":{"content":"answer"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-think-split","model":"upstream-gpt","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'show your work and answer' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('"reasoning_content":"plan "');
    expect(response.body).toContain('"reasoning_content":"quietly"');
    expect(response.body).toContain('"content":"visible "');
    expect(response.body).toContain('"content":"answer"');
    expect(response.body).not.toContain('<think>');
    expect(response.body).not.toContain('</think>');
    expect(response.body).not.toContain('<thin');
    expect(response.body).not.toContain('quietly</th');
    expect(response.body).not.toContain('ink>visible');
    expect(response.body).toContain('data: [DONE]');
  });

  it('synthesizes a terminal finish chunk when /v1/chat/completions upstream EOFs after visible content', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-eof","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-eof","model":"upstream-gpt","choices":[{"delta":{"content":"tail before eof"},"finish_reason":null}]}\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'finish cleanly' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('tail before eof');
    expect(response.body).toContain('"finish_reason":"stop"');
    expect(response.body).toContain('data: [DONE]');
  });

  it('normalizes anthropic-style SSE events into OpenAI chunks for clients like OpenWebUI', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_123","model":"claude-opus-4-6"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}\n\n'));
        controller.enqueue(encoder.encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        messages: [{ role: 'user', content: 'who are you' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('"chat.completion.chunk"');
    expect(response.body).toContain('"delta":{"content":"hello"}');
    expect(response.body).toContain('"finish_reason":"stop"');
    expect(response.body).toContain('data: [DONE]');
  });

  it('emits OpenAI-compatible assistant starter chunk for anthropic message_start events', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_compat","model":"claude-opus-4-6"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"compat"}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        messages: [{ role: 'user', content: 'compat test' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"delta":{"role":"assistant","content":""}');
    expect(response.body).toContain('"delta":{"content":"compat"}');
    expect(response.body).toContain('data: [DONE]');
  });

  it('converts OpenAI non-stream responses into Claude message format on /v1/messages', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl-upstream',
      object: 'chat.completion',
      created: 1_706_000_001,
      model: 'claude-opus-4-6',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'hello from claude format' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 120, completion_tokens: 16, total_tokens: 136 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body.type).toBe('message');
    expect(body.role).toBe('assistant');
    expect(body.model).toBe('claude-opus-4-6');
    expect(body.content?.[0]?.type).toBe('text');
    expect(body.content?.[0]?.text).toContain('hello from claude format');
    expect(body.stop_reason).toBe('end_turn');
  });

  it('converts OpenAI SSE chunks into Claude stream events on /v1/messages', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-1","model":"claude-opus-4-6","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-1","model":"claude-opus-4-6","choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-1","model":"claude-opus-4-6","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('event: message_start');
    expect(response.body).toContain('event: content_block_delta');
    expect(response.body).toContain('\"text\":\"hello\"');
    expect(response.body).toContain('event: message_stop');
  });

  it('normalizes null Claude message content before proxying on /v1/messages', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: {
        name: 'claude-site',
        url: 'https://upstream.example.com',
        platform: 'claude',
      },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'claude-opus-4-6',
    });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-6',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: null },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const forwardedBody = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(forwardedBody.messages).toEqual([
      { role: 'user', content: 'hello' },
    ]);
  });

  it('prefers responses for Claude tool_result follow-ups that include continuation hints', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: {
        name: 'openai-site',
        url: 'https://upstream.example.com',
        platform: 'openai',
      },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'gpt-5.4',
    });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_1',
      object: 'response',
      model: 'gpt-5.4',
      created_at: 1_706_000_000,
      status: 'completed',
      output: [{
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'done' }],
      }],
      usage: {
        input_tokens: 5,
        output_tokens: 1,
        total_tokens: 6,
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        previous_response_id: 'resp_prev_1',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_missing',
                content: [{ type: 'text', text: '{"matches":1}' }],
              },
              { type: 'text', text: 'continue' },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/responses');
    const forwardedBody = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(forwardedBody.previous_response_id).toBe('resp_prev_1');
    expect(forwardedBody.input[0]).toEqual({
      type: 'function_call_output',
      call_id: 'toolu_missing',
      output: '{"matches":1}',
    });
  });

  it('converts OpenAI tool_calls SSE into Claude tool_use stream events on /v1/messages', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-tool","model":"claude-opus-4-6","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-tool","model":"claude-opus-4-6","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_glob","type":"function","function":{"name":"Glob","arguments":""}}]},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-tool","model":"claude-opus-4-6","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"pattern\\":\\"README*\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'find readme files' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('event: content_block_start');
    expect(response.body).toContain('"type":"tool_use"');
    expect(response.body).toContain('"name":"Glob"');
    expect(response.body).toContain('"type":"input_json_delta"');
    expect(response.body).toContain('"partial_json":"{\\"pattern\\":\\"README*\\"}"');
    expect(response.body).toContain('"stop_reason":"tool_use"');
  });

  it('keeps final content when upstream chunk carries both delta and finish_reason on /v1/messages', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-2","model":"claude-opus-4-6","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-2","model":"claude-opus-4-6","choices":[{"delta":{"content":"tail-token"},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('event: content_block_delta');
    expect(response.body).toContain('\"text\":\"tail-token\"');
    expect(response.body).toContain('event: message_stop');
  });

  it('preserves Claude-specific payload fields and forwards claude headers on /v1/messages', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_headers',
      type: 'message',
      model: 'claude-opus-4-6',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'anthropic-beta': 'code-2025-09-30',
        'x-claude-client': 'claude-code',
      },
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
        metadata: { session_id: 'abc123' },
        thinking: { type: 'enabled', budget_tokens: 1024 },
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(options.headers['anthropic-beta']).toContain('claude-code-20250219');
    expect(options.headers['anthropic-beta']).toContain('code-2025-09-30');
    expect(options.headers['x-claude-client']).toBe('claude-code');

    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.metadata).toEqual({ session_id: 'abc123' });
    expect(forwardedBody.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
  });

  it('stops forwarding extra SSE events after message_stop on /v1/messages', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_stop_early","model":"claude-opus-4-6"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}\n\n'));
        controller.enqueue(encoder.encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        controller.enqueue(encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('event: message_stop');
    expect(response.body).not.toContain('event: ping');
  });

  it('does not synthesize message_stop when anthropic upstream EOFs before terminal event on /v1/messages', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_eof_early","model":"claude-opus-4-6"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('event: message_start');
    expect(response.body).toContain('event: content_block_delta');
    expect(response.body).not.toContain('event: message_stop');
    expect(response.body).not.toContain('"stop_reason":"end_turn"');
  });

  it('normalizes Claude thinking adaptive type for legacy upstreams on /v1/messages', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_headers_adaptive',
      type: 'message',
      model: 'claude-opus-4-6',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
        thinking: { type: 'adaptive', budget_tokens: 1024 },
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
  });

  it('retries /v1/messages with normalized Claude body when upstream says messages is required', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          type: '<nil>',
          message: 'messages is required',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'msg_retry_ok',
        type: 'message',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'ok after normalized fallback' }],
        stop_reason: 'end_turn',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'hello' },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock.mock.calls.length).toBe(2);

    const [_firstUrl, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [_secondUrl, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    const firstBody = JSON.parse(firstOptions.body);
    const secondBody = JSON.parse(secondOptions.body);

    expect(Array.isArray(firstBody.messages)).toBe(true);
    expect(Array.isArray(secondBody.messages)).toBe(true);
    expect(Array.isArray(secondBody.messages[0]?.content)).toBe(true);
    expect(secondBody.messages[0]?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('hello'),
        }),
      ]),
    );
  });

  it('keeps native Claude file blocks when retrying /v1/messages with normalized body', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          type: '<nil>',
          message: 'messages is required',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'msg_retry_file_ok',
        type: 'message',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'ok after normalized fallback' }],
        stop_reason: 'end_turn',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'summarize this file' },
              {
                type: 'file',
                file: {
                  filename: 'brief.pdf',
                  file_data: 'JVBERi0xLjc=',
                },
              },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock.mock.calls.length).toBe(2);

    const [_firstUrl, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [_secondUrl, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    const firstBody = JSON.parse(firstOptions.body);
    const secondBody = JSON.parse(secondOptions.body);

    expect(firstBody.messages[0]?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'document',
          title: 'brief.pdf',
        }),
      ]),
    );
    expect(secondBody.messages[0]?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'document',
          title: 'brief.pdf',
        }),
      ]),
    );
  });

  it('downgrades to next endpoint when normalized Claude fallback still returns messages is required', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          type: '<nil>',
          message: 'messages is required',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          type: '<nil>',
          message: 'messages is required',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl_downgraded_ok',
        object: 'chat.completion',
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok after endpoint downgrade' },
          finish_reason: 'stop',
        }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock.mock.calls.length).toBe(3);
    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl] = fetchMock.mock.calls[1] as [string, any];
    const [thirdUrl] = fetchMock.mock.calls[2] as [string, any];
    expect(firstUrl).toContain('/v1/messages');
    expect(secondUrl).toContain('/v1/messages');
    expect(thirdUrl).toContain('/v1/chat/completions');
    expect(response.json()?.type).toBe('message');
  });

  it('passes through Claude tool_use SSE events on /v1/messages for CLI tool execution', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_tool_1","model":"claude-opus-4-6","role":"assistant","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Glob","input":{}}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"pattern\\":\\"README*\\"}"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'));
        controller.enqueue(encoder.encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":6}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'find readme files' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('event: content_block_start');
    expect(response.body).toContain('"type":"tool_use"');
    expect(response.body).toContain('"name":"Glob"');
    expect(response.body).toContain('"partial_json":"{\\"pattern\\":\\"README*\\"}"');
    expect(response.body).toContain('event: message_stop');
  });

  it('serves /v1/responses via protocol translation when upstream is OpenAI-compatible', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_123',
      object: 'response',
      output_text: 'hello from responses',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'accept-language': 'zh-CN',
        'openai-beta': 'responses-2025-03-11',
        'x-stainless-lang': 'typescript',
        originator: 'codex_cli_rs',
        session_id: 'session-123',
        conversation_id: 'conversation-123',
        'x-codex-turn-state': 'turn-state',
        'x-codex-turn-metadata': 'turn-metadata',
        version: '0.202.0',
      },
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.object).toBe('response');
    expect(body.output_text).toContain('hello from responses');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');
    const forwarded = JSON.parse(options.body);
    expect(forwarded.model).toBe('upstream-gpt');
    expect(forwarded.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      },
    ]);
  });

  it('forces upstream SSE for non-stream /v1/responses requests on sub2api and aggregates the final payload', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://generic.example.com', platform: 'sub2api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-generic',
      actualModel: 'gpt-5.2-codex',
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_sub2api_forced_stream","model":"gpt-5.2-codex","created_at":1706000000,"status":"in_progress","output":[]}}\n\n'));
        controller.enqueue(encoder.encode('event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_sub2api_forced_stream","type":"message","role":"assistant","status":"in_progress","content":[]}}\n\n'));
        controller.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_sub2api_forced_stream","delta":"hello from forced sub2api stream"}\n\n'));
        controller.enqueue(encoder.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_sub2api_forced_stream","model":"gpt-5.2-codex","status":"completed","output":[{"id":"msg_sub2api_forced_stream","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hello from forced sub2api stream"}]}],"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2-codex',
        input: 'hello',
        store: true,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.object).toBe('response');
    expect(body.output_text).toContain('hello from forced sub2api stream');

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    const forwarded = JSON.parse(options.body);
    expect(options.headers.accept).toBe('text/event-stream');
    expect(forwarded.stream).toBe(true);
    expect(forwarded.store).toBe(false);
  });

  it('continues downgrade to /v1/messages when /v1/chat/completions returns messages is required for /v1/responses', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'openai_error',
          type: 'bad_response_status_code',
          code: 'bad_response_status_code',
        },
      }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'messages is required',
          type: 'upstream_error',
          code: null,
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'msg_responses_retry_messages',
        type: 'message',
        model: 'upstream-gpt',
        content: [{ type: 'text', text: 'ok from messages fallback' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl] = fetchMock.mock.calls[1] as [string, any];
    const [thirdUrl] = fetchMock.mock.calls[2] as [string, any];
    expect(firstUrl).toContain('/v1/responses');
    expect(secondUrl).toContain('/v1/chat/completions');
    expect(thirdUrl).toContain('/v1/messages');

    const body = response.json();
    expect(body.object).toBe('response');
    expect(body.output_text).toContain('ok from messages fallback');
  });

  it('canonicalizes native /v1/responses SSE payloads instead of passing them through raw', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('response.output_text.delta');
    expect(response.body).toContain('response.output_text.done');
    expect(response.body).toContain('response.output_item.done');
    expect(response.body).toContain('response.completed');
    expect(response.body).toContain('[DONE]');
  });

  it('converts chat-completions SSE to Responses stream events for /v1/responses clients', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/chat/completions'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1","model":"upstream-gpt","choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1","model":"upstream-gpt","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('response.output_item.added');
    expect(response.body).toContain('response.output_text.delta');
    expect(response.body).toContain('response.completed');
    expect(response.body).toContain('[DONE]');
  });

  it('replays downgraded chat-completions SSE for websocket transport without requiring native responses terminals', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/chat/completions'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1-ws","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1-ws","model":"upstream-gpt","choices":[{"delta":{"content":"hello from fallback"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1-ws","model":"upstream-gpt","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'x-metapi-responses-websocket-transport': '1',
        [INTERNAL_TRANSPORT_NONCE_HEADER]: INTERNAL_TRANSPORT_NONCE,
      },
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('response.output_item.added');
    expect(response.body).toContain('response.output_text.delta');
    expect(response.body).toContain('response.completed');
    expect(response.body).not.toContain('response.failed');
    expect(response.body).toContain('[DONE]');
  });

  it('initializes reasoning items before emitting reasoning summary deltas on /v1/responses streams', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/chat/completions'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1-reasoning","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1-reasoning","model":"upstream-gpt","choices":[{"delta":{"reasoning_content":"plan first"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r1-reasoning","model":"upstream-gpt","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('event: response.output_item.added');
    expect(response.body).toContain('event: response.reasoning_summary_part.added');
    expect(response.body).toContain('event: response.reasoning_summary_text.delta');
    const eventBlocks = response.body.split('\n\n').filter((block) => block.trim().length > 0);
    const reasoningItemAddedIndex = eventBlocks.findIndex(
      (block) => block.includes('event: response.output_item.added') && block.includes('"type":"reasoning"'),
    );
    const reasoningSummaryPartAddedIndex = eventBlocks.findIndex(
      (block) => block.includes('event: response.reasoning_summary_part.added'),
    );
    const reasoningSummaryTextDeltaIndex = eventBlocks.findIndex(
      (block) => block.includes('event: response.reasoning_summary_text.delta'),
    );

    expect(reasoningItemAddedIndex).toBeGreaterThanOrEqual(0);
    expect(reasoningItemAddedIndex).toBeLessThan(reasoningSummaryPartAddedIndex);
    expect(reasoningSummaryPartAddedIndex).toBeLessThan(reasoningSummaryTextDeltaIndex);
  });

  it('converts chat tool_calls SSE to Responses function_call events on /v1/responses', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/chat/completions'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r2","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r2","model":"upstream-gpt","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_abc","type":"function","function":{"name":"Glob","arguments":""}}]},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r2","model":"upstream-gpt","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"pattern\\":\\"README*\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'find readme',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"type":"function_call"');
    expect(response.body).toContain('response.function_call_arguments.delta');
    expect(response.body).toContain('"name":"Glob"');
    expect(response.body).toContain('"delta":"{\\"pattern\\":\\"README*\\"}"');
    expect(response.body).toContain('response.completed');
  });

  it('emits response.failed without synthetic response.completed after partial output on /v1/responses', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/chat/completions'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r3","model":"upstream-gpt","choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-r3","model":"upstream-gpt","choices":[{"delta":{"content":"partial answer"},"finish_reason":null}]}\n\n'));
        controller.enqueue(encoder.encode('event: error\ndata: {"type":"error","error":{"message":"upstream stream failed","type":"upstream_error"}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('response.failed');
    expect(response.body).toContain('"status":"failed"');
    expect(response.body).not.toContain('response.completed');
    expect(response.body).toContain('[DONE]');
  });

  it('preserves Responses-specific payload fields and forwards openai headers on /v1/responses', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_passthrough',
      object: 'response',
      status: 'completed',
      model: 'upstream-gpt',
      output_text: 'ok',
      output: [],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'openai-beta': 'responses-2025-03-11',
        'x-stainless-lang': 'typescript',
        originator: 'codex_cli_rs',
      },
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        metadata: { session_id: 'abc123' },
        reasoning: { effort: 'high' },
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(options.headers['openai-beta']).toBe('responses-2025-03-11');
    expect(options.headers['x-stainless-lang']).toBe('typescript');
    expect(options.headers.originator).toBe('codex_cli_rs');

    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.metadata).toEqual({ session_id: 'abc123' });
    expect(forwardedBody.reasoning).toEqual({ effort: 'high' });
    expect(forwardedBody.include).toEqual(['reasoning.encrypted_content']);
  });

  it('retries /v1/responses without metadata when upstream returns empty upstream_error', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: '',
          type: 'upstream_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'resp_retry_without_metadata',
        object: 'response',
        status: 'completed',
        model: 'upstream-gpt',
        output_text: 'ok after stripping metadata',
        output: [],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        metadata: { trace_id: 'req-1' },
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.output_text).toContain('ok after stripping metadata');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    expect(firstUrl).toContain('/v1/responses');
    expect(secondUrl).toContain('/v1/responses');

    const firstBody = JSON.parse(firstOptions.body);
    const secondBody = JSON.parse(secondOptions.body);
    expect(firstBody.metadata).toEqual({ trace_id: 'req-1' });
    expect(secondBody.metadata).toBeUndefined();
  });

  it('retries /v1/responses with core body when upstream returns empty upstream_error', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: '',
          type: 'upstream_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'resp_retry_core_body',
        object: 'response',
        status: 'completed',
        model: 'upstream-gpt',
        output_text: 'ok after core retry',
        output: [],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        store: true,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.output_text).toContain('ok after core retry');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [_firstUrl, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [_secondUrl, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    const firstBody = JSON.parse(firstOptions.body);
    const secondBody = JSON.parse(secondOptions.body);
    expect(firstBody.store).toBe(true);
    expect(secondBody.store).toBeUndefined();
    expect(secondBody.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      },
    ]);
  });

  it('retries /v1/responses when upstream_error message is literal upstream_error and falls back to strict body', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'upstream_error',
          type: 'upstream_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'upstream_error',
          type: 'upstream_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'resp_retry_strict_body',
        object: 'response',
        status: 'completed',
        model: 'upstream-gpt',
        output_text: 'ok after strict retry',
        output: [],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        temperature: 0.7,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.output_text).toContain('ok after strict retry');

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    const [, thirdOptions] = fetchMock.mock.calls[2] as [string, any];
    const firstBody = JSON.parse(firstOptions.body);
    const secondBody = JSON.parse(secondOptions.body);
    const thirdBody = JSON.parse(thirdOptions.body);
    expect(firstBody.temperature).toBe(0.7);
    expect(secondBody.temperature).toBe(0.7);
    expect(thirdBody.temperature).toBeUndefined();
    expect(thirdBody).toEqual({
      model: 'upstream-gpt',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hello' }],
        },
      ],
      stream: false,
    });
  });

  it('rejects external HTTP previous_response_id before sub2api compatibility retries', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'sub2api-site', url: 'https://sub2api.example.com', platform: 'sub2api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-sub2api',
      actualModel: 'upstream-gpt',
    });

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'upstream_error',
          type: 'upstream_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'resp_sub2api_safe_headers',
        object: 'response',
        status: 'completed',
        model: 'upstream-gpt',
        output_text: 'sub2api safe header retry preserved responses semantics',
        output: [],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'accept-language': 'zh-CN',
        'openai-beta': 'responses-2025-03-11',
        'x-stainless-lang': 'typescript',
        originator: 'codex_cli_rs',
        session_id: 'session-123',
        conversation_id: 'conversation-123',
        'x-codex-turn-state': 'turn-state',
        'x-codex-turn-metadata': 'turn-metadata',
        version: '0.202.0',
      },
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        previous_response_id: 'resp_prev_1',
        include: ['reasoning.encrypted_content'],
        reasoning: { effort: 'high' },
        prompt_cache_key: 'cache-key-1',
        service_tier: 'priority',
        background: true,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain('HTTP /v1/responses');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retries generic 400 /v1/responses with minimal headers for strict compatibility fallback', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'request validation failed',
          type: 'invalid_request_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'request validation failed',
          type: 'invalid_request_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'request validation failed',
          type: 'invalid_request_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'resp_retry_minimal_headers',
        object: 'response',
        status: 'completed',
        model: 'upstream-gpt',
        output_text: 'ok after minimal headers retry',
        output: [],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'openai-beta': 'responses-2025-03-11',
      },
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        user: 'user-123',
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.output_text).toContain('ok after minimal headers retry');

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const [, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    const [, thirdOptions] = fetchMock.mock.calls[2] as [string, any];
    const [, fourthOptions] = fetchMock.mock.calls[3] as [string, any];

    expect(firstOptions.headers['openai-beta']).toBe('responses-2025-03-11');
    expect(secondOptions.headers['openai-beta']).toBe('responses-2025-03-11');
    expect(thirdOptions.headers['openai-beta']).toBe('responses-2025-03-11');
    expect(fourthOptions.headers['openai-beta']).toBeUndefined();

    const firstBody = JSON.parse(firstOptions.body);
    const secondBody = JSON.parse(secondOptions.body);
    const thirdBody = JSON.parse(thirdOptions.body);
    const fourthBody = JSON.parse(fourthOptions.body);
    expect(firstBody.user).toBe('user-123');
    expect(secondBody.user).toBeUndefined();
    expect(thirdBody.user).toBeUndefined();
    expect(secondBody.include).toEqual(['reasoning.encrypted_content']);
    expect(thirdBody.include).toBeUndefined();
    expect(fourthBody.user).toBeUndefined();
  });

  it('returns concise Cloudflare host error on /v1/responses 502 html failures', async () => {
    const html = '<!DOCTYPE html><html><head><title>qaq.al | 502: Bad gateway</title></head><body>Cloudflare Ray ID: 9d6f7c889ffbc8eb</body></html>';
    fetchMock.mockImplementation(() => Promise.resolve(new Response(html, {
      status: 502,
      headers: { 'content-type': 'text/html; charset=UTF-8' },
    })));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(502);
    const body = response.json();
    expect(body.error?.type).toBe('upstream_error');
    expect(body.error?.message).toContain('[upstream:');
    expect(body.error?.message).toContain('Cloudflare 502: Bad gateway');
    expect(body.error?.message).not.toContain('<!DOCTYPE html>');
  });

  it('does not downgrade /v1/responses to /v1/chat/completions on generic 400 upstream_error without endpoint mismatch hints', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: '',
          type: 'upstream_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-fallback-upstream-error',
        object: 'chat.completion',
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok via chat fallback from upstream_error' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(firstUrl).toContain('/v1/responses');

    const body = response.json();
    expect(body.error?.message).toBeTruthy();
  });

  it('downgrades /v1/responses to /v1/chat/completions when upstream responses endpoint returns 502', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(
        '<!DOCTYPE html><html><head><title>qaq.al | 502: Bad gateway</title></head><body>Cloudflare</body></html>',
        {
          status: 502,
          headers: { 'content-type': 'text/html; charset=UTF-8' },
        },
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-fallback-502',
        object: 'chat.completion',
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok via chat fallback' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl] = fetchMock.mock.calls[1] as [string, any];
    expect(firstUrl).toContain('/v1/responses');
    expect(secondUrl).toContain('/v1/chat/completions');
    const body = response.json();
    expect(body.object).toBe('response');
    expect(body.output_text).toContain('ok via chat fallback');
  });

  it('retries the preferred endpoint with minimal JSON headers on unsupported media type', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: "Unsupported Media Type: Only 'application/json' is allowed",
          type: 'invalid_request_error',
        },
      }), {
        status: 415,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-media-type-retry',
        object: 'chat.completion',
        created: 1_706_123_456,
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok after header retry' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        'openai-beta': 'responses-2025-03-11',
      },
      payload: {
        model: 'gpt-5.2',
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    // 首选端点是 responses（GPT 家族）：415 在原端点用最小化 JSON 头重试。
    expect(firstUrl).toContain('/v1/responses');
    expect(secondUrl).toContain('/v1/responses');
    expect(firstOptions.headers['openai-beta']).toBe('responses-2025-03-11');
    expect(secondOptions.headers['openai-beta']).toBeUndefined();
    expect(secondOptions.headers['content-type']).toBe('application/json');
    expect(secondOptions.headers.accept).toBe('application/json');
  });

  it('sets stream accept header for /v1/responses when downstream omits accept', async () => {
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_accept","model":"upstream-gpt","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: 'hello',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(options.headers.accept).toBe('text/event-stream');
  });

  it('deduplicates cumulative text chunks when /v1/responses is converted from /v1/messages stream', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/messages'],
        },
      ],
      groupRatio: {},
    });

    const fullText = "I'm Claude, an AI assistant made by Anthropic.";
    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_dup_1","model":"upstream-gpt"}}\n\n'));
        controller.enqueue(encoder.encode(`event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":${JSON.stringify(fullText)}}}\n\n`));
        controller.enqueue(encoder.encode(`event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":${JSON.stringify(fullText)}}}\n\n`));
        controller.enqueue(encoder.encode(`event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":${JSON.stringify(fullText)}}}\n\n`));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-sonnet-4-6',
        stream: true,
        input: 'whoru',
      },
    });

    expect(response.statusCode).toBe(200);
    const deltaMatches = response.body.match(/event: response\.output_text\.delta/g) || [];
    expect(deltaMatches.length).toBe(1);
    const textMatches = response.body.match(/I'm Claude, an AI assistant made by Anthropic\./g) || [];
    expect(textMatches.length).toBeGreaterThan(0);
    expect(textMatches.length).toBeLessThanOrEqual(6);
  });

  it('deduplicates overlapping text windows when /v1/responses is converted from /v1/messages stream', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/messages'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_overlap_1","model":"upstream-gpt"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"The user asked \\"whoru\\" which is a common"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"which is a common internet slang"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":" internet slang and shorthand for who are you."}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-sonnet-4-6',
        stream: true,
        input: 'whoru',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"delta":" internet slang"');
    expect(response.body).not.toContain('"delta":"which is a common internet slang"');
    expect(response.body).toContain('"text":"The user asked \\"whoru\\" which is a common internet slang and shorthand for who are you."');
  });

  it('preserves legitimate repeated short deltas when /v1/responses is converted from /v1/messages stream', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/messages'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_repeat_short_1","model":"upstream-gpt"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ha"}}\n\n'));
        controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ha"}}\n\n'));
        controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-sonnet-4-6',
        stream: true,
        input: 'laugh',
      },
    });

    expect(response.statusCode).toBe(200);
    const deltaMatches = response.body.match(/event: response\.output_text\.delta/g) || [];
    expect(deltaMatches.length).toBe(2);
    expect(response.body).toContain('"delta":"ha"');
    expect(response.body).toContain('"text":"haha"');
  });

  it('preserves function_call/function_call_output when /v1/responses falls back to /v1/chat/completions', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/chat/completions'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl_responses_fallback_chat',
      object: 'chat.completion',
      created: 1_706_000_111,
      model: 'upstream-gpt',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'find readme' }],
          },
          {
            type: 'function_call',
            call_id: 'call_abc',
            name: 'Glob',
            arguments: '{"pattern":"README*"}',
          },
          {
            type: 'function_call_output',
            call_id: 'call_abc',
            output: '{"matches":1}',
          },
        ],
        tools: [{
          type: 'function',
          name: 'Glob',
          description: 'Search files',
          parameters: {
            type: 'object',
            properties: { pattern: { type: 'string' } },
            required: ['pattern'],
          },
          strict: true,
        }],
        tool_choice: {
          type: 'function',
          name: 'Glob',
        },
      },
    });

    expect(response.statusCode).toBe(200);

    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/chat/completions');

    const forwarded = JSON.parse(options.body);
    expect(Array.isArray(forwarded.messages)).toBe(true);

    const assistantWithToolCall = forwarded.messages.find((item: any) =>
      item?.role === 'assistant'
      && Array.isArray(item?.tool_calls)
      && item.tool_calls.length > 0,
    );
    expect(assistantWithToolCall).toBeTruthy();
    expect(assistantWithToolCall.tool_calls[0].id).toBe('call_abc');
    expect(assistantWithToolCall.tool_calls[0].function?.name).toBe('Glob');
    expect(assistantWithToolCall.tool_calls[0].function?.arguments).toContain('README*');

    const toolMessage = forwarded.messages.find((item: any) => item?.role === 'tool');
    expect(toolMessage).toBeTruthy();
    expect(toolMessage.tool_call_id).toBe('call_abc');
    expect(toolMessage.content).toContain('matches');

    expect(forwarded.tools?.[0]?.function?.name).toBe('Glob');
    expect(forwarded.tool_choice?.function?.name).toBe('Glob');
  });


  it('preserves function_call/function_call_output when /v1/responses falls back to /v1/messages', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['anthropic'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_responses_fallback_messages',
      type: 'message',
      model: 'upstream-gpt',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.2',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'find readme' }],
          },
          {
            type: 'function_call',
            call_id: 'call_abc',
            name: 'Glob',
            arguments: '{"pattern":"README*"}',
          },
          {
            type: 'function_call_output',
            call_id: 'call_abc',
            output: '{"matches":1}',
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);

    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');

    const forwarded = JSON.parse(options.body);
    expect(Array.isArray(forwarded.messages)).toBe(true);

    const assistantMessage = forwarded.messages.find((item: any) => item?.role === 'assistant');
    expect(Array.isArray(assistantMessage?.content)).toBe(true);
    expect(assistantMessage.content.some((part: any) => part?.type === 'tool_use')).toBe(true);

    const userToolResultMessage = forwarded.messages.find((item: any) =>
      item?.role === 'user'
      && Array.isArray(item?.content)
      && item.content.some((part: any) => part?.type === 'tool_result'),
    );
    expect(userToolResultMessage).toBeTruthy();
    expect(userToolResultMessage.content[0].tool_use_id).toBe('call_abc');
  });

  it('routes /v1/responses to /v1/messages when upstream catalog is anthropic-only', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['anthropic'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_900',
      type: 'message',
      model: 'upstream-gpt',
      content: [{ type: 'text', text: 'hello from anthropic messages upstream' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.object).toBe('response');
    expect(body.output_text).toContain('hello from anthropic messages upstream');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
  });

  it('does not stick generic /v1/responses traffic to /v1/messages after a fallback success', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'Gateway time-out', type: 'upstream_error' },
      }), {
        status: 504,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'Bad gateway', type: 'upstream_error' },
      }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'msg_fallback_1',
        type: 'message',
        model: 'upstream-gpt',
        content: [{ type: 'text', text: 'ok via messages fallback' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'resp_recovered_1',
        object: 'response',
        model: 'upstream-gpt',
        status: 'completed',
        output_text: 'ok via recovered responses',
        usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const firstResponse = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.4',
        input: 'hello',
      },
    });

    expect(firstResponse.statusCode).toBe(200);
    expect(firstResponse.json().output_text).toContain('ok via messages fallback');

    const secondResponse = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.4',
        input: 'hello again',
      },
    });

    expect(secondResponse.statusCode).toBe(200);
    expect(secondResponse.json().output_text).toContain('ok via recovered responses');
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl] = fetchMock.mock.calls[1] as [string, any];
    const [thirdUrl] = fetchMock.mock.calls[2] as [string, any];
    const [fourthUrl] = fetchMock.mock.calls[3] as [string, any];
    expect(firstUrl).toContain('/v1/responses');
    expect(secondUrl).toContain('/v1/chat/completions');
    expect(thirdUrl).toContain('/v1/messages');
    expect(fourthUrl).toContain('/v1/responses');
  });

  it('prefers native /v1/responses for claude-family /v1/responses requests that explicitly ask for encrypted reasoning', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_reasoning_1',
      object: 'response',
      model: 'upstream-gpt',
      output_text: 'hello from responses upstream',
      output: [
        {
          id: 'msg_reasoning_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hello from responses upstream' }],
        },
      ],
      status: 'completed',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
        include: ['reasoning.encrypted_content'],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');
  });

  it('returns upstream_error for empty non-stream /v1/responses payloads when empty-content failure is enabled', async () => {
    config.proxyEmptyContentFailEnabled = true;

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp-empty',
      object: 'response',
      model: 'gpt-5.4',
      status: 'completed',
      output: [],
      output_text: '',
      usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.4',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()?.error?.type).toBe('upstream_error');
    expect(response.json()?.error?.message).toContain('empty content');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP upstream_error instead of hijacking when streamed /v1/responses receives empty non-SSE payloads', async () => {
    config.proxyEmptyContentFailEnabled = true;

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp-empty-stream',
      object: 'response',
      model: 'gpt-5.4',
      status: 'completed',
      output: [],
      output_text: '',
      usage: { input_tokens: 2, output_tokens: 0, total_tokens: 2 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-5.4',
        input: 'hello',
        stream: true,
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.headers['content-type']).not.toContain('text/event-stream');
    expect(response.json()?.error?.type).toBe('upstream_error');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it('prefers native /v1/responses for claude-family /v1/responses requests that include input_file file_url', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_file_url_1',
      object: 'response',
      model: 'upstream-gpt',
      output_text: 'hello from responses upstream',
      output: [
        {
          id: 'msg_file_url_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hello from responses upstream' }],
        },
      ],
      status: 'completed',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'read this remote file' },
              {
                type: 'input_file',
                filename: 'remote.pdf',
                file_url: 'https://example.com/remote.pdf',
              },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');
    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.input[0].content[1]).toEqual({
      type: 'input_file',
      filename: 'remote.pdf',
      file_url: 'https://example.com/remote.pdf',
    });
  });

  it('converts input_file file_url into Claude document url blocks for claude-only upstreams', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'claude-site', url: 'https://upstream.example.com', platform: 'claude' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-claude',
    });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_file_url_1',
      type: 'message',
      role: 'assistant',
      model: 'upstream-claude',
      content: [{ type: 'text', text: 'hello from claude messages' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 3 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'read this remote file' },
              {
                type: 'input_file',
                filename: 'remote.pdf',
                file_url: 'https://example.com/remote.pdf',
              },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.messages[0].content[1]).toMatchObject({
      type: 'document',
      title: 'remote.pdf',
      source: {
        type: 'url',
        url: 'https://example.com/remote.pdf',
      },
    });
  });

  it('does not let remote document url success poison later inline document endpoint preference', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });
    fetchMock.mockImplementation(async (target: unknown) => {
      const url = String(target);
      if (url.includes('/v1/responses')) {
        return new Response(JSON.stringify({
          id: 'resp_file_url_runtime_1',
          object: 'response',
          model: 'upstream-gpt',
          output_text: 'hello from responses upstream',
          output: [
            {
              id: 'msg_file_url_runtime_1',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'hello from responses upstream' }],
            },
          ],
          status: 'completed',
          usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/v1/messages')) {
        return new Response(JSON.stringify({
          id: 'msg_inline_runtime_1',
          type: 'message',
          role: 'assistant',
          model: 'upstream-gpt',
          content: [{ type: 'text', text: 'hello from messages upstream' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 7, output_tokens: 3 },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected target url: ${url}`);
    });

    const remoteResponse = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'read this remote file' },
              {
                type: 'input_file',
                filename: 'remote.pdf',
                file_url: 'https://example.com/remote.pdf',
              },
            ],
          },
        ],
      },
    });

    expect(remoteResponse.statusCode).toBe(200);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/responses');

    const inlineResponse = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'read this inline file' },
              {
                type: 'input_file',
                filename: 'brief.pdf',
                file_data: 'data:application/pdf;base64,JVBERi0xLjQK',
              },
            ],
          },
        ],
      },
    });

    expect(inlineResponse.statusCode).toBe(200);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/v1/messages');
  });

  it('prefers native /v1/responses for claude-family /v1/responses requests that opt into reasoning without injecting a generic default include', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_reasoning_2',
      object: 'response',
      model: 'upstream-gpt',
      output_text: 'hello from responses upstream',
      output: [
        {
          id: 'msg_reasoning_2',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hello from responses upstream' }],
        },
      ],
      status: 'completed',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
        reasoning: {
          effort: 'high',
          summary: 'auto',
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');
    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.include).toBeUndefined();
  });

  it('keeps generic claude-family /v1/responses requests on the default messages-first order when codex headers are absent', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_default_messages_first',
      type: 'message',
      model: 'upstream-gpt',
      content: [{ type: 'text', text: 'messages endpoint selected by default' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
  });

  it('defaults encrypted reasoning include and prefers native /v1/responses for claude-family codex-surface requests even without reasoning config', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_reasoning_default',
      object: 'response',
      model: 'upstream-gpt',
      output_text: 'hello from responses upstream',
      output: [
        {
          id: 'msg_reasoning_default',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hello from responses upstream' }],
        },
      ],
      status: 'completed',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'openai-beta': 'responses-2025-03-11',
        'x-stainless-lang': 'typescript',
        originator: 'codex_cli_rs',
      },
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');
    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.include).toEqual(['reasoning.encrypted_content']);
  });

  it('keeps explicit empty include on claude-family codex-surface responses requests and stays on the default messages-first order', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_explicit_empty_include',
      type: 'message',
      model: 'upstream-gpt',
      content: [{ type: 'text', text: 'messages endpoint selected because include stayed empty' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'openai-beta': 'responses-2025-03-11',
        'x-stainless-lang': 'typescript',
        originator: 'codex_cli_rs',
      },
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
        reasoning: {
          effort: 'high',
          summary: 'auto',
        },
        include: [],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
  });

  it('keeps explicit custom include on claude-family codex-surface responses requests and stays on the default messages-first order', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_explicit_custom_include',
      type: 'message',
      model: 'upstream-gpt',
      content: [{ type: 'text', text: 'messages endpoint selected because custom include stayed explicit' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'openai-beta': 'responses-2025-03-11',
        'x-stainless-lang': 'typescript',
        originator: 'codex_cli_rs',
      },
      payload: {
        model: 'claude-haiku-4-5-20251001',
        input: 'hello',
        reasoning: {
          effort: 'high',
          summary: 'auto',
        },
        include: ['message.input_image.image_url'],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
  });

  it('routes claude-family models to /v1/messages on openai platform (site profile no longer forces responses)', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'claude-opus-4-6',
          supportedEndpointTypes: ['/v1/chat/completions', 'openai'],
        },
      ],
      groupRatio: {},
    });

    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: {
        name: 'openai-site',
        url: 'https://api.openai.com',
        platform: 'openai',
        // 旧 preferResponses 档案已失效：协议面只跟模型家族走。
        protocolProfile: JSON.stringify({ preferResponses: true }),
      },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-openai',
      actualModel: 'claude-opus-4-6',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_openai_platform_claude',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-6',
      content: [{ type: 'text', text: 'messages endpoint selected' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 6, output_tokens: 2 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-opus-4-6',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
  });

  it('falls back from /v1/messages to /v1/chat/completions on openai platform when messages endpoint is unavailable', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: {
        name: 'openai-site',
        url: 'https://api.openai.com',
        platform: 'openai',
        protocolProfile: JSON.stringify({ preferResponses: true }),
      },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-openai',
      actualModel: 'claude-opus-4-6',
    });

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'Not Found', type: 'not_found_error' },
      }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl_openai_fallback_chat',
        object: 'chat.completion',
        created: 1_700_000_000,
        model: 'claude-opus-4-6',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'fallback to chat completed' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-opus-4-6',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl] = fetchMock.mock.calls[1] as [string, any];
    expect(firstUrl).toContain('/v1/messages');
    expect(secondUrl).toContain('/v1/chat/completions');
  });

  it('stops after the first failed protocol when cross protocol fallback is disabled', async () => {
    (config as any).disableCrossProtocolFallback = true;
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://generic.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-generic',
      actualModel: 'claude-haiku-4-5-20251001',
    });

    fetchMock.mockResolvedValueOnce(new Response(
      '<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>Cloudflare</body></html>',
      {
        status: 502,
        headers: { 'content-type': 'text/html; charset=UTF-8' },
      },
    ));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(firstUrl).toContain('/v1/messages');
    const body = response.json();
    expect(body?.error?.message).toContain('/v1/messages');
  });

  it('keeps messages-first semantics for claude-family models on generic upstreams', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'generic-site', url: 'https://generic.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-generic',
      actualModel: 'claude-haiku-4-5-20251001',
    });

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'This group does not allow /v1/messages dispatch', type: 'forbidden' },
      }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'Unsupported legacy protocol: /v1/chat/completions is not supported. Please use /v1/responses.',
          type: 'upstream_error',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'resp_claude_generic_messages_first',
        object: 'response',
        model: 'claude-haiku-4-5-20251001',
        status: 'completed',
        output_text: 'ok via responses after preserving messages-first order',
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [firstUrl] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl] = fetchMock.mock.calls[1] as [string, any];
    const [thirdUrl] = fetchMock.mock.calls[2] as [string, any];
    expect(firstUrl).toContain('/v1/messages');
    expect(secondUrl).toContain('/v1/chat/completions');
    expect(thirdUrl).toContain('/v1/responses');
    expect(response.json()?.choices?.[0]?.message?.content).toContain('ok via responses');
  });

  it('forces openai platform to use /v1/responses for claude downstream requests', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: {
        name: 'openai-site',
        url: 'https://api.openai.com',
        platform: 'openai',
        protocolProfile: JSON.stringify({ preferResponses: true }),
      },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-openai',
      actualModel: 'gpt-4o-mini',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp-openai-for-claude-downstream',
      object: 'response',
      model: 'gpt-4o-mini',
      status: 'completed',
      output: [{
        id: 'msg-openai-for-claude-downstream',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'openai endpoint selected' }],
      }],
      usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'gpt-4o-mini',
        max_tokens: 128,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');
    expect(targetUrl).not.toContain('/v1/messages');
  });

  it('preserves claude tool_use/tool_result when claude downstream is routed to openai responses endpoint', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: {
        name: 'openai-site',
        url: 'https://api.openai.com',
        platform: 'openai',
        protocolProfile: JSON.stringify({ preferResponses: true }),
      },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-openai',
      actualModel: 'gpt-4o-mini',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp-openai-tools',
      object: 'response',
      model: 'gpt-4o-mini',
      status: 'completed',
      output: [{
        id: 'msg-openai-tools',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'tool payload received' }],
      }],
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'gpt-4o-mini',
        max_tokens: 256,
        messages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_abc',
                name: 'Glob',
                input: { pattern: 'README*' },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_abc',
                content: [{ type: 'text', text: '{\"matches\":1}' }],
              },
              {
                type: 'text',
                text: 'continue',
              },
            ],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    const forwardedBody = JSON.parse(options.body);
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/v1/responses');
    const forwardedInput = Array.isArray(forwardedBody.input) ? forwardedBody.input : [];

    const functionCall = forwardedInput.find((item: any) => item?.type === 'function_call');
    expect(functionCall).toBeTruthy();
    expect(functionCall.call_id).toBe('toolu_abc');
    expect(functionCall.name).toBe('Glob');
    expect(String(functionCall.arguments || '')).toContain('README*');

    const toolOutput = forwardedInput.find((item: any) => item?.type === 'function_call_output');
    expect(toolOutput).toBeTruthy();
    expect(toolOutput.call_id).toBe('toolu_abc');
    expect(String(toolOutput.output || '')).toContain('matches');
  });

  it('maps claude tool config and thinking budget before routing claude downstream requests to openai responses endpoint', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: {
        name: 'openai-site',
        url: 'https://api.openai.com',
        platform: 'openai',
        protocolProfile: JSON.stringify({ preferResponses: true }),
      },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-openai',
      actualModel: 'gpt-4o-mini',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp-openai-config-mapped',
      object: 'response',
      model: 'gpt-4o-mini',
      status: 'completed',
      output: [{
        id: 'msg-openai-config-mapped',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'tool config mapped' }],
      }],
      usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'gpt-4o-mini',
        max_tokens: 256,
        metadata: { user_id: 'user-1' },
        thinking: { type: 'enabled', budget_tokens: 1024 },
        tools: [{
          name: 'Glob',
          description: 'Search files',
          input_schema: {
            type: 'object',
            properties: {
              pattern: { type: 'string' },
            },
            required: ['pattern'],
          },
        }],
        tool_choice: {
          type: 'tool',
          name: 'Glob',
        },
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    const forwardedBody = JSON.parse(options.body);
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/v1/responses');
    expect(forwardedBody.metadata).toEqual({ user_id: 'user-1' });
    expect(forwardedBody.reasoning).toEqual({
      budget_tokens: 1024,
    });
    expect(forwardedBody.tools).toEqual([{
      type: 'function',
      name: 'Glob',
      description: 'Search files',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
        },
        required: ['pattern'],
      },
    }]);
    expect(forwardedBody.tool_choice).toEqual({
      type: 'function',
      name: 'Glob',
    });
  });

  it('forces claude platform to use /v1/messages with x-api-key auth for openai downstream requests', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'claude-site', url: 'https://api.anthropic.com', platform: 'claude' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-claude',
      actualModel: 'claude-sonnet-4-5-20250929',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_claude_upstream',
      type: 'message',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'claude endpoint selected' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-sonnet-4-5-20250929',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
    expect(options.headers['x-api-key']).toBe('sk-claude');
    expect(options.headers['anthropic-version']).toBeTruthy();
    expect(options.headers.Authorization).toBeUndefined();
  });

  it('preserves openai tool context when /v1/chat/completions is routed to /v1/messages upstream', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'claude-site', url: 'https://api.anthropic.com', platform: 'claude' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-claude',
      actualModel: 'claude-sonnet-4-5-20250929',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_claude_tool_context',
      type: 'message',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-sonnet-4-5-20250929',
        stream: false,
        tools: [{
          type: 'function',
          function: {
            name: 'Glob',
            description: 'Search files',
            parameters: {
              type: 'object',
              properties: {
                pattern: { type: 'string' },
              },
              required: ['pattern'],
            },
          },
        }],
        tool_choice: {
          type: 'function',
          function: {
            name: 'Glob',
          },
        },
        messages: [
          {
            role: 'assistant',
            tool_calls: [{
              id: 'call_abc',
              type: 'function',
              function: {
                name: 'Glob',
                arguments: '{"pattern":"README*"}',
              },
            }],
          },
          {
            role: 'tool',
            tool_call_id: 'call_abc',
            content: '{"matches":1}',
          },
          {
            role: 'user',
            content: 'continue',
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    const forwardedBody = JSON.parse(options.body);
    expect(Array.isArray(forwardedBody.messages)).toBe(true);

    const assistantMessage = forwardedBody.messages.find((item: any) => item?.role === 'assistant');
    expect(Array.isArray(assistantMessage?.content)).toBe(true);
    expect(assistantMessage.content.some((part: any) => part?.type === 'tool_use')).toBe(true);

    const userToolResultMessage = forwardedBody.messages.find((item: any) =>
      item?.role === 'user'
      && Array.isArray(item?.content)
      && item.content.some((part: any) => part?.type === 'tool_result'),
    );
    expect(userToolResultMessage).toBeTruthy();
    expect(userToolResultMessage.content[0].tool_use_id).toBe('call_abc');

    expect(forwardedBody.tools?.[0]?.name).toBe('Glob');
    expect(forwardedBody.tools?.[0]?.input_schema?.properties?.pattern?.type).toBe('string');
    expect(forwardedBody.tool_choice).toEqual({ type: 'tool', name: 'Glob' });
  });

  it('groups consecutive tool messages into one anthropic user turn when routing /v1/chat/completions to /v1/messages', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'claude-site', url: 'https://api.anthropic.com', platform: 'claude' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-claude',
      actualModel: 'claude-sonnet-4-5-20250929',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_claude_grouped_tool_results',
      type: 'message',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-sonnet-4-5-20250929',
        stream: false,
        messages: [
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_one',
                type: 'function',
                function: { name: 'Glob', arguments: '{"pattern":"README*"}' },
              },
              {
                id: 'call_two',
                type: 'function',
                function: { name: 'Read', arguments: '{"file":"README.md"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_one', content: '{"matches":["README.md"]}' },
          { role: 'tool', tool_call_id: 'call_two', content: '{"content":"hello"}' },
          { role: 'user', content: 'continue' },
        ],
      },
    });

    expect(response.statusCode).toBe(200);

    const [_targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    const forwardedBody = JSON.parse(options.body);
    expect(Array.isArray(forwardedBody.messages)).toBe(true);

    const userMessages = forwardedBody.messages.filter((item: any) => item?.role === 'user');
    expect(userMessages.length).toBe(1);
    expect(Array.isArray(userMessages[0]?.content)).toBe(true);
    expect(userMessages[0].content.filter((part: any) => part?.type === 'tool_result').length).toBe(2);
    expect(userMessages[0].content.some((part: any) => part?.type === 'tool_result' && part?.tool_use_id === 'call_one')).toBe(true);
    expect(userMessages[0].content.some((part: any) => part?.type === 'tool_result' && part?.tool_use_id === 'call_two')).toBe(true);
    expect(userMessages[0].content.some((part: any) => part?.type === 'text' && part?.text === 'continue')).toBe(true);
  });

  it('converts /v1/responses function_call SSE to OpenAI tool_calls on /v1/chat/completions', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/responses'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_123","model":"upstream-gpt","created_at":1706000000,"status":"in_progress","output":[]}}\n\n'));
        controller.enqueue(encoder.encode('event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_abc","name":"Glob"}}\n\n'));
        controller.enqueue(encoder.encode('event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"call_id":"call_abc","delta":"{\\"pattern\\":\\"README*\\"}"}\n\n'));
        controller.enqueue(encoder.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_123","model":"upstream-gpt","status":"completed","usage":{"input_tokens":5,"output_tokens":3,"total_tokens":8}}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: true,
        messages: [{ role: 'user', content: 'find readme' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"tool_calls"');
    expect(response.body).toContain('"id":"call_abc"');
    expect(response.body).toContain('"name":"Glob"');
    expect(response.body).toContain('\\"pattern\\":\\"README*\\"');
  });

  it('uses response.function_call_arguments.done when upstream omits delta on /v1/chat/completions', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/responses'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_done_only","model":"upstream-gpt","created_at":1706000000,"status":"in_progress","output":[]}}\n\n'));
        controller.enqueue(encoder.encode('event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_done_only","name":"Glob"}}\n\n'));
        controller.enqueue(encoder.encode('event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","output_index":0,"call_id":"call_done_only","arguments":"{\\"pattern\\":\\"README*\\"}"}\n\n'));
        controller.enqueue(encoder.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_done_only","model":"upstream-gpt","status":"completed","usage":{"input_tokens":5,"output_tokens":3,"total_tokens":8}}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: true,
        messages: [{ role: 'user', content: 'find readme' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"tool_calls"');
    expect(response.body).toContain('"id":"call_done_only"');
    expect(response.body).toContain('"name":"Glob"');
    expect(response.body).toContain('\\"pattern\\":\\"README*\\"');
  });

  it('does not duplicate tool arguments when upstream sends both delta and done on /v1/chat/completions', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/responses'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_delta_done","model":"upstream-gpt","created_at":1706000000,"status":"in_progress","output":[]}}\n\n'));
        controller.enqueue(encoder.encode('event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_delta_done","name":"Glob"}}\n\n'));
        controller.enqueue(encoder.encode('event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"call_id":"call_delta_done","delta":"{\\"pattern\\":\\"README*\\"}"}\n\n'));
        controller.enqueue(encoder.encode('event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","output_index":0,"call_id":"call_delta_done","arguments":"{\\"pattern\\":\\"README*\\"}"}\n\n'));
        controller.enqueue(encoder.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_delta_done","model":"upstream-gpt","status":"completed","usage":{"input_tokens":5,"output_tokens":3,"total_tokens":8}}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: true,
        messages: [{ role: 'user', content: 'find readme' }],
      },
    });

    expect(response.statusCode).toBe(200);
    const matches = response.body.match(/\\"pattern\\":\\"README\*\\"/g) || [];
    expect(matches.length).toBe(1);
  });

  it('emits finish_reason stop when /v1/chat/completions receives response.failed from /v1/responses upstream', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/responses'],
        },
      ],
      groupRatio: {},
    });

    const encoder = new TextEncoder();
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_fail_1","model":"upstream-gpt","created_at":1706000000,"status":"in_progress","output":[]}}\n\n'));
        controller.enqueue(encoder.encode('event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_fail_1","model":"upstream-gpt","status":"failed","error":{"message":"tool execution failed"}}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(new Response(upstreamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: true,
        messages: [{ role: 'user', content: 'find readme' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"finish_reason":"stop"');
    expect(response.body).toContain('[DONE]');
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).toHaveBeenCalledTimes(1);
  });

  it('preserves non-stream function_call output when /v1/chat/completions falls back to /v1/responses', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/responses'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_tool_nonstream',
      object: 'response',
      model: 'upstream-gpt',
      status: 'completed',
      output: [{
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_abc',
        name: 'Glob',
        arguments: '{"pattern":"README*"}',
      }],
      output_text: '',
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: false,
        messages: [{ role: 'user', content: 'find readme' }],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body?.choices?.[0]?.message?.tool_calls?.[0]?.id).toBe('call_abc');
    expect(body?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name).toBe('Glob');
    expect(body?.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments).toContain('README*');
    expect(body?.choices?.[0]?.finish_reason).toBe('tool_calls');
  });

  it('preserves openai tool context when /v1/chat/completions is routed to /v1/responses upstream', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/responses'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_tool_forward',
      object: 'response',
      model: 'upstream-gpt',
      status: 'completed',
      output: [],
      output_text: 'ok',
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: false,
        tools: [{
          type: 'function',
          function: {
            name: 'Glob',
            parameters: {
              type: 'object',
              properties: { pattern: { type: 'string' } },
              required: ['pattern'],
            },
          },
        }],
        tool_choice: {
          type: 'function',
          function: { name: 'Glob' },
        },
        messages: [
          {
            role: 'assistant',
            tool_calls: [{
              id: 'call_abc',
              type: 'function',
              function: {
                name: 'Glob',
                arguments: '{"pattern":"README*"}',
              },
            }],
          },
          {
            role: 'tool',
            tool_call_id: 'call_abc',
            content: '{"matches":1}',
          },
          {
            role: 'user',
            content: 'continue',
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);

    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');

    const forwardedBody = JSON.parse(options.body);
    expect(Array.isArray(forwardedBody.input)).toBe(true);
    expect(forwardedBody.input.some((item: any) => item?.type === 'function_call')).toBe(true);
    expect(forwardedBody.input.some((item: any) => item?.type === 'function_call_output')).toBe(true);
    expect(forwardedBody.tools?.[0]?.name).toBe('Glob');
    expect(forwardedBody.tool_choice).toEqual({ type: 'function', name: 'Glob' });
  });

  it('forwards legacy functions/function_call when /v1/chat/completions is routed to /v1/responses upstream', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/responses'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_legacy_chat',
      object: 'response',
      model: 'upstream-gpt',
      status: 'completed',
      output: [],
      output_text: 'ok',
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: false,
        functions: [{
          name: 'legacy_lookup',
          parameters: { type: 'object' },
        }],
        function_call: { name: 'legacy_lookup' },
        messages: [
          {
            role: 'function',
            name: 'legacy_lookup',
            content: '{"ok":true}',
          },
          {
            role: 'user',
            content: 'continue',
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);

    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/responses');
    const forwardedBody = JSON.parse(options.body);
    expect(forwardedBody.tools).toEqual([
      { type: 'function', name: 'legacy_lookup', parameters: { type: 'object' } },
    ]);
    expect(forwardedBody.tool_choice).toEqual({ type: 'function', name: 'legacy_lookup' });
    expect(forwardedBody.input).toContainEqual({
      type: 'function_call_output',
      call_id: 'legacy_lookup',
      output: '{"ok":true}',
    });
  });

  it('returns synthetic Anthropic web_search server tool results without adding a new search dependency', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      object: 'search.result',
      data: [{ title: 'Metapi', url: 'https://example.com/metapi' }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        stream: false,
        tools: [{ type: 'web_search_20250305', max_uses: 2 }],
        messages: [{ role: 'user', content: 'metapi protocol compatibility' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(selectChannelMock).toHaveBeenCalledWith('__search', expect.anything());
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toBe('https://upstream.example.com/v1/search');
    expect(JSON.parse(options.body)).toMatchObject({
      query: 'metapi protocol compatibility',
      max_results: 2,
    });

    const body = response.json();
    expect(body.content?.[0]).toMatchObject({
      type: 'server_tool_use',
      name: 'web_search',
    });
    expect(body.content?.[1]).toMatchObject({
      type: 'web_search_tool_result',
    });
  });

  it('streams synthetic Anthropic web_search server tool results over SSE', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      object: 'search.result',
      data: [{ title: 'Metapi SSE' }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-opus-4-6',
        max_tokens: 256,
        stream: true,
        tools: [{ type: 'web_search_20250305' }],
        messages: [{ role: 'user', content: 'metapi sse search' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('"type":"server_tool_use"');
    expect(response.body).toContain('"type":"web_search_tool_result"');
    expect(response.body).toContain('message_stop');
  });

  it('returns synthetic Responses web_search results without touching completions upstreams', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      object: 'search.result',
      data: [{ title: 'Metapi Responses', url: 'https://example.com/responses' }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'gpt-4.1',
        stream: false,
        tools: [{ type: 'web_search', name: 'web_search', max_results: 3 }],
        input: 'metapi responses web search',
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(selectChannelMock).toHaveBeenCalledWith('__search', expect.anything());
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toBe('https://upstream.example.com/v1/search');
    expect(JSON.parse(options.body)).toMatchObject({
      query: 'metapi responses web search',
      max_results: 3,
    });

    const body = response.json();
    expect(body.object).toBe('response');
    expect(body.output_text).toContain('Metapi Responses');
    expect(body.output?.[0]).toMatchObject({
      type: 'web_search_call',
      status: 'completed',
      action: {
        type: 'search',
        query: 'metapi responses web search',
      },
    });
    expect(body.output?.[1]?.content?.[0]?.text).toContain('Metapi Responses');
  });

  it('routes gemini platform to OpenAI-compatible upstream endpoint path', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'gemini-site', url: 'https://generativelanguage.googleapis.com', platform: 'gemini' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'gemini-key',
      actualModel: 'gemini-2.5-flash',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'chatcmpl-gemini-openai-compat',
      object: 'chat.completion',
      created: 1_706_000_004,
      model: 'gemini-2.5-flash',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'gemini endpoint selected' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gemini-2.5-flash',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1beta/openai/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer gemini-key');
  });

  it('chooses /v1/messages upstream when catalog indicates messages-only endpoint support', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['/v1/messages'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_100',
      type: 'message',
      model: 'upstream-gpt',
      content: [{ type: 'text', text: 'hello from messages only' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body?.choices?.[0]?.message?.content).toContain('hello from messages only');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
  });

  it('prefers Messages endpoint for claude-family models when catalog uses generic openai/anthropic labels', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['anthropic', 'openai'],
        },
      ],
      groupRatio: {},
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'msg-claude-first',
      type: 'message',
      model: 'upstream-gpt',
      content: [{ type: 'text', text: 'hello from messages endpoint' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'claude-haiku-4-5-20251001',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body?.choices?.[0]?.message?.content).toContain('hello from messages endpoint');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl] = fetchMock.mock.calls[0] as [string, any];
    expect(targetUrl).toContain('/v1/messages');
  });

  it('does not switch GPT to chat for an opaque 400 even with a generic openai catalog', async () => {
    fetchModelPricingCatalogMock.mockResolvedValue({
      models: [
        {
          modelName: 'upstream-gpt',
          supportedEndpointTypes: ['openai'],
        },
      ],
      groupRatio: {},
    });

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'openai_error',
          type: 'bad_response_status_code',
          code: 'bad_response_status_code',
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl_fallback_chat',
        object: 'chat.completion',
        created: 1_700_000_000,
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'fallback to chat from openai-only catalog' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('openai_error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/v1/responses');
  });

  it('retries the SAME channel with a downgraded effort instead of failing over on an effort rejection', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'kapi-like', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'level "max" not supported, valid levels: low, medium, high',
          type: 'invalid_request_error',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-effort-ok',
        object: 'chat.completion',
        created: 1_706_000_000,
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok after effort downgrade' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        reasoning_effort: 'max',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('ok after effort downgrade');
    // Both upstream attempts hit the SAME channel/site (single selectChannel
    // return value served both), and the in-place retry carried the ceiling
    // parsed from the valid-levels rejection, not the next rung down.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    expect(JSON.parse(firstOptions.body).reasoning.effort).toBe('max');
    expect(JSON.parse(secondOptions.body).reasoning.effort).toBe('high');
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/responses');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/v1/responses');
    // An effort rejection is a request-shape verdict, not a channel-health
    // signal: no failure marks, no cooldowns, no failover bookkeeping.
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('retries the SAME channel WITHOUT the effort field when the upstream rejects `none`', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'kapi-like', url: 'https://upstream.example.com', platform: 'new-api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'upstream-gpt',
    });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'This model does not support `reasoning_effort` value `none`.',
          type: 'invalid_request_error',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-none-stripped',
        object: 'chat.completion',
        created: 1_706_000_000,
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok without the effort field' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        reasoning_effort: 'none',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('ok without the effort field');
    // Both attempts hit the SAME channel/site: the first carried the client's
    // `none`, the in-place retry went out with no effort field at all.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    expect(JSON.parse(firstOptions.body).reasoning.effort).toBe('none');
    expect(JSON.parse(secondOptions.body).reasoning).toBeUndefined();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/v1/responses');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/v1/responses');
    // Request-shape verdict: no failure marks, no cooldowns, no failover.
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('retries the SAME channel on /v1/responses when the relay rejects `none` with the newer wording', async () => {
    // Production shape: a Codex-only relay answers the responses face with
    // "Unsupported value: 'none' is not supported ... Supported values are: ..."
    // — no "effort" in the text. The verdict is about the body, so the retry
    // must stay on the same channel AND the same face; falling back to
    // /v1/chat/completions gets a 403 from the same relay.
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { name: 'codex-only', url: 'https://upstream.example.com', platform: 'sub2api' },
      account: { id: 33, username: 'demo-user' },
      tokenName: 'default',
      tokenValue: 'sk-demo',
      actualModel: 'gpt-6-astra',
    });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: "Unsupported value: 'none' is not supported with the 'gpt-6-astra' model. Supported values are: 'low', 'medium', 'high', 'xhigh', 'max'.",
          type: 'invalid_request_error',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-none-wording-ok',
        object: 'chat.completion',
        created: 1_706_000_000,
        model: 'gpt-6-astra',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok after the none field was dropped' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-6-astra',
        reasoning_effort: 'none',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('ok after the none field was dropped');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [secondUrl, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    // Same face both times — never the chat face.
    expect(firstUrl).toContain('/v1/responses');
    expect(secondUrl).toContain('/v1/responses');
    expect(JSON.parse(firstOptions.body).reasoning.effort).toBe('none');
    expect(JSON.parse(secondOptions.body).reasoning).toBeUndefined();
    // Request-shape verdict: no failure marks, no cooldowns, no failover.
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it.each([
    ['/v1/chat/completions', 'gpt-6-astra', '/v1/responses'],
    ['/v1/messages', 'claude-opus-4-6', '/v1/messages'],
    ['/v1/responses', 'gpt-6-astra', '/v1/responses'],
  ])('corrects none in place through %s for %s', async (downstreamPath, model, upstreamPath) => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { id: 98, name: 'fixture-relay', url: 'https://upstream.example.com', platform: 'sub2api' },
      account: { id: 33, username: 'fixture-user' }, tokenValue: 'sk-test', actualModel: model,
    });
    const error = { error: { message: `Unsupported value: 'none' is not supported with the '${model}' model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.`, type: 'invalid_request_error' } };
    const payload = downstreamPath === '/v1/responses'
      ? { model, input: 'inspect this fixture', reasoning: { effort: 'none' }, stream: false }
      : { model, messages: [{ role: 'user', content: 'inspect this fixture' }], max_tokens: 128, reasoning_effort: 'none', stream: false };
    const success = upstreamPath === '/v1/messages'
      ? { id: 'msg-fixture', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'fixture accepted' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 3 } }
      : { id: 'resp-fixture', object: 'response', status: 'completed', model, output: [{ id: 'msg-fixture', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixture accepted' }] }], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(error), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(success), { status: 200, headers: { 'content-type': 'application/json' } }));
    const response = await app.inject({ method: 'POST', url: downstreamPath, payload });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('fixture accepted');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(selectChannelMock).toHaveBeenCalledTimes(1);
    expect(selectNextChannelMock).not.toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) expect(String(url)).toContain(upstreamPath);
    const retryBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(retryBody.reasoning_effort).toBeUndefined();
    expect(retryBody.reasoning?.effort).toBeUndefined();
    expect(retryBody.output_config?.effort).toBeUndefined();
  });

  it('continues without thinking when the relay demands the prior reasoning back', async () => {
    selectChannelMock.mockReturnValue({
      channel: { id: 11, routeId: 22 },
      site: { id: 259, name: 'fixture-relay', url: 'https://upstream.example.com', platform: 'sub2api' },
      account: { id: 270, username: 'fixture-user' },
      tokenName: 'default', tokenValue: 'sk-test', actualModel: 'deepseek-v4.1-flash',
    });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'The `reasoning_text` in the thinking mode must be passed back to the API. (request_id: fixture)', type: 'invalid_request_error' },
      }), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-think-off', object: 'chat.completion', created: 1_706_000_000, model: 'deepseek-v4.1-flash',
        choices: [{ index: 0, message: { role: 'assistant', content: 'continued without thinking' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'deepseek-v4.1-flash',
        reasoning_effort: 'max',
        thinking: { type: 'enabled', budget_tokens: 2048 },
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'prior answer' },
          { role: 'user', content: 'continue' },
        ],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain('continued without thinking');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(selectChannelMock).toHaveBeenCalledTimes(1);
    expect(selectNextChannelMock).not.toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) expect(String(url)).toContain('/v1/chat/completions');
    const retryBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(retryBody.reasoning_effort).toBeUndefined();
    expect(retryBody.thinking).toEqual({ type: 'disabled' });
  });

  it('returns persistent effort rejection after one same-protocol retry', async () => {
    selectChannelMock
      .mockReturnValueOnce({
        channel: { id: 11, routeId: 22 },
        site: { name: 'floor-site', url: 'https://upstream.example.com', platform: 'new-api' },
        account: { id: 33, username: 'demo-user' },
        tokenName: 'default',
        tokenValue: 'sk-demo',
        actualModel: 'upstream-gpt',
      })
      .mockReturnValueOnce({
        channel: { id: 12, routeId: 22 },
        site: { name: 'other-site', url: 'https://fallback.example.com', platform: 'new-api' },
        account: { id: 34, username: 'demo-user-2' },
        tokenName: 'default',
        tokenValue: 'sk-demo-2',
        actualModel: 'upstream-gpt',
      });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'level "low" not supported, valid levels: medium, high',
          type: 'invalid_request_error',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: {
          message: 'unknown effort',
          type: 'invalid_request_error',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'chatcmpl-failover-ok',
        object: 'chat.completion',
        created: 1_706_000_000,
        model: 'upstream-gpt',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'ok from failover channel' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'gpt-4o-mini',
        reasoning_effort: 'low',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(response.statusCode, response.body).toBe(400);
    expect(response.body).toContain('unknown effort');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(selectChannelMock).toHaveBeenCalledTimes(1);
    for (const [url] of fetchMock.mock.calls) expect(String(url)).toContain('/v1/responses');
    const [, firstOptions] = fetchMock.mock.calls[0] as [string, any];
    const [, secondOptions] = fetchMock.mock.calls[1] as [string, any];
    expect(JSON.parse(firstOptions.body).reasoning.effort).toBe('low');
    expect(JSON.parse(secondOptions.body).reasoning.effort).toBe('minimal');
  });

  it.each([
    ['/v1/chat/completions', { messages: [{ role: 'user', content: 'collect this response' }] }],
    ['/v1/messages', { max_tokens: 128, messages: [{ role: 'user', content: 'collect this response' }] }],
    ['/v1/responses', { input: 'collect this response' }],
  ])('guards SSE terminal collection through the %s surface', async (url, body) => {
    const originalTimeout = config.proxyFirstByteTimeoutSec;
    const originalAttempts = config.proxyMaxChannelAttempts;
    config.proxyFirstByteTimeoutSec = 0.03;
    config.proxyMaxChannelAttempts = 1;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    fetchMock.mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {"type":"response.created","response":{"output":[]}}\n\n'));
      },
      cancel,
    }), { headers: { 'content-type': 'text/event-stream' } }));
    // Bound the old, unguarded path without cancelling it: that path closes
    // normally and exposes a missing cancel/timeout assertion, not a hang.
    const fixtureDeadline = setTimeout(() => {
      if (!cancel.mock.calls.length) streamController.close();
    }, 200);
    try {
      const response = await app.inject({ method: 'POST', url, payload: { model: 'gpt-4o-mini', ...body } });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(response.statusCode, response.body).toBe(502);
      expect(response.body).toContain('response body idle timeout');
    } finally {
      clearTimeout(fixtureDeadline);
      config.proxyFirstByteTimeoutSec = originalTimeout;
      config.proxyMaxChannelAttempts = originalAttempts;
    }
  });

  it('replies 502 through the loop-guard failsafe instead of dropping the request silently', async () => {
    const originalAttempts = config.proxyMaxChannelAttempts;
    config.proxyMaxChannelAttempts = 30;
    const controller = new AbortController();
    const replyDeadline = setTimeout(() => controller.abort(), 500);
    try {
      const selected = {
        channel: { id: 11, routeId: 22 },
        site: { name: 'demo-site', url: 'https://upstream.example.com' },
        account: { id: 33, username: 'demo-user' },
        tokenName: 'default',
        tokenValue: 'sk-demo',
        actualModel: 'upstream-gpt',
      };
      // Keep supplying candidates so the safety cap, not empty selection or
      // the low-value streak stop, owns termination. Rate limiting is retryable
      // but is not one of the low-value failure classes.
      selectChannelMock.mockReturnValue(selected);
      selectNextChannelMock.mockReturnValue(selected);
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({
        error: { message: 'rate limit exceeded', type: 'rate_limit_error' },
      }), { status: 429, headers: { 'content-type': 'application/json' } }));

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        signal: controller.signal,
        payload: {
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'hi' }],
        },
      }).catch(() => ({ statusCode: 0, body: 'Request left without a reply at the safety cap' }));

      expect(selectChannelMock.mock.calls.length + selectNextChannelMock.mock.calls.length).toBe(16);
      expect(response.statusCode, response.body).toBe(502);
      expect(response.body).toContain('safety cap');
      expect(reportProxyAllFailedMock).toHaveBeenCalledWith(expect.objectContaining({
        reason: 'Attempt loop exceeded the safety cap',
        outcome: 'request_failed',
      }));
    } finally {
      clearTimeout(replyDeadline);
      config.proxyMaxChannelAttempts = originalAttempts;
    }
  });

});
