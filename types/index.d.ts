// scout's state contract: every value it keeps in $.state, and the plain data those values are made of

export type ScoutRepo = `${string}/${string}`;

export type ScoutAuthor = { login: string; bot: boolean };

export type ScoutNote = { author: ScoutAuthor; at: string; url: string; text: string };

export type ScoutIssue = {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  // why it closed, as github says it (completed, not_planned, duplicate)
  reason?: string;
  author: ScoutAuthor;
  labels: string[];
  assignees: string[];
  comments: number;
  lastComment?: ScoutNote;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

export type ScoutCheckState = 'queued' | 'running' | 'success' | 'failure' | 'neutral' | 'skipped' | 'cancelled';

// one check on a commit: a check run, with its actions job and run when it has one, or a commit status
export type ScoutCheck = {
  name: string;
  state: ScoutCheckState;
  url?: string;
  job?: number;
  run?: number;
  workflow?: string;
  startedAt?: string;
  completedAt?: string;
};

export type ScoutPull = {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  author: ScoutAuthor;
  head: string;
  sha: string;
  base: string;
  closes: number[];
  review?: string;
  mergeable?: string;
  comments: number;
  lastComment?: ScoutNote;
  reviews: number;
  lastReview?: ScoutNote & { state: string };
  checks: ScoutCheck[];
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

export type ScoutStep = { number: number; name: string; state: ScoutCheckState };

export type ScoutJob = {
  id: number;
  run: number;
  name: string;
  state: ScoutCheckState;
  url: string;
  steps: ScoutStep[];
  startedAt?: string;
  completedAt?: string;
};

export type ScoutRun = {
  id: number;
  workflow: string;
  branch: string;
  sha: string;
  event: string;
  state: ScoutCheckState;
  url: string;
  actor: string;
  // its ref is a tag, not a branch
  tag?: boolean;
  createdAt: string;
  updatedAt: string;
  // read while the run is in flight and once as it completes
  jobs?: ScoutJob[];
};

export type ScoutRelease = {
  id: number;
  tag: string;
  name: string;
  url: string;
  draft: boolean;
  prerelease: boolean;
  author: ScoutAuthor;
  publishedAt?: string;
};

export type ScoutVerdict = 'pending' | 'success' | 'failure' | 'none';

// what the ci diff remembers between polls
export type ScoutCiMemory = {
  // pr@sha -> the verdict last told for that head
  settled: Record<string, ScoutVerdict>;
  // pr@sha -> when the head was first seen with checks unfinished
  pending: Record<string, number>;
  // pr@sha -> its stall was told
  stalled: Record<string, true>;
};

// one repository as of its last poll, kept so a reload goes on diffing from it rather than seeding afresh
export type ScoutForge = {
  repo: ScoutRepo;
  defaultBranch: string;
  issues: ScoutIssue[];
  pulls: ScoutPull[];
  runs: ScoutRun[];
  releases: ScoutRelease[];
  memory: ScoutCiMemory;
  // ref name -> whether it is a tag, looked up once
  tags: Record<string, boolean>;
  // issue number -> where github redirects it, for an issue transferred to another repository
  moved?: Record<number, { repo: ScoutRepo; number: number }>;
  snapshotAt: number;
  polledAt: number;
};

export type ScoutScope =
  | { kind: 'repo' }
  | { kind: 'issue'; number: number }
  | { kind: 'pr'; number: number }
  | { kind: 'branch'; name: string }
  | { kind: 'run'; id: number }
  | { kind: 'tag'; glob: string }
  | { kind: 'release' };

export type ScoutCiFilter = 'settled' | 'failures' | 'all' | 'none';

export type ScoutUntil = 'settled' | 'merged' | 'closed' | { at: string };

export type ScoutSubscription = {
  id: string;
  repo: ScoutRepo;
  scope: ScoutScope;
  ci: ScoutCiFilter;
  // the item tags delivered; absent takes the scope's defaults
  tags?: string[];
  bots: boolean;
  until?: ScoutUntil;
  // a pr subscription's head: ci on another head is not the verdict it waits on
  sha?: string;
  // the loop it delivers to; absent for the main loop
  agent?: string;
  createdAt: number;
};

// what completes a step on its own: a release published in a repository under a matching tag, or a pr merged
export type ScoutCondition = { kind: 'release'; repo: ScoutRepo; glob: string } | { kind: 'merged'; repo: ScoutRepo; pr: number };

// one entry of the session's queue: an issue, or a step of free text. the queue is the session's timeline: started
// and done stamp when an entry moved, and an entry neither started nor done waits in order
export type ScoutEntry = {
  id: string;
  issue?: { repo: ScoutRepo; number: number };
  text?: string;
  // an issue's title as the forge last gave it while the entry was open
  title?: string;
  when?: ScoutCondition;
  note?: string;
  // queue: the queue tool put it there; loop: a loop took up the issue first, on its branch or named for it; model: the
  // tracker read it from a loop's work
  source: 'queue' | 'loop' | 'model';
  // its latest change was the tracker's inference, until a queue call on it says otherwise
  inferred?: true;
  // the loop (agent id, or main) whose work the tracker read a step it added from
  loop?: string;
  // the agent ids queue start gave it to; an agent holds one entry at most, the one it was last given
  agents?: string[];
  // the label (parked, blocked) its issue carried when a queue call started it, so that start sticks. without it, an
  // under-way entry whose issue carries either label goes back to waiting once no live loop works on it
  held?: string;
  addedAt: number;
  startedAt?: number;
  doneAt?: number;
  // what finished it: closed, merged, released, or marked by the queue tool
  doneBy?: 'closed' | 'merged' | 'released' | 'marked' | 'inferred';
};

export type ScoutEventKind = 'issue' | 'pr' | 'ci' | 'release';

export type ScoutEvent = {
  id: string;
  kind: ScoutEventKind;
  repo: ScoutRepo;
  at: number;
  issue?: number;
  pr?: number;
  branch?: string;
  run?: number;
  sha?: string;
  tag?: string;
  // what a filter reads: opened, closed, reopened, merged, ready, draft, comment, review, pushed, edited, labeled,
  // settled, stalled, completed, success, failure, cancelled, published, prerelease
  tags: string[];
  author?: ScoutAuthor;
  // one line, then detail lines
  text: string;
  detail?: string[];
  url?: string;
};

// an event waiting for its loop, with when it was queued
export type ScoutLetter = { event: ScoutEvent; agent?: string; at: number };

// what a small model last read an agent as working on: an open entry's id, a short line when none fits, or neither.
// kept for every attempt, so the progress summary it read is not asked about again
export type ScoutGuess = { label: string; at: number; entry?: string; text?: string };

// what inference has spent this session, in calls and tokens
export type ScoutSpend = { calls: number; input: number; output: number };

// the same, split between following the main loop and the subagents
export type ScoutSpends = { main: ScoutSpend; agents: ScoutSpend };

// what the tracker keeps between calls: where it last read each loop (agent id, or main), the changes loops undid that it
// must not make again, and its latest change
export type ScoutTracker = { cursors: Record<string, string>; reverted: string[]; last?: { at: number; text: string } };

declare module 'claude-code' {
  interface PluginState {
    scout: {
      queue: Shaped<ScoutEntry[]>;
      subscriptions: Shaped<ScoutSubscription[]>;
      forge: StateFamily<Shaped<ScoutForge | null>>;
      // the latest events seen across the polled repositories, newest last, for the pane
      feed: Shaped<ScoutEvent[]>;
      // events not yet handed to the loop they are for
      letters: Shaped<ScoutLetter[]>;
      // agent id -> its latest inferred work, advisory and below every other source
      guesses: Shaped<Record<string, ScoutGuess>>;
      spend: Shaped<ScoutSpends>;
      tracker: Shaped<ScoutTracker>;
      // the pane's tab: the overview or one section with every entry
      tab: 'all' | 'done' | 'now' | 'next' | 'watching' | 'events';
      // bumped as scout's joined view changes, so a drawing that reads it is drawn again
      stamp: number;
    };
  }
}
