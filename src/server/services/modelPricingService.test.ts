import { describe, expect, it, beforeEach } from 'vitest';
import {
  calculateModelUsageBreakdown,
  calculateModelUsageCost,
  estimateWithModelsDevOrFallback,
  fallbackTokenCost,
  type PricingModel,
} from './modelPricingService.js';
import { __setModelsDevPricesForTests } from './modelPriceCatalogService.js';
import type { EstimateProxyCostInput } from './modelPricingService.js';

describe('modelPricingService', () => {
  it('calculates token-based cost from model ratio and completion ratio', () => {
    const model: PricingModel = {
      modelName: 'gpt-4o',
      quotaType: 0,
      modelRatio: 2,
      completionRatio: 1.5,
      modelPrice: null,
      enableGroups: ['vip'],
    };

    const cost = calculateModelUsageCost(
      model,
      {
        promptTokens: 1000,
        completionTokens: 500,
        totalTokens: 1500,
      },
      { default: 1, vip: 2 },
    );

    expect(cost).toBe(0.014);
  });

  it('uses the token-bound group over the model enableGroups order', () => {
    // glm goes to a user whose token is bound to "vercel glm" at 0.1×,
    // not the default group at 4×. The catalog's enableGroups order
    // would incorrectly pick default (4×) if we didn't know the binding.
    const model: PricingModel = {
      modelName: 'glm-5.2',
      quotaType: 0,
      modelRatio: 0.7,
      completionRatio: 3.142857,
      cacheRatio: 1,
      cacheCreationRatio: 1,
      modelPrice: null,
      enableGroups: ['default', 'vercel glm'],
    };
    const groupRatio = { default: 4, 'vercel glm': 0.1 };

    const withTokenGroup = calculateModelUsageCost(
      model,
      { promptTokens: 419, completionTokens: 262, totalTokens: 681 },
      groupRatio,
      'vercel glm',
    );
    const withoutTokenGroup = calculateModelUsageCost(
      model,
      { promptTokens: 419, completionTokens: 262, totalTokens: 681 },
      groupRatio,
    );

    // Without tokenGroup: default group (4×) → much higher cost.
    // (419 × 1.4 + 262 × 4.4) × 4 / 1e6 ≈ 0.006957
    expect(withoutTokenGroup).toBeCloseTo(0.006957, 4);
    // With tokenGroup: vercel glm (0.1×) → 40× cheaper, matches upstream.
    expect(withTokenGroup).toBeCloseTo(0.000174, 6);
    expect(withTokenGroup).toBeLessThan(withoutTokenGroup);
  });

  it('records the reasoning split without adding it to the billed output', () => {
    const model: PricingModel = {
      modelName: 'reasoner',
      quotaType: 0,
      modelRatio: 1,
      completionRatio: 2,
      modelPrice: null,
      enableGroups: ['default'],
    };
    const usage = { promptTokens: 100, completionTokens: 50, totalTokens: 150 };
    const withSplit = calculateModelUsageBreakdown(model, { ...usage, reasoningTokens: 40 }, { default: 1 });
    const withoutSplit = calculateModelUsageBreakdown(model, usage, { default: 1 });

    expect(withSplit?.usage.reasoningTokens).toBe(40);
    // Reasoning lives inside completionTokens, so the amount is unchanged.
    expect(withSplit?.breakdown.totalCost).toBe(withoutSplit?.breakdown.totalCost);
    expect(withSplit?.breakdown.outputCost).toBe(withoutSplit?.breakdown.outputCost);
    // A bogus split larger than the completion count is clamped.
    expect(calculateModelUsageBreakdown(model, { ...usage, reasoningTokens: 999 }, { default: 1 })?.usage.reasoningTokens).toBe(50);
  });

  it('passes tokenGroup through calculateModelUsageBreakdown', () => {
    // The list view shows breakdown.totalCost — it must honour the token
    // binding too, not just the standalone estimateProxyCost number.
    const details = calculateModelUsageBreakdown(
      {
        modelName: 'glm-5.2',
        quotaType: 0,
        modelRatio: 0.7,
        completionRatio: 3.142857,
        cacheRatio: 1,
        cacheCreationRatio: 1,
        modelPrice: null,
        enableGroups: ['default', 'vercel glm'],
      },
      { promptTokens: 585, completionTokens: 289, totalTokens: 874 },
      { default: 4, 'vercel glm': 0.1 },
      'vercel glm',
    );
    expect(details?.pricing.groupRatio).toBe(0.1);
  });

  it('falls back to total tokens when split token usage is missing', () => {
    const model: PricingModel = {
      modelName: 'claude-sonnet',
      quotaType: 0,
      modelRatio: 1,
      completionRatio: 2,
      modelPrice: null,
      enableGroups: ['default'],
    };

    const cost = calculateModelUsageCost(
      model,
      {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 2000,
      },
      { default: 1 },
    );

    expect(cost).toBe(0.004);
  });

  it('calculates per-call cost when quota type is call-based', () => {
    const model: PricingModel = {
      modelName: 'gpt-image-1',
      quotaType: 1,
      modelRatio: 1,
      completionRatio: 1,
      modelPrice: 0.3,
      enableGroups: ['vip'],
    };

    const cost = calculateModelUsageCost(
      model,
      {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      { default: 1, vip: 1.5 },
    );

    expect(cost).toBe(0.45);
  });

  it('calculates times-based per-call cost from input ratio only', () => {
    const model: PricingModel = {
      modelName: 'flux-kontext-pro',
      quotaType: 1,
      modelRatio: 1,
      completionRatio: 1,
      modelPrice: { input: 1, output: 3 },
      enableGroups: ['vip'],
    };

    const cost = calculateModelUsageCost(
      model,
      {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      { default: 1, vip: 2 },
    );

    expect(cost).toBe(0.004);
  });

  it('splits cache read and cache creation costs from prompt cost', () => {
    const model: PricingModel = {
      modelName: 'gpt-4o',
      quotaType: 0,
      modelRatio: 2.5,
      completionRatio: 5,
      cacheRatio: 0.1,
      cacheCreationRatio: 1.25,
      modelPrice: null,
      enableGroups: ['default'],
    };

    const detail = calculateModelUsageBreakdown(
      model,
      {
        promptTokens: 146638,
        completionTokens: 172,
        totalTokens: 146810,
        cacheReadTokens: 145692,
        cacheCreationTokens: 945,
        promptTokensIncludeCache: true,
      },
      { default: 1 },
    );

    expect(detail).toMatchObject({
      usage: {
        billablePromptTokens: 1,
        cacheReadTokens: 145692,
        cacheCreationTokens: 945,
      },
      pricing: {
        modelRatio: 2.5,
        completionRatio: 5,
        cacheRatio: 0.1,
        cacheCreationRatio: 1.25,
        groupRatio: 1,
      },
      breakdown: {
        inputPerMillion: 5,
        outputPerMillion: 25,
        cacheReadPerMillion: 0.5,
        cacheCreationPerMillion: 6.25,
        inputCost: 0.000005,
        outputCost: 0.0043,
        cacheReadCost: 0.072846,
        cacheCreationCost: 0.005906,
        totalCost: 0.083057,
      },
    });
  });

  it('keeps prompt tokens intact when upstream reports cache tokens separately', () => {
    const model: PricingModel = {
      modelName: 'claude-sonnet',
      quotaType: 0,
      modelRatio: 3,
      completionRatio: 5,
      cacheRatio: 0.3,
      cacheCreationRatio: 1.25,
      modelPrice: null,
      enableGroups: ['default'],
    };

    const cost = calculateModelUsageCost(
      model,
      {
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cacheReadTokens: 1000,
        cacheCreationTokens: 40,
        promptTokensIncludeCache: false,
      },
      { default: 1 },
    );

    expect(cost).toBe(0.00372);
  });

  it('uses platform-specific fallback token divisor', () => {
    expect(fallbackTokenCost(1500, 'new-api')).toBe(0.003);
    expect(fallbackTokenCost(1500, 'new-api')).toBe(0.003);
  });

  describe('estimateWithModelsDevOrFallback (models.dev middle tier)', () => {
    const baseInput: EstimateProxyCostInput = {
      site: { id: 1, url: 'https://api.example.com', platform: 'openai' },
      account: { id: 1 },
      modelName: 'gpt-4o',
    };

    beforeEach(() => {
      __setModelsDevPricesForTests(
        new Map([['gpt-4o', { input: 2.5, output: 10, cacheRead: 1.25 }]]),
      );
    });

    it('bills by official models.dev price when upstream pricing is absent (1M+1M = $12.5)', () => {
      const cost = estimateWithModelsDevOrFallback(
        baseInput,
        { promptTokens: 1_000_000, completionTokens: 1_000_000, totalTokens: 2_000_000 },
        2_000_000,
      );
      expect(cost).toBe(12.5);
    });

    it('deducts cache-read tokens from billable prompt tokens', () => {
      const cost = estimateWithModelsDevOrFallback(
        baseInput,
        {
          promptTokens: 1_000_000,
          completionTokens: 1_000_000,
          totalTokens: 2_000_000,
          cacheReadTokens: 500_000,
          promptTokensIncludeCache: true,
        },
        2_000_000,
      );
      // input: 0.5M billable × 2.5 = 1.25; cache read: 0.5M × 1.25 = 0.625; output: 1M × 10 = 10
      expect(cost).toBe(11.875);
    });

    it('falls back to the flat token divisor when the model is not in the catalog', () => {
      const input = { ...baseInput, modelName: 'unknown-model' };
      const cost = estimateWithModelsDevOrFallback(
        input,
        { promptTokens: 1_000_000, completionTokens: 1_000_000, totalTokens: 2_000_000 },
        2_000_000,
      );
      expect(cost).toBe(fallbackTokenCost(2_000_000, 'openai'));
    });
  });

  describe('tiered_expr billing (NewAPI billing_mode=tiered_expr)', () => {
    // luna upstream bill: 77,995 prompt + 130 completion → $0.3151
    // expr: len <= 272000 ? tier("<=272K", p*1 + c*6 + cr*0.1) : tier(">272K", p*2 + c*9 + cr*0.2)
    const luna: PricingModel = {
      modelName: 'gpt-5.6-luna',
      quotaType: 0,
      modelRatio: 37.5,
      completionRatio: 6,
      cacheRatio: 0.1,
      cacheCreationRatio: 1.25,
      modelPrice: null,
      enableGroups: ['codex', 'default'],
      billingMode: 'tiered_expr',
      billingExpr:
        'len <= 272000 ? tier("<=272K", p * 1 + c * 6 + cr * 0.1) : tier(">272K", p * 2 + c * 9 + cr * 0.2)',
    };

    it('settles the upstream luna bill exactly (default group ratio 4)', () => {
      const cost = calculateModelUsageCost(
        luna,
        {
          promptTokens: 77995,
          completionTokens: 130,
          totalTokens: 78125,
        },
        { default: 4 },
      );
      // (77995*1 + 130*6) * 4 / 1e6 = 78775 * 4 / 1e6 = 0.3151
      expect(cost).toBeCloseTo(0.3151, 4);
    });

    it('handles the >272K tier (p*2 + c*9)', () => {
      const cost = calculateModelUsageCost(
        luna,
        {
          promptTokens: 300_000,
          completionTokens: 10_000,
          totalTokens: 310_000,
        },
        { default: 4 },
      );
      // (300000*2 + 10000*9) * 4 / 1e6 = 690000 * 4 / 1e6 = 2.76
      expect(cost).toBeCloseTo(2.76, 4);
    });

    it('exposes breakdown totalCost matching the settlement amount', () => {
      const details = calculateModelUsageBreakdown(
        luna,
        {
          promptTokens: 77995,
          completionTokens: 130,
          totalTokens: 78125,
        },
        { default: 4 },
      );
      expect(details).not.toBeNull();
      expect(details!.breakdown.totalCost).toBeCloseTo(0.3151, 4);
    });

    it('respects the group multiplier (default=1 vs default=4)', () => {
      const costOne = calculateModelUsageCost(
        luna,
        { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 },
        { default: 1 },
      );
      const costFour = calculateModelUsageCost(
        luna,
        { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 },
        { default: 4 },
      );
      expect(costFour).toBeCloseTo(costOne * 4, 6);
    });

    it('supports caroline fixed-probe tier (200000 quota = $0.2/req)', () => {
      const probeModel: PricingModel = {
        modelName: 'gpt-5.6-sol',
        quotaType: 0,
        modelRatio: 0.75,
        completionRatio: 6,
        modelPrice: null,
        enableGroups: ['default'],
        billingMode: 'tiered_expr',
        billingExpr: 'len > 0 && len < 2500 ? tier("probe", 200000) : tier("normal", p * 1 + c * 6 + cr * 0.5)',
      };
      const cost = calculateModelUsageCost(
        probeModel,
        { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
        { default: 1 },
      );
      // 200000 * 1 / 1e6 = 0.2
      expect(cost).toBeCloseTo(0.2, 4);
    });

    it('supports NewAPI fixed() per-request pricing leaves (tier("request", fixed(1)) = $1/req)', () => {
      const requestModel: PricingModel = {
        modelName: 'grok-imagine-image',
        quotaType: 0,
        modelRatio: 1,
        completionRatio: 1,
        modelPrice: null,
        enableGroups: ['default'],
        billingMode: 'tiered_expr',
        billingExpr: 'tier("request", fixed(1))',
      };
      // fixed(1) = $1 per request regardless of token usage; 1e6 cost × ratio 1 / 1e6 = 1.
      const cost = calculateModelUsageCost(
        requestModel,
        { promptTokens: 500_000, completionTokens: 500_000, totalTokens: 1_000_000 },
        { default: 1 },
      );
      expect(cost).toBeCloseTo(1, 6);
      // The multiplier still applies.
      const doubled = calculateModelUsageCost(
        requestModel,
        { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        { default: 2 },
      );
      expect(doubled).toBeCloseTo(2, 6);
    });

    it('supports NewAPI time helper functions used by production pricing expressions', () => {
      const model: PricingModel = {
        modelName: 'time-aware',
        quotaType: 0,
        modelRatio: 1,
        completionRatio: 1,
        modelPrice: null,
        enableGroups: ['default'],
        billingMode: 'tiered_expr',
        billingExpr: 'hour("UTC") >= 0 ? tier("time", p + c + max(cr, 0)) : tier("fallback", 0)',
      };
      const cost = calculateModelUsageCost(
        model,
        { promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 5 },
        { default: 1 },
      );
      expect(cost).toBeCloseTo(0.00012, 8);
    });

    it('does not double-charge cache reads in a tiered expression (iGrok peak tier)', () => {
      const model: PricingModel = {
        modelName: 'deepseek-v4.1-flash',
        quotaType: 0,
        modelRatio: 37.5,
        completionRatio: 1,
        cacheRatio: 1,
        modelPrice: null,
        enableGroups: ['default'],
        billingMode: 'tiered_expr',
        billingExpr: 'tier("peak", p * 2 + c * 8 + cr * 0.1)',
      };
      const usage = {
        promptTokens: 365_239,
        completionTokens: 2_033,
        totalTokens: 367_272,
        cacheReadTokens: 365_056,
        promptTokensIncludeCache: true,
      };
      // Upstream: (183*2 + 2033*8 + 365056*0.1) * 0.95 / 1e6 = 0.0504788.
      const cost = calculateModelUsageCost(model, usage, { default: 0.95 });
      expect(cost).toBeCloseTo(0.050479, 6);
      const details = calculateModelUsageBreakdown(model, usage, { default: 0.95 });
      expect(details?.usage.billablePromptTokens).toBe(183);
      expect(details?.breakdown.totalCost).toBeCloseTo(0.050479, 6);
    });

    it('counts an exclusive prompt plus cache in len, and bills p without cache', () => {
      const model: PricingModel = {
        modelName: 'deepseek-v4.1-flash',
        quotaType: 0,
        modelRatio: 37.5,
        completionRatio: 1,
        cacheRatio: 1,
        modelPrice: null,
        enableGroups: ['default'],
        billingMode: 'tiered_expr',
        billingExpr: 'len <= 200000 ? tier("base", p * 2 + c * 8 + cr * 0.1) : tier("peak", p * 2 + c * 8 + cr * 0.1)',
      };
      const usage = {
        promptTokens: 183,
        completionTokens: 2_033,
        totalTokens: 367_272,
        cacheReadTokens: 365_056,
        promptTokensIncludeCache: false,
      };
      const details = calculateModelUsageBreakdown(model, usage, { default: 1 });
      expect(details?.usage.billablePromptTokens).toBe(183);
      expect(details?.breakdown.totalCost).toBeCloseTo(0.053136, 6);
    });

    it('supports cache and multimodal variables from the NewAPI expression contract', () => {
      const model: PricingModel = {
        modelName: 'extended-vars',
        quotaType: 0,
        modelRatio: 1,
        completionRatio: 1,
        modelPrice: null,
        enableGroups: ['default'],
        billingMode: 'tiered_expr',
        billingExpr: 'tier("extended", p + c + cc + cc1h + img + img_o + ai + ao)',
      };
      expect(() => calculateModelUsageCost(
        model,
        { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        { default: 1 },
      )).not.toThrow();
    });
  });
});

describe('NewAPI auto group resolution', () => {
  // From iGrok's real /api/pricing: auto is a marker (ratio 1 placeholder);
  // the effective ratio is the first auto_groups candidate the model allows.
  const groupRatio = { auto: 1, default: 0.35, gpt: 1, '国模-Lite': 0.95, '国模-Pro': 1, '对话分组': 10 };
  const autoGroups = ['default', '国模-Lite', '国模-Pro'];

  const grok: PricingModel = {
    modelName: 'grok-4.7',
    quotaType: 0,
    modelRatio: 37.5,
    completionRatio: 1,
    modelPrice: null,
    enableGroups: ['default', '对话分组'],
    billingMode: 'tiered_expr',
    billingExpr: 'tier("standard", p * 2 + c * 6 + cr * 0.5)',
  };

  it('resolves auto to the first auto_groups candidate the model is enabled in (default 0.35)', () => {
    const details = calculateModelUsageBreakdown(
      grok,
      {
        promptTokens: 22_157,
        completionTokens: 100,
        totalTokens: 22_257,
        cacheReadTokens: 21_888,
        promptTokensIncludeCache: true,
      },
      groupRatio,
      'auto',
      autoGroups,
    );
    // p=269, c=100, cr=21888 → (538+600+10944)*0.35/1e6 = 0.0042287
    expect(details?.pricing.groupRatio).toBe(0.35);
    expect(details?.breakdown.totalCost).toBeCloseTo(0.004229, 6);
  });

  it('falls through to a later auto_groups candidate when the model is not in the first', () => {
    const deepseek: PricingModel = {
      ...grok,
      modelName: 'deepseek-v4.1-flash',
      enableGroups: ['国模-Lite'],
      billingExpr: 'tier("lite", p * 2 + c * 8 + cr * 0.1)',
    };
    const details = calculateModelUsageBreakdown(
      deepseek,
      {
        promptTokens: 365,
        completionTokens: 242,
        totalTokens: 607,
        cacheReadTokens: 331,
        promptTokensIncludeCache: true,
      },
      groupRatio,
      'auto',
      autoGroups,
    );
    expect(details?.pricing.groupRatio).toBe(0.95);
  });

  it('never uses the auto placeholder ratio even without auto_groups data', () => {
    const details = calculateModelUsageBreakdown(
      grok,
      { promptTokens: 1000, completionTokens: 100, totalTokens: 1100 },
      groupRatio,
      'auto',
      undefined,
    );
    expect(details?.pricing.groupRatio).not.toBe(1);
    expect(details?.pricing.groupRatio).toBe(0.35);
  });
});

describe('models.dev cache ratio fallback for site-quoted models', () => {
  // The AgentRouter shape: a relay table quoting model/completion ratios
  // but no cache dimension at all.
  const siteModel: PricingModel = {
    modelName: 'deepseek-v4.1-flash',
    quotaType: 0,
    modelRatio: 4,
    completionRatio: 4,
    modelPrice: null,
    enableGroups: ['default'],
  };
  const cacheHeavyUsage = {
    promptTokens: 199_627,
    completionTokens: 242,
    totalTokens: 199_869,
    cacheReadTokens: 199_296,
    promptTokensIncludeCache: true,
  };

  it('prices cache reads at the catalog ratio instead of the full input price', () => {
    __setModelsDevPricesForTests(new Map([
      ['deepseek-v4.1-flash', { input: 0.135, output: 0.54, cacheRead: 0.007 }],
    ]));
    const details = calculateModelUsageBreakdown(siteModel, cacheHeavyUsage, { default: 1 });
    expect(details).not.toBeNull();
    if (!details) return;
    // 0.007 / 0.135 ≈ 0.0519 — scale-invariant, applied to the site's price.
    expect(details.pricing.cacheRatio).toBeCloseTo(0.007 / 0.135, 10);
    // 4 × 0.0519 × 2 ≈ 0.4148 per 1M — not the old full-price 8.
    expect(details.breakdown.cacheReadPerMillion).toBeCloseTo(4 * (0.007 / 0.135) * 2, 4);
    expect(details.breakdown.cacheReadCost).toBeCloseTo(
      (199_296 / 1_000_000) * 4 * (0.007 / 0.135) * 2, 4,
    );
  });

  it('lets a cache_ratio quoted by the site win over the catalog', () => {
    __setModelsDevPricesForTests(new Map([
      ['deepseek-v4.1-flash', { input: 0.135, output: 0.54, cacheRead: 0.007 }],
    ]));
    const details = calculateModelUsageBreakdown(
      { ...siteModel, cacheRatio: 0.5 },
      cacheHeavyUsage,
      { default: 1 },
    );
    expect(details?.pricing.cacheRatio).toBe(0.5);
    expect(details?.breakdown.cacheReadPerMillion).toBe(4);
  });

  it('falls back to 1 when neither the site nor the catalog quotes a cache price', () => {
    __setModelsDevPricesForTests(new Map());
    const details = calculateModelUsageBreakdown(siteModel, cacheHeavyUsage, { default: 1 });
    expect(details?.pricing.cacheRatio).toBe(1);
    expect(details?.breakdown.cacheReadPerMillion).toBe(8);
  });

  it('also derives the cache-creation ratio from the catalog', () => {
    __setModelsDevPricesForTests(new Map([
      ['claude-x', { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
    ]));
    const details = calculateModelUsageBreakdown(
      { ...siteModel, modelName: 'claude-x', modelRatio: 1.5, completionRatio: 5 },
      { ...cacheHeavyUsage, cacheReadTokens: 0, cacheCreationTokens: 1000 },
      { default: 1 },
    );
    expect(details?.pricing.cacheCreationRatio).toBeCloseTo(1.25, 10);
  });
});
