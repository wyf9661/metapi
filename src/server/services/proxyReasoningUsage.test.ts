import { describe, expect, it } from 'vitest';
import { parseProxyUsage, mergeProxyUsage, hasProxyUsagePayload } from './proxyUsageParser.js';
import { resolveProxyLogBilling } from './proxyBilling.js';
import { vi } from 'vitest';

const estimate = vi.hoisted(() => vi.fn(async () => 1));
const details = vi.hoisted(() => vi.fn(async () => ({ usage: { completionTokens: 30 }, breakdown: { totalCost: 1 } })));
vi.mock('./modelPricingService.js', () => ({ estimateProxyCost: estimate, buildProxyBillingDetails: details }));

describe('reasoning token accounting', () => {
  it.each([
    { thinking_tokens: 12 },
    { thinkingTokens: '12' },
    { reasoning_tokens: 12 },
    { completion_tokens_details: { reasoning_tokens: 12 } },
    { output_tokens_details: { reasoning_tokens: 12 } },
  ])('keeps reasoning as a subset of completion tokens: %j', (alias) => {
    expect(parseProxyUsage({ usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50, ...alias } })).toMatchObject({
      promptTokens: 20, completionTokens: 30, totalTokens: 50, reasoningTokens: 12,
    });
    expect(hasProxyUsagePayload({ usage: alias })).toBe(true);
  });

  it('prefers standard details over a conflicting thinking alias and ignores invalid counts', () => {
    expect(parseProxyUsage({ usage: { output_tokens: 30, thinking_tokens: 12, output_tokens_details: { reasoning_tokens: 8 } } }).reasoningTokens).toBe(8);
    for (const value of [-1, Infinity, NaN, 'invalid']) {
      expect(parseProxyUsage({ usage: { thinking_tokens: value } }).reasoningTokens ?? 0).toBe(0);
    }
  });

  it('retains an earlier reasoning snapshot when a larger terminal usage omits the split', () => {
    const early = parseProxyUsage({ usage: { completion_tokens: 20, thinking_tokens: 12 } });
    const terminal = parseProxyUsage({ response: { usage: { input_tokens: 30, output_tokens: 40, total_tokens: 70 } } });
    const merged = mergeProxyUsage(early, terminal);
    expect(merged).toMatchObject({ promptTokens: 30, completionTokens: 40, totalTokens: 70, reasoningTokens: 12 });
    expect(mergeProxyUsage(merged, early).reasoningTokens).toBe(12);
  });

  it('persists the split in billing details without charging it twice or requiring new schema', async () => {
    const result = await resolveProxyLogBilling({
      site: { id: 1, url: 'https://upstream.example.com', platform: 'openai' }, account: { id: 1 }, modelName: 'reasoner',
      parsedUsage: parseProxyUsage({ usage: { prompt_tokens: 20, completion_tokens: 30, thinking_tokens: 12 } }),
      resolvedUsage: { promptTokens: 20, completionTokens: 30, totalTokens: 50, recoveredFromSelfLog: false, estimatedCostFromQuota: 0, selfLogBillingMeta: null },
    });
    expect(estimate).toHaveBeenCalledWith(expect.objectContaining({
      completionTokens: 30, totalTokens: 50, reasoningTokens: 12,
    }));
    expect(details).toHaveBeenCalledWith(expect.objectContaining({
      completionTokens: 30, totalTokens: 50, reasoningTokens: 12,
    }));
    expect(result.estimatedCost).toBe(1);
  });
});
