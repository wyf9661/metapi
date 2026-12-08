import { randomBytes } from 'node:crypto';
import type { FastifyReply } from 'fastify';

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
 * Accepted inbound headers, in precedence order. The safe caller value is a
 * correlation prefix, not an internal request identity: clients may reuse it
 * across independent requests, which must not merge request-level statistics.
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
 * Each independent request gets its own server-generated suffix, even when a
 * client reuses the same correlation id. The returned id is used by both the
 * response header and every attempt log in this request.
 */
export function resolveRequestTraceId(
  headers?: Record<string, string | string[] | undefined> | null,
): string {
  const generated = createRequestTraceId();
  if (headers) {
    for (const name of INBOUND_TRACE_ID_HEADERS) {
      const candidate = sanitizeRequestTraceId(headers[name]);
      if (candidate) {
        const prefixLength = MAX_TRACE_ID_LENGTH - generated.length - 1;
        return `${candidate.slice(0, prefixLength)}.${generated}`;
      }
    }
  }
  return generated;
}

/** Fastify's header store is bypassed by hijacked SSE responses. Set both. */
export function setRequestTraceIdHeader(
  reply: Pick<FastifyReply, 'header' | 'raw'>,
  traceId: string,
): void {
  reply.header(REQUEST_TRACE_ID_HEADER, traceId);
  reply.raw.setHeader(REQUEST_TRACE_ID_HEADER, traceId);
}
