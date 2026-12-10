import { describe, expect, it } from 'vitest';
import { DONE_KEPT, findEntry, parseCondition, parseIssue, place, reconcile, reposOf, rowsOf, stateOf } from '../src/queue.ts';
import { issueOfBranch as fromWork, type Seat } from '../src/work.ts';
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
      ['q2', 1, 'active', 'branch'],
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

