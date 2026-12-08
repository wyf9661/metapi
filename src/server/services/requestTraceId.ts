import { randomBytes } from 'node:crypto';

/**
 * Short, request-scoped correlation id for proxy_logs metadata.
 * Kept compact so UI/log prefixes stay readable: [trace:r_...]
 */
export function createRequestTraceId(): string {
  return `r_${randomBytes(6).toString('hex')}`;
}

/**
 * Response header carrying the trace id this request was logged under. Clients
 * that quote it in a bug report let an operator jump straight to the row in
 * proxy_logs instead of grepping by timestamp.
 */
export const REQUEST_TRACE_ID_HEADER = 'x-request-id';

/**
 * Inbound headers accepted as an externally supplied trace id, in precedence
 * order. `x-request-id` is what most SDKs and edge proxies already emit;
 * `x-metapi-request-id` keeps a caller inside our own namespace; the last one
 * catches generic correlation conventions.
 */
const INBOUND_TRACE_ID_HEADERS = ['x-request-id', 'x-metapi-request-id', 'x-correlation-id'] as const;

const MAX_TRACE_ID_LENGTH = 64;

/**
 * Accepted shape: starts alphanumeric, then alphanumeric plus `.`, `_`, `:`,
 * `-`. Deliberately narrow — the value lands in logs, response headers and
 * (for some operators) shell pipelines, so no whitespace, quotes, slashes or
 * control characters ever get through.
 */
const TRACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Normalise one candidate header value, or null when it is unusable. */
export function sanitizeRequestTraceId(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TRACE_ID_LENGTH) return null;
  if (!TRACE_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/**
 * Trace id for this request: the caller's own when it sent one in an accepted
 * shape, otherwise a fresh one. Never throws and never returns an empty string,
 * so call sites can log it unconditionally.
 */
export function resolveRequestTraceId(
  headers?: Record<string, string | string[] | undefined> | null,
): string {
  if (headers) {
    for (const name of INBOUND_TRACE_ID_HEADERS) {
      const candidate = sanitizeRequestTraceId(headers[name]);
      if (candidate) return candidate;
    }
  }
  return createRequestTraceId();
}
