import { describe, expect, it } from 'vitest';
import {
  activeGrantAmount,
  computeGrantSummary,
  createQuotaGrantConfig,
  parseGrantExpiryMs,
  parseSiteQuotaGrantConfig,
  readCachedGrantState,
  resolveGrantUrl,
  resolveRouteGateBalance,
  type SiteQuotaGrantConfig,
} from './siteQuotaGrant.js';

const NOW = new Date('2026-12-18T02:00:00.000Z');
const nowSec = Math.floor(NOW.getTime() / 1000);

describe('site quota grant config', () => {
  it('parses an iGrok-style array config', () => {
    const cfg = parseSiteQuotaGrantConfig({
      version: 1, enabled: true, mode: 'sum-unexpired',
      request: { method: 'GET', path: '/api/user/checkin' },
      itemsPath: 'data.grants.records',
      amountPath: 'available',
      expiresAtPath: 'expires_at',
    });
    expect(cfg).toMatchObject({
      itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at',
      divisor: 500000, reserveRequests: 2, allowPermanentOverflow: false,
    });
  });

  it('parses a caroline-style single-object config', () => {
    const cfg = parseSiteQuotaGrantConfig({
      version: 1, enabled: true, mode: 'sum-unexpired',
      request: { method: 'GET', path: '/api/user/checkin' },
      itemsPath: 'data.latest_bonus',
      amountPath: 'remaining_amount',
      expiresAtPath: 'expire_at',
    });
    expect(cfg?.itemsPath).toBe('data.latest_bonus');
  });

  it('rejects unsafe field paths and cross-origin intent', () => {
    expect(() => parseSiteQuotaGrantConfig({
      version: 1, enabled: true, mode: 'sum-unexpired',
      request: { method: 'GET', path: '/api/user/checkin' },
      itemsPath: '__proto__.x', amountPath: 'available', expiresAtPath: 'expire_at',
    })).toThrow();
    expect(() => resolveGrantUrl('https://a.example', '//evil.example/x')).toThrow();
  });
});

describe('computeGrantSummary', () => {
  const cfg: SiteQuotaGrantConfig = parseSiteQuotaGrantConfig({
    version: 1, enabled: true, mode: 'sum-unexpired',
    request: { method: 'GET', path: '/api/user/checkin' },
    itemsPath: 'data.grants.records', amountPath: 'available', expiresAtPath: 'expires_at',
  })!;

  it('sums only unexpired grants and converts quota units (iGrok shape)', () => {
    const payload = { data: { grants: { records: [
      { available: 922363, expires_at: nowSec + 3600 },
      { available: 500000, expires_at: nowSec - 10 },
      { available: 1500000, expires_at: nowSec + 7200 },
    ] } } };
    const summary = computeGrantSummary(payload, cfg, NOW);
    expect(summary.activeCount).toBe(2);
    expect(summary.amount).toBeCloseTo((922363 + 1500000) / 500000, 5);
    expect(summary.expiresAt).toBe((nowSec + 3600) * 1000);
    expect(summary.buckets).toHaveLength(2);
  });

  it('normalises a single object into one grant (caroline shape)', () => {
    const singleCfg = parseSiteQuotaGrantConfig({
      version: 1, enabled: true, mode: 'sum-unexpired',
      request: { method: 'GET', path: '/api/user/checkin' },
      itemsPath: 'data.latest_bonus', amountPath: 'remaining_amount', expiresAtPath: 'expire_at',
    })!;
    const payload = { data: { latest_bonus: { remaining_amount: 1030614, expire_at: nowSec + 1000, status: 'active' } } };
    const summary = computeGrantSummary(payload, singleCfg, NOW);
    expect(summary.activeCount).toBe(1);
    expect(summary.amount).toBeCloseTo(1030614 / 500000, 5);
  });

  it('expires an already-expired single bonus (status expired / past timestamp)', () => {
    const singleCfg = parseSiteQuotaGrantConfig({
      version: 1, enabled: true, mode: 'sum-unexpired',
      request: { method: 'GET', path: '/api/user/checkin' },
      itemsPath: 'data.latest_bonus', amountPath: 'remaining_amount', expiresAtPath: 'expire_at',
    })!;
    const payload = { data: { latest_bonus: { remaining_amount: 1030614, expire_at: nowSec - 5, status: 'expired' } } };
    const summary = computeGrantSummary(payload, singleCfg, NOW);
    expect(summary.amount).toBe(0);
    expect(summary.activeCount).toBe(0);
  });

  it('fails closed on a missing or unparseable expiry', () => {
    const payload = { data: { grants: { records: [
      { available: 999999, expires_at: 'not-a-time' },
      { available: 999999 },
    ] } } };
    expect(computeGrantSummary(payload, cfg, NOW).amount).toBe(0);
  });

  it('applies maxAmount cap and divisor', () => {
    const capped = parseSiteQuotaGrantConfig({
      version: 1, enabled: true, mode: 'sum-unexpired',
      request: { method: 'GET', path: '/api/user/checkin' },
      itemsPath: 'records', amountPath: 'amount', expiresAtPath: 'expires_at', divisor: 100, maxAmount: 5,
    })!;
    const payload = { records: [{ amount: 10000, expires_at: nowSec + 100 }] };
    expect(computeGrantSummary(payload, capped, NOW).amount).toBe(5);
  });

  it('treats a grant inside the expiry buffer as unusable', () => {
    const buffered = parseSiteQuotaGrantConfig({
      version: 1, enabled: true, mode: 'sum-unexpired',
      request: { method: 'GET', path: '/api/user/checkin' },
      itemsPath: 'records', amountPath: 'amount', expiresAtPath: 'expires_at',
      expiryBufferSeconds: 600,
    })!;
    const payload = { records: [
      { amount: 500000, expires_at: nowSec + 300 },
      { amount: 500000, expires_at: nowSec + 900 },
    ] };
    const summary = computeGrantSummary(payload, buffered, NOW);
    expect(summary.activeCount).toBe(1);
    expect(summary.amount).toBe(1);
    expect(summary.bufferMs).toBe(600000);
  });
});

describe('resolveRouteGateBalance (gate B)', () => {
  const cfg = createQuotaGrantConfig({
    path: '/api/user/checkin', itemsPath: 'data.grants.records',
    amountPath: 'available', expiresAtPath: 'expires_at',
  });
  const cached = (payload: unknown) => {
    const summary = computeGrantSummary(payload, cfg, NOW);
    return JSON.stringify({ quotaGrant: summary });
  };
  const extra = cached({ data: { grants: { records: [
    { available: 920000, expires_at: nowSec + 3600 },
  ] } } });

  it('gates on grants only: the permanent balance never joins (default B)', () => {
    const gate = resolveRouteGateBalance({
      account: { balance: 14.71, extraConfig: extra },
      nowMs: NOW.getTime(),
      unitCost: 0.01,
    });
    // grant 1.84 - reserve 2×0.01 = 1.82; permanent 14.71 excluded.
    expect(gate).toBeCloseTo(1.82, 5);
  });

  it('drops to a negative gate once every bucket has expired', () => {
    const later = NOW.getTime() + 3_600_000;
    const gate = resolveRouteGateBalance({
      account: { balance: 14.71, extraConfig: extra },
      nowMs: later,
      unitCost: 0.01,
    });
    expect(gate).toBeLessThanOrEqual(0);
  });

  it('keeps a negative permanent balance out of the gate (caroline)', () => {
    // Grants expired: gate B reads grants only → 0 (never the -0.27 permanent).
    const negative = JSON.stringify({ quotaGrant: { buckets: [{ amount: 2.06, expiresAt: NOW.getTime() - 1 }], bufferMs: 0, reserveRequests: 2, allowPermanentOverflow: false } });
    expect(resolveRouteGateBalance({ account: { balance: -0.27, extraConfig: negative }, nowMs: NOW.getTime() }))
      .toBe(0);
  });

  it('subtract request-granular spend from the cached buckets', () => {
    const gate = resolveRouteGateBalance({
      account: { balance: 14.71, extraConfig: extra },
      nowMs: NOW.getTime(),
      spentSinceSync: 1.5,
      unitCost: 0.01,
    });
    expect(gate).toBeCloseTo(1.84 - 1.5 - 0.02, 5);
  });

  it('applies the reserve floor from the cached config', () => {
    const cfg5 = createQuotaGrantConfig({
      path: '/api/user/checkin', itemsPath: 'records',
      amountPath: 'amount', expiresAtPath: 'expires_at', reserveRequests: 5,
    });
    const summary = computeGrantSummary({ records: [{ amount: 500000, expires_at: nowSec + 3600 }] }, cfg5, NOW);
    const extra5 = JSON.stringify({ quotaGrant: summary });
    // grant 1.0 - reserve 5×0.05 = 0.75
    expect(resolveRouteGateBalance({ account: { balance: 9, extraConfig: extra5 }, nowMs: NOW.getTime(), unitCost: 0.05 }))
      .toBeCloseTo(0.75, 5);
  });

  it('overflows into the permanent balance only when explicitly allowed', () => {
    const overflowCfg = createQuotaGrantConfig({
      path: '/api/user/checkin', itemsPath: 'records',
      amountPath: 'amount', expiresAtPath: 'expires_at', allowPermanentOverflow: true,
    });
    const summary = computeGrantSummary({ records: [{ amount: 920000, expires_at: nowSec + 3600 }] }, overflowCfg, NOW);
    const extraOverflow = JSON.stringify({ quotaGrant: summary });
    const gate = resolveRouteGateBalance({
      account: { balance: 14.71, extraConfig: extraOverflow }, nowMs: NOW.getTime(), unitCost: 0.01,
    });
    expect(gate).toBeCloseTo(1.84 + 14.71 - 0.02, 5);
  });

  it('falls back to the raw balance for accounts without a grant cache', () => {
    expect(resolveRouteGateBalance({ account: { balance: 9.5, extraConfig: null }, nowMs: NOW.getTime() })).toBe(9.5);
    expect(resolveRouteGateBalance({ account: { balance: 9.5 }, nowMs: NOW.getTime() })).toBe(9.5);
  });

  it('free requests are never excluded by the gate (0 unit cost)', () => {
    const gate = resolveRouteGateBalance({
      account: { balance: -1, extraConfig: extra }, nowMs: NOW.getTime(), unitCost: 0,
    });
    // grant 1.84, no reserve cost, no spend → still positive
    expect(gate).toBeCloseTo(1.84, 5);
  });
});

describe('cached grant state', () => {
  it('round-trips buckets, buffer, reserve and overflow flag', () => {
    const cfg = createQuotaGrantConfig({
      path: '/api/user/checkin', itemsPath: 'data.grants.records',
      amountPath: 'available', expiresAtPath: 'expires_at',
      expiryBufferSeconds: 300, reserveRequests: 3, allowPermanentOverflow: true,
    });
    const summary = computeGrantSummary(
      { data: { grants: { records: [{ available: 922363, expires_at: nowSec + 3600 }] } } },
      cfg, NOW,
    );
    const state = readCachedGrantState(JSON.stringify({ quotaGrant: summary }));
    expect(state?.bufferMs).toBe(300000);
    expect(state?.reserveRequests).toBe(3);
    expect(state?.allowPermanentOverflow).toBe(true);
    expect(activeGrantAmount(state?.buckets, NOW.getTime(), state?.bufferMs)).toBeCloseTo(1.844726, 5);
  });

  it('returns null for missing or malformed caches', () => {
    expect(readCachedGrantState(null)).toBeNull();
    expect(readCachedGrantState('{}')).toBeNull();
    expect(readCachedGrantState('not-json')).toBeNull();
  });
});

describe('parseGrantExpiryMs', () => {
  it('treats small numbers as unix seconds and large as milliseconds', () => {
    expect(parseGrantExpiryMs(1797612546)).toBe(1797612546 * 1000);
    expect(parseGrantExpiryMs(1797612546000)).toBe(1797612546000);
  });
});

describe('createQuotaGrantConfig', () => {
  it('creates a valid config from user-supplied paths', () => {
    const cfg = createQuotaGrantConfig({
      path: '/api/user/checkin', itemsPath: 'data.grants.records',
      amountPath: 'available', expiresAtPath: 'expires_at',
    });
    expect(cfg).toMatchObject({ version: 1, mode: 'sum-unexpired', divisor: 500000 });
  });
});
