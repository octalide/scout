import { isDone } from './checks.ts';
import { ago, cells, clipCells, cutCells, INFERRED, oneLine, padCells, tokens } from './format.ts';
import { describeScope } from './scope.ts';
import type { ScoutEvent, Spend, Subscription, Verdict } from './types.ts';
import { type EntryRow, heldLabel, isStale } from './queue.ts';
import { type Names, refName } from './repo.ts';

// one run of text in a row, as the pane draws it; a row holding a `url` copies it when pressed, one holding `to`
// switches the pane to that tab
export type Segment = { text: string; color?: string; dim?: boolean; bold?: boolean; url?: string; to?: Tab };

// the pane's tabs: the overview, then one for each section with every entry in it
export const TABS = ['all', 'done', 'now', 'next', 'watching', 'events'] as const;
export type Tab = (typeof TABS)[number];
export type Row = Segment[];

const VERDICT: Record<Verdict, { mark: string; color?: string }> = {
  success: { mark: '●', color: 'green' },
  failure: { mark: '●', color: 'red' },
  pending: { mark: '◐', color: 'yellow' },
  none: { mark: '○' },
};

// where an entry points: its pr, else its issue
function urlOf(row: EntryRow): string | undefined {
  const i = row.entry.issue;
  return row.pull?.url ?? (i ? `https://github.com/${i.repo}/issues/${i.number}` : undefined);
}

// a row that copies its entry's link when pressed
function linked(row: Row, url: string | undefined): Row {
  const [first, ...rest] = row;
  return first && url ? [{ ...first, url }, ...rest] : row;
}

// an entry's name in the issue column: its issue reference, or `step`
function nameOf(row: EntryRow, names: Names): string {
  const i = row.entry.issue;
  return i ? refName(names, i.repo, i.number) : 'step';
}

// a step's completion condition, short enough for the pr column
function conditionShort(row: EntryRow): string {
  const c = row.entry.when;
  return !c ? '' : c.kind === 'release' ? `on ${c.glob}` : `on #${c.pr}`;
}

// the widths of the table's columns. agent holds its header and the widest marker, 0 when no entry shown is held
type Layout = { issue: number; title: number; pr: number; ci: number; agent: number };

const MARK = 3;
const GAP = 2;
const PR_W = 10;
const CI_W = 5;

// every column but the title holds its longest text whole, and the title takes what is left, down to nothing. a pane
// narrower still is cut at its right edge by paneRows
function layoutOf(rows: readonly EntryRow[], names: Names, cols: number): Layout {
  const issue = Math.max(cells('issue'), ...rows.map((r) => cells(nameOf(r, names))));
  const marks = rows.map((r) => cells(heldMark(r).text));
  const agent = marks.some(Boolean) ? Math.max(cells('agent'), ...marks) : 0;
  const title = Math.max(0, cols - (MARK + issue + GAP + GAP + PR_W + GAP + CI_W + (agent ? GAP + agent : 0)));
  return { issue, title, pr: PR_W, ci: CI_W, agent };
}

// segments clipped to `w` columns and padded out to it
function fit(segs: Row, w: number): Row {
  const out: Row = [];
  let left = w;
  for (const g of segs) {
    if (left <= 0) break;
    const t = clipCells(g.text, left);
    out.push({ ...g, text: t });
    left -= cells(t);
  }
  return left > 0 ? [...out, { text: ' '.repeat(left) }] : out;
}

// a row on one line within `cols` columns, an ellipsis in the last where it was cut
export function clipRow(row: Row, cols: number): Row {
  const flat = row.map((g) => {
    const text = g.text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
    return text === g.text ? g : { ...g, text };
  });
  if (flat.reduce((n, g) => n + cells(g.text), 0) <= cols) return flat;
  const out: Row = [];
  let left = cols - 1;
  for (const g of flat) {
    if (left <= 0) break;
    const text = cutCells(g.text, left);
    out.push({ ...g, text });
    if (text !== g.text) break;
    left -= cells(text);
  }
  return cols > 0 ? [...out, { text: '…', dim: true }] : [];
}

// one table row: mark, issue, title, pr, ci and agent cells, its trailing padding dropped. a title with no room goes
// with its gap, and the agent column with its own when no entry shown is held
function tableRow(l: Layout, mark: Segment, issue: Segment, title: Row, pr: Segment, ci: Segment, agent: Segment): Row {
  const gap = { text: ' '.repeat(GAP) };
  const row: Row = [...fit([mark], MARK), ...fit([issue], l.issue), ...(l.title ? [gap, ...fit(title, l.title)] : []), gap, ...fit([pr], l.pr), gap, ...fit([ci], l.ci), ...(l.agent ? [gap, ...fit([agent], l.agent)] : [])];
  while (row.length && row[row.length - 1]?.text.trim() === '') row.pop();
  const last = row[row.length - 1];
  if (last) row[row.length - 1] = { ...last, text: last.text.trimEnd() };
  return row;
}

function headerRow(l: Layout): Row {
  const d = (text: string): Segment => ({ text, dim: true });
  return tableRow(l, d(''), d('issue'), [d('title')], d('pr'), d('ci'), d('agent'));
}

// the title cell: an issue's title or a step's text, then its note
function titleCell(row: EntryRow, dim = false): Row {
  const name = oneLine(row.entry.issue ? row.title : (row.entry.text ?? row.entry.id));
  return [...(row.entry.inferred ? [{ text: `${INFERRED} `, color: 'yellow' }] : []), { text: name, ...(dim ? { dim: true } : {}) }, ...(row.entry.note ? [{ text: ` · ${row.entry.note}`, dim: true }] : [])];
}

// the pr cell: the pr with its state, else the branch, else a step's condition
function prText(row: EntryRow): string {
  const p = row.pull;
  if (p) return `#${p.number}${p.state === 'open' ? (p.draft ? ' dft' : '') : p.state === 'merged' ? ' mrg' : ' cls'}`;
  return row.branch ?? conditionShort(row);
}

// the agent column's marker: an agent holds the entry, with their count past one. held only by loops a model placed
// there, it is led by the inferred mark. the agent list keeps who they are
const HELD = '◆';
function heldMark(row: EntryRow): Segment {
  const n = row.loops.length + row.guessed.length;
  if (!n) return { text: '' };
  return { text: `${row.loops.length ? '' : INFERRED}${HELD}${n > 1 ? n : ''}`, color: row.loops.length ? 'cyan' : 'yellow' };
}

// a step under way that nothing will finish on its own, idle past the threshold
const STALE = { mark: '?', color: 'yellow' };

// an entry under way: its ci verdict marks it, or a stale step's mark, and its failing jobs take one more line
function activeRows(row: EntryRow, names: Names, l: Layout, now: number): Row[] {
  const open = row.pull?.state === 'open';
  const stale = isStale(row, now);
  const v = stale ? STALE : VERDICT[open ? row.verdict : 'none'];
  const ci = stale ? 'stale' : open && row.checks.length ? `${row.checks.filter((c) => isDone(c.state)).length}/${row.checks.length}` : '';
  const tone = v.color ? { color: v.color } : { dim: true };
  const head = tableRow(l, { text: v.mark, ...tone }, { text: nameOf(row, names), bold: true }, titleCell(row), { text: prText(row), dim: true }, { text: ci, ...tone }, heldMark(row));
  const failed = row.jobs.filter((j) => isDone(j.state)).map((j) => j.name);
  return failed.length ? [linked(head, urlOf(row)), [{ text: ' '.repeat(MARK + 2) }, { text: `✗ ${failed.join(', ')}`, color: 'red' }]] : [linked(head, urlOf(row))];
}

// a waiting entry's pr cell: the parked or blocked label its issue carries, or a step's condition
function queuedNote(row: EntryRow): Segment {
  const label = heldLabel(row.issue);
  return label !== undefined ? { text: label, color: 'yellow' } : { text: row.entry.issue ? '' : conditionShort(row), dim: true };
}

function queuedRow(row: EntryRow, k: number, names: Names, l: Layout): Row {
  return linked(tableRow(l, { text: String(k + 1), dim: true }, { text: nameOf(row, names), bold: row.entry.issue !== undefined }, titleCell(row), queuedNote(row), { text: '' }, heldMark(row)), urlOf(row));
}

// a finished entry, with how long ago it finished at the end of its title
function doneRow(row: EntryRow, names: Names, now: number, l: Layout): Row {
  const e = row.entry;
  const age = ` ${ago(e.doneAt ?? now, now).padStart(3)}`;
  const title = l.title > age.length ? [...fit(titleCell(row, true), l.title - age.length), { text: age, dim: true }] : [];
  return linked(tableRow(l, { text: '✓', color: e.doneBy === 'released' ? 'green' : 'magenta' }, { text: nameOf(row, names), dim: true }, title, { text: row.pull ? prText(row) : '', dim: true }, { text: '' }, { text: '' }), urlOf(row));
}

// a subscription: what it watches, the tags and ci it takes and until when, and the agent it delivers to
function watchRows(subs: readonly Subscription[], names: Names): Row[] {
  const scopes = subs.map((w) => describeScope(w, names));
  const width = Math.max(...scopes.map(cells));
  return subs.map((w, k) => {
    const until = w.until === undefined ? '' : typeof w.until === 'string' ? `until ${w.until}` : `until ${w.until.at}`;
    const takes = [w.tags?.join(', ') ?? '', w.ci === 'none' ? '' : `ci ${w.ci}`, until].filter(Boolean).join(' · ');
    return [{ text: '   ' }, { text: padCells(scopes[k] ?? '', width) }, ...(takes ? [{ text: `  ${takes}`, dim: true }] : []), ...(w.agent ? [{ text: `  ${w.agent}`, color: 'cyan' }] : [])];
  });
}

function eventRow(e: ScoutEvent, names: Names, now: number): Row {
  const failed = e.tags.includes('failure') || e.tags.includes('stalled');
  const good = e.tags.includes('success') || e.tags.includes('merged') || e.tags.includes('published');
  return [
    { text: `${ago(e.at, now).padStart(3)} `, dim: true, ...(e.url ? { url: e.url } : {}) },
    { text: `${names(e.repo)} `, color: 'cyan' },
    { text: e.text, ...(failed ? { color: 'red' } : good ? { color: 'green' } : {}) },
  ];
}

// names: how the session names repositories, one rule for every reference the pane shows
export type PaneInput = { rows: readonly EntryRow[]; feed: readonly ScoutEvent[]; subs?: readonly Subscription[]; names: Names; now: number; height: number; cols: number; failing?: string; unreadable?: string };

// finished entries shown in the pane; the rest stay in view queue
export const DONE_SHOWN = 3;
// waiting entries shown before the rest fold into a count
const NEXT_SHOWN = 8;

type Sections = { names: Names; done: EntryRow[]; active: EntryRow[]; queued: EntryRow[]; subs: readonly Subscription[]; feed: readonly ScoutEvent[] };

function sectionsOf(p: PaneInput): Sections {
  const subs = p.subs ?? [];
  return {
    names: p.names,
    done: p.rows.filter((r) => r.state === 'done').sort((a, b) => (a.entry.doneAt ?? 0) - (b.entry.doneAt ?? 0)),
    active: p.rows.filter((r) => r.state === 'active'),
    queued: p.rows.filter((r) => r.state === 'queued'),
    subs,
    feed: p.feed,
  };
}

// how many entries each tab holds; the overview has none of its own
export function tabCounts(p: PaneInput): Record<Exclude<Tab, 'all'>, number> {
  const s = sectionsOf(p);
  return { done: s.done.length, now: s.active.length, next: s.queued.length, watching: s.subs.length, events: s.feed.length };
}

// a section heading that switches to the section's tab, marked when the overview shows only part of it
const heading = (name: string, to: Tab, extra: Row = [], cut = false): Row => [{ text: name, bold: true, to }, ...extra, ...(cut ? [{ text: ' ›', dim: true }] : [])];

function nowHeading(active: readonly EntryRow[], now: number): Row {
  const stale = active.filter((r) => isStale(r, now)).length;
  const failing = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'failure').length;
  const running = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'pending').length;
  return heading('NOW', 'now', [
    { text: `  ${active.length} under way`, dim: true },
    ...(running ? [{ text: ` · ${running} ci running`, color: 'yellow' }] : []),
    ...(failing ? [{ text: ` · ${failing} failing`, color: 'red' }] : []),
    ...(stale ? [{ text: ` · ${stale} stale`, color: 'yellow' }] : []),
  ]);
}

// the row held under the tab bar that names the open tab and what it holds
export function tabTitle(p: PaneInput, tab: Tab): Row {
  const s = sectionsOf(p);
  const n = tabCounts(p);
  const dim = (text: string): Segment => ({ text, dim: true });
  switch (tab) {
    case 'all':
      return [{ text: 'ALL', bold: true }, dim(`  ${n.done} done · ${n.now} now · ${n.next} next · ${n.watching} watching · ${n.events} events`)];
    case 'now':
      return nowHeading(s.active, p.now).map(({ to: _, ...g }) => g);
    case 'done':
    case 'events':
      return [{ text: tab.toUpperCase(), bold: true }, dim(`  ${n[tab]}${n[tab] ? ', newest first' : ''}`)];
    default:
      return [{ text: tab.toUpperCase(), bold: true }, dim(`  ${n[tab]}`)];
  }
}

function problemRows(p: PaneInput): Row[] {
  const out: Row[] = [];
  if (p.failing) out.push([{ text: p.failing, color: 'red' }]);
  if (p.unreadable) out.push([{ text: p.unreadable, dim: true }]);
  if (p.failing || p.unreadable) out.push([]);
  return out;
}

// the pane under a tab: the overview, or every entry of one section, each row cut at the pane's width
export function paneRows(p: PaneInput, tab: Tab = 'all'): Row[] {
  return tabRows(p, tab).map((row) => clipRow(row, p.cols));
}

function tabRows(p: PaneInput, tab: Tab): Row[] {
  const s = sectionsOf(p);
  const out = problemRows(p);
  if (tab === 'all') return [...out, ...overviewRows(p, s, out.length)];
  const newest = <T>(xs: readonly T[]) => [...xs].reverse();
  switch (tab) {
    case 'done': {
      if (!s.done.length) return [...out, [{ text: 'nothing done yet', dim: true }]];
      const l = layoutOf(s.done, s.names, p.cols);
      return [...out, headerRow(l), ...newest(s.done).map((r) => doneRow(r, s.names, p.now, l))];
    }
    case 'now': {
      if (!s.active.length) return [...out, [{ text: 'nothing under way', dim: true }]];
      const l = layoutOf(s.active, s.names, p.cols);
      return [...out, headerRow(l), ...s.active.flatMap((r) => activeRows(r, s.names, l, p.now))];
    }
    case 'next': {
      if (!s.queued.length) return [...out, [{ text: 'nothing waiting', dim: true }]];
      const l = layoutOf(s.queued, s.names, p.cols);
      return [...out, headerRow(l), ...s.queued.map((r, k) => queuedRow(r, k, s.names, l))];
    }
    case 'watching':
      return [...out, ...(s.subs.length ? watchRows(s.subs, s.names) : [[{ text: 'nothing watched', dim: true }]])];
    case 'events':
      return [...out, ...(s.feed.length ? newest(s.feed).map((e) => eventRow(e, s.names, p.now)) : [[{ text: 'none yet', dim: true }]])];
  }
}

// the overview, top to bottom as a timeline: the last few finished entries, what is under way, what waits, what is
// watched, then as many of the latest events as fit
function overviewRows(p: PaneInput, s: Sections, above: number): Row[] {
  const { names, done, active, queued } = s;
  const l = layoutOf([...done.slice(-DONE_SHOWN), ...active, ...queued.slice(0, NEXT_SHOWN)], names, p.cols);
  const out: Row[] = [];
  if (done.length) {
    const shown = done.slice(-DONE_SHOWN);
    out.push(heading('DONE', 'done', [{ text: `  ${done.length}${done.length > shown.length ? `, last ${shown.length}` : ''}`, dim: true }], done.length > shown.length), headerRow(l));
    for (const r of shown) out.push(doneRow(r, names, p.now, l));
    out.push([]);
  }
  out.push(nowHeading(active, p.now));
  if (!active.length) out.push([{ text: 'nothing under way', dim: true }]);
  else if (!done.length) out.push(headerRow(l));
  for (const r of active) out.push(...activeRows(r, names, l, p.now));
  if (queued.length) {
    out.push([], heading('NEXT', 'next', [{ text: `  ${queued.length}`, dim: true }], queued.length > NEXT_SHOWN));
    if (!done.length && !active.length) out.push(headerRow(l));
    queued.slice(0, NEXT_SHOWN).forEach((r, k) => out.push(queuedRow(r, k, names, l)));
    if (queued.length > NEXT_SHOWN) out.push([{ text: `   +${queued.length - NEXT_SHOWN} more under next`, dim: true }]);
  }
  if (s.subs.length) out.push([], heading('WATCHING', 'watching', [{ text: `  ${s.subs.length}`, dim: true }]), ...watchRows(s.subs, names));
  const room = p.height - above - out.length - 2;
  if (room > 0) {
    const shown = s.feed.slice(-room).reverse();
    out.push([], heading('EVENTS', 'events', [], s.feed.length > shown.length));
    if (!shown.length) out.push([{ text: 'none yet', dim: true }]);
    for (const e of shown) out.push(eventRow(e, names, p.now));
  }
  return out;
}

// the status line: what is under way and waiting, and what of it needs a look
export function statusText(rows: readonly EntryRow[]): string | undefined {
  const active = rows.filter((r) => r.state === 'active');
  const queued = rows.filter((r) => r.state === 'queued').length;
  if (!active.length && !queued) return undefined;
  const failing = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'failure').length;
  const running = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'pending').length;
  return [`scout ${active.length} now`, queued ? `${queued} next` : '', running ? `${running} ci running` : '', failing ? `${failing} failing` : ''].filter(Boolean).join(' · ');
}

// what an agent's row in the agent list is drawn from: the rows of its work, and the engine's own facts about it. depth
// is how far the row nests, each level two columns narrower
export type AgentRowInput = { rows: readonly EntryRow[]; status: string; startTime: number; tokenCount: number; now: number; depth: number };

// the columns every row scout draws in the agent list shares, so they line up: the reference, the title, which takes
// the rest of the row so the pr, ci and tail end at its right edge, and whether any row has a pr. a step, or several
// entries, spans the reference and title columns. names is how the session names repositories
export type AgentLayout = { name: number; title: number; pr: boolean; names: Names };

const STATUS_W = 7;
// the pr column: gap, the pr, a space and its ci mark
const AGENT_PR = 2 + PR_W + 2;
// the tail: status, age and tokens, each a fixed width
const TAIL = 2 + STATUS_W + 2 + 3 + 2 + 4;

const spans = (rows: readonly EntryRow[]): boolean => rows.length !== 1 || !rows[0]!.entry.issue;
// inferred work is led by its mark
const mark = (rows: readonly EntryRow[]): string => (rows.length === 1 && rows[0]!.inferred ? INFERRED : '');
const refText = (r: EntryRow, names: Names): string => `${mark([r])}${nameOf(r, names)}`;

// what a spanning row lists: each entry's reference, or a step's words
const spanItems = (rows: readonly EntryRow[], names: Names): { text: string; ref: boolean }[] => rows.map((r) => (r.entry.issue ? { text: nameOf(r, names), ref: true } : { text: oneLine(r.title), ref: false }));

// the least a spanning row shows, which the layout keeps room for when it leads with a reference: that reference and
// the count of the rest
const spanLead = (rows: readonly EntryRow[], names: Names): string => {
  const items = spanItems(rows, names);
  return items[0]?.ref ? `${mark(rows)}${items[0].text}${items.length > 1 ? ` +${items.length - 1}` : ''}` : '';
};

// a spanning row's list in n columns, cut between items with the rest counted, so no reference is cut; a step leading
// the list is clipped like any title
function spanCell(rows: readonly EntryRow[], names: Names, n: number): string {
  const items = spanItems(rows, names);
  const lead = mark(rows);
  const more = (k: number) => (k < items.length ? ` +${items.length - k}` : '');
  const text = (k: number) => `${lead}${items.slice(0, k).map((x) => x.text).join(', ')}${more(k)}`;
  let k = items.length;
  while (k > 1 && cells(text(k)) > n) k--;
  if (cells(text(k)) <= n || items[0]!.ref) return padCells(text(k), n);
  const room = n - cells(more(1));
  return room > 0 ? padCells(`${clipCells(`${lead}${items[0]!.text}`, room)}${more(1)}`, n) : cell(more(1).trim(), n);
}

// one layout from the work of every agent row scout draws, for a top-level row of `cols` columns. the reference column
// holds the longest reference whole; the title takes what is left, down to nothing
export function agentLayout(all: readonly (readonly EntryRow[])[], cols: number, names: Names): AgentLayout {
  const single = all.filter((rows) => !spans(rows)).map((rows) => rows[0]!);
  const leads = all.filter(spans).map((rows) => cells(spanLead(rows, names)) - 1);
  const name = Math.max(1, ...single.map((r) => cells(refText(r, names))), ...leads);
  const pr = all.some((rows) => rows.length === 1 && rows[0]!.pull !== undefined);
  const room = cols - name - 1 - (pr ? AGENT_PR : 0) - TAIL;
  return { name, title: Math.max(0, room), pr, names };
}

// text cut or padded to exactly n columns
const cell = (s: string, n: number): string => (n <= 0 ? '' : padCells(clipCells(s, n), n));

// an agent's row in the shared layout: what it is on and its title, its pr and ci mark, then its status, age and tokens.
// a nested row's title is narrower by its indent, so the later columns line up with the top level's. inferred work is
// marked and drawn dim
export function agentRow(a: AgentRowInput, l: AgentLayout): Row {
  const one = a.rows.length === 1 ? a.rows[0] : undefined;
  const title = Math.max(0, l.title - 2 * a.depth);
  const link = one ? linkOf(one) : {};
  const tone = one?.inferred ? { dim: true } : { bold: true };
  const head: Row = spans(a.rows)
    ? [{ text: spanCell(a.rows, l.names, l.name + 1 + title), ...tone, ...link }]
    : [{ text: padCells(refText(one!, l.names), l.name), ...tone, ...link }, { text: title ? ` ${cell(oneLine(one!.title), title)}` : ' ', ...(one!.inferred ? { dim: true } : {}) }];
  const mid: Row = [];
  if (l.pr) {
    const p = one?.pull;
    const open = p?.state === 'open';
    const v = VERDICT[open && one ? one.verdict : 'none'];
    mid.push({ text: `  ${cell(one && p ? prText(one) : '', PR_W)} `, dim: true });
    mid.push(open && one?.checks.length ? { text: v.mark, ...(v.color ? { color: v.color } : { dim: true }) } : { text: ' ' });
  }
  const tail = { text: `  ${cell(a.status, STATUS_W)}  ${ago(a.startTime, a.now).padStart(3)}  ${tokens(a.tokenCount).padStart(4)}`, dim: true };
  return [...head, ...mid, tail];
}

function linkOf(row: EntryRow): Pick<Segment, 'url'> {
  const url = urlOf(row);
  return url ? { url } : {};
}

const SGR: Record<string, number> = { black: 30, red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, white: 37, gray: 90, grey: 90 };

// a row as terminal text: colors closed with their own resets so the engine's dim or bold of a selected row holds, and
// links as OSC 8
export function ansi(row: Row): string {
  return row
    .map((g) => {
      const on = [g.bold ? 1 : 0, g.dim ? 2 : 0, g.color ? (SGR[g.color] ?? 0) : 0].filter(Boolean);
      const off = [g.bold || g.dim ? 22 : 0, g.color && SGR[g.color] ? 39 : 0].filter(Boolean);
      const text = on.length ? `\x1b[${on.join(';')}m${g.text}\x1b[${off.join(';')}m` : g.text;
      return g.url ? `\x1b]8;;${g.url}\x1b\\${text}\x1b]8;;\x1b\\` : text;
    })
    .join('');
}

// what the pane's bottom row says of the small model: whether it is on, the loops it is reading now, its latest change,
// and what it has spent
export type TrackerInput = { on: boolean; reading: readonly string[]; last?: { at: number; text: string }; spend: Spend; now: number };

export function trackerRow(t: TrackerInput): Row {
  if (!t.on) return [{ text: 'haiku', bold: true }, { text: '  off', dim: true }];
  const state: Segment = t.reading.length ? { text: `  ◐ reading ${t.reading.join(', ')}`, color: 'yellow' } : { text: '  ○ idle', dim: true };
  const last: Segment = t.last ? { text: `  ${INFERRED} ${oneLine(t.last.text)} · ${ago(t.last.at, t.now)} ago`, color: 'yellow' } : { text: '  no changes yet', dim: true };
  const spend: Segment = { text: `  ${t.spend.calls} call${t.spend.calls === 1 ? '' : 's'} · ${tokens(t.spend.input + t.spend.output)} tokens`, dim: true };
  return [{ text: 'haiku', bold: true }, state, spend, last];
}
