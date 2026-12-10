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
export type Loop = { id?: string; name?: string; description: string; status: string; label?: string };

// a working directory some loop runs in, and what git says it is on
export type Seat = { cwd: string; repo?: RepoName; branch?: string; loop: Loop };

const LIVE: ReadonlySet<string> = new Set(['pending', 'running', 'waiting', 'idle']);

export const isLive = (l: Loop): boolean => l.id === undefined || LIVE.has(l.status);

// the issue a seat is on, when its branch names one
export function seatIssue(s: Seat): { repo: RepoName; number: number } | undefined {
  const n = s.repo && s.branch ? issueOfBranch(s.branch) : undefined;
  return n !== undefined && s.repo ? { repo: s.repo, number: n } : undefined;
}
