import { GitHubError } from './github.ts';
import type { RepoName } from './types.ts';

// a repository with open entries or something moving is polled this often, any other less
export const ACTIVE_POLL_MS = 20_000;
export const IDLE_POLL_MS = 120_000;
// a failing poll backs off up to this
export const MAX_BACKOFF_MS = 10 * 60_000;
// failures in a row before the pane says so: one dropped connection is not news
export const FAILURES_SHOWN = 3;
// a repository the token cannot read is asked again this rarely, in case access comes
export const UNREADABLE_RETRY_MS = 60 * 60_000;

// when a repository is polled next, and how its last polls went
export type Schedule = { nextAt: number; failures: number; error?: string; unreadable?: boolean };

export type Outcome = { ok: true; active: boolean } | { ok: false; error: unknown };

// a repository that is gone, renamed away or private to the token answers 404 or 403; a 403 for a rate limit passes
export function isUnreadable(e: unknown): boolean {
  return e instanceof GitHubError && (e.status === 404 || (e.status === 403 && !/rate limit/i.test(e.message)));
}

export function afterPoll(prev: Schedule | undefined, now: number, out: Outcome): Schedule {
  if (out.ok) return { nextAt: now + (out.active ? ACTIVE_POLL_MS : IDLE_POLL_MS), failures: 0 };
  const failures = (prev?.failures ?? 0) + 1;
  const error = out.error instanceof Error ? out.error.message : String(out.error);
  if (isUnreadable(out.error)) return { nextAt: now + UNREADABLE_RETRY_MS, failures, error, unreadable: true };
  return { nextAt: now + Math.min(MAX_BACKOFF_MS, ACTIVE_POLL_MS * 2 ** failures), failures, error };
}

// what the pane says of polling: failures that kept on, in red, and repositories the token cannot read, dimmed.
// a success clears both; a repository no longer polled says nothing
export function pollProblems(schedule: ReadonlyMap<RepoName, Schedule>, polled: readonly RepoName[]): { failing?: string; unreadable?: string } {
  const at = polled.map((repo) => [repo, schedule.get(repo)] as const);
  const failing = at.filter(([, s]) => s && !s.unreadable && s.failures >= FAILURES_SHOWN).map(([repo, s]) => `${repo} (${s!.error ?? 'error'})`);
  const unreadable = at.filter(([, s]) => s?.unreadable).map(([repo]) => repo);
  return {
    ...(failing.length ? { failing: `polling failed: ${failing.join('; ')}` } : {}),
    ...(unreadable.length ? { unreadable: `not readable with this token: ${unreadable.join(', ')}` } : {}),
  };
}
