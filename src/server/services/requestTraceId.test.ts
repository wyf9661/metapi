import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  createRequestTraceId,
  resolveRequestTraceId,
  sanitizeRequestTraceId,
  setRequestTraceIdHeader,
} from './requestTraceId.js';

const GENERATED_PATTERN = /^r_[0-9a-f]{12}$/;

describe('createRequestTraceId', () => {
  it('generates the compact r_ form and varies per call', () => {
    const first = createRequestTraceId();
    const second = createRequestTraceId();
    expect(first).toMatch(GENERATED_PATTERN);
    expect(second).toMatch(GENERATED_PATTERN);
    expect(first).not.toBe(second);
  });
});

describe('sanitizeRequestTraceId', () => {
  it('keeps a plausible caller-supplied id', () => {
    expect(sanitizeRequestTraceId('req-01HQ.C0FFEE:42_ab')).toBe('req-01HQ.C0FFEE:42_ab');
  });

  it('trims surrounding whitespace', () => {
    expect(sanitizeRequestTraceId('  abc123  ')).toBe('abc123');
  });

  it('takes the first value of a repeated header', () => {
    expect(sanitizeRequestTraceId(['first-id', 'second-id'])).toBe('first-id');
  });

  it('rejects values that would corrupt a log line or a shell', () => {
    expect(sanitizeRequestTraceId('bad id')).toBeNull();
    expect(sanitizeRequestTraceId('bad\nid')).toBeNull();
    expect(sanitizeRequestTraceId('bad/id')).toBeNull();
    expect(sanitizeRequestTraceId('"; rm -rf / #')).toBeNull();
    expect(sanitizeRequestTraceId('-leading-dash')).toBeNull();
  });

  it('rejects empty, over-long and non-string values', () => {
    expect(sanitizeRequestTraceId('')).toBeNull();
    expect(sanitizeRequestTraceId('   ')).toBeNull();
    expect(sanitizeRequestTraceId('a'.repeat(65))).toBeNull();
    expect(sanitizeRequestTraceId(undefined)).toBeNull();
    expect(sanitizeRequestTraceId(null)).toBeNull();
    expect(sanitizeRequestTraceId(42)).toBeNull();
    expect(sanitizeRequestTraceId([])).toBeNull();
  });

  it('accepts exactly the 64-character ceiling', () => {
    expect(sanitizeRequestTraceId('a'.repeat(64))).toBe('a'.repeat(64));
  });
});

describe('resolveRequestTraceId', () => {
  it('keeps a safe caller prefix but mints a unique id for every request', () => {
    const first = resolveRequestTraceId({ 'x-request-id': 'caller-1' });
    const second = resolveRequestTraceId({ 'x-request-id': 'caller-1' });
    expect(first).toMatch(/^caller-1\.r_[0-9a-f]{12}$/);
    expect(second).toMatch(/^caller-1\.r_[0-9a-f]{12}$/);
    expect(first).not.toBe(second);
    expect(resolveRequestTraceId({ 'x-request-id': 'a'.repeat(64) })).toHaveLength(64);
  });

  it('falls back through the other accepted header names', () => {
    expect(resolveRequestTraceId({ 'x-metapi-request-id': 'caller-2' })).toMatch(/^caller-2\.r_[0-9a-f]{12}$/);
    expect(resolveRequestTraceId({ 'x-correlation-id': 'caller-3' })).toMatch(/^caller-3\.r_[0-9a-f]{12}$/);
  });

  it('prefers x-request-id when several are present', () => {
    expect(resolveRequestTraceId({
      'x-request-id': 'first',
      'x-metapi-request-id': 'second',
      'x-correlation-id': 'third',
    })).toMatch(/^first\.r_[0-9a-f]{12}$/);
  });

  it('skips an unusable header and uses the next usable one', () => {
    expect(resolveRequestTraceId({
      'x-request-id': 'bad\nid',
      'x-metapi-request-id': 'good-id',
    })).toMatch(/^good-id\.r_[0-9a-f]{12}$/);
  });

  it('generates a fresh id when nothing usable was sent', () => {
    expect(resolveRequestTraceId({})).toMatch(GENERATED_PATTERN);
    expect(resolveRequestTraceId({ 'x-request-id': 'bad id' })).toMatch(GENERATED_PATTERN);
    expect(resolveRequestTraceId(undefined)).toMatch(GENERATED_PATTERN);
    expect(resolveRequestTraceId(null)).toMatch(GENERATED_PATTERN);
  });
});

describe('setRequestTraceIdHeader', () => {
  it.each([false, true])('carries the same id on normal and hijacked responses (hijack=%s)', async (hijack) => {
    const app = Fastify();
    app.get('/', async (_request, reply) => {
      setRequestTraceIdHeader(reply, 'r_0123456789ab');
      if (hijack) {
        reply.hijack();
        reply.raw.setHeader('content-type', 'text/event-stream');
        reply.raw.end('data: [DONE]\n\n');
        return;
      }
      return { ok: true };
    });
    try {
      const response = await app.inject('/');
      expect(response.headers['x-request-id']).toBe('r_0123456789ab');
    } finally {
      await app.close();
    }
  });
});
