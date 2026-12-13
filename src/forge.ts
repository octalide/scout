import { currentChecks } from './checks.ts';
import type { Author, Check, CheckState, Issue, Job, Note, Pull, Release, Run, Step } from './types.ts';

const NOTE = 'author{login __typename} createdAt url bodyText';

// what an open issue is read with
const ISSUE = `number title url createdAt updatedAt author{login __typename}
      labels(first:20){nodes{name}} assignees(first:5){nodes{login}}
      comments(last:1){totalCount nodes{${NOTE}}}`;

// what a merged or closed pr is read with
const CLOSED_PULL = `number title url isDraft createdAt updatedAt closedAt merged author{login __typename}
      headRefName headRefOid baseRefName closingIssuesReferences(first:10){nodes{number}}
      comments{totalCount} reviews{totalCount}`;

// what a closed issue is read with
const CLOSED_ISSUE = `number title url createdAt updatedAt closedAt stateReason author{login __typename}
      labels(first:20){nodes{name}} comments{totalCount}`;

const PAGE_INFO = 'pageInfo{hasNextPage endCursor}';

export const SNAPSHOT_QUERY = `query($owner:String!,$name:String!){
  repository(owner:$owner,name:$name){
    defaultBranchRef{name}
    issues(states:OPEN,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
      ${ISSUE}
    }}
    closedIssues:issues(states:CLOSED,first:20,orderBy:{field:UPDATED_AT,direction:DESC}){${PAGE_INFO} nodes{
      ${CLOSED_ISSUE}
    }}
    pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
      number title url isDraft createdAt updatedAt author{login __typename}
      headRefName headRefOid baseRefName mergeable reviewDecision
      closingIssuesReferences(first:10){nodes{number}}
      comments(last:1){totalCount nodes{${NOTE}}}
      reviews(last:1){totalCount nodes{author{login __typename} state submittedAt url bodyText}}
      commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{
        __typename
        ... on CheckRun{databaseId name status conclusion detailsUrl startedAt completedAt checkSuite{workflowRun{databaseId workflow{name}}}}
        ... on StatusContext{context state targetUrl createdAt}
      }}}}}}
    }}
    closedPulls:pullRequests(states:[MERGED,CLOSED],first:20,orderBy:{field:UPDATED_AT,direction:DESC}){${PAGE_INFO} nodes{
      ${CLOSED_PULL}
    }}
  }
}`;

type GqlAuthor = { login: string; __typename: string } | null;
type GqlNote = { author: GqlAuthor; createdAt?: string; submittedAt?: string; url: string; bodyText: string; state?: string };
// a count-only connection (totalCount alone) comes back with no nodes
type GqlConnection<T> = { totalCount?: number; nodes: T[]; pageInfo?: { hasNextPage: boolean; endCursor: string | null } };
type GqlCount<T> = { totalCount?: number; nodes?: T[] };
type GqlCheck =
  | {
      __typename: 'CheckRun';
      databaseId: number;
      name: string;
      status: string;
      conclusion: string | null;
      detailsUrl: string | null;
      startedAt: string | null;
      completedAt: string | null;
      checkSuite: { workflowRun: { databaseId: number; workflow: { name: string } } | null } | null;
    }
  | { __typename: 'StatusContext'; context: string; state: string; targetUrl: string | null; createdAt: string };

type GqlIssue = {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  stateReason?: string | null;
  author: GqlAuthor;
  labels: GqlConnection<{ name: string }>;
  assignees?: GqlConnection<{ login: string }>;
  comments: GqlCount<GqlNote>;
};

type GqlPull = {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  merged?: boolean;
  author: GqlAuthor;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeable?: string;
  reviewDecision?: string | null;
  closingIssuesReferences: GqlConnection<{ number: number }>;
  comments: GqlCount<GqlNote>;
  reviews: GqlCount<GqlNote>;
  commits?: GqlConnection<{ commit: { statusCheckRollup: { contexts: GqlConnection<GqlCheck> } | null } }>;
};

export type Snapshot = {
  repository: {
    defaultBranchRef: { name: string } | null;
    issues: GqlConnection<GqlIssue>;
    closedIssues: GqlConnection<GqlIssue>;
    pullRequests: GqlConnection<GqlPull>;
    closedPulls: GqlConnection<GqlPull>;
  } | null;
};

const NOTE_CHARS = 600;

function author(a: GqlAuthor): Author {
  return a ? { login: a.login, bot: a.__typename === 'Bot' } : { login: 'ghost', bot: false };
}

function note(n: GqlNote | undefined): Note | undefined {
  if (!n) return undefined;
  const text = n.bodyText.length > NOTE_CHARS ? `${n.bodyText.slice(0, NOTE_CHARS)}…` : n.bodyText;
  return { author: author(n.author), at: n.createdAt ?? n.submittedAt ?? '', url: n.url, text };
}

export function checkRunState(status: string, conclusion: string | null): CheckState {
  const s = status.toLowerCase();
  if (s === 'in_progress') return 'running';
  if (s !== 'completed') return 'queued';
  switch ((conclusion ?? '').toLowerCase()) {
    case 'success':
      return 'success';
    case 'neutral':
      return 'neutral';
    case 'skipped':
      return 'skipped';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'failure';
  }
}

function statusState(state: string): CheckState {
  switch (state.toLowerCase()) {
    case 'success':
      return 'success';
    case 'pending':
      return 'running';
    case 'expected':
      return 'queued';
    default:
      return 'failure';
  }
}

function check(c: GqlCheck): Check {
  if (c.__typename === 'StatusContext') {
    return { name: c.context, state: statusState(c.state), ...(c.targetUrl ? { url: c.targetUrl } : {}), startedAt: c.createdAt };
  }
  const run = c.checkSuite?.workflowRun;
  return {
    name: c.name,
    state: checkRunState(c.status, c.conclusion),
    ...(c.detailsUrl ? { url: c.detailsUrl } : {}),
    ...(run ? { job: c.databaseId, run: run.databaseId, workflow: run.workflow.name } : {}),
    ...(c.startedAt ? { startedAt: c.startedAt } : {}),
    ...(c.completedAt ? { completedAt: c.completedAt } : {}),
  };
}

function issue(i: GqlIssue, state: 'open' | 'closed'): Issue {
  return {
    number: i.number,
    title: i.title,
    url: i.url,
    state,
    ...(i.stateReason ? { reason: i.stateReason.toLowerCase() } : {}),
    author: author(i.author),
    labels: i.labels.nodes.map((l) => l.name).sort(),
    assignees: (i.assignees?.nodes ?? []).map((a) => a.login),
    comments: i.comments.totalCount ?? 0,
    ...(i.comments.nodes?.[0] ? { lastComment: note(i.comments.nodes[0]) } : {}),
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    ...(i.closedAt ? { closedAt: i.closedAt } : {}),
  };
}

function pull(p: GqlPull): Pull {
  const contexts = p.commits?.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const review = p.reviews.nodes?.[0];
  return {
    number: p.number,
    title: p.title,
    url: p.url,
    state: p.merged ? 'merged' : p.closedAt ? 'closed' : 'open',
    draft: p.isDraft,
    author: author(p.author),
    head: p.headRefName,
    sha: p.headRefOid,
    base: p.baseRefName,
    closes: p.closingIssuesReferences.nodes.map((n) => n.number),
    ...(p.reviewDecision ? { review: p.reviewDecision.toLowerCase() } : {}),
    ...(p.mergeable ? { mergeable: p.mergeable.toLowerCase() } : {}),
    comments: p.comments.totalCount ?? 0,
    ...(p.comments.nodes?.[0] ? { lastComment: note(p.comments.nodes[0]) } : {}),
    reviews: p.reviews.totalCount ?? 0,
    ...(review ? { lastReview: { ...note(review)!, state: (review.state ?? '').toLowerCase() } } : {}),
    checks: currentChecks(contexts.map(check)),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    ...(p.closedAt ? { closedAt: p.closedAt } : {}),
  };
}

// where a closed list read by updated, newest first, goes on: the cursor past its last page, and when that page's
// oldest item was updated. no cursor is a list read to its end
export type Tail = { cursor?: string; oldest?: string };

export type Closed = 'issues' | 'pulls';

function tailOf(c: GqlConnection<{ updatedAt: string }>): Tail {
  const oldest = c.nodes.at(-1)?.updatedAt;
  const cursor = c.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null;
  return { ...(cursor ? { cursor } : {}), ...(oldest ? { oldest } : {}) };
}

export function fromSnapshot(s: Snapshot): { defaultBranch: string; issues: Issue[]; pulls: Pull[]; tails: Record<Closed, Tail> } {
  const r = s.repository;
  if (!r) throw new Error('repository not found or not visible to the token');
  return {
    defaultBranch: r.defaultBranchRef?.name ?? 'main',
    issues: [...r.issues.nodes.map((i) => issue(i, 'open')), ...r.closedIssues.nodes.map((i) => issue(i, 'closed'))],
    pulls: [...r.pullRequests.nodes.map(pull), ...r.closedPulls.nodes.map(pull)],
    tails: { issues: tailOf(r.closedIssues), pulls: tailOf(r.closedPulls) },
  };
}

// the next page of a closed list, by updated, newest first, past the cursor
export function closedPageQuery(kind: Closed): string {
  const list = kind === 'pulls' ? `pullRequests(states:[MERGED,CLOSED]` : `issues(states:CLOSED`;
  return `query($owner:String!,$name:String!,$after:String!){repository(owner:$owner,name:$name){
    page:${list},first:100,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){${PAGE_INFO} nodes{${kind === 'pulls' ? CLOSED_PULL : CLOSED_ISSUE}}}
  }}`;
}

export type ClosedPage = { repository: { page: GqlConnection<GqlPull | GqlIssue> } | null };

export type PageOf<T> = { items: T[]; tail: Tail };

export const closedPullsPage = (read: ClosedPage): PageOf<Pull> => pageOf(read, (n) => pull(n as GqlPull));
export const closedIssuesPage = (read: ClosedPage): PageOf<Issue> => pageOf(read, (n) => issue(n as GqlIssue, 'closed'));

function pageOf<T>(read: ClosedPage, map: (n: GqlPull | GqlIssue) => T): PageOf<T> {
  const page = read.repository?.page;
  return page ? { items: page.nodes.map(map), tail: tailOf(page) } : { items: [], tail: {} };
}

type RestRun = {
  id: number;
  name: string | null;
  head_branch: string | null;
  head_sha: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  html_url: string;
  actor?: { login: string } | null;
  created_at: string;
  updated_at: string;
};

// the given issues by number, in one query, open or closed: each issue is its own alias
export function issuesQuery(numbers: readonly number[]): string {
  const parts = numbers.map((n) => `i${n}:issue(number:${n}){${ISSUE} state closedAt stateReason} p${n}:pullRequest(number:${n}){number}`);
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${parts.join(' ')}}}`;
}

// an issue that does not resolve, deleted or really a pull request, comes back null, and its pull request alias says which
export type IssuesRead = { repository: Record<string, ((GqlIssue & { state: string }) | { number: number }) | null> };

export function fromIssues(read: IssuesRead): Issue[] {
  return Object.entries(read.repository).flatMap(([alias, i]) => (i && alias.startsWith('i') ? [issue(i as GqlIssue & { state: string }, (i as { state: string }).state === 'CLOSED' ? 'closed' : 'open')] : []));
}

// why each of the given numbers does not resolve as an issue: no such number, or a pull request's
export function goneIssues(read: IssuesRead, numbers: readonly number[]): Record<number, 'gone' | 'pull'> {
  const out: Record<number, 'gone' | 'pull'> = {};
  for (const n of numbers) if (!read.repository[`i${n}`]) out[n] = read.repository[`p${n}`] ? 'pull' : 'gone';
  return out;
}

// the prs that close each of the given issues, merged or closed too: each issue is its own alias
export function pullsQuery(numbers: readonly number[]): string {
  const parts = numbers.map((n) => `i${n}:issue(number:${n}){closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{${CLOSED_PULL}}}}`);
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${parts.join(' ')}}}`;
}

// an issue that could not be read comes back null
export type PullsRead = { repository: Record<string, { closedByPullRequestsReferences: GqlConnection<GqlPull> } | null> };

export function fromPulls(read: PullsRead): Pull[] {
  return Object.values(read.repository).flatMap((i) => (i ? i.closedByPullRequestsReferences.nodes.map(pull) : []));
}

export type RestRuns = { workflow_runs: RestRun[] };

export function fromRuns(body: RestRuns): Run[] {
  return body.workflow_runs.map((r) => ({
    id: r.id,
    workflow: r.name ?? 'workflow',
    branch: r.head_branch ?? '',
    sha: r.head_sha,
    event: r.event,
    state: checkRunState(r.status ?? 'queued', r.conclusion),
    url: r.html_url,
    actor: r.actor?.login ?? 'ghost',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

type RestJob = {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  started_at: string | null;
  completed_at: string | null;
  steps?: { number: number; name: string; status: string; conclusion: string | null }[];
};

export type RestJobs = { jobs: RestJob[] };

export function fromJobs(body: RestJobs): Job[] {
  return body.jobs.map((j) => ({
    id: j.id,
    run: j.run_id,
    name: j.name,
    state: checkRunState(j.status, j.conclusion),
    url: j.html_url,
    steps: (j.steps ?? []).map((s): Step => ({ number: s.number, name: s.name, state: checkRunState(s.status, s.conclusion) })),
    ...(j.started_at ? { startedAt: j.started_at } : {}),
    ...(j.completed_at ? { completedAt: j.completed_at } : {}),
  }));
}

type RestRelease = {
  id: number;
  tag_name: string;
  name: string | null;
  html_url: string;
  draft: boolean;
  prerelease: boolean;
  author: { login: string; type?: string } | null;
  published_at: string | null;
};

export function fromReleases(body: RestRelease[]): Release[] {
  return body.map((r) => ({
    id: r.id,
    tag: r.tag_name,
    name: r.name || r.tag_name,
    url: r.html_url,
    draft: r.draft,
    prerelease: r.prerelease,
    author: r.author ? { login: r.author.login, bot: r.author.type === 'Bot' } : { login: 'ghost', bot: false },
    ...(r.published_at ? { publishedAt: r.published_at } : {}),
  }));
}

export type RestReleases = RestRelease[];
