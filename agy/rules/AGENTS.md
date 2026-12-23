# Scout GitHub monitoring

Prefer scout's `github` MCP tools (`view`, `watch`, `log`) over calling `gh` for reading or monitoring GitHub state:

- Use `view` (`issue`, `pr`, `issues`, `prs`, `runs`, `events`, `rates`, `repos`) to inspect GitHub from scout's conditional-ETag cache without burning API quota.
- Use `log` (`job` or `run`, optional `grep` or `tail`) to read CI job logs trimmed to errors instead of `gh run view --log`.
- Never poll `gh` or sleep in a loop waiting on CI, PRs, issues, or releases. Instead call `watch` with `action: "subscribe"` (for CI on a PR pass `scope: "pr <n>"`, `until: "settled"`, and `sha: "<pushed-sha>"`), then launch the wait command it returns using `run_command` with `WaitMsBeforeAsync: 500` and end your turn or continue other work. Antigravity will wake you automatically when the event lands.
- Unmatched events for active watches without a waiter are delivered automatically on your next `PreInvocation` hook.
