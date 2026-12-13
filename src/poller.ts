import { isDone, verdictOf } from './checks.ts';
import { diffForge, emptyMemory } from './events.ts';
import { type Closed, type ClosedPage, closedIssuesPage, closedPageQuery, closedPullsPage, fromIssues, goneIssues, fromJobs, fromPulls, fromReleases, fromRuns, fromSnapshot, type IssuesRead, issuesQuery, type PullsRead, pullsQuery, type RestJobs, type RestReleases, type RestRuns, type PageOf, SNAPSHOT_QUERY, type Snapshot, type Tail } from './forge.ts';
import type { GitHub } from './github.ts';
import type { Forge, Issue, Pull, RepoName, Run, ScoutEvent } from './types.ts';
import { pullFor } from './work.ts';

export type PollResult = { forge: Forge; events: ScoutEvent[]; changed: boolean };

// a full read at least this often, so a check from outside actions that the probes cannot see still lands
const SNAPSHOT_MAX_AGE_MS = 10 * 60_000;
// jobs read per poll, newest runs first
const JOB_READS = 12;
const RUNS_PAGE = 30;
const RELEASES_PAGE = 10;
// issues one query reads by number
const ISSUE_BATCH = 50;
// how long a finished run counts as recent enough to read its jobs the first time it is seen
const RECENT_RUN_MS = 3600_000;
// how far before the last snapshot a closed list is paged back to, for the clocks of this host and github to differ
const SKEW_MS = 120_000;
// pages of a closed list read past the snapshot's in one poll, at most
const CLOSED_PAGES = 10;

// one repository's forge state. each poll asks three conditional probes, which cost nothing when unchanged, and reads
// the graphql snapshot only when one moved, a status check is pending, or the snapshot has aged out. pinned are the
// issues the session works on, held whether or not the snapshot's pages reach them
export class RepoPoller {
  readonly repo: RepoName;
  private readonly gh: GitHub;
  private readonly stallMs: number;
  // issue numbers github answered in place or not at all when asked where they moved, not asked again this load
  private readonly unmoved = new Set<number>();

  constructor(repo: RepoName, gh: GitHub, stallMs: number) {
    this.repo = repo;
    this.gh = gh;
    this.stallMs = stallMs;
  }

  // prev is what the last poll answered, kept across reloads, so the diff goes on from it
  async poll(prev: Forge | undefined, now: number, pinned: readonly number[] = [], force = false): Promise<PollResult> {
    const [owner, name] = this.repo.split('/') as [string, string];
    const items = await this.gh.conditional<unknown[]>(`repos/${this.repo}/issues?state=all&sort=updated&direction=desc&per_page=1`);
    const runsRead = await this.gh.conditional<RestRuns>(`repos/${this.repo}/actions/runs?per_page=${RUNS_PAGE}`);
    const releasesRead = await this.gh.conditional<RestReleases>(`repos/${this.repo}/releases?per_page=${RELEASES_PAGE}`);
    const statusPending = prev?.pulls.some((p) => p.state === 'open' && p.checks.some((c) => c.run === undefined && !isDone(c.state))) ?? false;
    const stale = now - (prev?.snapshotAt ?? 0) > SNAPSHOT_MAX_AGE_MS;
    let base = prev ? { defaultBranch: prev.defaultBranch, issues: prev.issues, pulls: prev.pulls } : undefined;
    let snapshotAt = prev?.snapshotAt ?? 0;
    let fresh = false;
    // a fresh conditional cache (a reload) reads every probe as changed, so the snapshot is read once more then
    if (!base || force || items.changed || runsRead.changed || statusPending || stale) {
      const read = fromSnapshot(await this.gh.graphql<Snapshot>(SNAPSHOT_QUERY, { owner, name }));
      // the closed lists hold only the latest few, so what closed or moved since the last snapshot is paged in
      const since = prev?.snapshotAt ? prev.snapshotAt - SKEW_MS : undefined;
      base = {
        defaultBranch: read.defaultBranch,
        issues: since === undefined ? read.issues : await this.closedSince('issues', closedIssuesPage, read.issues, read.tails.issues, since),
        pulls: since === undefined ? read.pulls : await this.closedSince('pulls', closedPullsPage, read.pulls, read.tails.pulls, since),
      };
      snapshotAt = now;
      fresh = true;
    }
    const { issues, moved } = await this.withPinned(base.issues, pinned, prev?.issues ?? [], prev?.moved ?? {});
    const pulls = await this.withPinnedPulls(base.pulls, pinned, prev?.pulls ?? [], fresh);
    const tags = { ...(prev?.tags ?? {}) };
    const runs = await this.withJobs(fromRuns(runsRead.body), prev?.runs ?? [], now);
    for (const r of runs) if (await this.isTag(r, tags)) r.tag = true;
    const releases = fromReleases(releasesRead.body).filter((r) => !r.draft);
    const draft: Forge = { repo: this.repo, defaultBranch: base.defaultBranch, issues, pulls, runs, releases, memory: prev?.memory ?? emptyMemory(), tags, ...(Object.keys(moved).length ? { moved } : {}), snapshotAt, polledAt: now };
    const { events, memory } = diffForge(prev, draft, draft.memory, { now, stallMs: this.stallMs });
    const forge = { ...draft, memory };
    return { forge, events, changed: !prev || stripTime(prev) !== stripTime(forge) };
  }

  // a closed list paged on, by updated, until its oldest item is older than since. an item already held is not added
  // twice, and a page that fails ends the paging with what was read
  private async closedSince<T extends { number: number }>(kind: Closed, pageOf: (read: ClosedPage) => PageOf<T>, items: readonly T[], tail: Tail, since: number): Promise<T[]> {
    const [owner, name] = this.repo.split('/') as [string, string];
    const out = [...items];
    const held = new Set(items.map((i) => i.number));
    for (let pages = 0; tail.cursor && tail.oldest && Date.parse(tail.oldest) > since && pages < CLOSED_PAGES; pages++) {
      const read = await this.gh.graphql<ClosedPage>(closedPageQuery(kind), { owner, name, after: tail.cursor }).catch(() => undefined);
      if (!read) break;
      const page = pageOf(read);
      for (const i of page.items) {
        if (held.has(i.number)) continue;
        held.add(i.number);
        out.push(i);
      }
      tail = page.tail;
    }
    return out;
  }

  // jobs with their steps for each run in flight, and once more for a run that just finished; the rest keep theirs
  private async withJobs(runs: Run[], before: readonly Run[], now: number): Promise<Run[]> {
    const was = new Map(before.map((r) => [r.id, r]));
    let reads = 0;
    const out: Run[] = [];
    for (const r of runs) {
      const old = was.get(r.id);
      const settled = old?.jobs !== undefined && isDone(r.state) && old.state === r.state;
      const wanted = !settled && (!isDone(r.state) || (old !== undefined && !isDone(old.state)) || (old === undefined && now - Date.parse(r.updatedAt) < RECENT_RUN_MS));
      if (wanted && reads < JOB_READS) {
        reads++;
        const read = await this.gh.conditional<RestJobs>(`repos/${this.repo}/actions/runs/${r.id}/jobs?per_page=100`).catch(() => undefined);
        out.push(read ? { ...r, jobs: fromJobs(read.body) } : withOld(r, old));
      } else out.push(withOld(r, old));
    }
    return out;
  }

  // the snapshot reads open issues to its first page and only the latest closed ones, so a pinned issue it misses is
  // read by number. a read that fails keeps what was known of its issues. one that does not resolve, and is no pr, is
  // asked where github redirects it, once: a transferred issue moves to its new reference
  private async withPinned(issues: readonly Issue[], pinned: readonly number[], before: readonly Issue[], movedBefore: Readonly<Record<number, Ref>>): Promise<{ issues: Issue[]; moved: Record<number, Ref> }> {
    const held = new Set(issues.map((i) => i.number));
    const missing = [...new Set(pinned)].filter((n) => !held.has(n));
    const [owner, name] = this.repo.split('/') as [string, string];
    const known = new Map(before.map((i) => [i.number, i]));
    const out = [...issues];
    const moved = { ...movedBefore };
    const gone: number[] = [];
    const unread = missing.filter((n) => moved[n] === undefined);
    for (let at = 0; at < unread.length; at += ISSUE_BATCH) {
      const batch = unread.slice(at, at + ISSUE_BATCH);
      const read = await this.gh.graphql<IssuesRead>(issuesQuery(batch), { owner, name }, { partial: true }).catch(() => undefined);
      if (read) {
        out.push(...fromIssues(read));
        gone.push(...Object.entries(goneIssues(read, batch)).flatMap(([n, why]) => (why === 'gone' ? [Number(n)] : [])));
      } else out.push(...batch.flatMap((n) => known.get(n) ?? []));
    }
    for (const n of gone) {
      if (this.unmoved.has(n)) continue;
      const to = movedTo(await this.gh.location(`repos/${this.repo}/issues/${n}`).catch(() => null));
      if (to && (to.repo !== this.repo || to.number !== n)) moved[n] = to;
      else if (to !== null) this.unmoved.add(n);
    }
    return { issues: out, moved };
  }

  // the snapshot reads only the latest closed prs, so the merged or closed pr of a pinned issue it misses is read by
  // the issue. one found stays held (it is final), and an issue with none is looked up again only on a fresh snapshot
  private async withPinnedPulls(pulls: readonly Pull[], pinned: readonly number[], before: readonly Pull[], fresh: boolean): Promise<Pull[]> {
    const held = new Set(pulls.map((p) => p.number));
    const out = [...pulls];
    const missing: number[] = [];
    for (const n of new Set(pinned)) {
      if (pullFor(n, out)) continue;
      const known = before.filter((p) => p.state !== 'open' && !held.has(p.number) && pullFor(n, [p]));
      if (known.length) out.push(...known);
      else if (fresh) missing.push(n);
    }
    const [owner, name] = this.repo.split('/') as [string, string];
    for (let at = 0; at < missing.length; at += ISSUE_BATCH) {
      const batch = missing.slice(at, at + ISSUE_BATCH);
      const read = await this.gh.graphql<PullsRead>(pullsQuery(batch), { owner, name }, { partial: true }).catch(() => undefined);
      if (read) for (const p of fromPulls(read)) if (!out.some((o) => o.number === p.number)) out.push(p);
    }
    return out;
  }

  private async isTag(r: Run, tags: Record<string, boolean>): Promise<boolean> {
    if ((r.event !== 'push' && r.event !== 'release') || !r.branch) return false;
    const known = tags[r.branch];
    if (known !== undefined) return known;
    const refs = await this.gh.get<{ ref: string }[]>(`repos/${this.repo}/git/matching-refs/tags/${encodeURIComponent(r.branch)}`).catch(() => undefined);
    if (refs === undefined) return false;
    const tag = refs.some((x) => x.ref === `refs/tags/${r.branch}`);
    tags[r.branch] = tag;
    return tag;
  }
}

// whether anything here is moving: a run in flight or a pr head waiting on checks
export function busy(f: Forge | undefined): boolean {
  if (!f) return false;
  return f.runs.some((r) => !isDone(r.state)) || f.pulls.some((p) => p.state === 'open' && verdictOf(p.checks) === 'pending');
}

type Ref = { repo: RepoName; number: number };

// the issue a redirect names: only api.github.com/repos/<owner>/<name>/issues/<n>. null is a probe that failed, to ask
// again next poll
function movedTo(location: string | undefined | null): Ref | undefined | null {
  if (location === null) return null;
  const m = location === undefined ? null : /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(location);
  return m ? { repo: m[1] as RepoName, number: Number(m[2]) } : undefined;
}

function withOld(r: Run, old: Run | undefined): Run {
  return old?.jobs ? { ...r, jobs: old.jobs } : r;
}

function stripTime(f: Forge): string {
  return JSON.stringify({ ...f, polledAt: 0 });
}
