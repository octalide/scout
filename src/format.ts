import { isDone, isPassing, verdictOf } from './checks.ts';
import { describeScope } from './scope.ts';
import type { Check, Issue, Job, Pull, Run, ScoutEvent, Subscription } from './types.ts';
import type { Loop, WorkRow } from './work.ts';

export function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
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

export function workLine(row: WorkRow, now: number): string {
  const { item, pull } = row;
  const state = row.issue?.state === 'closed' ? 'closed' : 'open';
  const parts = [
    row.loops.length ? `on it: ${row.loops.map(loopName).join(', ')}` : 'nobody on it',
    row.branch ?? '',
    pull ? `pr #${pull.number} ${pull.state === 'open' ? (pull.draft ? 'draft' : 'ready') : pull.state}` : 'no pr',
    pull?.state === 'open' ? checkSummary(row.checks) : '',
    item.source === 'track' ? `tracked${item.note ? `: ${item.note}` : ''}` : '',
  ].filter(Boolean);
  const last = row.last ? `\n  last: ${row.last.text} · ${ago(row.last.at, now)} ago` : '';
  const jobs = row.jobs.map((j) => `\n    ${jobLine(j)}`).join('');
  return `${item.repo}#${item.number} [${state}] ${row.title}\n  ${parts.join(' · ')}${jobs}${last}`;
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

export function subscriptionLine(s: Subscription, now: number): string {
  const until = s.until === undefined ? '' : typeof s.until === 'string' ? ` until ${s.until}` : ` until ${s.until.at}`;
  return `${s.id} ${describeScope(s)} · ci ${s.ci}${s.tags ? ` · tags ${s.tags.join(',')}` : ''}${s.bots ? ' · bots' : ''}${s.sha ? ` · head ${s.sha.slice(0, 7)}` : ''}${until} · to ${s.agent ? `agent ${s.agent}` : 'main'} · ${ago(s.createdAt, now)} old`;
}

export function eventLine(e: ScoutEvent, now: number): string {
  return `${ago(e.at, now)} ${e.repo} ${e.text}`;
}
