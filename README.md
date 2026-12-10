# scout

GitHub awareness for a Claude Code session. scout shows which issues the session and its agents are working on, with each one's PR and CI, and delivers repository events (issues, comments, reviews, pushes, CI verdicts, releases) to the agent that asked for them.

It replaces [helm](https://github.com/octalide/helm), without its coordination layer: no roles, ledger, dispatch or phases. Work is read from git: a `feat/N` or `fix/N` branch in a worktree an agent runs in is that agent working on issue N.

Work in progress.
