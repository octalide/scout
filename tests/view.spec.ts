import { describe, expect, it } from 'vitest';
import { paneRows, statusText } from '../src/view.ts';
import { rowsOf } from '../src/work.ts';
import { check, forge, issue, pull, run, T0 } from './fixtures.ts';

const text = (row: { text: string }[]) => row.map((s) => s.text).join('');

describe('paneRows', () => {
  const f = forge({
    issues: [issue(1, { title: 'parser' }), issue(2, { title: 'docs' })],
    pulls: [pull(101, { draft: true, checks: [check('test', 'running', 9), check('lint', 'success', 9)] })],
    runs: [run(9, { jobs: [{ id: 1, run: 9, name: 'test', state: 'running', url: 'u', steps: [{ number: 1, name: 'checkout', state: 'success' }, { number: 2, name: 'cargo test', state: 'running' }] }] })],
  });
  const rows = rowsOf(
    [{ repo: 'o/r', number: 1, source: 'branch', addedAt: T0 }, { repo: 'o/r', number: 2, source: 'track', note: 'later', addedAt: T0 }],
    new Map([['o/r', f]]),
    [{ cwd: '/w', repo: 'o/r', branch: 'feat/1', loop: { id: 'a', name: 'fixer', description: 'fix', status: 'running' } }],
    [],
  );

  it('draws each issue with its pr, ci, loops and running step, then the events that fit', () => {
    const out = paneRows({ rows, feed: [{ id: 'e', kind: 'issue', repo: 'o/r', at: T0, tags: ['opened'], text: 'issue #3 opened' }], now: T0 + 60_000, height: 30, cols: 80 }).map(text);
    expect(out).toEqual([
      'WORK  2 issues · 1 running',
      '◐ r#1 parser',
      '   feat/1 · pr #101 draft · ci 1/2 · fixer',
      '   ▸ test cargo test',
      '',
      '○ r#2 docs',
      '   no pr · later',
      '',
      'EVENTS',
      ' 1m r issue #3 opened',
    ]);
  });

  it('leaves the events out when the work fills the pane', () => {
    const out = paneRows({ rows, feed: [], now: T0, height: 6, cols: 80 }).map(text);
    expect(out.includes('EVENTS')).toBe(false);
  });

  it('counts the work on the status line', () => {
    expect(statusText(rows)).toBe('scout 2 work · 1 ci running');
    expect(statusText([])).toBeUndefined();
  });
});
