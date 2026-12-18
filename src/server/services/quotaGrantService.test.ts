import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: fetchMock };
});

import { readQuotaGrant } from './quotaGrantService.js';
import { createQuotaGrantConfig } from '../shared/siteQuotaGrant.js';

const site = { id: 1, url: 'https://igrok.lvyrix.com', customHeaders: null, customHeadersOverrideRequestHeaders: false, proxyUrl: null };
const account = { accessToken: 'session-token', extraConfig: JSON.stringify({ credentialMode: 'session' }) };

function jsonResponse(body: unknown): Response {
  const text = JSON.stringify(body);
  let sent = false;
  return { ok: true, status: 200, headers: { get: (k: string) => (k === 'content-length' ? String(text.length) : 'application/json') }, body: { getReader: () => ({ read: async () => { if (sent) return { value: undefined, done: true }; sent = true; return { value: new TextEncoder().encode(text), done: false }; }, cancel: async () => {} }) } } as unknown as Response;
}

beforeEach(() => { fetchMock.mockReset(); });

describe('readQuotaGrant', () => {
  it('reads iGrok-style unexpired grants', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: { grants: { records: [
      { available: 922363, expires_at: Math.floor(Date.now() / 1000) + 3600 },
    ] } } }));
    const cfg = createQuotaGrantConfig({ path: '/api/user/checkin', itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at' });
    const summary = await readQuotaGrant({ site, account, config: cfg });
    expect(summary.activeCount).toBe(1);
    expect(summary.amount).toBeCloseTo(922363 / 500000, 5);
  });

  it('strips credential headers then attaches only the account bearer token', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: { grants: { records: [] } } }));
    const cfg = createQuotaGrantConfig({
      path: '/api/user/checkin', itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at',
      headers: { 'x-requested-with': 'XMLHttpRequest' },
    });
    await readQuotaGrant({ site, account, config: cfg });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer session-token');
    expect(headers['x-requested-with']).toBe('XMLHttpRequest');
    for (const key of ['cookie', 'new-api-user', 'x-api-key']) expect(headers[key]).toBeUndefined();
  });

  it('rejects api-key connections and non-json failures', async () => {
    const apiAccount = { accessToken: '', extraConfig: JSON.stringify({ credentialMode: 'apikey' }) };
    const cfg = createQuotaGrantConfig({ path: '/api/user/checkin', itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at' });
    await expect(readQuotaGrant({ site, account: apiAccount, config: cfg })).rejects.toThrow();
    fetchMock.mockResolvedValue({ ok: false, status: 401 } as Response);
    await expect(readQuotaGrant({ site, account, config: cfg })).rejects.toThrow(/HTTP 401/);
  });

  it('rejects a cross-origin grant path', async () => {
    const cfg = createQuotaGrantConfig({ path: '/api/user/checkin', itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at' });
    (cfg.request as { path: string }).path = 'https://evil.example/x';
    await expect(readQuotaGrant({ site, account, config: cfg })).rejects.toThrow();
  });

  it('uses a platform fetcher that returns the parsed payload directly', async () => {
    // The shield/cookie-aware adapter path returns parsed JSON (not a Response);
    // readQuotaGrant must consume it without a bounded read.
    const cfg = createQuotaGrantConfig({ path: '/api/user/checkin', itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at' });
    let seenUrl = '';
    const fetcher = async (url: string) => { seenUrl = url; return { data: { grants: { records: [{ available: 922363, expires_at: Math.floor(Date.now() / 1000) + 3600 }] } } }; };
    const summary = await readQuotaGrant({ site, account, config: cfg, fetcher });
    expect(seenUrl).toBe('https://igrok.lvyrix.com/api/user/checkin');
    expect(summary.activeCount).toBe(1);
    expect(summary.amount).toBeCloseTo(922363 / 500000, 5);
  });

  it('rejects when a platform fetcher returns a non-object payload', async () => {
    const cfg = createQuotaGrantConfig({ path: '/api/user/checkin', itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at' });
    const fetcher = async () => 'not-an-object';
    await expect(readQuotaGrant({ site, account, config: cfg, fetcher })).rejects.toThrow(/not a JSON object/);
  });
});
