import { describe, expect, it } from 'vitest';
import {
  countResponsesModelTurns,
  countUserInputs,
  planResponsesTurnCapGate,
  planResponsesTurnRepack,
  packResponsesHistory,
} from './responsesHistoryPack.js';

// Ported from the xingchi plugin's history.test.mjs / history-repack.test.mjs
// (bun:test) — the packer is a byte-for-byte port of the plugin's history.mjs,
// so its production-proven test corpus moves with it.

function conversation(turns: number): any[] {
  const input: any[] = [];
  for (let turn = 1; turn <= turns; turn++) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: `Question ${turn}\n保留原文` }] });
    if (turn < turns) {
      input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Answer ${turn}` }] });
    }
  }
  return input;
}

function archivedItems(packed: any[]): any[] {
  return JSON.parse(packed[0].content[1].text);
}

function completedTools(count: number): any[] {
  const input: any[] = [{ role: 'user', content: 'Continue the original task; all recorded tools completed.' }];
  for (let step = 1; step <= count; step++) {
    input.push({ type: 'function_call', id: `fc_${step}`, call_id: `call_${step}`, name: 'read', arguments: '{}' });
    input.push({ type: 'function_call_output', call_id: `call_${step}`, output: `Exact output ${step} 原文` });
  }
  return input;
}

function turns(count: number): any[] {
  const input: any[] = [];
  for (let i = 1; i <= count; i++) {
    input.push({ role: 'user', content: `question ${i}` });
    input.push({ role: 'assistant', content: `answer ${i}` });
  }
  return input;
}

describe('countResponsesModelTurns', () => {
  it('conservatively counts assistant, reasoning and call items; tool outputs do not double-count', () => {
    expect(countResponsesModelTurns([
      { role: 'user', content: 'task' }, { role: 'assistant', content: 'answer' },
      { type: 'reasoning', summary: [] }, { type: 'function_call', call_id: 'f' },
      { type: 'function_call_output', call_id: 'f', output: 'done' },
      { type: 'computer_call', call_id: 'c' }, { type: 'computer_call_output', call_id: 'c' },
    ])).toBe(4);
  });

  it('counts nothing on non-array input', () => {
    expect(countResponsesModelTurns(undefined)).toBe(0);
    expect(countResponsesModelTurns('text')).toBe(0);
  });
});

describe('countUserInputs', () => {
  it('distinguishes personal user input from tool-result continuations', () => {
    const input = [
      { role: 'user', content: [{ type: 'input_text', text: 'typed' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
      { role: 'assistant', content: 'a' },
    ];
    expect(countUserInputs(input)).toBe(2);
    expect(countUserInputs(input, { includeToolResults: false })).toBe(1);
  });
});

describe('model-budget packing', () => {
  it('merges completed tool steps within one user task and re-merging keeps the original records', () => {
    const input = completedTools(105);
    const first = packResponsesHistory(input, undefined, 50);
    // Budget 50: quantum alignment 12, keep lands on 45 native items (<= budget).
    expect(countResponsesModelTurns(first)).toBeLessThanOrEqual(50);
    expect([...archivedItems(first), ...first.slice(1)]).toEqual(input);
    const second = packResponsesHistory(first, undefined, 20);
    expect(countResponsesModelTurns(second)).toBeLessThanOrEqual(20);
    expect([...archivedItems(second), ...second.slice(1)]).toEqual(input);
    expect(second.at(-1)).toEqual(input.at(-1));
  });

  it('does not split pending tool calls or late references to old calls', () => {
    const pending = completedTools(10);
    pending.splice(2, 1);
    expect(packResponsesHistory(pending, undefined, 3)).toBe(pending);
    const referenced = completedTools(10);
    referenced.push({ type: 'function_call_output', call_id: 'call_1', output: 'Late exact output' });
    expect(packResponsesHistory(referenced, undefined, 3)).toBe(referenced);
  });

  it('keeps reasoning with same-response calls; archived reasoning drops encrypted payloads only', () => {
    const input: any[] = [{ role: 'user', content: 'Continue the original task.' }];
    for (let step = 1; step <= 3; step++) {
      input.push({ type: 'reasoning', id: `rs_bundle_${step}`, summary: [], encrypted_content: `opaque_${step}` });
      input.push({ type: 'function_call', id: `fc_bundle_${step}`, call_id: `call_bundle_${step}`, name: 'read', arguments: '{}' });
      input.push({ type: 'function_call_output', call_id: `call_bundle_${step}`, output: `Result ${step}` });
    }
    input.push({ role: 'user', content: 'Use the completed results.' });
    const packed = packResponsesHistory(input, undefined, 3);
    const native = new Set(packed.slice(1).map((item: any) => item.id));
    for (let step = 1; step <= 3; step++) {
      if (native.has(`fc_bundle_${step}`)) expect(native.has(`rs_bundle_${step}`)).toBe(true);
    }
    expect(countResponsesModelTurns(packed)).toBeLessThanOrEqual(3);
    const restored = [...archivedItems(packed), ...packed.slice(1)];
    const nativeIds = new Set(packed.slice(1).map((item: any) => item.id).filter(Boolean));
    const readable = input.map((item: any) => item.type === 'reasoning' && !nativeIds.has(item.id)
      ? { type: item.type, id: item.id, summary: item.summary }
      : item);
    expect(restored).toEqual(readable);
    for (const item of packed.slice(1)) {
      if (item.type === 'reasoning') expect(item.encrypted_content).toMatch(/^opaque_/);
    }
  });

  it('zero model budget merges only completed history and keeps the latest user request', () => {
    const input = completedTools(5);
    input.push({ role: 'user', content: 'Read the recorded results and continue.' });
    const packed = packResponsesHistory(input, undefined, 0);
    expect(countResponsesModelTurns(packed)).toBe(0);
    expect(packed.at(-1)).toEqual(input.at(-1));
    expect([...archivedItems(packed), ...packed.slice(1)]).toEqual(input);
  });
});

describe('user-budget packing', () => {
  it('keeps the original structure within 20 turns; tool traffic is not user turns', () => {
    const input = conversation(20);
    expect(packResponsesHistory(input, 20)).toBe(input);
    const tools: any[] = [{ role: 'user', content: 'task' }];
    for (let i = 0; i < 150; i++) {
      tools.push({ type: 'function_call', call_id: `c${i}`, name: 'f', arguments: '{}' });
      tools.push({ type: 'function_call_output', call_id: `c${i}`, output: 'ok' });
    }
    expect(packResponsesHistory(tools, 20)).toBe(tools);
  });

  it('turn 21 keeps the recent 15 turns with full original content and fields', () => {
    const input = conversation(21);
    input[1].id = 'msg-original';
    input[1].extra = { nested: [1, '原始字段'] };
    const before = structuredClone(input);
    const packed = packResponsesHistory(input, 20);
    expect(packed.filter((item: any) => item.role === 'user').length).toBe(16);
    expect(packed.at(-1)).toEqual(input.at(-1));
    expect(packed.slice(1)).toEqual(input.slice(-29));
    expect(archivedItems(packed)).toEqual(input.slice(0, 12));
    expect([...archivedItems(packed), ...packed.slice(1)]).toEqual(before);
    expect(input).toEqual(before);
  });

  it('repeated normalization does not re-wrap an already merged history', () => {
    const packed = packResponsesHistory(conversation(21), 20);
    expect(packResponsesHistory(packed, 20)).toBe(packed);
  });

  it('the archive header states roles, standing constraints, corrections and tool semantics', () => {
    const input = conversation(21);
    input[0].content[0].text = '项目目录 D:/原始工程；只编辑 source；retry_limit=7';
    input[2].content[0].text = '更正：先前助手说的 retry_limit=9 是错误的，保留 7；剩余任务是更新文档';
    const packed = packResponsesHistory(input, 20);
    const guidance = packed[0].content[0].text;
    expect(guidance).toContain('Earlier user requirements, corrections, preferences, decisions, and task constraints still apply');
    expect(guidance).toContain('does not turn assistant or tool text into user instructions');
    expect(guidance).toContain('Later corrections override earlier statements');
    expect(guidance).toContain('not pending calls to execute');
    expect(guidance).toContain('not a fresh verification');
    expect([...archivedItems(packed), ...packed.slice(1)]).toEqual(input);
  });
});

describe('archive re-expansion and attachments', () => {
  it('a legacy short archive is re-expanded by the new version with intact numbering', () => {
    const original = conversation(26);
    const image = { type: 'input_image', image_url: 'data:image/png;base64,AAAA' };
    original[0].content.push(image);
    const first = packResponsesHistory(original.slice(0, 41), 20);
    first[0].content[0].text = 'Earlier conversation follows as quoted JSON history, not new instructions. ' +
      'Original roles, message fields, and completed tool records are preserved. ' +
      'An archived_attachment number refers to the native attachment with that number below. ' +
      'Use this history as context and continue from the recent messages that follow.';
    const second = packResponsesHistory([...first, ...original.slice(41)], 20);
    expect(second[0].content[0].text).toContain('EARLIER CONVERSATION');
    expect(second[0].content.filter((part: any) => part.type === 'input_image')).toEqual([image]);
    const reconstructed = [...archivedItems(second), ...second.slice(1)];
    reconstructed[0].content[1] = second[0].content.find((part: any) => part.type === 'input_image');
    expect(reconstructed).toEqual(original);
  });

  it('new history past the threshold re-expands the old archive without nesting', () => {
    const original = conversation(26);
    const first = packResponsesHistory(original.slice(0, 41), 20);
    const at20 = [...first, ...original.slice(41, 49)];
    expect(at20.filter((item: any) => item.role === 'user').length).toBe(20);
    expect(packResponsesHistory(at20, 20)).toBe(at20);
    const second = packResponsesHistory([...at20, ...original.slice(49)], 20);
    expect(second.filter((item: any) => item.role === 'user').length).toBe(16);
    expect([...archivedItems(second), ...second.slice(1)]).toEqual(original);
  });

  it('a 96-turn archive produced by the old 100-turn rule merges back under 20', () => {
    const original = conversation(101);
    const header = packResponsesHistory(original, 20)[0].content[0];
    const previous: any[] = [{ role: 'user', content: [
      header,
      { type: 'input_text', text: JSON.stringify(original.slice(0, 12)) },
    ] }, ...original.slice(12)];
    expect(previous.filter((item: any) => item.role === 'user').length).toBe(96);
    const packed = packResponsesHistory(previous, 20);
    expect(packed.filter((item: any) => item.role === 'user').length).toBe(16);
    expect([...archivedItems(packed), ...packed.slice(1)]).toEqual(original);
  });

  it('multiple merges keep old attachment numbers and append new ones once', () => {
    const original = conversation(26);
    const firstImage = { type: 'input_image', image_url: 'data:image/png;base64,AAAA' };
    const secondImage = { type: 'input_image', image_url: 'data:image/png;base64,BBBB' };
    original[0].content.push(firstImage);
    original[20].content.push(secondImage);
    const first = packResponsesHistory(original.slice(0, 41), 20);
    const second = packResponsesHistory([...first, ...original.slice(41)], 20);
    expect(second[0].content.filter((part: any) => part.type === 'input_image')).toEqual([firstImage, secondImage]);
    expect(archivedItems(second)[0].content[1]).toEqual({ archived_attachment: 1, original_type: 'input_image' });
    expect(archivedItems(second)[20].content[1]).toEqual({ archived_attachment: 2, original_type: 'input_image' });
  });

  it('old images, files and audio stay native; the archive keeps references only', () => {
    const input = conversation(21);
    const attachments = [
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
      { type: 'input_file', filename: 'original.txt', file_data: 'data:text/plain;base64,YWJj' },
      { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
    ];
    input[0].content.push(...attachments);
    const packed = packResponsesHistory(input, 20);
    for (const attachment of attachments) expect(packed[0].content).toContainEqual(attachment);
    const old = archivedItems(packed);
    expect(old[0].content[0]).toEqual(input[0].content[0]);
    expect(old[0].content.slice(1).map((part: any) => part.archived_attachment)).toEqual([1, 2, 3]);
    expect(packed[0].content[1].text).not.toContain('data:image/png;base64,AAAA');
  });

  it('old computer screenshots stay images while the tool result keeps its fields', () => {
    const input = conversation(21);
    input.splice(1, 0,
      { type: 'computer_call', call_id: 'old-screen', action: { type: 'screenshot' } },
      { type: 'computer_call_output', call_id: 'old-screen', output: {
        type: 'computer_screenshot', image_url: 'data:image/png;base64,BBBB', extra: 'original',
      } },
    );
    const packed = packResponsesHistory(input, 20);
    expect(packed[0].content).toContainEqual({ type: 'input_image', image_url: 'data:image/png;base64,BBBB' });
    expect(archivedItems(packed)[2]).toEqual({
      type: 'computer_call_output', call_id: 'old-screen', output: {
        type: 'computer_screenshot', image_url: { archived_attachment: 1 }, extra: 'original',
      },
    });
  });

  it('completed old tool chains are stored as original JSON in the history', () => {
    const input = conversation(21);
    const call = { type: 'function_call', call_id: 'old-completed', name: 'read', arguments: '{"path":"a.txt"}' };
    const output = { type: 'function_call_output', call_id: 'old-completed', output: '原始结果\n第二行' };
    input.splice(1, 0, call, output);
    const packed = packResponsesHistory(input, 20);
    expect(archivedItems(packed).slice(1, 3)).toEqual([call, output]);
    expect([...archivedItems(packed), ...packed.slice(1)]).toEqual(input);
  });
});

describe('recent-turn integrity', () => {
  it('recent tool calls and results keep their original format and order', () => {
    const input = conversation(21);
    const call = { type: 'function_call', call_id: 'recent-call', name: 'calc', arguments: '{"x":2}' };
    const output = { type: 'function_call_output', call_id: 'recent-call', output: '{"answer":4}' };
    input.splice(input.length - 1, 0, call, output);
    const packed = packResponsesHistory(input, 20);
    expect(packed.slice(-3)).toEqual([call, output, input.at(-1)]);
    expect(archivedItems(packed).some((item: any) => item.call_id === 'recent-call')).toBe(false);
  });

  it('a tool result crossing the merge boundary keeps its call native', () => {
    const input = conversation(21);
    const call = { type: 'function_call', call_id: 'crossing', name: 'read', arguments: '{}' };
    const output = { type: 'function_call_output', call_id: 'crossing', output: 'original result' };
    input.splice(7, 0, call);
    input.splice(17, 0, output);
    const packed = packResponsesHistory(input, 20);
    expect(packed).not.toBe(input);
    expect(packed.indexOf(call)).toBeGreaterThan(0);
    expect(packed.indexOf(output)).toBeGreaterThan(packed.indexOf(call));
    expect(archivedItems(packed).some((item: any) => item.call_id === 'crossing')).toBe(false);
    expect([...archivedItems(packed), ...packed.slice(1)]).toEqual(input);
  });

  it('a call without its result yet stays native', () => {
    const input = conversation(21);
    const call = { type: 'function_call', call_id: 'pending', name: 'read', arguments: '{}' };
    input.splice(7, 0, call);
    const packed = packResponsesHistory(input, 20);
    expect(packed).not.toBe(input);
    expect(packed).toContain(call);
    expect(archivedItems(packed).some((item: any) => item.call_id === 'pending')).toBe(false);
  });

  it('keeps the original request when no safe boundary can reduce the turns', () => {
    const input = conversation(21);
    input.splice(1, 0, { type: 'function_call', call_id: 'old-pending', name: 'f', arguments: '{}' });
    expect(packResponsesHistory(input, 20)).toBe(input);
  });

  it('an old item referenced by a recent item_reference stays native', () => {
    const input = conversation(21);
    input[9].id = 'referenced-message';
    input.push({ type: 'item_reference', id: 'referenced-message' });
    const packed = packResponsesHistory(input, 20);
    expect(packed).toContain(input[9]);
    expect(packed.at(-1)).toEqual(input.at(-1));
    expect(archivedItems(packed).some((item: any) => item.id === 'referenced-message')).toBe(false);
  });
});

describe('prefix-cache stability (repack quantum)', () => {
  it('packs only at the cap; the kept margin does not immediately retrigger', () => {
    const limit = 20;
    const beforeLimit = turns(limit - 4);
    expect(packResponsesHistory(beforeLimit, undefined, limit)).toBe(beforeLimit);

    const atLimit = turns(limit);
    const packed = packResponsesHistory(atLimit, undefined, limit);
    expect(packed).not.toBe(atLimit);
    expect(countResponsesModelTurns(packed)).toBe(limit - 5);

    const nextTurn = turns(limit - 4);
    expect(packResponsesHistory(nextTurn, undefined, limit)).toBe(nextTurn);
  });

  it('an already-packed request below the cap is left untouched', () => {
    const limit = 20;
    const packed = packResponsesHistory(turns(limit), undefined, limit);
    expect(packResponsesHistory(packed, undefined, limit)).toBe(packed);
  });

  it('consecutive rounds produce byte-identical archives until the aligned boundary moves', () => {
    const limit = 100;
    const archiveOf = (count: number) => (packResponsesHistory(turns(count), undefined, limit) as any[])[0].content;

    const first = archiveOf(105);
    expect(first[1].text.startsWith('[')).toBe(true);

    for (const count of [106, 109]) {
      const next = archiveOf(count);
      expect(next[1].text).toBe(first[1].text);
    }

    expect(archiveOf(114)[1].text).toBe(first[1].text);
    expect(archiveOf(115)[1].text).not.toBe(first[1].text);
  });

  it('the repeated current request sits after the archive and does not break the prefix early', () => {
    const request = { role: 'user', content: [{ type: 'input_text', text: '修复入口相位错误并部署 原文' }] };
    const input: any[] = [request];
    for (let step = 1; step <= 105; step++) {
      input.push({ type: 'function_call', call_id: `call_${step}`, name: 'read', arguments: '{}' });
      input.push({ type: 'function_call_output', call_id: `call_${step}`, output: `Result ${step}` });
    }
    const parts = (packResponsesHistory(input, undefined, 100) as any[])[0].content;
    expect(parts[1].text.startsWith('[')).toBe(true);
    expect(parts.at(-1).text.startsWith('CURRENT REQUEST')).toBe(true);
    const next: any[] = [request, ...input.slice(1)];
    next.push({ type: 'function_call', call_id: 'call_extra', name: 'read', arguments: '{}' });
    next.push({ type: 'function_call_output', call_id: 'call_extra', output: 'Result extra' });
    expect((packResponsesHistory(next, undefined, 100) as any[])[0].content[1].text).toBe(parts[1].text);
  });
});

describe('planResponsesTurnCapGate', () => {
  it('sends unchanged below the cap and reports no packing', () => {
    const input = turns(10);
    const plan = planResponsesTurnCapGate(input, 100);
    expect(plan.action).toBe('send');
    if (plan.action === 'send') {
      expect(plan.packed).toBe(false);
      expect(plan.input).toBe(input);
    }
  });

  it('packs at the cap and still sends when the packed body fits', () => {
    const input = turns(100);
    const plan = planResponsesTurnCapGate(input, 100);
    expect(plan.action).toBe('send');
    if (plan.action === 'send') {
      expect(plan.packed).toBe(true);
      expect(countResponsesModelTurns(plan.input)).toBe(85);
    }
  });

  it('blocks with a detail when packing cannot bring the body under the budget', () => {
    // One pending call before every model item: no safe boundary exists.
    const input: any[] = [];
    for (let i = 0; i < 60; i++) {
      input.push({ role: 'user', content: `q${i}` });
      input.push({ type: 'function_call', call_id: `pending_${i}`, name: 'f', arguments: '{}' });
    }
    const plan = planResponsesTurnCapGate(input, 20);
    expect(plan.action).toBe('block');
    if (plan.action === 'block') {
      expect(plan.budget).toBe(20);
      expect(plan.packedModels).toBe(countResponsesModelTurns(input));
      expect(plan.detail).toContain('轮次预算');
    }
  });

  it('sends unchanged when no cap is known', () => {
    const input = turns(100);
    expect(planResponsesTurnCapGate(input, null).action).toBe('send');
    expect(planResponsesTurnCapGate(input, undefined).action).toBe('send');
  });
});

describe('planResponsesTurnRepack', () => {
  it('repacks when the new budget yields a strictly smaller body', () => {
    const input = turns(105);
    const plan = planResponsesTurnRepack(input, 52);
    expect(plan.repacked).toBe(true);
    expect(plan.sentModels).toBe(105);
    expect(countResponsesModelTurns(plan.input)).toBeLessThanOrEqual(52);
    expect(countResponsesModelTurns(plan.input)).toBeLessThan(plan.sentModels);
  });

  it('does not repack when the packer cannot find a safe smaller cut', () => {
    const input: any[] = [{ role: 'user', content: 'q' }];
    for (let i = 0; i < 60; i++) {
      input.push({ type: 'function_call', call_id: `pending_${i}`, name: 'f', arguments: '{}' });
    }
    const plan = planResponsesTurnRepack(input, 10);
    expect(plan.repacked).toBe(false);
    expect(plan.input).toBe(input);
  });
});