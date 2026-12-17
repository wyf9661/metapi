import { describe, expect, it } from 'vitest';
import {
  detectConversationTurnCap,
  detectConversationTurnRejection,
  proposeConversationTurnBudget,
} from './conversationTurnSignals.js';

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

describe('detectConversationTurnRejection', () => {
  const XINGCHI = 'Upstream returned HTTP 400: 当前会话模型已回复 105 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话；其他客户端请新建对话。This conversation has reached 105 model turns.';

  it('splits an explicit ceiling from a rejected-count on the xingchi wording', () => {
    // The xingchi relay quotes the count it had when it refused — that is a
    // rejectedAt, not a ceiling (the plugin learned half of it for this reason).
    expect(detectConversationTurnRejection(400, XINGCHI)).toEqual({
      limit: null,
      rejectedAt: 105,
      code: null,
    });
    expect(detectConversationTurnRejection(400, '当前会话模型已回复 105 轮，达到上限 100 轮。')).toEqual({
      limit: 100,
      rejectedAt: null,
      code: null,
    });
  });

  it('reads the structured session_turn_limit_exceeded code at any failure status', () => {
    expect(detectConversationTurnRejection(400, '{"error":{"code":"session_turn_limit_exceeded","max_model_turns":"80"}}')).toEqual({
      limit: 80,
      rejectedAt: null,
      code: 'session_turn_limit_exceeded',
    });
    // A relay that reports the same verdict as a 500 still carries a number.
    expect(detectConversationTurnRejection(500, 'session_turn_limit_exceeded: 20 turns')).toEqual({
      limit: 20,
      rejectedAt: null,
      code: 'session_turn_limit_exceeded',
    });
    // Code without any number: still a turn verdict, just nothing to learn.
    expect(detectConversationTurnRejection(409, '{"error":{"code":"session_turn_limit_exceeded"}}')).toEqual({
      limit: null,
      rejectedAt: null,
      code: 'session_turn_limit_exceeded',
    });
  });

  it('never trusts a structured code inside a 200 body', () => {
    expect(detectConversationTurnRejection(200, '{"error":{"code":"session_turn_limit_exceeded"}}')).toBeNull();
  });

  it('prefers structured fields, then explicit ceilings, then rejected counts', () => {
    expect(detectConversationTurnRejection(422, '{"error":{"code":"x","turn_limit":"10"}}')?.limit).toBe(10);
    expect(detectConversationTurnRejection(400, 'Maximum of 40 turns per conversation exceeded.')?.limit).toBe(40);
    expect(detectConversationTurnRejection(400, '本轮对话已超出 30 轮的限制')?.limit).toBe(30);
    expect(detectConversationTurnRejection(400, '当前会话已满 10 轮对话')?.limit).toBe(10);
    expect(detectConversationTurnRejection(400, 'This conversation has reached 64 model turns.')?.rejectedAt).toBe(64);
  });

  it('rejects implausible numbers and non-turn wording', () => {
    expect(detectConversationTurnRejection(400, 'This model\'s maximum context length is 128000 tokens.')).toBeNull();
    expect(detectConversationTurnRejection(400, 'Invalid request')).toBeNull();
    expect(detectConversationTurnRejection(429, 'Rate limit reached for requests')).toBeNull();
  });
});

describe('proposeConversationTurnBudget', () => {
  it('backs an explicit ceiling off by the margin', () => {
    expect(proposeConversationTurnBudget({ limit: 40, rejectedAt: null, code: null })).toBe(35);
    // A tiny ceiling clamps at zero instead of going negative.
    expect(proposeConversationTurnBudget({ limit: 3, rejectedAt: null, code: null })).toBe(0);
  });

  it('halves a rejected count — the plugin\'s conservative semantics', () => {
    expect(proposeConversationTurnBudget({ limit: null, rejectedAt: 105, code: null })).toBe(52);
  });

  it('clamps the rejected count by what this gateway actually sent', () => {
    expect(proposeConversationTurnBudget(
      { limit: null, rejectedAt: 105, code: null },
      80,
    )).toBe(40);
    // A zero/unknown sent count falls back to the reported count itself.
    expect(proposeConversationTurnBudget(
      { limit: null, rejectedAt: 105, code: null },
      0,
    )).toBe(52);
  });

  it('returns null when the rejection quotes no number at all', () => {
    expect(proposeConversationTurnBudget({ limit: null, rejectedAt: null, code: 'session_turn_limit_exceeded' })).toBeNull();
    expect(proposeConversationTurnBudget(null)).toBeNull();
  });
});
