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

## Work

Work is read from git, not claimed. An issue joins the session's work when the main loop, or any live agent, is in a working directory on a branch that names it: `feat/12`, `fix/12`, or any branch ending in `/12` or `-12`. An agent spawned with worktree isolation on `fix/12` is therefore working on issue 12, with no step of its own. An issue stays in the work after its agent ends, while its PR goes through CI, and leaves ten minutes after it closes.

`track` adds an issue that has no branch yet, or removes one that was dropped.

## Events

`watch` subscribes the calling loop (the main loop or an agent) to a repository, an issue, a PR, a branch, a run, a tag glob or the releases. An event rides that loop's next tool call. Once the loop has ended its turn, the event arrives as a message that resumes the agent, or as a prompt that starts a turn of the main loop. To wait on CI:

```
watch subscribe, scope "pr 14", until "settled", sha <the head you pushed>
```

then end the turn. A subscription made after the head already settled answers at once instead.

Subscriptions, work and the last state of every repository are kept in session state. A plugin reload or a resumed conversation goes on where it was, and a verdict that landed in between is still delivered.

## Tools

| tool | does |
|---|---|
| `track` | add issues to the session's work with an optional note, or remove them |
| `watch` | subscribe, unsubscribe, list |
| `view` | work, issue (body and comments), pr (checks and live jobs), issues, prs, runs, events, rates |
| `log` | a CI job's log trimmed to its errors, a grep or a tail, or every failed job of a run |

## Pane

The pane opens at session start, and `/scout` opens it again. The top section lists the work: one row per issue, marked by its PR head's CI verdict. Each row shows the branch, the PR and its draft state, CI progress, the loops on it and the issue's note. Below that are a line for each running or failing job with the step it is on, and the issue's latest event. The latest events across every polled repository fill the rest of the pane. The status line counts work, running CI and failures.

## Polling

A repository is polled when it holds work, has a subscription, or is the session's own checkout. Each poll makes three conditional requests, which cost no API quota when nothing changed, and reads the full GraphQL snapshot only when one of them moved. Repositories with work or CI in flight are polled every 20 seconds, and the rest every 2 minutes.

## Development

```sh
npm ci
npm run typecheck
npm test                 # unit tests, *.spec.ts
claude plugin test .     # engine tests, *.test.tsx
claude plugin validate .
claude --plugin-dir .    # a session with this checkout loaded
```
