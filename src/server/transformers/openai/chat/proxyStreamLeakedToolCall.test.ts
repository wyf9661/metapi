import { afterEach, describe, expect, it } from 'vitest';

import { config } from '../../../config.js';
import { createChatProxyStreamSession } from './proxyStream.js';

const BAR = '\uff5c\uff5c';

function readerOf(chunks: string[]) {
  let i = 0;
  return {
    async read() {
      if (i >= chunks.length) return { done: true };
      return { done: false, value: new TextEncoder().encode(chunks[i++]) };
    },
    async cancel() {},
    releaseLock() {},
  };
}

function contentChunk(content: string) {
  return `data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: { content } }] })}\n\n`;
}

function finishChunk(finishReason: string) {
  return `data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`;
}

const DONE = 'data: [DONE]\n\n';

function runSession(chunks: string[]) {
  const written: string[] = [];
  const session = createChatProxyStreamSession({
    downstreamFormat: 'openai',
    modelName: 'deepseek-test',
    successfulUpstreamPath: '/v1/chat/completions',
    writeLines: (lines) => written.push(...lines),
    writeRaw: (chunk) => written.push(chunk),
  });
  return session.run(readerOf(chunks), { end() {} }).then((result) => ({ result, written }));
}

const RESIDUE = `</${BAR}DSML${BAR} parameter>\n</${BAR}DSML${BAR} invoke>\n</${BAR}DSML${BAR} calls>`;

describe('chat proxy stream: a tool call printed as text', () => {
  const original = config.proxyLeakedToolCallFailEnabled;

  afterEach(() => {
    config.proxyLeakedToolCallFailEnabled = original;
  });

  it('never forwards the leaked markup to the client', async () => {
    config.proxyLeakedToolCallFailEnabled = true;
    const { written } = await runSession([
      contentChunk('Let me check counts.'),
      contentChunk(RESIDUE),
      finishChunk('stop'),
      DONE,
    ]);

    const body = written.join('');
    expect(body).not.toContain('DSML');
    expect(body).toContain('Let me check counts.');
  });

  it('fails the attempt so the channel is penalized and the client is not told "stop"', async () => {
    config.proxyLeakedToolCallFailEnabled = true;
    const { result } = await runSession([
      contentChunk('Let me check counts.'),
      contentChunk(RESIDUE),
      finishChunk('stop'),
      DONE,
    ]);

    expect(result).toMatchObject({
      status: 'failed',
      errorMessage: 'Upstream printed a tool call instead of emitting it',
    });
  });

  it('recovers a printed call into structured tool_calls', async () => {
    config.proxyLeakedToolCallFailEnabled = true;
    const { written, result } = await runSession([
      contentChunk('before '),
      contentChunk(`<${BAR}DSML${BAR} calls><${BAR}DSML${BAR} invoke name="bash">`),
      contentChunk(`<${BAR}DSML${BAR} parameter name="command" string="true">ls -l</${BAR}DSML${BAR} parameter>`),
      contentChunk(`</${BAR}DSML${BAR} invoke></${BAR}DSML${BAR} calls>`),
      finishChunk('stop'),
      DONE,
    ]);

    const body = written.join('');
    expect(body).not.toContain('DSML');
    expect(body).toContain('tool_calls');
    expect(body).toContain('"name":"bash"');
    expect(body).toContain('command');
    expect(body).toContain('"finish_reason":"tool_calls"');
    expect(result.status).toBe('completed');
  });

  it('leaves ordinary markup and comparison operators alone', async () => {
    config.proxyLeakedToolCallFailEnabled = true;
    const { written, result } = await runSession([
      contentChunk('if (a < b) return "<div>x</div>";'),
      finishChunk('stop'),
      DONE,
    ]);

    const body = written.join('');
    expect(body).toContain('a < b');
    expect(body).toContain('<div>x</div>');
    expect(result.status).toBe('completed');
  });

  it('does not fail when the gate is off, but still strips the markup', async () => {
    config.proxyLeakedToolCallFailEnabled = false;
    const { written, result } = await runSession([
      contentChunk('Let me check counts.'),
      contentChunk(RESIDUE),
      finishChunk('stop'),
      DONE,
    ]);

    expect(written.join('')).not.toContain('DSML');
    expect(result.status).toBe('completed');
  });
});
