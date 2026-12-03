/**
 * A tool call the model printed instead of emitting.
 *
 * Some upstream relays answer a `tools` request with the call spelled out inside
 * `content` — the DeepSeek DSML spelling (full-width bars: `｜｜DSML｜｜`), a hybrid of
 * plain XML opening tags and DSML closing tags, or just the closing tags left behind
 * after the relay swallowed the opening ones. In every case `tool_calls` stays empty and
 * `finish_reason` is `stop`, so the client sees prose, finds no call, and ends the turn
 * with nothing to run.
 *
 * Two jobs live here, and they are deliberately separate:
 *   - `parseLeakedToolCalls` recovers a call when the markup still carries the tool name
 *     and its parameters;
 *   - `stripLeakedToolCallMarkup` removes the markup when it does not — a relay that ate
 *     the opening tags leaves nothing to recover, only residue that must never reach the
 *     client.
 *
 * Detection is intentionally narrow: a tag has to carry the DSML token. Plain `<parameter>`
 * or `a < b` in ordinary prose must survive untouched.
 */

export type LeakedToolCall = {
  id: string;
  name: string;
  /** JSON-encoded argument object, the same shape an upstream `tool_calls` entry carries. */
  arguments: string;
};

const FULL_WIDTH_BARS = /\uff5c+\s*DSML\s*\uff5c+/gi;
const DSML_TAG = /<[^<>]*DSML[^<>]*>/i;
const DSML_TAG_ALL = /<[^<>]*DSML[^<>]*>/gi;
const CLOSED_CALLS_BLOCK = /<[^<>]*DSML[^<>]*calls>[\s\S]*?<\/[^<>]*DSML[^<>]*calls>/gi;
const PARAMETER_TAG_BLOCK = /<parameter\b[^<>]*>[\s\S]*?<\/parameter\s*>/gi;
const WRAPPER_TAG_NAMES = new Set(['calls', 'invoke', 'dsml', 'tool_calls']);
const PARAMETER_TAG_NAMES = new Set(['parameter', 'param', 'arg', 'argument']);

/** Fold the full-width spelling (`｜｜DSML｜｜`) back to ASCII bars. */
export function normalizeDsmlBars(text: string): string {
  if (typeof text !== 'string') return '';
  return text.replace(FULL_WIDTH_BARS, '|DSML|');
}

/**
 * True when the text carries DSML markup — a complete block or the closing-tag residue.
 */
export function hasLeakedToolCallText(text: string): boolean {
  if (typeof text !== 'string' || !text.includes('<')) return false;
  return DSML_TAG.test(normalizeDsmlBars(text));
}

/** `<|DSML| calls>` / `</|DSML| parameter>` -> `<calls>` / `</parameter>` */
function defangDsmlTags(text: string): string {
  return normalizeDsmlBars(text).replace(/<(\/?)\s*\|DSML\|\s+/gi, '<$1');
}

type TagMatch = {
  start: number;
  end: number;
  closing: boolean;
  name: string;
  attrs: string;
};

function collectTags(text: string): TagMatch[] {
  const tags: TagMatch[] = [];
  const re = /<\s*(\/?)\s*([a-zA-Z_][\w:.-]*)([^<>]*)>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    tags.push({
      start: match.index,
      end: match.index + match[0].length,
      closing: match[1] === '/',
      name: match[2],
      attrs: match[3] || '',
    });
  }
  return tags;
}

function nameAttribute(attrs: string): string {
  const match = /name\s*=\s*["']([^"']+)["']/i.exec(attrs || '');
  return match ? match[1].trim() : '';
}

let idCounter = 0;

function freshToolCallId(): string {
  idCounter += 1;
  return `call_leaked_${Date.now().toString(36)}_${idCounter}`;
}

/**
 * Recover the call a model printed instead of emitting.
 *
 * Returns `null` when nothing describes a call — most importantly for the production
 * shape, where the opening tags are gone and only `</parameter></invoke></calls>` remains:
 * there is no tool name and no argument name left, so nothing can be reconstructed.
 */
export function parseLeakedToolCalls(text: string): { calls: LeakedToolCall[]; cleanText: string } | null {
  if (typeof text !== 'string' || !text.includes('<')) return null;
  if (!hasLeakedToolCallText(text)) return null;

  const defanged = defangDsmlTags(text);
  const calls: Array<{ name: string; params: Record<string, string> }> = [];

  // 1) An `<invoke name="X">` block — the canonical DSML spelling once the bars are
  //    folded and the DSML prefix removed from both opening and closing tags.
  const invokeRe = /<invoke\b([^<>]*)>([\s\S]*?)<\/invoke\s*>/gi;
  let invokeMatch: RegExpExecArray | null;
  while ((invokeMatch = invokeRe.exec(defanged)) !== null) {
    const invokeName = nameAttribute(invokeMatch[1]);
    if (!invokeName) continue;
    const params = collectParameters(invokeMatch[2]);
    if (Object.keys(params).length <= 0) continue;
    calls.push({ name: invokeName, params });
  }

  // 2) The hybrid spelling: opening tags are plain XML (`<run_code>`, `<parameter …>`),
  //    only the closing tags carry DSML. Every parameter belongs to the nearest opening
  //    tag before it that is not itself a wrapper or a parameter.
  if (calls.length <= 0) {
    const tags = collectTags(defanged);
    const paramRe = /<parameter\b([^<>]*)>([\s\S]*?)<\/parameter\s*>/gi;
    let paramMatch: RegExpExecArray | null;
    let current: { name: string; params: Record<string, string> } | null = null;
    while ((paramMatch = paramRe.exec(defanged)) !== null) {
      const paramName = nameAttribute(paramMatch[1]);
      if (!paramName) continue;
      let owner: TagMatch | null = null;
      for (const tag of tags) {
        if (tag.start >= paramMatch.index) break;
        if (tag.closing) continue;
        const lower = tag.name.toLowerCase();
        if (WRAPPER_TAG_NAMES.has(lower) || PARAMETER_TAG_NAMES.has(lower)) continue;
        owner = tag;
      }
      const toolName = owner ? (nameAttribute(owner.attrs) || owner.name) : '';
      if (!toolName) continue;
      if (!current || current.name !== toolName) {
        current = { name: toolName, params: {} };
        calls.push(current);
      }
      current.params[paramName] = paramMatch[2].trim();
    }
  }

  if (calls.length <= 0) return null;

  return {
    calls: calls.map((call) => ({
      id: freshToolCallId(),
      name: call.name,
      arguments: JSON.stringify(call.params),
    })),
    cleanText: stripLeakedToolCallMarkup(text),
  };
}

function collectParameters(body: string): Record<string, string> {
  const params: Record<string, string> = {};
  const re = /<parameter\b([^<>]*)>([\s\S]*?)<\/parameter\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const name = nameAttribute(match[1]);
    if (!name) continue;
    params[name] = match[2].trim();
  }
  return params;
}

/**
 * Remove the markup and keep the prose. Residue left by a relay that swallowed the
 * opening tags is dropped entirely; ordinary text (comparison operators, HTML, plain
 * `<parameter>` in a code sample) is returned unchanged.
 */
export function stripLeakedToolCallMarkup(text: string): string {
  if (typeof text !== 'string' || !hasLeakedToolCallText(text)) return text;

  let cleaned = normalizeDsmlBars(text);
  // A complete block carries its arguments inside; drop the whole region in one piece so
  // the parameter values never surface as prose. It is matched before the DSML prefix is
  // folded away, because that prefix is what identifies the block.
  cleaned = cleaned.replace(CLOSED_CALLS_BLOCK, '');
  cleaned = defangDsmlTags(cleaned);
  // Hybrid spelling: the opening tags are plain XML, so drop the parameter blocks too.
  cleaned = cleaned.replace(PARAMETER_TAG_BLOCK, '');
  // Whatever DSML tag is left is markup, never prose.
  cleaned = cleaned.replace(DSML_TAG_ALL, '');
  // Collapse the run of closing tags the block left behind (only when it is a run).
  cleaned = cleaned.replace(/(<\/[a-zA-Z_][\w:.-]*\s*>\s*){2,}/g, '');

  const trimmed = cleaned.trimEnd();
  return trimmed;
}

/**
 * Incremental filter for a streaming content channel.
 *
 * The same residue has to be kept off the wire while the stream is still open, so the
 * filter holds anything that could be the beginning of a DSML tag (`<…`) until the tag
 * closes, drops it when it carries the token, and passes everything else through. A
 * complete block is buffered until its closing tag and handed to `parseLeakedToolCalls`
 * so the call can be re-emitted as a structured one.
 */
export function createLeakedToolCallStreamFilter() {
  const HOLD_LIMIT = 4096;
  let buffer = '';
  let blockBuffer = '';
  let inBlock = false;

  const OPEN_BLOCK = /<\s*(?:\|DSML\||\uff5c+\s*DSML\s*\uff5c+)\s*(?:calls|invoke)\b[^<>]*>/i;
  const CLOSE_BLOCK = /<\s*\/\s*(?:\|DSML\||\uff5c+\s*DSML\s*\uff5c+)\s*(?:calls|invoke)\s*>/i;

  function drain(): { text: string; calls: LeakedToolCall[] } {
    let text = '';
    const calls: LeakedToolCall[] = [];
    for (;;) {
      if (inBlock) {
        const close = CLOSE_BLOCK.exec(buffer);
        if (!close) {
          if (buffer.length > HOLD_LIMIT) {
            // Never swallow an unbounded amount of a live stream.
            text += stripLeakedToolCallMarkup(blockBuffer + buffer);
            blockBuffer = '';
            buffer = '';
            inBlock = false;
          }
          break;
        }
        blockBuffer += buffer.slice(0, close.index + close[0].length);
        buffer = buffer.slice(close.index + close[0].length);
        inBlock = false;
        const parsed = parseLeakedToolCalls(blockBuffer);
        if (parsed) calls.push(...parsed.calls);
        // Whatever prose the block carried outside the markup is kept.
        if (parsed) text += parsed.cleanText;
        blockBuffer = '';
        continue;
      }

      const open = OPEN_BLOCK.exec(buffer);
      const lt = buffer.indexOf('<');
      if (open && (lt < 0 || open.index <= lt)) {
        text += buffer.slice(0, open.index);
        blockBuffer = open[0];
        buffer = buffer.slice(open.index + open[0].length);
        inBlock = true;
        continue;
      }
      if (lt < 0) {
        text += buffer;
        buffer = '';
        break;
      }
      if (lt > 0) {
        text += buffer.slice(0, lt);
        buffer = buffer.slice(lt);
        continue;
      }
      // buffer starts with '<'
      const tagEnd = buffer.indexOf('>');
      if (tagEnd < 0) {
        // Could still become a DSML tag; hold it. Anything that cannot (a bare comparison
        // operator, a half-written code snippet) is released immediately.
        if (buffer.length < 256 && /^<\s*\/?\s*[\uff5c|A-Za-z_]/.test(buffer)) break;
        text += buffer;
        buffer = '';
        break;
      }
      const tag = buffer.slice(0, tagEnd + 1);
      buffer = buffer.slice(tagEnd + 1);
      if (DSML_TAG.test(tag)) continue;
      text += tag;
    }
    return { text, calls };
  }

  return {
    push(chunk: string): { text: string; calls: LeakedToolCall[] } {
      if (typeof chunk !== 'string' || chunk.length <= 0) return { text: '', calls: [] };
      buffer += chunk;
      return drain();
    },
    flush(): { text: string; calls: LeakedToolCall[] } {
      const calls: LeakedToolCall[] = [];
      let text = '';
      const pending = blockBuffer + buffer;
      blockBuffer = '';
      buffer = '';
      inBlock = false;
      if (!pending) return { text, calls };
      const parsed = parseLeakedToolCalls(pending);
      if (parsed) {
        calls.push(...parsed.calls);
        text = parsed.cleanText;
      } else {
        text = stripLeakedToolCallMarkup(pending);
      }
      return { text, calls };
    },
  };
}

export type LeakedToolCallStreamFilter = ReturnType<typeof createLeakedToolCallStreamFilter>;
