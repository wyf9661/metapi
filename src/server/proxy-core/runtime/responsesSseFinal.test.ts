import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Response } from 'undici';

import { collectResponsesFinalPayloadFromSse } from './responsesSseFinal.js';
import { parseProxyUsage } from '../../services/proxyUsageParser.js';

describe('collectResponsesFinalPayloadFromSse', () => {
  afterEach(() => vi.useRealTimers());

  it('cancels a stalled SSE collection before waiting forever for its terminal event', async () => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {"type":"response.created","response":{"output":[]}}\n\n'));
      },
      cancel,
    }), { headers: { 'content-type': 'text/event-stream' } });
    const settled = collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4', { idleTimeoutMs: 30 })
      .then(() => 'resolved', (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(31);
    // Release the fixture if the old implementation ignored the guard, so
    // RED is a bounded assertion failure rather than a test-runner timeout.
    if (!cancel.mock.calls.length) streamController.close();
    const outcome = await settled;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(outcome).toContain('response body idle timeout');
  });

  it('treats event:error payloads as upstream failures', async () => {
    const upstream = {
      async text() {
        return [
          'event: error',
          'data: {"error":{"message":"quota exceeded"},"type":"error"}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      },
    };

    await expect(collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4'))
      .rejects
      .toThrow('quota exceeded');
  });

  it.each([
    'data: {"type":"response.created","response":{"id":"resp_cut","output":[]}}\n\n',
    'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_cut","delta":"partial"}\n\n',
  ])('rejects a closed stream without its explicit terminal event', async (rawText) => {
    await expect(collectResponsesFinalPayloadFromSse({ text: async () => rawText }, 'fixture-model'))
      .rejects.toThrow('stream disconnected before terminal responses event');
  });

  it('keeps cached tokens when the terminal response usage omits details but the event envelope carries them', async () => {
    const upstream = {
      async text() {
        return [
          'event: response.completed',
          'data: {"type":"response.completed","usage":{"input_tokens":129100,"output_tokens":204,"total_tokens":129304,"input_tokens_details":{"cached_tokens":125824}},"response":{"id":"resp_cached","model":"grok-4.7","status":"completed","output":[],"usage":{"input_tokens":129100,"output_tokens":204,"total_tokens":129304}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      },
    };

    const collected = await collectResponsesFinalPayloadFromSse(upstream, 'grok-4.7');
    const usage = (collected.payload as { usage?: { input_tokens_details?: { cached_tokens?: number } } }).usage;
    expect(usage?.input_tokens_details?.cached_tokens).toBe(125824);
    expect(parseProxyUsage(collected.payload).cacheReadTokens).toBe(125824);
  });

  it('prefers aggregated stream content when response.completed only carries an empty output array', async () => {
    const upstream = {
      async text() {
        return [
          'event: response.created',
          'data: {"type":"response.created","response":{"id":"resp_empty_completed","model":"gpt-5.4","created_at":1706000000,"status":"in_progress","output":[]}}',
          '',
          'event: response.output_item.added',
          'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_empty_completed","type":"message","role":"assistant","status":"in_progress","content":[]}}',
          '',
          'event: response.output_text.delta',
          'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_empty_completed","delta":"pong"}',
          '',
          'event: response.completed',
          'data: {"type":"response.completed","response":{"id":"resp_empty_completed","model":"gpt-5.4","status":"completed","output":[],"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      },
    };

    await expect(collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4'))
      .resolves
      .toMatchObject({
        payload: {
          id: 'resp_empty_completed',
          status: 'completed',
          output: [
            {
              id: 'msg_empty_completed',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'pong',
                },
              ],
            },
          ],
          output_text: 'pong',
          usage: {
            input_tokens: 3,
            output_tokens: 1,
            total_tokens: 4,
          },
        },
      });
  });

  it('decodes zstd-compressed responses SSE before aggregating the final payload', async () => {
    const upstream = new Response(zstdCompressSync(Buffer.from([
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_zstd_completed","model":"gpt-5.4","created_at":1706000000,"status":"in_progress","output":[]}}',
      '',
      'event: response.output_item.added',
      'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_zstd_completed","type":"message","role":"assistant","status":"in_progress","content":[]}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_zstd_completed","delta":"你好，来自 zstd 聚合 SSE"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_zstd_completed","model":"gpt-5.4","status":"completed","output":[],"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'))), {
      status: 200,
      headers: {
        'content-encoding': 'zstd',
        'content-type': 'text/event-stream; charset=utf-8',
      },
    });

    await expect(collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4'))
      .resolves
      .toMatchObject({
        payload: {
          id: 'resp_zstd_completed',
          status: 'completed',
          output_text: '你好，来自 zstd 聚合 SSE',
        },
        rawText: expect.stringContaining('你好，来自 zstd 聚合 SSE'),
      });
  });

  it('returns response.incomplete payloads instead of treating them as upstream failures', async () => {
    const upstream = {
      async text() {
        return [
          'event: response.created',
          'data: {"type":"response.created","response":{"id":"resp_incomplete_terminal","model":"gpt-5.4","created_at":1706000000,"status":"in_progress","output":[]}}',
          '',
          'event: response.incomplete',
          'data: {"type":"response.incomplete","response":{"id":"resp_incomplete_terminal","model":"gpt-5.4","status":"incomplete","output":[{"id":"msg_incomplete_1","type":"message","role":"assistant","status":"incomplete","content":[{"type":"output_text","text":"partial answer"}]}],"output_text":"partial answer","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      },
    };

    await expect(collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4'))
      .resolves
      .toMatchObject({
        payload: {
          id: 'resp_incomplete_terminal',
          status: 'incomplete',
          output_text: 'partial answer',
          incomplete_details: {
            reason: 'max_output_tokens',
          },
        },
      });
  });

  it('returns response.incomplete terminal payloads instead of throwing', async () => {
    const upstream = {
      async text() {
        return [
          'event: response.created',
          'data: {"type":"response.created","response":{"id":"resp_incomplete_1","model":"gpt-5.4","created_at":1706000000,"status":"in_progress","output":[]}}',
          '',
          'event: response.output_text.delta',
          'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_incomplete_1","delta":"partial"}',
          '',
          'event: response.incomplete',
          'data: {"type":"response.incomplete","response":{"id":"resp_incomplete_1","model":"gpt-5.4","status":"incomplete","output":[{"id":"msg_incomplete_1","type":"message","role":"assistant","status":"incomplete","content":[{"type":"output_text","text":"partial"}]}],"incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      },
    };

    await expect(collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4'))
      .resolves
      .toMatchObject({
        payload: {
          id: 'resp_incomplete_1',
          status: 'incomplete',
          incomplete_details: {
            reason: 'max_output_tokens',
          },
          output_text: 'partial',
        },
      });
  });

  it('treats response.incomplete as terminal even when only response.output carries the visible text', async () => {
    const upstream = {
      async text() {
        return [
          'event: response.created',
          'data: {"type":"response.created","response":{"id":"resp_incomplete_output_only","model":"gpt-5.4","created_at":1706000000,"status":"in_progress","output":[]}}',
          '',
          'event: response.incomplete',
          'data: {"type":"response.incomplete","response":{"id":"resp_incomplete_output_only","model":"gpt-5.4","status":"incomplete","output":[{"id":"msg_incomplete_output_only","type":"message","role":"assistant","status":"incomplete","content":[{"type":"output_text","text":"partial from output"}]}],"incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      },
    };

    await expect(collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4'))
      .resolves
      .toMatchObject({
        payload: {
          id: 'resp_incomplete_output_only',
          status: 'incomplete',
          output: [
            {
              id: 'msg_incomplete_output_only',
              type: 'message',
              role: 'assistant',
              status: 'incomplete',
              content: [
                {
                  type: 'output_text',
                  text: 'partial from output',
                },
              ],
            },
          ],
          output_text: 'partial from output',
          incomplete_details: {
            reason: 'max_output_tokens',
          },
        },
      });
  });

  it('preserves incomplete item status when response.incomplete needs aggregate output repair', async () => {
    const upstream = {
      async text() {
        return [
          'event: response.created',
          'data: {"type":"response.created","response":{"id":"resp_incomplete_repair","model":"gpt-5.4","created_at":1706000000,"status":"in_progress","output":[]}}',
          '',
          'event: response.output_item.added',
          'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_incomplete_repair","type":"message","role":"assistant","status":"in_progress","content":[]}}',
          '',
          'event: response.output_text.delta',
          'data: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_incomplete_repair","delta":"partial repair"}',
          '',
          'event: response.incomplete',
          'data: {"type":"response.incomplete","response":{"id":"resp_incomplete_repair","model":"gpt-5.4","status":"incomplete","output":[],"incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
      },
    };

    await expect(collectResponsesFinalPayloadFromSse(upstream, 'gpt-5.4'))
      .resolves
      .toMatchObject({
        payload: {
          id: 'resp_incomplete_repair',
          status: 'incomplete',
          output: [
            {
              id: 'msg_incomplete_repair',
              type: 'message',
              role: 'assistant',
              status: 'incomplete',
              content: [
                {
                  type: 'output_text',
                  text: 'partial repair',
                },
              ],
            },
          ],
          output_text: 'partial repair',
          incomplete_details: {
            reason: 'max_output_tokens',
          },
        },
      });
  });
});
