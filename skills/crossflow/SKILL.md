---
name: crossflow
description: Run Claude, Codex and Gemini (Antigravity agy) agents side by side from any of the three apps. Use from Codex or Antigravity when the user asks for Claude agents, a Claude opinion or a Claude review; use from Claude Code when the user says "use codex", "codex-flow", "cross-check with codex", "cross-check with gemini", wants a second opinion from another company's model, or wants to save Claude quota; use from any of them for one job that mixes providers. Not for work that needs this chat's connected accounts or history, or for jobs so small that a 10 to 20 second start dominates.
---

# crossflow

`crossflow` starts agents of the *other* apps (or a mix) and brings their answers back here. Each agent is a separate headless Claude Code, Codex or Antigravity (`agy`, which runs Gemini) process on this computer, using that app's own login and plan. The three providers are `claude`, `codex` and `agy`. `crossflow help` lists every command; the README in `tools/crossflow/` is the full reference.

For agents of your own kind, use your own built-in subagents. They are cheaper to start and already visible.

## Before you start agents

- **Brief each agent fully.** It sees the project files and the project's instruction files, and nothing from this chat. Put brief and fleet files in a temporary folder, never in the repo.
- **Pick the limit.** `read-only` for reviews and research, `workspace-write` for edits. Two agents that edit at the same time each need `"isolation": "worktree"`.
- **Name the model and effort.** Claude: `haiku`, `sonnet`, `opus`, `fable` with `low` to `max`. Codex: leave the model out to use the user's default; `low` to relay or look up, `medium` for ordinary work, `high` to verify. Unset Claude agents run on `sonnet` at `medium`. Gemini (`agy`): `gemini-4-neon` (the default, at `high`) for most work with `low` to `xhigh`, `gemini-4-carbon` for cheap lookups with `low` to `high`; `agy models` lists the rest. An effort the model does not take is refused before anything starts.
- **Keep fleets small.** Up to 8 agents covers most jobs; 30 is the cap. Four Claude agents and four Gemini agents run at once, the rest wait. They share the user's normal plan limit, and `crossflow status` shows how much is used.
- **Gemini agents have three limits of their own.** They need macOS (their only fence is a macOS sandbox). A lean one does not start while Antigravity has MCP servers or plugins set up: pass `"tools": "all"` only if the user wants those reachable. Their commands keep network access.
- Agents never commit or stage (git's own folder is closed to them), and they cannot start more agents. You own checking and merging their work.

## Start them

**One agent:**

```
crossflow solo --provider claude --model sonnet --effort medium --prompt-file /abs/brief.md --label "api review"
```

It prints one JSON report: `status`, `result`, `error`, `sessionId`, `usage`.

**Several at once:** write a file, then run it.

```json
{
  "name": "auth review",
  "provider": "claude",
  "agents": [
    { "label": "security", "promptFile": "security.md", "model": "opus", "effort": "high" },
    { "label": "tests", "prompt": "List untested branches in src/auth", "schemaFile": "gaps.schema.json" },
    { "label": "second opinion", "provider": "codex", "effort": "high", "promptFile": "security.md" },
    { "label": "third opinion", "provider": "agy", "model": "gemini-4-neon", "effort": "high", "promptFile": "security.md" }
  ]
}
```

```
crossflow fleet /abs/fleet.json --target /abs/repo --detach     # returns at once with a run id
crossflow wait RUN --target /abs/repo --timeout-ms 240000       # exit 3: still running, call it again. exit 4: finished, some agents failed
```

Fleet agents are `read-only` unless the entry says otherwise. Schemas should be strict: `additionalProperties: false` and every property `required`.

**Several steps that depend on each other:** write a run script (README, "Run scripts") and use `crossflow run`.

## Show them in this app's own interface

**In Codex.** For up to 6 agents, give each its own row. Before delegating, run `printenv CODEX_THREAD_ID` once in the parent chat. Replace PARENT_ID below with that literal ID so the footer counts these agents in the parent chat. Each relay has a different ID, so never expand the variable inside the relay. If the parent ID is unavailable, omit the assignment. Leave direct launches unchanged.

Spawn one subagent per agent, on the model your list describes as the fastest or most affordable, at `low` effort, with exactly this task and nothing else:

> You are a relay. Run this one command with escalated permissions if a sandbox is active, wait until it exits (poll the same session; it can take minutes, and silence is normal), then reply with exactly the JSON it printed. Do not do the task yourself, do not read files, do not run anything else, and do not retry.
> `CODEX_THREAD_ID='PARENT_ID' crossflow solo --provider claude --model MODEL --effort EFFORT --sandbox SANDBOX --label 'LABEL' --target 'REPO' --prompt-file 'BRIEF'`

The user sees them in `/subagents`. Wait for all of them, and close them if you have a tool for that. For more than 6, use `crossflow fleet --detach`. Either way the Codex footer shows a live count if the user has the crossflow footer installed.

Claude needs the internet. If crossflow says the sandbox blocks it, rerun the command with escalated permissions; do not change the user's config yourself.

**In Antigravity.** Use the bridge, which gives every agent its own card and a row in `/tasks`. Call the `run_workflow` tool, not a shell command:

```
run_workflow(
  ScriptPath="<install folder>/workflows/crossflow_fleet.py",   # absolute; the last line of `crossflow help` names the folder
  Description="crossflow: what the agents are for",
  Args={"target": "/abs/repo", "agents": [
    {"label": "review", "provider": "claude", "promptFile": "/abs/brief.md", "model": "sonnet", "effort": "medium", "sandbox": "read-only"}
  ]})
```

Each entry takes the same fields as a fleet file, with absolute paths; `prompt` works in place of `promptFile`. It runs in the background and you are told when it ends; its output holds every agent's full report. Tell the user they can watch the agents in `/tasks`. Only when `run_workflow` is missing, run `crossflow fleet --detach` as a shell command instead.

**In Claude Code.** Use the bridge, which gives every agent a row in the footer and `/workflows`:

```
Workflow({
  scriptPath: '<install folder>/workflows/crossflow-fleet.workflow.mjs',   // absolute; the last line of `crossflow help` names the folder
  args: { target: '/abs/repo', agents: [
    { label: 'audit', provider: 'codex', promptFile: '/abs/brief.md', sandbox: 'read-only', effort: 'medium' },
  ] },
})
```

Each agent there must finish inside about 9 minutes. For longer work run `crossflow run` or `crossflow fleet` as a background command instead.

## While they run and after

- `crossflow status RUN`, `crossflow logs RUN AGENT`: progress, and what one agent did.
- `crossflow send RUN AGENT --prompt "…"`: a follow-up to a finished agent, which keeps its memory.
- `crossflow open RUN AGENT --print`: the command that reopens an agent as a normal chat. Give it to the user when they want to talk to that agent.
- `result.json`: every answer, plus `failures` and `worktrees` to collect. Each command prints its path (`result: …`); it is outside the repo, under `~/.claude/crossflow-state/runs/`.

**Check before you report.** Read the answers, confirm important claims in the code yourself, and say which agents failed. An agent that failed with `quota`, `auth`, `billing`, `setup` or `environment` needs the user, not a retry. Do not quietly do the failed agent's job yourself and present it as the other model's opinion.
