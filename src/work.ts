import { isRepoName, reposNamed } from './repo.ts';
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

// a working directory some loop runs in, and what git says it is on. inherited: a subagent in the directory of the loop
// that spawned it or of the session, so its branch is theirs and says nothing of its own work
export type Seat = { cwd: string; repo?: RepoName; branch?: string; loop: Loop; inherited?: true };

// the seats with each subagent that sits where its parent (main when none) or the session sits marked inherited. a mark
// holds while the agent's directory does, so a parent that moves on later does not hand its old branch to the agent
export function markInherited(seats: readonly Seat[], before: readonly Seat[] = []): Seat[] {
  const main = seats.find((s) => s.loop.id === undefined);
  return seats.map((s) => {
    if (s.loop.id === undefined) return s;
    const was = before.find((x) => x.loop.id === s.loop.id && x.cwd === s.cwd);
    const parent = s.loop.parentId !== undefined ? seats.find((x) => x.loop.id === s.loop.parentId) : main;
    const inherited = was ? was.inherited === true : s.cwd === parent?.cwd || s.cwd === main?.cwd;
    if (inherited) return { ...s, inherited: true as const };
    const { inherited: _, ...rest } = s;
    return rest;
  });
}

const LIVE: ReadonlySet<string> = new Set(['pending', 'running', 'waiting', 'idle']);

export const isLiveStatus = (status: string): boolean => LIVE.has(status);

export const isLive = (l: Loop): boolean => l.id === undefined || isLiveStatus(l.status);

const REF = /(?:^|[^\w./-])(?:([\w.-]+(?:\/[\w.-]+)?))?#(\d+)\b/g;

// the issues a text names: owner/repo#12, repo#12 for the one repository known by that name, or #12 in the repository
// given. a name known as none or several names nothing
export function refsIn(text: string, repo: RepoName | undefined, known: readonly RepoName[]): { repo: RepoName; number: number }[] {
  const out: { repo: RepoName; number: number }[] = [];
  for (const m of text.matchAll(REF)) {
    const found = m[1] === undefined ? (repo ? [repo] : []) : reposNamed(m[1], repo ? [repo, ...known] : known);
    const r = found.length === 1 ? found[0] : undefined;
    const n = Number(m[2]);
    if (r && isRepoName(r) && n > 0 && !out.some((x) => x.repo === r && x.number === n)) out.push({ repo: r, number: n });
  }
  return out;
}

type Ref = { repo: RepoName; number: number };

// the issues an agent's name or description names, as yet unchecked: some may be prs or numbers that never were
export function namedRefs(s: Seat, known: readonly RepoName[]): Ref[] {
  return s.loop.id === undefined ? [] : refsIn(`${s.loop.name ?? ''} ${s.loop.description}`, s.repo, known);
}

// the issue a seat's own branch names: none for a seat that inherited its directory
export function branchIssue(s: Seat): Ref | undefined {
  const n = s.repo && s.branch && !s.inherited ? issueOfBranch(s.branch) : undefined;
  return n !== undefined && s.repo ? { repo: s.repo, number: n } : undefined;
}

const SHORT_REF = /(?:^|[^\w./-])(?:[\w.-]+\/)?([\w.-]+)?#(\d+)\b/g;

// the references a text makes, each as repo name and number whatever its owner: owner/repo#12, repo#12, or #12 in the
// repository given. two texts that name one issue share a key however each spells it
export function refKeys(text: string, repo: RepoName | undefined): Set<string> {
  const out = new Set<string>();
  const home = repo?.split('/')[1];
  for (const m of text.matchAll(SHORT_REF)) {
    const name = m[1] ?? home;
    if (name && Number(m[2]) > 0) out.add(`${name.toLowerCase()}#${Number(m[2])}`);
  }
  return out;
}

const STOP: ReadonlySet<string> = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'onto', 'then', 'that', 'this', 'its', 'are', 'was', 'not', 'but', 'all', 'any', 'per', 'via', 'also', 'out', 'off', 'new']);

// the words of a text that say what work it is: references, short words, bare numbers and common words left out, a
// version kept whole
export function workWords(text: string): Set<string> {
  const bare = text.replace(SHORT_REF, ' ').toLowerCase();
  return new Set((bare.match(/[a-z0-9_]+(?:\.[a-z0-9_]+)*/g) ?? []).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOP.has(w)));
}

// the least share of a text's words another must hold, and the fewest words in common, for both to name the same work
const SHARE = 0.6;
const SHARED_MIN = 2;

const isVersion = (w: string): boolean => /\d/.test(w) && w.includes('.');

// whether a text holds the work another names: most of the other's words, and the same version where both name one
export function covers(text: string, of: string): boolean {
  const x = workWords(text);
  const y = workWords(of);
  const vx = [...x].filter(isVersion);
  const vy = [...y].filter(isVersion);
  if (vx.length && vy.length && !vy.some((v) => x.has(v))) return false;
  let n = 0;
  for (const w of y) if (x.has(w)) n++;
  return n >= SHARED_MIN && n / y.size >= SHARE;
}

// whether two texts name the same work: one holds most of the other's words
export const sameWork = (a: string, b: string): boolean => workWords(a).size >= workWords(b).size ? covers(a, b) : covers(b, a);
