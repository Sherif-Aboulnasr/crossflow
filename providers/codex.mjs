// providers/codex.mjs: OpenAI Codex CLI, through `codex exec --json`.
// Event and flag names checked against codex-cli 0.178.
import path from 'node:path';
import { capture } from '../spawn.mjs';
import {
  CREDENTIAL_VARS, PARENT_SESSION_VARS, ProviderError, commandWorks, insideCodexSandbox, oneLine, othersCredentials, refuseWithoutNetwork, without,
} from './shared.mjs';

// A plain `codex exec` inherits the owner's whole setup: on a machine with connected apps that was
// 519 tools, among them ones that edit scheduled automations, deploy sites and write to analytics.
// The shell sandbox does not cover those, so "read-only" was not read-only. It also cost about
// three times the input tokens. `tools: 'all'` turns them back on.
const LEAN_FEATURES = ['apps', 'plugins', 'browser_use', 'computer_use', 'in_app_browser', 'image_generation'];

const lastLine = (r) => oneLine(`${r.stderr}\n${r.stdout}`.trim().split('\n').pop() || (r.timedOut ? 'no answer in time' : `exit ${r.code}`), 120);

// Asked again for every agent: a server switched on halfway through a run must not slip in.
async function enabledMcpServers(bin, options) {
  const off = LEAN_FEATURES.flatMap((f) => ['-c', `features.${f}=false`]);
  const r = await capture(bin, ['mcp', 'list', '--json', ...off], options);
  if (r.code !== 0) throw new Error(lastLine(r));
  return JSON.parse(r.stdout).filter((s) => s.enabled !== false).map((s) => s.name);
}

// Codex can be signed in with an API key instead of a plan, and then every agent costs money. If
// the question itself fails, the answer is not "fine": no agent starts.
async function refuseApiLogin(bin, options) {
  const r = await capture(bin, ['login', 'status'], options);
  if (/api key/i.test(`${r.stdout} ${r.stderr}`)) {
    throw new ProviderError('billing', 'Codex is signed in with an API key, which bills per use instead of your plan. Set CROSSFLOW_CODEX_BILLING=api to allow it, or run: codex login');
  }
  if (r.code !== 0) throw new ProviderError('auth', `could not confirm that Codex is signed in to a plan (${lastLine(r)}). Run: codex login`);
}

export const codex = {
  name: 'codex',
  title: 'Codex',
  efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  defaults: { model: null, effort: null }, // null = ~/.codex/config.toml decides
  maxConcurrent: 8,

  async resolveBin() {
    const override = process.env.CROSSFLOW_CODEX_BIN || process.env.CODEX_FLOW_BIN;
    if (override) return override;
    if (await commandWorks('codex')) return 'codex';
    throw new ProviderError('missing-binary', 'codex CLI not found. Install it, or set CROSSFLOW_CODEX_BIN to its path');
  },

  checkModel(model) {
    if (/^(claude|haiku|sonnet|opus|fable)\b/i.test(model ?? '')) {
      throw new Error(`"${model}" is a Claude model; add provider: 'claude' or pick an OpenAI model`);
    }
    if (/^gemini/i.test(model ?? '')) throw new Error(`"${model}" is a Gemini model; add provider: 'agy' or pick an OpenAI model`);
  },

  preflight({ sandbox }) {
    refuseWithoutNetwork('Codex');
    // macOS cannot nest one seatbelt sandbox inside another, so the inner Codex's commands all fail.
    if (insideCodexSandbox() && !['bypass', 'danger-full-access'].includes(sandbox)) {
      throw new ProviderError('setup', 'a Codex agent cannot be sandboxed from inside another Codex sandbox; run crossflow with escalated permissions');
    }
  },

  async invocation({ bin, prompt, cwd, model, effort, sandbox, tools, schemaFile, outFile, resume }) {
    const onPlan = process.env.CROSSFLOW_CODEX_BILLING !== 'api';
    const env = without(process.env, [...PARENT_SESSION_VARS, ...othersCredentials('codex'), ...(onPlan ? CREDENTIAL_VARS.codex : [])]);
    // Its own little programs get a PATH with node on it, like the agent itself will.
    const helper = { cwd, env: { ...env, PATH: `${env.PATH ?? ''}:${path.dirname(process.execPath)}` } };
    if (onPlan) await refuseApiLogin(bin, helper);

    const args = resume ? ['exec', 'resume', '--json', '--skip-git-repo-check'] : ['exec', '--json', '--skip-git-repo-check', '-C', cwd];
    args.push('-o', outFile);
    if (sandbox === 'bypass' || sandbox === 'danger-full-access') args.push('--dangerously-bypass-approvals-and-sandbox');
    else {
      args.push('-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"');
      // The owner's config may list extra writable folders, such as the very checkout that a
      // worktree is meant to protect.
      // or give its commands the internet. A workspace-write agent gets neither.
      args.push('-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.network_access=false');
    }
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    if (schemaFile) args.push('--output-schema', schemaFile);
    args.push('-c', 'notify=[]'); // a fleet must not fire the owner's "Codex finished" alert per agent
    args.push('-c', 'agents.enabled=false'); // agents do not start agents
    if (tools !== 'all') {
      // Hooks run outside the sandbox, and a project's hook settings are files that an earlier
      // agent could have written.
      args.push('-c', 'features.hooks=false');
      for (const feature of LEAN_FEATURES) args.push('-c', `features.${feature}=false`);
      let servers;
      try {
        servers = await enabledMcpServers(bin, helper);
      } catch (err) {
        // Fail closed: without the list we cannot promise the agent has no outside access.
        throw new ProviderError('setup', `could not list Codex's MCP servers to switch them off (${oneLine(err.message, 120)}); use tools: 'all' to allow them`);
      }
      for (const name of servers) {
        if (!/^[\w-]+$/.test(name)) throw new ProviderError('setup', `cannot switch off the Codex MCP server "${name}" by name; disable it in config.toml or use tools: 'all'`);
        args.push('-c', `mcp_servers.${name}.enabled=false`);
      }
    }
    if (resume) args.push(resume);
    args.push('-'); // the prompt goes through stdin: no argument-length limit, no quoting
    return { args, env, stdin: prompt, notes: [] };
  },

  parser(emit) {
    const s = { sessionId: null, usage: null, lastMessage: null, errorText: null, costUsd: null, isError: false, finished: false };
    const usage = { in: 0, cachedIn: 0, out: 0 };
    return {
      event(ev) {
        const item = ev.item;
        if (ev.type === 'thread.started' && ev.thread_id) {
          s.sessionId = ev.thread_id;
          emit({ type: 'session', sessionId: ev.thread_id });
        } else if (ev.type === 'turn.completed') {
          s.finished = true;
          usage.in += ev.usage?.input_tokens ?? 0;
          usage.cachedIn += ev.usage?.cached_input_tokens ?? 0;
          usage.out += ev.usage?.output_tokens ?? 0; // already includes reasoning tokens
          s.usage = { ...usage };
          emit({ type: 'tokens', usage: s.usage });
        } else if (ev.type === 'item.started' && item?.type === 'command_execution' && item.command) {
          // Started only: codex emits started and completed for each command.
          emit({ type: 'activity', text: unwrapShell(item.command) });
        } else if (ev.type === 'item.completed' && item?.type === 'file_change') {
          emit({ type: 'activity', text: `edit ${(item.changes ?? []).map((c) => c.path).join(' ')}` });
        } else if (item?.type === 'agent_message' && item.text?.trim()) {
          s.lastMessage = item.text;
        } else if (ev.type === 'turn.failed' || ev.type === 'error') {
          // item.type 'error' is only a warning (deprecated config and so on); these two are real.
          s.errorText = ev.error?.message ?? ev.message ?? JSON.stringify(ev).slice(0, 300);
        }
      },
      summary: () => s,
    };
  },

  describe(ev) {
    const item = ev.item;
    if (ev.type === 'item.started' && item?.type === 'command_execution') return `$ ${unwrapShell(item.command)}`;
    if (ev.type === 'item.completed' && item?.type === 'command_execution' && item.exit_code) return `  exit ${item.exit_code}: ${oneLine(item.aggregated_output, 200)}`;
    if (ev.type === 'item.completed' && item?.type === 'file_change') return `✎ ${(item.changes ?? []).map((c) => c.path).join(', ')}`;
    if (ev.type === 'item.completed' && item?.type === 'agent_message') return item.text;
    if (ev.type === 'turn.failed' || ev.type === 'error') return `! ${ev.error?.message ?? ev.message}`;
    return null;
  },

  openArgs: (sessionId) => ['resume', sessionId],
};

// `/bin/zsh -lc 'rg foo'` → `rg foo`
function unwrapShell(command) {
  const match = /^\S*\/(?:zsh|bash|sh) -l?c (['"]?)([\s\S]*)\1$/.exec(String(command));
  return oneLine(match ? match[2] : command, 200);
}
