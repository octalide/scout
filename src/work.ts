import { isDone, isPassing, verdictOf } from './checks.ts';
import type { Check, Forge, Issue, Job, Pull, RepoName, ScoutEvent, Verdict, WorkItem } from './types.ts';

// the branch conventions an issue's work goes on: feat/12, fix/12, or any prefix ending in the number
export function branchFor(issue: number, branch: string): boolean {
  return new RegExp(`(^|[/-])${issue}$`).test(branch);
}

// the issue a branch names, by the same convention
export function issueOfBranch(branch: string): number | undefined {
  const m = /(?:^|[/-])(\d+)$/.exec(branch);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

// the pr that carries an issue's work: one that closes it, else one on its branch; an open one over a finished one
export function pullFor(issue: number, pulls: readonly Pull[]): Pull | undefined {
  const mine = pulls.filter((p) => p.closes.includes(issue) || branchFor(issue, p.head));
  return mine.find((p) => p.state === 'open') ?? mine.find((p) => p.state === 'merged') ?? mine[0];
}

// an agent loop as scout sees it; the main loop has no id
export type Loop = { id?: string; name?: string; description: string; status: string; label?: string };

// a working directory some loop runs in, and what git says it is on
export type Seat = { cwd: string; repo?: RepoName; branch?: string; loop: Loop };

// a closed issue's row stays this long, so its close is seen before it goes
export const LINGER_MS = 10 * 60_000;

const LIVE: ReadonlySet<string> = new Set(['pending', 'running', 'waiting', 'idle']);

export const isLive = (l: Loop): boolean => l.id === undefined || LIVE.has(l.status);

const same = (a: WorkItem, repo: RepoName, n: number) => a.repo === repo && a.number === n;

// the issue a seat is on, when its branch names one
export function seatIssue(s: Seat): { repo: RepoName; number: number } | undefined {
  const n = s.repo && s.branch ? issueOfBranch(s.branch) : undefined;
  return n !== undefined && s.repo ? { repo: s.repo, number: n } : undefined;
}

// the work set after a look at where the loops sit and what the forge says: a live loop on an issue's branch adds it,
// unless the forge already knows it closed; an issue closed longer than the linger goes
export function reconcile(items: readonly WorkItem[], seats: readonly Seat[], forges: ReadonlyMap<RepoName, Forge>, now: number): WorkItem[] {
  const issueOf = (repo: RepoName, n: number) => forges.get(repo)?.issues.find((i) => i.number === n);
  const out = items.filter((w) => {
    const i = issueOf(w.repo, w.number);
    return !(i?.state === 'closed' && now - Date.parse(i.closedAt ?? i.updatedAt) > LINGER_MS);
  });
  for (const s of seats) {
    if (!isLive(s.loop)) continue;
    const at = seatIssue(s);
    if (!at || out.some((w) => same(w, at.repo, at.number))) continue;
    if (issueOf(at.repo, at.number)?.state === 'closed') continue;
    out.push({ repo: at.repo, number: at.number, source: 'branch', addedAt: now });
  }
  return out;
}

// one work item joined with the forge, the loops on it and its latest event
export type WorkRow = {
  item: WorkItem;
  title: string;
  issue?: Issue;
  pull?: Pull;
  verdict: Verdict;
  checks: Check[];
  // jobs of the pr head's runs that are running or failed, with their current step
  jobs: Job[];
  loops: Loop[];
  branch?: string;
  last?: ScoutEvent;
};

// whether an event is about a work item: its issue, or its pr
export function eventFor(item: WorkItem, pull: Pull | undefined, e: ScoutEvent): boolean {
  if (e.repo !== item.repo) return false;
  return e.issue === item.number || (pull !== undefined && e.pr === pull.number);
}

export function rowsOf(items: readonly WorkItem[], forges: ReadonlyMap<RepoName, Forge>, seats: readonly Seat[], feed: readonly ScoutEvent[]): WorkRow[] {
  return items.map((item) => {
    const f = forges.get(item.repo);
    const issue = f?.issues.find((i) => i.number === item.number);
    const pull = f ? pullFor(item.number, f.pulls) : undefined;
    const checks = pull?.state === 'open' ? pull.checks : [];
    const runs = new Set(checks.map((c) => c.run).filter((r): r is number => r !== undefined));
    const jobs = (f?.runs ?? []).filter((r) => runs.has(r.id)).flatMap((r) => r.jobs ?? []).filter((j) => !isDone(j.state) || !isPassing(j.state));
    const on = seats.filter((s) => isLive(s.loop) && s.repo === item.repo && s.branch !== undefined && (branchFor(item.number, s.branch) || s.branch === pull?.head));
    const last = [...feed].reverse().find((e) => eventFor(item, pull, e));
    const branch = pull?.head ?? on.find((s) => s.branch)?.branch;
    return {
      item,
      title: issue?.title ?? `${item.repo}#${item.number}`,
      ...(issue ? { issue } : {}),
      ...(pull ? { pull } : {}),
      verdict: verdictOf(checks),
      checks,
      jobs,
      loops: on.map((s) => s.loop),
      ...(branch ? { branch } : {}),
      ...(last ? { last } : {}),
    };
  });
}

// the repositories worth polling: those of the work, the subscriptions and the session's own checkout
export function reposOf(items: readonly WorkItem[], subscribed: readonly RepoName[], seats: readonly Seat[]): RepoName[] {
  const out = new Set<RepoName>();
  for (const w of items) out.add(w.repo);
  for (const r of subscribed) out.add(r);
  for (const s of seats) if (s.repo && isLive(s.loop)) out.add(s.repo);
  return [...out].sort();
}
