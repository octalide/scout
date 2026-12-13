import { isDone, isPassing, verdictOf } from './checks.ts';
import { fromJobs, type RestJobs } from './forge.ts';
import { checkSummary, entryLine, eventLine, issueLine, jobLine, pullLine, queueText, runLine, spendLines, subscriptionLine } from './format.ts';
import type { GitHub } from './github.ts';
import { trimLog } from './log.ts';
import { assign, type EntryRow, entryName, findEntry, heldLabel, revertKey, nextId, parseCondition, parseIssue, type Place, place, resolveRepo, sessionRepos, stateOf } from './queue.ts';
import { itemKey, type Names, namesOf, refName } from './repo.ts';
import { parseScope } from './scope.ts';
import type { CiFilter, Entry, Forge, RepoName, ScoutEvent, Spends, Subscription, Until } from './types.ts';
import { endedBy } from './watch.ts';
import { isLiveStatus, pullFor } from './work.ts';

// what a tool reaches: the session's state and forges through the mod, plain functions here so tests can stand in
export type ToolEnv = {
  now: () => number;
  gh: GitHub;
  // the repository of the main loop's checkout, the default for a call that names none
  home: () => RepoName | undefined;
  queue: () => Promise<Entry[]>;
  setQueue: (change: (q: Entry[]) => Entry[]) => Promise<void>;
  subscriptions: () => Promise<Subscription[]>;
  setSubscriptions: (change: (s: Subscription[]) => Subscription[]) => Promise<void>;
  // the repository's forge, polled now when scout holds none yet or fresh is asked
  forge: (repo: RepoName, fresh?: boolean) => Promise<Forge>;
  rows: () => Promise<EntryRow[]>;
  feed: () => Promise<ScoutEvent[]>;
  id: () => string;
  // the session's agents, as the engine lists them
  agents: () => Promise<{ id: string; name?: string; status: string }[]>;
  // what the small model has spent, undefined when it is turned off
  spends: () => Promise<Spends | undefined>;
  // changes of the tracker's that a loop undid, so it does not make them again
  revert: (keys: readonly string[]) => Promise<void>;
};

// one tool the model calls as mcp__scout__<name>; agent is the calling loop, undefined for the main loop
// how the engine lists a tool: in the prompt's own tool list or behind ToolSearch, and what search and the model read
export type Placement = { isDeferred: boolean; isReadOnly?: true; searchHint: string; whenToUse: string };

export type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  placement: Placement;
  run: (env: ToolEnv, input: Record<string, unknown>, agent: string | undefined) => Promise<string>;
};

const repoProp = { type: 'string', description: 'owner/name, or a name the session knows; defaults to the repository of the session\'s checkout' };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : typeof v === 'string' && /^#?\d+$/.test(v.trim()) ? Number(v.trim().replace('#', '')) : undefined);
const ints = (v: unknown): number[] => (Array.isArray(v) ? v.map(int).filter((n): n is number => n !== undefined) : int(v) !== undefined ? [int(v)!] : []);

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(what);
  return v;
}

// every repository the session shows, those a name alone is read against and one view names
const known = async (env: ToolEnv): Promise<RepoName[]> => sessionRepos(await env.queue(), await env.subscriptions(), await env.feed(), env.home());

function repoOf(env: ToolEnv, given: unknown, repos: readonly RepoName[]): RepoName {
  const g = str(given);
  if (g !== undefined) return resolveRepo(g, repos);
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

const ACTIONS = ['add', 'move', 'remove', 'start', 'done', 'undo', 'clear'] as const;

// where a call places entries: end (default), top, or before or after an entry it names
function placeOf(text: string | undefined, queue: readonly Entry[], home: RepoName | undefined): Place {
  const t = (text ?? 'end').trim();
  if (t === 'end' || t === 'top') return { at: t };
  const m = /^(before|after)\s+(.+)$/.exec(t);
  if (!m) throw new Error('at is end, top, before <entry> or after <entry>');
  const ref = findEntry(queue, m[2]!, home);
  if (!ref) throw new Error(`no entry ${m[2]} to place ${m[1]}`);
  return { at: m[1] as 'before' | 'after', ref };
}

// the agent a start gives its entries to: the one named, by id or by a name one live agent holds, else the subagent
// calling. the main loop starting work itself gives it to no one
async function takerOf(env: ToolEnv, given: unknown, caller: string | undefined): Promise<string | undefined> {
  const t = str(given);
  if (t === undefined) return caller;
  const agents = await env.agents();
  if (agents.some((a) => a.id === t)) return t;
  const named = agents.filter((a) => a.name === t && isLiveStatus(a.status));
  if (named.length === 1) return named[0]!.id;
  throw new Error(named.length ? `${named.length} live agents are named ${t}: pass the id` : `no live agent ${t}`);
}

const queue: Tool = {
  name: 'queue',
  description:
    "The session's queue of work, which is also its timeline: issues and free-form steps in the order they are meant to happen, each stamped as it starts and finishes. The scout pane shows what finished last, what is under way and what is next. add takes items, each an issue (owner/repo#12, repo#12 for a repository the session knows, #12 or 12 in repo) or a step of free text, such as a release or a pin bump; a step's when completes it on its own: \"release [owner/repo] <tag glob>\" or \"merged [owner/repo]#<pr>\". An issue finishes when it closes, and comes back if it reopens. An issue starts on its own when a loop sits on its branch (feat/12, fix/12), or when a subagent's description (or name) names it (owner/repo#12, repo#12, or #12 in its repository), once scout sees it is an issue, and joins the queue if it is not in it. A step starts when a subagent's description names one of its references or its work. A subagent in its parent's directory is not placed by that branch. How work is split is yours to choose, and nothing needs an agent: work inline, or spawn agents as you like. Optionally, start with agent (an id or name) gives the entries to a subagent, and a subagent's own start takes them for itself; an agent holds what it was last given, and its row in the agent list shows that entry, its pr and ci. An agent given nothing is shown by the open issues and steps its description names, else its own branch. move places entries (at: end, top, before <entry>, after <entry>), start and done mark them, undo puts a started or done entry back to waiting, remove drops them, clear drops every done entry. Entries are named by id (q3) or by issue. Plan a run of work by adding it in order in one call.",
  placement: { isDeferred: false, searchHint: 'session queue plan timeline issues steps', whenToUse: 'Plan, reorder, start or finish the issues and steps of this session.' },
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS },
      items: { type: 'array', items: { type: 'string' }, description: 'add: issues or step texts; the rest: entry ids or issues' },
      repo: repoProp,
      at: { type: 'string', description: 'add and move: end (default), top, before <entry>, after <entry>' },
      when: { type: 'string', description: 'add, steps only: release [owner/repo] <tag glob>, or merged [owner/repo]#<pr>' },
      note: { type: 'string', description: 'add: one line shown with each entry' },
      agent: { type: 'string', description: "start, optional: the subagent taking the entries, by id or name; a subagent's own start takes them for itself" },
    },
    required: ['action'],
  },
  async run(env, input, caller) {
    const action = str(input.action) as (typeof ACTIONS)[number] | undefined;
    if (!action || !ACTIONS.includes(action)) throw new Error(`action is one of ${ACTIONS.join(', ')}`);
    const repos = await known(env);
    const home = str(input.repo) ? resolveRepo(str(input.repo)!, repos) : env.home();
    const items = Array.isArray(input.items) ? input.items.map((i) => String(i).trim()).filter(Boolean) : [];
    const now = env.now();
    let said = '';
    if (action === 'clear') {
      await env.setQueue((q) => {
        const gone = q.filter((e) => stateOf(e) === 'done').length;
        said = `cleared ${gone} done entr${gone === 1 ? 'y' : 'ies'}`;
        return q.filter((e) => stateOf(e) !== 'done');
      });
      return said;
    }
    if (!items.length) throw new Error(`${action} takes items`);
    if (action === 'add') {
      const when = str(input.when) ? parseCondition(str(input.when)!, home, repos) : undefined;
      const note = str(input.note);
      const issues = items.map((i) => (/^[\w./-]*#?\d+$/.test(i) ? parseIssue(i, home, repos) : undefined));
      const closed = new Set<string>();
      for (const i of issues) {
        if (!i) continue;
        const f = await env.forge(i.repo).catch(() => undefined);
        if (f?.issues.find((x) => x.number === i.number)?.state === 'closed') closed.add(itemKey(i.repo, i.number));
      }
      const names = namesOf(repos);
      await env.setQueue((q) => {
        const fresh: Entry[] = [];
        const skipped: string[] = [];
        let all = [...q];
        items.forEach((text, k) => {
          const issue = issues[k];
          if (issue && closed.has(itemKey(issue.repo, issue.number))) return void skipped.push(`${refName(names, issue.repo, issue.number)} is closed`);
          const held = issue ? all.find((e) => e.issue?.repo === issue.repo && e.issue.number === issue.number && stateOf(e) !== 'done') : undefined;
          if (held) return void skipped.push(`${entryName(held, names)} is already ${held.id}`);
          const e: Entry = { id: nextId(all), ...(issue ? { issue } : { text }), ...(when && !issue ? { when } : {}), ...(note ? { note } : {}), source: 'queue', addedAt: now };
          fresh.push(e);
          all = [...all, e];
        });
        said = [fresh.length ? `added ${fresh.map((e) => `${e.id} ${entryName(e, names)}`).join(', ')}` : 'added nothing', ...skipped].join('\n');
        return fresh.length ? place(q, fresh, placeOf(str(input.at), q, home)) : q;
      });
      return said;
    }
    const taker = action === 'start' ? await takerOf(env, input.agent, caller) : undefined;
    // a start under a parked or blocked label is deliberate: the entry is marked as answering to it, so it sticks
    const held = new Map<string, string>();
    if (action === 'start') {
      const q = await env.queue();
      for (const i of items) {
        const e = findEntry(q, i, home);
        if (!e?.issue) continue;
        const read = (await env.forge(e.issue.repo, true).catch(() => undefined))?.issues.find((x) => x.number === e.issue!.number);
        const label = heldLabel(read);
        if (label !== undefined) held.set(e.id, label);
      }
    }
    let undone: string[] = [];
    await env.setQueue((q) => {
      const named = items.map((i) => {
        const e = findEntry(q, i, home);
        if (!e) throw new Error(`no entry ${i}`);
        return e;
      });
      if (action === 'undo' || action === 'remove') undone = named.map(revertKey).filter((k): k is string => k !== undefined);
      const out = act(action, q, named, { now, taker, held, names: namesOf(repos), at: () => placeOf(str(input.at), q, home) });
      said = out.said;
      // a loop's own call on an entry settles it: the tracker's mark goes
      const ids = new Set(named.map((e) => e.id));
      return out.queue.map((e) => (ids.has(e.id) && e.inferred ? withoutMark(e) : e));
    });
    if (undone.length) await env.revert(undone);
    return said;
  },
};

// one queue action on the entries a call named, and what it says it did
function act(action: Exclude<(typeof ACTIONS)[number], 'add' | 'clear'>, q: Entry[], named: Entry[], o: { now: number; taker: string | undefined; held: ReadonlyMap<string, string>; names: Names; at: () => Place }): { queue: Entry[]; said: string } {
  const ids = new Set(named.map((e) => e.id));
  const list = named.map((e) => `${e.id} ${entryName(e, o.names)}`).join(', ');
  switch (action) {
    case 'move':
      return { queue: place(q, named, o.at()), said: `moved ${list}` };
    case 'remove':
      return { queue: q.filter((e) => !ids.has(e.id)), said: `removed ${list}` };
    case 'start': {
      const started = q.map((e) => {
        if (!ids.has(e.id)) return e;
        const label = o.held.get(e.id);
        const marked = label !== undefined ? { ...e, held: label } : e;
        return e.startedAt === undefined ? { ...marked, startedAt: o.now } : marked;
      });
      return { queue: o.taker ? assign(started, ids, o.taker) : started, said: `started ${list}${o.taker ? ` for agent ${o.taker}` : ''}` };
    }
    case 'done':
      return { queue: q.map((e) => (ids.has(e.id) && e.doneAt === undefined ? { ...e, startedAt: e.startedAt ?? o.now, doneAt: o.now, doneBy: 'marked' as const } : e)), said: `done ${list}` };
    case 'undo':
      return {
        queue: q.map((e) => {
          if (!ids.has(e.id)) return e;
          const { startedAt: _s, doneAt: _d, doneBy: _b, agents: _a, held: _h, ...rest } = e;
          return rest;
        }),
        said: `back to waiting: ${list}`,
      };
  }
}

function withoutMark(e: Entry): Entry {
  const { inferred: _, ...rest } = e;
  return rest;
}

const watch: Tool = {
  name: 'watch',
  description:
    'Subscribe to repository events, delivered to you as they happen instead of polling. Prefer it to gh for waiting on anything on GitHub. scope is repo, issue <n>, pr <n>, branch <name>, run <id>, tag <glob> or release. ci is settled (every verdict), failures (default), all or none. until settled, merged, closed or an ISO time removes it once reached. An event rides your next tool call; once you end your turn it arrives as a message that resumes you. To wait for CI on your PR: scope "pr <n>", until "settled", sha the head you pushed, then end your turn; never sleep or poll. unsubscribe takes the id, list shows the session\'s.',
  placement: { isDeferred: false, searchHint: 'github subscribe wait ci checks pr issue release events', whenToUse: 'Wait on CI, a PR, an issue or a release, or follow a repository, instead of polling gh.' },
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'list'] },
      scope: { type: 'string', description: 'repo (default), issue <n>, pr <n>, branch <name>, run <id>, tag <glob>, release' },
      repo: repoProp,
      ci: { type: 'string', enum: CI },
      tags: { type: 'array', items: { type: 'string' }, description: 'item events to take: opened, closed, reopened, merged, ready, draft, comment, review, pushed, edited, labeled, published, prerelease' },
      bots: { type: 'boolean', description: 'take events from bot accounts too; a release is taken either way' },
      until: { type: 'string', description: 'settled, merged, closed or an ISO time' },
      sha: { type: 'string', description: 'pr scope: the head you pushed, so a verdict on another head is not taken for yours' },
      id: { type: 'string', description: 'unsubscribe: the subscription id' },
    },
    required: ['action'],
  },
  async run(env, input, agent) {
    const now = env.now();
    const action = str(input.action);
    const repos = await known(env);
    if (action === 'list') {
      const subs = await env.subscriptions();
      const names = namesOf(repos);
      return subs.length ? subs.map((s) => subscriptionLine(s, now, names)).join('\n') : 'no subscriptions';
    }
    if (action === 'unsubscribe') {
      const id = need(str(input.id), 'unsubscribe takes the subscription id');
      let found = false;
      await env.setSubscriptions((subs) => subs.filter((s) => (s.id === id ? ((found = true), false) : true)));
      return found ? `unsubscribed ${id}` : `no subscription ${id}`;
    }
    if (action !== 'subscribe') throw new Error('action is subscribe, unsubscribe or list');
    const repo = repoOf(env, input.repo, repos);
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
    return `subscribed ${s.id}: ${subscriptionLine(s, now, namesOf(repos))}`;
  },
};

const VIEWS = ['queue', 'next', 'issue', 'pr', 'issues', 'prs', 'runs', 'events', 'rates'] as const;

const view: Tool = {
  name: 'view',
  description:
    'Read GitHub state through scout, which answers from its own conditional polls and costs no API quota when nothing moved. Prefer it to gh for reading: queue (this session\'s timeline: what finished, what is under way with its PR, CI, running jobs and agents, and what waits, in order), next (the first waiting entry), issue <number> (body and latest comments), pr <number> (checks and live jobs), issues and prs (open, in one repository), runs (recent workflow runs), events (the latest events scout saw), rates (api quota, and the tokens spent inferring what agents work on).',
  placement: { isDeferred: false, isReadOnly: true, searchHint: 'github issue pr checks runs jobs events rates', whenToUse: 'Read issues, PRs with their checks and running jobs, runs and events, instead of gh.' },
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
    const repos = await known(env);
    const names = namesOf(repos);
    switch (what) {
      case 'queue':
        return queueText(await env.rows(), now, names);
      case 'next': {
        const row = (await env.rows()).find((r) => r.state === 'queued');
        return row ? entryLine(row, now, names) : 'nothing waits in the queue';
      }
      case 'events': {
        const feed = await env.feed();
        return feed.length ? feed.slice(-40).map((e) => eventLine(e, now, names)).join('\n') : 'no events yet';
      }
      case 'rates': {
        const pools = Object.entries(env.gh.rates).map(([pool, r]) => `${pool}: ${r.remaining}/${r.limit}, resets in ${Math.max(0, Math.round((r.resetAt - now) / 60_000))}m`);
        return [...(pools.length ? pools : ['no requests yet']), ...spendLines(await env.spends())].join('\n');
      }
    }
    const repo = repoOf(env, input.repo, repos);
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
          `${refName(names, repo, n)} [${i.state}] ${i.title} · by ${i.user?.login ?? 'ghost'}${i.labels.length ? ` · [${i.labels.map((l) => l.name).join(', ')}]` : ''}`,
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
  description: 'A CI job\'s log, in place of gh run view --log, trimmed to its errors and what led up to them by default, or to a grep or a tail. Give job (an id from view pr or view runs), or run to read every failed job of that run.',
  placement: { isDeferred: true, isReadOnly: true, searchHint: 'github actions ci job log failure grep tail', whenToUse: 'Read a CI job log trimmed to its errors, or grep or tail it, instead of gh run view --log.' },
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
    const repo = repoOf(env, input.repo, await known(env));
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

export const TOOLS: readonly Tool[] = [queue, watch, view, log];

