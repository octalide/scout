import { describe, expect, it } from 'vitest';
import { GitHub } from '../src/github.ts';
import { TOOLS, type ToolEnv } from '../src/tools.ts';
import type { Forge, Subscription, WorkItem } from '../src/types.ts';
import { rowsOf } from '../src/work.ts';
import { check, forge, issue, iso, pull, T0 } from './fixtures.ts';

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

function env(f: Forge) {
  const state = { work: [] as WorkItem[], subs: [] as Subscription[], polled: 0 };
  let n = 0;
  const e: ToolEnv = {
    now: () => T0,
    gh: new GitHub(async () => ({ status: 500, headers: {}, text: '' }), async () => 't'),
    home: () => 'o/r',
    work: async () => state.work,
    setWork: async (c) => void (state.work = c(state.work)),
    subscriptions: async () => state.subs,
    setSubscriptions: async (c) => void (state.subs = c(state.subs)),
    forge: async () => (state.polled++, f),
    rows: async () => rowsOf(state.work, new Map([[f.repo, f]]), [], []),
    feed: async () => [],
    id: () => `w${++n}`,
  };
  return { e, state };
}

describe('track', () => {
  it('tracks open issues with a note, refuses closed ones, and removes', async () => {
    const { e, state } = env(forge({ issues: [issue(1), issue(2, { state: 'closed', closedAt: iso(T0) })] }));
    const out = await tool('track').run(e, { issues: [1, 2], note: 'design first' }, undefined);
    expect(out).toBe('tracking o/r#1\nnot tracked, already closed: o/r#2');
    expect(state.work).toEqual([{ repo: 'o/r', number: 1, source: 'track', note: 'design first', addedAt: T0 }]);
    expect(await tool('view').run(e, { what: 'work' }, undefined)).toMatch(/^o\/r#1 \[open\] issue 1\n  nobody on it · no pr · tracked: design first/);
    await tool('track').run(e, { issues: [1], remove: true }, undefined);
    expect(state.work).toEqual([]);
  });
});

describe('watch', () => {
  it('subscribes for the calling agent, and lists and unsubscribes', async () => {
    const { e, state } = env(forge({ pulls: [pull(101, { checks: [check('test', 'running')] })] }));
    expect(await tool('watch').run(e, { action: 'subscribe', scope: 'pr 101', until: 'settled', sha: 'aaaaaaa' }, 'A')).toMatch(/^subscribed w1:/);
    expect(state.subs[0]).toMatchObject({ scope: { kind: 'pr', number: 101 }, until: 'settled', sha: 'aaaaaaa', agent: 'A' });
    expect(await tool('watch').run(e, { action: 'list' }, undefined)).toMatch(/w1 o\/r pr #101 .* to agent A/);
    expect(await tool('watch').run(e, { action: 'unsubscribe', id: 'w1' }, undefined)).toBe('unsubscribed w1');
    expect(state.subs).toEqual([]);
  });

  it('answers at once when the head it waits on already settled', async () => {
    const { e, state } = env(forge({ pulls: [pull(101, { checks: [check('test', 'failure')] })] }));
    expect(await tool('watch').run(e, { action: 'subscribe', scope: 'pr 101', until: 'settled' }, undefined)).toMatch(/^not subscribed, nothing left to wait for: pr #101 @aaaaaaa already settled failure/);
    expect(state.subs).toEqual([]);
  });

  it('refuses a scope it does not know', async () => {
    const { e } = env(forge());
    await expect(tool('watch').run(e, { action: 'subscribe', scope: 'fleet' }, undefined)).rejects.toThrow(/unknown scope/);
  });
});
