import { describe, expect, it } from 'vitest';
import { deliveryText, GRACE_MS, Mailbox } from '../src/mailbox.ts';
import type { Letter, ScoutEvent } from '../src/types.ts';
import { namesOf } from '../src/repo.ts';

function harness(status: Record<string, string | undefined>, refuse?: string, drop = false) {
  const out = { submitted: [] as string[], sent: [] as [string, string][], orphaned: [] as string[], saved: [] as Letter[][], timers: [] as { ms: number; fn: () => Promise<void> }[] };
  const now = 1_000_000;
  const box = new Mailbox({
    now: async () => now,
    names: async () => namesOf(['o/r', 'o/x']),
    save: async (l) => void out.saved.push([...l]),
    submit: async (t) => {
      out.submitted.push(t);
      return !drop;
    },
    send: async (a, t) => {
      out.sent.push([a, t]);
      return refuse;
    },
    orphan: async (a) => void out.orphaned.push(a),
    status: async (a) => status[a],
    after: (ms, fn) => {
      out.timers.push({ ms, fn });
      return { cancel: () => (out.timers = out.timers.filter((t) => t.fn !== fn)) };
    },
    log: () => {},
  });
  const ev = (id: string, repo: `${string}/${string}` = 'o/r'): ScoutEvent => ({ id, kind: 'issue', repo, at: now, tags: [], text: `text ${id}` });
  return { box, out, ev };
}

describe('mailbox', () => {
  it('rides the next tool call while a turn runs, and sends what the turn left as one prompt when it ends', async () => {
    const h = harness({});
    h.box.turnStarted();
    await h.box.receive(h.ev('e1'), undefined);
    expect(h.out.submitted).toEqual([]);
    expect(await h.box.attach(undefined)).toBe('[scout r]\ntext e1');
    await h.box.receive(h.ev('e2'), undefined);
    await h.box.receive(h.ev('e3', 'o/x'), undefined);
    await h.box.turnEnded();
    expect(h.out.submitted).toEqual(['[scout r]\ntext e2\n\n[scout x]\ntext e3']);
  });

  it('starts a turn when idle, and holds what lands before that turn ends for one more prompt', async () => {
    const h = harness({});
    await h.box.receive(h.ev('e1'), undefined);
    await h.box.receive(h.ev('e2'), undefined);
    expect(h.out.submitted.length).toBe(1);
    await h.box.turnEnded();
    expect(h.out.submitted).toEqual(['[scout r]\ntext e1', '[scout r]\ntext e2']);
  });

  it('frees the loop when a hook drops the prompt', async () => {
    const h = harness({}, undefined, true);
    await h.box.receive(h.ev('e1'), undefined);
    await h.box.receive(h.ev('e2'), undefined);
    expect(h.out.submitted.length).toBe(2);
  });

  it('holds an agent letter for its next tool call, then messages it after the grace', async () => {
    const h = harness({ A: 'running' });
    await h.box.receive(h.ev('e1'), 'A');
    expect(h.out.timers[0]?.ms).toBe(GRACE_MS);
    await h.out.timers[0]!.fn();
    expect(h.out.sent).toEqual([['A', '[scout r]\ntext e1']]);
  });

  it('messages an agent that has ended at once, and relays and orphans it when refused', async () => {
    const h = harness({ A: 'completed' }, 'no such agent');
    await h.box.receive(h.ev('e1'), 'A');
    expect(h.out.sent.length).toBe(1);
    expect(h.out.submitted[0]).toMatch(/^\[scout relay\] for agent A/);
    expect(h.out.orphaned).toEqual(['A']);
  });

  it('forgets what waits for an agent nothing will deliver to, its timer with it', async () => {
    const h = harness({ A: 'running', B: 'running' });
    await h.box.receive(h.ev('e1'), 'A');
    await h.box.receive(h.ev('e2'), 'B');
    await h.box.forget('A');
    expect(h.out.saved.at(-1)?.map((l) => l.agent)).toEqual(['B']);
    expect(h.out.timers.length).toBe(1);
    expect(await h.box.attach('A')).toBeUndefined();
  });

  it('keeps one letter per event and loop, and saves what waits', async () => {
    const h = harness({ A: 'running' });
    await h.box.receive(h.ev('e1'), 'A');
    await h.box.receive(h.ev('e1'), 'A');
    expect(h.out.saved.at(-1)?.length).toBe(1);
    expect(await h.box.attach('A')).toBe('[scout r]\ntext e1');
    expect(await h.box.attach('A')).toBeUndefined();
    expect(h.out.saved.at(-1)).toEqual([]);
  });
});

describe('issue 70', () => {
  it('holds what rode a main-loop turn until it ends answered, and keeps one letter while it rides', async () => {
    const h = harness({});
    h.box.turnStarted();
    await h.box.receive(h.ev('e1'), undefined);
    expect(await h.box.attach(undefined)).toBe('[scout r]\ntext e1');
    expect(h.out.saved.at(-1)?.map((l) => l.event.id)).toEqual(['e1']);
    await h.box.receive(h.ev('e1'), undefined);
    expect(await h.box.attach(undefined)).toBeUndefined();
    await h.box.turnEnded();
    expect(h.out.submitted).toEqual([]);
    expect(h.out.saved.at(-1)).toEqual([]);
  });

  it('sends what rode an aborted turn again on the next turn, not over the interrupt', async () => {
    const h = harness({});
    h.box.turnStarted();
    await h.box.receive(h.ev('e1'), undefined);
    expect(await h.box.attach(undefined)).toBe('[scout r]\ntext e1');
    await h.box.receive(h.ev('e2'), undefined);
    await h.box.turnEnded(true);
    expect(h.out.submitted).toEqual([]);
    expect(h.out.saved.at(-1)?.map((l) => l.event.id)).toEqual(['e1', 'e2']);
    expect(h.out.timers[0]?.ms).toBe(GRACE_MS);
    h.box.turnStarted();
    expect(await h.box.attach(undefined)).toBe('[scout r]\ntext e1\ntext e2');
    expect(h.out.timers).toEqual([]);
    await h.box.turnEnded();
    expect(h.out.saved.at(-1)).toEqual([]);
  });

  it('prompts with what an aborted turn left once the grace passes and no turn has come', async () => {
    const h = harness({});
    h.box.turnStarted();
    await h.box.receive(h.ev('e1'), undefined);
    await h.box.attach(undefined);
    await h.box.turnEnded(true);
    await h.out.timers[0]!.fn();
    expect(h.out.submitted).toEqual(['[scout r]\ntext e1']);
  });

  it('holds a prompt of letters until its turn ends, and tells them again when that turn is aborted', async () => {
    const h = harness({});
    await h.box.receive(h.ev('e1'), undefined);
    expect(h.out.submitted).toEqual(['[scout r]\ntext e1']);
    h.box.turnStarted();
    await h.box.turnEnded(true);
    expect(h.out.submitted.length).toBe(1);
    await h.box.receive(h.ev('e2'), undefined);
    expect(h.out.submitted).toEqual(['[scout r]\ntext e1', '[scout r]\ntext e1\ntext e2']);
  });

  it('holds nothing of a prompt a hook dropped', async () => {
    const h = harness({}, undefined, true);
    await h.box.receive(h.ev('e1'), undefined);
    expect(h.out.saved.at(-1)).toEqual([]);
  });
});

describe('issue 48', () => {
  it('heads each repository by name, with its owner where another shares it', () => {
    const ev = (repo: `${string}/${string}`): ScoutEvent => ({ id: repo, kind: 'issue', repo, at: 0, tags: [], text: 'issue #1 opened' });
    expect(deliveryText([ev('octalide/scout'), ev('briar-systems/mach')], namesOf(['octalide/scout', 'briar-systems/mach']))).toBe('[scout scout]\nissue #1 opened\n\n[scout mach]\nissue #1 opened');
    expect(deliveryText([ev('octalide/scout')], namesOf(['octalide/scout', 'someone/scout']))).toBe('[scout octalide/scout]\nissue #1 opened');
  });
});
