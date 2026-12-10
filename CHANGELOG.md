# Changelog

## 0.1.0

The first release, replacing helm for a single session.

- Work read from git: the issue a loop's branch names joins the session's work, kept until a while after the issue closes, with `track` for work with no branch (#3, #5).
- GitHub polled from inside the session over the engine's http, with conditional probes. Repository state kept in session state, so a reload diffs on rather than seeding again (#2).
- Subscriptions to a repository, issue, PR, branch, run, tag or the releases, delivered to the loop that made them by its next tool call, a message or a prompt (#4, #12).
- Tools `track`, `watch`, `view` and `log` (#5).
- A pane of work and events, a status line, and `/scout` (#6).
