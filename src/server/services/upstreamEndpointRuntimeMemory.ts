import { createHash } from 'node:crypto';
import type { ConversationFileInputSummary } from '../proxy-core/capabilities/conversationFileCapabilities.js';
import type { DownstreamFormat } from '../transformers/shared/normalized.js';
import { asTrimmedString } from '../shared/trimString.js';
import {

  inferSuggestedEndpointFromUpstreamError,
  inferRequiredEndpointFromProtocolError,
  isEndpointDispatchDeniedError,
  isEndpointDowngradeError,
  isThinkingModePassbackError,
  isUnsupportedMediaTypeError,
} from '../transformers/shared/endpointCompatibility.js';
import { isReasoningEffortRejection } from './reasoningEffort.js';

export type UpstreamEndpointRuntimeEndpoint = 'chat' | 'messages' | 'responses';
export type UpstreamEndpointRuntimePreference = DownstreamFormat | 'responses';
export type UpstreamEndpointRuntimeMemoryWrite =
  | {
    action: 'success';
    endpoint: UpstreamEndpointRuntimeEndpoint;
    preferredEndpoint: UpstreamEndpointRuntimeEndpoint;
    stateKey: string;
    timestampMs: number;
  }
  | {
    action: 'failure';
    endpoint: UpstreamEndpointRuntimeEndpoint;
    blockedEndpoint: UpstreamEndpointRuntimeEndpoint;
    preferredEndpoint: UpstreamEndpointRuntimeEndpoint | null;
    stateKey: string;
    timestampMs: number;
  };

export type EndpointCapabilityProfile = {
  modelKey: string;
  preferMessagesForClaudeModel: boolean;
  hasImageInput: boolean;
  hasAudioInput: boolean;
  hasNonImageFileInput: boolean;
  hasRemoteDocumentUrl: boolean;
  wantsNativeResponsesReasoning: boolean;
  wantsContinuationAwareResponses: boolean;
};

type EndpointRuntimeState = {
  preferredEndpoint: UpstreamEndpointRuntimeEndpoint | null;
  preferredUpdatedAtMs: number;
  lastTouchedAtMs: number;
  blockedUntilMsByEndpoint: Partial<Record<UpstreamEndpointRuntimeEndpoint, number>>;
};

const ENDPOINT_RUNTIME_PREFERRED_TTL_MS = 24 * 60 * 60 * 1000;
const ENDPOINT_RUNTIME_BLOCK_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ENDPOINT_RUNTIME_STATES = 512;
export const MAX_ENDPOINT_RUNTIME_MODEL_KEY_LENGTH = 64;
export const MODEL_KEY_HASH_SUFFIX_LENGTH = 8;

const endpointRuntimeStates = new Map<string, EndpointRuntimeState>();

function isClaudeFamilyModel(modelName: string): boolean {
  const normalized = asTrimmedString(modelName).toLowerCase();
  if (!normalized) return false;
  return normalized === 'claude' || normalized.startsWith('claude-') || normalized.includes('claude');
}

export function boundEndpointRuntimeModelKey(value: string): string {
  if (value.length <= MAX_ENDPOINT_RUNTIME_MODEL_KEY_LENGTH) {
    return value;
  }

  const prefix = value.slice(0, MAX_ENDPOINT_RUNTIME_MODEL_KEY_LENGTH);
  const hash = createHash('sha256')
    .update(value)
    .digest('hex')
    .slice(0, MODEL_KEY_HASH_SUFFIX_LENGTH);
  return `${prefix}-${hash}`;
}

function normalizeEndpointRuntimeModelKey(...values: Array<unknown>): string {
  for (const value of values) {
    const normalized = asTrimmedString(value).toLowerCase();
    if (normalized) return boundEndpointRuntimeModelKey(normalized);
  }
  return boundEndpointRuntimeModelKey('unknown-model');
}

export function buildEndpointCapabilityProfile(input?: {
  modelName?: string;
  requestedModelHint?: string;
  requestCapabilities?: {
    hasNonImageFileInput?: boolean;
    conversationFileSummary?: ConversationFileInputSummary;
    wantsNativeResponsesReasoning?: boolean;
    wantsContinuationAwareResponses?: boolean;
  };
}): EndpointCapabilityProfile {
  const conversationFileSummary = input?.requestCapabilities?.conversationFileSummary;
  return {
    modelKey: normalizeEndpointRuntimeModelKey(input?.modelName, input?.requestedModelHint),
    preferMessagesForClaudeModel: (
      isClaudeFamilyModel(asTrimmedString(input?.modelName))
      || isClaudeFamilyModel(asTrimmedString(input?.requestedModelHint))
    ),
    hasImageInput: conversationFileSummary?.hasImage === true,
    hasAudioInput: conversationFileSummary?.hasAudio === true,
    hasNonImageFileInput: (
      conversationFileSummary?.hasDocument === true
      || input?.requestCapabilities?.hasNonImageFileInput === true
    ),
    hasRemoteDocumentUrl: (
      conversationFileSummary?.hasRemoteDocumentUrl === true
    ),
    wantsNativeResponsesReasoning: input?.requestCapabilities?.wantsNativeResponsesReasoning === true,
    wantsContinuationAwareResponses: input?.requestCapabilities?.wantsContinuationAwareResponses === true,
  };
}

function shouldUseEndpointRuntimeMemory(capabilityProfile: EndpointCapabilityProfile): boolean {
  return (
    !capabilityProfile.hasImageInput
    && !capabilityProfile.hasAudioInput
    && !capabilityProfile.hasNonImageFileInput
  );
}

function buildEndpointRuntimeStateKey(input: {
  siteId: number;
  downstreamFormat: UpstreamEndpointRuntimePreference;
  capabilityProfile: EndpointCapabilityProfile;
}): string {
  const capabilityProfile = input.capabilityProfile;
  return [
    String(input.siteId),
    input.downstreamFormat,
    capabilityProfile.modelKey,
    capabilityProfile.hasNonImageFileInput ? 'files' : 'nofiles',
    capabilityProfile.hasRemoteDocumentUrl ? 'remoteurl' : 'noremoteurl',
    capabilityProfile.wantsNativeResponsesReasoning ? 'reasoning' : 'noreasoning',
    capabilityProfile.wantsContinuationAwareResponses ? 'continuation' : 'nocontinuation',
  ].join(':');
}

function sweepEndpointRuntimeStates(nowMs = Date.now()): void {
  for (const [key, state] of endpointRuntimeStates.entries()) {
    const hasActiveBlock = Object.values(state.blockedUntilMsByEndpoint).some((untilMs) => (
      typeof untilMs === 'number' && untilMs > nowMs
    ));
    const preferredFresh = (
      !!state.preferredEndpoint
      && (state.preferredUpdatedAtMs + ENDPOINT_RUNTIME_PREFERRED_TTL_MS) > nowMs
    );
    const recentlyTouched = (state.lastTouchedAtMs + ENDPOINT_RUNTIME_PREFERRED_TTL_MS) > nowMs;
    if (!hasActiveBlock && !preferredFresh && !recentlyTouched) {
      endpointRuntimeStates.delete(key);
    }
  }
}

function enforceEndpointRuntimeStateLimit(): void {
  if (endpointRuntimeStates.size <= MAX_ENDPOINT_RUNTIME_STATES) return;

  const entries = [...endpointRuntimeStates.entries()]
    .sort((left, right) => left[1].lastTouchedAtMs - right[1].lastTouchedAtMs);
  const overflowCount = endpointRuntimeStates.size - MAX_ENDPOINT_RUNTIME_STATES;
  for (const [key] of entries.slice(0, overflowCount)) {
    endpointRuntimeStates.delete(key);
  }
}

function getOrCreateEndpointRuntimeState(key: string, nowMs = Date.now()): EndpointRuntimeState {
  sweepEndpointRuntimeStates(nowMs);
  const existing = endpointRuntimeStates.get(key);
  if (existing) {
    existing.lastTouchedAtMs = nowMs;
    return existing;
  }

  const initial: EndpointRuntimeState = {
    preferredEndpoint: null,
    preferredUpdatedAtMs: nowMs,
    lastTouchedAtMs: nowMs,
    blockedUntilMsByEndpoint: {},
  };
  endpointRuntimeStates.set(key, initial);
  enforceEndpointRuntimeStateLimit();
  return initial;
}

function maybeDeleteEndpointRuntimeState(key: string, nowMs = Date.now()): void {
  const state = endpointRuntimeStates.get(key);
  if (!state) return;

  const hasActiveBlock = Object.values(state.blockedUntilMsByEndpoint).some((untilMs) => (
    typeof untilMs === 'number' && untilMs > nowMs
  ));
  const preferredFresh = (
    !!state.preferredEndpoint
    && (state.preferredUpdatedAtMs + ENDPOINT_RUNTIME_PREFERRED_TTL_MS) > nowMs
  );
  if (!hasActiveBlock && !preferredFresh) {
    endpointRuntimeStates.delete(key);
  }
}

function inferSuggestedEndpointFromError(
  endpoint: UpstreamEndpointRuntimeEndpoint,
  errorText?: string | null,
): UpstreamEndpointRuntimeEndpoint | null {
  const suggestedEndpoint = inferSuggestedEndpointFromUpstreamError(errorText);
  return suggestedEndpoint && endpoint !== suggestedEndpoint ? suggestedEndpoint : null;
}

// WAF/edge blocks ("your request was blocked", Cloudflare 1010, cf-ray) are
// site-wide bot/capacity rejections, NOT endpoint-protocol problems. Blocking
// the chat endpoint would force a pointless messages fallback that hits the
// same WAF. Endpoint selection stays untouched so the channel failover
// machinery (which understands WAF cooldowns) handles it instead.
function endpointTransientBlockTtlMs(): number {
  return 0;
}

/**
 * A denial that names a concrete dispatch path ("/v1/messages") is the group
 * closing THAT face. It says nothing about which face the caller should use,
 * so the path it names must never be promoted.
 *
 * Deliberately narrower than isEndpointDispatchDeniedError: a codex policy
 * verdict ("codex_requires_responses_protocol", "Codex clients may only use the
 * OpenAI Responses protocol") is also a 403, but it tells the caller where to
 * go and must keep promoting that face.
 */
function denialNamesTheDispatchPath(errorText?: string | null): boolean {
  const text = String(errorText || '');
  return /does\s+not\s+allow\s+\/v1\/[a-z0-9/_:-]+\s+dispatch/i.test(text)
    || /dispatch\s+denied/i.test(text);
}

function isWafBlockText(errorText?: string | null): boolean {
  const text = String(errorText || '').toLowerCase();
  return (
    text.includes('your request was blocked')
    || text.includes('error code: 1010')
    || text.includes('cf-ray')
  );
}

function shouldBlockEndpointByError(
  endpoint: UpstreamEndpointRuntimeEndpoint,
  status: number,
  errorText?: string | null,
): boolean {
  // An effort-value rejection is a request-shape verdict (the body carried a
  // value the relay refuses), not proof that this site lacks the face.
  if (isReasoningEffortRejection(errorText)) return false;
  if (isEndpointDispatchDeniedError(status, errorText)) return true;
  // Site-wide WAF/edge rejections are not endpoint protocol failures — do not
  // block the endpoint (would only cause a useless fallback that is also WAF'd).
  if (isWafBlockText(errorText)) return false;
  // DeepSeek-family thinking pass-back verdict: the face that returned it
  // cannot carry this conversation's prior thinking (a relay-side conversion
  // on that face rejects it) while a sibling face carries the blocks
  // natively — cool the face down for this site+model and let the candidate
  // list lead with the sibling on the next request.
  if (status === 400 && isThinkingModePassbackError(errorText)) {
    return true;
  }
  // The face itself is absent (no such path on this relay).
  if (status === 404 || status === 405 || status === 415 || status === 501) return true;
  if (isUnsupportedMediaTypeError(status, errorText)) return true;

  const rawText = errorText || '';
  const requiredEndpoint = inferRequiredEndpointFromProtocolError(rawText);
  if (requiredEndpoint) {
    return endpoint !== requiredEndpoint;
  }

  return isEndpointDowngradeError(status, errorText);
}

function shouldRememberSuccessfulEndpoint(input: {
  endpoint: UpstreamEndpointRuntimeEndpoint;
  downstreamFormat: UpstreamEndpointRuntimePreference;
}): boolean {
  if (input.downstreamFormat !== 'responses') return true;
  return input.endpoint === 'responses';
}

export function getUpstreamEndpointRuntimeStateSnapshot(input: {
  siteId: number;
  downstreamFormat: UpstreamEndpointRuntimePreference;
  modelName?: string;
  requestedModelHint?: string;
  requestCapabilities?: {
    hasNonImageFileInput?: boolean;
    conversationFileSummary?: ConversationFileInputSummary;
    wantsNativeResponsesReasoning?: boolean;
    wantsContinuationAwareResponses?: boolean;
  };
}) {
  const capabilityProfile = buildEndpointCapabilityProfile({
    modelName: input.modelName,
    requestedModelHint: input.requestedModelHint,
    requestCapabilities: input.requestCapabilities,
  });
  const enabled = shouldUseEndpointRuntimeMemory(capabilityProfile);
  const stateKey = buildEndpointRuntimeStateKey({
    siteId: input.siteId,
    downstreamFormat: input.downstreamFormat,
    capabilityProfile,
  });
  const nowMs = Date.now();
  const state = endpointRuntimeStates.get(stateKey);
  const preferredEndpoint = (
    enabled
    && state?.preferredEndpoint
    && (state.preferredUpdatedAtMs + ENDPOINT_RUNTIME_PREFERRED_TTL_MS) > nowMs
    && !(
      typeof state.blockedUntilMsByEndpoint[state.preferredEndpoint] === 'number'
      && (state.blockedUntilMsByEndpoint[state.preferredEndpoint] as number) > nowMs
    )
  ) ? state.preferredEndpoint : null;

  return {
    enabled,
    stateKey,
    preferredEndpoint,
    blockedEndpoints: enabled
      ? (['chat', 'messages', 'responses'] as UpstreamEndpointRuntimeEndpoint[]).filter((endpoint) => {
        const untilMs = state?.blockedUntilMsByEndpoint[endpoint];
        return typeof untilMs === 'number' && untilMs > nowMs;
      })
      : [],
  };
}

export function applyUpstreamEndpointRuntimePreference(
  candidates: UpstreamEndpointRuntimeEndpoint[],
  input: {
    siteId: number;
    downstreamFormat: UpstreamEndpointRuntimePreference;
    capabilityProfile: EndpointCapabilityProfile;
  },
  nowMs = Date.now(),
): UpstreamEndpointRuntimeEndpoint[] {
  if (!shouldUseEndpointRuntimeMemory(input.capabilityProfile)) {
    return candidates;
  }

  const key = buildEndpointRuntimeStateKey({
    siteId: input.siteId,
    downstreamFormat: input.downstreamFormat,
    capabilityProfile: input.capabilityProfile,
  });
  const state = endpointRuntimeStates.get(key);
  if (!state || candidates.length <= 1) return candidates;
  state.lastTouchedAtMs = nowMs;

  const blocked = new Set<UpstreamEndpointRuntimeEndpoint>();
  for (const endpoint of candidates) {
    const untilMs = state.blockedUntilMsByEndpoint[endpoint];
    if (typeof untilMs === 'number' && untilMs > nowMs) {
      blocked.add(endpoint);
    }
  }

  let next = candidates.filter((endpoint) => !blocked.has(endpoint));
  if (next.length === 0) {
    next = [...candidates];
  }

  const preferredFresh = (
    !!state.preferredEndpoint
    && (state.preferredUpdatedAtMs + ENDPOINT_RUNTIME_PREFERRED_TTL_MS) > nowMs
  );
  if (preferredFresh && state.preferredEndpoint && next.includes(state.preferredEndpoint)) {
    next = [
      state.preferredEndpoint,
      ...next.filter((endpoint) => endpoint !== state.preferredEndpoint),
    ];
  }

  maybeDeleteEndpointRuntimeState(key, nowMs);
  return next;
}

export function resetUpstreamEndpointRuntimeState(): void {
  endpointRuntimeStates.clear();
}

export function recordUpstreamEndpointSuccess(input: {
  siteId: number;
  endpoint: UpstreamEndpointRuntimeEndpoint;
  downstreamFormat: UpstreamEndpointRuntimePreference;
  modelName?: string;
  requestedModelHint?: string;
  requestCapabilities?: {
    hasNonImageFileInput?: boolean;
    conversationFileSummary?: ConversationFileInputSummary;
    wantsNativeResponsesReasoning?: boolean;
    wantsContinuationAwareResponses?: boolean;
  };
}): UpstreamEndpointRuntimeMemoryWrite | null {
  const capabilityProfile = buildEndpointCapabilityProfile({
    modelName: input.modelName,
    requestedModelHint: input.requestedModelHint,
    requestCapabilities: input.requestCapabilities,
  });
  if (!shouldUseEndpointRuntimeMemory(capabilityProfile)) return null;
  if (!shouldRememberSuccessfulEndpoint(input)) return null;

  const nowMs = Date.now();
  const key = buildEndpointRuntimeStateKey({
    siteId: input.siteId,
    downstreamFormat: input.downstreamFormat,
    capabilityProfile,
  });
  const state = getOrCreateEndpointRuntimeState(key, nowMs);
  state.preferredEndpoint = input.endpoint;
  state.preferredUpdatedAtMs = nowMs;
  delete state.blockedUntilMsByEndpoint[input.endpoint];
  return {
    action: 'success',
    endpoint: input.endpoint,
    preferredEndpoint: input.endpoint,
    stateKey: key,
    timestampMs: nowMs,
  };
}

export function recordUpstreamEndpointFailure(input: {
  siteId: number;
  endpoint: UpstreamEndpointRuntimeEndpoint;
  downstreamFormat: UpstreamEndpointRuntimePreference;
  status: number;
  errorText?: string | null;
  modelName?: string;
  requestedModelHint?: string;
  requestCapabilities?: {
    hasNonImageFileInput?: boolean;
    conversationFileSummary?: ConversationFileInputSummary;
    wantsNativeResponsesReasoning?: boolean;
    wantsContinuationAwareResponses?: boolean;
  };
}): UpstreamEndpointRuntimeMemoryWrite | null {
  const capabilityProfile = buildEndpointCapabilityProfile({
    modelName: input.modelName,
    requestedModelHint: input.requestedModelHint,
    requestCapabilities: input.requestCapabilities,
  });
  if (!shouldUseEndpointRuntimeMemory(capabilityProfile)) return null;
  const transientBlockTtlMs = endpointTransientBlockTtlMs();
  if (!shouldBlockEndpointByError(input.endpoint, input.status, input.errorText) && transientBlockTtlMs <= 0) return null;

  const nowMs = Date.now();
  const key = buildEndpointRuntimeStateKey({
    siteId: input.siteId,
    downstreamFormat: input.downstreamFormat,
    capabilityProfile,
  });
  const state = getOrCreateEndpointRuntimeState(key, nowMs);
  const blockTtlMs = transientBlockTtlMs > 0
    ? transientBlockTtlMs
    : ENDPOINT_RUNTIME_BLOCK_TTL_MS;
  state.blockedUntilMsByEndpoint[input.endpoint] = nowMs + blockTtlMs;

  const suggestedEndpoint = inferSuggestedEndpointFromError(input.endpoint, input.errorText);
  // A denial that names a dispatch path ("does not allow /v1/messages dispatch")
  // closes that face; it is not guidance to move onto the path it names. The
  // generic "the error mentions an endpoint" inference reads it backwards: it
  // promoted /v1/messages to preferredEndpoint and cleared its block, so the
  // next requests led with the one face the relay had just refused — for the
  // whole 24h preference TTL. Verdicts that genuinely say where to go
  // ("messages is required", "please use /v1/responses", the codex protocol
  // policy) name no dispatch path and keep promoting that face.
  const promotableEndpoint = denialNamesTheDispatchPath(input.errorText) ? null : suggestedEndpoint;
  if (promotableEndpoint && promotableEndpoint !== input.endpoint) {
    state.preferredEndpoint = promotableEndpoint;
    state.preferredUpdatedAtMs = nowMs;
    delete state.blockedUntilMsByEndpoint[promotableEndpoint];
  }
  return {
    action: 'failure',
    endpoint: input.endpoint,
    blockedEndpoint: input.endpoint,
    preferredEndpoint: (
      promotableEndpoint && promotableEndpoint !== input.endpoint
        ? promotableEndpoint
        : null
    ),
    stateKey: key,
    timestampMs: nowMs,
  };
}
