import { describe, expect, it } from 'vitest';
import { agentRows, assign, DONE_KEPT, findEntry, parseCondition, pinnedOf, parseIssue, place, reconcile, reposOf, rowsOf, settled, stateOf, workOf } from '../src/queue.ts';
import { entryLine, workTag } from '../src/format.ts';
import { issueOfBranch as fromWork, refsIn, type Seat, seatIssues } from '../src/work.ts';
import type { Entry, Forge } from '../src/types.ts';
import { check, forge, issue, iso, pull, release, run, T0 } from './fixtures.ts';

const main = { description: 'main', status: 'running' };
const agent = (id: string, status = 'running') => ({ id, description: `agent ${id}`, status });
const seat = (branch: string, loop = main, repo = 'o/r' as const): Seat => ({ cwd: `/w/${branch}`, repo, branch, loop });
const forges = (...fs: Forge[]) => new Map(fs.map((f) => [f.repo, f]));
const entry = (id: string, over: Partial<Entry> = {}): Entry => ({ id, source: 'queue', addedAt: T0, ...over });

describe('parsing', () => {
  it('reads issues and conditions against the home repository', () => {
    expect(fromWork('fix/issue-7')).toBe(7);
    expect(parseIssue('#12', 'o/r')).toEqual({ repo: 'o/r', number: 12 });
    expect(parseIssue('a/b#3', 'o/r')).toEqual({ repo: 'a/b', number: 3 });
    expect(parseIssue('release it', 'o/r')).toBeUndefined();
    expect(() => parseIssue('12', undefined)).toThrow(/names no repository/);
    expect(parseCondition('release v0.2.*', 'o/r')).toEqual({ kind: 'release', repo: 'o/r', glob: 'v0.2.*' });
    expect(parseCondition('release a/b v1.*', 'o/r')).toEqual({ kind: 'release', repo: 'a/b', glob: 'v1.*' });
    expect(parseCondition('merged #14', 'o/r')).toEqual({ kind: 'merged', repo: 'o/r', pr: 14 });
    expect(() => parseCondition('soon', 'o/r')).toThrow();
  });
});

describe('attribution', () => {
  it('reads issue references from text, bare ones in the repository given', () => {
    expect(refsIn('fix #12 then octalide/scout#3, not a/b/c#4 or x#5', 'o/r')).toEqual([{ repo: 'o/r', number: 12 }, { repo: 'octalide/scout', number: 3 }]);
    expect(refsIn('#7', undefined)).toEqual([]);
  });

  it("takes a seat's issues from its branch, and an agent's from its name and description", () => {
    const all = () => true;
    expect(seatIssues(seat('feat/5', { ...agent('a'), name: 'o/x#9' } as never), all)).toEqual([{ repo: 'o/r', number: 5 }, { repo: 'o/x', number: 9 }]);
    expect(seatIssues(seat('main', { ...agent('a'), description: 'review #2 and #3' } as never), all)).toEqual([{ repo: 'o/r', number: 2 }, { repo: 'o/r', number: 3 }]);
    expect(seatIssues(seat('main', { ...agent('a'), description: 'review #2 and #3' } as never), (r) => r.number === 3)).toEqual([{ repo: 'o/r', number: 3 }]);
    expect(seatIssues(seat('main', { ...main, description: 'main #4' }), all)).toEqual([]);
  });

  it('adds nothing for a pr number or a number the forge does not know, and polls them to find out', () => {
    const f = forge({ issues: [issue(2)], pulls: [pull(21)] });
    const named = seat('main', { ...agent('a'), description: 'fix ci on #21, see #99 and o/x#4' } as never);
    expect(reconcile([], [named], forges(f), T0)).toEqual([]);
    expect(pinnedOf([], [named], 'o/r')).toEqual([21, 99]);
    expect(reposOf([], [], [named])).toEqual(['o/r', 'o/x']);
  });

  it('starts or adds the issues an agent was named for, whatever its branch', () => {
    const f = forge({ issues: [issue(2), issue(3, { title: 'a rather long title that runs on past the width given' })] });
    const out = reconcile([entry('q1', { issue: { repo: 'o/r', number: 2 } })], [seat('main', { ...agent('a'), name: 'o/r#2 o/r#3' } as never)], forges(f), T0);
    expect(out.map((e) => [e.issue?.number, stateOf(e), e.source])).toEqual([[2, 'active', 'queue'], [3, 'active', 'loop']]);
    const [row] = rowsOf(out, forges(f), [seat('main', { ...agent('a'), name: 'o/r#2' } as never)], []);
    expect(row?.loops.map((l) => l.id)).toEqual(['a']);
    const named = seat('main', { ...agent('a'), name: 'o/r#2 o/r#3' } as never);
    expect(workTag(agentRows(seat('main', { ...agent('a'), name: 'o/r#3' } as never), out, forges(f), []), 20)).toBe('o/r#3 a rather long title…');
    expect(workTag(agentRows(named, out, forges(f), []))).toBe('o/r#2, o/r#3');
  });

  it('leaves out issues an agent was named for once they close', () => {
    const f = forge({ issues: [issue(2, { state: 'closed', closedAt: iso(T0) }), issue(3)] });
    expect(agentRows(seat('main', { ...agent('a'), description: 'o/r#2 then o/r#3' } as never), [], forges(f), []).map((r) => r.entry.issue?.number)).toEqual([3]);
  });

  it('puts what an agent was given ahead of what it was named for, and moves it with each start', () => {
    const f = forge({ issues: [issue(7), issue(8)] });
    const a = seat('main', { ...agent('a'), description: 'o/r#7 internal calling convention' } as never);
    let q = reconcile([entry('q1', { text: '8.0.2 release' }), entry('q2', { issue: { repo: 'o/r', number: 8 } })], [a], forges(f), T0);
    expect(workTag(agentRows(a, q, forges(f), []))).toBe('o/r#7 issue 7');
    q = assign(q.map((e) => (e.id === 'q1' ? { ...e, startedAt: T0 } : e)), new Set(['q1']), 'a');
    expect(workTag(agentRows(a, q, forges(f), []))).toBe('8.0.2 release');
    const rows = rowsOf(q, forges(f), [a], []);
    expect(rows.map((r) => [r.entry.id, r.loops.map((l) => l.id)])).toEqual([['q1', ['a']], ['q2', []], ['q3', []]]);
    q = assign(q.map((e) => (e.id === 'q2' ? { ...e, startedAt: T0 } : e)), new Set(['q2']), 'a');
    expect(q.find((e) => e.id === 'q1')?.agents).toBeUndefined();
    expect(workTag(agentRows(a, q, forges(f), []))).toBe('o/r#8 issue 8');
    q = q.map((e) => (e.id === 'q2' ? { ...e, doneAt: T0 } : e));
    expect(workTag(agentRows(a, q, forges(f), []))).toBe('o/r#7 issue 7');
  });
});

describe('inference', () => {
  const f = forge({ issues: [issue(7), issue(8)] });
  const q = [entry('q1', { text: '8.0.2 release' }), entry('q2', { issue: { repo: 'o/r', number: 8 }, startedAt: T0 }), entry('q3', { text: 'old', doneAt: T0 })];
  const loose = seat('main', agent('a'));

  it('labels an agent no other source places, and never starts or adds an entry', () => {
    const g = { a: { label: 'x', at: T0, entry: 'q1' } };
    expect(settled(workOf(loose, q, forges(f), g))).toBe(false);
    expect(workTag(agentRows(loose, q, forges(f), [loose], g))).toBe('~8.0.2 release');
    expect(reconcile(q, [loose], forges(f), T0)).toEqual(q);
    const rows = rowsOf(q, forges(f), [loose], [], g);
    expect(rows.map((r) => [r.entry.id, r.loops.map((l) => l.id), r.guessed.map((l) => l.id)])).toEqual([['q1', [], ['a']], ['q2', [], []], ['q3', [], []]]);
    expect(entryLine(rows[0]!, T0)).toContain('on it: ~agent a');
    expect(workTag(agentRows(loose, q, forges(f), [], { a: { label: 'x', at: T0, text: 'bisecting a flaky test' } }))).toBe('~bisecting a flaky test');
  });

  it('ranks below an assignment, a branch and a description', () => {
    const g = (id: string) => ({ [id]: { label: 'x', at: T0, entry: 'q1' } });
    const held = assign(q, new Set(['q2']), 'a');
    expect(workTag(agentRows(loose, held, forges(f), [], g('a')))).toBe('o/r#8 issue 8');
    const branch = seat('feat/7', agent('b'));
    expect(settled(workOf(branch, q, forges(f), g('b')))).toBe(true);
    expect(workTag(agentRows(branch, q, forges(f), [], g('b')))).toBe('o/r#7 issue 7');
    const named = seat('main', { ...agent('c'), description: 'fix #7' } as never);
    expect(workTag(agentRows(named, q, forges(f), [], g('c')))).toBe('o/r#7 issue 7');
    expect(rowsOf(q, forges(f), [named], [], g('c'))[0]?.guessed).toEqual([]);
  });

  it('puts a seat on an open entry\'s pr head on that entry, in its row, the pane and reconcile, over a guess', () => {
    const fp = forge({ issues: [issue(8)], pulls: [pull(30, { head: 'parser-work', closes: [8] })] });
    const onHead = seat('parser-work', agent('d'));
    const waiting = [entry('q1', { text: '8.0.2 release' }), entry('q2', { issue: { repo: 'o/r', number: 8 } })];
    const g = { d: { label: 'x', at: T0, entry: 'q1' } };
    expect(workOf(onHead, waiting, forges(fp), g)).toEqual({ held: [], issues: [{ repo: 'o/r', number: 8 }] });
    expect(settled(workOf(onHead, waiting, forges(fp), g))).toBe(true);
    expect(workTag(agentRows(onHead, waiting, forges(fp), [onHead], g))).toBe('o/r#8 issue 8');
    expect(rowsOf(waiting, forges(fp), [onHead], [], g).map((r) => [r.entry.id, r.loops.map((l) => l.id), r.guessed.map((l) => l.id)])).toEqual([['q1', [], []], ['q2', ['d'], []]]);
    expect(reconcile(waiting, [onHead], forges(fp), T0).map((e) => [e.id, stateOf(e)])).toEqual([['q1', 'queued'], ['q2', 'active']]);
  });

  it('drops an inferred entry once it finishes or leaves the queue, and never labels the main loop', () => {
    expect(agentRows(loose, q, forges(f), [], { a: { label: 'x', at: T0, entry: 'q3' } })).toEqual([]);
    expect(agentRows(loose, q, forges(f), [], { a: { label: 'x', at: T0, entry: 'q9' } })).toEqual([]);
    expect(agentRows(loose, q, forges(f), [], { a: { label: 'x', at: T0 } })).toEqual([]);
    expect(workOf(seat('main'), q, forges(f), { undefined: { label: 'x', at: T0, entry: 'q1' } }).guess).toBeUndefined();
  });
});

describe('place', () => {
  const q = [entry('q1', { doneAt: T0 }), entry('q2', { startedAt: T0 }), entry('q3'), entry('q4')];
  it('puts entries at the end, at the top of what waits, or beside another', () => {
    expect(place(q, [entry('q5')], { at: 'end' }).map((e) => e.id)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5']);
    expect(place(q, [entry('q5')], { at: 'top' }).map((e) => e.id)).toEqual(['q1', 'q2', 'q5', 'q3', 'q4']);
    expect(place(q, [q[3]!], { at: 'before', ref: q[2]! }).map((e) => e.id)).toEqual(['q1', 'q2', 'q4', 'q3']);
    expect(place(q, [q[2]!], { at: 'after', ref: q[3]! }).map((e) => e.id)).toEqual(['q1', 'q2', 'q4', 'q3']);
    expect(findEntry(q, 'q3', 'o/r')?.id).toBe('q3');
  });
});

describe('reconcile', () => {
  it('starts a waiting issue a loop sits on, and adds one the queue lacks unless closed', () => {
    const f = forge({ issues: [issue(3, { state: 'closed', closedAt: iso(T0) }), issue(5)] });
    const q = [entry('q1', { issue: { repo: 'o/r', number: 5 } })];
    const out = reconcile(q, [seat('feat/5'), seat('feat/1', agent('a')), seat('fix/3'), seat('feat/4', agent('c', 'completed'))], forges(f), T0 + 1000);
    expect(out.map((e) => [e.id, e.issue?.number, stateOf(e), e.source])).toEqual([
      ['q1', 5, 'active', 'queue'],
      ['q2', 1, 'active', 'loop'],
    ]);
  });

  it('finishes entries the forge shows done, and keeps them as the timeline', () => {
    const f = forge({ issues: [issue(1, { state: 'closed', closedAt: iso(T0 + 5000) })], pulls: [pull(114, { state: 'merged', closedAt: iso(T0 + 6000) })], releases: [release(2, { tag: 'v0.2.0', publishedAt: iso(T0 + 7000) })] });
    const q = [
      entry('q1', { issue: { repo: 'o/r', number: 1 }, startedAt: T0 }),
      entry('q2', { text: 'merge the fix', when: { kind: 'merged', repo: 'o/r', pr: 114 } }),
      entry('q3', { text: 'release', when: { kind: 'release', repo: 'o/r', glob: 'v0.2.*' } }),
      entry('q4', { text: 'old release', when: { kind: 'release', repo: 'o/r', glob: 'v0.2.*' }, addedAt: T0 + 8000 }),
    ];
    const out = reconcile(q, [], forges(f), T0 + 9000);
    expect(out.map((e) => [e.id, stateOf(e), e.doneBy, e.doneAt])).toEqual([
      ['q1', 'done', 'closed', T0 + 5000],
      ['q2', 'done', 'merged', T0 + 6000],
      ['q3', 'done', 'released', T0 + 7000],
      ['q4', 'queued', undefined, undefined],
    ]);
  });

  it('drops the oldest done entries past the cap', () => {
    const q = Array.from({ length: DONE_KEPT + 5 }, (_, k) => entry(`q${k + 1}`, { doneAt: T0 + k }));
    const out = reconcile([...q, entry('qx')], [], forges(), T0);
    expect(out.length).toBe(DONE_KEPT + 1);
    expect(out[0]?.id).toBe('q6');
  });
});

describe('rowsOf', () => {
  it('joins the pr, its failing jobs, the loops on it and the latest event', () => {
    const p = pull(101, { checks: [check('test', 'failure', 9), check('lint', 'success', 9)] });
    const r = run(9, { jobs: [{ id: 1, run: 9, name: 'test', state: 'failure', url: 'u', steps: [] }, { id: 2, run: 9, name: 'lint', state: 'success', url: 'u', steps: [] }] });
    const f = forge({ issues: [issue(1)], pulls: [p], runs: [r] });
    const feed = [{ id: 'x', kind: 'ci' as const, repo: 'o/r' as const, at: T0, pr: 101, tags: ['settled', 'failure'], text: 'ci settled failure' }];
    const [row] = rowsOf([entry('q1', { issue: { repo: 'o/r', number: 1 }, startedAt: T0 })], forges(f), [seat('feat/1', agent('a'))], feed);
    expect(row?.title).toBe('issue 1');
    expect(row?.verdict).toBe('failure');
    expect(row?.jobs.map((j) => j.name)).toEqual(['test']);
    expect(row?.loops.map((l) => l.id)).toEqual(['a']);
    expect(row?.last?.text).toBe('ci settled failure');
  });
});

describe('reposOf', () => {
  it('unions open entries, their conditions, subscriptions and live seats', () => {
    const q = [entry('q1', { issue: { repo: 'o/a', number: 1 } }), entry('q2', { text: 'r', when: { kind: 'release', repo: 'o/d', glob: '*' } }), entry('q3', { issue: { repo: 'o/z', number: 1 }, doneAt: T0 })];
    expect(reposOf(q, ['o/b'], [seat('main', main, 'o/c' as never)])).toEqual(['o/a', 'o/b', 'o/c', 'o/d']);
  });
});

