import { describe, expect, it } from 'vitest';
import { detectConversationTurnCap } from './conversationTurnSignals.js';

describe('detectConversationTurnCap', () => {
  it('reads the cap from the relay that counts model turns in Chinese', () => {
    expect(detectConversationTurnCap(
      400,
      'Upstream returned HTTP 400: 当前会话模型已回复 105 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话；其他客户端请新建对话。This conversation has reached 105 model turns.',
    )).toBe(105);
  });

  it('reads the cap from the English "reached N model turns" wording alone', () => {
    expect(detectConversationTurnCap(
      400,
      'This conversation has reached 64 model turns.',
    )).toBe(64);
  });

  it('reads the cap from "N turns per conversation" wording', () => {
    expect(detectConversationTurnCap(
      400,
      'Maximum of 40 turns per conversation exceeded.',
    )).toBe(40);
  });

  it('reads the cap from a turn-limit phrase with the number after it', () => {
    expect(detectConversationTurnCap(
      422,
      '{"error":{"message":"conversation turn limit: 80","type":"invalid_request_error"}}',
    )).toBe(80);
  });

  it('reads the cap from the Chinese "超出 N 轮" wording', () => {
    expect(detectConversationTurnCap(400, '本轮对话已超出 30 轮的限制，请新建会话')).toBe(30);
  });

  it('ignores a context-window overflow (tokens, not turns)', () => {
    expect(detectConversationTurnCap(
      400,
      "This model's maximum context length is 128000 tokens. However, your messages resulted in 133892 tokens.",
    )).toBeNull();
  });

  it('ignores generic 400s that say nothing about a turn cap', () => {
    expect(detectConversationTurnCap(400, 'Invalid request')).toBeNull();
    expect(detectConversationTurnCap(400, "Missing required parameter: 'text.format'")).toBeNull();
  });

  it('ignores rate-limit and server errors', () => {
    expect(detectConversationTurnCap(429, 'Rate limit reached for requests')).toBeNull();
    expect(detectConversationTurnCap(502, 'upstream error')).toBeNull();
    expect(detectConversationTurnCap(0, 'terminated')).toBeNull();
  });

  it('requires a turn-shaped status (a 200 body never teaches the router)', () => {
    expect(detectConversationTurnCap(200, 'This conversation has reached 105 model turns.')).toBeNull();
  });
});
