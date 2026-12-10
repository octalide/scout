import { isDone } from './checks.ts';
import { ago, loopName, stepOf } from './format.ts';
import type { RepoName, ScoutEvent, Verdict } from './types.ts';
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

// an entry's name in the pane: its issue reference, short when one owner holds everything shown, or its step text
function nameOf(row: EntryRow, owners: number): string {
  const i = row.entry.issue;
  return i ? `${repoLabel(i.repo, owners)}#${i.number}` : (row.entry.text ?? row.entry.id);
}

// an entry under way: its mark by ci verdict, then branch, pr, ci and loops, its running or failing jobs, its latest event
function activeRows(row: EntryRow, owners: number, now: number, cols: number): Row[] {
  const { entry, pull } = row;
  const v = VERDICT[pull?.state === 'open' ? row.verdict : 'none'];
  const head: Row = [
    { text: v.mark, ...(v.color ? { color: v.color } : { dim: true }) },
    { text: ` ${nameOf(row, owners)}`, bold: true },
    ...(entry.issue ? [{ text: ` ${clip(row.title, Math.max(10, cols - 24))}` }] : []),
  ];
  const pr = pull ? `pr #${pull.number} ${pull.state === 'open' ? (pull.draft ? 'draft' : 'ready') : pull.state}` : entry.issue ? 'no pr' : '';
  const ci = pull?.state === 'open' && row.checks.length ? `ci ${row.checks.filter((c) => isDone(c.state)).length}/${row.checks.length}` : '';
  const who = row.loops.length ? row.loops.map(loopName).join(', ') : '';
  const bits: Row = [
    ...(row.branch ? [{ text: `${row.branch}`, dim: true }] : []),
    ...(pr ? [{ text: pr, dim: true }] : []),
    ...(ci ? [{ text: ci, ...(v.color ? { color: v.color } : { dim: true }) }] : []),
    ...(who ? [{ text: who, color: 'cyan' }] : []),
    ...(entry.when ? [{ text: conditionText(entry.when), dim: true }] : []),
    ...(entry.note ? [{ text: entry.note, dim: true }] : []),
  ];
  const detail: Row = bits.length ? [{ text: '   ' }, ...bits.flatMap((b, k) => (k ? [{ text: ' · ', dim: true }, b] : [b]))] : [];
  const jobs: Row[] = row.jobs.map((j) => {
    const step = stepOf(j);
    return [{ text: '   ▸ ', dim: true }, { text: j.name, ...(isDone(j.state) ? { color: 'red' } : { color: 'yellow' }) }, { text: isDone(j.state) ? ` ${j.state}` : step ? ` ${step}` : ` ${j.state}`, dim: true }];
  });
  const last: Row[] = row.last ? [[{ text: `   ${ago(row.last.at, now)} `, dim: true }, { text: row.last.text, dim: true }]] : [];
  return [head, ...(detail.length ? [detail] : []), ...jobs, ...last];
}

function queuedRow(row: EntryRow, k: number, owners: number, cols: number): Row {
  const { entry } = row;
  return [
    { text: `${String(k + 1).padStart(2)} `, dim: true },
    { text: nameOf(row, owners), bold: entry.issue !== undefined },
    ...(entry.issue ? [{ text: ` ${clip(row.title, Math.max(10, cols - 24))}` }] : []),
    ...(entry.when ? [{ text: ` · ${conditionText(entry.when)}`, dim: true }] : []),
    ...(entry.note ? [{ text: ` · ${entry.note}`, dim: true }] : []),
  ];
}

function doneRow(row: EntryRow, owners: number, now: number, cols: number): Row {
  const e = row.entry;
  return [
    { text: ' ✓ ', color: e.doneBy === 'released' ? 'green' : 'magenta' },
    { text: `${ago(e.doneAt ?? now, now).padStart(3)} `, dim: true },
    { text: nameOf(row, owners), dim: true },
    ...(e.issue ? [{ text: ` ${clip(row.title, Math.max(10, cols - 28))}`, dim: true }] : []),
  ];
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

export type PaneInput = { rows: readonly EntryRow[]; feed: readonly ScoutEvent[]; now: number; height: number; cols: number; failing?: string; unreadable?: string };

// finished entries shown in the pane; the rest stay in view queue
export const DONE_SHOWN = 3;
// waiting entries shown before the rest fold into a count
const NEXT_SHOWN = 8;

const heading = (name: string, extra: Row = []): Row => [{ text: name, bold: true }, ...extra];

// the pane, top to bottom as a timeline: the last few finished entries, what is under way, what waits, then as many
// of the latest events as fit
export function paneRows(p: PaneInput): Row[] {
  const owners = new Set([...p.rows.flatMap((r) => (r.entry.issue ? [r.entry.issue.repo] : r.entry.when ? [r.entry.when.repo] : [])), ...p.feed.map((e) => e.repo)].map((r) => r.split('/')[0])).size;
  const done = p.rows.filter((r) => r.state === 'done').sort((a, b) => (a.entry.doneAt ?? 0) - (b.entry.doneAt ?? 0));
  const active = p.rows.filter((r) => r.state === 'active');
  const queued = p.rows.filter((r) => r.state === 'queued');
  const failing = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'failure').length;
  const running = active.filter((r) => r.pull?.state === 'open' && r.verdict === 'pending').length;
  const out: Row[] = [];
  if (p.failing) out.push([{ text: p.failing, color: 'red' }]);
  if (p.unreadable) out.push([{ text: p.unreadable, dim: true }]);
  if (p.failing || p.unreadable) out.push([]);
  if (done.length) {
    const shown = done.slice(-DONE_SHOWN);
    out.push(heading('DONE', [{ text: `  ${done.length}${done.length > shown.length ? `, last ${shown.length}` : ''}`, dim: true }]));
    for (const r of shown) out.push(doneRow(r, owners, p.now, p.cols));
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
  for (const r of active) out.push(...activeRows(r, owners, p.now, p.cols));
  if (queued.length) {
    out.push([], heading('NEXT', [{ text: `  ${queued.length}`, dim: true }]));
    queued.slice(0, NEXT_SHOWN).forEach((r, k) => out.push(queuedRow(r, k, owners, p.cols)));
    if (queued.length > NEXT_SHOWN) out.push([{ text: `   +${queued.length - NEXT_SHOWN} more in view queue`, dim: true }]);
  }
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
