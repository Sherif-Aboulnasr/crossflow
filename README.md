# Crossflow

Run Claude Code, Codex and Gemini agents side by side, from any of the three.

![Crossflow runs three reviews in parallel. When Gemini stops, it reuses the Claude Code and Codex results and retries only Gemini.](docs/review.svg)

Ask Codex for three Claude reviewers, ask Claude for a second opinion from Codex and from Gemini, or mix all three in one job. Gemini runs through Google's Antigravity CLI (`agy`). Every agent is the real, unmodified CLI running headless on your own computer under the login it already has. crossflow starts them, limits them, retries them, keeps their work apart and brings back checked answers.

```
$ crossflow status
crossflow · auth review (r_4f2a91)  2:41  [running]
  ✔ a01 security                 claude opus-5-5 high      1:52  88.1k in · 4.2k out
  ◐ a02 tests                    claude sonnet-5-5 medium  2:38  61.0k in · 2.9k out  $ rg -n "describe\(" test/auth
  ◐ a03 second opinion           codex high                2:38  $ git log --oneline -20 -- src/auth
└─ 1/3 done · 149.1k in (120.4k cached) / 7.1k out
   claude plan: 41% of the seven day limit used
```

No dependencies. Needs Node 22 or newer, and whichever of `claude`, `codex` and `agy` you want to use, already signed in. Built and tested on macOS; Linux should work for Claude and Codex, Windows is untested. Gemini agents need macOS: see the table of what agents are allowed to do.

## Install

```
# From the repository root after cloning with the GitHub Code button
mkdir -p ~/.local/bin
ln -s "$PWD/run.mjs" ~/.local/bin/crossflow
crossflow help
```

### Optional chat integrations

Run the link command for each app you use. Keep any existing skill directory intact.

```sh
mkdir -p ~/.claude/skills ~/.agents/skills ~/.gemini/antigravity-cli/skills
ln -s "$PWD/skills/crossflow" ~/.claude/skills/crossflow    # teaches Claude Code to use it
ln -s "$PWD/skills/crossflow" ~/.agents/skills/crossflow    # teaches Codex to use it
ln -s "$PWD/skills/crossflow" ~/.gemini/antigravity-cli/skills/crossflow    # teaches Antigravity's CLI to use it
```

### Try a review without starting any models

From the Crossflow checkout, run the [example fleet](examples/review.json) against a project you trust. Replace the target with its directory.

```sh
crossflow fleet examples/review.json --dry-run --target /path/to/project
```

Remove `--dry-run` to have Codex review the diff and Claude check test coverage. The live run uses both accounts. Run scripts are executable JavaScript with your own permissions. Review their contents before running them.

## Three ways to start agents

**One agent.** Prints one JSON report.

```
crossflow solo --provider claude --model sonnet --effort medium --prompt "What does src/auth/token.ts get wrong?"
```

**A fleet.** Several agents at once, from a JSON file. Agents are `read-only` unless they say otherwise. `promptFile` and `schemaFile` are relative to the fleet file; `cd` is relative to the target. At most 30 agents.

```json
{
  "name": "auth review",
  "provider": "claude",
  "agents": [
    { "label": "security", "promptFile": "security.md", "model": "opus", "effort": "high" },
    { "label": "tests", "prompt": "List untested branches in src/auth", "schemaFile": "gaps.schema.json" },
    { "label": "second opinion", "provider": "codex", "effort": "high", "promptFile": "security.md" }
  ]
}
```

```
crossflow fleet review.json --detach
crossflow wait
```

**A run script.** For steps that depend on each other. A plain ES module:

```js
export const meta = { name: 'find and verify', phases: ['Find', 'Verify'], maxAgents: 12 };

export default async function ({ agent, pipeline, phase }) {
  return pipeline(
    ['src/auth', 'src/billing'],
    (dir) => agent(`Find bugs in ${dir}`, { provider: 'claude', phase: 'Find', sandbox: 'read-only', schema: BUGS }),
    (found, dir) => agent(`Try to disprove each of these bugs in ${dir}: ${JSON.stringify(found)}`,
      { provider: 'codex', effort: 'high', phase: 'Verify', sandbox: 'read-only', schema: VERDICTS }),
  );
}
```

```
crossflow run find.mjs --target ~/code/shop
```

| The script gets | |
| --- | --- |
| `agent(prompt, options)` | The answer: a string, an object when `schema` is set, or `null` if it failed. |
| `agentReport(prompt, options)` | The whole report: `status`, `result`, `error`, `fatalReason`, `sessionId`, `usage`, `worktree`. Pass `sessionId` back as `resume` to continue that agent. |
| `parallel([() => …])` | Runs all and waits for all. A task that throws becomes `null`. |
| `pipeline(items, ...stages)` | Takes each item through the stages on its own. A stage gets `(value, item, index)`. |
| `phase(title)`, `log(text)` | Progress display. |
| `budget` | `total`, `spent()`, `remaining()` in tokens. |
| `args`, `target`, `runDir` | `--args-json`, the project folder, this run's folder. |

`meta` takes `name`, `phases`, `provider` (default `codex`), `maxAgents` (default 50), `maxConcurrent` and `maxTokens`.

## Agent options

| Option | Default | |
| --- | --- | --- |
| `provider` | | `claude`, `codex` or `agy` (Gemini). Fleets and `solo` must name one. |
| `model` | Claude `sonnet`, Codex: your config, agy `gemini-4-neon` | Any name the CLI accepts. `agy models` lists Antigravity's. |
| `effort` | Claude `medium`, Codex: your config, agy `high` | Claude `low` to `max`; Codex also has `minimal`; agy `low` to `xhigh`, checked against what the model takes. |
| `sandbox` | `workspace-write` in scripts, `read-only` in fleets and `solo` | See below. |
| `tools` | `lean` | `all` gives the agent your own CLI setup: MCP servers, connected accounts, plugins. |
| `schema` | | A JSON Schema. The answer is checked, and a wrong shape is retried. Make it strict. |
| `isolation` | | `worktree` gives the agent its own copy of the last commit. |
| `cd` | the target | Work in another folder. |
| `timeoutMs` | 20 min, `solo` 8 min | A hard stop for the whole process tree. |
| `retries` | 2, `solo` 1 | For timeouts, dropped connections and wrong shapes. A used-up plan or a login problem is never retried. |
| `resume` | | Continue an earlier agent by its session id. |
| `label`, `phase` | | Display only. |

A misspelt option is an error, not a silent default.

## What agents are allowed to do

| `sandbox` | Claude agent | Codex agent | Gemini agent (agy) |
| --- | --- | --- | --- |
| `read-only` | No edit tools. The operating system blocks shell writes to the project. | Codex's own read-only sandbox. | A macOS sandbox profile that crossflow writes: no writes to its folder or anywhere else, except temp folders and Antigravity's own conversation store. |
| `workspace-write` | Edits and shell writes inside its folder only, except other agents' worktrees and git's own folder. | Codex's workspace-write sandbox: its folder and the system's temp folders, no network for commands and no extra writable folders, whatever your own Codex config allows. | The same profile, with its folder opened, except other agents' worktrees and git's own folder. |
| `danger-full-access` | No limits. With it, a worktree is only a starting folder, not a fence. | The same. | The same: no profile at all. |

A Gemini agent is held only by that profile. Antigravity has no switch for which tools an agent gets, and without a person to ask it refuses every tool, so crossflow runs it with its permission questions off, inside `sandbox-exec`. Where that program is missing (anything but macOS), a Gemini agent does not start unless you ask for `danger-full-access`. It cannot write any path with a `.git` part, in its folder or in a temp folder, so it can neither change a repository nor build one elsewhere and move it in. It cannot move its own folder, write your cache folders (tools it runs get a cache folder of the agent's own, removed when it finishes), or reach other apps through Apple Events, `open` or `launchctl`. The profile starts from "allow": it does not limit the network or other system services, which is one more reason the last paragraph of this section applies.

By default agents are also **lean**: a shell, files and the web, and nothing else. This matters more than it sounds. A plain `codex exec` inherits everything connected to your account, and on one machine that was 519 tools, including ones that deploy sites, change scheduled jobs and write to analytics, all outside the file sandbox. Lean agents also use about a third of the input tokens. Lean agents load no settings files either, yours or the project's, so no hooks run: a hook runs outside the sandbox, and a project's settings are files that an earlier agent could have written. `tools: 'all'` turns all of this back on. Antigravity cannot switch its MCP servers or plugins off for one run, so a lean Gemini agent only starts when none are set up, and says so otherwise.

Also by default:

- **Your plan, not your wallet.** API key variables are removed before an agent starts. If Claude Code still reports that it would bill a key, or Codex is signed in with one, the agent is stopped. Set `CROSSFLOW_CLAUDE_BILLING=api`, `CROSSFLOW_CODEX_BILLING=api` or `CROSSFLOW_AGY_BILLING=api` to use keys on purpose.
- **No agents starting agents.** An agent that calls crossflow is refused.
- **No commits.** Agents are told never to commit. An agent's worktree is removed only if it is completely empty, so work is never thrown away.
- **Limits stick.** A follow-up to an agent runs under the limits of the turn it continues.
- **Each agent gets only its own login.** A Codex agent never sees Claude's or Google's credentials, and so on for each of the three. Nothing that ties a process to the chat that started it is passed on either.
- **Only its own folders.** `clean` removes a folder only if its journal says it is that run, and a new run never moves into a folder that already exists.
- **Project rules still apply.** `CLAUDE.md` and `AGENTS.md` load for every agent.
- **No login handling.** crossflow never reads, stores or passes on a login token.
- **Its own records are out of reach.** They are kept outside the project. On top of that, a follow-up is only made wide by a flag, never by what a record says, session ids are checked before they reach a command line, and git is never allowed to run programs named by a folder an agent wrote in.
- **Git's own folder is closed to writers.** Its settings and hooks name programs that git runs the next time anyone uses the repository. Codex keeps `.git` read-only by itself, and Claude and Gemini writers are denied it by crossflow. `git status` and `git diff` still work for an agent; staging and committing are yours to do.

These are guard rails for well-meant agents, not a wall against hostile code. A write-enabled agent that is not in a worktree of its own can still change the project it was pointed at, including the files other agents will read. Use a container or a virtual machine for code you do not trust.

## Following and continuing

| | |
| --- | --- |
| `crossflow list` | Every run in this project. |
| `crossflow status [RUN]`, `watch [RUN]` | One look, or a live view. `--json` for programs. |
| `crossflow wait [RUN] [--timeout-ms N]` | Waits. Exit code 3 means still running. |
| `crossflow logs [RUN] [AGENT] [--follow]` | What one agent is doing, as readable text. |
| `crossflow send RUN AGENT --prompt "…"` | A follow-up to a finished agent. It remembers everything and keeps the same limits. |
| `crossflow open RUN AGENT` | Reopens an agent as a normal chat in your terminal. |
| `crossflow stop RUN` | Ends a run and its agents. |
| `crossflow clean [--older-than-days N] [--yes]` | Removes old runs, never one that still holds an agent's changes. |

`RUN` defaults to the latest. `AGENT` is an id such as `a01`, or a label.

Exit codes: `0` done, `1` failed, `2` bad usage, `3` still running (`wait`), `4` the run finished but some agents failed.

A run keeps its records outside your project, in `~/.claude/crossflow-state/runs/<project>/<run>/`: `result.json` (answers, totals, failures, worktrees), `journal.jsonl` (every event) and `agents/<id>/` (prompt, raw events, answer). Every command prints the path it wrote, and `crossflow list --json` has each run's folder. They are outside the project because crossflow acts on them later from outside any sandbox, so no agent may be able to change them. Only worktrees are in the project, in `.crossflow/<run>/wt/<agent>/`, hidden from `git status` without touching your `.gitignore`.

**Resuming.** `--resume RUN` replays finished agents for free and runs the rest. Agents are matched by their prompt and options, not their order. So if you add a new step that changes files, an unchanged later agent that reads those files still replays its old answer; start a fresh run in that case.

## Seeing agents inside Claude Code, Codex and Antigravity

- **Claude Code rows:** `workflows/crossflow-fleet.workflow.mjs` gives every agent its own row in the footer and `/workflows`.
- **Antigravity rows:** `workflows/crossflow_fleet.py`, run with Antigravity's `run_workflow` tool, gives every agent a card. The terminal app shows a live count under the prompt and one row per agent in `/tasks`, where `k` stops the run and its agents.
- **Codex rows:** the skill has Codex start one small helper per agent, so each shows in `/subagents`.
- **Status lines:** live runs are published as small JSON files in `~/.claude/crossflow-state/` (change it with `CROSSFLOW_STATE_DIR`), with the chat that started them, counts and providers. A status line can show them; check that `pid` is alive before believing a file that has no `endedAt`.

Match the displayed chat's ID to `thread` (Codex) or `session` (Claude Code) for both running and finished agents. A directory can contain several chats. Leave unowned runs out of the footer. A Codex relay sets `CODEX_THREAD_ID` for its single Crossflow command to the parent chat's ID. Crossflow strips that variable before starting the external worker.

## Running it from inside Antigravity

A Gemini chat can start Claude and Codex agents the same way: it runs `crossflow` as a shell command, or the workflow above for a row per agent. Antigravity gives its commands a set of `ANTIGRAVITY_*` variables that belong to that chat, and crossflow removes them from every agent it starts.

## Running it from inside Codex's sandbox

Agents need the internet, and Codex's sandbox blocks it by default. crossflow says so at once. Either approve the command to run outside the sandbox, or set this in `~/.codex/config.toml`:

```toml
[sandbox_workspace_write]
network_access = true
```

That setting is for your own Codex chats. Agents that crossflow starts still get no network for their commands.

Inside that sandbox, a read-only Claude agent runs without a shell (macOS cannot start a second sandbox inside the first), a Claude agent in a worktree is refused (its shell could reach the main project), Claude sessions may not be saved for `send` and `open`, and sandboxed Codex and Gemini agents are refused for the same reason.

## Plans and terms

Agents count against the plan of the account that is signed in, exactly as if you ran the CLI yourself. Use your own accounts. If you build a product for other people on this, read [Claude Code's legal page](https://code.claude.com/docs/en/legal-and-compliance), OpenAI's terms and Google's terms first; the rules for products are stricter.

## Development

`npm test` runs everything against stand-in CLIs: no plan usage or network requests. It can't notice a change in the real CLIs, so after upgrading one, also try `crossflow solo --provider claude --model haiku --prompt "Reply PONG"` and the same with `codex` and `agy`.

| File | |
| --- | --- |
| `run.mjs` | Command line, starting and ending a run. |
| `engine.mjs` | Runs agents: limits, retries, budget, worktrees, cache. |
| `runs.mjs` | Run folders on disk: finding, locking, reading. |
| `spawn.mjs` | Starting and reliably ending processes; worktrees. |
| `lib.mjs` | Journal, semaphore, schema checks. |
| `providers/` | Everything specific to one CLI. A new CLI is one new file. |
| `render.mjs`, `state.mjs` | Display, and the status line files. |
