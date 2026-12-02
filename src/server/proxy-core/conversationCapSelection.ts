/**
 * Conversation-turn shaping of channel selection.
 *
 * A relay that caps how many turns a conversation may have answers every
 * further request with the same terminal 4xx ("reached N model turns"). Once
 * that number is learned for a site × model (see
 * `siteContextCapabilityService`), sending the same over-long conversation there
 * again is pure waste: the request is guaranteed to be rejected, and the client
 * sees a hard failure it cannot retry its way out of.
 *
 * So the selection step skips such candidates up front. Two deliberate
 * properties, both mirroring how the context-window capability behaves:
 *   - fail-open: an unknown cap never excludes anything; the first rejection
 *     teaches the value and the NEXT request skips that site from the start;
 *   - bounded: at most `maxSkips` candidates are skipped per request, and if
 *     every candidate is capped the historical choice is returned unchanged, so
 *     a fully-capped pool degrades to today's behaviour instead of a new
 *     failure mode ("no available channels").
 */

export type ConversationCapLookup = {
  cap: number;
  matchedName: string;
};

export type ConversationCapSelectionInput<TSelected> = {
  requestedModel: string;
  excludeChannelIds: number[];
  /** Assistant replies this request already carries. */
  requiredTurns?: number;
  maxSkips?: number;
  select: (excludeChannelIds: number[]) => Promise<TSelected>;
  /** Learned per-conversation cap for a channel, or null when unknown. */
  lookupCap: (selected: TSelected, requestedModel: string) => ConversationCapLookup | null;
};

export const CONVERSATION_CAP_MAX_SKIPS_DEFAULT = 4;

export async function selectChannelSkippingCappedConversation<TSelected>(
  input: ConversationCapSelectionInput<TSelected>,
): Promise<TSelected> {
  const requiredTurns = Math.trunc(Number(input.requiredTurns) || 0);
  const baseExclude = input.excludeChannelIds ?? [];
  if (requiredTurns <= 0) {
    return await input.select(baseExclude);
  }

  const maxSkips = Math.max(0, Math.trunc(input.maxSkips ?? CONVERSATION_CAP_MAX_SKIPS_DEFAULT));
  const excluded = [...baseExclude];
  let fallback: TSelected | null = null;

  for (let hop = 0; hop <= maxSkips; hop += 1) {
    const selected = await input.select(hop === 0 ? baseExclude : excluded);
    if (!selected) return (fallback ?? selected) as TSelected;
    const known = input.lookupCap(selected, input.requestedModel);
    if (!known || requiredTurns < known.cap) return selected;
    fallback = selected;
    excluded.push(getSelectedChannelId(selected));
  }

  return (fallback ?? null) as TSelected;
}

function getSelectedChannelId<TSelected>(selected: TSelected): number {
  const channel = (selected as { channel?: { id?: unknown } } | null)?.channel;
  const id = Number(channel?.id);
  return Number.isFinite(id) ? Math.trunc(id) : -1;
}
