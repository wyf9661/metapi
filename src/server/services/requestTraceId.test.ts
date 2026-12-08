import { describe, expect, it } from 'vitest';
import {
  createRequestTraceId,
  resolveRequestTraceId,
  sanitizeRequestTraceId,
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
  it('prefers the caller id from x-request-id', () => {
    expect(resolveRequestTraceId({ 'x-request-id': 'caller-1' })).toBe('caller-1');
  });

  it('falls back through the other accepted header names', () => {
    expect(resolveRequestTraceId({ 'x-metapi-request-id': 'caller-2' })).toBe('caller-2');
    expect(resolveRequestTraceId({ 'x-correlation-id': 'caller-3' })).toBe('caller-3');
  });

  it('prefers x-request-id when several are present', () => {
    expect(resolveRequestTraceId({
      'x-request-id': 'first',
      'x-metapi-request-id': 'second',
      'x-correlation-id': 'third',
    })).toBe('first');
  });

  it('skips an unusable header and uses the next usable one', () => {
    expect(resolveRequestTraceId({
      'x-request-id': 'bad\nid',
      'x-metapi-request-id': 'good-id',
    })).toBe('good-id');
  });

  it('generates a fresh id when nothing usable was sent', () => {
    expect(resolveRequestTraceId({})).toMatch(GENERATED_PATTERN);
    expect(resolveRequestTraceId({ 'x-request-id': 'bad id' })).toMatch(GENERATED_PATTERN);
    expect(resolveRequestTraceId(undefined)).toMatch(GENERATED_PATTERN);
    expect(resolveRequestTraceId(null)).toMatch(GENERATED_PATTERN);
  });
});
