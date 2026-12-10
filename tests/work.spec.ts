import { describe, expect, it } from 'vitest';
import { issueOfBranch, LINGER_MS, reconcile, reposOf, rowsOf, type Seat } from '../src/work.ts';
import type { Forge, WorkItem } from '../src/types.ts';
import { check, forge, issue, iso, pull, run, T0 } from './fixtures.ts';

const main = { description: 'main', status: 'running' };
const agent = (id: string, status = 'running') => ({ id, description: `agent ${id}`, status });
const seat = (branch: string, loop = main, repo = 'o/r' as const): Seat => ({ cwd: `/w/${branch}`, repo, branch, loop });
const forges = (...fs: Forge[]) => new Map(fs.map((f) => [f.repo, f]));

describe('issueOfBranch', () => {
  it('reads the number a branch ends in', () => {
    expect(issueOfBranch('feat/12')).toBe(12);
    expect(issueOfBranch('fix/issue-7')).toBe(7);
    expect(issueOfBranch('main')).toBeUndefined();
    expect(issueOfBranch('v2')).toBeUndefined();
  });
});

describe('reconcile', () => {
  it('adds the issue a live loop sits on, once, and not one already closed', () => {
    const f = forge({ issues: [issue(3, { state: 'closed', closedAt: iso(T0) })] });
    const out = reconcile([], [seat('feat/1', agent('a')), seat('fix/1', agent('b')), seat('fix/3'), seat('feat/4', agent('c', 'completed'))], forges(f), T0);
    expect(out.map((w) => [w.number, w.source])).toEqual([[1, 'branch']]);
  });

  it('keeps work after its loop ends, and lets it go a while after the issue closes', () => {
    const items: WorkItem[] = [{ repo: 'o/r', number: 1, source: 'branch', addedAt: T0 }, { repo: 'o/r', number: 2, source: 'track', addedAt: T0 }];
    const f = forge({ issues: [issue(1, { state: 'closed', closedAt: iso(T0) }), issue(2)] });
    expect(reconcile(items, [], forges(f), T0 + 1000).map((w) => w.number)).toEqual([1, 2]);
    expect(reconcile(items, [], forges(f), T0 + LINGER_MS + 1000).map((w) => w.number)).toEqual([2]);
  });
});

describe('rowsOf', () => {
  it('joins the pr, its failing jobs, the loops on it and the latest event', () => {
    const p = pull(101, { checks: [check('test', 'failure', 9), check('lint', 'success', 9)] });
    const r = run(9, { jobs: [{ id: 1, run: 9, name: 'test', state: 'failure', url: 'u', steps: [] }, { id: 2, run: 9, name: 'lint', state: 'success', url: 'u', steps: [] }] });
    const f = forge({ issues: [issue(1)], pulls: [p], runs: [r] });
    const feed = [{ id: 'x', kind: 'ci' as const, repo: 'o/r' as const, at: T0, pr: 101, tags: ['settled', 'failure'], text: 'ci settled failure' }];
    const [row] = rowsOf([{ repo: 'o/r', number: 1, source: 'branch', addedAt: T0 }], forges(f), [seat('feat/1', agent('a'))], feed);
    expect(row?.title).toBe('issue 1');
    expect(row?.verdict).toBe('failure');
    expect(row?.jobs.map((j) => j.name)).toEqual(['test']);
    expect(row?.loops.map((l) => l.id)).toEqual(['a']);
    expect(row?.last?.text).toBe('ci settled failure');
  });
});

describe('reposOf', () => {
  it('unions work, subscriptions and live seats', () => {
    expect(reposOf([{ repo: 'o/a', number: 1, source: 'track', addedAt: T0 }], ['o/b'], [seat('main', main, 'o/c' as never)])).toEqual(['o/a', 'o/b', 'o/c']);
  });
});
