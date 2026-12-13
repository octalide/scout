import { describe, expect, it } from 'vitest';
import { GitHub } from '../src/github.ts';
import { TOOLS, type ToolEnv } from '../src/tools.ts';
import { rowsOf } from '../src/queue.ts';
import type { Entry, Forge, Subscription } from '../src/types.ts';
import { check, forge, issue, iso, pull, T0 } from './fixtures.ts';

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

function env(f: Forge) {
  const state = { queue: [] as Entry[], subs: [] as Subscription[], polled: 0, reverted: [] as string[] };
  let n = 0;
  const e: ToolEnv = {
    now: () => T0,
    gh: new GitHub(async () => ({ status: 500, headers: {}, text: '' }), async () => 't'),
    home: () => 'o/r',
    queue: async () => state.queue,
    setQueue: async (c) => void (state.queue = c(state.queue)),
    subscriptions: async () => state.subs,
    setSubscriptions: async (c) => void (state.subs = c(state.subs)),
    forge: async () => (state.polled++, f),
    rows: async () => rowsOf(state.queue, new Map([[f.repo, f]]), [], []),
    feed: async () => [],
    id: () => `w${++n}`,
    spends: async () => ({ main: { calls: 2, input: 1500, output: 12 }, agents: { calls: 0, input: 0, output: 0 } }),
    revert: async (keys) => void state.reverted.push(...keys),
    agents: async () => [{ id: 'a1', name: 'integrator', status: 'running' }, { id: 'a2', name: 'twin', status: 'running' }, { id: 'a3', name: 'twin', status: 'running' }],
  };
  return { e, state };
}

describe('queue', () => {
  const q = (input: Record<string, unknown>, e: ToolEnv) => tool('queue').run(e, input, undefined);

  it('lays out issues and steps in order, refusing closed and repeated issues', async () => {
    const { e, state } = env(forge({ issues: [issue(1), issue(2, { state: 'closed', closedAt: iso(T0) }), issue(3)] }));
    expect(await q({ action: 'add', items: ['1', '#2', 'o/r#3', 'release scout 0.2.0'] }, e)).toBe('added q1 r#1, q2 r#3, q3 release scout 0.2.0\nr#2 is closed');
    expect(await q({ action: 'add', items: ['1'] }, e)).toBe('added nothing\nr#1 is already q1');
    expect(await q({ action: 'add', items: ['bump the pin'], when: 'merged #14', at: 'before q2', note: 'after review' }, e)).toBe('added q4 bump the pin');
    expect(state.queue.map((x) => x.id)).toEqual(['q1', 'q4', 'q2', 'q3']);
    expect(state.queue[1]).toMatchObject({ text: 'bump the pin', when: { kind: 'merged', repo: 'o/r', pr: 14 }, note: 'after review' });
  });

  it('moves, starts, finishes, undoes, removes and clears', async () => {
    const { e, state } = env(forge({ issues: [issue(1), issue(3)] }));
    await q({ action: 'add', items: ['1', '3', 'release'] }, e);
    await q({ action: 'move', items: ['q3'], at: 'top' }, e);
    expect(state.queue.map((x) => x.id)).toEqual(['q3', 'q1', 'q2']);
    await q({ action: 'start', items: ['#1'] }, e);
    await q({ action: 'done', items: ['q3'] }, e);
    expect(state.queue.map((x) => [x.id, x.startedAt !== undefined, x.doneBy])).toEqual([['q3', true, 'marked'], ['q1', true, undefined], ['q2', false, undefined]]);
    const text = await tool('view').run(e, { what: 'queue' }, undefined);
    expect(text.split('\n').filter((l) => /^(done|now|next):$/.test(l))).toEqual(['done:', 'now:', 'next:']);
    expect(await tool('view').run(e, { what: 'next' }, undefined)).toMatch(/^q2 r#3 issue 3\n  queued/);
    await q({ action: 'undo', items: ['q1'] }, e);
    expect(state.queue[1]?.startedAt).toBeUndefined();
    expect(await q({ action: 'clear' }, e)).toBe('cleared 1 done entry');
    await q({ action: 'remove', items: ['q2'] }, e);
    expect(state.queue.map((x) => x.id)).toEqual(['q1']);
    await expect(q({ action: 'done', items: ['q9'] }, e)).rejects.toThrow(/no entry q9/);
  });

  it('gives started entries to the subagent that starts them or the one named, and never requires one', async () => {
    const { e, state } = env(forge({ issues: [issue(1), issue(3)] }));
    await q({ action: 'add', items: ['1', '3', 'release'] }, e);
    await q({ action: 'start', items: ['q1'] }, e);
    expect(state.queue[0]?.agents).toBeUndefined();
    expect(await tool('queue').run(e, { action: 'start', items: ['q2'] }, 'a9')).toBe('started q2 r#3 for agent a9');
    expect(await q({ action: 'start', items: ['q3'], agent: 'integrator' }, e)).toBe('started q3 release for agent a1');
    await q({ action: 'start', items: ['q1'], agent: 'a1' }, e);
    expect(state.queue.map((x) => x.agents)).toEqual([['a1'], ['a9'], undefined]);
    await expect(q({ action: 'start', items: ['q3'], agent: 'twin' }, e)).rejects.toThrow(/2 live agents are named twin/);
    await expect(q({ action: 'start', items: ['q3'], agent: 'nobody' }, e)).rejects.toThrow(/no live agent nobody/);
    await q({ action: 'undo', items: ['q2'] }, e);
    expect(state.queue[1]?.agents).toBeUndefined();
  });

  it("clears the tracker's mark on any call, and keeps an undo or removal of its change from being made again", async () => {
    const { e, state } = env(forge({ issues: [issue(1)] }));
    state.queue = [
      { id: 'q1', text: 'bump the pin', source: 'queue', addedAt: T0, startedAt: T0, inferred: true },
      { id: 'q2', text: 'write notes', source: 'model', addedAt: T0, startedAt: T0, inferred: true },
      { id: 'q3', text: 'release', source: 'model', addedAt: T0, startedAt: T0, doneAt: T0, doneBy: 'inferred', inferred: true },
    ];
    expect(await tool('view').run(e, { what: 'queue' }, undefined)).toMatch(/q1 bump the pin\n  .*~ inferred from a loop's work/);
    await q({ action: 'move', items: ['q3'], at: 'end' }, e);
    expect(state.queue.find((x) => x.id === 'q3')?.inferred).toBeUndefined();
    await q({ action: 'undo', items: ['q1'] }, e);
    await q({ action: 'remove', items: ['q2'] }, e);
    expect(state.reverted).toEqual(['start q1', 'add write notes']);
    expect(state.queue.map((x) => [x.id, x.inferred])).toEqual([['q1', undefined], ['q3', undefined]]);
  });
});

describe('watch', () => {
  it('subscribes for the calling agent, and lists and unsubscribes', async () => {
    const { e, state } = env(forge({ pulls: [pull(101, { checks: [check('test', 'running')] })] }));
    expect(await tool('watch').run(e, { action: 'subscribe', scope: 'pr 101', until: 'settled', sha: 'aaaaaaa' }, 'A')).toMatch(/^subscribed w1:/);
    expect(state.subs[0]).toMatchObject({ scope: { kind: 'pr', number: 101 }, until: 'settled', sha: 'aaaaaaa', agent: 'A' });
    expect(await tool('watch').run(e, { action: 'list' }, undefined)).toMatch(/w1 r pr #101 .* to agent A/);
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

describe('issue 48', () => {
  it('takes back a reference as it showed it, and keeps the owner where a name is shared', async () => {
    const { e, state } = env(forge({ issues: [issue(3), issue(4)] }));
    const q = (input: Record<string, unknown>) => tool('queue').run(e, input, undefined);
    expect(await q({ action: 'add', items: ['r#3'] })).toBe('added q1 r#3');
    expect(await q({ action: 'start', items: ['r#3'] })).toBe('started q1 r#3');
    state.queue.push({ id: 'q2', issue: { repo: 'x/r', number: 4 }, source: 'queue', addedAt: T0 });
    expect(await tool('view').run(e, { what: 'queue' }, undefined)).toMatch(/^now:\nq1 o\/r#3 /);
    await expect(q({ action: 'add', items: ['r#4'] })).rejects.toThrow(/could be o\/r or x\/r/);
  });
});

describe('issue 50', () => {
  it('names references in view queue by the session namer, as the pane does', async () => {
    const { e, state } = env(forge({ issues: [issue(3)] }));
    state.queue.push({ id: 'q1', issue: { repo: 'o/r', number: 3 }, source: 'queue', addedAt: T0, startedAt: T0 });
    expect(await tool('view').run(e, { what: 'queue' }, undefined)).toMatch(/^now:\nq1 r#3 issue 3\n/);
  });
});

describe('issue 61', () => {
  it('marks a queue start under a parked label so it sticks, and undo clears the mark', async () => {
    const { e, state } = env(forge({ issues: [issue(1, { labels: ['parked'] }), issue(2)] }));
    state.queue = [{ id: 'q1', issue: { repo: 'o/r', number: 1 }, source: 'queue', addedAt: T0 }, { id: 'q2', issue: { repo: 'o/r', number: 2 }, source: 'queue', addedAt: T0 }];
    await tool('queue').run(e, { action: 'start', items: ['q1', 'q2'] }, undefined);
    expect(state.queue.map((x) => [x.id, x.startedAt, x.held])).toEqual([['q1', T0, 'parked'], ['q2', T0, undefined]]);
    await tool('queue').run(e, { action: 'undo', items: ['q1'] }, undefined);
    expect(state.queue[0]?.held).toBeUndefined();
  });
});
