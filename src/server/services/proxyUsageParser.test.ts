import { describe, expect, it } from 'vitest';
import {
  hasProxyUsagePayload,
  mergeProxyUsage,
  parseProxyUsage,
  pullSseDataEvents,
} from './proxyUsageParser.js';

describe('proxyUsageParser', () => {
  it('parses standard OpenAI usage fields', () => {
    const usage = parseProxyUsage({
      usage: {
        prompt_tokens: 123,
        completion_tokens: 45,
        total_tokens: 168,
      },
    });

    expect(usage).toEqual({
      promptTokens: 123,
      completionTokens: 45,
      totalTokens: 168,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      promptTokensIncludeCache: null,
      reasoningTokens: 0,
    });
  });

  it('parses input/output token style usage fields', () => {
    const usage = parseProxyUsage({
      usage: {
        input_tokens: 80,
        output_tokens: 20,
      },
    });

    expect(usage).toEqual({
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      promptTokensIncludeCache: null,
      reasoningTokens: 0,
    });
  });

  it('parses Gemini usageMetadata shape', () => {
    const usage = parseProxyUsage({
      usageMetadata: {
        promptTokenCount: 12,
        candidatesTokenCount: 34,
        totalTokenCount: 46,
      },
    });

    expect(usage).toEqual({
      promptTokens: 12,
      completionTokens: 34,
      totalTokens: 46,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      promptTokensIncludeCache: null,
      reasoningTokens: 0,
    });
  });

  it('parses deeply nested usage payloads', () => {
    const usage = parseProxyUsage({
      data: {
        result: {
          response: {
            usage: {
              prompt_tokens: 210,
              completion_tokens: 40,
              total_tokens: 250,
            },
          },
        },
      },
    });

    expect(usage).toEqual({
      promptTokens: 210,
      completionTokens: 40,
      totalTokens: 250,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      promptTokensIncludeCache: null,
      reasoningTokens: 0,
    });
  });

  it('falls back to usage detail objects when aggregate fields are absent', () => {
    const usage = parseProxyUsage({
      usage: {
        prompt_tokens_details: {
          text_tokens: 7,
          cached_tokens: 3,
        },
        completion_tokens_details: {
          reasoning_tokens: 20,
        },
      },
    });

    expect(usage).toEqual({
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      cacheReadTokens: 3,
      cacheCreationTokens: 0,
      promptTokensIncludeCache: true,
      // No completion count was reported: completion tokens come entirely from
      // the details object, so all of them are reasoning tokens.
      reasoningTokens: 20,
    });
  });

  it('parses anthropic cache usage fields without treating input tokens as cache-inclusive', () => {
    const usage = parseProxyUsage({
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 40,
      },
    });

    expect(usage).toEqual({
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      cacheReadTokens: 1000,
      cacheCreationTokens: 40,
      promptTokensIncludeCache: false,
      reasoningTokens: 0,
    });
  });

  it('merges usage snapshots by keeping richer values', () => {
    const merged = mergeProxyUsage(
      {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: null,
      },
      {
        promptTokens: 90,
        completionTokens: 30,
        totalTokens: 120,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: null,
      },
    );

    expect(merged).toEqual({
      promptTokens: 90,
      completionTokens: 30,
      totalTokens: 120,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      promptTokensIncludeCache: null,
      reasoningTokens: 0,
    });
  });

  it('keeps the prompt-includes-cache flag from the frame that supplied the prompt', () => {
    const merged = mergeProxyUsage(
      {
        promptTokens: 365_239,
        completionTokens: 2_033,
        totalTokens: 367_272,
        cacheReadTokens: 365_056,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: true,
      },
      {
        promptTokens: 183,
        completionTokens: 2_033,
        totalTokens: 2_216,
        cacheReadTokens: 365_056,
        cacheCreationTokens: 0,
        promptTokensIncludeCache: false,
      },
    );

    expect(merged.promptTokens).toBe(365_239);
    expect(merged.cacheReadTokens).toBe(365_056);
    expect(merged.promptTokensIncludeCache).toBe(true);
  });

  it('prefers the usage candidate that carries cache details when token counts tie', () => {
    const usage = parseProxyUsage({
      type: 'response.completed',
      // Some relays put a detail-less usage copy on the event envelope and the
      // real one (with cached_tokens) inside response.usage. Equal scores used
      // to keep the first candidate, silently dropping the cached prefix.
      usage: {
        input_tokens: 129_100,
        output_tokens: 204,
        total_tokens: 129_304,
      },
      response: {
        output: [],
        output_text: '',
        usage: {
          input_tokens: 129_100,
          output_tokens: 204,
          total_tokens: 129_304,
          input_tokens_details: { cached_tokens: 125_824 },
        },
      },
    });

    expect(usage.promptTokens).toBe(129_100);
    expect(usage.completionTokens).toBe(204);
    expect(usage.cacheReadTokens).toBe(125_824);
    expect(usage.promptTokensIncludeCache).toBe(true);
  });

  it('does not treat null placeholders as explicit upstream usage', () => {
    expect(hasProxyUsagePayload({
      usage: {
        total_tokens: null,
        cache_creation: {},
      },
    })).toBe(false);
  });

  it('treats explicit zero usage values as upstream usage', () => {
    expect(hasProxyUsagePayload({
      usage: {
        total_tokens: 0,
      },
    })).toBe(true);
    expect(hasProxyUsagePayload({
      usage: {
        prompt_tokens_details: {
          cached_tokens: 0,
        },
      },
    })).toBe(true);
  });

  it('pulls SSE data events across chunk boundaries', () => {
    const first = pullSseDataEvents('data: {"a":1}\n\ndata: {"b":');
    expect(first.events).toEqual(['{"a":1}']);
    expect(first.rest).toBe('data: {"b":');

    const second = pullSseDataEvents(`${first.rest}2}\n\ndata: [DONE]\n\n`);
    expect(second.events).toEqual(['{"b":2}']);
    expect(second.rest).toBe('');
  });
});

describe('promptTokensIncludeCache coherence', () => {
  it('stays cache-inclusive for an OpenAI-style body whose prompt contains the cache', () => {
    const usage = parseProxyUsage({
      usage: {
        prompt_tokens: 199_627,
        completion_tokens: 242,
        prompt_tokens_details: { cached_tokens: 199_296 },
      },
    });
    expect(usage.promptTokensIncludeCache).toBe(true);
  });

  it('catches an EXCLUSIVE prompt reported with OpenAI-style field names', () => {
    // Hybrid relay: prompt_tokens counts only the new input while
    // cached_tokens sits beside it — the billing subtraction would
    // otherwise silently zero the 331 new tokens.
    const usage = parseProxyUsage({
      usage: {
        prompt_tokens: 331,
        completion_tokens: 242,
        prompt_tokens_details: { cached_tokens: 199_296 },
      },
    });
    expect(usage.promptTokensIncludeCache).toBe(false);
  });

  it('catches Anthropic-style cache fields on a cache-inclusive prompt', () => {
    const usage = parseProxyUsage({
      usage: {
        prompt_tokens: 199_627,
        completion_tokens: 242,
        cache_read_input_tokens: 199_296,
      },
    });
    expect(usage.promptTokensIncludeCache).toBe(true);
  });
});
