import type { Check, CheckState, Verdict } from './types.ts';

const PASSING: ReadonlySet<CheckState> = new Set(['success', 'skipped', 'neutral']);

export function isDone(state: CheckState): boolean {
  return state !== 'queued' && state !== 'running';
}

export function isPassing(state: CheckState): boolean {
  return PASSING.has(state);
}

// the checks that speak for a head: of each workflow, only its newest run, since a rerun or a base change supersedes
// the run before it and leaves that one's cancelled checks on the head; checks of no run all count
export function currentChecks(checks: readonly Check[]): Check[] {
  const newest = new Map<string, number>();
  for (const c of checks) if (c.run !== undefined && c.workflow !== undefined) newest.set(c.workflow, Math.max(newest.get(c.workflow) ?? 0, c.run));
  return checks.filter((c) => c.run === undefined || c.workflow === undefined || c.run === newest.get(c.workflow));
}

// the aggregate over every check on a head: pending until the last finishes, then whether all of them pass
export function verdictOf(checks: readonly Check[]): Verdict {
  if (checks.length === 0) return 'none';
  if (checks.some((c) => !isDone(c.state))) return 'pending';
  return checks.every((c) => isPassing(c.state)) ? 'success' : 'failure';
}
