import { describe, expect, it } from 'vitest';
import { rowsOf } from '../src/queue.ts';
import { paneRows, statusText } from '../src/view.ts';
import type { Entry } from '../src/types.ts';
import { check, forge, issue, pull, run, T0 } from './fixtures.ts';

const text = (row: { text: string }[]) => row.map((s) => s.text).join('');
const entry = (id: string, over: Partial<Entry>): Entry => ({ id, source: 'queue', addedAt: T0, ...over });

describe('paneRows', () => {
  const f = forge({
    issues: [issue(1, { title: 'parser' }), issue(2, { title: 'docs' }), issue(3, { title: 'lexer', state: 'closed' })],
    pulls: [pull(101, { draft: true, checks: [check('test', 'running', 9), check('lint', 'success', 9)] })],
    runs: [run(9, { jobs: [{ id: 1, run: 9, name: 'test', state: 'running', url: 'u', steps: [{ number: 1, name: 'checkout', state: 'success' }, { number: 2, name: 'cargo test', state: 'running' }] }] })],
  });
  const done = Array.from({ length: 5 }, (_, k) => entry(`d${k}`, { text: `step ${k}`, doneAt: T0 - (5 - k) * 60_000, doneBy: 'marked' }));
  const queue = [
    ...done,
    entry('q1', { issue: { repo: 'o/r', number: 1 }, startedAt: T0, source: 'branch' }),
    entry('q2', { issue: { repo: 'o/r', number: 2 }, note: 'later' }),
    entry('q3', { text: 'release 0.2.0', when: { kind: 'release', repo: 'o/r', glob: 'v0.2.*' } }),
  ];
  const rows = rowsOf(queue, new Map([['o/r', f]]), [{ cwd: '/w', repo: 'o/r', branch: 'feat/1', loop: { id: 'a', name: 'fixer', description: 'fix', status: 'running' } }], []);

  it('draws the last few done, what is under way, what waits, then the events that fit', () => {
    const out = paneRows({ rows, feed: [{ id: 'e', kind: 'issue', repo: 'o/r', at: T0, tags: ['opened'], text: 'issue #3 opened' }], now: T0 + 60_000, height: 40, cols: 80 }).map(text);
    expect(out).toEqual([
      'DONE  5, last 3',
      ' ✓  4m step 2',
      ' ✓  3m step 3',
      ' ✓  2m step 4',
      '',
      'NOW  1 under way · 1 ci running',
      '◐ r#1 parser',
      '   feat/1 · pr #101 draft · ci 1/2 · fixer',
      '   ▸ test cargo test',
      '',
      'NEXT  2',
      ' 1 r#2 docs · later',
      ' 2 release 0.2.0 · on release o/r v0.2.*',
      '',
      'EVENTS',
      ' 1m r issue #3 opened',
    ]);
  });

  it('leaves the events out when the queue fills the pane', () => {
    expect(paneRows({ rows, feed: [], now: T0, height: 10, cols: 80 }).map(text).includes('EVENTS')).toBe(false);
    expect(paneRows({ rows: [], feed: [], now: T0, height: 10, cols: 80, failing: 'polling failed: o/r (x)', unreadable: 'not readable with this token: o/g' }).map(text).slice(0, 3)).toEqual(['polling failed: o/r (x)', 'not readable with this token: o/g', '']);
  });

  it('counts the queue on the status line', () => {
    expect(statusText(rows)).toBe('scout 1 now · 2 next · 1 ci running');
    expect(statusText([])).toBeUndefined();
  });
});
