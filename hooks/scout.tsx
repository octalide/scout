import { atom, memberOf, read, update } from 'claude-code';
import type { EngineInterface, Register } from 'claude-code';
import { GitHub } from '../src/github.ts';
import { Mailbox } from '../src/mailbox.ts';
import { busy, RepoPoller } from '../src/poller.ts';
import { repoOfRemote } from '../src/repo.ts';
import { describeScope } from '../src/scope.ts';
import { TOOLS, type ToolEnv } from '../src/tools.ts';
import { agentLayout, agentRow, ansi, paneRows, type Row, statusText, type Tab, TABS, tabCounts, tabTitle } from '../src/view.ts';
import { agentRows, pinnedOf, reconcile, reposOf, rowsOf, settled, workOf } from '../src/queue.ts';
import type { Entry, Forge, Guess, Letter, RepoName, ScoutEvent, Spend, Subscription } from '../src/types.ts';
import { choicesOf, MAX_TOKENS, MESSAGES_READ, MODEL, NO_SPEND, parseReply, promptOf, SYSTEM, spent, TIMEOUT_MS, toolLine } from '../src/infer.ts';
import { endedBy, expired, matches, retiredBy } from '../src/watch.ts';
import { afterPoll, pollProblems, type Schedule } from '../src/schedule.ts';
import { workTag } from '../src/format.ts';
import { isLive, type Seat } from '../src/work.ts';

type $ = EngineInterface;

const PLUGIN = 'scout';
const PANE = 'scout';
const TICK_MS = 5_000;
// a check that has run this long unfinished is told as stalled
const STALL_MS = 60 * 60_000;
const FEED_MAX = 200;
// an agent row's width where the surface measures none
const ROW_COLS = 100;
// the branches a whole-repository subscription hears failed runs on, besides the default branch
const LASTING = ['main', 'master', 'dev'];

// every value scout keeps lives in session state, so a reload goes on where it was; the queue and subscriptions also last
// with the transcript, so a resumed conversation keeps them
const queueAtom = atom({ plugin: 'scout', key: 'queue' } as const, [] as Entry[], { shape: 'queue-1' });
const feedAtom = atom({ plugin: 'scout', key: 'feed' } as const, [] as ScoutEvent[], { shape: 'feed-1' });
const subsAtom = atom({ plugin: 'scout', key: 'subscriptions' } as const, [] as Subscription[], { shape: 'subscriptions-1' });
const lettersAtom = atom({ plugin: 'scout', key: 'letters' } as const, [] as Letter[], { shape: 'letters-1' });
const stampAtom = atom({ plugin: 'scout', key: 'stamp' } as const, 0);
const tabAtom = atom({ plugin: 'scout', key: 'tab' } as const, 'all' as Tab);
const guessesAtom = atom({ plugin: 'scout', key: 'guesses' } as const, {} as Record<string, Guess>, { shape: 'guesses-1' });
const spendAtom = atom({ plugin: 'scout', key: 'spend' } as const, NO_SPEND as Spend, { shape: 'spend-1' });
const forgeFamily = atom({ plugin: 'scout', key: 'forge' } as const, null as Forge | null, { shape: 'forge-1' });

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
  // a poll in flight per repository, which a tool asking for the same repository waits on rather than repeating
  inflight: Map<RepoName, Promise<void>>;
  // events a poll outside the tick told, for the next tick to deliver
  pending: ScoutEvent[];
  ticking: boolean;
  timers: { cancel: () => void }[];
  // whether a small model infers what unattributed agents work on (the manifest's infer option)
  infer: boolean;
  // agents with an inference in flight, and those asked about again while it was
  inferring: Set<string>;
  again: Set<string>;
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
    const res = await $.http.fetch(url, { method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}), ...(init.redirect ? { redirect: init.redirect } : {}), timeoutMs: init.timeoutMs });
    return { status: res.status, headers: res.headers, text: res.text };
  }, () => token($));
}

// where the main loop and every agent loop sit, and the branch each is on
async function seatsOf($: $, r: Runtime): Promise<Seat[]> {
  const loops: { cwd: string; loop: Seat['loop'] }[] = [{ cwd: await $.session.cwd(), loop: { description: 'main', status: 'running' } }];
  for (const a of await $.agent.list()) {
    loops.push({ cwd: a.cwd, loop: { id: a.id, ...(a.name ? { name: a.name } : {}), description: a.description, status: a.status, label: a.label, ...(a.parentId ? { parentId: a.parentId } : {}) } });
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

// a repository polled now, its events queued for the tick to deliver; a poll already in flight is waited on instead
function pollNow($: $, r: Runtime, repo: RepoName, pinned: number[]): Promise<void> {
  const held = r.inflight.get(repo);
  if (held) return held;
  const run = $.clock
    .now()
    .then((now) => pollRepo($, r, repo, pinned, now))
    .then((events) => void r.pending.push(...events))
    .finally(() => r.inflight.delete(repo));
  r.inflight.set(repo, run);
  return run;
}

async function pollRepo($: $, r: Runtime, repo: RepoName, pinned: number[], now: number): Promise<ScoutEvent[]> {
  let p = r.pollers.get(repo);
  if (!p) r.pollers.set(repo, (p = new RepoPoller(repo, r.gh, STALL_MS)));
  try {
    const out = await p.poll(await forgeOf($, r, repo), now, pinned);
    r.forges.set(repo, out.forge);
    if (out.changed) await update($, memberOf(forgeFamily, { requestId: repo }), () => out.forge);
    r.schedule.set(repo, afterPoll(r.schedule.get(repo), now, { ok: true, active: pinned.length > 0 || busy(out.forge) }));
    return out.events;
  } catch (error) {
    const s = afterPoll(r.schedule.get(repo), now, { ok: false, error });
    r.schedule.set(repo, s);
    $.ui.log(`scout: ${repo} poll failed (${s.failures}${s.unreadable ? ', unreadable' : ''}): ${s.error}`, { to: 'debug' });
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

// an agent's work inferred by a small model, one call at a time per agent; asked again while in flight, it runs once
// more after
async function infer($: $, r: Runtime, id: string): Promise<void> {
  if (r.inferring.has(id)) return void r.again.add(id);
  r.inferring.add(id);
  try {
    do {
      r.again.delete(id);
      await inferOnce($, r, id);
    } while (r.again.has(id));
  } catch (e) {
    $.ui.log(`scout: inferring ${id} failed: ${(e as Error).message}`, { to: 'debug' });
  } finally {
    r.inferring.delete(id);
  }
}

async function inferOnce($: $, r: Runtime, id: string): Promise<void> {
  const info = (await $.agent.list()).find((a) => a.id === id);
  const at = r.seats.find((s) => s.loop.id === id);
  if (!info || !at) return;
  const seat: Seat = { ...at, loop: { ...at.loop, description: info.description, status: info.status, label: info.label } };
  const queue = await read($, queueAtom);
  if (settled(workOf(seat, queue, r.forges))) return;
  const choices = choicesOf(rowsOf(queue, r.forges, r.seats, []));
  const recent = await $.session.messages({ agentId: id, last: MESSAGES_READ }).catch(() => undefined);
  const tools = recent && !('deny' in recent) ? recent.flatMap((m) => m.toolUses.map((t) => toolLine(t.tool, t.input))) : [];
  const res = await $.model
    .complete({ model: MODEL, system: SYSTEM, prompt: promptOf({ loop: seat.loop, tools, choices }), effort: 'low', maxTokens: MAX_TOKENS, timeoutMs: TIMEOUT_MS })
    .catch((e: Error) => void $.ui.log(`scout: inference refused: ${e.message}`, { to: 'debug' }));
  if (res) await update($, spendAtom, (s) => spent(s, res.usage));
  const now = await $.clock.now();
  // every attempt is kept with the summary it read, so that summary is not asked about again; a call without an answer
  // keeps what was inferred before
  await update($, guessesAtom, (cur) => {
    const prev = cur[id];
    const got = res?.isAnswered ? parseReply(res.text, new Set(choices.map((c) => c.id))) : { ...(prev?.entry ? { entry: prev.entry } : {}), ...(prev?.text ? { text: prev.text } : {}) };
    return { ...cur, [id]: { label: info.label, at: now, ...got } };
  });
  await update($, stampAtom, (n) => n + 1);
}

// inferences kept only for agents no other source places, and asked for an agent whose progress summary moved since
// its last one (an agent with no summary yet reads as its description). a turn's end asks too, from its own hook
async function inferences($: $, r: Runtime, queue: readonly Entry[]): Promise<void> {
  const guesses = await read($, guessesAtom);
  const open = new Set<string>();
  for (const s of r.seats) {
    const id = s.loop.id;
    if (id === undefined || settled(workOf(s, queue, r.forges))) continue;
    open.add(id);
    const g = guesses[id];
    if (r.infer && isLive(s.loop) && !r.inferring.has(id) && (g?.label ?? s.loop.description) !== s.loop.label) void infer($, r, id);
  }
  if (Object.keys(guesses).some((id) => !open.has(id))) await update($, guessesAtom, (cur) => Object.fromEntries(Object.entries(cur).filter(([id]) => open.has(id))));
}

// one pass: where the loops sit, which repositories are due, what they told and to whom, and the queue that follows
async function tick($: $, r: Runtime): Promise<void> {
  if (r.ticking) return;
  r.ticking = true;
  try {
    const now = await $.clock.now();
    const seats = await seatsOf($, r);
    const moved = JSON.stringify(seats) !== JSON.stringify(r.seats);
    r.seats = seats;
    const queue = await read($, queueAtom);
    const subs = await read($, subsAtom);
    const repos = reposOf(queue, subs.map((s) => s.repo), r.seats);
    let polled = r.pending.length > 0;
    for (const repo of repos) {
      await forgeOf($, r, repo);
      if ((r.schedule.get(repo)?.nextAt ?? 0) > now) continue;
      polled = true;
      await pollNow($, r, repo, pinnedOf(queue, r.seats, repo));
    }
    const events = r.pending.splice(0);
    const left = await deliver(r, events, subs, now);
    if (left.length !== subs.length) await update($, subsAtom, (cur) => cur.filter((s) => left.some((k) => k.id === s.id) || !subs.some((o) => o.id === s.id)), { lasts: 'transcript' });
    const next = reconcile(queue, r.seats, r.forges, now);
    if (JSON.stringify(next) !== JSON.stringify(queue)) await update($, queueAtom, (cur) => (JSON.stringify(cur) === JSON.stringify(queue) ? next : reconcile(cur, r.seats, r.forges, now)), { lasts: 'transcript' });
    await inferences($, r, next);
    if (events.length) await update($, feedAtom, (f) => [...f, ...events].slice(-FEED_MAX));
    if (polled || moved) await update($, stampAtom, (n) => n + 1);
    $.ui.status(statusText(rowsOf(next, r.forges, r.seats, [])));
  } catch (e) {
    $.ui.log(`scout: tick failed: ${(e as Error).message}`, { to: 'debug' });
  } finally {
    r.ticking = false;
  }
}

function toolEnv($: $, r: Runtime, now: number): ToolEnv {
  return {
    now: () => now,
    gh: r.gh,
    home: () => r.seats.find((s) => s.loop.id === undefined)?.repo,
    queue: () => read($, queueAtom),
    setQueue: async (change) => void (await update($, queueAtom, change, { lasts: 'transcript' })),
    subscriptions: () => read($, subsAtom),
    setSubscriptions: async (change) => void (await update($, subsAtom, change, { lasts: 'transcript' })),
    forge: async (repo, fresh = false) => {
      if (fresh || !(await forgeOf($, r, repo))) {
        await pollNow($, r, repo, pinnedOf(await read($, queueAtom), r.seats, repo));
      }
      const f = r.forges.get(repo);
      if (!f) throw new Error(`${repo} could not be read: ${r.schedule.get(repo)?.error ?? 'unknown error'}`);
      return f;
    },
    rows: async () => rowsOf(await read($, queueAtom), r.forges, r.seats, await read($, feedAtom), await read($, guessesAtom)),
    feed: () => read($, feedAtom),
    id: () => `w${crypto.randomUUID().slice(0, 6)}`,
    agents: async () => (await $.agent.list()).map((a) => ({ id: a.id, ...(a.name ? { name: a.name } : {}), status: a.status })),
    spend: async () => (r.infer ? read($, spendAtom) : undefined),
  };
}

function mailbox($: $): Mailbox {
  return new Mailbox({
    now: () => $.clock.now(),
    save: async (letters) => void (await update($, lettersAtom, () => letters)),
    submit: async (text) => (await $.prompt.submit({ text })).drop === undefined,
    send: async (agent, text) => {
      const sent = await $.session.send({ to: { agentId: agent }, text });
      return sent.isDelivered ? undefined : sent.reason;
    },
    orphan: async (agent) => void (await update($, subsAtom, (subs) => subs.filter((s) => s.agent !== agent), { lasts: 'transcript' })),
    status: async (agent) => (await $.agent.list()).find((a) => a.id === agent)?.status,
    after: (ms, fn) => $.clock.after(ms, () => void fn()),
    log: (line) => $.ui.log(line, { to: 'debug' }),
  });
}

// rows of segments as text lines, each cut to the pane's width
// one row of the pane: a button when it copies a link or opens a tab, plain text otherwise
function drawRow($: $, e: Parameters<$['ui']['resolve']>[0], row: Row, key: string) {
  const { Button, Text } = $.ui.resolve(e);
  const parts = row.map((g) => <Text {...(g.color ? { color: g.color } : {})} dimColor={g.dim ?? false} bold={g.bold ?? false}>{g.text}</Text>);
  const url = row.find((g) => g.url)?.url;
  const to = row.find((g) => g.to)?.to;
  if (url) return <Button key={key} plain onPress={(press) => $.ui.copy({ text: url, surface: press.surface })}>{parts}</Button>;
  if (to) return <Button key={key} plain onPress={() => update($, tabAtom, () => to)}>{parts}</Button>;
  return <Text wrap="truncate-end">{row.length ? parts : ' '}</Text>;
}

// the pane: the tab bar, a rule and the open tab's title held at the top, and the tab's rows in the part that scrolls
function drawPane($: $, e: Parameters<$['ui']['resolve']>[0], tab: Tab, counts: Record<Exclude<Tab, 'all'>, number>, title: Row, rows: Row[], cols: number) {
  const { Box, Button, Text } = $.ui.resolve(e);
  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        {TABS.map((t, k) => (
          <Box flexDirection="row">
            {k ? <Text> </Text> : null}
            <Button key={`tab:${t}`} plain hotkey={String(k + 1)} dimColor={t !== tab} label={t === 'all' ? t : `${t} ${counts[t]}`} onPress={() => update($, tabAtom, () => t)} />
          </Box>
        ))}
      </Box>
      <Text dimColor>{'─'.repeat(Math.max(1, cols))}</Text>
      {drawRow($, e, title, 'title')}
      <Text> </Text>
      <Box flexDirection="column" overflowY="scroll">
        {rows.map((row, k) => drawRow($, e, row, `${tab}:${k}`))}
      </Box>
    </Box>
  );
}

export const register: Register = (on, options) => {
  const inferOn = options.infer !== false;

  on('session.start', async ($, e, next) => {
    const started = await next(e);
    rt?.timers.forEach((t) => t.cancel());
    rt?.mailbox.stop();
    const r: Runtime = { gh: client($), pollers: new Map(), schedule: new Map(), remotes: new Map(), seats: [], forges: new Map(), mailbox: mailbox($), inflight: new Map(), pending: [], ticking: false, timers: [], infer: inferOn, inferring: new Set(), again: new Set() };
    rt = r;
    await r.mailbox.restore(await read($, lettersAtom));
    for (const t of TOOLS) await $.tool.register({ name: t.name, description: t.description, inputSchema: t.inputSchema, ...t.placement });
    await $.command.register({ name: PLUGIN, description: 'scout: open the pane of the queue, PRs, CI and events' });
    void $.ui.open({ id: PANE, title: 'scout' });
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

  for (const t of TOOLS) {
    on('tool.call', { tool: `mcp__${PLUGIN}__${t.name}` }, async ($, e) => {
      const r = rt;
      if (!r) return { deny: 'scout is starting; call it again in a moment' };
      if (!r.seats.length) r.seats = await seatsOf($, r);
      try {
        return { result: [{ type: 'text' as const, text: await t.run(toolEnv($, r, await $.clock.now()), e as unknown as Record<string, unknown>, e.agentId) }] };
      } catch (err) {
        return { deny: `scout ${t.name}: ${(err as Error).message}` };
      }
    }).catch(() => ({ deny: 'scout failed inside its tool hook' }));
  }

  // an agent's row in the agent list says what it is on, its pr and ci, then its status, age and tokens. an agent scout
  // knows nothing of keeps the engine's row, and a body the person's settings set is left as it is
  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    const r = rt;
    if (!r) return next(e);
    await read($, stampAtom);
    const queue = await read($, queueAtom);
    const guesses = await read($, guessesAtom);
    const work = (id: string) => {
      const seat = r.seats.find((s) => s.loop.id === id);
      return seat ? agentRows(seat, queue, r.forges, r.seats, guesses) : [];
    };
    const rows = work(e.props.id);
    if (!rows.length) return next(e);
    const tag = workTag(rows);
    const label = e.props.label.startsWith(tag) ? e.props.label : `${tag} · ${e.props.label}`;
    let depth = 0;
    for (let p = e.props.parentId; p !== undefined; p = r.seats.find((s) => s.loop.id === p)?.loop.parentId) depth++;
    const layout = agentLayout(e.props.rowIds.map(work).filter((w) => w.length), e.props.columns ?? ROW_COLS);
    const body = e.props.body ?? ansi(agentRow({ rows, status: e.props.status, startTime: e.props.startTime, tokenCount: e.props.tokenCount, now: await $.clock.now(), depth }, layout));
    return next({ ...e, props: { ...e.props, label, body } });
  });

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Text } = $.ui.resolve(e);
    await read($, stampAtom);
    const r = rt;
    if (!r) return <Text dimColor>scout is starting</Text>;
    const queue = await read($, queueAtom);
    const feed = await read($, feedAtom);
    const subs = await read($, subsAtom);
    const problems = pollProblems(r.schedule, reposOf(queue, subs.map((s) => s.repo), r.seats));
    const tab = await read($, tabAtom);
    const input = { rows: rowsOf(queue, r.forges, r.seats, feed, await read($, guessesAtom)), feed, subs, now: await $.clock.now(), height: Math.max(8, e.props.scroll.bodyRows - 4), cols: e.props.bodyColumns, ...problems };
    return drawPane($, e, tab, tabCounts(input), tabTitle(input, tab), paneRows(input, tab), e.props.bodyColumns);
  });

  on('command.run', { command: PLUGIN }, async ($) => {
    const opened = await $.ui.open({ id: PANE, title: 'scout', focus: true });
    return { text: opened.isPlaced ? 'scout pane open' : `scout pane waits: ${opened.reason}` };
  });

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) rt?.mailbox.turnStarted();
    return next(e);
  });

  on('turn.complete', async ($, e, next) => {
    const out = await next(e);
    if (rt) {
      if (e.agentId === undefined) await rt.mailbox.turnEnded();
      else {
        await rt.mailbox.agentEnded(e.agentId);
        if (rt.infer) void infer($, rt, e.agentId);
      }
    }
    return out;
  });
};
