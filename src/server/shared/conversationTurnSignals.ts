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
 * Only statuses that can carry a turn-cap verdict are considered; a 200 body or
 * a transport failure never teaches the router anything.
 *
 * Pure function — safe for hot paths and unit tests.
 */

/** Statuses a relay uses to reject an over-long conversation. */
const TURN_CAP_STATUSES = new Set([400, 422]);

/** Cheap sanity range: a real per-conversation cap is neither 0 nor unlimited. */
const MIN_PLAUSIBLE_TURN_CAP = 2;
const MAX_PLAUSIBLE_TURN_CAP = 100_000;

/** Any candidate match must talk about turns, never about tokens. */
const TURN_WORD_RE = /(?:轮|[_\s-]?turns?\b)/i;

/**
 * Wording families, deliberately ordered from most to least specific. They are
 * semantic families (Chinese and English phrasings of "you used up the turns"),
 * not vendor names: a new relay that words it differently still matches one of
 * them, and one that says nothing about turns matches none.
 */
const TURN_CAP_PATTERNS: RegExp[] = [
  // 当前会话模型已回复 105 轮，达到上限
  /已回复\s*(\d+)\s*轮/,
  // 本轮对话已超出 30 轮的限制
  /(?:超出|超过)\s*(\d+)\s*轮/,
  // 105 轮的对话上限
  /(\d+)\s*轮(?:的)?(?:限制|上限)/,
  // This conversation has reached 105 model turns.
  /(?:reached|exceeded)\s+(\d+)\s+(?:model\s+|assistant\s+|conversation\s+)?turns?/i,
  // Maximum of 40 turns per conversation
  /(\d+)\s+turns?\s+per\s+conversation/i,
  // Maximum of 40 turns
  /(?:maximum|max)\s+(?:of\s+)?(\d+)\s+turns?/i,
  // conversation turn limit: 80 / turn_limit=80
  /turn[_\s-]*limit\D{0,24}?(\d+)/i,
  // 80 turn limit
  /(\d+)\s+turn\s+limit/i,
];

/**
 * Parse a per-conversation turn cap out of an upstream rejection.
 * Returns null when the failure is not a turn-cap verdict.
 */
export function detectConversationTurnCap(
  status: number | null | undefined,
  errorText: string | null | undefined,
): number | null {
  const normalizedStatus = Math.trunc(Number(status) || 0);
  if (!TURN_CAP_STATUSES.has(normalizedStatus)) return null;
  const text = String(errorText ?? '');
  if (!text) return null;

  for (const pattern of TURN_CAP_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    if (!TURN_WORD_RE.test(match[0])) continue;
    const value = Number.parseInt(match[1] ?? '', 10);
    if (!Number.isFinite(value)) continue;
    if (value < MIN_PLAUSIBLE_TURN_CAP || value > MAX_PLAUSIBLE_TURN_CAP) continue;
    return value;
  }
  return null;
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
