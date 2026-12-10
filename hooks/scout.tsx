import { atom, memberOf, read, update } from 'claude-code';
import type { EngineInterface, Register } from 'claude-code';
import { GitHub } from '../src/github.ts';
import { busy, RepoPoller } from '../src/poller.ts';
import { repoOfRemote } from '../src/repo.ts';
import type { Forge, RepoName, ScoutEvent, WorkItem } from '../src/types.ts';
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

// every value scout keeps lives in session state, so a reload goes on where it was; work and subscriptions also last
// with the transcript, so a resumed conversation keeps them
const workAtom = atom({ plugin: 'scout', key: 'work' } as const, [] as WorkItem[], { shape: 'work-1' });
const feedAtom = atom({ plugin: 'scout', key: 'feed' } as const, [] as ScoutEvent[], { shape: 'feed-1' });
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

// one pass: where the loops sit, which repositories are due, what they told, and the work set that follows
async function tick($: $, r: Runtime): Promise<void> {
  if (r.ticking) return;
  r.ticking = true;
  try {
    const now = Date.now();
    r.seats = await seatsOf($, r);
    let work = await read($, workAtom);
    const repos = reposOf(work, [], r.seats);
    const events: ScoutEvent[] = [];
    for (const repo of repos) {
      await forgeOf($, r, repo);
      if ((r.schedule.get(repo)?.nextAt ?? 0) > now) continue;
      events.push(...(await pollRepo($, r, repo, work.filter((w) => w.repo === repo).map((w) => w.number), now)));
    }
    const next = reconcile(work, r.seats, r.forges, now);
    if (JSON.stringify(next) !== JSON.stringify(work)) await update($, workAtom, () => next);
    work = next;
    if (events.length) await update($, feedAtom, (f) => [...f, ...events].slice(-FEED_MAX));
    await update($, stampAtom, (n) => n + 1);
  } catch (e) {
    $.ui.log(`scout: tick failed: ${(e as Error).message}`, { to: 'debug' });
  } finally {
    r.ticking = false;
  }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e);
    rt?.timers.forEach((t) => t.cancel());
    const r: Runtime = { gh: client($), pollers: new Map(), schedule: new Map(), remotes: new Map(), seats: [], forges: new Map(), ticking: false, timers: [] };
    rt = r;
    r.timers.push($.clock.every(TICK_MS, () => void tick($, r)));
    void tick($, r);
    return started;
  });
};
