import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';

type DbModule = typeof import('../../db/index.js');

describe('Sub2API token deletion with the real adapter', () => {
  let app: FastifyInstance;
  let upstream: ReturnType<typeof createServer>;
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let baseUrl: string;
  let listData: unknown;
  let calls: string[];

  beforeAll(async () => {
    process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'metapi-sub2-token-delete-'));
    await import('../../db/migrate.js');
    ({ db, schema } = await import('../../db/index.js'));
    upstream = createServer((request, response) => {
      calls.push(`${request.method} ${request.url}`);
      if (request.method === 'GET' && request.url === '/api/v1/keys?page=1&page_size=100') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ code: 0, message: 'success', data: listData }));
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    app = Fastify();
    await app.register((await import('./accountTokens.js')).accountTokensRoutes);
  });

  beforeEach(async () => {
    calls = [];
    await db.delete(schema.routeChannels).run();
    await db.delete(schema.tokenRoutes).run();
    await db.delete(schema.tokenModelAvailability).run();
    await db.delete(schema.accountTokens).run();
    await db.delete(schema.accounts).run();
    await db.delete(schema.sites).run();
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    delete process.env.DATA_DIR;
  });

  async function seed() {
    const site = await db.insert(schema.sites).values({
      name: 'token-delete-fixture', url: baseUrl, platform: 'sub2api', status: 'active',
    }).returning().get();
    const account = await db.insert(schema.accounts).values({
      siteId: site.id, username: 'fixture-user', accessToken: 'fixture-session',
      apiToken: 'sk-new-token', extraConfig: JSON.stringify({ credentialMode: 'session' }), status: 'active',
    }).returning().get();
    const old = await db.insert(schema.accountTokens).values({
      accountId: account.id, name: 'key', token: 'sk-old-token', source: 'manual',
      valueStatus: 'ready', enabled: true, isDefault: false,
    }).returning().get();
    const current = await db.insert(schema.accountTokens).values({
      accountId: account.id, name: 'key', token: 'sk-new-token', source: 'sync',
      valueStatus: 'ready', enabled: true, isDefault: true,
    }).returning().get();
    return { account, old, current };
  }

  it.each(['single', 'batch'])('removes a manual stale row through %s deletion without revoking the live upstream key', async (mode) => {
    const { account, old, current } = await seed();
    listData = {
      items: [{ id: 41, key: 'sk-new-token', name: 'key', group_id: 4, status: 'active' }],
      total: 1, page: 1, page_size: 100, pages: 1,
    };
    const response = mode === 'single'
      ? await app.inject({ method: 'DELETE', url: `/api/account-tokens/${old.id}` })
      : await app.inject({ method: 'POST', url: '/api/account-tokens/batch', payload: { action: 'delete', ids: [old.id] } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(mode === 'single'
      ? { success: true }
      : { success: true, successIds: [old.id], failedItems: [] });
    const remaining = await db.select().from(schema.accountTokens).where(eq(schema.accountTokens.accountId, account.id)).all();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ id: current.id, token: 'sk-new-token', enabled: true, isDefault: true });
    expect((await db.select().from(schema.accounts).where(eq(schema.accounts.id, account.id)).get())?.apiToken).toBe('sk-new-token');
    expect(calls).toEqual(['GET /api/v1/keys?page=1&page_size=100']);
  });

  it('keeps the local manual row when the upstream list is incomplete', async () => {
    const { old, current } = await seed();
    listData = { items: [{ id: 41, key: 'sk-new-token' }], total: 2, page: 1, pages: 2 };
    const response = await app.inject({ method: 'DELETE', url: `/api/account-tokens/${old.id}` });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ success: false, message: expect.stringContaining('站点未确认') });
    expect((await db.select().from(schema.accountTokens).all()).map((row: any) => row.id).sort()).toEqual([old.id, current.id].sort());
    expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
  });
});
