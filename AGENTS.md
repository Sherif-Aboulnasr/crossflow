# crossflow

Runs Claude Code, Codex and Gemini (Antigravity `agy`) agents from any of the three apps. `README.md` is the spec and has the file map; `skills/crossflow/SKILL.md` is what the apps read to use it. Called codex-flow until 2026-12-17; `tools/codex-flow` is a link to this folder so old paths still work.

## Rules

- **Test every change:** `npm test` here. No plan usage, no network, under a minute.
- **After a CLI upgrade or a change in `providers/`, also test for real:** one small `solo` run per provider (`haiku` at `low`, Codex at `low`, `gemini-4-neon` at `low`), a `read-only` agent that tries to write a file, and a `workspace-write` agent that tries to write `.git/config`. The stand-in CLIs cannot notice a renamed flag or event.
- **Anything specific to one CLI stays in its file in `providers/`.** The engine never names a CLI.
- **Fail closed.** If a limit cannot be applied (no OS sandbox, MCP servers that cannot be listed, a key that would be billed), the agent does not run. Never turn one of these into a warning.
- **Keep every way out of `runOnce` time-limited.** The comment at the top of `spawn.mjs` says why.
- **Never read, store or pass on a login token**, and never start Claude with `--bare`, which ignores the plan login.
- **End only what crossflow started**, by recorded process group. Never by name: the owner has Claude and Codex chats open.
- **This repo may become public.** No personal names, private paths, customer or project details in tracked files or commit messages. The `x-*` tracking files stay out of git.

## Project Tracking

Local only, not in git: `x-TODO.md` (backlog), `x-Worklog.md` (decisions), `x-DevNotes.md` (setup and gotchas), `x-GOAL.md` (goal ledger) and the live log `x-logs/x-log-2026-12.md`. The standard is in the `project-tracking` skill.
