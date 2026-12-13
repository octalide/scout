import { isDone, isPassing, verdictOf } from './checks.ts';
import { describeScope } from './scope.ts';
import type { Check, Issue, Job, Pull, Run, ScoutEvent, Spend, Spends, Subscription } from './types.ts';
import { conditionText, type EntryRow, entryName, heldLabel, isStale } from './queue.ts';
import { itemKey, type Names } from './repo.ts';
import type { Loop } from './work.ts';

export function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

// a token count as a few characters: 950, 48k, 1.2M
export function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function checkSummary(checks: readonly Check[]): string {
  if (!checks.length) return 'no checks';
  const done = checks.filter((c) => isDone(c.state)).length;
  const failed = checks.filter((c) => isDone(c.state) && !isPassing(c.state));
  return `ci ${verdictOf(checks)} ${done}/${checks.length}${failed.length ? `, failed: ${failed.map((c) => c.name).join(', ')}` : ''}`;
}

// the step a job in flight is on
export function stepOf(j: Job): string | undefined {
  return (j.steps.find((s) => s.state === 'running') ?? j.steps.find((s) => s.state === 'queued'))?.name;
}

// a job in flight with the step it is on; a finished one with its outcome
export function jobLine(j: Job): string {
  if (isDone(j.state)) return `${j.name}: ${j.state} (job ${j.id})`;
  const on = stepOf(j);
  const done = j.steps.filter((s) => isDone(s.state)).length;
  return `${j.name}: ${j.state}${j.steps.length ? ` step ${done + (on ? 1 : 0)}/${j.steps.length}${on ? ` ${on}` : ''}` : ''} (job ${j.id})`;
}

export function loopName(l: Loop): string {
  return l.id === undefined ? 'main' : (l.name ?? l.description);
}

// text from a forge or a model, as one line
export const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();

// a code point's terminal columns: none for a combining mark, joiner or selector, two for a wide or emoji glyph
const ZERO = /[\p{Mn}\p{Me}\p{Cf}]/u;
const WIDE = /[\p{Emoji_Presentation}\u{1100}-\u{115F}\u{2E80}-\u{303E}\u{3041}-\u{33FF}\u{3400}-\u{4DBF}\u{4E00}-\u{9FFF}\u{A000}-\u{A4CF}\u{AC00}-\u{D7A3}\u{F900}-\u{FAFF}\u{FE30}-\u{FE4F}\u{FF00}-\u{FF60}\u{FFE0}-\u{FFE6}\u{20000}-\u{3FFFD}]/u;
const glyphCells = (c: string): number => (ZERO.test(c) ? 0 : WIDE.test(c) ? 2 : 1);

// the terminal columns a text takes
export function cells(s: string): number {
  let n = 0;
  for (const c of s) n += glyphCells(c);
  return n;
}

// the longest start of a text that fits in n columns
export function cutCells(s: string, n: number): string {
  let out = '';
  let w = 0;
  for (const c of s) {
    w += glyphCells(c);
    if (w > n) break;
    out += c;
  }
  return out;
}

// text cut to at most n columns, an ellipsis where it was cut
export const clipCells = (s: string, n: number): string => (cells(s) <= n ? s : n > 0 ? `${cutCells(s, n - 1)}…` : '');

// text padded with spaces out to n columns
export const padCells = (s: string, n: number): string => s + ' '.repeat(Math.max(0, n - cells(s)));

// the mark that leads work a model inferred
export const INFERRED = '~';

// what a loop works on, as the words beside its name in the agent list: one entry with its title, several by name.
// inferred work is marked. shown holds the issues the name already gives (itemKey), which the words leave out
export function workTag(rows: readonly EntryRow[], names: Names, width = 48, shown: ReadonlySet<string> = new Set()): string {
  const said = (r: EntryRow) => r.entry.issue !== undefined && shown.has(itemKey(r.entry.issue.repo, r.entry.issue.number));
  const one = rows.length === 1 ? rows[0] : undefined;
  if (!one) return rows.filter((r) => !said(r)).map((r) => entryName(r.entry, names)).join(', ');
  const title = clipCells(oneLine(one.title), width);
  const ref = one.entry.issue && !said(one) ? entryName(one.entry, names) : '';
  const words = [ref, title].filter(Boolean).join(' ');
  return words && one.inferred ? `${INFERRED}${words}` : words;
}

// the loops on an entry by name, those a model inferred marked
export const loopNames = (row: EntryRow): string[] => [...row.loops.map(loopName), ...row.guessed.map((l) => `${INFERRED}${loopName(l)}`)];

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

// an entry in full: what it is, where it stands, and what is on it
export function entryLine(row: EntryRow, now: number, names: Names): string {
  const { entry: e, pull } = row;
  const head = `${e.id} ${e.issue ? [entryName(e, names), row.title].filter(Boolean).join(' ') : row.title}`;
  const when = e.doneAt !== undefined ? `done ${e.doneBy ?? ''} ${clock(e.doneAt)}${e.startedAt !== undefined ? ` (started ${clock(e.startedAt)})` : ''}` : e.startedAt !== undefined ? `active since ${clock(e.startedAt)}` : 'queued';
  const parts = [
    when.trim(),
    e.when && e.doneAt === undefined ? conditionText(e.when, names) : '',
    e.doneAt === undefined ? (heldLabel(row.issue) ?? '') : '',
    isStale(row, now) ? 'stale, nothing on it and no condition: mark it done once its work is over' : '',
    row.loops.length || row.guessed.length ? `on it: ${loopNames(row).join(', ')}` : '',
    row.branch ?? '',
    pull ? `pr #${pull.number} ${pull.state === 'open' ? (pull.draft ? 'draft' : 'ready') : pull.state}` : '',
    pull?.state === 'open' ? checkSummary(row.checks) : '',
    e.note ?? '',
    e.inferred ? `${INFERRED} inferred from a loop's work` : '',
  ].filter(Boolean);
  const jobs = row.state === 'done' ? '' : row.jobs.map((j) => `\n    ${jobLine(j)}`).join('');
  const last = row.last && row.state !== 'done' ? `\n  last: ${row.last.text} · ${ago(row.last.at, now)} ago` : '';
  return `${head}\n  ${parts.join(' · ')}${jobs}${last}`;
}

// the queue as the session's timeline: what finished in the order it did, what is under way, then what waits
export function queueText(rows: readonly EntryRow[], now: number, names: Names): string {
  const done = rows.filter((r) => r.state === 'done').sort((a, b) => (a.entry.doneAt ?? 0) - (b.entry.doneAt ?? 0));
  const active = rows.filter((r) => r.state === 'active');
  const queued = rows.filter((r) => r.state === 'queued');
  const block = (name: string, rs: readonly EntryRow[]) => (rs.length ? [`${name}:`, ...rs.map((r) => entryLine(r, now, names))] : []);
  const out = [...block('done', done), ...block('now', active), ...block('next', queued)];
  return out.length ? out.join('\n') : 'the queue is empty: add issues or steps with queue, or sit an agent on a feat/<n> or fix/<n> branch';
}

export function issueLine(i: Issue): string {
  const extra = [i.state === 'closed' ? `closed${i.reason ? ` ${i.reason}` : ''}` : '', i.labels.length ? `[${i.labels.join(', ')}]` : '', i.comments ? `${i.comments} comments` : '', i.assignees.length ? `@${i.assignees.join(' @')}` : '']
    .filter(Boolean)
    .join(' ');
  return `#${i.number} ${i.title}${extra ? ` ${extra}` : ''}`;
}

export function pullLine(p: Pull): string {
  const state = p.state === 'open' ? (p.draft ? 'draft' : 'open') : p.state;
  const extra = [p.closes.length ? `closes ${p.closes.map((n) => `#${n}`).join(' ')}` : '', p.review ? `review ${p.review}` : '', p.mergeable && p.mergeable !== 'mergeable' ? p.mergeable : ''].filter(Boolean).join(' · ');
  return `#${p.number} [${state}] ${p.head} → ${p.base} @${p.sha.slice(0, 7)}: ${p.title}\n  ${[p.state === 'open' ? checkSummary(p.checks) : '', extra].filter(Boolean).join(' · ')}`;
}

export function runLine(r: Run, now: number): string {
  const running = (r.jobs ?? []).filter((j) => !isDone(j.state)).length;
  return `run ${r.id} ${r.workflow} on ${r.tag ? 'tag ' : ''}${r.branch} @${r.sha.slice(0, 7)} (${r.event}) ${r.state}${running ? `, ${running} job${running === 1 ? '' : 's'} running` : ''} · ${ago(Date.parse(r.updatedAt), now)} ago`;
}

export function subscriptionLine(s: Subscription, now: number, names: Names): string {
  const until = s.until === undefined ? '' : typeof s.until === 'string' ? ` until ${s.until}` : ` until ${s.until.at}`;
  return `${s.id} ${describeScope(s, names)} · ci ${s.ci}${s.tags ? ` · tags ${s.tags.join(',')}` : ''}${s.bots ? ' · bots' : ''}${s.sha ? ` · head ${s.sha.slice(0, 7)}` : ''}${until} · to ${s.agent ? `agent ${s.agent}` : 'main'} · ${ago(s.createdAt, now)} old`;
}

// a spend in calls and tokens
export const spendText = (s: Spend): string => `${s.calls} call${s.calls === 1 ? '' : 's'}, ${tokens(s.input)} in, ${tokens(s.output)} out`;

// what the small model has spent this session, following the main loop and the subagents
export function spendLines(s: Spends | undefined): string[] {
  return s ? [`inference, main loop: ${spendText(s.main)}`, `inference, subagents: ${spendText(s.agents)}`] : ['inference: off'];
}

export function eventLine(e: ScoutEvent, now: number, names: Names): string {
  return `${ago(e.at, now)} ${names(e.repo)} ${e.text}`;
}
