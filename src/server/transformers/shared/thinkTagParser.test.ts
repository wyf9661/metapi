import { describe, expect, it } from 'vitest';

import { extractInlineThinkTags } from './thinkTagParser.js';

describe('extractInlineThinkTags', () => {
  it('splits a <think> block into reasoning', () => {
    expect(extractInlineThinkTags('<think>plan</think>answer')).toEqual({
      content: 'answer',
      reasoning: 'plan',
    });
  });

  it('splits a <thinking> block into reasoning', () => {
    expect(extractInlineThinkTags('<thinking>plan</thinking>answer')).toEqual({
      content: 'answer',
      reasoning: 'plan',
    });
  });

  it('keeps a <thinking> block closed before later prose', () => {
    expect(extractInlineThinkTags('<thinking>a\nb</thinking>done.')).toEqual({
      content: 'done.',
      reasoning: 'a\nb',
    });
  });

  it('leaves text without tags untouched', () => {
    expect(extractInlineThinkTags('plain')).toEqual({ content: 'plain', reasoning: '' });
  });
});
