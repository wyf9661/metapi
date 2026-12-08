import { beforeEach, describe, expect, it, vi } from 'vitest';

const explainSelectionMock = vi.fn();

vi.mock('../services/tokenRouter.js', () => ({
  tokenRouter: {
    explainSelection: (...args: unknown[]) => explainSelectionMock(...args),
    selectChannel: vi.fn(),
    selectNextChannel: vi.fn(),
    selectPreferredChannel: vi.fn(),
    selectSpreadChannel: vi.fn(),
  },
}));

import { resolveNoChannelFailure } from './channelSelection.js';
import { EMPTY_DOWNSTREAM_ROUTING_POLICY } from '../services/downstreamPolicyTypes.js';

const base = {
  requestedModel: 'unknown-model',
  downstreamPolicy: EMPTY_DOWNSTREAM_ROUTING_POLICY,
  retryCount: 0,
};

describe('resolveNoChannelFailure', () => {
  beforeEach(() => {
    explainSelectionMock.mockReset();
  });

  it('answers 404 model_not_found when no route is configured for the model', async () => {
    explainSelectionMock.mockResolvedValue({ matched: false });

    const failure = await resolveNoChannelFailure(base);

    expect(failure.status).toBe(404);
    expect(failure.reportAllFailed).toBe(false);
    expect(failure.payload.error).toMatchObject({
      type: 'invalid_request_error',
      code: 'model_not_found',
    });
    expect(failure.payload.error.message).toContain('unknown-model');
  });

  it('keeps the historical 503 when the route exists but every channel is unusable', async () => {
    explainSelectionMock.mockResolvedValue({ matched: true });

    const failure = await resolveNoChannelFailure(base);

    expect(failure.status).toBe(503);
    expect(failure.reportAllFailed).toBe(true);
    expect(failure.payload.error.type).toBe('server_error');
    expect(failure.payload.error.code).toBeUndefined();
  });

  it('does not claim a missing model after attempts were already burned', async () => {
    const failure = await resolveNoChannelFailure({ ...base, retryCount: 2 });

    expect(failure.status).toBe(503);
    expect(explainSelectionMock).not.toHaveBeenCalled();
  });

  it('does not claim a missing model for an unavailable forced tester channel', async () => {
    const failure = await resolveNoChannelFailure({ ...base, forcedChannelId: 42 });

    expect(failure.status).toBe(503);
    expect(failure.payload.error.message).toContain('#42');
    expect(explainSelectionMock).not.toHaveBeenCalled();
  });

  it('falls back to 503 when the route match cannot be proven', async () => {
    explainSelectionMock.mockRejectedValueOnce(new Error('route table unavailable'));
    await expect(resolveNoChannelFailure(base)).resolves.toMatchObject({ status: 503 });

    explainSelectionMock.mockResolvedValueOnce(undefined);
    await expect(resolveNoChannelFailure(base)).resolves.toMatchObject({ status: 503 });
  });

  it('explains the model after applying the downstream key model mapping', async () => {
    explainSelectionMock.mockResolvedValue({ matched: false });

    await resolveNoChannelFailure({
      ...base,
      requestedModel: 'my-alias',
      downstreamPolicy: {
        ...EMPTY_DOWNSTREAM_ROUTING_POLICY,
        modelMappings: [{ from: 'my-alias', to: 'upstream-model' }],
      },
    });

    expect(explainSelectionMock).toHaveBeenCalledWith(
      'upstream-model',
      [],
      expect.objectContaining({ modelMappings: [{ from: 'my-alias', to: 'upstream-model' }] }),
    );
  });
});
