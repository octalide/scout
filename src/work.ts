import { isRepoName } from './repo.ts';
import type { Pull, RepoName } from './types.ts';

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
export type Loop = { id?: string; name?: string; description: string; status: string; label?: string; parentId?: string };

// the main loop's key wherever loops are keyed by agent id
export const MAIN = 'main';

export const loopKey = (l: Loop): string => l.id ?? MAIN;

// a working directory some loop runs in, and what git says it is on
export type Seat = { cwd: string; repo?: RepoName; branch?: string; loop: Loop };

const LIVE: ReadonlySet<string> = new Set(['pending', 'running', 'waiting', 'idle']);

export const isLiveStatus = (status: string): boolean => LIVE.has(status);

export const isLive = (l: Loop): boolean => l.id === undefined || isLiveStatus(l.status);

const REF = /(?:^|[^\w./-])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g;

// the issues a text names: owner/repo#12, or #12 in the repository given
export function refsIn(text: string, repo: RepoName | undefined): { repo: RepoName; number: number }[] {
  const out: { repo: RepoName; number: number }[] = [];
  for (const m of text.matchAll(REF)) {
    const r = (m[1] ?? repo) as RepoName | undefined;
    const n = Number(m[2]);
    if (r && isRepoName(r) && n > 0 && !out.some((x) => x.repo === r && x.number === n)) out.push({ repo: r, number: n });
  }
  return out;
}

type Ref = { repo: RepoName; number: number };

// the issues an agent's name or description names, as yet unchecked: some may be prs or numbers that never were
export function namedRefs(s: Seat): Ref[] {
  return s.loop.id === undefined ? [] : refsIn(`${s.loop.name ?? ''} ${s.loop.description}`, s.repo);
}

// the issues a seat works on: the one its branch names, and those its agent's name or description names that the
// forge knows as issues. naming is the spawning loop's choice; an agent named for no issue is attributed by its branch
export function seatIssues(s: Seat, isIssue: (r: Ref) => boolean): Ref[] {
  const n = s.repo && s.branch ? issueOfBranch(s.branch) : undefined;
  const out: Ref[] = n !== undefined && s.repo ? [{ repo: s.repo, number: n }] : [];
  for (const r of namedRefs(s)) if (isIssue(r) && !out.some((x) => x.repo === r.repo && x.number === r.number)) out.push(r);
  return out;
}
