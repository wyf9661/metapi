import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type DbModule = typeof import('../db/index.js');
type HealthModule = typeof import('./accountHealthService.js');

/**
 * API-key (proxy-only) accounts have no session to probe, so the batch health
 * refresh used to skip them — and saving a manual model list never touched the
 * health snapshot either. The row therefore kept showing the last discovery
 * failure ("模型获取失败：未获取到可用模型") after the operator had fixed it.
 */
describe('refreshModelDiscoveryRuntimeHealth', () => {
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let health: HealthModule;

  beforeAll(async () => {
    process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'metapi-model-health-'));
    await import('../db/migrate.js');
    const dbModule = await import('../db/index.js');
    health = await import('./accountHealthService.js');
    db = dbModule.db;
    schema = dbModule.schema;
  });

  beforeEach(async () => {
    await db.delete(schema.modelAvailability).run();
    await db.delete(schema.accounts).run();
    await db.delete(schema.sites).run();
  });

  afterAll(() => {
    delete process.env.DATA_DIR;
  });

  async function seedApiKeyAccount(extraConfig?: string) {
    const site = await db.insert(schema.sites).values({
      name: 'apikey-site',
      url: 'https://apikey.example.com',
      platform: 'new-api',
      status: 'active',
    }).returning().get();
    const account = await db.insert(schema.accounts).values({
      siteId: site.id,
      username: 'apikey-user',
      accessToken: '',
      apiToken: 'sk-apikey',
      status: 'active',
      extraConfig: extraConfig ?? JSON.stringify({
        credentialMode: 'apikey',
        // The stale failure the UI kept showing.
        runtimeHealth: {
          state: 'unhealthy',
          reason: '模型获取失败：未获取到可用模型',
          source: 'model-discovery',
          checkedAt: '2026-12-01T00:00:00.000Z',
        },
      }),
    }).returning().get();
    return { site, account };
  }

  it('clears a stale discovery failure once the account has an available model', async () => {
    const { account } = await seedApiKeyAccount();
    await db.insert(schema.modelAvailability).values({
      accountId: account.id,
      modelName: 'gpt-5',
      available: true,
    }).run();

    const next = await health.refreshModelDiscoveryRuntimeHealth(account.id);

    expect(next?.state).toBe('healthy');
    expect(next?.reason).toContain('1');
    expect(next?.source).toBe('model-discovery');

    const stored = await db.select().from(schema.accounts).all();
    expect(health.extractRuntimeHealth(stored[0]!.extraConfig)?.state).toBe('healthy');
  });

  it('reports the empty list as unhealthy instead of leaving the old reason', async () => {
    const { account } = await seedApiKeyAccount();

    const next = await health.refreshModelDiscoveryRuntimeHealth(account.id);

    expect(next?.state).not.toBe('healthy');
    const stored = await db.select().from(schema.accounts).all();
    expect(health.extractRuntimeHealth(stored[0]!.extraConfig)?.source).toBe('model-discovery');
  });

  it('keeps a disabled account disabled rather than marking it healthy', async () => {
    const { account } = await seedApiKeyAccount();
    await db.insert(schema.modelAvailability).values({
      accountId: account.id,
      modelName: 'gpt-5',
      available: true,
    }).run();
    await db.update(schema.accounts).set({ status: 'disabled' }).run();

    const next = await health.refreshModelDiscoveryRuntimeHealth(account.id);

    expect(next?.state).toBe('disabled');
  });

  it('returns null for an unknown account', async () => {
    await expect(health.refreshModelDiscoveryRuntimeHealth(999_999)).resolves.toBeNull();
  });
});
