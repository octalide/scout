import type { Names } from './repo.ts';
import type { Letter, RepoName, ScoutEvent } from './types.ts';

export type Timer = { cancel: () => void };

export type MailHost = {
  now: () => Promise<number>;
  // keeps what still waits, so a reload hands it on
  save: (letters: Letter[]) => Promise<void>;
  // a turn of the main loop's own; false when a hook dropped it, so no turn comes of it
  submit: (text: string) => Promise<boolean>;
  // undefined once the engine queued it, else why it refused
  send: (agent: string, text: string) => Promise<string | undefined>;
  // an agent nothing can reach any more: its subscriptions go
  orphan: (agent: string) => Promise<void>;
  // the agent's status as the engine lists it now; undefined when it is not listed
  status: (agent: string) => Promise<string | undefined>;
  after: (ms: number, fn: () => Promise<void>) => Timer;
  log: (line: string) => void;
  // how the session names repositories now, for each letter's header
  names: () => Promise<Names>;
};

// how long a letter waits for its agent's next tool call before it goes by message
export const GRACE_MS = 60_000;

const FINISHED: ReadonlySet<string> = new Set(['completed', 'failed', 'killed']);

// events as one text: grouped under a header per repository, each with its detail and link
export function deliveryText(events: readonly ScoutEvent[], names: Names): string {
  const groups = new Map<RepoName, string[]>();
  for (const e of events) {
    const lines = groups.get(e.repo) ?? [];
    lines.push(e.text, ...(e.detail ?? []).map((d) => `  ${d}`), ...(e.url ? [`  ${e.url}`] : []));
    groups.set(e.repo, lines);
  }
  return [...groups].map(([repo, lines]) => [`[scout ${names(repo)}]`, ...lines].join('\n')).join('\n\n');
}

// where a letter lands. one for the main loop rides its next tool call while a turn runs; between turns, every letter
// waiting goes as one prompt, which starts a turn. either way it is held until that turn ends with an answer, since an
// interrupted turn can be rewound out of the conversation with what it carried; then it waits again. one for an agent
// rides that agent's next tool call; after the grace, or at once when the agent has ended, it goes as a message, which
// resumes an ended agent. a message the engine refuses goes to the main loop as a relay and the agent's subscriptions go
export class Mailbox {
  private waiting: Letter[] = [];
  // main-loop letters handed to the turn under way or on its way, not yet kept by an answered turn end
  private riding: Letter[] = [];
  private readonly timers = new Map<string, Timer>();
  // a main-loop turn runs, or a prompt this mailbox submitted is on its way to one: either ends at turn.complete
  private busy = false;
  // main-loop turn events seen, so a submission can tell whether they took over the busy flag while it waited
  private moves = 0;
  private readonly host: MailHost;

  constructor(host: MailHost) {
    this.host = host;
  }

  // what a reload kept: main-loop letters wait for the next turn's end or tool call, an agent's are armed again. one a
  // turn carried that had not ended is told again, since nothing says it was kept
  async restore(letters: readonly Letter[]): Promise<void> {
    for (const l of letters) await this.receive(l.event, l.agent, l.at);
  }

  async receive(event: ScoutEvent, agent: string | undefined, when?: number): Promise<void> {
    const at = when ?? (await this.host.now());
    if ([...this.waiting, ...this.riding].some((l) => l.event.id === event.id && l.agent === agent)) return;
    this.waiting.push({ event, ...(agent !== undefined ? { agent } : {}), at });
    await this.save();
    if (agent === undefined) return this.prompt();
    const status = await this.host.status(agent);
    if (status === undefined || FINISHED.has(status)) return this.flush(agent);
    this.arm(agent, Math.max(0, at + GRACE_MS - (await this.host.now())));
  }

  // the text that rides a tool call's result: what waits for the calling loop
  async attach(agent: string | undefined): Promise<string | undefined> {
    if (!this.waiting.some((l) => (l.agent ?? '') === (agent ?? ''))) return undefined;
    const names = await this.host.names();
    const mine = this.take(agent ?? '');
    // an agent's turns are never rewound, so what reaches its loop is kept there
    if (agent === undefined) this.riding.push(...mine);
    try {
      await this.save();
    } catch (e) {
      // what was not handed over still waits
      this.riding = this.riding.filter((l) => !mine.includes(l));
      this.waiting = [...mine, ...this.waiting];
      throw e;
    }
    this.disarm(agent ?? '');
    return deliveryText(mine.map((l) => l.event), names);
  }

  turnStarted(): void {
    this.busy = true;
    this.moves++;
  }

  // a main-loop turn ended: what it carried is kept, and what is still waiting starts the next one. an aborted turn's
  // letters wait again for the person's next turn, and go as a prompt after the grace if none has come
  async turnEnded(aborted = false): Promise<void> {
    this.busy = false;
    this.moves++;
    const carried = this.riding;
    this.riding = [];
    if (aborted) {
      this.waiting = [...carried, ...this.waiting];
      await this.save();
      if (this.waiting.some((l) => l.agent === undefined) && !this.timers.has('')) {
        this.timers.set(
          '',
          this.host.after(GRACE_MS, async () => {
            this.timers.delete('');
            await this.prompt();
          }),
        );
      }
      return;
    }
    if (carried.length) await this.save();
    await this.prompt();
  }

  // an agent's loop ended: what waits for it goes now, as a message that resumes it
  async agentEnded(agent: string): Promise<void> {
    if (this.waiting.some((l) => l.agent === agent)) await this.flush(agent);
  }

  // an agent nothing will deliver to any more: what waits for it goes, untold
  async forget(agent: string): Promise<void> {
    if (!this.waiting.some((l) => l.agent === agent)) return;
    this.take(agent);
    this.disarm(agent);
    await this.save();
  }

  pending(): number {
    return this.waiting.length;
  }

  private save(): Promise<void> {
    return this.host.save([...this.riding, ...this.waiting]);
  }

  stop(): void {
    for (const t of this.timers.values()) t.cancel();
    this.timers.clear();
  }

  private take(key: string): Letter[] {
    const mine = this.waiting.filter((l) => (l.agent ?? '') === key).sort((a, b) => a.at - b.at);
    this.waiting = this.waiting.filter((l) => (l.agent ?? '') !== key);
    return mine;
  }

  private arm(key: string, ms: number): void {
    if (this.timers.has(key)) return;
    this.timers.set(
      key,
      this.host.after(ms, async () => {
        this.timers.delete(key);
        await this.flush(key);
      }),
    );
  }

  private disarm(key: string): void {
    this.timers.get(key)?.cancel();
    this.timers.delete(key);
  }

  // the main loop's waiting letters as one prompt, unless a turn runs or one is on its way
  private async prompt(): Promise<void> {
    while (!this.busy && this.waiting.some((l) => l.agent === undefined)) {
      this.busy = true;
      const moves = this.moves;
      const held = this.riding.length;
      const text = await this.attach(undefined);
      // a prompt a hook dropped was refused, not lost, so its letters are not held for a turn that never comes
      if (text !== undefined) {
        if (!(await this.submit(text, false))) {
          this.riding.splice(held);
          await this.save();
        }
      } else if (moves === this.moves) this.busy = false;
    }
  }

  // a prompt holds the loop busy until its turn ends; one a hook dropped starts no turn, so the loop goes back to how
  // it was, unless a turn started or ended meanwhile and the turn events hold the flag
  private async submit(text: string, was: boolean): Promise<boolean> {
    this.busy = true;
    const moves = this.moves;
    if (await this.host.submit(text)) return true;
    this.host.log('scout: a prompt of events was dropped by a hook');
    if (moves === this.moves) this.busy = was;
    return false;
  }

  private async flush(agent: string): Promise<void> {
    const text = await this.attach(agent);
    if (text === undefined) return;
    let refused: string | undefined;
    try {
      refused = await this.host.send(agent, text);
    } catch (e) {
      refused = (e as Error).message;
    }
    if (refused === undefined) return;
    this.host.log(`scout: a message to agent ${agent} was refused (${refused}); relayed to the main loop`);
    await this.submit([`[scout relay] for agent ${agent}, which a message could not reach (${refused}); its subscriptions are dropped`, text].join('\n'), this.busy);
    await this.host.orphan(agent);
  }
}
