/**
 * Per-conversation turn caps, learned from the wording an upstream uses when it
 * refuses a request because the conversation got too long.
 *
 * This is the conversation-length sibling of the context-window signals in
 * `upstreamContextSignals.ts`: both are *capability* facts about a site × model
 * that the router can act on, and neither should ever be hard-coded per site.
 * A relay that answers "达到上限 / reached N model turns / N turns per
 * conversation" is telling us the real ceiling — that number belongs in the
 * capability table, not in a site-specific branch.
 *
 * Two shapes of number appear in a rejection, and they mean different things
 * (split follows the xingchi plugin's proven `parseTurnFeedback`):
 *   - `limit` — an explicit ceiling ("上限 100 轮", "maximum of 40 turns",
 *     structured `max_model_turns`/`turn_limit` fields);
 *   - `rejectedAt` — the count the relay already had when it refused
 *     ("已回复 105 轮", "reached 105 model turns"). A rejected count is NOT a
 *     ceiling: the relay's counter and ours may disagree, so the plugin that
 *     proved this in production learned half of it. `proposeConversationTurnBudget`
 *     applies exactly that conservatism (limit − margin, or rejectedAt / 2).
 *
 * Only failure statuses are considered; a 200 body or a transport failure never
 * teaches the router anything. A structured `session_turn_limit_exceeded` code
 * is trusted at any status ≥ 400 (one real relay reported it as a 500).
 *
 * Pure function — safe for hot paths and unit tests.
 */

/** Statuses a relay uses to reject an over-long conversation (wording-based). */
const TURN_CAP_STATUSES = new Set([400, 422]);

/** Cheap sanity range: a real per-conversation cap is neither 0 nor unlimited. */
const MIN_PLAUSIBLE_TURN_CAP = 2;
const MAX_PLAUSIBLE_TURN_CAP = 100_000;

/**
 * Margin between an explicit ceiling and the budget we pack to. The plugin
 * learned `limit - 5` in production; keep the same constant.
 */
export const CONVERSATION_TURN_LIMIT_MARGIN = 5;

/** Any candidate match must talk about turns, never about tokens. No leading
 *  word boundary: a match inside `session_turn_limit_exceeded` must pass too. */
const TURN_WORD_RE = /(?:轮|turns?\b|turn[_-])/i;

/** Machine-readable verdict some relays put in the error body. */
const STRUCTURED_TURN_CODE_RE = /session_turn_limit_exceeded/i;

/**
 * Quoted JSON fields carrying an explicit ceiling, most specific first (the
 * plugin's field order). Prose only reaches these numbers through the wording
 * patterns below; the quotes keep arbitrary prose from matching.
 */
const STRUCTURED_LIMIT_FIELD_PATTERNS: RegExp[] = [
  /"max_model_turns"\s*:\s*"?(\d+)"?/i,
  /"model_turn_limit"\s*:\s*"?(\d+)"?/i,
  /"max_turns"\s*:\s*"?(\d+)"?/i,
  /"turn_limit"\s*:\s*"?(\d+)"?/i,
  /"limit"\s*:\s*"?(\d+)"?/i,
];

/**
 * Explicit-ceiling wording families (Chinese and English phrasings of "the
 * conversation limit is N"). Semantic families, not vendor names: a new relay
 * that words it differently still matches one of these.
 */
const TURN_CAP_LIMIT_PATTERNS: RegExp[] = [
  // 上限 100 轮 / 上限为 100 轮 / 限制：100 轮
  /(?:上限|限制)\s*(?:为|是|[:：])?\s*(\d+)\s*轮/,
  // limit/maximum/max of|is|:= N (model)? turns|rounds
  /\b(?:limit|maximum|max)\s*(?:of|is|:|=)?\s*(\d+)\s*(?:model\s+)?(?:turns?|rounds?)\b/i,
  // 105 轮的对话上限 / 30 轮的限制
  /(\d+)\s*轮(?:的)?(?:限制|上限)/,
  // 已满 20 轮 / 满 20 轮
  /(?:已满|满)\s*(\d+)\s*轮/,
  // 超出 30 轮 / 超过 30 轮
  /(?:超出|超过)\s*(\d+)\s*轮/,
  // reached/exceeded N turns WITHOUT the "model" qualifier (a bare count next
  // to a limit word reads as the ceiling; the model-qualified form is rejectedAt)
  /(?:reached|exceeded)\s+(\d+)\s+(?:assistant\s+|conversation\s+)?turns?/i,
  // 40 turns per conversation
  /(\d+)\s+turns?\s+per\s+conversation/i,
  // maximum/max of 40 turns
  /(?:maximum|max)\s+(?:of\s+)?(\d+)\s+turns?/i,
  // conversation turn limit: 80 / turn_limit=80
  /turn[_\s-]*limit\D{0,24}?(\d+)/i,
  // 80 turn limit
  /(\d+)\s+turn\s+limit/i,
];

/**
 * Rejected-count wording: the relay reports how many model turns the
 * conversation already carries at the moment it refuses.
 */
const TURN_CAP_REJECTED_AT_PATTERNS: RegExp[] = [
  // 当前会话模型已回复 105 轮
  /已回复\s*(\d+)\s*轮/,
  // This conversation has reached 105 model turns.
  /\b(?:has\s+)?reached\s+(\d+)\s+model\s+(?:turns?|rounds?)\b/i,
];

export type ConversationTurnRejection = {
  /** Explicit ceiling quoted by the relay; null when it only reports a count. */
  limit: number | null;
  /** Model turns the conversation already carried at the refusal. */
  rejectedAt: number | null;
  /** Structured verdict code when the body carries one. */
  code: string | null;
};

function plausibleTurnNumber(value: string | undefined): number | null {
  if (value == null) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  if (parsed < MIN_PLAUSIBLE_TURN_CAP || parsed > MAX_PLAUSIBLE_TURN_CAP) return null;
  return parsed;
}

/**
 * Every plausible match of `pattern` must agree, or the family is skipped
 * (a message quoting two different numbers teaches nothing reliable).
 */
function consistentFamilyNumber(text: string, patterns: RegExp[]): number | null {
  let first: number | null = null;
  let sawAny = false;
  for (const pattern of patterns) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))) {
      if (!TURN_WORD_RE.test(match[0])) continue;
      const value = plausibleTurnNumber(match[1]);
      if (value == null) continue;
      sawAny = true;
      if (first == null) first = value;
      else if (first !== value) return null;
    }
  }
  return sawAny ? first : null;
}

/**
 * Parse a per-conversation turn rejection out of an upstream failure.
 * Returns null when the failure is not a turn-cap verdict. A structured code
 * with no number still counts as a verdict (terminal for the request), it just
 * carries nothing to learn.
 */
export function detectConversationTurnRejection(
  status: number | null | undefined,
  errorText: string | null | undefined,
): ConversationTurnRejection | null {
  const normalizedStatus = Math.trunc(Number(status) || 0);
  if (normalizedStatus < 400) return null;
  const text = String(errorText ?? '');
  if (!text) return null;

  const code = STRUCTURED_TURN_CODE_RE.test(text) ? 'session_turn_limit_exceeded' : null;
  // Wording patterns need a turn-shaped status; a structured code is trusted
  // at any failure status and additionally unlocks its numbers.
  const proseAllowed = code != null || TURN_CAP_STATUSES.has(normalizedStatus);

  for (const pattern of STRUCTURED_LIMIT_FIELD_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const limit = plausibleTurnNumber(match[1]);
    if (limit != null) return { limit, rejectedAt: null, code };
  }

  if (!proseAllowed) return code != null ? { limit: null, rejectedAt: null, code } : null;

  const limit = consistentFamilyNumber(text, TURN_CAP_LIMIT_PATTERNS);
  if (limit != null) return { limit, rejectedAt: null, code };

  const rejectedAt = consistentFamilyNumber(text, TURN_CAP_REJECTED_AT_PATTERNS);
  if (rejectedAt != null) return { limit: null, rejectedAt, code };

  return code != null ? { limit: null, rejectedAt: null, code } : null;
}

/**
 * Does a conversation that already produced `turns` assistant replies reach the
 * learned cap? Equality counts as reached: the relay refused at exactly this
 * many turns, so replaying the same conversation there refuses again.
 */
export function reachesConversationTurnCap(turns: number, cap: number | null | undefined): boolean {
  const normalizedTurns = Math.trunc(Number(turns) || 0);
  const normalizedCap = Math.trunc(Number(cap) || 0);
  if (normalizedTurns <= 0 || normalizedCap <= 0) return false;
  return normalizedTurns >= normalizedCap;
}

/**
 * The conservative budget to store (and to pack to) for a turn rejection —
 * the xingchi plugin's learning semantics, ported:
 *   - explicit ceiling  → `limit - CONVERSATION_TURN_LIMIT_MARGIN`;
 *   - rejected count    → `floor(min(rejectedAt, sentModelTurns) / 2)`,
 *     because the relay's counter and ours may not measure the same thing.
 * Returns null when the rejection quoted no number (nothing to learn).
 */
export function proposeConversationTurnBudget(
  rejection: ConversationTurnRejection | null | undefined,
  sentModelTurns?: number | null,
): number | null {
  if (!rejection) return null;
  if (rejection.limit != null) {
    return Math.max(0, rejection.limit - CONVERSATION_TURN_LIMIT_MARGIN);
  }
  if (rejection.rejectedAt == null) return null;
  const sent = Math.trunc(Number(sentModelTurns) || 0);
  const observed = sent > 0 ? Math.min(rejection.rejectedAt, sent) : rejection.rejectedAt;
  return Math.floor(observed / 2);
}

/**
 * Compatibility wrapper: the plain number a rejection teaches (explicit
 * ceiling first, rejected count otherwise). The STORED capability value goes
 * through `proposeConversationTurnBudget`; this stays for callers that only
 * need "did it quote a number".
 */
export function detectConversationTurnCap(
  status: number | null | undefined,
  errorText: string | null | undefined,
): number | null {
  const rejection = detectConversationTurnRejection(status, errorText);
  if (!rejection) return null;
  return rejection.limit ?? rejection.rejectedAt;
}