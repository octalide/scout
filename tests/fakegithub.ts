import type { Http } from '../src/github.ts';

const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse('2026-10-01T12:00:00Z');

export type Gql = { number: number; title: string; checks?: { name: string; status: string; conclusion: string | null }[] };
// a merged or closed pr, and when it was last updated
export type ClosedGql = { number: number; title: string; merged: boolean; updatedAt: number };

// a fake api.github.com over one repository: issue and pr lists, runs and releases, each with an etag that moves
// whenever its body does
export function fakeGitHub() {
  const world = { moved: {} as Record<number, string>, probes: 0, issues: [] as Gql[], pulls: [] as Gql[], closedPulls: [] as ClosedGql[], runs: [] as unknown[], releases: [] as unknown[], snapshots: 0, pages: 0, requests: 0 };
  const author = { login: 'alice', __typename: 'User' };
  const body = (path: string): unknown => {
    if (path.includes('/issues?')) return [...[...world.issues, ...world.pulls].slice(0, 1), { closed: world.closedPulls.length, open: world.pulls.length }];
    if (path.includes('/actions/runs?')) return { workflow_runs: world.runs };
    if (path.includes('/releases?')) return world.releases;
    return [];
  };
  const http: Http = async (url, init) => {
    world.requests++;
    const path = url.replace('https://api.github.com/', '');
    const query = path === 'graphql' ? ((JSON.parse(init.body ?? '{}') as { query?: string }).query ?? '') : '';
    const asked = [...query.matchAll(/i(\d+):issue\(/g)].map((m) => Number(m[1]));
    const one = /^repos\/o\/r\/issues\/(\d+)$/.exec(path);
    if (one) {
      world.probes++;
      const to = world.moved[Number(one[1])];
      return to ? { status: 301, headers: { location: to }, text: '' } : { status: 404, headers: {}, text: '{"message":"Not Found"}' };
    }
    if (asked.length && query.includes('closedByPullRequestsReferences')) {
      const repository = Object.fromEntries(asked.map((n) => [`i${n}`, world.issues.some((x) => x.number === n) ? { closedByPullRequestsReferences: { nodes: [] } } : null]));
      return { status: 200, headers: {} as Record<string, string>, text: JSON.stringify({ data: { repository } }) };
    }
    if (asked.length) {
      const repository: Record<string, unknown> = {};
      for (const n of asked) {
        const i = world.issues.find((x) => x.number === n);
        repository[`i${n}`] = i ? { number: n, title: i.title, url: `u/${n}`, createdAt: iso(T0), updatedAt: iso(T0), author, labels: { nodes: [] }, assignees: { nodes: [] }, comments: { totalCount: 0, nodes: [] }, state: 'OPEN', closedAt: null, stateReason: null } : null;
        repository[`p${n}`] = world.pulls.some((x) => x.number === n) ? { number: n } : null;
      }
      return { status: 200, headers: {} as Record<string, string>, text: JSON.stringify({ data: { repository } }) };
    }
    // the closed prs newest first, a page of them from a cursor (the index it starts at)
    const closedPage = (from: number, size: number) => {
      const all = [...world.closedPulls].sort((a, b) => b.updatedAt - a.updatedAt);
      const nodes = all.slice(from, from + size).map((p) => ({
        number: p.number, title: p.title, url: `u/${p.number}`, isDraft: false, createdAt: iso(T0), updatedAt: iso(p.updatedAt), closedAt: iso(p.updatedAt), merged: p.merged, author,
        headRefName: `feat/${p.number - 100}`, headRefOid: 'a'.repeat(40), baseRefName: 'main', closingIssuesReferences: { nodes: [] }, comments: { totalCount: 0 }, reviews: { totalCount: 0 },
      }));
      return { pageInfo: { hasNextPage: from + size < all.length, endCursor: String(from + size) }, nodes };
    };
    if (path === 'graphql' && query.includes('page:pullRequests')) {
      world.pages++;
      const after = Number((JSON.parse(init.body ?? '{}') as { variables: { after: string } }).variables.after);
      const size = Number(/first:(\d+),after/.exec(query)?.[1] ?? 100);
      return { status: 200, headers: {} as Record<string, string>, text: JSON.stringify({ data: { repository: { page: closedPage(after, size) } } }) };
    }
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
        closedPulls: closedPage(0, 20),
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

