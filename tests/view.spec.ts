import { describe, expect, it } from 'vitest';
import { rowsOf } from '../src/queue.ts';
import { agentLayout, agentRow, ansi, paneRows, statusText, type Tab, tabCounts, tabTitle } from '../src/view.ts';
import { cells, entryLine, workTag } from '../src/format.ts';
import type { Entry, Subscription } from '../src/types.ts';
import { namesOf } from '../src/repo.ts';
import { check, forge, issue, pull, run, T0 } from './fixtures.ts';

const N = namesOf(['o/r']);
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
    entry('q1', { issue: { repo: 'o/r', number: 1 }, startedAt: T0, source: 'loop' }),
    entry('q2', { issue: { repo: 'o/r', number: 2 }, note: 'later' }),
    entry('q3', { text: 'release 0.2.0', when: { kind: 'release', repo: 'o/r', glob: 'v0.2.*' } }),
  ];
  const rows = rowsOf(queue, new Map([['o/r', f]]), [{ cwd: '/w', repo: 'o/r', branch: 'feat/1', loop: { id: 'a', name: 'fixer', description: 'fix', status: 'running' } }], []);

  it('marks a waiting entry a model inferred a loop on', () => {
    const guessed = rowsOf(queue, new Map([['o/r', f]]), [{ cwd: '/w', repo: 'o/r', branch: 'main', loop: { id: 'b', name: 'scout', description: 'look', status: 'running' } }], [], { b: { label: 'x', at: T0, entry: 'q3' } });
    const out = paneRows({ names: N, rows: guessed, feed: [], now: T0, height: 40, cols: 80 }, 'next').map(text);
    expect(out.at(-1)).toMatch(/release 0\.2\.0 .* ~◆$/);
  });

  it('draws the last few done, what is under way, what waits, then the events that fit', () => {
    const out = paneRows({ names: N, rows, feed: [{ id: 'e', kind: 'issue', repo: 'o/r', at: T0, tags: ['opened'], text: 'issue #3 opened' }], now: T0 + 60_000, height: 40, cols: 80 }).map(text);
    expect(out).toEqual([
      'DONE  5, last 3 ›',
      '   issue  title                                         pr          ci     agent',
      '✓  step   step 2                                    4m',
      '✓  step   step 3                                    3m',
      '✓  step   step 4                                    2m',
      '',
      'NOW  1 under way · 1 ci running',
      '◐  r#1    parser                                        #101 dft    1/2    ◆',
      '',
      'NEXT  2',
      '1  r#2    docs · later',
      '2  step   release 0.2.0                                 on v0.2.*',
      '',
      'EVENTS',
      ' 1m r issue #3 opened',
    ]);
  });

  it('leaves the events out when the queue fills the pane', () => {
    expect(paneRows({ names: N, rows, feed: [], now: T0, height: 10, cols: 80 }).map(text).includes('EVENTS')).toBe(false);
    expect(paneRows({ names: N, rows: [], feed: [], now: T0, height: 10, cols: 80, failing: 'polling failed: o/r (x)', unreadable: 'not readable with this token: o/g' }).map(text).slice(0, 3)).toEqual(['polling failed: o/r (x)', 'not readable with this token: o/g', '']);
  });

  it('gives failing jobs one line', () => {
    const red = forge({ issues: [issue(7, { title: 'lexer rewrite' })], pulls: [pull(107, { checks: [check('test-aarch64', 'failure', 8), check('lint', 'success', 8)] })], runs: [run(8, { branch: 'feat/7', jobs: [{ id: 2, run: 8, name: 'test-aarch64', state: 'failure', url: 'u', steps: [] }] })] });
    const rs = rowsOf([entry('q7', { issue: { repo: 'o/r', number: 7 }, startedAt: T0 })], new Map([['o/r', red]]), [{ cwd: '/w', repo: 'o/r', branch: 'feat/7', loop: { id: 'a', name: 'fixer', description: 'fix', status: 'running' } }], []);
    const wide = paneRows({ names: N, rows: rs, feed: [], now: T0, height: 8, cols: 80 }).map(text);
    expect(wide.slice(1, 4)).toEqual(['   issue  title                                         pr          ci     agent', '●  r#7    lexer rewrite                                 #107        2/2    ◆', '     ✗ test-aarch64']);
  });

  it('lists what the session watches between NEXT and EVENTS', () => {
    const subs = [
      { id: 'w1', repo: 'o/r', scope: { kind: 'pr', number: 5 }, ci: 'none', tags: ['merged', 'closed'], bots: false, until: 'closed', createdAt: T0 },
      { id: 'w2', repo: 'o/r', scope: { kind: 'release' }, ci: 'none', tags: ['published'], bots: false, createdAt: T0 },
      { id: 'w3', repo: 'o/r', scope: { kind: 'pr', number: 6 }, ci: 'settled', bots: false, until: 'settled', sha: 'abc', agent: 'fixer', createdAt: T0 },
    ] satisfies Subscription[];
    const out = paneRows({ names: N, rows, feed: [], subs, now: T0, height: 40, cols: 80 }).map(text);
    const at = out.indexOf('WATCHING  3');
    expect(out[at - 2]).toMatch(/^2  step   release 0\.2\.0/);
    expect(out.slice(at + 1, at + 4)).toEqual(['   r pr #5     merged, closed · until closed', '   r releases  published', '   r pr #6     ci settled · until settled  fixer']);
    expect(out[at + 5]).toBe('EVENTS');
    expect(paneRows({ names: N, rows, feed: [], now: T0, height: 40, cols: 80 }).map(text).some((x) => x.startsWith('WATCHING'))).toBe(false);
  });

  it('lists every entry of a section under its tab, the newest first where it is a history', () => {
    const feed = Array.from({ length: 30 }, (_, k) => ({ id: `e${k}`, kind: 'issue' as const, repo: 'o/r' as const, at: T0 + k * 60_000, tags: ['opened'], text: `event ${k}`, url: `https://x/${k}` }));
    const input = { names: N, rows, feed, now: T0 + 30 * 60_000, height: 12, cols: 80 };
    expect(tabCounts(input)).toEqual({ done: 5, now: 1, next: 2, watching: 0, events: 30 });
    const done = paneRows(input, 'done').map(text);
    expect(done).toHaveLength(6);
    expect(done[1]).toMatch(/^✓  step   step 4 /);
    expect(done[5]).toMatch(/^✓  step   step 0 /);
    const events = paneRows(input, 'events');
    expect(events).toHaveLength(30);
    expect(text(events[0] ?? [])).toBe(' 1m r event 29');
    expect(events[0]?.[0]?.url).toBe('https://x/29');
    expect(paneRows(input, 'watching').map(text)).toEqual(['nothing watched']);
    expect(text(tabTitle(input, 'all'))).toBe('ALL  5 done · 1 now · 2 next · 0 watching · 30 events');
    expect(text(tabTitle(input, 'events'))).toBe('EVENTS  30, newest first');
    expect(text(tabTitle(input, 'now'))).toBe('NOW  1 under way · 1 ci running');
    expect(text(tabTitle(input, 'next'))).toBe('NEXT  2');
    expect(paneRows({ ...input, height: 24 }).map(text).find((x) => x.startsWith('EVENTS'))).toBe('EVENTS ›');
  });

  it('counts the queue on the status line', () => {
    expect(statusText(rows)).toBe('scout 1 now · 2 next · 1 ci running');
    expect(statusText([])).toBeUndefined();
  });
});

describe('agentRow', () => {
  const f = forge({ issues: [issue(5316, { title: 'cut the 8.0.2 release\nfrom main' }), issue(7, { title: 'parser' })], pulls: [pull(5320, { head: 'feat/5316', draft: true, checks: [check('test', 'running')] })] });
  const queue: Entry[] = [entry('q1', { issue: { repo: 'o/r', number: 5316 }, startedAt: T0 }), entry('q2', { issue: { repo: 'o/r', number: 7 }, startedAt: T0 }), entry('q3', { text: '8.0.2 release', startedAt: T0 })];
  const [release, parser, step] = rowsOf(queue, new Map([[f.repo, f]]), [], []).map((r) => [r]);
  const all = [release!, parser!, step!];
  const draw = (rows: typeof all[number], cols: number, depth = 0) => text(agentRow({ rows, status: 'running', startTime: T0 - 12 * 60_000, tokenCount: 48_200, now: T0, depth }, agentLayout(all, cols, N)));

  it('lines every row up in shared columns, its pr, ci and tail ending at the right edge', () => {
    const rows = all.map((r) => draw(r, 100));
    expect(rows.map((r) => r.length)).toEqual([100, 100, 100]);
    expect(rows[0]).toMatch(/^r#5316 cut the 8\.0\.2 release from main +#5320 dft  ◐  running  12m   48k$/);
    expect(rows[1]).toMatch(/^r#7    parser {40,}running  12m   48k$/);
    expect(rows[2]).toMatch(/^8\.0\.2 release {40,}running  12m   48k$/);
    expect(agentRow({ rows: release!, status: 'running', startTime: T0, tokenCount: 0, now: T0, depth: 0 }, agentLayout(all, 100, N))[0]?.url).toBe('https://github.com/o/r/pull/5320');
  });

  it('narrows the title to the row, and a nested row by its indent, so the later columns hold', () => {
    expect(draw(release!, 60)).toBe('r#5316 cut the 8.0.2 rele…  #5320 dft  ◐  running  12m   48k');
    expect(draw(parser!, 60, 1).length).toBe(draw(parser!, 60).length - 2);
    expect(draw(parser!, 60, 1).indexOf('running')).toBe(draw(parser!, 60).indexOf('running') - 2);
  });

  it('marks inferred work in the shared columns and draws it dim', () => {
    const guessed = release!.map((r) => ({ ...r, inferred: true as const }));
    const l = agentLayout([guessed, parser!, step!], 100, N);
    const r = agentRow({ rows: guessed, status: 'running', startTime: T0 - 12 * 60_000, tokenCount: 48_200, now: T0, depth: 0 }, l);
    expect(text(r)).toMatch(/^~r#5316 cut the 8\.0\.2 release from main +#5320 dft  ◐  running  12m   48k$/);
    expect(text(r).length).toBe(100);
    expect(text(agentRow({ rows: parser!, status: 'running', startTime: T0 - 12 * 60_000, tokenCount: 48_200, now: T0, depth: 0 }, l))).toMatch(/^r#7 {5}parser/);
    expect(r[0]).toMatchObject({ dim: true });
    expect(r[0]?.bold).toBeUndefined();
    const s = step!.map((x) => ({ ...x, inferred: true as const }));
    expect(text(agentRow({ rows: s, status: 'running', startTime: T0, tokenCount: 0, now: T0, depth: 0 }, l))).toMatch(/^~8\.0\.2 release /);
  });

  it('closes its colors without a full reset, and links the reference', () => {
    expect(ansi([{ text: 'a', bold: true, url: 'u' }, { text: 'b', color: 'red' }])).toBe('\x1b]8;;u\x1b\\\x1b[1ma\x1b[22m\x1b]8;;\x1b\\\x1b[31mb\x1b[39m');
  });
});

describe('issue 48', () => {
  const big = forge({ repo: 'octalide/scout', issues: [issue(48, { title: 'display references as repo#N, and truncate titles before references' })] });
  const mach = forge({ repo: 'briar-systems/mach', issues: [issue(5330, { title: 'isa and ext in the manifest' })] });
  const long = forge({ repo: 'briar-systems/a-rather-long-repository-name', issues: [issue(12345, { title: 'a title long enough to need cutting' })] });
  const fs = new Map([big, mach, long].map((f) => [f.repo, f]));
  const q = [
    entry('q1', { issue: { repo: 'octalide/scout', number: 48 }, startedAt: T0 }),
    entry('q2', { issue: { repo: 'briar-systems/mach', number: 5330 } }),
    entry('q3', { issue: { repo: 'briar-systems/a-rather-long-repository-name', number: 12345 } }),
  ];
  const rows = rowsOf(q, fs, [], []);
  const names = namesOf(rows.map((r) => r.entry.issue!.repo));

  it('names references by repository alone across owners', () => {
    const out = paneRows({ names, rows, feed: [{ id: 'e', kind: 'issue', repo: 'briar-systems/mach', at: T0, tags: ['opened'], text: 'issue #1 opened' }], now: T0, height: 40, cols: 120 }, 'all').map(text);
    expect(out.some((r) => r.includes(' scout#48 '))).toBe(true);
    expect(out.some((r) => r.includes(' mach#5330 '))).toBe(true);
    expect(out.join('\n')).not.toMatch(/octalide\/|briar-systems\//);
    expect(out.at(-1)).toBe(' 0s mach issue #1 opened');
  });

  it('keeps the owner only where two repositories share a name', () => {
    const fork = forge({ repo: 'someone/scout', issues: [issue(48, { title: 'the fork' })] });
    const both = rowsOf([...q, entry('q4', { issue: { repo: 'someone/scout', number: 48 } })], new Map([...fs, [fork.repo, fork]]), [], []);
    const n = namesOf(both.map((r) => r.entry.issue!.repo));
    const out = paneRows({ names: n, rows: both, feed: [], now: T0, height: 40, cols: 140 }, 'next').map(text).join('\n');
    expect(out).toContain('someone/scout#48');
    expect(out).toContain(' mach#5330 ');
    const now = paneRows({ names: n, rows: both, feed: [], now: T0, height: 40, cols: 140 }, 'now').map(text).join('\n');
    expect(now).toContain('octalide/scout#48');
  });

  it('cuts the title before the reference in a narrow pane', () => {
    for (const cols of [60, 40]) {
      const out = paneRows({ names, rows, feed: [], now: T0, height: 40, cols }, 'next').map(text);
      expect(out.some((r) => r.includes('a-rather-long-repository-name#12345'))).toBe(true);
      expect(out.some((r) => r.includes('mach#5330'))).toBe(true);
    }
  });

  it('cuts an agent row\'s title before its reference, and a list between whole references', () => {
    const one = rows.slice(2, 3);
    const several = rows.slice(0, 3);
    const l = agentLayout([one, several], 50, names);
    const row = text(agentRow({ rows: one, status: 'running', startTime: T0, tokenCount: 0, now: T0, depth: 0 }, l));
    expect(row.startsWith('a-rather-long-repository-name#12345')).toBe(true);
    const list = text(agentRow({ rows: several, status: 'running', startTime: T0, tokenCount: 0, now: T0, depth: 0 }, l));
    expect(list).toMatch(/^scout#48, mach#5330 \+1 +running/);
    const tight = agentLayout([several], 20, names);
    expect(text(agentRow({ rows: several, status: 'running', startTime: T0, tokenCount: 0, now: T0, depth: 0 }, tight))).toMatch(/^scout#48 \+2 /);
  });
});

describe('issue 48, steps', () => {
  it('clips a list led by a long step, so the row keeps its right edge', () => {
    const steps = rowsOf([entry('q1', { text: 'a step whose words run far wider than any agent row could hold', startedAt: T0 }), entry('q2', { text: 'another', startedAt: T0 })], new Map(), [], []);
    const row = text(agentRow({ rows: steps, status: 'running', startTime: T0, tokenCount: 0, now: T0, depth: 0 }, agentLayout([steps], 60, N)));
    expect(row.length).toBe(60);
    expect(row).toMatch(/^a step whose .*… \+1 +running/);
  });

  it('keeps the owner of a repository outside the view where one in it shares the name', () => {
    expect(namesOf(['octalide/scout'])('someone/scout')).toBe('someone/scout');
    expect(namesOf(['octalide/scout'])('octalide/scout')).toBe('scout');
  });
});

describe('issue 52', () => {
  const f = forge({ issues: [issue(7, { title: 'lexer rewrite' })], pulls: [pull(107, { checks: [check('lint', 'success', 8)] })] });
  const seat = (name: string) => [{ cwd: '/w', repo: 'o/r' as const, branch: 'feat/7', loop: { id: 'a', name, description: 'fix', status: 'running' } }];
  const rs = (name: string) => rowsOf([entry('q7', { issue: { repo: 'o/r', number: 7 }, startedAt: T0 })], new Map([['o/r', f]]), seat(name), []);
  const pane = (name: string, cols: number) => paneRows({ names: N, rows: rs(name), feed: [], now: T0, height: 8, cols }, 'now').map(text);

  it('keeps the agent column whole on a narrow pane and shrinks the title', () => {
    expect(pane('fixer', 40)).toEqual(['   issue  tit…  pr          ci     agent', '●  r#7    lex…  #107        1/1    ◆']);
    expect(pane('fixer', 40)[0]).toHaveLength(40);
  });

  it('drops the title, then cuts the row at the pane\'s edge', () => {
    expect(pane('fixer', 36)).toEqual(['   issue  pr          ci     agent', '●  r#7    #107        1/1    ◆']);
    expect(pane('fixer', 20)).toEqual(['   issue  pr       …', '●  r#7    #107     …']);
  });

  it('gives an agent row\'s title no room before its other columns', () => {
    const row = rs('fixer');
    const draw = (cols: number) => text(agentRow({ rows: row, status: 'running', startTime: T0 - 12 * 60_000, tokenCount: 48_200, now: T0, depth: 0 }, agentLayout([row], cols, N)));
    expect(draw(50)).toBe('r#7 lexer rewri…  #107       ●  running  12m   48k');
    expect(draw(50)).toHaveLength(50);
    expect(draw(38)).toBe('r#7   #107       ●  running  12m   48k');
    expect(draw(20)).toBe(draw(38));
  });
});

describe('issue 54', () => {
  const f = forge({ issues: [issue(7, { title: 'a title long enough to fill any pane it is drawn in, and then some more words' })], pulls: [pull(107, { checks: [check('lint', 'success', 8)] })] });
  const lane = (id: string) => ({ cwd: '/w', repo: 'o/r' as const, branch: 'feat/7', loop: { id, description: `briar-systems/mach#5330 target records enumerate isa, ext, emit views; then mach-site#168 ${id}`, status: 'running' } });
  const q = [
    entry('q6', { text: 'a finished step with a long enough name to run past the pane', doneAt: T0 - 60_000, doneBy: 'marked' }),
    entry('q7', { issue: { repo: 'o/r', number: 7 }, startedAt: T0 }),
    entry('q8', { text: 'a waiting step whose words also run on far past the width of the pane' }),
  ];
  const subs: Subscription[] = [{ id: 'w1', repo: 'o/r', scope: { kind: 'pr', number: 107 }, ci: 'settled', tags: ['merged', 'closed'], bots: false, until: 'settled', agent: 'an agent with a long name of its own', createdAt: T0 }];
  const rows = (n: number) => rowsOf(q, new Map([['o/r', f]]), Array.from({ length: n }, (_, k) => lane(`a${k}`)), []);
  const feed = [{ id: 'e', kind: 'issue' as const, repo: 'o/r' as const, at: T0, tags: ['opened'], text: 'issue #7 opened with a line of text\nthat breaks and runs past the pane', url: 'https://x/7' }];
  const draw = (n: number, cols: number, tab: Tab = 'all') => paneRows({ names: N, rows: rows(n), feed, subs, now: T0, height: 40, cols }, tab).map(text);

  it('marks an entry an agent holds, with the count past one', () => {
    expect(draw(1, 80, 'now')[1]).toMatch(/1\/1 {4}◆$/);
    expect(draw(3, 80, 'now')[1]).toMatch(/1\/1 {4}◆3$/);
    expect(draw(1, 80, 'now').join('\n')).not.toContain('mach#5330');
  });

  it('keeps every row within the pane', () => {
    for (const cols of [20, 40, 80]) {
      for (const tab of ['all', 'done', 'now', 'next', 'watching', 'events'] as const) {
        for (const r of draw(3, cols, tab)) {
          expect(cells(r)).toBeLessThanOrEqual(cols);
          expect([...r].length).toBeLessThanOrEqual(cols);
          expect(r).not.toMatch(/\n/);
        }
      }
    }
    expect(draw(1, 40, 'now')[1]).toBe('●  r#7    a t…  #107        1/1    ◆');
    expect(draw(1, 20, 'all').at(-1)).toBe(' 0s r issue #7 open…');
  });

  it('counts a wide glyph as two columns', () => {
    const wide = rowsOf([entry('q9', { text: '漢字の題名がとても長いのでペインの幅を超えてしまう', startedAt: T0 })], new Map(), [], []);
    for (const r of paneRows({ names: N, rows: wide, feed: [], now: T0, height: 40, cols: 40 }, 'now').map(text)) expect(cells(r)).toBeLessThanOrEqual(40);
  });

  it('leaves a reference the agent\'s name already gives out of the words beside it', () => {
    const mach = forge({ repo: 'briar-systems/mach', issues: [issue(5330, { title: 'isa and ext in the manifest' })] });
    const one = rowsOf([entry('q1', { issue: { repo: 'briar-systems/mach', number: 5330 }, startedAt: T0 })], new Map([[mach.repo, mach]]), [], []);
    const names = namesOf(['briar-systems/mach']);
    expect(workTag(one, names)).toBe('mach#5330 isa and ext in the manifest');
    expect(workTag(one, names, 48, new Set(['briar-systems/mach#5330']))).toBe('isa and ext in the manifest');
  });
});

describe('issue 56', () => {
  const f = forge({ issues: [issue(7, { title: 'lexer rewrite' })] });
  const seats = (n: number) => Array.from({ length: n }, (_, k) => ({ cwd: '/w', repo: 'o/r' as const, branch: 'feat/7', loop: { id: `a${k}`, description: 'fix', status: 'running' } }));
  const draw = (n: number, cols = 80) => paneRows({ names: N, rows: rowsOf([entry('q7', { issue: { repo: 'o/r', number: 7 }, startedAt: T0 })], new Map([['o/r', f]]), seats(n), []), feed: [], now: T0, height: 8, cols }, 'now').map(text);

  it('heads the agent column as the other columns are headed, sized to the header and the marker', () => {
    const one = draw(1);
    expect(one[0]).toMatch(/ {2}pr {10}ci {5}agent$/);
    expect(one[1]?.indexOf('◆')).toBe(one[0]?.indexOf('agent'));
    const many = draw(12);
    expect(many[1]).toMatch(/◆12$/);
    expect(many[0]).toHaveLength(80);
    expect(many[1]?.indexOf('◆')).toBe(many[0]?.indexOf('agent'));
  });

  it('leaves the column and its header out when no entry shown is held', () => {
    expect(draw(0)[0]).toMatch(/ {2}pr {10}ci$/);
  });
});

describe('issue 64', () => {
  const f = forge();
  const steps = [
    entry('q1', { text: 'cut the 8.6.0 release', startedAt: T0 - 2 * 3600_000 }),
    entry('q2', { text: 'bump the pin', startedAt: T0 - 2 * 3600_000, when: { kind: 'merged', repo: 'o/r', pr: 14 } }),
    entry('q3', { text: 'write the notes', startedAt: T0 - 10 * 60_000 }),
    entry('q4', { text: 'held by an agent', startedAt: T0 - 2 * 3600_000, agents: ['a'] }),
  ];
  const seats = [{ cwd: '/w/a', repo: 'o/r' as const, branch: 'main', loop: { id: 'a', description: 'agent a', status: 'running' } }];
  const rows = rowsOf(steps, new Map([['o/r', f]]), seats, []);

  it('marks a step under way past the threshold with no condition and nothing on it as stale, in the pane and view queue', () => {
    const out = paneRows({ names: N, rows, feed: [], now: T0, height: 40, cols: 80 }, 'now').map(text);
    expect(tabTitle({ names: N, rows, feed: [], now: T0, height: 40, cols: 80 }, 'now').map((g) => g.text).join('')).toBe('NOW  4 under way · 1 stale');
    expect(out.filter((r) => /stale/.test(r))).toEqual([expect.stringMatching(/^\?  step +cut the 8\.6\.0 release +stale/)]);
    const lines = rows.map((r) => entryLine(r, T0, N));
    expect(lines.map((l) => /stale/.test(l))).toEqual([true, false, false, false]);
  });
});
