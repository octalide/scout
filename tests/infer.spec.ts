import { describe, expect, it } from 'vitest';
import { choicesOf, NO_SPEND, parseReply, promptOf, spent, TEXT_MAX, toolLine } from '../src/infer.ts';
import { rowsOf } from '../src/queue.ts';
import { spendLine } from '../src/format.ts';
import type { Entry } from '../src/types.ts';
import { forge, issue, T0 } from './fixtures.ts';

const offered = new Set(['q1', 'q2']);

describe('parseReply', () => {
  it('takes an offered entry, a short line, or none', () => {
    expect(parseReply('entry q2', offered)).toEqual({ entry: 'q2' });
    expect(parseReply('  entry q1\n', offered)).toEqual({ entry: 'q1' });
    expect(parseReply('text bisecting a flaky parser test', offered)).toEqual({ text: 'bisecting a flaky parser test' });
    expect(parseReply('none', offered)).toEqual({});
  });

  it('counts anything malformed as none', () => {
    expect(parseReply('entry q9', offered)).toEqual({});
    expect(parseReply('entry q1 because it edits the parser', offered)).toEqual({});
    expect(parseReply('entry q1\ntext also this', offered)).toEqual({});
    expect(parseReply('q1', offered)).toEqual({});
    expect(parseReply('The agent is working on q1.', offered)).toEqual({});
    expect(parseReply(`text ${'x'.repeat(TEXT_MAX + 1)}`, offered)).toEqual({});
    expect(parseReply('text \x1b\x07', offered)).toEqual({});
    expect(parseReply('', offered)).toEqual({});
  });

  it('strips control characters from a line it keeps', () => {
    expect(parseReply('text fix\x1b[2Jing ci', offered)).toEqual({ text: 'fix [2Jing ci' });
  });
});

describe('prompt', () => {
  it('offers the open entries with their titles, and the agent as data', () => {
    const f = forge({ issues: [issue(7, { title: 'parser' })] });
    const q: Entry[] = [
      { id: 'q1', issue: { repo: 'o/r', number: 7 }, source: 'queue', addedAt: T0 },
      { id: 'q2', text: '8.0.2 release', source: 'queue', addedAt: T0, startedAt: T0 },
      { id: 'q3', text: 'old', source: 'queue', addedAt: T0, doneAt: T0 },
    ];
    const choices = choicesOf(rowsOf(q, new Map([[f.repo, f]]), [], []));
    expect(choices).toEqual([{ id: 'q1', ref: 'o/r#7', title: 'parser' }, { id: 'q2', ref: 'step', title: '8.0.2 release' }]);
    const p = promptOf({ loop: { id: 'a', description: 'look into things', status: 'running', label: 'Editing src/parse.ts' }, tools: [toolLine('Edit', { file_path: 'src/parse.ts', old_string: 'x' }), toolLine('Bash', { command: 'npm test\nmore' })], choices });
    expect(p).toBe(['<description>look into things</description>', '<progress>Editing src/parse.ts</progress>', '<tools>', 'Edit src/parse.ts', 'Bash npm test more', '</tools>', '<entries>', 'q1 o/r#7 parser', 'q2 step 8.0.2 release', '</entries>'].join('\n'));
    expect(promptOf({ loop: { id: 'a', description: 'same', status: 'running', label: 'same' }, tools: [], choices: [] })).toContain('<progress></progress>');
  });
});

describe('spend', () => {
  it('adds each call, cache reads with the input', () => {
    const s = spent(spent(NO_SPEND, { input_tokens: 900, output_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }), { input_tokens: 1000, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    expect(s).toEqual({ calls: 2, input: 2000, output: 10 });
    expect(spendLine(s)).toBe('inference: 2 calls, 2k in, 10 out');
    expect(spendLine(undefined)).toBe('inference: off');
  });
});
