import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { formatUtcSqlDateTime } from '../../services/localTimeService.js';

// --------------------------------------------------------------- writeHead probe
// `http.ServerResponse.prototype.writeHead` is the point where a second onSend
// pass becomes visible: it calls writeHead again on a response whose head is
// already out. Counting calls per response is the direct, framework-independent
// observation of "the chain ran twice".
interface WriteHeadRecord {
  response: http.ServerResponse;
  statusCode: number;
  headersAlreadySent: boolean;
}

type WriteHeadProbe = (
  this: http.ServerResponse,
  statusCode: number,
  ...rest: unknown[]
) => http.ServerResponse;

const writeHeadRecords: WriteHeadRecord[] = [];
const originalWriteHead = http.ServerResponse.prototype.writeHead;

function probeWriteHead(
  this: http.ServerResponse,
  statusCode: number,
  ...rest: unknown[]
): http.ServerResponse {
  writeHeadRecords.push({ response: this, statusCode, headersAlreadySent: this.headersSent });
  return Reflect.apply(originalWriteHead, this, [statusCode, ...rest]) as http.ServerResponse;
}

const HEADER_ERROR_MARKERS = ['ERR_HTTP_HEADERS_SENT', 'FST_ERR_REP_ALREADY_SENT'] as const;

function errorMarkersIn(logs: readonly string[]): string[] {
  const text = logs.join('\n');
  return HEADER_ERROR_MARKERS.filter((marker) => text.includes(marker));
}

/**
 * App shaped like production: two promise-returning onSend hooks hold the
 * response chain open across a macrotask while the handler promise settles —
 * the precondition of the "already sent, then resolved undefined" defect. A
 * one-microtask chain usually loses that race in a test and would let the buggy
 * shape pass.
 */
function buildHookedApp(): { app: FastifyInstance; logs: string[] } {
  const logs: string[] = [];
  const app = Fastify({
    logger: {
      level: 'trace',
      stream: { write: (line: string) => logs.push(line) },
    },
  });
  const holdChainOpen = async <T>(payload: T): Promise<T> => {
    await new Promise((resolve) => setImmediate(resolve));
    return payload;
  };
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('x-test-onsend-1', '1');
    return holdChainOpen(payload);
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('x-test-onsend-2', '1');
    return holdChainOpen(payload);
  });
  return { app, logs };
}

interface InjectedOutcome {
  status: number;
  body: string;
  writeHeads: WriteHeadRecord[];
}

async function injectAndDrain(
  app: FastifyInstance,
  url: string,
  headers: Record<string, string>,
): Promise<InjectedOutcome> {
  const writeHeadStart = writeHeadRecords.length;
  const response = await app.inject({ method: 'GET', url, headers });
  // A stray second onSend pass reports its failure right after the response
  // reaches the client; let the loop drain before snapshotting.
  await new Promise((resolve) => setTimeout(resolve, 150));
  return {
    status: response.statusCode,
    body: response.body,
    writeHeads: writeHeadRecords.slice(writeHeadStart),
  };
}

type DbModule = typeof import('../../db/index.js');

beforeAll(() => {
  (http.ServerResponse.prototype as unknown as { writeHead: WriteHeadProbe }).writeHead = probeWriteHead;
});

afterAll(() => {
  (http.ServerResponse.prototype as unknown as { writeHead: WriteHeadProbe }).writeHead =
    originalWriteHead as unknown as WriteHeadProbe;
});

beforeEach(() => {
  writeHeadRecords.length = 0;
});

describe('stats proxy logs routes', () => {
  let app: FastifyInstance;
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let dataDir = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-stats-proxy-logs-'));
    process.env.DATA_DIR = dataDir;

    await import('../../db/migrate.js');
    const dbModule = await import('../../db/index.js');
    const routesModule = await import('./stats.js');
    db = dbModule.db;
    schema = dbModule.schema;

    app = Fastify();
    await app.register(routesModule.statsRoutes);
  });

  beforeEach(async () => {
    await db.delete(schema.proxyLogs).run();
    await db.delete(schema.downstreamApiKeys).run();
    await db.delete(schema.accounts).run();
    await db.delete(schema.sites).run();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.DATA_DIR;
  });

  it('returns paginated proxy logs with server-side filters and summary metadata', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'proxy-site',
        url: 'https://proxy-site.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'proxy-user',
        accessToken: 'proxy-token',
        status: 'active',
      })
      .returning()
      .get();

    const downstreamKey = await db
      .insert(schema.downstreamApiKeys)
      .values({
        name: '项目A-Key',
        key: 'sk-project-a-001',
        groupName: '项目A',
        tags: JSON.stringify(['VIP', '灰度']),
        enabled: true,
      })
      .returning()
      .get();

    const timestamps = [
      formatUtcSqlDateTime(new Date('2026-03-09T08:00:00.000Z')),
      formatUtcSqlDateTime(new Date('2026-03-09T08:01:00.000Z')),
      formatUtcSqlDateTime(new Date('2026-03-09T08:02:00.000Z')),
      formatUtcSqlDateTime(new Date('2026-03-09T08:03:00.000Z')),
    ];

    await db
      .insert(schema.proxyLogs)
      .values([
        {
          accountId: account.id,
          downstreamApiKeyId: downstreamKey.id,
          modelRequested: 'gpt-4o',
          modelActual: 'gpt-4o',
          status: 'success',
          isStream: 1,
          firstByteLatencyMs: 45,
          clientFamily: 'generic',
          clientAppId: 'cherry_studio',
          clientAppName: 'Cherry Studio',
          clientConfidence: 'exact',
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          estimatedCost: 0.1,
          createdAt: timestamps[0],
          billingDetails: JSON.stringify({ id: 'success-gpt' }),
        },
        {
          accountId: account.id,
          downstreamApiKeyId: downstreamKey.id,
          modelRequested: 'gpt-4o-mini',
          modelActual: 'gpt-4o-mini',
          responseModel: 'gpt-4o-mini-2026',
          status: 'failed',
          isStream: 0,
          firstByteLatencyMs: 12,
          clientFamily: 'codex',
          promptTokens: 8,
          completionTokens: 2,
          totalTokens: 10,
          estimatedCost: 0.2,
          createdAt: timestamps[1],
          billingDetails: JSON.stringify({ id: 'failed-gpt' }),
        },
        {
          accountId: account.id,
          modelRequested: 'gpt-4.1',
          modelActual: 'gpt-4.1',
          status: 'retried',
          isStream: 1,
          firstByteLatencyMs: 30,
          promptTokens: 20,
          completionTokens: 4,
          totalTokens: 24,
          estimatedCost: 0.3,
          createdAt: timestamps[2],
          billingDetails: JSON.stringify({ id: 'retried-gpt' }),
        },
        {
          accountId: account.id,
          modelRequested: 'claude-3-7-sonnet',
          modelActual: 'claude-3-7-sonnet',
          status: 'success',
          isStream: 1,
          firstByteLatencyMs: 88,
          promptTokens: 40,
          completionTokens: 10,
          totalTokens: 50,
          estimatedCost: 0.4,
          createdAt: timestamps[3],
          billingDetails: JSON.stringify({ id: 'success-claude' }),
        },
      ])
      .run();

    const response = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?limit=1&offset=1&status=failed&search=gpt&from=2026-03-09',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      items: Array<Record<string, unknown>>;
      total: number;
      page: number;
      pageSize: number;
      summary: {
        totalCount: number;
        successCount: number;
        failedCount: number;
        totalCost: number;
        totalTokensAll: number;
      };
      clientOptions: Array<{
        value: string;
        label: string;
      }>;
    };

    expect(body.page).toBe(2);
    expect(body.pageSize).toBe(1);
    expect(body.total).toBe(2);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.modelRequested).toBe('gpt-4o-mini');
    // The model the upstream reported must survive the API mapping — it is what
    // the usage log renders next to the requested/routed names.
    expect(body.items[0]?.responseModel).toBe('gpt-4o-mini-2026');
    expect(body.items[0]?.status).toBe('failed');
    expect(body.items[0]?.downstreamKeyName).toBe('项目A-Key');
    expect(body.items[0]?.downstreamKeyGroupName).toBe('项目A');
    expect(body.items[0]?.downstreamKeyTags).toEqual(['VIP', '灰度']);
    expect(body.items[0]?.clientFamily).toBe('codex');
    expect(body.items[0]?.clientAppId).toBe(null);
    expect(body.items[0]?.clientAppName).toBe(null);
    expect(body.items[0]?.clientConfidence).toBe(null);
    expect(body.items[0]?.isStream).toBe(false);
    expect(body.items[0]?.firstByteLatencyMs).toBe(12);
    expect(body.items[0]).not.toHaveProperty('billingDetails');
    expect(body.clientOptions).toEqual([
      { value: 'family:codex', label: '协议 · Codex' },
    ]);
    expect(body.summary).toEqual({
      totalCount: 3,
      successCount: 1,
      failedCount: 2,
      totalCost: 0.6,
      totalTokensAll: 49,
    });
  });

  it('returns a single proxy log detail with parsed billing details', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'detail-site',
        url: 'https://detail-site.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'detail-user',
        accessToken: 'detail-token',
        status: 'active',
      })
      .returning()
      .get();

    const downstreamKey = await db
      .insert(schema.downstreamApiKeys)
      .values({
        name: 'detail-key',
        key: 'sk-detail-key-001',
        groupName: '测试项目',
        tags: JSON.stringify(['回归', '日志']),
        enabled: true,
      })
      .returning()
      .get();

    const inserted = await db
      .insert(schema.proxyLogs)
      .values({
        accountId: account.id,
        downstreamApiKeyId: downstreamKey.id,
        modelRequested: 'gpt-5',
        modelActual: 'gpt-5',
        status: 'success',
        isStream: 1,
        firstByteLatencyMs: 64,
        clientFamily: 'codex',
        clientAppId: 'cherry_studio',
        clientAppName: 'Cherry Studio',
        clientConfidence: 'exact',
        promptTokens: 100,
        completionTokens: 20,
        totalTokens: 120,
        estimatedCost: 0.12,
        errorMessage: 'downstream: /v1/chat upstream: /api/chat',
        createdAt: formatUtcSqlDateTime(new Date('2026-03-09T08:05:00.000Z')),
        billingDetails: JSON.stringify({
          breakdown: { totalCost: 0.12 },
          usage: { promptTokens: 100, completionTokens: 20 },
        }),
      })
      .run();

    const logId = Number(inserted.lastInsertRowid || 0);
    const response = await app.inject({
      method: 'GET',
      url: `/api/stats/proxy-logs/${logId}`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      id: number;
      siteName: string | null;
      username: string | null;
      downstreamKeyName: string | null;
      downstreamKeyGroupName: string | null;
      downstreamKeyTags: string[];
      clientFamily: string | null;
      clientAppId: string | null;
      clientAppName: string | null;
      clientConfidence: string | null;
      isStream: boolean | null;
      firstByteLatencyMs: number | null;
      billingDetails: Record<string, unknown> | null;
    };

    expect(body.id).toBe(logId);
    expect(body.siteName).toBe('detail-site');
    expect(body.username).toBe('detail-user');
    expect(body.downstreamKeyName).toBe('detail-key');
    expect(body.downstreamKeyGroupName).toBe('测试项目');
    expect(body.downstreamKeyTags).toEqual(['回归', '日志']);
    expect(body.clientFamily).toBe('codex');
    expect(body.clientAppId).toBe('cherry_studio');
    expect(body.clientAppName).toBe('Cherry Studio');
    expect(body.clientConfidence).toBe('exact');
    expect(body.isStream).toBe(true);
    expect(body.firstByteLatencyMs).toBe(64);
    expect(body.billingDetails).toMatchObject({
      breakdown: { totalCost: 0.12 },
      usage: { promptTokens: 100, completionTokens: 20 },
    });
  });

  it('supports searching proxy logs by downstream key metadata', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'meta-site',
        url: 'https://meta.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'meta-user',
        accessToken: 'meta-token',
        status: 'active',
      })
      .returning()
      .get();

    const alphaKey = await db
      .insert(schema.downstreamApiKeys)
      .values({
        name: '渠道-A',
        key: 'sk-channel-a',
        groupName: '项目甲',
        tags: JSON.stringify(['商务', 'VIP']),
        enabled: true,
      })
      .returning()
      .get();

    const betaKey = await db
      .insert(schema.downstreamApiKeys)
      .values({
        name: '渠道-B',
        key: 'sk-channel-b',
        groupName: '项目乙',
        tags: JSON.stringify(['灰度']),
        enabled: true,
      })
      .returning()
      .get();

    await db
      .insert(schema.proxyLogs)
      .values([
        {
          accountId: account.id,
          downstreamApiKeyId: alphaKey.id,
          modelRequested: 'gpt-4o',
          modelActual: 'gpt-4o',
          status: 'success',
          totalTokens: 12,
          estimatedCost: 0.12,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T10:00:00.000Z')),
        },
        {
          accountId: account.id,
          downstreamApiKeyId: betaKey.id,
          modelRequested: 'gpt-4.1-mini',
          modelActual: 'gpt-4.1-mini',
          status: 'success',
          totalTokens: 22,
          estimatedCost: 0.22,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T10:05:00.000Z')),
        },
      ])
      .run();

    const response = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?search=%E9%A1%B9%E7%9B%AE%E7%94%B2&from=2026-03-09',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      total: number;
      items: Array<Record<string, unknown>>;
    };

    expect(body.total).toBe(1);
    expect(body.items[0]?.downstreamKeyName).toBe('渠道-A');
    expect(body.items[0]?.downstreamKeyGroupName).toBe('项目甲');
  });

  it('filters proxy logs by site and time range', async () => {
    const alphaSite = await db
      .insert(schema.sites)
      .values({
        name: 'alpha-site',
        url: 'https://alpha.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();
    const betaSite = await db
      .insert(schema.sites)
      .values({
        name: 'beta-site',
        url: 'https://beta.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const alphaAccount = await db
      .insert(schema.accounts)
      .values({
        siteId: alphaSite.id,
        username: 'alpha-user',
        accessToken: 'alpha-token',
        status: 'active',
      })
      .returning()
      .get();
    const betaAccount = await db
      .insert(schema.accounts)
      .values({
        siteId: betaSite.id,
        username: 'beta-user',
        accessToken: 'beta-token',
        status: 'active',
      })
      .returning()
      .get();

    await db
      .insert(schema.proxyLogs)
      .values([
        {
          accountId: alphaAccount.id,
          modelRequested: 'gpt-4o',
          modelActual: 'gpt-4o',
          status: 'success',
          totalTokens: 10,
          estimatedCost: 0.11,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T08:15:00.000Z')),
        },
        {
          accountId: alphaAccount.id,
          modelRequested: 'gpt-4.1-mini',
          modelActual: 'gpt-4.1-mini',
          status: 'failed',
          totalTokens: 20,
          estimatedCost: 0.22,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T08:45:00.000Z')),
        },
        {
          accountId: alphaAccount.id,
          modelRequested: 'gpt-4.1',
          modelActual: 'gpt-4.1',
          status: 'success',
          totalTokens: 30,
          estimatedCost: 0.33,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T09:15:00.000Z')),
        },
        {
          accountId: betaAccount.id,
          modelRequested: 'claude-3-7-sonnet',
          modelActual: 'claude-3-7-sonnet',
          status: 'success',
          totalTokens: 40,
          estimatedCost: 0.44,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T08:30:00.000Z')),
        },
      ])
      .run();

    const response = await app.inject({
      method: 'GET',
      url: `/api/stats/proxy-logs?siteId=${alphaSite.id}&from=${encodeURIComponent('2026-03-09T08:00:00.000Z')}&to=${encodeURIComponent('2026-03-09T09:00:00.000Z')}`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      items: Array<Record<string, unknown>>;
      total: number;
      summary: {
        totalCount: number;
        successCount: number;
        failedCount: number;
        totalCost: number;
        totalTokensAll: number;
      };
    };

    expect(body.total).toBe(2);
    expect(body.items).toHaveLength(2);
    expect(body.items.map((item) => item.siteId)).toEqual([
      alphaSite.id,
      alphaSite.id,
    ]);
    expect(body.items.map((item) => item.siteName)).toEqual([
      'alpha-site',
      'alpha-site',
    ]);
    expect(body.summary).toEqual({
      totalCount: 2,
      successCount: 1,
      failedCount: 1,
      totalCost: 0.33,
      totalTokensAll: 30,
    });
  });

  it('filters proxy logs by app id while keeping client options scoped only by the other filters', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'client-filter-site',
        url: 'https://client-filter.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'client-filter-user',
        accessToken: 'client-filter-token',
        status: 'active',
      })
      .returning()
      .get();

    await db
      .insert(schema.proxyLogs)
      .values([
        {
          accountId: account.id,
          modelRequested: 'gpt-4o',
          modelActual: 'gpt-4o',
          status: 'success',
          clientFamily: 'generic',
          clientAppId: 'cherry_studio',
          clientAppName: 'Cherry Studio',
          clientConfidence: 'exact',
          totalTokens: 12,
          estimatedCost: 0.12,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T11:00:00.000Z')),
        },
        {
          accountId: account.id,
          modelRequested: 'gpt-4.1',
          modelActual: 'gpt-4.1',
          status: 'failed',
          clientFamily: 'codex',
          totalTokens: 22,
          estimatedCost: 0.22,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T11:05:00.000Z')),
        },
      ])
      .run();

    const response = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?client=app%3Acherry_studio',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      total: number;
      items: Array<Record<string, unknown>>;
      clientOptions: Array<{
        value: string;
        label: string;
      }>;
    };

    expect(body.total).toBe(1);
    expect(body.items[0]?.clientAppId).toBe('cherry_studio');
    expect(body.clientOptions).toEqual([
      { value: 'app:cherry_studio', label: '应用 · Cherry Studio' },
      { value: 'family:codex', label: '协议 · Codex' },
    ]);
  });

  it('falls back to legacy client prefixes for old logs without inferring an app fingerprint', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'legacy-site',
        url: 'https://legacy.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'legacy-user',
        accessToken: 'legacy-token',
        status: 'active',
      })
      .returning()
      .get();

    const inserted = await db
      .insert(schema.proxyLogs)
      .values({
        accountId: account.id,
        modelRequested: 'gpt-4o',
        modelActual: 'gpt-4o',
        status: 'failed',
        errorMessage:
          '[client:codex] [session:turn-123] [downstream:/v1/responses] upstream error',
        totalTokens: 9,
        estimatedCost: 0.09,
        createdAt: formatUtcSqlDateTime(new Date('2026-03-09T12:00:00.000Z')),
      })
      .run();

    const logId = Number(inserted.lastInsertRowid || 0);
    const listResponse = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs',
    });
    const detailResponse = await app.inject({
      method: 'GET',
      url: `/api/stats/proxy-logs/${logId}`,
    });

    expect(listResponse.statusCode).toBe(200);
    expect(detailResponse.statusCode).toBe(200);

    const listBody = listResponse.json() as {
      items: Array<Record<string, unknown>>;
    };
    const detailBody = detailResponse.json() as Record<string, unknown>;

    expect(listBody.items[0]?.clientFamily).toBe('codex');
    expect(listBody.items[0]?.clientAppId).toBe(null);
    expect(listBody.items[0]?.clientAppName).toBe(null);
    expect(detailBody.clientFamily).toBe('codex');
    expect(detailBody.clientAppId).toBe(null);
    expect(detailBody.clientAppName).toBe(null);
  });

  it('returns unknown usage source and nullable token fields for logs without recovered usage', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'unknown-usage-site',
        url: 'https://unknown-usage.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'unknown-usage-user',
        accessToken: 'unknown-usage-token',
        status: 'active',
      })
      .returning()
      .get();

    await db
      .insert(schema.proxyLogs)
      .values({
        accountId: account.id,
        modelRequested: 'gpt-5',
        modelActual: 'gpt-5',
        status: 'success',
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        estimatedCost: 0,
        errorMessage:
          '[downstream:/v1/chat/completions] [upstream:/v1/chat/completions] [usage:unknown]',
        createdAt: formatUtcSqlDateTime(new Date('2026-03-09T12:30:00.000Z')),
      })
      .run();

    const response = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      items: Array<{
        usageSource: string | null;
        promptTokens: number | null;
        completionTokens: number | null;
        totalTokens: number | null;
      }>;
    };

    expect(body.items[0]).toMatchObject({
      usageSource: 'unknown',
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      estimatedCost: null,
    });
    const logId = (body.items[0] as { id?: number }).id;
    const detail = await app.inject({ method: 'GET', url: `/api/stats/proxy-logs/${logId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ usageSource: 'unknown', estimatedCost: null });
  });

  it('supports split query/meta endpoints for progressive loading', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'split-site',
        url: 'https://split-site.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'split-user',
        accessToken: 'split-token',
        status: 'active',
      })
      .returning()
      .get();

    await db
      .insert(schema.proxyLogs)
      .values([
        {
          accountId: account.id,
          modelRequested: 'gpt-4.1',
          modelActual: 'gpt-4.1',
          status: 'success',
          clientFamily: 'codex',
          totalTokens: 21,
          estimatedCost: 0.21,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T13:00:00.000Z')),
        },
        {
          accountId: account.id,
          modelRequested: 'gpt-4.1-mini',
          modelActual: 'gpt-4.1-mini',
          status: 'failed',
          clientFamily: 'generic',
          clientAppId: 'cherry_studio',
          clientAppName: 'Cherry Studio',
          totalTokens: 11,
          estimatedCost: 0.11,
          createdAt: formatUtcSqlDateTime(new Date('2026-03-09T13:01:00.000Z')),
        },
      ])
      .run();

    const queryResponse = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?view=query&limit=20&offset=0&search=gpt&from=2026-03-09',
    });

    expect(queryResponse.statusCode).toBe(200);
    const queryBody = queryResponse.json() as {
      items: Array<{ modelRequested: string }>;
      total: number;
      page: number;
      pageSize: number;
    };
    expect(queryBody.total).toBe(2);
    expect(queryBody.page).toBe(1);
    expect(queryBody.pageSize).toBe(20);
    expect(queryBody.items).toHaveLength(2);

    const metaResponse = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?view=meta&search=gpt&from=2026-03-09',
    });

    expect(metaResponse.statusCode).toBe(200);
    const metaBody = metaResponse.json() as {
      clientOptions: Array<{ value: string; label: string }>;
      summary: {
        totalCount: number;
        successCount: number;
        failedCount: number;
        totalCost: number;
        totalTokensAll: number;
      };
      sites: Array<{ id: number; name: string }>;
    };

    expect(metaBody.clientOptions).toEqual(
      expect.arrayContaining([
        { value: 'app:cherry_studio', label: '应用 · Cherry Studio' },
        { value: 'family:codex', label: '协议 · Codex' },
      ]),
    );
    expect(metaBody.summary).toEqual({
      totalCount: 2,
      successCount: 1,
      failedCount: 1,
      totalCost: 0.32,
      totalTokensAll: 32,
    });
    expect(metaBody.sites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: site.id, name: 'split-site' }),
      ]),
    );
  });

  it('only lists sites that carry usage logs as site filter options', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'with-logs-site',
        url: 'https://with-logs.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'with-logs-user',
        accessToken: 'with-logs-token',
        status: 'active',
      })
      .returning()
      .get();

    await db
      .insert(schema.proxyLogs)
      .values({
        accountId: account.id,
        modelRequested: 'gpt-4.1',
        modelActual: 'gpt-4.1',
        status: 'success',
        totalTokens: 12,
        estimatedCost: 0.12,
        createdAt: formatUtcSqlDateTime(new Date('2026-03-09T13:00:00.000Z')),
      })
      .run();

    // A leftover row that has no usage at all (the "deleted site still in the
    // dropdown" ghost) must not be offered as a filter option.
    await db
      .insert(schema.sites)
      .values({
        name: 'ghost-site',
        url: 'https://ghost.example.com',
        platform: 'new-api',
        status: 'disabled',
      })
      .returning()
      .get();

    const metaResponse = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?view=meta',
    });

    expect(metaResponse.statusCode).toBe(200);
    const metaBody = metaResponse.json() as {
      sites: Array<{ id: number; name: string }>;
    };

    const siteNames = metaBody.sites.map((row) => row.name);
    expect(siteNames).toContain('with-logs-site');
    expect(siteNames).not.toContain('ghost-site');
  });

  it('folds retry attempts sharing a requestTraceId into one request-level row with retryCount', async () => {
    const site = await db
      .insert(schema.sites)
      .values({
        name: 'agg-site',
        url: 'https://agg-site.example.com',
        platform: 'new-api',
      })
      .returning()
      .get();

    const account = await db
      .insert(schema.accounts)
      .values({
        siteId: site.id,
        username: 'agg-user',
        accessToken: 'agg-token',
        status: 'active',
      })
      .returning()
      .get();

    const timestamps = [
      formatUtcSqlDateTime(new Date('2026-03-10T08:00:00.000Z')),
      formatUtcSqlDateTime(new Date('2026-03-10T08:01:00.000Z')),
      formatUtcSqlDateTime(new Date('2026-03-10T08:02:00.000Z')),
    ];

    // Two failed attempts + one final success, all sharing one requestTraceId.
    await db
      .insert(schema.proxyLogs)
      .values([
        {
          accountId: account.id,
          modelRequested: 'deepseek-v4-flash',
          modelActual: 'deepseek-v4-flash',
          status: 'failed',
          isStream: 0,
          httpStatus: 403,
          requestTraceId: 'r_agg_trace_1',
          retryCount: 0,
          promptTokens: 1,
          completionTokens: 1,
          totalTokens: 2,
          estimatedCost: 0.001,
          createdAt: timestamps[0],
        },
        {
          accountId: account.id,
          modelRequested: 'deepseek-v4-flash',
          modelActual: 'deepseek-v4-flash',
          status: 'failed',
          isStream: 0,
          httpStatus: 408,
          requestTraceId: 'r_agg_trace_1',
          retryCount: 1,
          promptTokens: 1,
          completionTokens: 1,
          totalTokens: 2,
          estimatedCost: 0.001,
          createdAt: timestamps[1],
        },
        {
          accountId: account.id,
          modelRequested: 'deepseek-v4-flash',
          modelActual: 'deepseek-v4-flash',
          status: 'success',
          isStream: 1,
          httpStatus: 200,
          requestTraceId: 'r_agg_trace_1',
          retryCount: 2,
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          estimatedCost: 0.01,
          createdAt: timestamps[2],
        },
        // A standalone request without requestTraceId must stay a row.
        {
          accountId: account.id,
          modelRequested: 'glm-5.2',
          modelActual: 'glm-5.2',
          status: 'success',
          isStream: 0,
          httpStatus: 200,
          requestTraceId: null,
          retryCount: 0,
          promptTokens: 3,
          completionTokens: 2,
          totalTokens: 5,
          estimatedCost: 0.002,
          createdAt: timestamps[2],
        },
      ])
      .run();

    const response = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?limit=20&offset=0&model=deepseek-v4-flash',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      items: Array<{
        modelRequested: string;
        status: string;
        retryCount: number;
        requestTraceId?: string | null;
      }>;
      total: number;
    };

    // The 3 attempts of r_agg_trace_1 now collapse to ONE request-level row
    // server-side; total counts requests, not raw attempt rows.
    expect(body.total).toBe(1);
    expect(body.items).toHaveLength(1);
    // Representative row is the newest attempt (createdAt desc); retryCount is
    // derived from the group size (3 attempts -> 2 retries).
    expect(body.items[0]?.modelRequested).toBe('deepseek-v4-flash');
    expect(body.items[0]?.status).toBe('success');
    expect(body.items[0]?.retryCount).toBe(2);
    expect(body.items[0]?.requestTraceId).toBe('r_agg_trace_1');

    // The standalone row without a trace id is unaffected.
    const allResponse = await app.inject({
      method: 'GET',
      url: '/api/stats/proxy-logs?limit=20&offset=0',
    });
    const allBody = allResponse.json() as {
      items: Array<{
        modelRequested: string;
        status: string;
        retryCount: number;
      }>;
      total: number;
    };
    // Two logical requests: the folded deepseek trace + the standalone glm row.
    expect(allBody.total).toBe(2);
    expect(allBody.items).toHaveLength(2);
    const standalone = allBody.items.find(
      (item) => item.modelRequested === 'glm-5.2',
    );
    expect(standalone?.status).toBe('success');
    expect(standalone?.retryCount).toBe(0);
  });

  it('writes the 406 head once and logs no header errors on the SSE stream route', async () => {
    // /api/stats/proxy-logs/stream answers 406 unless the client asks for
    // text/event-stream. The app carries the two promise-returning onSend hooks
    // that keep the response chain parked while the handler promise settles —
    // the shape that turned the pre-fix `send(...); return;` into a second
    // onSend pass (ERR_HTTP_HEADERS_SENT + FST_ERR_REP_ALREADY_SENT).
    const { app: streamApp, logs } = buildHookedApp();
    const { statsRoutes } = await import('./stats.js');
    await streamApp.register(statsRoutes);

    try {
      const outcome = await injectAndDrain(streamApp, '/api/stats/proxy-logs/stream', {
        accept: 'application/json',
      });

      // The client keeps getting the real 406.
      expect(outcome.status).toBe(406);
      expect(JSON.parse(outcome.body) as { message: string }).toEqual({
        message: 'This endpoint requires text/event-stream',
      });

      // ...but the response must have been written exactly once.
      expect(outcome.writeHeads).toHaveLength(1);
      expect(outcome.writeHeads[0]).toMatchObject({ statusCode: 406, headersAlreadySent: false });
      expect(errorMarkersIn(logs)).toEqual([]);
    } finally {
      await streamApp.close();
    }
  });

  it('the pre-fix send-then-resolve-undefined handler shape does trip both markers (detector has teeth)', async () => {
    // Same app shape, but the handler keeps the pre-fix form: `send(...)`
    // followed by resolving to undefined. If this stops producing the two
    // markers, the detector above has lost its power and the regression test
    // must not be trusted until this counter-example is fixed.
    const { app: preFixApp, logs } = buildHookedApp();
    preFixApp.get('/pre-fix-406', async (_request, reply) => {
      reply.code(406).send({ message: 'This endpoint requires text/event-stream' });
      return;
    });

    try {
      const outcome = await injectAndDrain(preFixApp, '/pre-fix-406', {
        accept: 'application/json',
      });

      // The client still saw the correct 406 — the noise is server-side only.
      expect(outcome.status).toBe(406);
      expect(errorMarkersIn(logs)).toEqual([
        'ERR_HTTP_HEADERS_SENT',
        'FST_ERR_REP_ALREADY_SENT',
      ]);
      expect(outcome.writeHeads.length).toBeGreaterThanOrEqual(2);
      expect(outcome.writeHeads.some((call) => call.headersAlreadySent)).toBe(true);
    } finally {
      await preFixApp.close();
    }
  });
});
