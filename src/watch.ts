import type { Forge, ScoutEvent, Subscription } from './types.ts';

// the item tags a subscription takes when it names none: what someone acts on, not housekeeping
export const DEFAULT_TAGS: Record<Subscription['scope']['kind'], readonly string[]> = {
  repo: ['opened', 'closed', 'reopened', 'merged', 'ready', 'comment', 'review', 'published'],
  issue: ['opened', 'closed', 'reopened', 'comment', 'edited', 'labeled'],
  pr: ['opened', 'closed', 'reopened', 'merged', 'ready', 'draft', 'comment', 'review', 'pushed', 'edited'],
  release: ['published', 'prerelease'],
  tag: ['published', 'prerelease'],
  branch: [],
  run: [],
};

export function globMatch(glob: string, text: string): boolean {
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return re.test(text);
}

function inScope(e: ScoutEvent, s: Subscription): boolean {
  if (s.repo !== e.repo) return false;
  const scope = s.scope;
  switch (scope.kind) {
    case 'repo':
      return true;
    case 'release':
      return e.kind === 'release';
    case 'issue':
      return e.issue === scope.number;
    case 'pr':
      return e.pr === scope.number;
    case 'branch':
      return e.kind === 'ci' && e.branch === scope.name && e.tag === undefined;
    case 'run':
      return e.run === scope.id;
    case 'tag':
      return e.tag !== undefined && globMatch(scope.glob, e.tag);
  }
}

// lasting: the branches whose failed runs a whole-repository subscription hears, the default branch among them
function ciTaken(e: ScoutEvent, s: Subscription, lasting: ReadonlySet<string>): boolean {
  if (s.ci === 'none') return false;
  const verdict = e.tags.includes('settled');
  const stalled = e.tags.includes('stalled');
  const failed = e.tags.includes('failure') || e.tags.includes('cancelled');
  const run = e.tags.includes('completed');
  // a subscription that ends once settled takes what settles it, whatever its filter would hold back
  if (s.until === 'settled' && (verdict || run)) return true;
  if (s.ci === 'all') return true;
  if (verdict) return s.ci === 'settled' || failed;
  if (stalled) return true;
  if (!run) return false;
  const kind = s.scope.kind;
  if (kind === 'run' || kind === 'branch' || kind === 'tag') return s.ci === 'settled' || failed;
  // on a whole repository, runs on pr heads speak through the pr's verdict; only lasting branches and tags report
  return (e.tag !== undefined || (e.branch !== undefined && lasting.has(e.branch))) && failed;
}

export function matches(e: ScoutEvent, s: Subscription, lasting: ReadonlySet<string> = new Set()): boolean {
  if (!inScope(e, s)) return false;
  // ci publishes almost every release, so a release is never held back as a bot's
  if (e.author?.bot && !s.bots && e.kind !== 'release') return false;
  if (e.kind === 'ci') {
    // ci on a head other than the one the subscriber named is not the verdict it waits on
    if (s.sha && e.sha && !e.sha.startsWith(s.sha)) return false;
    return ciTaken(e, s, lasting);
  }
  const tags = s.tags ?? DEFAULT_TAGS[s.scope.kind];
  return e.tags.some((t) => tags.includes(t));
}

// whether a subscription has run its course once this event reached it
export function retiredBy(e: ScoutEvent, s: Subscription): boolean {
  if (s.scope.kind === 'run' && e.tags.includes('completed')) return true;
  const ends = e.tags.includes('merged') || e.tags.includes('closed');
  if (s.scope.kind === 'pr' && ends && s.until !== undefined) return true;
  if (s.until === 'settled') return e.tags.includes('settled') || (e.tags.includes('completed') && s.scope.kind !== 'pr');
  if (s.until === 'merged') return e.tags.includes('merged');
  if (s.until === 'closed') return ends;
  return false;
}

export function expired(s: Subscription, now: number): boolean {
  return typeof s.until === 'object' && Date.parse(s.until.at) <= now;
}

// what the forge says already ended a subscription with an end, whatever event told it or failed to: its pr merged
// or closed, its issue closed, its run completed. what it says is told as one line, since the event may never come
export function endedBy(s: Subscription, forge: Forge | undefined): string | undefined {
  if (s.until === undefined || !forge) return undefined;
  const scope = s.scope;
  if (scope.kind === 'pr') {
    const p = forge.pulls.find((x) => x.number === scope.number);
    if (p && p.state !== 'open') return `pr #${p.number} is ${p.state}: ${p.title}`;
  }
  if (scope.kind === 'issue' && s.until === 'closed') {
    const i = forge.issues.find((x) => x.number === scope.number && x.state === 'closed');
    if (i) return `issue #${i.number} is closed: ${i.title}`;
  }
  if (scope.kind === 'run') {
    const r = forge.runs.find((x) => x.id === scope.id && x.state !== 'running' && x.state !== 'queued');
    if (r) return `run ${r.id} ${r.workflow} completed ${r.state}`;
  }
  return undefined;
}

// whether a subscription waits on something that ends: it has an until, or names one pr, issue, run or tag. a whole
// repository, its releases, a branch or a tag glob is a follow no event finishes
export function bounded(s: Subscription): boolean {
  if (s.until !== undefined) return true;
  const sc = s.scope;
  return sc.kind === 'pr' || sc.kind === 'issue' || sc.kind === 'run' || (sc.kind === 'tag' && !/[*?]/.test(sc.glob));
}

// the subscriptions whose agent nothing should deliver to any more. a stopped (killed) agent, or one the engine no longer
// lists, loses them all. one that ended its turn (completed, failed) keeps what it waits on, since a message resumes
// it under the same id and that is how an agent waits on ci, and loses its open follows, which would resume a finished
// agent at every event. statuses: agent id -> status, for every agent the engine lists
export function unreachable(subs: readonly Subscription[], statuses: ReadonlyMap<string, string>): Subscription[] {
  return subs.filter((s) => {
    if (s.agent === undefined) return false;
    const status = statuses.get(s.agent) ?? 'killed';
    return status === 'killed' || ((status === 'completed' || status === 'failed') && !bounded(s));
  });
}
