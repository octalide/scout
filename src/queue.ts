import { isDone, isPassing, verdictOf } from './checks.ts';
import { isRepoName, type Names, refName, reposNamed } from './repo.ts';
import type { Check, Condition, Entry, Forge, Guess, Issue, Job, Pull, RepoName, ScoutEvent, Subscription, Verdict } from './types.ts';
import { globMatch } from './watch.ts';
import { branchIssue, isLive, issueOfBranch, type Loop, loopKey, MAIN, namedRefs, pullFor, refKeys, covers, sameWork, type Seat } from './work.ts';

// done entries kept for the conversation, the oldest dropped past this
export const DONE_KEPT = 200;

export type EntryState = 'done' | 'active' | 'queued';

export function stateOf(e: Entry): EntryState {
  return e.doneAt !== undefined ? 'done' : e.startedAt !== undefined ? 'active' : 'queued';
}

export const entryName = (e: Entry, names: Names): string => (e.issue ? refName(names, e.issue.repo, e.issue.number) : (e.text ?? e.id));

// every repository the session shows: its queue's, its subscriptions', its events' and its checkout's. one view names
// them all, and a reference by name alone is read against them
export function sessionRepos(queue: readonly Entry[], subs: readonly Subscription[], feed: readonly ScoutEvent[], home: RepoName | undefined): RepoName[] {
  const out = new Set<RepoName>(home ? [home] : []);
  for (const e of queue) {
    if (e.issue) out.add(e.issue.repo);
    if (e.when) out.add(e.when.repo);
  }
  for (const s of subs) out.add(s.repo);
  for (const e of feed) out.add(e.repo);
  return [...out];
}

// the repositories a queue's entries and conditions are in, those a seat's words may name by name alone
const queueRepos = (queue: readonly Entry[]): RepoName[] => queue.flatMap((e) => [...(e.issue ? [e.issue.repo] : []), ...(e.when ? [e.when.repo] : [])]);

// the repository a name means: owner/name as written, else the one repository known by that name
export function resolveRepo(name: string, known: readonly RepoName[]): RepoName {
  const found = reposNamed(name, known);
  if (found.length === 1) return found[0]!;
  throw new Error(found.length ? `${name} could be ${found.join(' or ')}: write owner/name` : `this session knows no repository named ${name}: write owner/name`);
}

// an issue as a call spells it: owner/repo#12, repo#12 for a repository the session knows by that name, or #12 or 12 in
// the home repository
export function parseIssue(text: string, home: RepoName | undefined, known: readonly RepoName[]): { repo: RepoName; number: number } | undefined {
  const m = /^(?:([\w.-]+(?:\/[\w.-]+)?)?#)?(\d+)$/.exec(text.trim());
  if (!m) return undefined;
  const n = m[2]!;
  if (m[1] === undefined) {
    if (!home || !isRepoName(home)) throw new Error(`${text} names no repository: write owner/repo#${n}`);
    return { repo: home, number: Number(n) };
  }
  return { repo: resolveRepo(m[1], home ? [home, ...known] : known), number: Number(n) };
}

// a step's condition as a call spells it: release [owner/repo] <tag glob>, or merged [owner/repo]#<pr>
export function parseCondition(text: string, home: RepoName | undefined, known: readonly RepoName[]): Condition {
  const [kind = '', ...rest] = text.trim().split(/\s+/);
  const need = (repo: string | undefined): RepoName => {
    if (repo !== undefined) return resolveRepo(repo, home ? [home, ...known] : known);
    if (!home || !isRepoName(home)) throw new Error(`condition ${text} names no repository`);
    return home;
  };
  if (kind === 'release') {
    const [a, b] = rest;
    if (!a) throw new Error('release takes a tag glob: release v0.2.*');
    return b ? { kind, repo: need(a), glob: b } : { kind, repo: need(undefined), glob: a };
  }
  if (kind === 'merged') {
    const ref = parseIssue(rest.join(''), home, known);
    if (!ref) throw new Error('merged takes a pr: merged #14 or merged owner/repo#14');
    return { kind, repo: ref.repo, pr: ref.number };
  }
  throw new Error('a condition is release [owner/repo] <tag glob> or merged [owner/repo]#<pr>');
}

export function conditionText(c: Condition, names: Names): string {
  return c.kind === 'release' ? `on release ${names(c.repo)} ${c.glob}` : `on merge of ${refName(names, c.repo, c.pr)}`;
}

// the entry a call names: its id, or the issue it is about, a name alone read against the queue's repositories
export function findEntry(queue: readonly Entry[], ref: string, home: RepoName | undefined): Entry | undefined {
  const byId = queue.find((e) => e.id === ref.trim());
  if (byId) return byId;
  const issue = /^[\w./-]*#?\d+$/.test(ref.trim()) ? parseIssue(ref, home, queue.flatMap((e) => (e.issue ? [e.issue.repo] : []))) : undefined;
  return issue ? queue.find((e) => e.issue?.repo === issue.repo && e.issue.number === issue.number) : undefined;
}

export function nextId(queue: readonly Entry[]): string {
  const n = queue.reduce((m, e) => Math.max(m, Number(e.id.slice(1)) || 0), 0);
  return `q${n + 1}`;
}

// where new or moved entries go among the waiting ones: end, top, or before or after another entry
export type Place = { at: 'end' | 'top' } | { at: 'before' | 'after'; ref: Entry };

// entries placed in the queue. done and active entries keep where they are; order matters among the waiting
export function place(queue: readonly Entry[], entries: readonly Entry[], where: Place): Entry[] {
  const ids = new Set(entries.map((e) => e.id));
  const rest = queue.filter((e) => !ids.has(e.id));
  let at: number;
  if (!('ref' in where)) {
    const first = rest.findIndex((e) => stateOf(e) === 'queued');
    at = where.at === 'end' || first < 0 ? rest.length : first;
  } else {
    const ref = where.ref;
    const i = rest.findIndex((e) => e.id === ref.id);
    if (i < 0) throw new Error(`${ref.id} is one of the entries being placed`);
    at = where.at === 'before' ? i : i + 1;
  }
  return [...rest.slice(0, at), ...entries, ...rest.slice(at)];
}

// the oldest done entries past the cap go
export function trim(queue: readonly Entry[]): Entry[] {
  const done = queue.filter((e) => stateOf(e) === 'done').sort((a, b) => (a.doneAt ?? 0) - (b.doneAt ?? 0));
  const drop = new Set(done.slice(0, Math.max(0, done.length - DONE_KEPT)).map((e) => e.id));
  return drop.size ? queue.filter((e) => !drop.has(e.id)) : [...queue];
}

const issueIn = (forges: ReadonlyMap<RepoName, Forge>, i: { repo: RepoName; number: number }): Issue | undefined => forges.get(i.repo)?.issues.find((x) => x.number === i.number);

// the labels that hold an issue back from inference: the tracker never starts or adds one that carries them
export const HELD_LABELS: readonly string[] = ['parked', 'blocked'];

// the label holding an issue back, as the forge last read it
export function heldLabel(issue: Issue | undefined): string | undefined {
  return issue?.labels.map((l) => l.toLowerCase()).find((l) => HELD_LABELS.includes(l));
}

// whether the forge knows a reference as an open issue, so a pr number, a stray one or a finished one in an agent's
// name adds nothing
export const openIssue = (forges: ReadonlyMap<RepoName, Forge>) => (i: { repo: RepoName; number: number }): boolean => issueIn(forges, i)?.state === 'open';

// the entries queue start last gave an agent, while they are under way
export function heldBy(queue: readonly Entry[], agent: string | undefined): Entry[] {
  return agent === undefined ? [] : queue.filter((e) => stateOf(e) === 'active' && e.agents?.includes(agent));
}

// the queue with an agent given the entries named, and taken off the open entries it held before. a finished entry
// keeps the agents that held it
export function assign(queue: readonly Entry[], ids: ReadonlySet<string>, agent: string): Entry[] {
  return queue.map((e) => {
    if (stateOf(e) === 'done') return e;
    const rest = (e.agents ?? []).filter((a) => a !== agent);
    const agents = ids.has(e.id) ? [...rest, agent] : rest;
    if (agents.join() === (e.agents ?? []).join()) return e;
    const { agents: _, ...base } = e;
    return agents.length ? { ...base, agents } : base;
  });
}

type Ref = { repo: RepoName; number: number };

// agent id -> what a small model last read it as working on
export type Guesses = Readonly<Record<string, Guess>>;

// what a seat works on, from the strongest word to the weakest, each source alone: the entries its agent was given, else
// what its agent's name or description names (the open issues, and the open steps whose text names one of the same
// references or the same work in its words), else the issue its own branch names and the open entries whose pr head it
// sits on, else what a model inferred. an issue github moved counts where it went. a subagent that sits where its
// parent does has no branch of its own. an assignment is optional and, once made, outranks what the agent was named
// for. an inference is advisory: it labels and never starts, and any other source replaces it
export type Work = { held: Entry[]; issues: Ref[]; steps: Entry[]; guess?: { entry: Entry } | { text: string } };

export function workOf(s: Seat, queue: readonly Entry[], forges: ReadonlyMap<RepoName, Forge>, guesses: Guesses = {}): Work {
  const held = heldBy(queue, s.loop.id);
  if (held.length) return { held, issues: [], steps: [] };
  const named = namedWork(s, queue, forges);
  if (named.issues.length || named.steps.length) return { held, ...named };
  const issues: Ref[] = [];
  const b = branchIssue(s);
  if (b) issues.push(movedTo(forges, b) ?? b);
  for (const r of onHead(s, queue, forges)) if (!issues.some((x) => x.repo === r.repo && x.number === r.number)) issues.push(r);
  const g = issues.length ? undefined : guesses[loopKey(s.loop)];
  // an inferred entry counts while it is open
  const entry = g?.entry !== undefined ? queue.find((e) => e.id === g.entry && stateOf(e) !== 'done') : undefined;
  const w = { held, issues, steps: [] };
  return entry ? { ...w, guess: { entry } } : g?.text ? { ...w, guess: { text: g.text } } : w;
}

// what a subagent's name and description name: the open steps that name a reference it names or the same work in their
// words, and the open issues it names that no such step already covers
function namedWork(s: Seat, queue: readonly Entry[], forges: ReadonlyMap<RepoName, Forge>): { issues: Ref[]; steps: Entry[] } {
  if (s.loop.id === undefined) return { issues: [], steps: [] };
  const said = `${s.loop.name ?? ''} ${s.loop.description}`;
  const keys = refKeys(said, s.repo);
  const open = queue.filter((e) => stateOf(e) !== 'done');
  const steps = open.filter((e) => !e.issue && e.text !== undefined && ([...refKeys(e.text, s.repo)].some((k) => keys.has(k)) || covers(said, e.text)));
  const covered = new Set(steps.flatMap((e) => [...refKeys(e.text ?? '', s.repo)]));
  const isOpen = openIssue(forges);
  const issues = namedRefs(s, queueRepos(queue)).map((r) => movedTo(forges, r) ?? r).filter((r) => isOpen(r) && (open.some((e) => e.issue?.repo === r.repo && e.issue.number === r.number) || !covered.has(`${r.repo.split('/')[1]!.toLowerCase()}#${r.number}`)));
  return { issues, steps };
}

// the open entries whose pr's head branch a seat sits on, whatever the branch is named; none for an inherited directory
function onHead(s: Seat, queue: readonly Entry[], forges: ReadonlyMap<RepoName, Forge>): Ref[] {
  const f = s.repo ? forges.get(s.repo) : undefined;
  if (!f || s.branch === undefined || s.inherited) return [];
  return queue.flatMap((e) => (stateOf(e) !== 'done' && e.issue !== undefined && e.issue.repo === s.repo && pullFor(e.issue.number, f.pulls)?.head === s.branch ? [e.issue] : []));
}

// whether a source above inference already says what a seat is on, so a model is not asked
export const settled = (w: Work): boolean => w.held.length > 0 || w.issues.length > 0 || w.steps.length > 0;

// the rows an agent's work reads as: its held entries, else the entry of each issue it is on (the bare issue before the
// queue holds one), else what was inferred, marked so
export function agentRows(s: Seat, queue: readonly Entry[], forges: ReadonlyMap<RepoName, Forge>, seats: readonly Seat[], guesses: Guesses = {}): EntryRow[] {
  const w = workOf(s, queue, forges, guesses);
  if (w.guess) {
    const e = 'entry' in w.guess ? w.guess.entry : { id: '', text: w.guess.text, source: 'loop' as const, addedAt: 0 };
    return [{ ...rowOf(e, forges, seats, [], queue, guesses), inferred: true }];
  }
  const entries = w.held.length ? w.held : [...w.issues.map((i) => queue.find((e) => stateOf(e) !== 'done' && e.issue?.repo === i.repo && e.issue.number === i.number) ?? { id: '', issue: i, source: 'loop' as const, addedAt: 0 }), ...w.steps];
  return entries.map((e) => rowOf(e, forges, seats, [], queue, guesses));
}

// a change the tracker read from a loop's work, as the key a loop's undo of it is kept under
export type Change = { kind: 'start'; id: string } | { kind: 'add'; text: string } | { kind: 'add'; issue: Ref };

export function changeKey(c: Change): string {
  if (c.kind !== 'add') return `${c.kind} ${c.id}`;
  return 'issue' in c ? `add ${c.issue.repo}#${c.issue.number}` : `add ${c.text.toLowerCase()}`;
}

// the key an inferred entry's undo or removal is kept under: what the tracker did to it last
export function revertKey(e: Entry): string | undefined {
  if (!e.inferred) return undefined;
  if (e.source === 'model') return changeKey(e.issue ? { kind: 'add', issue: e.issue } : { kind: 'add', text: e.text ?? '' });
  return changeKey({ kind: 'start', id: e.id });
}

// what an entry is about in words: its issue's title, the title kept from it, or a step's text
export const titleOf = (e: Entry, forges: ReadonlyMap<RepoName, Forge>): string => (e.issue ? (issueIn(forges, e.issue)?.title ?? e.title ?? '') : (e.text ?? ''));

// a step the tracker added and still holds: no queue call has taken it up
const trackedStep = (e: Entry): boolean => e.source === 'model' && e.inferred === true && !e.issue && !e.when && stateOf(e) !== 'done';

// the loop a reading came from and what it read the loop as on, for the steps that loop added. works: whether the
// window read showed work, not only bookkeeping (filing, retitling, labelling, commenting, queue calls)
export type ReadFrom = { loop: string; on?: { entry: string } | { text: string }; works?: boolean };

// the queue with the tracker's starts and adds made, each only where it still fits the entry as it stands now and a loop has not
// undone it before, and a line for each made. nothing starts or is added from a window of bookkeeping alone, and an
// issue labelled parked or blocked is never started or added. the tracker finishes no entry a loop or queue call made,
// which only its issue closing, its condition holding or a queue call ends. a step added is the reading loop's, and a
// step that loop added before ends once a reading shows it moved on: on another entry or other work, or adding a new step
export function applyChanges(queue: readonly Entry[], changes: readonly Change[], reverted: ReadonlySet<string>, forges: ReadonlyMap<RepoName, Forge>, now: number, names: Names, from?: ReadFrom): { queue: Entry[]; made: string[] } {
  let out = [...queue];
  const made: string[] = [];
  const added = new Set<string>();
  const finish = (e: Entry) => {
    out = out.map((x) => (x === e ? { ...x, startedAt: x.startedAt ?? now, doneAt: now, doneBy: 'inferred' as const, inferred: true as const } : x));
    made.push(`done ${e.id} ${entryName(e, names)}`);
  };
  const works = from?.works !== false;
  for (const c of changes) {
    if (reverted.has(changeKey(c)) || !works) continue;
    if (c.kind === 'add') {
      if ('issue' in c) {
        const i = c.issue;
        const read = issueIn(forges, i);
        if (read?.state !== 'open' || heldLabel(read) !== undefined || out.some((e) => e.issue?.repo === i.repo && e.issue.number === i.number && stateOf(e) !== 'done')) continue;
        const e: Entry = { id: nextId(out), issue: i, source: 'model', inferred: true, addedAt: now, startedAt: now };
        out = [...out, e];
        made.push(`added ${e.id} ${entryName(e, names)}`);
      } else {
        const t = c.text.toLowerCase();
        // no step for work an entry, open or done, already names
        if (out.some((e) => { const w = titleOf(e, forges); return w.toLowerCase() === t || sameWork(w, c.text); })) continue;
        const e: Entry = { id: nextId(out), text: c.text, source: 'model', inferred: true, ...(from ? { loop: from.loop } : {}), addedAt: now, startedAt: now };
        out = [...out, e];
        added.add(e.id);
        made.push(`added ${e.id} ${c.text}`);
      }
      continue;
    }
    const e = out.find((x) => x.id === c.id);
    if (!e) continue;
    if (c.kind === 'start' && stateOf(e) === 'queued' && heldLabel(e.issue ? issueIn(forges, e.issue) : undefined) === undefined) {
      out = out.map((x) => (x === e ? { ...x, startedAt: now, inferred: true as const } : x));
      made.push(`started ${e.id} ${entryName(e, names)}`);
    }
  }
  if (from) {
    const on = from.on;
    for (const e of out.filter((x) => trackedStep(x) && x.loop === from.loop && !added.has(x.id))) {
      const still = on === undefined ? added.size === 0 : 'entry' in on ? on.entry === e.id : on.text.toLowerCase() === (e.text ?? '').toLowerCase() || sameWork(on.text, e.text ?? '');
      if (!still) finish(e);
    }
  }
  return { queue: out, made };
}

// what the forge says finished an open entry, and when
function finished(e: Entry, forges: ReadonlyMap<RepoName, Forge>): Pick<Entry, 'doneAt' | 'doneBy'> | undefined {
  if (e.issue) {
    const i = issueIn(forges, e.issue);
    if (i?.state === 'closed') return { doneAt: Date.parse(i.closedAt ?? i.updatedAt), doneBy: 'closed' };
  }
  const c = e.when;
  if (c?.kind === 'release') {
    const r = forges.get(c.repo)?.releases.find((x) => x.publishedAt !== undefined && Date.parse(x.publishedAt) >= e.addedAt && globMatch(c.glob, x.tag));
    if (r) return { doneAt: Date.parse(r.publishedAt!), doneBy: 'released' };
  }
  if (c?.kind === 'merged') {
    const p = forges.get(c.repo)?.pulls.find((x) => x.number === c.pr && x.state === 'merged');
    if (p) return { doneAt: Date.parse(p.closedAt ?? p.updatedAt), doneBy: 'merged' };
  }
  return undefined;
}

// an entry its issue's closing finished, open again once the forge reads that issue reopened: under way while a live
// agent it was given holds nothing newer, else waiting, for a loop on its branch or named for it to start again. one marked
// done by a queue call stays done, and so does one whose issue another open entry, or a later finished one, holds
function reopened(e: Entry, queue: readonly Entry[], forges: ReadonlyMap<RepoName, Forge>, live: ReadonlySet<string>): Entry {
  const i = e.issue;
  if (e.doneBy !== 'closed' || !i || issueIn(forges, i)?.state !== 'open') return e;
  const later = (o: Entry) => stateOf(o) !== 'done' || (o.doneAt ?? 0) > (e.doneAt ?? 0);
  if (queue.some((o) => o !== e && o.issue?.repo === i.repo && o.issue.number === i.number && later(o))) return e;
  const { doneAt: _d, doneBy: _b, startedAt, agents, ...rest } = e;
  // an agent holds one entry at most: one given other work since does not take this back
  const held = (agents ?? []).filter((a) => live.has(a) && !queue.some((o) => o !== e && stateOf(o) !== 'done' && o.agents?.includes(a)));
  return held.length && startedAt !== undefined ? { ...rest, startedAt, agents: held } : rest;
}

// the queue after a look at where the loops sit and what the forge says. a live loop on an issue's branch, or an agent
// named for the issue, starts its entry, or adds one started when the queue lacks it (unless the issue already closed); the forge finishes entries
// whose issue closed or whose condition held. an open issue entry keeps its issue's title as the forge last gave it, so a finished one still reads by it once the
// forge stops reading the issue. a step the tracker added and still holds ends with the loop it came from, and goes
// once another entry names the same work: the queue now holds that work as the loops or the queue call put it
export function reconcile(queue: readonly Entry[], seats: readonly Seat[], forges: ReadonlyMap<RepoName, Forge>, now: number): Entry[] {
  const live = new Set(seats.filter((s) => isLive(s.loop)).map((s) => loopKey(s.loop)));
  let out = rekeyed(queue, forges).map((e, _, all) => {
    if (stateOf(e) === 'done') return reopened(e, all, forges, live);
    const t = e.issue ? issueIn(forges, e.issue)?.title : undefined;
    const titled = t !== undefined && t !== e.title ? { ...e, title: t } : e;
    const end = finished(titled, forges) ?? (trackedStep(titled) && titled.loop !== undefined && titled.loop !== MAIN && !live.has(titled.loop) ? { doneAt: now, doneBy: 'inferred' as const } : undefined);
    return end ? { ...titled, ...end, startedAt: titled.startedAt ?? end.doneAt } : titled;
  });
  out = out.filter((e) => !trackedStep(e) || !out.some((o) => o !== e && !trackedStep(o) && sameWork(titleOf(o, forges), e.text ?? '')));
  out = heldBack(out, seats, forges);
  for (const s of seats) {
    if (!isLive(s.loop)) continue;
    const w = workOf(s, out, forges);
    const steps = new Set(w.steps.filter((e) => stateOf(e) === 'queued').map((e) => e.id));
    if (steps.size) out = out.map((e) => (steps.has(e.id) ? { ...e, startedAt: now } : e));
    for (const at of w.issues) {
      const mine = (e: Entry) => e.issue?.repo === at.repo && e.issue.number === at.number;
      const held = out.find((e) => mine(e) && stateOf(e) !== 'done') ?? out.find(mine);
      if (held) {
        if (stateOf(held) === 'queued') out = out.map((e) => (e === held ? { ...e, startedAt: now } : e));
        continue;
      }
      if (issueIn(forges, at)?.state === 'closed') continue;
      out.push({ id: nextId(out), issue: at, source: 'loop', addedAt: now, startedAt: now });
    }
  }
  return trim(out);
}

// the queue with each open issue entry answering to a parked or blocked label: an entry under way that no live loop
// works on goes back to waiting while its issue carries the label, unless a queue call started it under that label
// (its held mark). one a live loop still works on stays under way until that loop is done. an entry whose issue lost
// the label loses the mark, and an issue the forge has not read changes nothing
function heldBack(queue: readonly Entry[], seats: readonly Seat[], forges: ReadonlyMap<RepoName, Forge>): Entry[] {
  const live = seats.filter((s) => isLive(s.loop));
  return queue.map((e) => {
    const read = e.issue && stateOf(e) !== 'done' ? issueIn(forges, e.issue) : undefined;
    if (!read) return e;
    const label = heldLabel(read);
    if (label === undefined) {
      if (e.held === undefined) return e;
      const { held: _, ...rest } = e;
      return rest;
    }
    if (e.held === label || stateOf(e) !== 'active') return e;
    const i = e.issue!;
    const worked = live.some((s) => {
      const w = workOf(s, queue, forges);
      return w.held.some((h) => h.id === e.id) || w.issues.some((x) => x.repo === i.repo && x.number === i.number);
    });
    if (worked) return e;
    const { startedAt: _s, agents: _a, inferred: _i, held: _h, ...rest } = e;
    return rest;
  });
}

// where github moved an issue, following a transfer of a transfer
function movedTo(forges: ReadonlyMap<RepoName, Forge>, i: Ref): Ref | undefined {
  let at: Ref | undefined;
  for (let hop = 0, cur = i; hop < 5; hop++) {
    const to = forges.get(cur.repo)?.moved?.[cur.number];
    if (!to) break;
    at = cur = to;
  }
  return at;
}

// the queue with each entry whose issue was transferred keyed by its new reference, its id, state, title and the rest
// kept. one whose new reference another entry already holds goes, that entry holding the work
function rekeyed(queue: readonly Entry[], forges: ReadonlyMap<RepoName, Forge>): Entry[] {
  const out: Entry[] = [];
  for (const e of queue) {
    const to = e.issue ? movedTo(forges, e.issue) : undefined;
    if (!to) out.push(e);
    else if (!queue.some((o) => o.issue?.repo === to.repo && o.issue.number === to.number)) out.push({ ...e, issue: to });
  }
  return out;
}

// one entry joined with the forge, the loops on it and its latest event
export type EntryRow = {
  entry: Entry;
  state: EntryState;
  title: string;
  issue?: Issue;
  pull?: Pull;
  verdict: Verdict;
  checks: Check[];
  // jobs of the pr head's runs that are running or failed, with their current step
  jobs: Job[];
  loops: Loop[];
  // live loops a model inferred are on it, which no other source places
  guessed: Loop[];
  // the row is an agent's inferred work rather than what it was given or named for
  inferred?: true;
  branch?: string;
  last?: ScoutEvent;
};

// whether an event is about an entry: its issue or pr, or the release or pr its condition waits on
export function eventFor(entry: Entry, pull: Pull | undefined, e: ScoutEvent): boolean {
  if (entry.issue && e.repo === entry.issue.repo && (e.issue === entry.issue.number || (pull !== undefined && e.pr === pull.number))) return true;
  const c = entry.when;
  if (c && e.repo === c.repo) return c.kind === 'release' ? e.kind === 'release' && e.tag !== undefined && globMatch(c.glob, e.tag) : e.pr === c.pr;
  return false;
}

export function rowOf(entry: Entry, forges: ReadonlyMap<RepoName, Forge>, seats: readonly Seat[], feed: readonly ScoutEvent[], queue: readonly Entry[] = [entry], guesses: Guesses = {}): EntryRow {
  const f = entry.issue ? forges.get(entry.issue.repo) : undefined;
  const n = entry.issue?.number;
  const issue = entry.issue ? issueIn(forges, entry.issue) : undefined;
  const pull = f && n !== undefined ? pullFor(n, f.pulls) : undefined;
  const checks = pull?.state === 'open' ? pull.checks : [];
  const runs = new Set(checks.map((c) => c.run).filter((r): r is number => r !== undefined));
  const jobs = (f?.runs ?? []).filter((r) => runs.has(r.id)).flatMap((r) => r.jobs ?? []).filter((j) => !isDone(j.state) || !isPassing(j.state));
  const i = entry.issue;
  const on: Seat[] = [];
  const guessed: Loop[] = [];
  for (const s of seats) {
    if (!isLive(s.loop)) continue;
    const w = workOf(s, queue, forges, guesses);
    if (w.held.length) {
      if (w.held.some((h) => h.id === entry.id)) on.push(s);
    } else if (i !== undefined && w.issues.some((x) => x.repo === i.repo && x.number === i.number)) on.push(s);
    else if (w.steps.some((x) => x.id === entry.id)) on.push(s);
    else if (w.guess && 'entry' in w.guess && w.guess.entry.id === entry.id) guessed.push(s.loop);
  }
  const last = [...feed].reverse().find((e) => eventFor(entry, pull, e));
  // a named agent's branch may be any; only one that names the issue is its branch
  const branch = pull?.head ?? on.find((s) => s.branch !== undefined && n !== undefined && issueOfBranch(s.branch) === n)?.branch;
  return {
    entry,
    state: stateOf(entry),
    // never the reference: an issue whose title scout has not read has none yet
    title: issue?.title ?? entry.title ?? entry.text ?? (entry.issue ? '' : entry.id),
    ...(issue ? { issue } : {}),
    ...(pull ? { pull } : {}),
    verdict: verdictOf(checks),
    checks,
    jobs,
    loops: on.map((s) => s.loop),
    guessed,
    ...(branch ? { branch } : {}),
    ...(last ? { last } : {}),
  };
}

// how long a step with no condition stays under way with nothing on it before it reads as stale
export const STALE_MS = 60 * 60_000;

// a step under way that nothing will finish on its own: no condition, no loop on it, live or inferred, and started
// over STALE_MS ago. only a queue call ends one, so it is shown for someone to mark done or give a condition
export function isStale(row: EntryRow, now: number): boolean {
  const e = row.entry;
  return row.state === 'active' && !e.issue && !e.when && !row.loops.length && !row.guessed.length && now - (e.startedAt ?? now) > STALE_MS;
}

export function rowsOf(queue: readonly Entry[], forges: ReadonlyMap<RepoName, Forge>, seats: readonly Seat[], feed: readonly ScoutEvent[], guesses: Guesses = {}): EntryRow[] {
  return queue.map((e) => rowOf(e, forges, seats, feed, queue, guesses));
}

// the repositories worth polling: those of open entries and their conditions, the subscriptions, the live loops and
// the issues their agents are named for
export function reposOf(queue: readonly Entry[], subscribed: readonly RepoName[], seats: readonly Seat[]): RepoName[] {
  const out = new Set<RepoName>();
  for (const e of queue) {
    if (stateOf(e) === 'done') continue;
    if (e.issue) out.add(e.issue.repo);
    if (e.when) out.add(e.when.repo);
  }
  for (const r of subscribed) out.add(r);
  const known = queueRepos(queue);
  for (const s of seats) {
    if (!isLive(s.loop)) continue;
    if (s.repo) out.add(s.repo);
    for (const r of namedRefs(s, known)) out.add(r.repo);
  }
  return [...out].sort();
}

// issue numbers per repository whose state matters, read by number when the snapshot misses them: every open entry's
// issue, and those live agents are named for, so a name resolves to an issue or to nothing
export function pinnedOf(queue: readonly Entry[], seats: readonly Seat[], repo: RepoName): number[] {
  const out = new Set(queue.filter((e) => stateOf(e) !== 'done' && e.issue?.repo === repo).map((e) => e.issue!.number));
  for (const s of seats) if (isLive(s.loop)) for (const r of namedRefs(s, queueRepos(queue))) if (r.repo === repo) out.add(r.number);
  return [...out].sort((a, b) => a - b);
}
