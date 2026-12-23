# scout

GitHub awareness for one Claude Code session. scout shows which issues the session and its agents are working on, with each issue's PR, CI and running jobs. It delivers repository events (new issues, comments, reviews, pushes, CI verdicts, finished runs, releases) to whichever loop asked for them, so an agent can wait on CI by ending its turn instead of polling.

It replaces [helm](https://github.com/octalide/helm) without the coordination layer. There are no roles, claims, dispatch, phases, daemon or web page. One agent can work on any number of issues at once, and there is nothing to claim or report.

## Install

```
/plugin install scout --marketplace octalide/scout@main
```

or from a shell:

```sh
claude plugin marketplace add octalide/scout@main
claude plugin install scout@scout
```

scout is a function-hook plugin, which is early access. Turn on `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` in the `env` block of `settings.json`. It needs `gh` logged in (`gh auth login`), and reads the token gh holds. Nothing else runs: the mod polls GitHub itself from inside the session.

## Queue

The queue is the session's plan and its timeline. It holds issues and free-form steps (a release, a pin bump) in the order they are meant to happen, and stamps each as it starts and finishes. It belongs to the conversation: nothing is written to GitHub, and nothing outside the session sees it.

How the work is split stays the agent's choice. One loop may work through several issues, an agent may take one, or the main loop may do it all. scout reads what happens instead of dictating it. An issue starts on its own when the main loop or any live agent sits in a working directory on a branch that names it (`feat/12`, `fix/12`, or any branch ending in `/12` or `-12`), and joins the queue if it is not in it. A loop on the head branch of a queued issue's PR works on that issue too, whatever the branch is named. A subagent whose description (or name) names issues (`owner/repo#12`, `repo#12` for a repository the session knows, or `#12` in its own repository) works on them instead, whatever its branch, while they are open. A reference counts once scout reads it as an issue, so a PR number or a stray one adds nothing. A description places a subagent on queued steps too: a step whose text names one of the same references, however each spells it (`owner/repo#12`, `repo#12`, `#12`), or most of the same words. A subagent that sits in its parent's or the session's directory (one spawned without a worktree of its own) is not attributed by that branch, since it is its parent's. Each loop is placed by its strongest source alone: what it was given, then its description, then its own branch. A description is fixed at spawn, so an agent that moves on can be given its new work: `queue start` with `agent` (an id or a name) gives the entries to that subagent, and a subagent that calls `start` itself takes them. An agent holds what it was last given, which outranks its branch and description until the entry finishes, and `undo` takes it back. All of this is optional. An agent named for nothing and given nothing is attributed by its own branch alone, and the main loop can work inline without any of it.

A small model (`haiku`, at low effort) follows every loop, the main loop and each subagent alike. At a loop's turn end, and every few tool calls within a long turn, it reads what the loop said and the tools it called since it last looked (never what the tools returned), with the open and recently done queue entries. No new messages means no call. It does two things with that.

- It keeps the queue current where the loops did not: it starts a waiting entry a loop began, and adds at most one entry a call for work under way the queue lacks, never one an entry already names by its issue or its words. It never finishes an entry a loop or a queue call made, whatever a loop says about it: an issue finishes when it closes, and a step when its condition holds or a queue call marks it done, so a step naming a release with no condition waits for its `done`. A step it added belongs to the loop it read: it finishes when that loop is next read as on other work, or the subagent ends, and it goes once another entry names the same work. Issues still finish when they close, and an issue entry keeps its title after. Only work counts as evidence: code edited, built or committed for an entry, a lane spawned or named for it, or the loop saying it is doing it. Filing, retitling, labelling, commenting on or reading an issue and editing the queue are bookkeeping, shown to the model marked so, and a read whose tool calls kept records and did no work (reads alongside them do not count) starts and adds nothing. An issue labelled `parked` or `blocked` is never started or added by the tracker (its repository is read again first, so a label set in the same window counts), though a branch, a description or a `queue start` still starts it. An entry already under way whose issue gains either label goes back to waiting once no live loop works on it (an agent holding it, or a loop on its branch or named for it), and its row shows the label. A `queue start` made under the label is deliberate and sticks, and the label coming off clears that. Each change is marked `~` in the pane and in `view queue`. Any queue call on the entry clears the mark, and an `undo` or `remove` of the tracker's change keeps it from making that change again.
- For a loop nothing above places, it says what the loop is on: an entry, or a short line of its own. That only labels, led by `~` on the agent's row (dim) and on the pane's agent marker, and a start, a branch or a description replaces it. A subagent is also read when its progress summary changes.

A row pinned at the bottom of the pane shows whether it is reading a loop now, its calls and tokens, and its latest change. `view rates` splits its spend between the main loop and the subagents. Tokens are the measure, as the plugin API gives no dollar figure per call. In `/config`, `track` turns off the queue changes and `infer` the labels. Both are on by default, and with both off it is never asked.

An agent scout attributes has its row in the agent list drawn as one line: what it is on with the title, the PR and CI mark, then its status, age and tokens (`mach#5316 cut the 8.0.2 release  #5320 dft ◐  running  12m  48k`). The title gives way first on a narrow row, down to nothing, and the reference is never cut and links to the PR or issue. The words beside its name lead with the same entry where a surface shows them, leaving out a reference the name already gives. An agent scout knows nothing of keeps the engine's row. An issue finishes when it closes, and its entry comes back when it reopens: under way while a live agent it was given holds nothing newer, else waiting, for a loop on its branch or named for it to start again. An entry a queue call marked done stays done. A step finishes when its condition holds (`release v0.2.*`, `merged #14`) or when it is marked done.

Everywhere scout shows a reference (the pane, agent rows, tool output and delivered events) it names the repository alone, `mach#5316`, and keeps the owner only where two repositories the session shows share a name. Every call takes a reference back in any spelling: `owner/repo#12`, `repo#12` for a repository the session knows by that name, `#12` or `12` in the checkout's repository. `view queue` follows the same rule on purpose, though a model reads it: a short reference is unambiguous within the session, since one is shown short only when no other repository the session shows has that name, and it reads back as the same issue. An agent's name and an entry's note are printed as they were written.

An issue transferred to another repository is followed. When an open entry's issue no longer resolves where it was, scout asks GitHub once where it went, and a redirect to the new issue re-keys the entry to its new reference, keeping its id, state, title and agents. The entry then finishes when the new issue closes. Where the queue already holds the new reference, the old entry goes.

The pane shows the last few finished entries, everything under way and what waits. `view queue` lists the whole timeline. Finished entries are kept for the conversation, up to the newest 200.

## Events

`watch` subscribes the calling loop (the main loop or an agent) to a repository, an issue, a PR, a branch, a run, a tag glob or the releases. An event rides that loop's next tool call. Once the loop has ended its turn, the event arrives as a message that resumes the agent, or as a prompt that starts a turn of the main loop. An event reaches each loop once, however many of its subscriptions take it. The main loop's events are held until the turn that carried them ends with an answer. An interrupted turn can be rewound out of the conversation with what it carried, so its events ride the person's next turn again, or go as a prompt a minute later if no turn has come. To wait on CI:

```
watch subscribe, scope "pr 14", until "settled", sha <the head you pushed>
```

then end the turn. A subscription made after the head already settled answers at once instead.

A subagent's subscriptions go with it once it is stopped or the engine no longer lists it, and whatever waits for it goes too. An agent that ended its turn keeps what it waits on, since a message resumes it under the same id: a subscription with an `until`, or one on a single PR, issue, run or tag. Its open follows (a whole repository, its releases, a branch or a tag glob) go, since they would resume a finished agent at every event.

Events from bot accounts (a bot's comments, reviews, and issues or PRs it opens) are left out unless a subscription sets `bots`. A release is never left out, since CI publishes almost every release as `github-actions[bot]`.

Subscriptions, the queue and the last state of every repository are kept in session state. A plugin reload or a resumed conversation goes on where it was, and a verdict that landed in between is still delivered.

## Tools

| tool | does |
|---|---|
| `queue` | add issues and steps in order, move, start, finish, undo, remove, clear the done |
| `watch` | subscribe, unsubscribe, list |
| `view` | queue, next, issue (body and comments), pr (checks and live jobs), issues, prs, runs, events, rates |
| `log` | a CI job's log trimmed to its errors, a grep or a tail, or every failed job of a run |

## Pane

The pane opens at session start, and `/scout` opens it again. DONE shows the last three finished entries, oldest first. NOW lists each entry under way, marked by its PR head's CI verdict, with the branch, the PR and its draft state, CI progress, its note, and `◆` under the `agent` header when an agent holds it, with the count past one (`◆3`). A step under way for over an hour with no condition and no loop on it, live or inferred, is marked `?` with `stale` in its CI column, and the NOW heading counts them, since only a queue call can end it. `view queue` says so on its line too. The column shows when an entry shown is held. Who they are is in the agent list. Under each come a line for every running or failing job with the step it is on, and the entry's latest event. NEXT numbers what waits, in order, with `parked` or `blocked` where its issue carries the label. Every column but the title holds its longest text whole, and the title takes what is left, so a narrow pane cuts the title first, down to nothing. Every row stays on one line, and a pane narrower than the other columns cuts it at its right edge with `…`, counting wide glyphs as two columns. The latest events across every polled repository fill the rest of the pane. The status line counts what is under way, what waits, running CI and failures.

## Polling

A repository is polled when an open entry or its condition names it, it has a subscription, or is the session's own checkout. Each poll makes three conditional requests, which cost no API quota when nothing changed, and reads the full GraphQL snapshot only when one of them moved. The snapshot holds the 20 most recently updated closed issues and closed PRs. When more than that closed or changed since the last snapshot, the poll pages further back, 100 at a time and up to 10 pages, until it passes the last snapshot. A merge queue or a sweep of closes still has every merge and close told. Repositories with open entries or CI in flight are polled every 20 seconds, and the rest every 2 minutes. A failing poll backs off up to 10 minutes and reaches the pane after three in a row. A repository the token cannot read is listed dimmed and asked again hourly.

## Antigravity

The `agy/` directory packages scout's GitHub monitoring system (without the queue, pane or Haiku tracker) as an Antigravity CLI plugin using Node 24 directly with no extra dependencies.

```sh
ln -s /path/to/scout/agy ~/.gemini/config/plugins/scout
agy plugin validate --strict ~/.gemini/config/plugins/scout
```

It exposes the `view`, `watch`, and `log` MCP tools backed by a shared Unix-socket polling daemon (`~/.cache/scout-agy/`), `SessionStart`/`PreToolUse`/`PreInvocation` hooks for repo tracking and event delivery, `agy/wait.ts` for reactive background waits, and `agy/rules/AGENTS.md`.

## Development

```sh
npm ci
npm run typecheck
npm test                 # unit tests, *.spec.ts
claude plugin test .     # engine tests, *.test.tsx
claude plugin validate .
claude --plugin-dir .    # a session with this checkout loaded
agy plugin validate --strict ./agy
```
