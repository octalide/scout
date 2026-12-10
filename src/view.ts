import { isDone } from './checks.ts';
import { ago, loopName, stepOf } from './format.ts';
import type { RepoName, ScoutEvent, Verdict } from './types.ts';
import type { WorkRow } from './work.ts';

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

function workRows(row: WorkRow, owners: number, now: number, cols: number): Row[] {
  const { item, pull } = row;
  const closed = row.issue?.state === 'closed';
  const v = VERDICT[pull?.state === 'open' ? row.verdict : 'none'];
  const head: Row = [
    closed ? { text: '✓', color: 'magenta' } : { text: v.mark, ...(v.color ? { color: v.color } : { dim: true }) },
    { text: ` ${repoLabel(item.repo, owners)}#${item.number}`, bold: true },
    { text: ` ${clip(row.title, Math.max(10, cols - 24))}`, ...(closed ? { dim: true } : {}) },
  ];
  const pr = pull ? `pr #${pull.number} ${pull.state === 'open' ? (pull.draft ? 'draft' : 'ready') : pull.state}` : 'no pr';
  const ci = pull?.state === 'open' && row.checks.length ? `ci ${row.checks.filter((c) => isDone(c.state)).length}/${row.checks.length}` : '';
  const who = row.loops.length ? row.loops.map(loopName).join(', ') : '';
  const detail: Row = [
    { text: '   ', dim: true },
    ...(row.branch ? [{ text: `${row.branch} · `, dim: true }] : []),
    { text: pr, dim: true },
    ...(ci ? [{ text: ` · ${ci}`, ...(v.color ? { color: v.color } : { dim: true }) }] : []),
    ...(who ? [{ text: ` · ${who}`, color: 'cyan' }] : []),
    ...(item.note ? [{ text: ` · ${item.note}`, dim: true }] : []),
  ];
  const jobs: Row[] = row.jobs.map((j) => {
    const step = stepOf(j);
    return [{ text: '   ▸ ', dim: true }, { text: j.name, ...(isDone(j.state) ? { color: 'red' } : { color: 'yellow' }) }, { text: isDone(j.state) ? ` ${j.state}` : step ? ` ${step}` : ` ${j.state}`, dim: true }];
  });
  const last: Row[] = row.last ? [[{ text: `   ${ago(row.last.at, now)} `, dim: true }, { text: row.last.text, dim: true }]] : [];
  return [head, detail, ...jobs, ...last];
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

export type PaneInput = { rows: readonly WorkRow[]; feed: readonly ScoutEvent[]; now: number; height: number; cols: number; error?: string };

// the pane, top to bottom: the work with its pr, ci and loops, then as many of the latest events as fit
export function paneRows(p: PaneInput): Row[] {
  const owners = new Set([...p.rows.map((r) => r.item.repo), ...p.feed.map((e) => e.repo)].map((r) => r.split('/')[0])).size;
  const failing = p.rows.filter((r) => r.pull?.state === 'open' && r.verdict === 'failure').length;
  const running = p.rows.filter((r) => r.pull?.state === 'open' && r.verdict === 'pending').length;
  const out: Row[] = [
    [
      { text: 'WORK', bold: true },
      { text: `  ${p.rows.length} issue${p.rows.length === 1 ? '' : 's'}`, dim: true },
      ...(running ? [{ text: ` · ${running} running`, color: 'yellow' }] : []),
      ...(failing ? [{ text: ` · ${failing} failing`, color: 'red' }] : []),
    ],
  ];
  if (p.error) out.push([{ text: p.error, color: 'red' }]);
  if (!p.rows.length) out.push([{ text: 'nothing yet: work joins when a loop sits on a feat/<n> or fix/<n> branch, or is tracked', dim: true }]);
  for (const r of p.rows) out.push(...workRows(r, owners, p.now, p.cols), []);
  if (p.rows.length) out.pop();
  const room = p.height - out.length - 2;
  if (room > 0) {
    out.push([], [{ text: 'EVENTS', bold: true }]);
    const shown = p.feed.slice(-room).reverse();
    if (!shown.length) out.push([{ text: 'none yet', dim: true }]);
    for (const e of shown) out.push(eventRow(e, owners, p.now));
  }
  return out;
}

// the status line: work in hand, and what of it needs a look
export function statusText(rows: readonly WorkRow[]): string | undefined {
  if (!rows.length) return undefined;
  const failing = rows.filter((r) => r.pull?.state === 'open' && r.verdict === 'failure').length;
  const running = rows.filter((r) => r.pull?.state === 'open' && r.verdict === 'pending').length;
  return [`scout ${rows.length} work`, running ? `${running} ci running` : '', failing ? `${failing} failing` : ''].filter(Boolean).join(' · ');
}
