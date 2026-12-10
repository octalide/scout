import { isDone } from './checks.ts';
import { ago, loopName } from './format.ts';
import { describeScope } from './scope.ts';
import type { RepoName, ScoutEvent, Subscription, Verdict } from './types.ts';
import { conditionText, type EntryRow } from './queue.ts';

// one run of text in a row, as the pane draws it
export type Segment = { text: string; color?: string; dim?: boolean; bold?: boolean };
export type Row = Segment[];

const VERDICT: Record<Verdict, { mark: string; color?: string }> = {
  success: { mark: '●', color: 'green' },
  failure: { mark: '●', color: 'red' },
  pending: { mark: '◐', color: 'yellow' },
  none: { mark: '○' },
};

// a repository named short when the pane shows one owner's repositories
function repoLabel(repo: RepoName, owners: number): string {
  return owners > 1 ? repo : (repo.split('/')[1] ?? repo);
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

// an entry's name in the issue column: its issue reference, short when one owner holds everything shown, or `step`
function nameOf(row: EntryRow, owners: number): string {
  const i = row.entry.issue;
  return i ? `${repoLabel(i.repo, owners)}#${i.number}` : 'step';
}

// a step's completion condition, short enough for the pr column
function conditionShort(row: EntryRow): string {
  const c = row.entry.when;
  return !c ? '' : c.kind === 'release' ? `on ${c.glob}` : `on #${c.pr}`;
}

// the widths of the table's columns; agent is 0 when the pane is too narrow for it
type Layout = { issue: number; title: number; pr: number; ci: number; agent: number };

const MARK = 3;
const GAP = 2;
const PR_W = 10;
const CI_W = 5;
const TITLE_MIN = 12;

function layoutOf(rows: readonly EntryRow[], owners: number, cols: number): Layout {
  const span = (xs: string[], lo: number, hi: number) => Math.min(hi, Math.max(lo, ...xs.map((x) => x.length)));
  const issue = span(rows.map((r) => nameOf(r, owners)), 'issue'.length, 14);
  const agent = span(rows.map(agentText), 'agent'.length, 14);
  const fixed = MARK + issue + GAP + GAP + PR_W + GAP + CI_W;
  const wide = cols - fixed - GAP - agent;
  return wide >= TITLE_MIN ? { issue, title: wide, pr: PR_W, ci: CI_W, agent } : { issue, title: Math.max(10, cols - fixed), pr: PR_W, ci: CI_W, agent: 0 };
}

// segments clipped to `w` columns and padded out to it
function fit(segs: Row, w: number): Row {
  const out: Row = [];
  let left = w;
  for (const g of segs) {
    if (left <= 0) break;
    const t = g.text.length > left ? `${g.text.slice(0, Math.max(0, left - 1))}…` : g.text;
    out.push({ ...g, text: t });
    left -= t.length;
  }
  return left > 0 ? [...out, { text: ' '.repeat(left) }] : out;
}

// one table row: mark, issue, title, pr, ci and agent cells, its trailing padding dropped
function tableRow(l: Layout, mark: Segment, issue: Segment, title: Row, pr: Segment, ci: Segment, agent: Segment): Row {
  const gap = { text: ' '.repeat(GAP) };
  const row: Row = [...fit([mark], MARK), ...fit([issue], l.issue), gap, ...fit(title, l.title), gap, ...fit([pr], l.pr), gap, ...fit([ci], l.ci), ...(l.agent ? [gap, ...fit([agent], l.agent)] : [])];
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
  const name = row.entry.issue ? row.title : (row.entry.text ?? row.entry.id);
  return [{ text: name, ...(dim ? { dim: true } : {}) }, ...(row.entry.note ? [{ text: ` · ${row.entry.note}`, dim: true }] : [])];
}

// the pr cell: the pr with its state, else the branch, else a step's condition
function prText(row: EntryRow): string {
  const p = row.pull;
  if (p) return `#${p.number}${p.state === 'open' ? (p.draft ? ' dft' : '') : p.state === 'merged' ? ' mrg' : ' cls'}`;
  return row.branch ?? conditionShort(row);
}

function agentText(row: EntryRow): string {
  const [first, ...rest] = row.loops.map(loopName);
  return first ? `${first}${rest.length ? ` +${rest.length}` : ''}` : '';
}

// an entry under way: its ci verdict marks it, and its failing jobs take one more line
function activeRows(row: EntryRow, owners: number, l: Layout): Row[] {
  const open = row.pull?.state === 'open';
  const v = VERDICT[open ? row.verdict : 'none'];
  const ci = open && row.checks.length ? `${row.checks.filter((c) => isDone(c.state)).length}/${row.checks.length}` : '';
  const tone = v.color ? { color: v.color } : { dim: true };
  const head = tableRow(l, { text: v.mark, ...tone }, { text: nameOf(row, owners), bold: true }, titleCell(row), { text: prText(row), dim: true }, { text: ci, ...tone }, { text: agentText(row), color: 'cyan' });
  const failed = row.jobs.filter((j) => isDone(j.state)).map((j) => j.name);
  return failed.length ? [head, [{ text: ' '.repeat(MARK + 2) }, { text: `✗ ${failed.join(', ')}`, color: 'red' }]] : [head];
}

function queuedRow(row: EntryRow, k: number, owners: number, l: Layout): Row {
  return tableRow(l, { text: String(k + 1), dim: true }, { text: nameOf(row, owners), bold: row.entry.issue !== undefined }, titleCell(row), { text: row.entry.issue ? '' : conditionShort(row), dim: true }, { text: '' }, { text: '' });
}

// a finished entry, with how long ago it finished at the end of its title
function doneRow(row: EntryRow, owners: number, now: number, l: Layout): Row {
  const e = row.entry;
  const age = ` ${ago(e.doneAt ?? now, now).padStart(3)}`;
  const title = [...fit(titleCell(row, true), l.title - age.length), { text: age, dim: true }];
  return tableRow(l, { text: '✓', color: e.doneBy === 'released' ? 'green' : 'magenta' }, { text: nameOf(row, owners), dim: true }, title, { text: row.pull ? prText(row) : '', dim: true }, { text: '' }, { text: '' });
}

// a subscription: what it watches, the tags and ci it takes and until when, and the agent it delivers to
function watchRows(subs: readonly Subscription[], owners: number): Row[] {
  const scopes = subs.map((w) => describeScope({ scope: w.scope, repo: repoLabel(w.repo, owners) as RepoName }));
  const width = Math.max(...scopes.map((x) => x.length));
  return subs.map((w, k) => {
    const until = w.until === undefined ? '' : typeof w.until === 'string' ? `until ${w.until}` : `until ${w.until.at}`;
    const takes = [w.tags?.join(', ') ?? '', w.ci === 'none' ? '' : `ci ${w.ci}`, until].filter(Boolean).join(' · ');
    return [{ text: '   ' }, { text: (scopes[k] ?? '').padEnd(width) }, ...(takes ? [{ text: `  ${takes}`, dim: true }] : []), ...(w.agent ? [{ text: `  ${w.agent}`, color: 'cyan' }] : [])];
  });
}

function eventRow(e: ScoutEvent, owners: number, now: number): Row {
  const failed = e.tags.includes('failure') || e.tags.includes('stalled');
  const good = e.tags.includes('success') || e.tags.includes('merged') || e.tags.includes('published');
  return [
    { text: `${ago(e.at, now).padStart(3)} `, dim: true },
    { text: `${repoLabel(e.repo, owners)} `, color: 'cyan' },
    { text: e.text, ...(failed ? { color: 'red' } : good ? { color: 'green' } : {}) },
  ];
}

export type PaneInput = { rows: readonly EntryRow[]; feed: readonly ScoutEvent[]; subs?: readonly Subscription[]; now: number; height: number; cols: number; failing?: string; unreadable?: string };

// finished entries shown in the pane; the rest stay in view queue
export const DONE_SHOWN = 3;
// waiting entries shown before the rest fold into a count
const NEXT_SHOWN = 8;

const heading = (name: string, extra: Row = []): Row => [{ text: name, bold: true }, ...extra];

// the pane, top to bottom as a timeline: the last few finished entries, what is under way, what waits, then as many
// of the latest events as fit
export function paneRows(p: PaneInput): Row[] {
  const owners = new Set([...p.rows.flatMap((r) => (r.entry.issue ? [r.entry.issue.repo] : r.entry.when ? [r.entry.when.repo] : [])), ...p.feed.map((e) => e.repo), ...(p.subs ?? []).map((w) => w.repo)].map((r) => r.split('/')[0])).size;
  const done = p.rows.filter((r) => r.state === 'done').sort((a, b) => (a.entry.doneAt ?? 0) - (b.entry.doneAt ?? 0));
  const active = p.rows.filter((r) => r.state === 'active');
  const queued = p.rows.filter((r) => r.state === 'queued');
  const failing = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'failure').length;
  const running = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'pending').length;
  const l = layoutOf([...done.slice(-DONE_SHOWN), ...active, ...queued.slice(0, NEXT_SHOWN)], owners, p.cols);
  const out: Row[] = [];
  if (p.failing) out.push([{ text: p.failing, color: 'red' }]);
  if (p.unreadable) out.push([{ text: p.unreadable, dim: true }]);
  if (p.failing || p.unreadable) out.push([]);
  if (done.length) {
    const shown = done.slice(-DONE_SHOWN);
    out.push(heading('DONE', [{ text: `  ${done.length}${done.length > shown.length ? `, last ${shown.length}` : ''}`, dim: true }]), headerRow(l));
    for (const r of shown) out.push(doneRow(r, owners, p.now, l));
    out.push([]);
  }
  out.push(
    heading('NOW', [
      { text: `  ${active.length} under way`, dim: true },
      ...(running ? [{ text: ` · ${running} ci running`, color: 'yellow' }] : []),
      ...(failing ? [{ text: ` · ${failing} failing`, color: 'red' }] : []),
    ]),
  );
  if (!active.length) out.push([{ text: 'nothing under way', dim: true }]);
  else if (!done.length) out.push(headerRow(l));
  for (const r of active) out.push(...activeRows(r, owners, l));
  if (queued.length) {
    out.push([], heading('NEXT', [{ text: `  ${queued.length}`, dim: true }]));
    if (!done.length && !active.length) out.push(headerRow(l));
    queued.slice(0, NEXT_SHOWN).forEach((r, k) => out.push(queuedRow(r, k, owners, l)));
    if (queued.length > NEXT_SHOWN) out.push([{ text: `   +${queued.length - NEXT_SHOWN} more in view queue`, dim: true }]);
  }
  if (p.subs?.length) out.push([], heading('WATCHING', [{ text: `  ${p.subs.length}`, dim: true }]), ...watchRows(p.subs, owners));
  const room = p.height - out.length - 2;
  if (room > 0) {
    out.push([], heading('EVENTS'));
    const shown = p.feed.slice(-room).reverse();
    if (!shown.length) out.push([{ text: 'none yet', dim: true }]);
    for (const e of shown) out.push(eventRow(e, owners, p.now));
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
