import { describe, expect, it } from 'vitest';
import { agentRows, applyChanges, assign, DONE_KEPT, findEntry, parseCondition, pinnedOf, parseIssue, place, reconcile, reposOf, rowsOf, settled, stateOf, workOf } from '../src/queue.ts';
import { entryLine, workTag } from '../src/format.ts';
import { issueOfBranch as fromWork, covers, markInherited, refKeys, refsIn, sameWork, type Seat } from '../src/work.ts';
import type { Entry, Forge, RepoName } from '../src/types.ts';
import { namesOf, refName } from '../src/repo.ts';
import { check, forge, issue, iso, pull, release, run, T0 } from './fixtures.ts';

const main = { description: 'main', status: 'running' };
const agent = (id: string, status = 'running') => ({ id, description: `agent ${id}`, status });
const seat = (branch: string, loop = main, repo = 'o/r' as const): Seat => ({ cwd: `/w/${branch}`, repo, branch, loop });
const forges = (...fs: Forge[]) => new Map(fs.map((f) => [f.repo, f]));
const N = namesOf(['o/r']);
const entry = (id: string, over: Partial<Entry> = {}): Entry => ({ id, source: 'queue', addedAt: T0, ...over });

describe('parsing', () => {
  it('reads issues and conditions against the home repository', () => {
    expect(fromWork('fix/issue-7')).toBe(7);
    expect(parseIssue('#12', 'o/r', [])).toEqual({ repo: 'o/r', number: 12 });
    expect(parseIssue('a/b#3', 'o/r', [])).toEqual({ repo: 'a/b', number: 3 });
    expect(parseIssue('release it', 'o/r', [])).toBeUndefined();
    expect(() => parseIssue('12', undefined, [])).toThrow(/names no repository/);
    expect(parseCondition('release v0.2.*', 'o/r', [])).toEqual({ kind: 'release', repo: 'o/r', glob: 'v0.2.*' });
    expect(parseCondition('release a/b v1.*', 'o/r', [])).toEqual({ kind: 'release', repo: 'a/b', glob: 'v1.*' });
    expect(parseCondition('merged #14', 'o/r', [])).toEqual({ kind: 'merged', repo: 'o/r', pr: 14 });
    expect(() => parseCondition('soon', 'o/r', [])).toThrow();
  });
});

describe('attribution', () => {
  it('reads issue references from text, bare ones in the repository given', () => {
    expect(refsIn('fix #12 then octalide/scout#3, not a/b/c#4 or x#5', 'o/r', [])).toEqual([{ repo: 'o/r', number: 12 }, { repo: 'octalide/scout', number: 3 }]);
    expect(refsIn('#7', undefined, [])).toEqual([]);
  });

  it("takes an agent's issues from its name and description over its branch, and a seat's from its branch", () => {
    const f = forge({ issues: [issue(2), issue(3), issue(5)] });
    const fx = forge({ repo: 'o/x', issues: [issue(9)] });
    const issues = (s: Seat, fs = forges(f, fx)) => workOf(s, [], fs).issues;
    expect(issues(seat('feat/5', { ...agent('a'), name: 'o/x#9' } as never))).toEqual([{ repo: 'o/x', number: 9 }]);
    expect(issues(seat('feat/5', agent('a')))).toEqual([{ repo: 'o/r', number: 5 }]);
    expect(issues(seat('main', { ...agent('a'), description: 'review #2 and #3' } as never))).toEqual([{ repo: 'o/r', number: 2 }, { repo: 'o/r', number: 3 }]);
    expect(issues(seat('main', { ...agent('a'), description: 'review #2 and #4' } as never))).toEqual([{ repo: 'o/r', number: 2 }]);
    expect(issues(seat('feat/5', { ...main, description: 'main #4' }))).toEqual([{ repo: 'o/r', number: 5 }]);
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
    expect(workTag(agentRows(seat('main', { ...agent('a'), name: 'o/r#3' } as never), out, forges(f), []), N, 20)).toBe('r#3 a rather long title…');
    expect(workTag(agentRows(named, out, forges(f), []), N)).toBe('r#2, r#3');
  });

  it('leaves out issues an agent was named for once they close', () => {
    const f = forge({ issues: [issue(2, { state: 'closed', closedAt: iso(T0) }), issue(3)] });
    expect(agentRows(seat('main', { ...agent('a'), description: 'o/r#2 then o/r#3' } as never), [], forges(f), []).map((r) => r.entry.issue?.number)).toEqual([3]);
  });

  it('puts what an agent was given ahead of what it was named for, and moves it with each start', () => {
    const f = forge({ issues: [issue(7), issue(8)] });
    const a = seat('main', { ...agent('a'), description: 'o/r#7 internal calling convention' } as never);
    let q = reconcile([entry('q1', { text: '8.0.2 release' }), entry('q2', { issue: { repo: 'o/r', number: 8 } })], [a], forges(f), T0);
    expect(workTag(agentRows(a, q, forges(f), []), N)).toBe('r#7 issue 7');
    q = assign(q.map((e) => (e.id === 'q1' ? { ...e, startedAt: T0 } : e)), new Set(['q1']), 'a');
    expect(workTag(agentRows(a, q, forges(f), []), N)).toBe('8.0.2 release');
    const rows = rowsOf(q, forges(f), [a], []);
    expect(rows.map((r) => [r.entry.id, r.loops.map((l) => l.id)])).toEqual([['q1', ['a']], ['q2', []], ['q3', []]]);
    q = assign(q.map((e) => (e.id === 'q2' ? { ...e, startedAt: T0 } : e)), new Set(['q2']), 'a');
    expect(q.find((e) => e.id === 'q1')?.agents).toBeUndefined();
    expect(workTag(agentRows(a, q, forges(f), []), N)).toBe('r#8 issue 8');
    q = q.map((e) => (e.id === 'q2' ? { ...e, doneAt: T0 } : e));
    expect(workTag(agentRows(a, q, forges(f), []), N)).toBe('r#7 issue 7');
  });
});

describe('inference', () => {
  const f = forge({ issues: [issue(7), issue(8)] });
  const q = [entry('q1', { text: '8.0.2 release' }), entry('q2', { issue: { repo: 'o/r', number: 8 }, startedAt: T0 }), entry('q3', { text: 'old', doneAt: T0 })];
  const loose = seat('main', agent('a'));

  it('labels an agent no other source places, and never starts or adds an entry', () => {
    const g = { a: { label: 'x', at: T0, entry: 'q1' } };
    expect(settled(workOf(loose, q, forges(f), g))).toBe(false);
    expect(workTag(agentRows(loose, q, forges(f), [loose], g), N)).toBe('~8.0.2 release');
    expect(reconcile(q, [loose], forges(f), T0).map(({ title: _, ...e }) => e)).toEqual(q);
    const rows = rowsOf(q, forges(f), [loose], [], g);
    expect(rows.map((r) => [r.entry.id, r.loops.map((l) => l.id), r.guessed.map((l) => l.id)])).toEqual([['q1', [], ['a']], ['q2', [], []], ['q3', [], []]]);
    expect(entryLine(rows[0]!, T0, N)).toContain('on it: ~agent a');
    expect(workTag(agentRows(loose, q, forges(f), [], { a: { label: 'x', at: T0, text: 'bisecting a flaky test' } }), N)).toBe('~bisecting a flaky test');
  });

  it('ranks below an assignment, a branch and a description', () => {
    const g = (id: string) => ({ [id]: { label: 'x', at: T0, entry: 'q1' } });
    const held = assign(q, new Set(['q2']), 'a');
    expect(workTag(agentRows(loose, held, forges(f), [], g('a')), N)).toBe('r#8 issue 8');
    const branch = seat('feat/7', agent('b'));
    expect(settled(workOf(branch, q, forges(f), g('b')))).toBe(true);
    expect(workTag(agentRows(branch, q, forges(f), [], g('b')), N)).toBe('r#7 issue 7');
    const named = seat('main', { ...agent('c'), description: 'fix #7' } as never);
    expect(workTag(agentRows(named, q, forges(f), [], g('c')), N)).toBe('r#7 issue 7');
    expect(rowsOf(q, forges(f), [named], [], g('c'))[0]?.guessed).toEqual([]);
  });

  it('puts a seat on an open entry\'s pr head on that entry, in its row, the pane and reconcile, over a guess', () => {
    const fp = forge({ issues: [issue(8)], pulls: [pull(30, { head: 'parser-work', closes: [8] })] });
    const onHead = seat('parser-work', agent('d'));
    const waiting = [entry('q1', { text: '8.0.2 release' }), entry('q2', { issue: { repo: 'o/r', number: 8 } })];
    const g = { d: { label: 'x', at: T0, entry: 'q1' } };
    expect(workOf(onHead, waiting, forges(fp), g)).toEqual({ held: [], issues: [{ repo: 'o/r', number: 8 }], steps: [] });
    expect(settled(workOf(onHead, waiting, forges(fp), g))).toBe(true);
    expect(workTag(agentRows(onHead, waiting, forges(fp), [onHead], g), N)).toBe('r#8 issue 8');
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

describe('issue 46', () => {
  const at = (cwd: string, branch: string, loop: Seat['loop'], repo: RepoName = 'o/r'): Seat => ({ cwd, repo, branch, loop });
  const named = (id: string, description: string, parentId?: string) => ({ id, description, status: 'running', ...(parentId ? { parentId } : {}) });

  it("attributes each loop alone: a subagent never takes its parent's branch, and one placed by its description sits nowhere else", () => {
    const f = forge({ issues: [issue(83), issue(1), issue(2)] });
    const q = [entry('q100', { issue: { repo: 'o/r', number: 83 }, startedAt: T0 }), entry('q101', { issue: { repo: 'o/r', number: 1 } }), entry('q102', { text: 'file and plan the ABI epic' })];
    const seats = markInherited([
      at('/w/r-83', 'fix/83', main),
      at('/w/r-83', 'fix/83', named('a', 'o/r#1 parser')),
      at('/w/r-83', 'fix/83', named('b', 'plan ABI epic')),
      at('/w/r-83', 'fix/83', named('c', 'look around')),
      at('/w/r-2', 'fix/2', named('d', 'helper')),
      at('/w/r-2', 'fix/2', named('e', 'nested helper', 'd')),
    ]);
    expect(seats.map((s) => s.inherited)).toEqual([undefined, true, true, true, undefined, true]);
    const moved = markInherited([at('/w/r', 'main', main), ...seats.slice(1).map(({ inherited: _, ...x }) => x)], seats);
    expect(moved.map((s) => s.inherited)).toEqual([undefined, true, true, true, undefined, true]);
    expect(markInherited([at('/w/r', 'main', main), at('/w/own', 'fix/1', named('a', 'o/r#1 parser'))], seats)[1]?.inherited).toBeUndefined();
    const rows = rowsOf(reconcile(q, seats, forges(f), T0), forges(f), seats, []);
    expect(rows.map((r) => [r.entry.id, r.loops.map((l) => l.id ?? 'main')])).toEqual([['q100', ['main']], ['q101', ['a']], ['q102', ['b']], ['q103', ['d']]]);
    expect(rows.map((r) => r.state)).toEqual(['active', 'active', 'active', 'active']);
    expect(settled(workOf(seats[3]!, q, forges(f)))).toBe(false);
  });

  it('places a subagent on the steps its description names, by any spelling of a reference or by the same words', () => {
    const f = forge({ repo: 'b/bsds', issues: [issue(68), issue(95)] });
    const q = [
      entry('q107', { text: 'triage obsolete candidates: b/bsds#68, b/bsds#95, b/mach#5239, b/mach-acme#138' }),
      entry('q106', { text: 'mach-bench#59 benchmark PR' }),
      entry('q102', { text: 'file and plan the ABI epic' }),
      entry('q108', { text: 'retire the old memory note' }),
    ];
    const lane = at('/w/h', 'main', named('h', 'housekeeping: triage bsds#68 bsds#95 mach#5239 mach-acme#138, mach-bench#59, plan ABI epic'), 'b/bsds');
    const w = workOf(lane, q, forges(f));
    expect([w.steps.map((e) => e.id), w.issues]).toEqual([['q107', 'q106', 'q102'], []]);
    expect(reconcile(q, [lane], forges(f), T0).map((e) => [e.id, stateOf(e)])).toEqual([['q107', 'active'], ['q106', 'active'], ['q102', 'active'], ['q108', 'queued']]);
    expect(refKeys('owner/x#1 x#2 #3', 'o/r')).toEqual(new Set(['x#1', 'x#2', 'r#3']));
    expect(sameWork('housekeeping notes', 'file the housekeeping epic')).toBe(false);
    expect(covers('fix parser tests', 'fix the flaky release tests on windows')).toBe(false);
    expect(sameWork('mach 8.0.2 release notes', 'mach 8.1.0 release notes')).toBe(false);
    expect(sameWork('mach 8.0.2 release notes', 'write the 8.0.2 release notes')).toBe(true);
    const fb = forge({ repo: 'b/bsds', issues: [issue(68), issue(70)] });
    const covered = at('/w/c', 'main', named('c', 'triage b/bsds#68 and b/bsds#70'), 'b/bsds');
    expect(reconcile(q, [covered], forges(fb), T0).map((e) => [e.id, e.issue?.number, stateOf(e)])).toEqual([['q107', undefined, 'active'], ['q106', undefined, 'queued'], ['q102', undefined, 'queued'], ['q108', undefined, 'queued'], ['q109', 70, 'active']]);
    expect(sameWork('str_search loss analysis issue draft for mach-bench', 'str_search loss analysis')).toBe(true);
  });

  it('adds no step for work an entry already names, and folds one in once an entry for it arrives', () => {
    const f = forge({ repo: 'b/mirl', issues: [issue(93, { title: 'str_search loss analysis' })] });
    const fs = forges(f);
    const q = [entry('q111', { issue: { repo: 'b/mirl', number: 93 }, startedAt: T0 })];
    expect(applyChanges(q, [{ kind: 'add', text: 'str_search loss analysis issue draft for mach-bench' }], new Set(), fs, T0, N, { loop: 'main' }).made).toEqual([]);
    const early = applyChanges([], [{ kind: 'add', text: 'str_search loss analysis issue draft for mach-bench' }], new Set(), fs, T0, N, { loop: 'main' }).queue;
    expect(early.map((e) => [e.id, e.loop])).toEqual([['q1', 'main']]);
    expect(reconcile([...early, entry('q2', { issue: { repo: 'b/mirl', number: 93 } })], [], fs, T0).map((e) => e.id)).toEqual(['q2']);
  });

  it("finishes a step the tracker added once its loop moves on or ends, and not once a queue call took it up", () => {
    const fs = forges(forge());
    const add = (loop: string) => applyChanges([], [{ kind: 'add', text: 'retire the memory note' }], new Set(), fs, T0, N, { loop }).queue;
    const step = add('main');
    expect(applyChanges(step, [], new Set(), fs, T0 + 1, N, { loop: 'main', on: { text: 'retiring the memory note' } }).made).toEqual([]);
    expect(applyChanges(step, [], new Set(), fs, T0 + 1, N, { loop: 'a', on: { text: 'other work' } }).made).toEqual([]);
    const moved = applyChanges(step, [], new Set(), fs, T0 + 1, N, { loop: 'main', on: { text: 'cutting the release' } });
    expect([moved.made, moved.queue[0]?.doneBy]).toEqual([['done q1 retire the memory note'], 'inferred']);
    expect(applyChanges(step, [{ kind: 'add', text: 'cut the release' }], new Set(), fs, T0 + 1, N, { loop: 'main' }).made).toEqual(['added q2 cut the release', 'done q1 retire the memory note']);
    const sub = add('a');
    expect(stateOf(reconcile(sub, [seat('main', agent('a'))], fs, T0)[0]!)).toBe('active');
    expect(stateOf(reconcile(sub, [seat('main', agent('a', 'completed'))], fs, T0)[0]!)).toBe('done');
    expect(stateOf(reconcile(step, [], fs, T0)[0]!)).toBe('active');
    const taken = sub.map(({ inferred: _, ...e }) => e);
    expect(stateOf(reconcile(taken, [], fs, T0)[0]!)).toBe('active');
  });

  it("keeps an issue entry's title once its issue closes, and never reads the reference as its title", () => {
    const open = forge({ issues: [issue(316, { title: 'admit mach 8' })] });
    const q = reconcile([entry('q92', { issue: { repo: 'o/r', number: 316 }, startedAt: T0 })], [], forges(open), T0);
    expect(q[0]?.title).toBe('admit mach 8');
    const closed = reconcile(q, [], forges(forge({ issues: [issue(316, { title: 'admit mach 8', state: 'closed', closedAt: iso(T0) })] })), T0);
    const [row] = rowsOf(closed, forges(forge()), [], []);
    expect([row?.state, row?.title, entryLine(row!, T0, N).split('\n')[0]]).toEqual(['done', 'admit mach 8', 'q92 r#316 admit mach 8']);
    const [bare] = rowsOf([entry('q9', { issue: { repo: 'o/r', number: 9 } })], forges(forge()), [], []);
    expect(bare?.title).toBe('');
    expect(entryLine(bare!, T0, N).split('\n')[0]).toBe('q9 r#9');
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


describe('issue 48', () => {
  const known: RepoName[] = ['octalide/scout', 'briar-systems/mach', 'someone/scout'];

  it('reads back every reference it shows', () => {
    for (const repos of [known, ['briar-systems/mach', 'octalide/scout'] as RepoName[]]) {
      const shown = namesOf(repos);
      for (const repo of repos) expect(parseIssue(refName(shown, repo, 7), undefined, repos)).toEqual({ repo, number: 7 });
    }
  });

  it('reads a name alone against the known repositories, refusing one it cannot place', () => {
    expect(parseIssue('mach#5330', 'octalide/scout', known)).toEqual({ repo: 'briar-systems/mach', number: 5330 });
    expect(parseIssue('scout#48', 'octalide/scout', ['octalide/scout'])).toEqual({ repo: 'octalide/scout', number: 48 });
    expect(() => parseIssue('scout#48', undefined, known)).toThrow(/could be octalide\/scout or someone\/scout/);
    expect(() => parseIssue('mirl#1', 'octalide/scout', known)).toThrow(/knows no repository named mirl/);
    expect(parseIssue('octalide/scout#48', undefined, [])).toEqual({ repo: 'octalide/scout', number: 48 });
    expect(parseCondition('merged mach#14', 'octalide/scout', known)).toEqual({ kind: 'merged', repo: 'briar-systems/mach', pr: 14 });
    expect(parseCondition('release mach v7.*', 'octalide/scout', known)).toEqual({ kind: 'release', repo: 'briar-systems/mach', glob: 'v7.*' });
    expect(findEntry([entry('q1', { issue: { repo: 'briar-systems/mach', number: 5330 } })], 'mach#5330', 'octalide/scout')?.id).toBe('q1');
    expect(refsIn('fix mach#5330 and mirl#1, then scout#48', 'octalide/scout', known)).toEqual([{ repo: 'briar-systems/mach', number: 5330 }]);
    expect(refsIn('fix scout#48', 'octalide/scout', ['briar-systems/mach'])).toEqual([{ repo: 'octalide/scout', number: 48 }]);
  });

  it('shows references by name in the queue and the tracker\'s lines', () => {
    const n = namesOf(known);
    const [row] = rowsOf([entry('q1', { issue: { repo: 'briar-systems/mach', number: 5330 }, when: undefined })], new Map(), [], []);
    expect(entryLine(row!, T0, n).split('\n')[0]).toBe('q1 mach#5330');
    expect(applyChanges([entry('q1', { issue: { repo: 'octalide/scout', number: 48 } })], [{ kind: 'start', id: 'q1' }], new Set(), new Map(), T0, n).made).toEqual(['started q1 octalide/scout#48']);
  });
});

describe('issue 50', () => {
  const site = 'briar-systems/mach-site' as const;
  const std = 'briar-systems/mach-std' as const;
  const math = 'briar-systems/mach-math' as const;
  const n = namesOf([site, std, math]);

  it('never lets inference start or add an issue labelled parked or blocked', () => {
    const f = forge({ repo: site, issues: [issue(169, { labels: ['blocked'] }), issue(170, { labels: ['Parked'] }), issue(171, { labels: ['patch'] })] });
    const q = [entry('q129', { issue: { repo: site, number: 169 } }), entry('q130', { issue: { repo: site, number: 171 } })];
    const out = applyChanges(q, [{ kind: 'start', id: 'q129' }, { kind: 'start', id: 'q130' }, { kind: 'add', issue: { repo: site, number: 170 } }], new Set(), forges(f), T0, n, { loop: 'main', works: true });
    expect(out.made).toEqual(['started q130 mach-site#171']);
    expect(applyChanges(q, [{ kind: 'add', issue: { repo: site, number: 172 } }], new Set(), forges(forge({ repo: site, issues: [issue(172, { labels: ['blocked'] })] })), T0, n).made).toEqual([]);
  });

  it('starts and adds nothing from a reading whose tool calls were all bookkeeping', () => {
    const f = forge({ repo: site, issues: [issue(171), issue(173)] });
    const q = [entry('q130', { issue: { repo: site, number: 171 } }), entry('q131', { text: 'mach-bench binaries wipe', startedAt: T0 })];
    const changes = [{ kind: 'start', id: 'q130' }, { kind: 'add', issue: { repo: site, number: 173 } }, { kind: 'add', text: 'retitle the bench issue' }] as const;
    expect(applyChanges(q, changes, new Set(), forges(f), T0, n, { loop: 'main', works: false }).made).toEqual([]);
    expect(applyChanges(q, changes, new Set(), forges(f), T0, n, { loop: 'main', works: true }).made).toEqual(['started q130 mach-site#171', 'added q132 mach-site#173', 'added q133 retitle the bench issue']);
  });

  it('re-keys an entry whose issue was transferred, keeping its state and title, and lets the new issue finish it', () => {
    const moved = forge({ repo: std, moved: { 1231: { repo: math, number: 17 } } });
    const q = [entry('q132', { issue: { repo: std, number: 1231 }, title: 'ln, exp and pow', startedAt: T0, agents: ['a'], note: 'lane' })];
    const once = reconcile(q, [], forges(moved), T0 + 1);
    expect(once).toEqual([entry('q132', { issue: { repo: math, number: 17 }, title: 'ln, exp and pow', startedAt: T0, agents: ['a'], note: 'lane' })]);
    expect(reconcile(once, [], forges(moved), T0 + 2)).toEqual(once);
    expect(reposOf(once, [], [])).toEqual([math]);
    expect(pinnedOf(once, [], math)).toEqual([17]);
    const closed = forge({ repo: math, issues: [issue(17, { title: 'ln, exp, log2 and pow', state: 'closed', closedAt: iso(T0 + 5) })] });
    expect(reconcile(once, [], forges(moved, closed), T0 + 9)[0]).toMatchObject({ id: 'q132', issue: { repo: math, number: 17 }, doneBy: 'closed', doneAt: T0 + 5, startedAt: T0 });
  });

  it('drops a transferred entry when the queue already holds its new reference', () => {
    const moved = forge({ repo: std, moved: { 1231: { repo: math, number: 17 } } });
    const q = [entry('q132', { issue: { repo: std, number: 1231 }, startedAt: T0 }), entry('q140', { issue: { repo: math, number: 17 } })];
    expect(reconcile(q, [], forges(moved), T0 + 1).map((e) => e.id)).toEqual(['q140']);
  });
});

describe('issue 50, a loop on the old reference', () => {
  it('places a loop on a transferred issue at its new reference instead of adding the old one back', () => {
    const moved = forge({ repo: 'o/r', moved: { 12: { repo: 'x/m', number: 3 } } });
    const q = [entry('q1', { issue: { repo: 'o/r', number: 12 }, startedAt: T0 })];
    const out = reconcile(q, [seat('fix/12')], forges(moved), T0 + 1);
    expect(out).toEqual([entry('q1', { issue: { repo: 'x/m', number: 3 }, startedAt: T0 })]);
  });
});

describe('issue 50, loops follow the move', () => {
  it('shows a loop named for or on the branch of a transferred issue on the re-keyed entry', () => {
    const moved = forge({ repo: 'o/r', moved: { 12: { repo: 'x/m', number: 3 } } });
    const target = forge({ repo: 'x/m', issues: [issue(3)] });
    const q = reconcile([entry('q1', { issue: { repo: 'o/r', number: 12 }, startedAt: T0 })], [], forges(moved, target), T0);
    const named = { cwd: '/w/other', repo: 'o/r' as const, loop: { id: 'a', description: 'o/r#12 parser', status: 'running' } };
    const rows = rowsOf(q, forges(moved, target), [seat('fix/12'), named], []);
    expect(rows[0]!.loops.map((l) => l.id ?? 'main')).toEqual(['main', 'a']);
  });
});

describe('issue 60', () => {
  const closed = (id: string, n: number, over: Partial<Entry> = {}) => entry(id, { issue: { repo: 'o/r', number: n }, startedAt: T0, doneAt: T0 + 1000, doneBy: 'closed', ...over });

  it('puts an entry its closing finished back when the issue reopens, under way only while a live agent holds it', () => {
    const f = forge({ issues: [issue(1), issue(2), issue(3), issue(4, { state: 'closed', closedAt: iso(T0 + 1000) }), issue(5), issue(9), issue(10)] });
    const q = [
      closed('q1', 1),
      closed('q2', 2, { agents: ['a'] }),
      closed('q3', 3, { agents: ['gone'] }),
      closed('q4', 4),
      closed('q5', 5, { doneBy: 'marked' }),
      closed('q6', 6),
      closed('q7', 9, { agents: ['b'] }),
      entry('q8', { issue: { repo: 'o/r', number: 10 }, startedAt: T0, agents: ['b'] }),
    ];
    const out = reconcile(q, [seat('main', agent('a')), seat('main', agent('b'))], forges(f), T0 + 9000);
    expect(out.map((e) => [e.id, stateOf(e), e.doneBy, e.agents])).toEqual([
      ['q1', 'queued', undefined, undefined],
      ['q2', 'active', undefined, ['a']],
      ['q3', 'queued', undefined, undefined],
      ['q4', 'done', 'closed', undefined],
      ['q5', 'done', 'marked', undefined],
      ['q6', 'done', 'closed', undefined],
      ['q7', 'queued', undefined, undefined],
      ['q8', 'active', undefined, ['b']],
    ]);
  });

  it('starts a reopened entry a loop sits on, and leaves one alone whose issue a newer entry holds', () => {
    const f = forge({ issues: [issue(7), issue(8)] });
    const q = [closed('q1', 7), closed('q2', 8), entry('q3', { issue: { repo: 'o/r', number: 8 } })];
    const out = reconcile(q, [seat('fix/7')], forges(f), T0 + 9000);
    expect(out.map((e) => [e.id, stateOf(e)])).toEqual([['q1', 'active'], ['q2', 'done'], ['q3', 'queued']]);
  });
});

describe('issue 61', () => {
  const on = (id: string, n: number, over: Partial<Entry> = {}) => entry(id, { issue: { repo: 'o/r', number: n }, startedAt: T0, ...over });

  it('sends an under-way entry no live loop works on back to waiting when its issue is parked or blocked', () => {
    const f = forge({ issues: [issue(1, { labels: ['parked'] }), issue(2, { labels: ['blocked'] }), issue(3, { labels: ['parked'] }), issue(4)] });
    const q = [on('q1', 1, { agents: ['gone'] }), on('q2', 2), on('q3', 3), on('q4', 4)];
    const out = reconcile(q, [seat('fix/3', agent('a'))], forges(f), T0 + 9000);
    expect(out.map((e) => [e.id, stateOf(e), e.held, e.agents])).toEqual([
      ['q1', 'queued', undefined, undefined],
      ['q2', 'queued', undefined, undefined],
      ['q3', 'active', undefined, undefined],
      ['q4', 'active', undefined, undefined],
    ]);
    // the loop on its branch ends: the entry it kept under way goes back too
    const after = reconcile(out, [seat('fix/3', agent('a', 'completed'))], forges(f), T0 + 19000);
    expect(after.map((e) => [e.id, stateOf(e)])[2]).toEqual(['q3', 'queued']);
  });

  it('starts a parked waiting entry from an agent named for it, and sends it back once that agent ends', () => {
    const f = forge({ issues: [issue(5, { labels: ['parked'] })] });
    const waiting = reconcile([entry('q1', { issue: { repo: 'o/r', number: 5 } })], [], forges(f), T0);
    expect(waiting.map((e) => [stateOf(e), e.held])).toEqual([['queued', undefined]]);
    const named = { ...agent('a'), description: 'fix o/r#5' };
    const started = reconcile(waiting, [seat('main', named)], forges(f), T0 + 1000);
    expect(started.map((e) => stateOf(e))).toEqual(['active']);
    expect(reconcile(started, [seat('main', { ...named, status: 'completed' })], forges(f), T0 + 2000).map((e) => stateOf(e))).toEqual(['queued']);
  });

  it('keeps a queue start made under the label, and drops the mark once the label goes', () => {
    const parked = forge({ issues: [issue(1, { labels: ['parked'] })] });
    const started = [on('q1', 1, { held: 'parked' })];
    expect(reconcile(started, [], forges(parked), T0 + 2000).map((e) => [stateOf(e), e.held])).toEqual([['active', 'parked']]);
    const cleared = reconcile(started, [], forges(forge({ issues: [issue(1)] })), T0 + 3000);
    expect(cleared.map((e) => [stateOf(e), e.held])).toEqual([['active', undefined]]);
    // parked again later, with nothing on it: back to waiting
    expect(reconcile(cleared, [], forges(parked), T0 + 4000).map((e) => [stateOf(e), e.held])).toEqual([['queued', undefined]]);
  });

  it('shows the label on a waiting entry in view queue', () => {
    const f = forge({ issues: [issue(1, { labels: ['parked'] })] });
    const [row] = rowsOf([entry('q1', { issue: { repo: 'o/r', number: 1 } })], forges(f), [], []);
    expect(entryLine(row!, T0, N)).toContain('queued · parked');
  });
});
