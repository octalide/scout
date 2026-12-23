import { isDone, isPassing, verdictOf } from '../src/checks.ts';
import { fromJobs, type RestJobs } from '../src/forge.ts';
import { ago, checkSummary, eventLine, issueLine, jobLine, pullLine, runLine, subscriptionLine } from '../src/format.ts';
import type { GitHub } from '../src/github.ts';
import { trimLog } from '../src/log.ts';
import { deliveryText } from '../src/mailbox.ts';
import { RepoPoller, busy } from '../src/poller.ts';
import { resolveRepo } from '../src/queue.ts';
import { type Names, namesOf, refName } from '../src/repo.ts';
import { afterPoll, pollProblems, type Schedule } from '../src/schedule.ts';
import { describeScope, parseScope } from '../src/scope.ts';
import type { CiFilter, Forge, RepoName, ScoutEvent, Subscription, Until } from '../src/types.ts';
import { endedBy, expired, matches, retiredBy } from '../src/watch.ts';
import { pullFor } from '../src/work.ts';

const STALL_MS = 60 * 60_000;
const FEED_MAX = 200;
const CONV_POLL_WINDOW_MS = 30 * 60_000;
const CONV_TTL_MS = 24 * 60 * 60_000;
const INBOX_TTL_MS = 24 * 60 * 60_000;
const RECENT_DONE_TTL_MS = 15 * 60_000;
const UNBOUNDED_SUB_TTL_MS = 7 * 24 * 60 * 60_000;
const LAST_CONTEXT_WINDOW_MS = 60_000;
const LASTING: readonly string[] = ['main', 'master', 'dev'];
const CI_FILTERS: readonly CiFilter[] = ['settled', 'failures', 'all', 'none'];
const VIEWS = ['issue', 'pr', 'issues', 'prs', 'runs', 'events', 'rates', 'repos'] as const;

export type InboxLetter = {
  event: ScoutEvent;
  subId: string;
  conversationId?: string;
  at: number;
};

export type PersistedState = {
  forges: Record<string, Forge>;
  subs: Subscription[];
  feed: ScoutEvent[];
  inbox: InboxLetter[];
};

export type MonitorHost = {
  now: () => number;
  gh: GitHub;
  resolveRepo: (cwd: string) => Promise<RepoName | undefined>;
  load: () => Promise<PersistedState | undefined>;
  save: (state: PersistedState) => Promise<void>;
  id: () => string;
  waitCmd: (subId: string) => string;
  log?: (line: string) => void;
};

export type ContextInput = {
  conversationId: string;
  cwd: string;
  workspacePaths?: string[];
  toolName?: string;
};

export type WaitResult = {
  text: string;
  ended?: boolean;
};

type ConversationInfo = {
  cwd: string;
  repo?: RepoName;
  workspaces: string[];
  lastSeenAt: number;
};

type Waiter = {
  subIds: Set<string>;
  resolve: (result: WaitResult) => void;
  reject: (err: Error) => void;
  done: boolean;
};

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const int = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v > 0
    ? v
    : typeof v === 'string' && /^#?\d+$/.test(v.trim())
      ? Number(v.trim().replace('#', ''))
      : undefined;

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(what);
  return v;
}

function untilOf(v: unknown): Until | undefined {
  const t = str(v);
  if (t === undefined) return undefined;
  if (t === 'settled' || t === 'merged' || t === 'closed') return t;
  if (!Number.isNaN(Date.parse(t))) return { at: new Date(Date.parse(t)).toISOString() };
  throw new Error('until is settled, merged, closed or an ISO time');
}

function settledNow(s: Subscription, forge: Forge): string | undefined {
  if (s.scope.kind !== 'pr' || s.until !== 'settled') return undefined;
  const n = s.scope.number;
  const p = forge.pulls.find((x) => x.number === n && x.state === 'open');
  if (!p || (s.sha && !p.sha.startsWith(s.sha))) return undefined;
  const v = verdictOf(p.checks);
  return v === 'success' || v === 'failure'
    ? `pr #${p.number} @${p.sha.slice(0, 7)} already settled ${v}: ${checkSummary(p.checks)}`
    : undefined;
}

function endedEvent(s: Subscription, line: string, now: number, names: Names): ScoutEvent {
  const kind = s.scope.kind === 'run' ? 'ci' : s.scope.kind === 'issue' ? 'issue' : 'pr';
  return {
    id: `${s.id}:ended`,
    kind,
    repo: s.repo,
    at: now,
    tags: ['ended'],
    text: `watch ${s.id} on ${describeScope(s, names)} ended: ${line}`,
  };
}

function isUnbounded(s: Subscription): boolean {
  if (s.until !== undefined) return false;
  const sc = s.scope;
  return sc.kind === 'repo' || sc.kind === 'release' || sc.kind === 'branch' || (sc.kind === 'tag' && /[*?]/.test(sc.glob));
}

export class Monitor {
  private readonly host: MonitorHost;
  private readonly forges = new Map<RepoName, Forge>();
  private subs: Subscription[] = [];
  private feed: ScoutEvent[] = [];
  private inbox: InboxLetter[] = [];
  private readonly pollers = new Map<RepoName, RepoPoller>();
  private readonly schedule = new Map<RepoName, Schedule>();
  private readonly inflight = new Map<RepoName, Promise<void>>();
  private readonly remotes = new Map<string, RepoName | null>();
  private readonly conversations = new Map<string, ConversationInfo>();
  private lastContext?: { conversationId: string; cwd: string; repo?: RepoName; toolName?: string; at: number };
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly recentDone = new Map<string, { at: number; reason?: string }>();
  private lastActivityAt: number;
  private ticking = false;
  private dirty = false;

  constructor(host: MonitorHost) {
    this.host = host;
    this.lastActivityAt = host.now();
  }

  async init(): Promise<void> {
    const saved = await this.host.load();
    if (!saved) return;
    for (const [repo, forge] of Object.entries(saved.forges ?? {})) {
      this.forges.set(repo as RepoName, forge);
    }
    this.subs = Array.isArray(saved.subs) ? [...saved.subs] : [];
    this.feed = Array.isArray(saved.feed) ? saved.feed.slice(-FEED_MAX) : [];
    this.inbox = Array.isArray(saved.inbox) ? [...saved.inbox] : [];
    this.lastActivityAt = this.host.now();
  }

  activeSubCount(): number {
    return this.subs.length;
  }

  activeWaiterCount(): number {
    let total = 0;
    for (const set of this.waiters.values()) total += set.size;
    return total;
  }

  getLastActivityAt(): number {
    return this.lastActivityAt;
  }

  private touch(): void {
    this.lastActivityAt = this.host.now();
  }

  private async repoForCwd(cwd: string): Promise<RepoName | undefined> {
    if (!cwd) return undefined;
    const cached = this.remotes.get(cwd);
    if (cached !== undefined) return cached ?? undefined;
    const resolved = await this.host.resolveRepo(cwd).catch(() => undefined);
    this.remotes.set(cwd, resolved ?? null);
    return resolved;
  }

  private async resolveContextRepo(cwd: string, workspacePaths?: readonly string[]): Promise<RepoName | undefined> {
    const direct = await this.repoForCwd(cwd);
    if (direct) return direct;
    if (workspacePaths) {
      for (const wp of workspacePaths) {
        if (!wp || wp === cwd) continue;
        const r = await this.repoForCwd(wp);
        if (r) return r;
      }
    }
    return undefined;
  }

  async recordContext(input: ContextInput): Promise<RepoName | undefined> {
    const now = this.host.now();
    this.touch();
    const repo = await this.resolveContextRepo(input.cwd, input.workspacePaths);
    const workspaces = input.workspacePaths ? [...input.workspacePaths] : [];
    this.conversations.set(input.conversationId, {
      cwd: input.cwd,
      ...(repo ? { repo } : {}),
      workspaces,
      lastSeenAt: now,
    });
    this.lastContext = {
      conversationId: input.conversationId,
      cwd: input.cwd,
      ...(repo ? { repo } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      at: now,
    };
    if (repo && !this.forges.has(repo) && !this.inflight.has(repo)) {
      void this.pollRepo(repo).then((events) => {
        if (events.length) return this.processEvents(events, this.host.now());
        if (this.dirty) return this.flushSave();
      });
    }
    return repo;
  }

  private knownRepos(extraHome?: RepoName): RepoName[] {
    const out = new Set<RepoName>();
    if (extraHome) out.add(extraHome);
    for (const r of this.forges.keys()) out.add(r);
    for (const s of this.subs) out.add(s.repo);
    for (const e of this.feed) out.add(e.repo);
    for (const c of this.conversations.values()) if (c.repo) out.add(c.repo);
    return [...out].sort();
  }

  private monitoredRepos(now: number): RepoName[] {
    const out = new Set<RepoName>();
    for (const s of this.subs) out.add(s.repo);
    for (const c of this.conversations.values()) {
      if (c.repo && now - c.lastSeenAt <= CONV_POLL_WINDOW_MS) out.add(c.repo);
    }
    return [...out].sort();
  }

  private names(extraHome?: RepoName): Names {
    return namesOf(this.knownRepos(extraHome));
  }

  private activeCaller(): { conversationId?: string; home?: RepoName } {
    const now = this.host.now();
    if (this.lastContext && now - this.lastContext.at <= LAST_CONTEXT_WINDOW_MS) {
      return {
        conversationId: this.lastContext.conversationId,
        ...(this.lastContext.repo ? { home: this.lastContext.repo } : {}),
      };
    }
    let newestId: string | undefined;
    let newest: ConversationInfo | undefined;
    for (const [id, info] of this.conversations) {
      if (!newest || info.lastSeenAt > newest.lastSeenAt) {
        newestId = id;
        newest = info;
      }
    }
    if (newest) {
      return {
        ...(newestId ? { conversationId: newestId } : {}),
        ...(newest.repo ? { home: newest.repo } : {}),
      };
    }
    return {};
  }

  private repoOf(given: unknown, home: RepoName | undefined): RepoName {
    const g = str(given);
    if (g !== undefined) return resolveRepo(g, this.knownRepos(home));
    if (given !== undefined && given !== '') throw new Error(`repo ${String(given)} is not owner/name`);
    return need(home, 'this session is not in a github checkout: pass repo as owner/name');
  }

  private async pollRepo(repo: RepoName, force = false): Promise<ScoutEvent[]> {
    const held = this.inflight.get(repo);
    if (held) {
      await held;
      return [];
    }
    let captured: ScoutEvent[] = [];
    const run = (async () => {
      const now = this.host.now();
      let poller = this.pollers.get(repo);
      if (!poller) {
        poller = new RepoPoller(repo, this.host.gh, STALL_MS);
        this.pollers.set(repo, poller);
      }
      try {
        const out = await poller.poll(this.forges.get(repo), now, [], force);
        this.forges.set(repo, out.forge);
        if (out.changed) this.dirty = true;
        const active = this.subs.some((s) => s.repo === repo) || busy(out.forge);
        this.schedule.set(repo, afterPoll(this.schedule.get(repo), now, { ok: true, active }));
        captured = out.events;
      } catch (error) {
        const s = afterPoll(this.schedule.get(repo), now, { ok: false, error });
        this.schedule.set(repo, s);
        this.host.log?.(`scout: ${repo} poll failed (${s.failures}${s.unreadable ? ', unreadable' : ''}): ${s.error}`);
      }
    })();
    this.inflight.set(repo, run);
    try {
      await run;
    } finally {
      this.inflight.delete(repo);
    }
    return captured;
  }

  private async ensureForge(repo: RepoName, fresh = false): Promise<Forge> {
    if (fresh || !this.forges.has(repo)) {
      const events = await this.pollRepo(repo, fresh);
      if (events.length) await this.processEvents(events, this.host.now());
      else if (this.dirty) await this.flushSave();
    }
    const f = this.forges.get(repo);
    if (!f) {
      throw new Error(`${repo} could not be read: ${this.schedule.get(repo)?.error ?? 'unknown error'}`);
    }
    return f;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.host.now();
      const repos = this.monitoredRepos(now);
      const events: ScoutEvent[] = [];
      for (const repo of repos) {
        if ((this.schedule.get(repo)?.nextAt ?? 0) > now) continue;
        events.push(...(await this.pollRepo(repo)));
      }
      this.prune(now);
      const delivered = this.deliver(events, now);
      if (events.length) {
        this.feed = [...this.feed, ...events].slice(-FEED_MAX);
        this.dirty = true;
      }
      if (delivered || this.dirty) await this.flushSave();
    } catch (e) {
      this.host.log?.(`scout: tick failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.ticking = false;
    }
  }

  private async processEvents(events: readonly ScoutEvent[], now: number): Promise<void> {
    this.deliver(events, now);
    if (events.length) {
      this.feed = [...this.feed, ...events].slice(-FEED_MAX);
      this.dirty = true;
    }
    if (this.dirty) await this.flushSave();
  }

  private deliver(events: readonly ScoutEvent[], now: number): boolean {
    const names = this.names();
    const keep: Subscription[] = [];
    const deliveredToWaiter = new Set<string>();
    const perSub = new Map<string, ScoutEvent[]>();

    // first pass: find matching events and track which events go to an active waiter
    for (const s of this.subs) {
      const forge = this.forges.get(s.repo);
      const lasting = new Set([...(forge ? [forge.defaultBranch] : []), ...LASTING]);
      const matched: ScoutEvent[] = [];
      for (const e of events) {
        if (!matches(e, s, lasting)) continue;
        matched.push(e);
        if (this.waiters.has(s.id)) {
          deliveredToWaiter.add(`${s.agent ?? ''}\n${e.id}`);
        }
      }
      if (matched.length) perSub.set(s.id, matched);
    }

    let changed = false;
    for (const s of this.subs) {
      const forge = this.forges.get(s.repo);
      const matched = perSub.get(s.id) ?? [];
      let done = false;
      for (const e of matched) {
        if (retiredBy(e, s)) done = true;
      }
      const isExp = expired(s, now);
      const ended = done || isExp ? undefined : endedBy(s, forge);
      const toSend = [...matched];
      if (ended) {
        toSend.push(endedEvent(s, ended, now, names));
      }

      if (toSend.length) {
        const activeWaiters = this.waiters.get(s.id);
        if (activeWaiters && activeWaiters.size > 0) {
          const text = deliveryText(toSend, names);
          this.resolveWaitersForSub(s.id, { text, ...(ended || done || isExp ? { ended: true } : {}) });
          for (const e of toSend) deliveredToWaiter.add(`${s.agent ?? ''}\n${e.id}`);
        } else {
          for (const e of toSend) {
            if (deliveredToWaiter.has(`${s.agent ?? ''}\n${e.id}`)) continue;
            if (this.inbox.some((l) => l.subId === s.id && l.event.id === e.id)) continue;
            this.inbox.push({
              event: e,
              subId: s.id,
              ...(s.agent !== undefined ? { conversationId: s.agent } : {}),
              at: now,
            });
            changed = true;
          }
        }
      }

      if (done || ended || isExp) {
        changed = true;
        const reason = ended
          ? `watch ${s.id} on ${describeScope(s, names)} ended: ${ended}`
          : isExp
            ? `watch ${s.id} on ${describeScope(s, names)} expired`
            : `watch ${s.id} on ${describeScope(s, names)} completed`;
        this.recentDone.set(s.id, { at: now, reason });
        if (this.waiters.has(s.id)) {
          this.resolveWaitersForSub(s.id, { text: reason, ended: true });
        }
      } else {
        keep.push(s);
      }
    }

    if (keep.length !== this.subs.length) {
      this.subs = keep;
      changed = true;
    }
    if (changed) this.dirty = true;
    return changed;
  }

  private resolveWaitersForSub(subId: string, result: WaitResult): void {
    const set = this.waiters.get(subId);
    if (!set) return;
    for (const w of [...set]) {
      if (w.done) continue;
      w.done = true;
      for (const id of w.subIds) {
        const s = this.waiters.get(id);
        if (!s) continue;
        s.delete(w);
        if (s.size === 0) this.waiters.delete(id);
      }
      w.resolve(result);
    }
  }

  private prune(now: number): void {
    for (const [id, info] of this.conversations) {
      if (now - info.lastSeenAt > CONV_TTL_MS) this.conversations.delete(id);
    }
    const keptInbox = this.inbox.filter((l) => now - l.at <= INBOX_TTL_MS);
    if (keptInbox.length !== this.inbox.length) {
      this.inbox = keptInbox;
      this.dirty = true;
    }
    for (const [id, info] of this.recentDone) {
      if (now - info.at > RECENT_DONE_TTL_MS) this.recentDone.delete(id);
    }
    const keptSubs: Subscription[] = [];
    for (const s of this.subs) {
      if (isUnbounded(s) && s.agent) {
        const conv = this.conversations.get(s.agent);
        const lastActive = conv?.lastSeenAt ?? s.createdAt;
        if (now - lastActive > UNBOUNDED_SUB_TTL_MS && !this.waiters.has(s.id)) {
          this.recentDone.set(s.id, { at: now, reason: `watch ${s.id} pruned after conversation inactivity` });
          this.dirty = true;
          continue;
        }
      }
      keptSubs.push(s);
    }
    if (keptSubs.length !== this.subs.length) {
      this.subs = keptSubs;
      this.dirty = true;
    }
  }

  async drainConversation(conversationId: string): Promise<string | undefined> {
    this.touch();
    const taken: InboxLetter[] = [];
    const rest: InboxLetter[] = [];
    for (const l of this.inbox) {
      if (l.conversationId === conversationId && !this.waiters.has(l.subId)) {
        taken.push(l);
      } else {
        rest.push(l);
      }
    }
    if (!taken.length) return undefined;
    this.inbox = rest;
    this.dirty = true;
    await this.flushSave();
    const seen = new Set<string>();
    const events: ScoutEvent[] = [];
    for (const l of taken.sort((a, b) => a.at - b.at)) {
      if (seen.has(l.event.id)) continue;
      seen.add(l.event.id);
      events.push(l.event);
    }
    return deliveryText(events, this.names());
  }

  async waitFor(subIds: readonly string[], signal?: AbortSignal): Promise<WaitResult> {
    this.touch();
    const ids = [...new Set(subIds.map((s) => s.trim()).filter(Boolean))];
    if (!ids.length) throw new Error('wait takes at least one watch id');
    const idSet = new Set(ids);

    // drain already-buffered inbox letters for these watches first
    const taken: InboxLetter[] = [];
    const rest: InboxLetter[] = [];
    for (const l of this.inbox) {
      if (idSet.has(l.subId)) taken.push(l);
      else rest.push(l);
    }
    if (taken.length) {
      this.inbox = rest;
      this.dirty = true;
      await this.flushSave();
      const seen = new Set<string>();
      const events: ScoutEvent[] = [];
      for (const l of taken.sort((a, b) => a.at - b.at)) {
        if (seen.has(l.event.id)) continue;
        seen.add(l.event.id);
        events.push(l.event);
      }
      return { text: deliveryText(events, this.names()) };
    }

    const active = ids.filter((id) => this.subs.some((s) => s.id === id));
    if (!active.length) {
      for (const id of ids) {
        const done = this.recentDone.get(id);
        if (done) return { text: done.reason ?? `watch ${id} ended`, ended: true };
      }
      throw new Error(`no active watch ${ids.join(', ')}`);
    }

    if (signal?.aborted) {
      throw new Error('wait aborted');
    }

    return new Promise<WaitResult>((resolve, reject) => {
      const waiter: Waiter = {
        subIds: new Set(active),
        resolve,
        reject,
        done: false,
      };
      const cleanup = () => {
        if (waiter.done) return;
        waiter.done = true;
        for (const id of waiter.subIds) {
          const set = this.waiters.get(id);
          if (!set) continue;
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(id);
        }
        reject(new Error('wait aborted'));
      };
      if (signal) {
        signal.addEventListener('abort', cleanup, { once: true });
      }
      for (const id of waiter.subIds) {
        let set = this.waiters.get(id);
        if (!set) {
          set = new Set();
          this.waiters.set(id, set);
        }
        set.add(waiter);
      }
    });
  }

  async flushSave(): Promise<void> {
    this.dirty = false;
    const forges: Record<string, Forge> = {};
    for (const [repo, forge] of this.forges) forges[repo] = forge;
    await this.host.save({
      forges,
      subs: [...this.subs],
      feed: [...this.feed],
      inbox: [...this.inbox],
    });
  }

  async callTool(name: string, input: Record<string, unknown> = {}): Promise<string> {
    this.touch();
    const { conversationId, home } = this.activeCaller();
    switch (name) {
      case 'view':
        return this.runView(input, home);
      case 'watch':
        return this.runWatch(input, home, conversationId);
      case 'log':
        return this.runLog(input, home);
      default:
        throw new Error(`unknown tool: ${name}`);
    }
  }

  private async runView(input: Record<string, unknown>, home: RepoName | undefined): Promise<string> {
    const now = this.host.now();
    const what = str(input.what);
    const names = this.names(home);
    switch (what) {
      case 'events':
        return this.feed.length ? this.feed.slice(-40).map((e) => eventLine(e, now, names)).join('\n') : 'no events yet';
      case 'rates': {
        const pools = Object.entries(this.host.gh.rates).map(
          ([pool, r]) => `${pool}: ${r.remaining}/${r.limit}, resets in ${Math.max(0, Math.round((r.resetAt - now) / 60_000))}m`,
        );
        return pools.length ? pools.join('\n') : 'no requests yet';
      }
      case 'repos': {
        const monitored = this.monitoredRepos(now);
        const all = [...new Set([...monitored, ...this.forges.keys()])].sort();
        if (!all.length) return 'no repositories monitored yet';
        const lines = all.map((repo) => {
          const forge = this.forges.get(repo);
          const sched = this.schedule.get(repo);
          const subCount = this.subs.filter((s) => s.repo === repo).length;
          const polled = forge ? `polled ${ago(forge.polledAt, now)} ago` : 'not polled yet';
          const next = sched ? `next in ${Math.max(0, Math.round((sched.nextAt - now) / 1000))}s` : 'due now';
          const status = sched?.unreadable
            ? `unreadable (${sched.error ?? 'forbidden'})`
            : sched && sched.failures > 0
              ? `failures ${sched.failures} (${sched.error ?? 'error'})`
              : 'ok';
          const subs = subCount ? ` · ${subCount} watch${subCount === 1 ? '' : 'es'}` : '';
          return `${repo} · ${polled} · ${next} · ${status}${subs}`;
        });
        const problems = pollProblems(this.schedule, monitored);
        if (problems.failing) lines.push(problems.failing);
        if (problems.unreadable) lines.push(problems.unreadable);
        return lines.join('\n');
      }
    }
    const repo = this.repoOf(input.repo, home);
    const fresh = input.fresh === true;
    const forge = await this.ensureForge(repo, fresh);
    switch (what) {
      case 'issues':
        return forge.issues.filter((i) => i.state === 'open').map(issueLine).join('\n') || 'no open issues';
      case 'prs':
        return forge.pulls.filter((p) => p.state === 'open').map(pullLine).join('\n') || 'no open prs';
      case 'runs':
        return (
          forge.runs
            .slice(0, 15)
            .map((r) => [runLine(r, now), ...(r.jobs ?? []).filter((j) => !isDone(j.state) || !isPassing(j.state)).map((j) => `  ${jobLine(j)}`)].join('\n'))
            .join('\n') || 'no runs'
        );
      case 'issue': {
        const n = need(int(input.number), 'issue takes a number');
        const i = await this.host.gh.get<{
          title: string;
          state: string;
          body: string | null;
          html_url: string;
          user: { login: string } | null;
          labels: { name: string }[];
          pull_request?: unknown;
        }>(`repos/${repo}/issues/${n}`);
        const comments = await this.host.gh.get<{ user: { login: string } | null; created_at: string; body: string }[]>(
          `repos/${repo}/issues/${n}/comments?per_page=100`,
        );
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
        for (const id of runIds) jobs.push(...fromJobs(await this.host.gh.get<RestJobs>(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`)));
        return [pullLine(p), p.url, ...jobs.map((j) => `  ${jobLine(j)}`)].join('\n');
      }
      default:
        throw new Error(`what is one of ${VIEWS.join(', ')}`);
    }
  }

  private async runWatch(input: Record<string, unknown>, home: RepoName | undefined, conversationId: string | undefined): Promise<string> {
    const now = this.host.now();
    const action = str(input.action);
    const names = this.names(home);
    if (action === 'list') {
      return this.subs.length ? this.subs.map((s) => subscriptionLine(s, now, names)).join('\n') : 'no subscriptions';
    }
    if (action === 'unsubscribe') {
      const id = need(str(input.id), 'unsubscribe takes the subscription id');
      const idx = this.subs.findIndex((s) => s.id === id);
      if (idx < 0) return `no subscription ${id}`;
      this.subs.splice(idx, 1);
      const reason = `watch ${id} unsubscribed`;
      this.recentDone.set(id, { at: now, reason });
      this.resolveWaitersForSub(id, { text: reason, ended: true });
      this.dirty = true;
      await this.flushSave();
      return `unsubscribed ${id}`;
    }
    if (action !== 'subscribe') throw new Error('action is subscribe, unsubscribe or list');
    const repo = this.repoOf(input.repo, home);
    const scope = parseScope(str(input.scope));
    const ci = (str(input.ci) ?? 'failures') as CiFilter;
    if (!CI_FILTERS.includes(ci)) throw new Error(`ci is ${CI_FILTERS.join(', ')}`);
    const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : undefined;
    const until = untilOf(input.until);
    const sha = str(input.sha);
    const s: Subscription = {
      id: this.host.id(),
      repo,
      scope,
      ci,
      ...(tags ? { tags } : {}),
      bots: input.bots === true,
      ...(until ? { until } : {}),
      ...(sha ? { sha } : {}),
      ...(conversationId ? { agent: conversationId } : {}),
      createdAt: now,
    };

    const cached = this.forges.get(repo);
    const needsFresh =
      !cached ||
      (sha !== undefined &&
        scope.kind === 'pr' &&
        !cached.pulls.some((p) => p.number === scope.number && p.state === 'open' && p.sha.startsWith(sha)));
    const forge = await this.ensureForge(repo, needsFresh);
    const over = settledNow(s, forge) ?? endedBy(s, forge);
    if (over) return `not subscribed, nothing left to wait for: ${over}`;

    this.subs.push(s);
    this.schedule.set(repo, afterPoll(this.schedule.get(repo), now, { ok: true, active: true }));
    this.dirty = true;
    await this.flushSave();
    const updatedNames = this.names(home);
    return [
      `subscribed ${s.id}: ${subscriptionLine(s, now, updatedNames)}`,
      `wait command (run in background with WaitMsBeforeAsync=500): ${this.host.waitCmd(s.id)}`,
    ].join('\n');
  }

  private async runLog(input: Record<string, unknown>, home: RepoName | undefined): Promise<string> {
    const repo = this.repoOf(input.repo, home);
    const grep = str(input.grep);
    const tail = int(input.tail);
    const opts = {
      ...(grep ? { grep } : {}),
      ...(tail ? { tail } : {}),
      errors: !grep && !tail,
    };
    const job = int(input.job);
    if (job !== undefined) return trimLog(await this.host.gh.redirected(`repos/${repo}/actions/jobs/${job}/logs`), opts);
    const run = need(int(input.run), 'log takes job or run');
    const jobs = fromJobs(await this.host.gh.get<RestJobs>(`repos/${repo}/actions/runs/${run}/jobs?per_page=100`)).filter(
      (j) => isDone(j.state) && !isPassing(j.state) && j.state !== 'cancelled',
    );
    if (!jobs.length) return `run ${run} has no failed jobs`;
    const out: string[] = [];
    for (const j of jobs) {
      out.push(`== ${jobLine(j)}`, trimLog(await this.host.gh.redirected(`repos/${repo}/actions/jobs/${j.id}/logs`), opts));
    }
    return out.join('\n');
  }
}
