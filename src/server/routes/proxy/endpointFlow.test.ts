import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetch } from 'undici';
import type { BuiltEndpointRequest } from './endpointFlow.js';

vi.mock('undici', async () => {
  const actual = await vi.importActual<typeof import('undici')>('undici');
  return {
    ...actual,
    fetch: vi.fn(),
  };
});

vi.mock('../../services/siteProxy.js', () => ({
  withSiteProxyRequestInit: async (_targetUrl: string, init: RequestInit) => init,
}));

const fetchMock = vi.mocked(fetch);

function requestFor(path: string): BuiltEndpointRequest {
  return {
    endpoint: 'responses',
    path,
    headers: { 'content-type': 'application/json' },
    body: { model: 'gpt-5.2', input: 'hello' },
  };
}

function toUndiciResponse(response: Response): Awaited<ReturnType<typeof fetch>> {
  return response as unknown as Awaited<ReturnType<typeof fetch>>;
}

describe('executeEndpointFlow', () => {
  let executeEndpointFlow: (input: any) => Promise<any>;

  beforeEach(async () => {
    if (!executeEndpointFlow) {
      ({ executeEndpointFlow } = await import('./endpointFlow.js'));
    }
  });

  beforeEach(() => {
    fetchMock.mockReset();
  });

  afterEach(() => vi.useRealTimers());

  it.each(['initial', 'recovered', 'in-place'] as const)('bounds the %s failure-body read without blocking endpoint fallback', async (phase) => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const stalled = toUndiciResponse(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode('{"error":'));
      },
      cancel,
    }), { status: 400, headers: { 'content-type': 'application/json' } }));
    const firstFailure = toUndiciResponse(new Response('{"error":{"message":"try compatibility recovery"}}', {
      status: 400, headers: { 'content-type': 'application/json' },
    }));
    fetchMock.mockResolvedValueOnce(phase === 'initial' ? stalled : firstFailure);
    if (phase === 'in-place') fetchMock.mockResolvedValueOnce(stalled);
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response('{"ok":true}')));
    const onAttemptFailure = vi.fn();
    const running = executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses', 'chat'],
      bodyReadOptions: { idleTimeoutMs: 30 },
      buildRequest: (endpoint: any) => ({ ...requestFor(endpoint === 'responses' ? '/v1/responses' : '/v1/chat/completions'), endpoint }),
      tryRecover: phase === 'recovered' ? async () => ({ upstream: stalled, upstreamPath: '/v1/responses' }) : undefined,
      shouldRetryInPlace: phase === 'in-place' ? () => true : undefined,
      shouldDowngrade: () => true,
      onAttemptFailure,
    });
    await vi.advanceTimersByTimeAsync(31);
    if (!cancel.mock.calls.length) streamController.close();
    const result = await running;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(result.upstreamPath).toBe('/v1/chat/completions');
  });

  it('stops dispatching endpoints when the caller aborts a failure-body read', async () => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        streamController = stream;
        stream.enqueue(new TextEncoder().encode('{"error":'));
      },
      cancel,
    }), { status: 400 })));
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response('{"ok":true}')));
    const running = executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses', 'chat'],
      bodyReadOptions: { signal: controller.signal },
      buildRequest: () => requestFor('/v1/responses'),
      shouldDowngrade: () => true,
    }).then(() => null, (error: Error) => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('downstream disconnected'));
    await vi.advanceTimersByTimeAsync(0);
    if (!cancel.mock.calls.length) streamController.close();
    const error = await running;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(error?.message).toBe('downstream disconnected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['responses', 'messages', 'chat'] as const)('does not let overrides restore rejected none on the %s retry', async (endpoint) => {
    const { isEffortRejectionRetryable, recoverForEffortRejection } = await import('../../proxy-core/surfaces/effortRecovery.js');
    const slots = endpoint === 'responses'
      ? { reasoning: { effort: 'none', summary: 'auto' } }
      : endpoint === 'messages' ? { output_config: { effort: 'none' } } : { reasoning_effort: 'none' };
    const source: Record<string, unknown> = { model: 'fixture-model', ...slots };
    const errorText = "Unsupported value: 'none' is not supported. Supported values are: 'low', 'medium', 'high'.";
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ error: { message: errorText } }), { status: 400 })))
      .mockResolvedValueOnce(toUndiciResponse(new Response('{"ok":true}')));
    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: [endpoint],
      paramOverride: JSON.stringify(slots),
      buildRequest: () => ({ ...requestFor('/v1/' + endpoint), endpoint, body: structuredClone(source) }),
      shouldRetryInPlace: (ctx: any) => isEffortRejectionRetryable(ctx.response.status, ctx.rawErrText),
      onAttemptFailure: (ctx: any) => recoverForEffortRejection({
        status: ctx.response.status, errText: ctx.rawErrText, siteId: 1, endpoint,
        bodies: [source], rejectedBody: ctx.request.body,
      }),
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(fetchMock.mock.calls[0][0]);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.reasoning?.effort).toBeUndefined();
    expect(body.output_config?.effort).toBeUndefined();
    if (endpoint === 'responses') expect(body.reasoning?.summary).toBe('auto');
  });

  it.each(['responses', 'messages', 'chat'] as const)('does not let overrides restore a rejected off-ladder sentinel on the %s retry', async (endpoint) => {
    const { isEffortRejectionRetryable, recoverForEffortRejection } = await import('../../proxy-core/surfaces/effortRecovery.js');
    const { readReasoningEffortFromBody } = await import('../../services/reasoningEffort.js');
    const slots = endpoint === 'responses'
      ? { reasoning: { effort: 'ultra', summary: 'auto' } }
      : endpoint === 'messages' ? { output_config: { effort: 'ultra' } } : { reasoning_effort: 'ultra' };
    const source: Record<string, unknown> = { model: 'fixture-model', ...slots };
    const errorText = 'Upstream returned HTTP 400: invalid request to model';
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ error: { message: errorText } }), { status: 400 })))
      .mockResolvedValueOnce(toUndiciResponse(new Response('{"ok":true}')));
    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: [endpoint],
      paramOverride: JSON.stringify(slots),
      buildRequest: () => ({ ...requestFor('/v1/' + endpoint), endpoint, body: structuredClone(source) }),
      shouldRetryInPlace: (ctx: any) => isEffortRejectionRetryable(
        ctx.response.status,
        ctx.rawErrText,
        readReasoningEffortFromBody(ctx.request.body),
      ),
      onAttemptFailure: (ctx: any) => recoverForEffortRejection({
        status: ctx.response.status, errText: ctx.rawErrText, siteId: 1, endpoint,
        bodies: [source], rejectedBody: ctx.request.body,
      }),
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(fetchMock.mock.calls[0][0]);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.reasoning?.effort).toBeUndefined();
    expect(body.output_config?.effort).toBeUndefined();
    if (endpoint === 'responses') expect(body.reasoning?.summary).toBe('auto');
  });

  it('returns the first successful upstream response', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => requestFor('/v1/responses'),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.upstreamPath).toBe('/v1/responses');
    }
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://example.com/v1/responses');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses the injected dispatchRequest hook instead of the default fetch path', async () => {
    const dispatchRequest = vi.fn(async () => toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => requestFor('/v1/responses'),
      dispatchRequest,
    });

    expect(result.ok).toBe(true);
    expect(dispatchRequest).toHaveBeenCalledTimes(1);
    expect((dispatchRequest.mock.calls[0] as any[])?.[1]).toBe('https://example.com/v1/responses');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('avoids duplicated /v1 when base url already ends with /v1', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await executeEndpointFlow({
      siteUrl: 'https://api.example.com/v1',
      endpointCandidates: ['chat'],
      buildRequest: () => ({ ...requestFor('/v1/chat/completions'), endpoint: 'chat' }),
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.com/v1/chat/completions');
  });

  it('avoids duplicated /v1 when base url already ends with /api/v1', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await executeEndpointFlow({
      siteUrl: 'https://openrouter.ai/api/v1',
      endpointCandidates: ['chat'],
      buildRequest: () => ({ ...requestFor('/v1/chat/completions'), endpoint: 'chat' }),
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  it('keeps url well-formed when base url includes query/hash', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await executeEndpointFlow({
      siteUrl: 'https://api.example.com/v1?foo=1#keep',
      endpointCandidates: ['chat'],
      buildRequest: () => ({ ...requestFor('/v1/chat/completions'), endpoint: 'chat' }),
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.com/v1/chat/completions?foo=1#keep');
  });

  it('downgrades to next endpoint when policy allows', async () => {
    fetchMock
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
        error: { message: 'unsupported endpoint', type: 'invalid_request_error' },
      }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })))
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })));

    const downgradedPaths: string[] = [];
    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses', 'chat'],
      buildRequest: (endpoint: any) => endpoint === 'responses'
        ? requestFor('/v1/responses')
        : { ...requestFor('/v1/chat/completions'), endpoint },
      shouldDowngrade: () => true,
      onDowngrade: (ctx: any) => {
        downgradedPaths.push(ctx.request.path);
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.upstreamPath).toBe('/v1/chat/completions');
    }
    expect(downgradedPaths).toEqual(['/v1/responses']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not downgrade to the next endpoint when cross protocol fallback is disabled', async () => {
    fetchMock
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
        error: { message: 'unsupported endpoint', type: 'invalid_request_error' },
      }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })))
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })));

    const onDowngrade = vi.fn();
    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses', 'chat'],
      buildRequest: (endpoint: any) => endpoint === 'responses'
        ? requestFor('/v1/responses')
        : { ...requestFor('/v1/chat/completions'), endpoint },
      shouldDowngrade: () => true,
      disableCrossProtocolFallback: true,
      onDowngrade,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.errText).toContain('/v1/responses');
    }
    expect(onDowngrade).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('emits attempt callbacks for failed and successful endpoint probes', async () => {
    fetchMock
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
        error: { message: 'unsupported endpoint', type: 'invalid_request_error' },
      }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })))
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })));

    const onAttemptFailure = vi.fn();
    const onAttemptSuccess = vi.fn();

    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses', 'chat'],
      buildRequest: (endpoint: any) => endpoint === 'responses'
        ? requestFor('/v1/responses')
        : { ...requestFor('/v1/chat/completions'), endpoint },
      shouldDowngrade: () => true,
      onAttemptFailure,
      onAttemptSuccess,
    });

    expect(result.ok).toBe(true);
    expect(onAttemptFailure).toHaveBeenCalledTimes(1);
    expect(onAttemptFailure.mock.calls[0]?.[0]?.request?.path).toBe('/v1/responses');
    expect(onAttemptSuccess).toHaveBeenCalledTimes(1);
    expect(onAttemptSuccess.mock.calls[0]?.[0]?.request?.path).toBe('/v1/chat/completions');
  });

  it('stops same-site endpoint fallback when the failure is classified as a site outage', async () => {
    fetchMock
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
        error: { message: 'Service temporarily unavailable', type: 'upstream_error' },
      }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })))
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })));

    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses', 'chat'],
      buildRequest: (endpoint: any) => endpoint === 'responses'
        ? requestFor('/v1/responses')
        : { ...requestFor('/v1/chat/completions'), endpoint },
      shouldAbortRemainingEndpoints: () => true,
      shouldDowngrade: () => true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(503);
      expect(result.errText).toContain('Service temporarily unavailable');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('accepts recovered response from tryRecover hook', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
      error: { message: 'upstream_error', type: 'upstream_error' },
    }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })));

    const recovered = toUndiciResponse(new Response(JSON.stringify({ ok: 'recovered' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => requestFor('/v1/responses'),
      tryRecover: async () => ({
        upstream: recovered,
        upstreamPath: '/v1/responses',
      }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.upstreamPath).toBe('/v1/responses');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses recovered request metadata for success callbacks', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
      error: { message: 'upstream_error', type: 'upstream_error' },
    }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })));

    const recovered = toUndiciResponse(new Response(JSON.stringify({ ok: 'recovered' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const onAttemptSuccess = vi.fn();

    await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => requestFor('/v1/responses'),
      tryRecover: async () => ({
        upstream: recovered,
        upstreamPath: '/v1/messages',
        request: { ...requestFor('/v1/messages'), endpoint: 'messages' },
      }),
      onAttemptSuccess,
    });

    expect(onAttemptSuccess).toHaveBeenCalledTimes(1);
    expect(onAttemptSuccess.mock.calls[0]?.[0]?.request?.path).toBe('/v1/messages');
    expect(onAttemptSuccess.mock.calls[0]?.[0]?.targetUrl).toBe('https://example.com/v1/messages');
  });

  it('does not let attempt hook failures change routing', async () => {
    fetchMock
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
        error: { message: 'unsupported endpoint', type: 'invalid_request_error' },
      }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })))
      .mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })));

    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses', 'chat'],
      buildRequest: (endpoint: any) => endpoint === 'responses'
        ? requestFor('/v1/responses')
        : { ...requestFor('/v1/chat/completions'), endpoint },
      shouldDowngrade: () => true,
      onAttemptFailure: async () => {
        throw new Error('failure hook should be ignored');
      },
      onAttemptSuccess: async () => {
        throw new Error('success hook should be ignored');
      },
    });

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses proxyUrl for the default fetch path when no dispatch hook is provided', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await executeEndpointFlow({
      siteUrl: 'https://example.com',
      proxyUrl: 'https://proxy.internal/base',
      endpointCandidates: ['responses'],
      buildRequest: () => requestFor('/v1/responses'),
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://proxy.internal/base/v1/responses');
  });
  it('normalizes proxyUrl with versioned base paths instead of duplicating path segments', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await executeEndpointFlow({
      siteUrl: 'https://example.com',
      proxyUrl: 'https://proxy.internal/api/v1?mode=relay#frag',
      endpointCandidates: ['responses'],
      buildRequest: () => requestFor('/v1/responses'),
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://proxy.internal/api/v1/responses?mode=relay#frag');
  });
  it('returns normalized final error when all endpoints fail', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(JSON.stringify({
      error: { message: 'upstream_error', type: 'upstream_error' },
    }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })));

    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => requestFor('/v1/responses'),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.errText).toContain('[upstream:/v1/responses]');
      expect(result.errText).toContain('Upstream returned HTTP 400');
    }
  });
});

/**
 * Cascade hops (metapi -> tunnel -> metapi) re-upload the whole prompt, so the
 * body travels gzipped once the upstream advertised support. See
 * services/requestBodyCompression.ts.
 */
describe('executeEndpointFlow request body compression', () => {
  const CAPABILITY_HEADER = 'x-metapi-body-encoding';

  async function freshFlow() {
    const mod = await import('./endpointFlow.js');
    return mod.executeEndpointFlow;
  }

  function bigRequestFor(path: string): BuiltEndpointRequest {
    return {
      endpoint: 'responses',
      path,
      headers: { 'content-type': 'application/json' },
      body: { model: 'gpt-5.2', input: 'x'.repeat(20_000) },
    };
  }

  function okResponse(extraHeaders: Record<string, string> = {}) {
    return toUndiciResponse(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', ...extraHeaders },
      }),
    );
  }

  beforeEach(async () => {
    // The shared fetch mock keeps calls from the tests above; without this the
    // assertions below read someone else's request.
    fetchMock.mockReset();
    const { __resetRequestBodyCompressionForTests } = await import(
      '../../services/requestBodyCompression.js'
    );
    __resetRequestBodyCompressionForTests();
  });

  afterEach(async () => {
    const { __resetRequestBodyCompressionForTests } = await import(
      '../../services/requestBodyCompression.js'
    );
    __resetRequestBodyCompressionForTests();
  });

  it('sends a plain body to an origin that never advertised support', async () => {
    fetchMock.mockResolvedValueOnce(okResponse());
    const executeEndpointFlow = await freshFlow();

    await executeEndpointFlow({
      siteUrl: 'https://plain.example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => bigRequestFor('/v1/responses'),
    });

    const init = fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string>; body: unknown };
    expect(init.headers['content-encoding']).toBeUndefined();
    expect(typeof init.body).toBe('string');
  });

  it('sends the prompt gzipped once the origin advertised support', async () => {
    const { learnUpstreamRequestBodyEncoding } = await import(
      '../../services/requestBodyCompression.js'
    );
    learnUpstreamRequestBodyEncoding('https://peer.example.com', {
      headers: { get: (name: string) => (name.toLowerCase() === CAPABILITY_HEADER ? 'gzip' : null) },
    });
    fetchMock.mockResolvedValueOnce(okResponse());
    const executeEndpointFlow = await freshFlow();

    await executeEndpointFlow({
      siteUrl: 'https://peer.example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => bigRequestFor('/v1/responses'),
    });

    const init = fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string>; body: Buffer };
    expect(init.headers['content-encoding']).toBe('gzip');
    const decoded = JSON.parse(gunzipSync(init.body).toString());
    expect(decoded.model).toBe('gpt-5.2');
    expect(decoded.input).toHaveLength(20_000);
  });

  it('learns the capability from a response so the next request is compressed', async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ [CAPABILITY_HEADER]: 'gzip' }));
    fetchMock.mockResolvedValueOnce(okResponse());
    const executeEndpointFlow = await freshFlow();

    const input = {
      siteUrl: 'https://learned.example.com',
      endpointCandidates: ['responses'] as const,
      buildRequest: () => bigRequestFor('/v1/responses'),
    };
    await executeEndpointFlow(input);
    const firstInit = fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string> };
    expect(firstInit.headers['content-encoding']).toBeUndefined();

    await executeEndpointFlow(input);
    const secondInit = fetchMock.mock.calls[1]?.[1] as { headers: Record<string, string>; body: Buffer };
    expect(secondInit.headers['content-encoding']).toBe('gzip');
    expect(Buffer.isBuffer(secondInit.body)).toBe(true);
  });
});

describe('executeEndpointFlow in-place retry on non-400 statuses', () => {
  let executeEndpointFlow: (input: any) => Promise<any>;

  beforeEach(async () => {
    if (!executeEndpointFlow) {
      ({ executeEndpointFlow } = await import('./endpointFlow.js'));
    }
    fetchMock.mockReset();
  });

  const TURN_ERROR = '当前会话模型已回复 105 轮，达到上限。This conversation has reached 105 model turns.';

  it('redispaches the same endpoint in place when a 500 turn-cap rejection allows it', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(
      JSON.stringify({ error: { message: TURN_ERROR } }), { status: 500 },
    )))
      .mockResolvedValueOnce(toUndiciResponse(new Response('{"ok":true}')));
    let builds = 0;
    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses'],
      retryInPlaceOnAnyStatus: true,
      buildRequest: () => { builds += 1; return requestFor('/v1/responses'); },
      shouldRetryInPlace: () => true,
    });

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(builds).toBe(2);
  });

  it('keeps the 400-only gate when the flag is absent', async () => {
    fetchMock.mockResolvedValueOnce(toUndiciResponse(new Response(
      JSON.stringify({ error: { message: TURN_ERROR } }), { status: 500 },
    )));
    let builds = 0;
    const result = await executeEndpointFlow({
      siteUrl: 'https://example.com',
      endpointCandidates: ['responses'],
      buildRequest: () => { builds += 1; return requestFor('/v1/responses'); },
      shouldRetryInPlace: () => true,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(builds).toBe(1);
  });
});
