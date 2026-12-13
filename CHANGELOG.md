# Changelog

## 0.6.14

- Every merge and close between two polls is told, however many there were. The snapshot reads only the 20 most recently updated closed PRs and closed issues. When more than 20 closed or changed between polls, the older ones fell out and their `merged` or `closed` events were never told, nor the end of a watch waiting on them. A poll that reads the snapshot now pages the closed lists back past the previous snapshot, 100 at a time and up to 10 pages. When nothing moved, the poll still costs no quota (#72).

## 0.6.13

- An event delivered into a main-loop turn the person interrupts is told again on the next turn. A turn interrupted and then edited is rewound out of the conversation, and the events that rode its tool calls or its prompt went with it: a watch missed a merge it had delivered 23 seconds after it happened. The main loop's events are now held until the turn that carried them ends with an answer, and an aborted turn's events ride the person's next turn, or go as a prompt a minute later if no turn has come. An event two subscriptions of one loop take is told once, where a repository watch and a PR watch each told the same merge (#70).

## 0.6.12

- A step under way for over an hour with no condition and no loop on it, live or inferred, shows as stale: marked `?` with `stale` in the pane's CI column, counted in the NOW heading, and flagged in `view queue`. Only a queue call finishes such a step, and two release steps stayed under way for ten hours after their work ended with nothing pointing at them. Inference still never finishes a step (#64).

## 0.6.11

- A release that CI publishes is delivered to `release`, `tag <glob>` and whole-repository watches. CD runs publish as `github-actions[bot]`, and the bot filter dropped every one of them unless the watch set `bots`, so watches missed releases the feed showed. A release is no longer held back as a bot's event. The filter still holds back a bot's comments, reviews, and the issues and PRs it opens (#63).

## 0.6.10

- A subagent's subscriptions go once the agent is stopped (`killed`) or the engine no longer lists it, along with the events still waiting for it. An agent that ended its turn, `completed` or `failed`, keeps what it waits on, since a message resumes it under the same id: a subscription with an `until`, or one on a single PR, issue, run or tag. Its open follows (a whole repository, its releases, a branch or a tag glob) go. Before, a subagent's subscriptions went only when a message to it was refused, which needs a matching event, so watches of finished lanes piled up (#62).

## 0.6.9

- An entry under way whose issue is labelled `parked` or `blocked` goes back to waiting once no live loop works on it, meaning no agent holds it and no loop sits on its branch or is named for it. The label shows in its NEXT row and in `view queue`. mirl#826 and mirl#1105 were labelled while under way and stayed in NOW with nothing on them. A `queue start` made under the label is deliberate and sticks, and the label coming off clears that (#61).

## 0.6.8

- An entry its issue's closing finished comes back when the issue reopens. It returns to waiting, or stays under way while a live agent it was given holds nothing newer, and a loop on its branch or named for it starts it again. mach#5351, closed by a wrong `Closes` and reopened, stayed done until a manual `undo`. An entry a queue call marked done stays done, and so does one whose issue another open entry, or a later finished one, already holds (#60).

## 0.6.7

- The tracker no longer finishes an entry a loop or a queue call made. It read a lane's report that a release PR was ready as the release step done, before anything merged or was tagged. The model's `done` reply is gone: an issue finishes when it closes, and a step when its condition holds (`release v0.2.*`, `merged #14`) or a queue call marks it done. A step naming a release with no condition waits for its `done`. The tracker still starts entries, and a step it added itself still ends when its loop moves on or ends (#58).

## 0.6.6

- The pane's agent column has its `agent` header again, placed and styled as the other column headers, and the column is sized to fit both the header and the widest marker. It still shows only when an entry shown is held, and the title still gives way first (#56).

## 0.6.5

- The pane's agent column is a marker, `◆`, that an agent holds the entry, with the count past one (`◆3`) and led by `~` when only an inferred loop holds it. The agent list keeps who they are, so an unnamed agent's whole description no longer fills the column.
- No pane row wraps. A row wider than the pane was left to the renderer to cut, and rows that copy a link or open a tab are drawn as buttons, which it wrapped instead. Every row, the tab title and the tracker row included, is now cut at the pane's width with `…`, the title still giving way first, and the tab bar is cut at the pane's edge. Widths are counted in terminal columns, so a wide glyph counts as two, and a line break inside a title or event no longer breaks its row.
- The words beside an agent's name in the agent list leave out a reference its name already gives (#54).

## 0.6.4

- The pane's title column is the first to give way. Every other column, the agent column included, holds its longest text whole, and the title takes what is left, down to nothing, before anything else is cut. The agent column is no longer dropped on a narrow pane or capped at 14 columns (#52).

## 0.6.3

- The tracker counts only work as evidence for starting or adding an entry: code edited, built or committed for it, a lane spawned or named for it, or the loop saying it is doing it. Filing, retitling, labelling, commenting on or reading an issue and editing the queue are bookkeeping, shown to the model marked so, and a read whose tool calls kept records and did no work (reads alongside them do not count) starts and adds nothing.
- An issue labelled `parked` or `blocked` is never started or added by the tracker, its repository read again first so a label set in the same window counts, and the model sees the label beside the entry. A branch, a description or a `queue start` still starts it.
- An entry whose issue was transferred to another repository follows GitHub's redirect to its new reference, keeping its id, state, title and agents, and finishes when the new issue closes. A loop on the old reference's branch or name is placed on the new one.
- `view queue` names references as the pane does, `repo#12`, and the README says why that stays unambiguous for a model reading it (#50).

## 0.6.2

- Every reference scout shows (queue entries, agent rows, the pane, `view` and `queue` output, delivered events and their headers) names the repository alone, `mach#5316`. The owner stays only where two repositories the session shows share a name, which replaces the pane's old rule of showing every owner once two owners appeared.
- A row cuts its title before its reference, down to no title at all, and never cuts a reference. The pane's issue column and an agent row's reference column hold their longest reference whole, and an agent row listing several entries cuts between whole references and counts the rest.
- Every call takes a reference back in any spelling: `owner/repo#12`, `repo#12` for a repository the session knows by that name, `#12` or `12`. A name two known repositories share, or one the session does not know, is refused with a request for `owner/repo#12`. A subagent's description names issues as `repo#12` too (#48).

## 0.6.1

- Each loop is placed by its strongest source alone: what it was given, then its description, then its own branch. A subagent sitting in its parent's or the session's directory no longer takes that branch's issue, so a main loop on a lane's branch stops gathering every subagent under that lane's entry.
- A subagent's description places it on queued steps that name one of its references, however spelled (`owner/repo#12`, `repo#12`, `#12`), or most of its words, and starts them. An issue it names that such a step covers joins no new entry.
- The tracker adds no step an entry already names by its issue or its words. A step it added belongs to the loop it read, finishes when that loop is next read on other work or the subagent ends, and goes once another entry names the same work.
- An issue entry keeps its issue's title once it closes, and an issue whose title scout never read shows none instead of its reference twice (#46).

## 0.6.0

- The small model follows the main loop as well as every subagent, at turn ends and every few tool calls, reading what each loop said and called since it last looked. It starts entries a loop began, marks done steps a loop finished, and adds work under way the queue lacks, at most one a call. Each change is marked `~`, a queue call on the entry clears the mark, and an undone change is not made again. The `track` option turns it off.
- A row pinned at the bottom of the pane shows whether it is reading, its calls and tokens, and its latest change. `view rates` splits its spend between the main loop and the subagents (#44).

## 0.5.0

- A small model (`haiku`, low effort) infers what an agent works on when no assignment, branch or description places it, from its description, progress summary, last tool calls and the open queue entries. It answers with an open entry, a short line when none fits, or nothing, and is asked only when the progress summary changes or a turn ends. The guess labels the agent's row and the pane's agent column, led by `~`, and never adds, starts or finishes an entry. Any other source replaces it.
- `view rates` shows the calls and tokens inference spent this session. The `infer` option turns it off. It is on by default (#38).
- A loop on the head branch of an open entry's PR works on that entry whatever the branch is named: its row names it, the pane lists it, and the entry starts (#38).

## 0.4.2

- An agent row's title takes the rest of the row, so its PR, CI, status, age and tokens end at the right edge (#41).

## 0.4.1

- The agent rows scout draws line up in shared columns: reference, title, PR and CI, then status, age and tokens. A nested row's title is narrower by its indent, so its later columns hold (#39).

## 0.4.0

- An agent's row in the agent list is drawn as one line: what it is on with its title, the PR and CI mark, then status, age and tokens. An agent scout knows nothing of keeps the engine's row.
- `queue start` takes an optional `agent` (an id or a name) and gives the entries to that subagent, and a subagent's own start takes them. What an agent was last given outranks its branch and description, so a row follows an agent that moved on. Nothing requires it.
- An issue a description names stops counting once it closes (#36).

## 0.3.1

- A title row under the tab bar names the open tab in bold with what it holds, so the open tab reads at a glance (#34).

## 0.3.0

- The pane has tabs: all, done, now, next, watching and events, each with its count, fixed at the top. Press one with a click, or with its digit while the pane has focus. Every tab but `all` lists every entry of its section in a part that scrolls, done and events newest first.
- In the overview, a section heading opens its tab, and `›` marks one cut short.
- A row with a link (an issue, a pr, an event) copies it when pressed (#32).

## 0.2.4

- Only the newest run of each workflow speaks for a pr's head. A run cancelled by a rerun or a base change no longer turns a passing pr into a CI failure (#30).

## 0.2.3

- The pane lists the session's subscriptions in a WATCHING section between NEXT and EVENTS, one line each: what it watches, the tags and ci it takes, its until, and the agent it delivers to (#28).

## 0.2.2

- DONE, NOW and NEXT are one aligned table, a line an entry, under one header: issue, title, pr, ci and agent. Failing jobs take one more line. Running jobs and their step move to `view pr`, and the last event stays in EVENTS. The title takes the width left, and the agent column drops on a narrow pane (#26).

## 0.2.1

- `queue`, `watch` and `view` are in the agent's own tool list rather than behind ToolSearch, so an agent sees them before it reaches for `gh`. Their descriptions say to prefer scout for reading GitHub state and waiting on it, and `log` stays deferred with a search hint (#23).

## 0.2.0

- The work set is now the session's queue, and its timeline: issues and steps in order, each stamped as it starts and finishes. A step finishes on a release or a merge it names, or when marked done. `queue` replaces `track`, and `view` gains `queue` and `next`. The pane reads DONE (the last three), NOW and NEXT above the events. A session from 0.1.0 starts with an empty queue once (#16).
- Poll failures reach the pane only after three in a row and clear on the next success. A repository the token cannot read (404, or a 403 that is no rate limit) is shown once, dimmed, and asked again hourly instead of every few minutes (#18).
- A subagent named or described with issue references (`owner/repo#12`, `#12`) works on those issues, and its row in the agent list leads with them. Naming stays optional (#17).

## 0.1.0

The first release, replacing helm for a single session.

- Work read from git: the issue a loop's branch names joins the session's work, kept until a while after the issue closes, with `track` for work with no branch (#3, #5).
- GitHub polled from inside the session over the engine's http, with conditional probes. Repository state kept in session state, so a reload diffs on rather than seeding again (#2).
- Subscriptions to a repository, issue, PR, branch, run, tag or the releases, delivered to the loop that made them by its next tool call, a message or a prompt (#4, #12).
- Tools `track`, `watch`, `view` and `log` (#5).
- A pane of work and events, a status line, and `/scout` (#6).
