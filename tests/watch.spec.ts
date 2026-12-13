import { describe, expect, it } from 'vitest';
import { parseScope } from '../src/scope.ts';
import { endedBy, globMatch, matches, retiredBy, unreachable } from '../src/watch.ts';
import type { ScoutEvent, Subscription } from '../src/types.ts';
import { forge, pull, run } from './fixtures.ts';

const lasting = new Set(['main']);
const sub = (over: Partial<Subscription>): Subscription => ({ id: 's1', repo: 'o/r', scope: { kind: 'repo' }, ci: 'failures', bots: false, createdAt: 0, ...over });
const ev = (over: Partial<ScoutEvent>): ScoutEvent => ({ id: 'e', kind: 'issue', repo: 'o/r', at: 0, tags: [], text: 't', ...over });

describe('parseScope', () => {
  it('reads every scope and refuses a bad one', () => {
    expect(parseScope(undefined)).toEqual({ kind: 'repo' });
    expect(parseScope('pr #14')).toEqual({ kind: 'pr', number: 14 });
    expect(parseScope('tag v1.*')).toEqual({ kind: 'tag', glob: 'v1.*' });
    expect(parseScope('release')).toEqual({ kind: 'release' });
    expect(() => parseScope('issue x')).toThrow();
    expect(() => parseScope('fleet')).toThrow();
  });
});

describe('matches', () => {
  it('takes default item tags per scope, and an explicit list over them', () => {
    expect(matches(ev({ issue: 1, tags: ['opened'] }), sub({}))).toBe(true);
    expect(matches(ev({ issue: 1, tags: ['labeled'] }), sub({}))).toBe(false);
    expect(matches(ev({ issue: 1, tags: ['labeled'] }), sub({ scope: { kind: 'issue', number: 1 } }))).toBe(true);
    expect(matches(ev({ issue: 1, tags: ['opened'] }), sub({ tags: ['comment'] }))).toBe(false);
    expect(matches(ev({ issue: 1, tags: ['opened'] }), sub({ repo: 'o/other' }))).toBe(false);
  });

  it('skips bots unless asked', () => {
    const e = ev({ issue: 1, tags: ['comment'], author: { login: 'dependabot', bot: true } });
    expect(matches(e, sub({}))).toBe(false);
    expect(matches(e, sub({ bots: true }))).toBe(true);
  });

  it('tells a repository only failed runs on lasting branches and tags', () => {
    const r = (branch: string, state: string, tag?: string) => ev({ kind: 'ci', run: 1, branch, ...(tag ? { tag } : {}), tags: ['completed', state] });
    expect(matches(r('main', 'failure'), sub({}), lasting)).toBe(true);
    expect(matches(r('feat/2', 'failure'), sub({}), lasting)).toBe(false);
    expect(matches(r('main', 'success'), sub({}), lasting)).toBe(false);
    expect(matches(r('v1.0.0', 'failure', 'v1.0.0'), sub({}), lasting)).toBe(true);
  });

  it('holds a pr wait to the head it named, and takes its verdict whatever the filter', () => {
    const verdict = (sha: string) => ev({ kind: 'ci', pr: 101, sha, tags: ['settled', 'success'] });
    const s = sub({ scope: { kind: 'pr', number: 101 }, ci: 'failures', until: 'settled', sha: 'abc1234' });
    expect(matches(verdict('abc1234ffff'), s)).toBe(true);
    expect(matches(verdict('0001234ffff'), s)).toBe(false);
    expect(retiredBy(verdict('abc1234ffff'), s)).toBe(true);
  });

  it('hears releases and their tags', () => {
    const e = ev({ kind: 'release', tag: 'v1.2.0', tags: ['published'] });
    expect(matches(e, sub({ scope: { kind: 'release' } }))).toBe(true);
    expect(matches(e, sub({ scope: { kind: 'tag', glob: 'v1.*' } }))).toBe(true);
    expect(matches(e, sub({ scope: { kind: 'tag', glob: 'v2.*' } }))).toBe(false);
    expect(globMatch('v?.*', 'v1.2')).toBe(true);
  });
});

describe('endedBy', () => {
  it('ends a pr wait whose pr already merged, and a run wait whose run completed', () => {
    const f = forge({ pulls: [pull(101, { state: 'merged' })], runs: [run(5, { state: 'success' })] });
    expect(endedBy(sub({ scope: { kind: 'pr', number: 101 }, until: 'settled' }), f)).toMatch(/merged/);
    expect(endedBy(sub({ scope: { kind: 'run', id: 5 }, until: 'settled' }), f)).toMatch(/completed success/);
    expect(endedBy(sub({ scope: { kind: 'pr', number: 101 } }), f)).toBeUndefined();
  });
});

describe('unreachable', () => {
  it('drops every watch of an agent stopped or no longer listed, and the open follows of one that ended', () => {
    const pr = { kind: 'pr', number: 14 } as const;
    const subs = [
      sub({ id: 'killed', agent: 'A', scope: pr, until: 'settled' }),
      sub({ id: 'unlisted', agent: 'D', scope: pr, until: 'settled' }),
      sub({ id: 'done-wait', agent: 'B', scope: pr, until: 'settled' }),
      sub({ id: 'done-tag', agent: 'B', scope: { kind: 'tag', glob: 'v8.6.0' } }),
      sub({ id: 'done-repo', agent: 'B' }),
      sub({ id: 'failed-glob', agent: 'C', scope: { kind: 'tag', glob: 'v8.*' } }),
      sub({ id: 'running-repo', agent: 'E' }),
      sub({ id: 'main' }),
    ];
    const statuses = new Map([['A', 'killed'], ['B', 'completed'], ['C', 'failed'], ['E', 'running']]);
    expect(unreachable(subs, statuses).map((s) => s.id)).toEqual(['killed', 'unlisted', 'done-repo', 'failed-glob']);
  });
});
