import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fetchMock = vi.fn();
const selectChannelMock = vi.fn();
const explainSelectionMock = vi.fn();
const recordSuccessMock = vi.fn();
const recordFailureMock = vi.fn();
const refreshModelsAndRebuildRoutesMock = vi.fn();
const reportProxyAllFailedMock = vi.fn();
const reportTokenExpiredMock = vi.fn();
const insertProxyLogMock = vi.fn();
const resolveProxyUsageWithSelfLogFallbackMock = vi.fn();
const resolveProxyLogBillingMock = vi.fn();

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
    explainSelection: (...args: unknown[]) => explainSelectionMock(...args),
    recordSuccess: (...args: unknown[]) => recordSuccessMock(...args),
    recordFailure: (...args: unknown[]) => recordFailureMock(...args),
  },
  invalidateTokenRouterCache: vi.fn(),
}));

vi.mock('../../services/routeRefreshWorkflow.js', async () => {
  const actual =
    await vi.importActual<typeof import('../../services/routeRefreshWorkflow.js')>(
      '../../services/routeRefreshWorkflow.js',
    );
  return {
    ...actual,
    refreshModelsAndRebuildRoutes: (...args: unknown[]) =>
      refreshModelsAndRebuildRoutesMock(...args),
    refreshModelsAndRebuildRoutesBounded: async (...args: unknown[]) => {
      try {
        await refreshModelsAndRebuildRoutesMock(...args);
        return true;
      } catch {
        return false;
      }
    },
  };
});

vi.mock('../../services/alertService.js', () => ({
  resetTokenExpiredSightings: async () => undefined,
  reportProxyAllFailed: (...args: unknown[]) => reportProxyAllFailedMock(...args),
  reportTokenExpired: (...args: unknown[]) => reportTokenExpiredMock(...args),
}));

vi.mock('../../services/proxyLogStore.js', () => ({
  insertProxyLog: (...args: unknown[]) => insertProxyLogMock(...args),
}));

vi.mock('../../services/proxyUsageFallbackService.js', () => ({
  resolveProxyUsageWithSelfLogFallback: (...args: unknown[]) => resolveProxyUsageWithSelfLogFallbackMock(...args),
}));

vi.mock('./proxyBilling.js', () => ({
  resolveProxyLogBilling: (...args: unknown[]) => resolveProxyLogBillingMock(...args),
}));

type DbModule = typeof import('../../db/index.js');

describe('/v1/completions usage source logging', () => {
  let app: FastifyInstance;
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let dataDir = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-completions-usage-source-'));
    process.env.DATA_DIR = dataDir;

    await import('../../db/migrate.js');
    const dbModule = await import('../../db/index.js');
    const routesModule = await import('./completions.js');
    db = dbModule.db;
    schema = dbModule.schema;

    app = Fastify();
    await app.register(routesModule.completionsProxyRoute);
  });

  beforeEach(async () => {
    fetchMock.mockReset();
    selectChannelMock.mockReset();
    explainSelectionMock.mockReset();
    recordSuccessMock.mockReset();
    recordFailureMock.mockReset();
    refreshModelsAndRebuildRoutesMock.mockReset();
    reportProxyAllFailedMock.mockReset();
    reportTokenExpiredMock.mockReset();
    insertProxyLogMock.mockReset();
    resolveProxyUsageWithSelfLogFallbackMock.mockReset();
    resolveProxyLogBillingMock.mockReset();

    resolveProxyUsageWithSelfLogFallbackMock.mockResolvedValue({
      promptTokens: 3,
      completionTokens: 4,
      totalTokens: 7,
      usageSource: 'self-log',
    });
    resolveProxyLogBillingMock.mockResolvedValue({
      estimatedCost: 0,
      billingDetails: null,
    });

    await db.delete(schema.proxyLogs).run();
    await db.delete(schema.routeChannels).run();
    await db.delete(schema.tokenRoutes).run();
    await db.delete(schema.tokenModelAvailability).run();
    await db.delete(schema.modelAvailability).run();
    await db.delete(schema.accountTokens).run();
    await db.delete(schema.accounts).run();
    await db.delete(schema.siteApiEndpoints).run();
    await db.delete(schema.sites).run();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.DATA_DIR;
  });

  /**
   * Seeds one active site/account/endpoint whose channel is selected for
   * gpt-4o-mini and whose upstream answers 200. Shared by the logging cases so
   * each of them differs only in the assertion that matters.
   */
  async function seedSuccessfulCompletion() {
    const site = await db.insert(schema.sites).values({
      name: 'usage-site',
      url: 'https://console.example.com',
      platform: 'new-api',
      status: 'active',
    }).returning().get();

    const account = await db.insert(schema.accounts).values({
      siteId: site.id,
      username: 'usage-user',
      accessToken: '',
      apiToken: 'sk-usage',
      status: 'active',
      checkinEnabled: false,
      extraConfig: JSON.stringify({ credentialMode: 'apikey' }),
    }).returning().get();

    await db.insert(schema.siteApiEndpoints).values({
      siteId: site.id,
      url: 'https://api-a.example.com',
      enabled: true,
      sortOrder: 0,
    }).run();

    selectChannelMock.mockResolvedValue({
      channel: { id: 11, routeId: 22 },
      site,
      account,
      tokenName: 'default',
      tokenValue: 'sk-usage',
      actualModel: 'gpt-4o-mini',
    });

    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: 'cmpl-ok',
      object: 'text_completion',
      choices: [{ text: 'ok' }],
      usage: {
        prompt_tokens: 1,
        completion_tokens: 2,
        total_tokens: 3,
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
  }

  it('stores usage source metadata on successful completion logs', async () => {
    await seedSuccessfulCompletion();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/completions',
      headers: {
        authorization: 'Bearer sk-downstream',
      },
      payload: {
        model: 'gpt-4o-mini',
        prompt: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'success',
      errorMessage: expect.stringContaining('[usage:self-log]'),
    }));
  });

  it('echoes the caller supplied x-request-id and logs it as the trace id', async () => {
    await seedSuccessfulCompletion();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/completions',
      headers: {
        authorization: 'Bearer sk-downstream',
        'x-request-id': 'caller-trace-1',
      },
      payload: {
        model: 'gpt-4o-mini',
        prompt: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    const traceId = response.headers['x-request-id'];
    expect(traceId).toMatch(/^caller-trace-1\.r_[0-9a-f]{12}$/);
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({
      requestTraceId: traceId,
    }));
  });

  it('generates a trace id when the caller sent none, and echoes it', async () => {
    await seedSuccessfulCompletion();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/completions',
      headers: {
        authorization: 'Bearer sk-downstream',
      },
      payload: {
        model: 'gpt-4o-mini',
        prompt: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    const echoed = response.headers['x-request-id'];
    expect(typeof echoed).toBe('string');
    expect(echoed).toMatch(/^r_[0-9a-f]{12}$/);
    expect(insertProxyLogMock).toHaveBeenCalledWith(expect.objectContaining({
      requestTraceId: echoed,
    }));
  });

  it('answers 404 model_not_found instead of 503 when no route serves the model', async () => {
    selectChannelMock.mockResolvedValue(null);
    explainSelectionMock.mockResolvedValue({ matched: false });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/completions',
      headers: { authorization: 'Bearer sk-downstream' },
      payload: { model: 'never-configured-model', prompt: 'hello' },
    });

    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).error).toMatchObject({
      type: 'invalid_request_error',
      code: 'model_not_found',
    });
    // A bad model name is a client error: it must not page the operator.
    expect(reportProxyAllFailedMock).not.toHaveBeenCalled();
    expect(insertProxyLogMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps 503 when the model has a route but no usable channel', async () => {
    selectChannelMock.mockResolvedValue(null);
    explainSelectionMock.mockResolvedValue({ matched: true });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/completions',
      headers: { authorization: 'Bearer sk-downstream' },
      payload: { model: 'gpt-4o-mini', prompt: 'hello' },
    });

    expect(response.statusCode).toBe(503);
    expect(JSON.parse(response.body).error.type).toBe('server_error');
    expect(reportProxyAllFailedMock).toHaveBeenCalled();
  });

  it('ignores an unusable caller trace id instead of logging it verbatim', async () => {
    await seedSuccessfulCompletion();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/completions',
      headers: {
        authorization: 'Bearer sk-downstream',
        'x-request-id': 'bad id with spaces',
      },
      payload: {
        model: 'gpt-4o-mini',
        prompt: 'hello',
      },
    });

    expect(response.statusCode).toBe(200);
    const echoed = response.headers['x-request-id'];
    expect(echoed).not.toBe('bad id with spaces');
    expect(echoed).toMatch(/^r_[0-9a-f]{12}$/);
  });
});
