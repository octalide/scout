import { describe, expect, it } from 'vitest';
import { GitHub, type Http } from '../src/github.ts';
import { RepoPoller } from '../src/poller.ts';
import { fakeGitHub } from './fakegithub.ts';
import { T0 } from './fixtures.ts';
import { matches } from '../src/watch.ts';
import type { Subscription } from '../src/types.ts';

const token = async () => 't';

describe('RepoPoller', () => {
  it('seeds silently, then reads the snapshot only when a probe moves', async () => {
    const { world, http } = fakeGitHub();
    world.issues = [{ number: 1, title: 'one' }];
    const p = new RepoPoller('o/r', new GitHub(http, token), 3600_000);
    const a = await p.poll(undefined, T0);
    expect(a.events).toEqual([]);
    expect(world.snapshots).toBe(1);
    const b = await p.poll(a.forge, T0 + 20_000);
    expect(world.snapshots).toBe(1);
    expect(b.changed).toBe(false);
    world.issues = [{ number: 2, title: 'two' }, ...world.issues];
    const c = await p.poll(b.forge, T0 + 40_000);
    expect(world.snapshots).toBe(2);
    expect(c.events.map((e) => e.text)).toEqual(['issue #2 opened by alice: two']);
  });

  it('goes on from a kept forge after a reload, telling a verdict that settled in the gap', async () => {
    const { world, http } = fakeGitHub();
    world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
    const before = await new RepoPoller('o/r', new GitHub(http, token), 3600_000).poll(undefined, T0);
    world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }] }];
    // a new poller and client stand for the reloaded module; only the forge was kept
    const after = await new RepoPoller('o/r', new GitHub(http, token), 3600_000).poll(JSON.parse(JSON.stringify(before.forge)), T0 + 30_000);
    expect(after.events.map((e) => e.tags)).toEqual([['settled', 'failure']]);
  });
});

describe('issue 50', () => {
  it('follows a transferred pinned issue to its new reference, and probes a gone one once', async () => {
    const { world, http } = fakeGitHub();
    world.moved = { 1231: 'https://api.github.com/repos/briar-systems/mach-math/issues/17', 1240: 'https://api.github.com/repositories/9/issues/3' };
    const p = new RepoPoller('o/r', new GitHub(http, token), 3600_000);
    const a = await p.poll(undefined, T0, [1231, 1239, 1240]);
    expect(a.forge.moved).toEqual({ 1231: { repo: 'briar-systems/mach-math', number: 17 } });
    expect(world.probes).toBe(3);
    const b = await p.poll(a.forge, T0 + 20_000, [1231, 1239, 1240]);
    expect(b.forge.moved).toEqual(a.forge.moved);
    expect(world.probes).toBe(3);
  });
});

describe('GitHub.redirected', () => {
  it('keeps the token on api hops and drops it for the signed host', async () => {
    const seen: [string, string | undefined][] = [];
    const http: Http = async (url, init) => {
      seen.push([url, init.headers['authorization']]);
      if (url.endsWith('/repos/o/r/actions/jobs/1/logs')) return { status: 302, headers: { location: 'https://api.github.com/repositories/9/actions/jobs/1/logs' }, text: '' };
      if (url.includes('/repositories/9/')) return { status: 302, headers: { location: 'https://blob.example/log?sig=x' }, text: '' };
      return { status: 200, headers: {} as Record<string, string>, text: 'the log' };
    };
    expect(await new GitHub(http, token).redirected('repos/o/r/actions/jobs/1/logs')).toBe('the log');
    expect(seen.map(([u, a]) => [u.split('?')[0], a !== undefined])).toEqual([
      ['https://api.github.com/repos/o/r/actions/jobs/1/logs', true],
      ['https://api.github.com/repositories/9/actions/jobs/1/logs', true],
      ['https://blob.example/log', false],
    ]);
  });
});

describe('issue 63', () => {
  it('delivers a release ci drafts then publishes as github-actions[bot] to release and tag watches', async () => {
    const { world, http } = fakeGitHub();
    const p = new RepoPoller('o/r', new GitHub(http, token), 3600_000);
    const bot = { login: 'github-actions[bot]', type: 'Bot' };
    const rel = (draft: boolean, at: string | null) => ({ id: 7, tag_name: 'v8.6.0', name: 'v8.6.0', html_url: 'u/r/7', draft, prerelease: false, author: bot, published_at: at });
    const a = await p.poll(undefined, T0);
    world.releases = [rel(true, null)];
    const b = await p.poll(a.forge, T0 + 20_000);
    expect(b.events).toEqual([]);
    world.releases = [rel(false, new Date(T0 + 30_000).toISOString())];
    const c = await p.poll(b.forge, T0 + 40_000);
    expect(c.events.map((e) => e.tags)).toEqual([['published']]);
    const [e] = c.events;
    const sub = (scope: Subscription['scope'], tags?: string[]): Subscription => ({ id: 's', repo: 'o/r', scope, ci: 'none', bots: false, createdAt: T0, ...(tags ? { tags } : {}) });
    expect(matches(e!, sub({ kind: 'release' }, ['published']))).toBe(true);
    expect(matches(e!, sub({ kind: 'tag', glob: 'v8.6.0' }))).toBe(true);
    expect(matches(e!, sub({ kind: 'repo' }))).toBe(true);
    expect(matches({ ...e!, kind: 'issue', issue: 1, tags: ['comment'] }, sub({ kind: 'repo' }))).toBe(false);
  });
});

describe('issue 72', () => {
  it('tells every merge of more than a page between two polls, paging only when a probe moved', async () => {
    const { world, http } = fakeGitHub();
    const open = Array.from({ length: 30 }, (_, k) => ({ number: 101 + k, title: `pr ${101 + k}` }));
    world.pulls = [...open];
    world.closedPulls = Array.from({ length: 40 }, (_, k) => ({ number: 1 + k, title: `old ${1 + k}`, merged: true, updatedAt: T0 - 86_400_000 - k * 60_000 }));
    const p = new RepoPoller('o/r', new GitHub(http, token), 3600_000);
    const a = await p.poll(undefined, T0);
    expect(world.pages).toBe(0);
    // the merge queue lands all thirty between two polls, after the old closes
    world.pulls = [];
    world.closedPulls = [...world.closedPulls, ...open.map((o, k) => ({ ...o, merged: true, updatedAt: T0 + 10_000 + k * 1000 }))];
    const b = await p.poll(a.forge, T0 + 60_000);
    const merged = b.events.filter((e) => e.tags.includes('merged')).map((e) => e.pr).sort((x, y) => x! - y!);
    expect(merged).toEqual(open.map((o) => o.number));
    // the page reaching back past the last snapshot is the last one read
    expect(world.pages).toBe(1);
    const before = { snapshots: world.snapshots, pages: world.pages };
    const c = await p.poll(b.forge, T0 + 120_000);
    expect(c.events).toEqual([]);
    expect({ snapshots: world.snapshots, pages: world.pages }).toEqual(before);
  });
});
