import { isDone, isPassing, verdictOf } from './checks.ts';
import { fromJobs, type RestJobs } from './forge.ts';
import { checkSummary, eventLine, issueLine, jobLine, pullLine, runLine, subscriptionLine, workLine } from './format.ts';
import type { GitHub } from './github.ts';
import { trimLog } from './log.ts';
import { isRepoName, itemKey } from './repo.ts';
import { parseScope } from './scope.ts';
import type { CiFilter, Forge, RepoName, ScoutEvent, Subscription, Until, WorkItem } from './types.ts';
import { endedBy } from './watch.ts';
import { pullFor, type WorkRow } from './work.ts';

// what a tool reaches: the session's state and forges through the mod, plain functions here so tests can stand in
export type ToolEnv = {
  now: () => number;
  gh: GitHub;
  // the repository of the main loop's checkout, the default for a call that names none
  home: () => RepoName | undefined;
  work: () => Promise<WorkItem[]>;
  setWork: (change: (w: WorkItem[]) => WorkItem[]) => Promise<void>;
  subscriptions: () => Promise<Subscription[]>;
  setSubscriptions: (change: (s: Subscription[]) => Subscription[]) => Promise<void>;
  // the repository's forge, polled now when scout holds none yet or fresh is asked
  forge: (repo: RepoName, fresh?: boolean) => Promise<Forge>;
  rows: () => Promise<WorkRow[]>;
  feed: () => Promise<ScoutEvent[]>;
  id: () => string;
};

// one tool the model calls as mcp__scout__<name>; agent is the calling loop, undefined for the main loop
export type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (env: ToolEnv, input: Record<string, unknown>, agent: string | undefined) => Promise<string>;
};

const repoProp = { type: 'string', description: 'owner/name; defaults to the repository of the session\'s checkout' };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : typeof v === 'string' && /^#?\d+$/.test(v.trim()) ? Number(v.trim().replace('#', '')) : undefined);
const ints = (v: unknown): number[] => (Array.isArray(v) ? v.map(int).filter((n): n is number => n !== undefined) : int(v) !== undefined ? [int(v)!] : []);

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(what);
  return v;
}

function repoOf(env: ToolEnv, given: unknown): RepoName {
  if (isRepoName(given)) return given;
  if (given !== undefined && given !== '') throw new Error(`repo ${String(given)} is not owner/name`);
  return need(env.home(), 'this session is not in a github checkout: pass repo as owner/name');
}

const CI: readonly CiFilter[] = ['settled', 'failures', 'all', 'none'];

function untilOf(v: unknown): Until | undefined {
  const t = str(v);
  if (t === undefined) return undefined;
  if (t === 'settled' || t === 'merged' || t === 'closed') return t;
  if (!Number.isNaN(Date.parse(t))) return { at: new Date(Date.parse(t)).toISOString() };
  throw new Error('until is settled, merged, closed or an ISO time');
}

// what a pr wait would hear at once if it had subscribed earlier: the verdict of the head it names, already settled
function settledNow(s: Subscription, forge: Forge): string | undefined {
  if (s.scope.kind !== 'pr' || s.until !== 'settled') return undefined;
  const n = s.scope.number;
  const p = forge.pulls.find((x) => x.number === n && x.state === 'open');
  if (!p || (s.sha && !p.sha.startsWith(s.sha))) return undefined;
  const v = verdictOf(p.checks);
  return v === 'success' || v === 'failure' ? `pr #${p.number} @${p.sha.slice(0, 7)} already settled ${v}: ${checkSummary(p.checks)}` : undefined;
}

const track: Tool = {
  name: 'track',
  description:
    'Add issues to this session\'s work, or remove them. Work shows in the scout pane with its PR, CI and the agents on it. An issue joins on its own when the session or one of its agents sits on a branch that names it (feat/12, fix/12), and leaves a while after it closes, so track is for work before a branch exists or with none, and remove for work dropped.',
  inputSchema: {
    type: 'object',
    properties: {
      issues: { type: 'array', items: { type: 'number' }, description: 'issue numbers' },
      repo: repoProp,
      note: { type: 'string', description: 'one line shown with the work' },
      remove: { type: 'boolean', description: 'remove these issues instead of adding them' },
    },
    required: ['issues'],
  },
  async run(env, input) {
    const repo = repoOf(env, input.repo);
    const numbers = ints(input.issues);
    if (!numbers.length) throw new Error('issues must list issue numbers');
    const note = str(input.note);
    if (input.remove === true) {
      await env.setWork((w) => w.filter((x) => !(x.repo === repo && numbers.includes(x.number))));
      return `untracked ${numbers.map((n) => itemKey(repo, n)).join(' ')}`;
    }
    const forge = await env.forge(repo, true);
    const closed = numbers.filter((n) => forge.issues.find((i) => i.number === n)?.state === 'closed');
    const open = numbers.filter((n) => !closed.includes(n));
    await env.setWork((w) => [
      ...w.map((x) => (x.repo === repo && open.includes(x.number) && note !== undefined ? { ...x, note } : x)),
      ...open.filter((n) => !w.some((x) => x.repo === repo && x.number === n)).map((n): WorkItem => ({ repo, number: n, source: 'track', ...(note ? { note } : {}), addedAt: env.now() })),
    ]);
    return [open.length ? `tracking ${open.map((n) => itemKey(repo, n)).join(' ')}` : '', closed.length ? `not tracked, already closed: ${closed.map((n) => itemKey(repo, n)).join(' ')}` : ''].filter(Boolean).join('\n');
  },
};

const watch: Tool = {
  name: 'watch',
  description:
    'Subscribe to repository events, delivered to you as they happen instead of polling. scope is repo, issue <n>, pr <n>, branch <name>, run <id>, tag <glob> or release. ci is settled (every verdict), failures (default), all or none. until settled, merged, closed or an ISO time removes it once reached. An event rides your next tool call; once you end your turn it arrives as a message that resumes you. To wait for CI on your PR: scope "pr <n>", until "settled", sha the head you pushed, then end your turn; never sleep or poll. unsubscribe takes the id, list shows the session\'s.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'list'] },
      scope: { type: 'string', description: 'repo (default), issue <n>, pr <n>, branch <name>, run <id>, tag <glob>, release' },
      repo: repoProp,
      ci: { type: 'string', enum: CI },
      tags: { type: 'array', items: { type: 'string' }, description: 'item events to take: opened, closed, reopened, merged, ready, draft, comment, review, pushed, edited, labeled, published, prerelease' },
      bots: { type: 'boolean', description: 'take events from bot accounts too' },
      until: { type: 'string', description: 'settled, merged, closed or an ISO time' },
      sha: { type: 'string', description: 'pr scope: the head you pushed, so a verdict on another head is not taken for yours' },
      id: { type: 'string', description: 'unsubscribe: the subscription id' },
    },
    required: ['action'],
  },
  async run(env, input, agent) {
    const now = env.now();
    const action = str(input.action);
    if (action === 'list') {
      const subs = await env.subscriptions();
      return subs.length ? subs.map((s) => subscriptionLine(s, now)).join('\n') : 'no subscriptions';
    }
    if (action === 'unsubscribe') {
      const id = need(str(input.id), 'unsubscribe takes the subscription id');
      let found = false;
      await env.setSubscriptions((subs) => subs.filter((s) => (s.id === id ? ((found = true), false) : true)));
      return found ? `unsubscribed ${id}` : `no subscription ${id}`;
    }
    if (action !== 'subscribe') throw new Error('action is subscribe, unsubscribe or list');
    const repo = repoOf(env, input.repo);
    const scope = parseScope(str(input.scope));
    const ci = (str(input.ci) ?? 'failures') as CiFilter;
    if (!CI.includes(ci)) throw new Error(`ci is ${CI.join(', ')}`);
    const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : undefined;
    const until = untilOf(input.until);
    const sha = str(input.sha);
    const s: Subscription = { id: env.id(), repo, scope, ci, ...(tags ? { tags } : {}), bots: input.bots === true, ...(until ? { until } : {}), ...(sha ? { sha } : {}), ...(agent ? { agent } : {}), createdAt: now };
    const forge = await env.forge(repo);
    const over = settledNow(s, forge) ?? endedBy(s, forge);
    if (over) return `not subscribed, nothing left to wait for: ${over}`;
    await env.setSubscriptions((subs) => [...subs, s]);
    return `subscribed ${s.id}: ${subscriptionLine(s, now)}`;
  },
};

const VIEWS = ['work', 'issue', 'pr', 'issues', 'prs', 'runs', 'events', 'rates'] as const;

const view: Tool = {
  name: 'view',
  description:
    'Read GitHub state through scout: work (this session\'s issues with their PRs, CI, running jobs and the agents on them), issue <number> (body and latest comments), pr <number> (checks and live jobs), issues and prs (open, in one repository), runs (recent workflow runs), events (the latest events scout saw), rates (api quota).',
  inputSchema: {
    type: 'object',
    properties: {
      what: { type: 'string', enum: VIEWS },
      number: { type: 'number', description: 'issue or pr number' },
      repo: repoProp,
    },
    required: ['what'],
  },
  async run(env, input) {
    const now = env.now();
    const what = str(input.what);
    switch (what) {
      case 'work': {
        const rows = await env.rows();
        return rows.length ? rows.map((r) => workLine(r, now)).join('\n') : 'no work: sit an agent on a feat/<n> or fix/<n> branch, or track an issue';
      }
      case 'events': {
        const feed = await env.feed();
        return feed.length ? feed.slice(-40).map((e) => eventLine(e, now)).join('\n') : 'no events yet';
      }
      case 'rates':
        return Object.entries(env.gh.rates).map(([pool, r]) => `${pool}: ${r.remaining}/${r.limit}, resets in ${Math.max(0, Math.round((r.resetAt - now) / 60_000))}m`).join('\n') || 'no requests yet';
    }
    const repo = repoOf(env, input.repo);
    const forge = await env.forge(repo);
    switch (what) {
      case 'issues':
        return forge.issues.filter((i) => i.state === 'open').map(issueLine).join('\n') || 'no open issues';
      case 'prs':
        return forge.pulls.filter((p) => p.state === 'open').map(pullLine).join('\n') || 'no open prs';
      case 'runs':
        return forge.runs.slice(0, 15).map((r) => [runLine(r, now), ...(r.jobs ?? []).filter((j) => !isDone(j.state) || !isPassing(j.state)).map((j) => `  ${jobLine(j)}`)].join('\n')).join('\n') || 'no runs';
      case 'issue': {
        const n = need(int(input.number), 'issue takes a number');
        const i = await env.gh.get<{ title: string; state: string; body: string | null; html_url: string; user: { login: string } | null; labels: { name: string }[]; pull_request?: unknown }>(`repos/${repo}/issues/${n}`);
        const comments = await env.gh.get<{ user: { login: string } | null; created_at: string; body: string }[]>(`repos/${repo}/issues/${n}/comments?per_page=100`);
        const pull = pullFor(n, forge.pulls);
        return [
          `${itemKey(repo, n)} [${i.state}] ${i.title} · by ${i.user?.login ?? 'ghost'}${i.labels.length ? ` · [${i.labels.map((l) => l.name).join(', ')}]` : ''}`,
          i.html_url,
          ...(pull && !i.pull_request ? [`pr: ${pullLine(pull)}`] : []),
          '',
          (i.body ?? '').trim() || '(no body)',
          ...comments.slice(-10).flatMap((c) => ['', `— ${c.user?.login ?? 'ghost'} · ${c.created_at}`, c.body.trim()]),
          ...(comments.length > 10 ? [`\n(${comments.length - 10} earlier comments not shown)`] : []),
        ].join('\n');
      }
      case 'pr': {
        const n = need(int(input.number), 'pr takes a number');
        const p = forge.pulls.find((x) => x.number === n);
        if (!p) throw new Error(`pr #${n} is not among ${repo}'s recent prs`);
        const runIds = [...new Set(p.checks.map((c) => c.run).filter((r): r is number => r !== undefined))];
        const jobs = [];
        for (const id of runIds) jobs.push(...fromJobs(await env.gh.get<RestJobs>(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`)));
        return [pullLine(p), p.url, ...jobs.map((j) => `  ${jobLine(j)}`)].join('\n');
      }
      default:
        throw new Error(`what is one of ${VIEWS.join(', ')}`);
    }
  },
};

const log: Tool = {
  name: 'log',
  description: 'A CI job\'s log, trimmed to its errors and what led up to them by default, or to a grep or a tail. Give job (an id from view pr or view runs), or run to read every failed job of that run.',
  inputSchema: {
    type: 'object',
    properties: {
      job: { type: 'number' },
      run: { type: 'number' },
      repo: repoProp,
      grep: { type: 'string', description: 'a regular expression, case ignored' },
      tail: { type: 'number', description: 'last lines to keep' },
    },
  },
  async run(env, input) {
    const repo = repoOf(env, input.repo);
    const opts = { ...(str(input.grep) ? { grep: str(input.grep)! } : {}), ...(int(input.tail) ? { tail: int(input.tail)! } : {}), errors: !str(input.grep) && !int(input.tail) };
    const job = int(input.job);
    if (job !== undefined) return trimLog(await env.gh.redirected(`repos/${repo}/actions/jobs/${job}/logs`), opts);
    const run = need(int(input.run), 'log takes job or run');
    const jobs = fromJobs(await env.gh.get<RestJobs>(`repos/${repo}/actions/runs/${run}/jobs?per_page=100`)).filter((j) => isDone(j.state) && !isPassing(j.state) && j.state !== 'cancelled');
    if (!jobs.length) return `run ${run} has no failed jobs`;
    const out: string[] = [];
    for (const j of jobs) out.push(`== ${jobLine(j)}`, trimLog(await env.gh.redirected(`repos/${repo}/actions/jobs/${j.id}/logs`), opts));
    return out.join('\n');
  },
};

export const TOOLS: readonly Tool[] = [track, watch, view, log];

