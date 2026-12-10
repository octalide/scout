import { describe, expect, it } from 'vitest';
import { GitHubError } from '../src/github.ts';
import { ACTIVE_POLL_MS, afterPoll, IDLE_POLL_MS, isUnreadable, MAX_BACKOFF_MS, pollProblems, type Schedule, UNREADABLE_RETRY_MS } from '../src/schedule.ts';
import type { RepoName } from '../src/types.ts';

const fail = (prev: Schedule | undefined, error: unknown, now = 0) => afterPoll(prev, now, { ok: false, error });

describe('afterPoll', () => {
  it('polls active repositories sooner and resets failures on success', () => {
    expect(afterPoll({ nextAt: 0, failures: 4, error: 'x' }, 10, { ok: true, active: true })).toEqual({ nextAt: 10 + ACTIVE_POLL_MS, failures: 0 });
    expect(afterPoll(undefined, 10, { ok: true, active: false }).nextAt).toBe(10 + IDLE_POLL_MS);
  });

  it('backs off a transient failure up to the cap', () => {
    let s = fail(undefined, new Error('socket hang up'));
    expect(s).toEqual({ nextAt: ACTIVE_POLL_MS * 2, failures: 1, error: 'socket hang up' });
    for (let k = 0; k < 10; k++) s = fail(s, new GitHubError('GET x: http 502', 502));
    expect(s.nextAt).toBe(MAX_BACKOFF_MS);
    expect(s.unreadable).toBeUndefined();
  });

  it('marks a repository the token cannot read, but not a rate limit', () => {
    expect(isUnreadable(new GitHubError('GET x: http 404 Not Found', 404))).toBe(true);
    expect(isUnreadable(new GitHubError('GET x: http 403 Resource not accessible', 403))).toBe(true);
    expect(isUnreadable(new GitHubError('GET x: http 403 API rate limit exceeded', 403))).toBe(false);
    expect(isUnreadable(new Error('404'))).toBe(false);
    expect(fail(undefined, new GitHubError('GET x: http 404', 404))).toMatchObject({ nextAt: UNREADABLE_RETRY_MS, unreadable: true });
  });
});

describe('pollProblems', () => {
  const sched = new Map<RepoName, Schedule>([
    ['o/flaky', { nextAt: 0, failures: 1, error: 'reset' }],
    ['o/down', { nextAt: 0, failures: 3, error: 'http 502' }],
    ['o/gone', { nextAt: 0, failures: 1, error: 'http 404', unreadable: true }],
    ['o/old', { nextAt: 0, failures: 9, error: 'http 502' }],
  ]);

  it('says nothing of one failure, red after three in a row, dim for unreadable, and only of polled repositories', () => {
    expect(pollProblems(sched, ['o/flaky', 'o/down', 'o/gone'])).toEqual({ failing: 'polling failed: o/down (http 502)', unreadable: 'not readable with this token: o/gone' });
    expect(pollProblems(sched, ['o/flaky'])).toEqual({});
  });
});
