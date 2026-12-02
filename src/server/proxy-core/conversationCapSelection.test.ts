import { describe, expect, it, vi } from 'vitest';
import { selectChannelSkippingCappedConversation } from './conversationCapSelection.js';

type FakeChannel = { channel: { id: number; sourceModel: string }; site: { id: number } };

function channel(id: number, siteId: number, sourceModel = 'gpt-6.1-sol'): FakeChannel {
  return { channel: { id, sourceModel }, site: { id: siteId } };
}

const cap105 = new Map<number, number>([
  [1, 105],
]);

function lookup(selected: FakeChannel, _model: string) {
  const cap = cap105.get(selected.channel.id);
  return cap == null ? null : { cap, matchedName: selected.channel.sourceModel };
}

describe('selectChannelSkippingCappedConversation', () => {
  it('does nothing when the request carries no conversation length', async () => {
    const select = vi.fn(async () => channel(1, 100));
    const selected = await selectChannelSkippingCappedConversation({
      requestedModel: 'gpt-6.1-sol',
      excludeChannelIds: [],
      requiredTurns: 0,
      select,
      lookupCap: lookup,
    });
    expect(selected?.channel.id).toBe(1);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('keeps a candidate whose learned cap the conversation has not reached', async () => {
    const select = vi.fn(async () => channel(1, 100));
    const selected = await selectChannelSkippingCappedConversation({
      requestedModel: 'gpt-6.1-sol',
      excludeChannelIds: [],
      requiredTurns: 104,
      select,
      lookupCap: lookup,
    });
    expect(selected?.channel.id).toBe(1);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('skips a capped candidate and takes the next one', async () => {
    const select = vi.fn(async (exclude: number[]) => (
      exclude.includes(1) ? channel(2, 200) : channel(1, 100)
    ));
    const selected = await selectChannelSkippingCappedConversation({
      requestedModel: 'gpt-6.1-sol',
      excludeChannelIds: [],
      requiredTurns: 105,
      select,
      lookupCap: lookup,
    });
    expect(selected?.channel.id).toBe(2);
    expect(select).toHaveBeenCalledTimes(2);
    expect(select.mock.calls[1]![0]).toEqual([1]);
  });

  it('reaching the cap exactly is enough to skip (the relay already refused there)', async () => {
    const select = vi.fn(async (exclude: number[]) => (
      exclude.includes(1) ? channel(2, 200) : channel(1, 100)
    ));
    const selected = await selectChannelSkippingCappedConversation({
      requestedModel: 'gpt-6.1-sol',
      excludeChannelIds: [],
      requiredTurns: 105,
      select,
      lookupCap: lookup,
    });
    expect(selected?.channel.id).toBe(2);
  });

  it('falls back to the capped candidate when every candidate is capped', async () => {
    // A single-site pool: skipping leaves nothing, and "no available channels"
    // would be a worse answer than the historical one.
    const select = vi.fn(async (exclude: number[]) => (exclude.includes(1) ? null : channel(1, 100)));
    const selected = await selectChannelSkippingCappedConversation({
      requestedModel: 'gpt-6.1-sol',
      excludeChannelIds: [],
      requiredTurns: 200,
      select,
      lookupCap: lookup,
    });
    expect(selected?.channel.id).toBe(1);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('never skips more than the bound', async () => {
    cap105.set(3, 10);
    const select = vi.fn(async () => channel(3, 300));
    await selectChannelSkippingCappedConversation({
      requestedModel: 'gpt-6.1-sol',
      excludeChannelIds: [],
      requiredTurns: 50,
      maxSkips: 2,
      select,
      lookupCap: lookup,
    });
    expect(select).toHaveBeenCalledTimes(3);
    cap105.delete(3);
  });

  it('keeps caller exclusions untouched on the first hop', async () => {
    const select = vi.fn(async () => channel(2, 200));
    await selectChannelSkippingCappedConversation({
      requestedModel: 'gpt-6.1-sol',
      excludeChannelIds: [9],
      requiredTurns: 3,
      select,
      lookupCap: lookup,
    });
    expect(select.mock.calls[0]![0]).toEqual([9]);
  });
});
