import { describe, expect, it } from 'vitest';
import { callKind, type Choice, choicesOf, NO_SPEND, parseReply, promptOf, showsWork, spent, SYSTEM, TEXT_MAX, toolLine, transcriptLines } from '../src/infer.ts';
import { applyChanges, changeKey, revertKey, rowsOf } from '../src/queue.ts';
import { spendLines } from '../src/format.ts';
import type { Entry } from '../src/types.ts';
import { namesOf } from '../src/repo.ts';

const N = namesOf(['o/r']);
import { forge, issue, T0 } from './fixtures.ts';

const choices: Choice[] = [
  { id: 'q1', state: 'waiting', ref: 'o/r#7', title: 'parser' },
  { id: 'q2', state: 'under way', ref: 'step', title: '8.0.2 release' },
  { id: 'q3', state: 'waiting', ref: 'step', title: 'bump the pin' },
  { id: 'q4', state: 'done', ref: 'step', title: 'old' },
];

describe('parseReply', () => {
  it('reads what the loop is on and the changes its work shows, line by line', () => {
    expect(parseReply('on q2\nstart q3\nadd write the notes', choices, 'o/r', [])).toEqual({ on: { entry: 'q2' }, changes: [{ kind: 'start', id: 'q3' }, { kind: 'add', text: 'write the notes' }] });
    expect(parseReply('on text bisecting a flaky test', choices, 'o/r', [])).toEqual({ on: { text: 'bisecting a flaky test' }, changes: [] });
    expect(parseReply('add #12', choices, 'o/r', [])).toEqual({ changes: [{ kind: 'add', issue: { repo: 'o/r', number: 12 } }] });
    expect(parseReply('none', choices, 'o/r', [])).toEqual({ changes: [] });
  });

  it('drops a line that is not one of the forms or names an entry it may not', () => {
    expect(parseReply('start q2', choices, 'o/r', []).changes).toEqual([]);
    expect(parseReply('on q4\nstart q9', choices, 'o/r', [])).toEqual({ changes: [] });
    expect(parseReply('The agent is on q1.\nentry q1', choices, 'o/r', [])).toEqual({ changes: [] });
    expect(parseReply(`on text ${'x'.repeat(TEXT_MAX + 1)}`, choices, 'o/r', [])).toEqual({ changes: [] });
    expect(parseReply('add one\nadd two', choices, 'o/r', []).changes).toEqual([{ kind: 'add', text: 'one' }]);
    expect(parseReply('add fix it in #12 too', choices, 'o/r', []).changes).toEqual([]);
  });

  it('makes three changes a reply at most', () => {
    expect(parseReply('start q1\nstart q3\nadd more\nadd again', choices, 'o/r', []).changes.length).toBe(3);
  });

  it('never finishes an entry from a reply, and still starts one (issue 58)', () => {
    expect(SYSTEM).not.toMatch(/^done /m);
    expect(parseReply('done q2\ndone q3\nstart q3', choices, 'o/r', [])).toEqual({ changes: [{ kind: 'start', id: 'q3' }] });
  });
});

describe('prompt', () => {
  it('offers open and recently done entries, and the transcript without what tools returned', () => {
    const f = forge({ issues: [issue(7, { title: 'parser' })] });
    const q: Entry[] = [
      { id: 'q1', issue: { repo: 'o/r', number: 7 }, source: 'queue', addedAt: T0 },
      { id: 'q2', text: '8.0.2 release', source: 'queue', addedAt: T0, startedAt: T0 },
      { id: 'q3', text: 'old', source: 'queue', addedAt: T0, doneAt: T0 },
    ];
    const c = choicesOf(rowsOf(q, new Map([[f.repo, f]]), [], []), N);
    expect(c.map((x) => [x.id, x.state, x.ref])).toEqual([['q1', 'waiting', 'r#7'], ['q2', 'under way', 'step'], ['q3', 'done', 'step']]);
    const lines = transcriptLines([
      { role: 'user', text: 'cut the release', toolUses: [] },
      { role: 'assistant', text: 'on it', toolUses: [{ tool: 'Bash', input: { command: 'git tag v8.0.2\nmore' } }] },
    ]);
    expect(lines).toEqual(['user: cut the release', 'assistant: on it', 'tool: Bash git tag v8.0.2 more']);
    const main = promptOf({ loop: { description: 'main', status: 'running' }, lines, choices: c });
    expect(main).toBe(['<loop>main</loop>', '<transcript>', ...lines, '</transcript>', '<entries>', 'q1 waiting r#7 parser', 'q2 under way step 8.0.2 release', 'q3 done step old', '</entries>'].join('\n'));
    expect(promptOf({ loop: { id: 'a', description: 'look', status: 'running', label: 'Editing' }, lines: [], choices: [] })).toContain('<description>look</description>\n<progress>Editing</progress>');
    expect(toolLine('Edit', { file_path: 'src/parse.ts', old_string: 'x' })).toBe('Edit src/parse.ts');
  });
});

describe('applyChanges', () => {
  const f = forge({ issues: [issue(12), issue(13, { state: 'closed' })] });
  const forges = new Map([[f.repo, f]]);
  const q: Entry[] = [
    { id: 'q1', text: 'bump the pin', source: 'queue', addedAt: T0 },
    { id: 'q2', text: '8.0.2 release', source: 'queue', addedAt: T0, startedAt: T0 },
    { id: 'q3', issue: { repo: 'o/r', number: 7 }, source: 'queue', addedAt: T0, startedAt: T0 },
  ];

  it('makes what still fits, marked, and says what it made', () => {
    const out = applyChanges(q, [{ kind: 'start', id: 'q1' }, { kind: 'start', id: 'q2' }, { kind: 'add', text: 'Bump the pin' }, { kind: 'add', issue: { repo: 'o/r', number: 12 } }, { kind: 'add', issue: { repo: 'o/r', number: 13 } }], new Set(), forges, T0 + 1, N, { loop: 'main', on: { text: 'other work' } });
    expect(out.made).toEqual(['started q1 bump the pin', 'added q4 r#12']);
    expect(out.queue.map((e) => [e.id, e.inferred, e.startedAt !== undefined, e.doneBy, e.source])).toEqual([
      ['q1', true, true, undefined, 'queue'],
      ['q2', undefined, true, undefined, 'queue'],
      ['q3', undefined, true, undefined, 'queue'],
      ['q4', true, true, undefined, 'model'],
    ]);
  });

  it('does not make again what a loop undid', () => {
    const once = applyChanges(q, [{ kind: 'start', id: 'q1' }, { kind: 'add', text: 'write notes' }], new Set(), forges, T0, N);
    const keys = once.queue.map(revertKey).filter((k): k is string => k !== undefined);
    expect(keys).toEqual(['start q1', 'add write notes']);
    expect(applyChanges(q, [{ kind: 'start', id: 'q1' }, { kind: 'add', text: 'Write notes' }], new Set(keys), forges, T0, N).made).toEqual([]);
    expect(changeKey({ kind: 'add', text: 'Write Notes' })).toBe('add write notes');
  });
});

describe('spend', () => {
  it('adds each call, cache reads with the input, and splits main from subagents', () => {
    const s = spent(spent(NO_SPEND, { input_tokens: 900, output_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }), { input_tokens: 1000, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    expect(s).toEqual({ calls: 2, input: 2000, output: 10 });
    expect(spendLines({ main: s, agents: NO_SPEND })).toEqual(['inference, main loop: 2 calls, 2k in, 10 out', 'inference, subagents: 0 calls, 0 in, 0 out']);
    expect(spendLines(undefined)).toEqual(['inference: off']);
  });
});

describe('issue 50', () => {
  const at = (tool: string, input: Record<string, unknown>) => ({ role: 'assistant' as const, text: '', toolUses: [{ tool, input }] });

  it('marks bookkeeping calls, and reads a window of only bookkeeping as no work', () => {
    const keeping = [
      at('Bash', { command: 'gh issue edit 169 -R briar-systems/mach-site --title "/performance page" && gh issue edit 169 -R briar-systems/mach-site --add-label blocked' }),
      at('Bash', { command: 'id=$(gh api repos/o/r/issues/12 --jq .id)\ngh api --method POST repos/o/r/issues/9/sub_issues -F sub_issue_id=$id' }),
      at('Bash', { command: 'gh issue create -R o/r --title x --body y' }),
      at('Bash', { command: 'gh label create parked -R o/r' }),
      at('mcp__scout__queue', { action: 'add', items: ['mach-std#1232'] }),
      { role: 'assistant' as const, text: 'retitled mach-site#169 and marked it blocked', toolUses: [] },
    ];
    expect(transcriptLines(keeping.slice(0, 1))).toEqual([`bookkeeping: ${toolLine('Bash', keeping[0]!.toolUses[0]!.input)}`]);
    expect(showsWork(keeping)).toBe(false);
    expect(showsWork([{ role: 'assistant', text: 'now fixing mirl#1093', toolUses: [] }])).toBe(true);
    expect(showsWork([...keeping, at('Edit', { file_path: 'src/vectorise.mach' })])).toBe(true);
    expect(showsWork([...keeping, at('Bash', { command: 'git commit -m "fix(#1093): x" && gh issue comment 1093 -b done' })])).toBe(true);
    expect(showsWork([at('Agent', { description: 'briar-systems/mirl#1093 vectorise' })])).toBe(true);
    const shapes = [
      "gh issue create -R o/r --title x --body \"$(cat <<'EOF'\nfix the parser\nnpm test\nEOF\n)\"",
      'cd ~/dev/r && gh issue edit 12 --add-label parked',
      'gh issue view 50 -R o/r 2>&1 | head -40',
    ];
    for (const command of shapes) expect(callKind({ tool: 'Bash', input: { command } })).toBe('bookkeeping');
    expect(showsWork([...keeping, at('Read', { file_path: 'src/a.ts' }), at('Bash', { command: 'git status && gh pr view 12' })])).toBe(false);
    expect(showsWork([at('Read', { file_path: 'src/a.ts' })])).toBe(true);
    expect(callKind({ tool: 'Bash', input: { command: 'npm test | tail -5' } })).toBe('work');
  });

  it('shows a held entry to the model as parked or blocked, and reads no start of it', () => {
    const f = forge({ issues: [issue(7, { title: 'parser', labels: ['blocked', 'patch'] })] });
    const c = choicesOf(rowsOf([{ id: 'q1', issue: { repo: 'o/r', number: 7 }, source: 'queue', addedAt: T0 }], new Map([[f.repo, f]]), [], []), N);
    expect(c[0]).toMatchObject({ id: 'q1', held: 'blocked' });
    expect(promptOf({ loop: { description: 'main', status: 'running' }, lines: [], choices: c })).toContain('q1 waiting blocked r#7 parser');
    expect(parseReply('start q1', c, 'o/r', []).changes).toEqual([]);
    expect(SYSTEM).toMatch(/bookkeeping/);
  });
});
