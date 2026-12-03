import { describe, expect, it } from 'vitest';

import {
  hasLeakedToolCallText,
  normalizeDsmlBars,
  parseLeakedToolCalls,
  stripLeakedToolCallMarkup,
} from './leakedToolCallText.js';

const BAR = '\uff5c\uff5c';

/**
 * The spelling clients actually see: the tag carries the full-width bar pair.
 */
function dsmlBlock(tool: string, param: string, value: string): string {
  return (
    `<${BAR}DSML${BAR} calls>`
    + `<${BAR}DSML${BAR} invoke name="${tool}">`
    + `<${BAR}DSML${BAR} parameter name="${param}" string="true">${value}</${BAR}DSML${BAR} parameter>`
    + `</${BAR}DSML${BAR} invoke></${BAR}DSML${BAR} calls>`
  );
}

/**
 * Verbatim tail observed in production: the relay swallowed every opening tag
 * and the parameter names, leaving three closing tags glued to the prose.
 */
const OBSERVED_TAIL = 'Let me check counts.'
  + `</${BAR}DSML${BAR} parameter>\n</${BAR}DSML${BAR} invoke>\n</${BAR}DSML${BAR} calls>`;

/**
 * Opening tags are plain XML, closing tags are DSML; the model mixes the two.
 */
const HYBRID = '<run_code>\n'
  + '<parameter name="code">print(1)</parameter>\n'
  + `<parameter name="description">say hi</${BAR}DSML${BAR} parameter>\n`
  + `</run_code></invoke></${BAR}DSML${BAR} parameter></${BAR}DSML${BAR} invoke></${BAR}DSML${BAR} calls>`;

describe('normalizeDsmlBars', () => {
  it('folds the full-width spelling back to ASCII bars', () => {
    expect(normalizeDsmlBars(`<${BAR}DSML${BAR} calls>`)).toBe('<|DSML| calls>');
  });

  it('leaves ordinary text untouched', () => {
    expect(normalizeDsmlBars('a < b && c > d')).toBe('a < b && c > d');
  });
});

describe('hasLeakedToolCallText', () => {
  it('recognises the block a model prints instead of emitting a call', () => {
    expect(hasLeakedToolCallText(`before ${dsmlBlock('bash', 'command', 'ls -l')} after`)).toBe(true);
  });

  it('recognises the production residue: closing tags only', () => {
    expect(hasLeakedToolCallText(OBSERVED_TAIL)).toBe(true);
  });

  it('ignores prose and code that never mentions DSML', () => {
    expect(hasLeakedToolCallText('a < b and c > d')).toBe(false);
    expect(hasLeakedToolCallText('<parameter name="x">1</parameter>')).toBe(false);
    expect(hasLeakedToolCallText('')).toBe(false);
  });
});

describe('parseLeakedToolCalls', () => {
  it('recovers a full-width DSML block', () => {
    const parsed = parseLeakedToolCalls(`before ${dsmlBlock('bash', 'command', 'ls -l')} after`);
    expect(parsed).not.toBeNull();
    expect(parsed!.calls).toHaveLength(1);
    expect(parsed!.calls[0].name).toBe('bash');
    expect(JSON.parse(parsed!.calls[0].arguments)).toEqual({ command: 'ls -l' });
    expect(parsed!.cleanText).toBe('before  after');
  });

  it('recovers the hybrid XML-open / DSML-close spelling', () => {
    const parsed = parseLeakedToolCalls(HYBRID);
    expect(parsed).not.toBeNull();
    expect(parsed!.calls).toHaveLength(1);
    expect(parsed!.calls[0].name).toBe('run_code');
    expect(JSON.parse(parsed!.calls[0].arguments)).toEqual({
      code: 'print(1)',
      description: 'say hi',
    });
    expect(parsed!.cleanText).not.toContain('DSML');
    expect(parsed!.cleanText).not.toContain('<parameter');
  });

  it('returns null when only residue is left: there is nothing to recover', () => {
    expect(parseLeakedToolCalls(OBSERVED_TAIL)).toBeNull();
  });

  it('returns null for plain prose', () => {
    expect(parseLeakedToolCalls('just an answer')).toBeNull();
  });
});

describe('stripLeakedToolCallMarkup', () => {
  it('removes the residue and keeps the prose', () => {
    const cleaned = stripLeakedToolCallMarkup(OBSERVED_TAIL);
    expect(cleaned).toBe('Let me check counts.');
  });

  it('removes a whole block', () => {
    const cleaned = stripLeakedToolCallMarkup(`before ${dsmlBlock('bash', 'command', 'ls -l')} after`);
    expect(cleaned).toBe('before  after');
  });

  it('keeps ordinary markup and comparison operators', () => {
    const text = 'if (a < b) { return "<div>x</div>"; }\n<parameter name="x">1</parameter>';
    expect(stripLeakedToolCallMarkup(text)).toBe(text);
  });
});
