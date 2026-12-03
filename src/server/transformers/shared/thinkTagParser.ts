export type ThinkTagParserState = {
  mode: 'content' | 'reasoning';
  pending: string;
};

// ` thinking` and `<thinking>` are the same idea spelled by different upstreams; both
// have to be recognised or the reasoning chain leaks into the answer as ordinary prose.
const OPEN_TAGS = ['<think>', '<thinking>'] as const;
const CLOSE_TAGS = ['</think>', '</thinking>'] as const;

function trailingPrefixLength(value: string, prefix: string): number {
  const maxLength = Math.min(value.length, prefix.length - 1);
  for (let length = maxLength; length > 0; length -= 1) {
    if (prefix.startsWith(value.slice(-length))) {
      return length;
    }
  }
  return 0;
}

function consumeChunkAgainstTags(
  source: string,
  tags: readonly string[],
  _target: 'content' | 'reasoning',
): { emitted: string; rest: string; matched: boolean } {
  const sourceLower = source.toLowerCase();
  let earliest = -1;
  let earliestTag = '';
  for (const tag of tags) {
    const index = sourceLower.indexOf(tag);
    if (index >= 0 && (earliest < 0 || index < earliest)) {
      earliest = index;
      earliestTag = tag;
    }
  }
  if (earliest >= 0) {
    return {
      emitted: source.slice(0, earliest),
      rest: source.slice(earliest + earliestTag.length),
      matched: true,
    };
  }

  // Hold the longest tail that is still a prefix of any tag, so `'<think'` waits for the
  // character that decides which spelling this is.
  let pendingLength = 0;
  for (const tag of tags) {
    pendingLength = Math.max(pendingLength, trailingPrefixLength(sourceLower, tag));
  }
  return {
    emitted: source.slice(0, source.length - pendingLength),
    rest: source.slice(source.length - pendingLength),
    matched: false,
  };
}

export function createThinkTagParserState(): ThinkTagParserState {
  return {
    mode: 'content',
    pending: '',
  };
}

export function consumeThinkTaggedText(
  state: ThinkTagParserState,
  chunk: string,
): { content: string; reasoning: string } {
  if (!chunk) {
    return { content: '', reasoning: '' };
  }

  let content = '';
  let reasoning = '';
  let rest = `${state.pending}${chunk}`;
  state.pending = '';

  while (rest.length > 0) {
    const currentTags = state.mode === 'content' ? OPEN_TAGS : CLOSE_TAGS;
    const consumed = consumeChunkAgainstTags(rest, currentTags, state.mode);
    if (state.mode === 'content') {
      content += consumed.emitted;
    } else {
      reasoning += consumed.emitted;
    }

    if (!consumed.matched) {
      state.pending = consumed.rest;
      break;
    }

    rest = consumed.rest;
    state.mode = state.mode === 'content' ? 'reasoning' : 'content';
  }

  return { content, reasoning };
}

export function flushThinkTaggedText(state: ThinkTagParserState): { content: string; reasoning: string } {
  if (!state.pending) {
    return { content: '', reasoning: '' };
  }

  const remainder = state.pending;
  state.pending = '';
  return state.mode === 'content'
    ? { content: remainder, reasoning: '' }
    : { content: '', reasoning: remainder };
}

export function extractInlineThinkTags(text: string): { content: string; reasoning: string } {
  if (!text) {
    return { content: '', reasoning: '' };
  }

  const state = createThinkTagParserState();
  const consumed = consumeThinkTaggedText(state, text);
  const flushed = flushThinkTaggedText(state);
  return {
    content: `${consumed.content}${flushed.content}`,
    reasoning: `${consumed.reasoning}${flushed.reasoning}`,
  };
}
