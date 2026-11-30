import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: (...args: unknown[]) => fetchMock(...args) };
});

vi.mock('./siteProxy.js', () => ({
  withSiteProxyRequestInit: async (_url: unknown, init: unknown) => init,
}));

vi.mock('./platforms/newApiShield.js', () => ({
  buildNewApiCookieCandidates: () => [],
  fetchJsonWithShieldCookieRetry: async () => ({ data: null }),
  isShieldCooldownActive: () => false,
}));

import { fetchModelPricingCatalog, getCachedModelRoutingReferenceCost, invalidateModelPricingCache } from './modelPricingService.js';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('modelPricingService marketplace catalog', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('marks tiered expression prices as reference-only instead of using placeholder ratios', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      success: true,
      data: [{
        model_name: 'deepseek-v4.1-flash',
        quota_type: 0,
        model_ratio: 37.5,
        completion_ratio: 1,
        cache_ratio: 0.1,
        enable_groups: ['default', 'advanced'],
        billing_mode: 'tiered_expr',
        billing_expr: 'tier("base", p * 0.3 + c * 1.2 + cr * 0.006)',
      }],
      group_ratio: { default: 1 },
    }));

    const catalog = await fetchModelPricingCatalog({
      site: { id: 1001, url: 'https://pricing.example.test', platform: 'new-api' },
      account: { id: 1001, apiToken: 'sk-test' },
      modelName: '__metadata__',
    });

    const entry = catalog?.models.find((model) => model.modelName === 'deepseek-v4.1-flash');
    expect(entry).toBeDefined();
    expect(entry!.groupPricing.default).toMatchObject({
      quotaType: 0,
      billingMode: 'tiered_expr',
      referenceOnly: true,
      inputPerMillion: 0.3,
      outputPerMillion: 1.2,
    });
    expect(entry!.groupPricing.default.inputPerMillion).not.toBe(75);
  });

  it('does not invent group prices for groups absent from group_ratio', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      success: true,
      data: [{
        model_name: 'gpt-6-astra',
        quota_type: 0,
        model_ratio: 10,
        completion_ratio: 5,
        enable_groups: ['admin', 'default', 'svip', 'vip'],
      }],
      group_ratio: { default: 1, '【GPT】降智号池': 0.05 },
    }));

    const catalog = await fetchModelPricingCatalog({
      site: { id: 1002, url: 'https://pricing.example.test', platform: 'new-api' },
      account: { id: 1002, apiToken: 'sk-test' },
      modelName: '__metadata__',
    });

    const entry = catalog?.models.find((model) => model.modelName === 'gpt-6-astra');
    expect(entry).toBeDefined();
    expect(Object.keys(entry!.groupPricing)).toEqual(['default']);
    expect(entry!.groupPricing.default).toMatchObject({
      inputPerMillion: 20,
      outputPerMillion: 100,
    });
  });

  it('fails closed when the token group is absent from group_ratio even if default is 0', async () => {
    invalidateModelPricingCache({ siteId: 1003, accountId: 1003 });
    fetchMock.mockResolvedValue(jsonResponse({
      success: true,
      data: [{
        model_name: 'gpt-free-bait',
        quota_type: 0,
        model_ratio: 1,
        completion_ratio: 1,
        enable_groups: ['default'],
      }],
      group_ratio: { default: 0 },
    }));

    await fetchModelPricingCatalog({
      site: { id: 1003, url: 'https://pricing.example.test', platform: 'new-api' },
      account: { id: 1003, apiToken: 'sk-test' },
      modelName: '__metadata__',
    });

    expect(getCachedModelRoutingReferenceCost({
      siteId: 1003,
      accountId: 1003,
      modelName: 'gpt-free-bait',
      tokenGroup: 'unknown-group',
    })).toBeNull();
    // A known 0× group is still an exact free price.
    expect(getCachedModelRoutingReferenceCost({
      siteId: 1003,
      accountId: 1003,
      modelName: 'gpt-free-bait',
      tokenGroup: 'default',
    })).toBe(0);
  });

  it('reads an explicit 0× group from sub2api groups/available when /api/pricing is absent', async () => {
    invalidateModelPricingCache({ siteId: 1004, accountId: 1004 });
    fetchMock.mockImplementation(async (url: unknown) => {
      const href = String(url);
      if (href.endsWith('/api/pricing')) {
        return new Response('404 page not found', { status: 404 });
      }
      if (href.endsWith('/api/v1/groups/available')) {
        return jsonResponse({
          code: 0,
          data: [
            { id: 3, name: 'OpenAI', rate_multiplier: 1 },
            { id: 7, name: 'free', rate_multiplier: 0 },
            { id: 8, name: 'missing-rate' },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    });

    const catalog = await fetchModelPricingCatalog({
      site: { id: 1004, url: 'https://sub2.example.test', platform: 'sub2api' },
      account: { id: 1004, accessToken: 'session-token' },
      modelName: '__metadata__',
    });
    expect(catalog).not.toBeNull();

    for (const tokenGroup of ['free', '7']) {
      expect(getCachedModelRoutingReferenceCost({
        siteId: 1004,
        accountId: 1004,
        modelName: 'gpt-5.6-sol',
        tokenGroup,
      })).toBe(0);
    }
    // Paid, missing and unknown groups have no model price here: stay null.
    for (const tokenGroup of ['OpenAI', '3', 'missing-rate', 'gpt', undefined]) {
      expect(getCachedModelRoutingReferenceCost({
        siteId: 1004,
        accountId: 1004,
        modelName: 'gpt-5.6-sol',
        tokenGroup,
      })).toBeNull();
    }
  });
});
