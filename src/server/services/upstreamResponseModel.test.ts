import { describe, expect, it } from 'vitest';
import {
  captureUpstreamResponseModel,
  getUpstreamResponseModel,
  readResponseModel,
  setUpstreamResponseModel,
} from './upstreamResponseModel.js';

/**
 * The usage log shows the model the upstream reported serving. Streaming
 * requests are 99%+ of production traffic, and their payload is parsed inside
 * the SSE read loop — a child async context. A capture that only sets the
 * current context (`enterWith`) is invisible to the log writer that runs in the
 * request context, which is why 0 of 12,627 streaming rows had a response_model
 * while non-streaming rows did.
 */
describe('upstream response model capture', () => {
  it('reads the model from all four upstream payload shapes', () => {
    expect(readResponseModel({ model: 'gpt-5' })).toBe('gpt-5');
    expect(readResponseModel({ modelVersion: 'gemini-2.5-flash' })).toBe('gemini-2.5-flash');
    expect(readResponseModel({ message: { model: 'claude-opus' } })).toBe('claude-opus');
    expect(readResponseModel({ response: { model: 'gpt-5-mini' } })).toBe('gpt-5-mini');
    expect(readResponseModel({})).toBeNull();
  });

  it('keeps a capture made inside an awaited child context visible to the request', async () => {
    setUpstreamResponseModel(null);

    await Promise.resolve().then(() => {
      captureUpstreamResponseModel({ model: 'upstream-served-model' });
    });

    expect(getUpstreamResponseModel()).toBe('upstream-served-model');
  });

  it('keeps a capture made inside a timer callback visible to the request', async () => {
    setUpstreamResponseModel(null);

    await new Promise<void>((resolve) => {
      setTimeout(() => {
        captureUpstreamResponseModel({ model: 'streamed-model' });
        resolve();
      }, 0);
    });

    expect(getUpstreamResponseModel()).toBe('streamed-model');
  });

  it('isolates concurrent requests from each other', async () => {
    const seen: Record<string, string | null> = {};

    const request = async (name: string, model: string) => {
      setUpstreamResponseModel(null);
      await new Promise((resolve) => setTimeout(resolve, name === 'a' ? 5 : 1));
      await Promise.resolve().then(() => captureUpstreamResponseModel({ model }));
      await new Promise((resolve) => setTimeout(resolve, name === 'a' ? 1 : 5));
      seen[name] = getUpstreamResponseModel();
    };

    await Promise.all([request('a', 'model-a'), request('b', 'model-b')]);

    expect(seen).toEqual({ a: 'model-a', b: 'model-b' });
  });

  it('clears the slot per request so a silent upstream cannot inherit the previous model', () => {
    setUpstreamResponseModel(null);
    captureUpstreamResponseModel({ model: 'first-request' });
    expect(getUpstreamResponseModel()).toBe('first-request');

    setUpstreamResponseModel(null);
    expect(getUpstreamResponseModel()).toBeNull();
  });
});
