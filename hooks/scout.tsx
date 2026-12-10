import { atom, memberOf, read, update } from 'claude-code';
import type { EngineInterface, Register } from 'claude-code';
import { GitHub } from '../src/github.ts';
import { Mailbox } from '../src/mailbox.ts';
import { busy, RepoPoller } from '../src/poller.ts';
import { repoOfRemote } from '../src/repo.ts';
import { describeScope } from '../src/scope.ts';
import type { Forge, Letter, RepoName, ScoutEvent, Subscription, WorkItem } from '../src/types.ts';
import { endedBy, expired, matches, retiredBy } from '../src/watch.ts';
import { reconcile, reposOf, type Seat } from '../src/work.ts';

type $ = EngineInterface;

const PLUGIN = 'scout';
const TICK_MS = 5_000;
// a repository with work in it or something moving is polled this often, any other less
const ACTIVE_POLL_MS = 20_000;
const IDLE_POLL_MS = 120_000;
// a repository that failed waits longer each time, up to this
const MAX_BACKOFF_MS = 10 * 60_000;
// a check that has run this long unfinished is told as stalled
const STALL_MS = 60 * 60_000;
const FEED_MAX = 200;
// the branches a whole-repository subscription hears failed runs on, besides the default branch
const LASTING = ['main', 'master', 'dev'];
// work and subscriptions are kept with the conversation, so a resumed one keeps them
const LASTS = { lasts: 'transcript' } as const;

// every value scout keeps lives in session state, so a reload goes on where it was; work and subscriptions also last
// with the transcript, so a resumed conversation keeps them
const workAtom = atom({ plugin: 'scout', key: 'work' } as const, [] as WorkItem[], { shape: 'work-1' });
const feedAtom = atom({ plugin: 'scout', key: 'feed' } as const, [] as ScoutEvent[], { shape: 'feed-1' });
const subsAtom = atom({ plugin: 'scout', key: 'subscriptions' } as const, [] as Subscription[], { shape: 'subscriptions-1' });
const lettersAtom = atom({ plugin: 'scout', key: 'letters' } as const, [] as Letter[], { shape: 'letters-1' });
const stampAtom = atom({ plugin: 'scout', key: 'stamp' } as const, 0);
const forgeFamily = atom({ plugin: 'scout', key: 'forge' } as const, null as Forge | null, { shape: 'forge-1' });

type Schedule = { nextAt: number; failures: number; error?: string };

// what one load of the module holds in memory: the client, its pollers and where each loop sits. everything that must
// survive a reload is in state instead
type Runtime = {
  gh: GitHub;
  pollers: Map<RepoName, RepoPoller>;
  schedule: Map<RepoName, Schedule>;
  // cwd -> the repository its origin names, read once
  remotes: Map<string, RepoName | null>;
  seats: Seat[];
  // forges as last read or polled, mirrored from state for drawing and tools
  forges: Map<RepoName, Forge>;
  mailbox: Mailbox;
  ticking: boolean;
  timers: { cancel: () => void }[];
};

let rt: Runtime | undefined;

async function git($: $, cwd: string, args: string[]): Promise<string | undefined> {
  const r = await $.process.run(['git', ...args], { cwd, timeoutMs: 10_000, env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }).catch(() => undefined);
  return r && r.exitCode === 0 ? r.stdout.trim() : undefined;
}

async function token($: $): Promise<string> {
  const r = await $.process.run(['gh', 'auth', 'token'], { timeoutMs: 15_000 });
  const t = r.stdout.trim();
  if (r.exitCode !== 0 || !t) throw new Error('gh auth token printed nothing: run gh auth login');
  return t;
}

function client($: $): GitHub {
  return new GitHub(async (url, init) => {
    const res = await $.http.fetch(url, { method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}), timeoutMs: init.timeoutMs });
    return { status: res.status, headers: res.headers, text: res.text };
  }, () => token($));
}

// where the main loop and every agent loop sit, and the branch each is on
async function seatsOf($: $, r: Runtime): Promise<Seat[]> {
  const loops: { cwd: string; loop: Seat['loop'] }[] = [{ cwd: await $.session.cwd(), loop: { description: 'main', status: 'running' } }];
  for (const a of await $.agent.list()) {
    loops.push({ cwd: a.cwd, loop: { id: a.id, ...(a.name ? { name: a.name } : {}), description: a.description, status: a.status, label: a.label } });
  }
  const out: Seat[] = [];
  for (const { cwd, loop } of loops) {
    if (!r.remotes.has(cwd)) r.remotes.set(cwd, repoOfRemote((await git($, cwd, ['config', '--get', 'remote.origin.url'])) ?? '') ?? null);
    const repo = r.remotes.get(cwd) ?? undefined;
    const branch = repo && (loop.id === undefined || loop.status !== 'completed') ? await git($, cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) : undefined;
    out.push({ cwd, loop, ...(repo ? { repo } : {}), ...(branch && branch !== 'HEAD' ? { branch } : {}) });
  }
  return out;
}

async function forgeOf($: $, r: Runtime, repo: RepoName): Promise<Forge | undefined> {
  if (!r.forges.has(repo)) {
    const kept = await read($, memberOf(forgeFamily, { requestId: repo }));
    if (kept) r.forges.set(repo, kept);
  }
  return r.forges.get(repo);
}

async function pollRepo($: $, r: Runtime, repo: RepoName, pinned: number[], now: number): Promise<ScoutEvent[]> {
  let p = r.pollers.get(repo);
  if (!p) r.pollers.set(repo, (p = new RepoPoller(repo, r.gh, STALL_MS)));
  const s = r.schedule.get(repo) ?? { nextAt: 0, failures: 0 };
  try {
    const out = await p.poll(await forgeOf($, r, repo), now, pinned);
    r.forges.set(repo, out.forge);
    if (out.changed) await update($, memberOf(forgeFamily, { requestId: repo }), () => out.forge);
    const active = pinned.length > 0 || busy(out.forge);
    r.schedule.set(repo, { nextAt: now + (active ? ACTIVE_POLL_MS : IDLE_POLL_MS), failures: 0 });
    return out.events;
  } catch (e) {
    const failures = s.failures + 1;
    r.schedule.set(repo, { nextAt: now + Math.min(MAX_BACKOFF_MS, ACTIVE_POLL_MS * 2 ** failures), failures, error: (e as Error).message });
    $.ui.log(`scout: ${repo} poll failed (${failures}): ${(e as Error).message}`, { to: 'debug' });
    return [];
  }
}

// each event to every subscription that takes it, and what is left of the subscriptions after: one that ran its
// course, expired, or whose end the forge already shows goes, the last told to its loop as one line
async function deliver(r: Runtime, events: readonly ScoutEvent[], subs: readonly Subscription[], now: number): Promise<Subscription[]> {
  const keep: Subscription[] = [];
  for (const s of subs) {
    const f = r.forges.get(s.repo);
    const lasting = new Set([...(f ? [f.defaultBranch] : []), ...LASTING]);
    let done = false;
    for (const e of events) {
      if (!matches(e, s, lasting)) continue;
      await r.mailbox.receive(e, s.agent);
      if (retiredBy(e, s)) done = true;
    }
    const ended = done || expired(s, now) ? undefined : endedBy(s, f);
    if (ended) await r.mailbox.receive(endedEvent(s, ended, now), s.agent);
    if (!done && !ended && !expired(s, now)) keep.push(s);
  }
  return keep;
}

function endedEvent(s: Subscription, line: string, now: number): ScoutEvent {
  const kind = s.scope.kind === 'run' ? 'ci' : s.scope.kind === 'issue' ? 'issue' : 'pr';
  return { id: `${s.id}:ended`, kind, repo: s.repo, at: now, tags: ['ended'], text: `watch ${s.id} on ${describeScope(s)} ended: ${line}` };
}

// one pass: where the loops sit, which repositories are due, what they told and to whom, and the work set that follows
async function tick($: $, r: Runtime): Promise<void> {
  if (r.ticking) return;
  r.ticking = true;
  try {
    const now = Date.now();
    r.seats = await seatsOf($, r);
    const work = await read($, workAtom);
    const subs = await read($, subsAtom);
    const repos = reposOf(work, subs.map((s) => s.repo), r.seats);
    const events: ScoutEvent[] = [];
    let polled = false;
    for (const repo of repos) {
      await forgeOf($, r, repo);
      if ((r.schedule.get(repo)?.nextAt ?? 0) > now) continue;
      polled = true;
      events.push(...(await pollRepo($, r, repo, work.filter((w) => w.repo === repo).map((w) => w.number), now)));
    }
    const left = await deliver(r, events, subs, now);
    if (left.length !== subs.length) await update($, subsAtom, (cur) => cur.filter((s) => left.some((k) => k.id === s.id) || !subs.some((o) => o.id === s.id)), LASTS);
    const next = reconcile(work, r.seats, r.forges, now);
    if (JSON.stringify(next) !== JSON.stringify(work)) await update($, workAtom, () => next, LASTS);
    if (events.length) await update($, feedAtom, (f) => [...f, ...events].slice(-FEED_MAX));
    if (polled) await update($, stampAtom, (n) => n + 1);
  } catch (e) {
    $.ui.log(`scout: tick failed: ${(e as Error).message}`, { to: 'debug' });
  } finally {
    r.ticking = false;
  }
}

function mailbox($: $): Mailbox {
  return new Mailbox({
    now: Date.now,
    save: async (letters) => void (await update($, lettersAtom, () => letters)),
    submit: async (text) => (await $.prompt.submit({ text })).drop === undefined,
    send: async (agent, text) => {
      const sent = await $.session.send({ to: { agentId: agent }, text });
      return sent.isDelivered ? undefined : sent.reason;
    },
    orphan: async (agent) => void (await update($, subsAtom, (subs) => subs.filter((s) => s.agent !== agent), LASTS)),
    status: async (agent) => (await $.agent.list()).find((a) => a.id === agent)?.status,
    after: (ms, fn) => $.clock.after(ms, () => void fn()),
    log: (line) => $.ui.log(line, { to: 'debug' }),
  });
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e);
    rt?.timers.forEach((t) => t.cancel());
    rt?.mailbox.stop();
    const r: Runtime = { gh: client($), pollers: new Map(), schedule: new Map(), remotes: new Map(), seats: [], forges: new Map(), mailbox: mailbox($), ticking: false, timers: [] };
    rt = r;
    await r.mailbox.restore(await read($, lettersAtom));
    r.timers.push($.clock.every(TICK_MS, () => void tick($, r)));
    void tick($, r);
    return started;
  });

  on('session.end', async ($, e, next) => {
    const out = await next(e);
    // a clear or resume goes on in this process under another id; anything else ends it
    if (e.reason !== 'clear' && e.reason !== 'resume' && rt) {
      rt.timers.forEach((t) => t.cancel());
      rt.mailbox.stop();
    }
    return out;
  });

  // outermost on every tool: events waiting for the calling loop ride the result
  on('tool.call', async ($, e, next) => {
    const out = await next(e);
    if (!rt || out.deny !== undefined) return out;
    const text = await rt.mailbox.attach(e.agentId).catch(() => undefined);
    return text === undefined ? out : { ...out, context: [...(out.context ?? []), text] };
  }).catch(($, e, next) => next(e));

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) rt?.mailbox.turnStarted();
    return next(e);
  });

  on('turn.complete', async ($, e, next) => {
    const out = await next(e);
    if (rt) {
      if (e.agentId === undefined) await rt.mailbox.turnEnded();
      else await rt.mailbox.agentEnded(e.agentId);
    }
    return out;
  });
};
