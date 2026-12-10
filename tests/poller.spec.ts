import { describe, expect, it } from 'vitest';
import { GitHub, type Http } from '../src/github.ts';
import { RepoPoller } from '../src/poller.ts';
import { iso, T0 } from './fixtures.ts';

type Gql = { number: number; title: string; checks?: { name: string; status: string; conclusion: string | null }[] };

// a fake api.github.com over one repository: issue and pr lists, runs and releases, each with an etag that moves
// whenever its body does
function fakeGitHub() {
  const world = { issues: [] as Gql[], pulls: [] as Gql[], runs: [] as unknown[], releases: [] as unknown[], snapshots: 0, requests: 0 };
  const author = { login: 'alice', __typename: 'User' };
  const body = (path: string): unknown => {
    if (path.includes('/issues?')) return [...world.issues, ...world.pulls].slice(0, 1);
    if (path.includes('/actions/runs?')) return { workflow_runs: world.runs };
    if (path.includes('/releases?')) return world.releases;
    return [];
  };
  const http: Http = async (url, init) => {
    world.requests++;
    const path = url.replace('https://api.github.com/', '');
    if (path === 'graphql') {
      world.snapshots++;
      const repository = {
        defaultBranchRef: { name: 'main' },
        issues: { nodes: world.issues.map((i) => ({ number: i.number, title: i.title, url: `u/${i.number}`, createdAt: iso(T0), updatedAt: iso(T0), author, labels: { nodes: [] }, assignees: { nodes: [] }, comments: { totalCount: 0, nodes: [] } })) },
        closedIssues: { nodes: [] },
        pullRequests: {
          nodes: world.pulls.map((p) => ({
            number: p.number, title: p.title, url: `u/${p.number}`, isDraft: false, createdAt: iso(T0), updatedAt: iso(T0), author,
            headRefName: `feat/${p.number - 100}`, headRefOid: 'a'.repeat(40), baseRefName: 'main', closingIssuesReferences: { nodes: [{ number: p.number - 100 }] },
            comments: { totalCount: 0, nodes: [] }, reviews: { totalCount: 0, nodes: [] },
            commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: (p.checks ?? []).map((c, k) => ({ __typename: 'CheckRun', databaseId: k + 1, name: c.name, status: c.status, conclusion: c.conclusion, detailsUrl: null, startedAt: null, completedAt: null, checkSuite: { workflowRun: { databaseId: 9, workflow: { name: 'ci' } } } })) } } } }] },
          })),
        },
        closedPulls: { nodes: [] },
      };
      return { status: 200, headers: {} as Record<string, string>, text: JSON.stringify({ data: { repository } }) };
    }
    const text = JSON.stringify(body(path));
    const etag = `"${text.length}:${[...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)}"`;
    if (init.headers['if-none-match'] === etag) return { status: 304, headers: { etag }, text: '' };
    return { status: 200, headers: { etag }, text };
  };
  return { world, http };
}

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
