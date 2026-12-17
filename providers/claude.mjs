// providers/claude.mjs: Claude Code, through `claude -p --output-format stream-json`.
// Runs the installed, unmodified CLI under whatever login it already has. crossflow never reads,
// stores or passes on a login token. Event and flag names checked against Claude Code 2.1.351.
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../spawn.mjs';
import {
  CREDENTIAL_VARS, PARENT_SESSION_VARS, ProviderError, commandWorks, insideCodexSandbox, oneLine, refuseWithoutNetwork, without,
} from './shared.mjs';

const READ_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write', 'NotebookEdit'];
// Tools that start, schedule or message other agents. Lean agents never have them.
const AGENT_TOOLS = 'Task,Agent,Workflow,CronCreate,CronDelete,RemoteTrigger,ScheduleWakeup,SendMessage';

// With any of these set, `claude -p` quietly bills an API account instead of the plan. The plan's
// own token (CLAUDE_CODE_OAUTH_TOKEN, from `claude setup-token`) is the owner's login and stays.
const PAID_API_VARS = CREDENTIAL_VARS.claude.filter((name) => name !== 'CLAUDE_CODE_OAUTH_TOKEN');
const apiBilling = () => process.env.CROSSFLOW_CLAUDE_BILLING === 'api';

// The real path of a folder that may not exist yet. In settings, a leading `//` means absolute,
// so callers put one more slash in front.
const realOf = (dir) => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir));
  }
};

// Where this checkout's git keeps what it will run: its settings and its hooks, and for a linked
// worktree the pointer file that says where those are. Empty outside a repository.
async function gitPrograms(cwd) {
  try {
    const [gitDir, common] = (await runGit(['-C', cwd, 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'])).split('\n');
    const top = await runGit(['-C', cwd, 'rev-parse', '--show-toplevel']);
    const pointer = path.join(top, '.git');
    return [...new Set([
      path.join(common, 'config'), path.join(common, 'hooks'), path.join(gitDir, 'config.worktree'),
      ...(fs.statSync(pointer).isFile() ? [pointer] : []),
    ])];
  } catch {
    return [];
  }
}

export const claude = {
  name: 'claude',
  title: 'Claude',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  // Named rather than inherited: an unpinned agent would run on whatever the account defaults to.
  defaults: { model: 'sonnet', effort: 'medium' },
  maxConcurrent: 4, // each is a full Claude Code process, about 300 MB, on one shared plan limit

  async resolveBin() {
    if (process.env.CROSSFLOW_CLAUDE_BIN) return process.env.CROSSFLOW_CLAUDE_BIN;
    if (await commandWorks('claude')) return 'claude';
    throw new ProviderError('missing-binary', 'claude CLI not found. Install Claude Code, or set CROSSFLOW_CLAUDE_BIN to its path');
  },

  checkModel(model) {
    if (/^(gpt|codex|o\d)/i.test(model ?? '')) {
      throw new Error(`"${model}" is an OpenAI model; add provider: 'codex' or pick a Claude model`);
    }
  },

  preflight() {
    refuseWithoutNetwork('Claude');
  },

  async invocation({ prompt, cwd, model, effort, sandbox, tools, schema, resume, label, isolated, protect = [] }) {
    const env = without(process.env, [...PARENT_SESSION_VARS, ...CREDENTIAL_VARS.codex, ...(apiBilling() ? [] : PAID_API_VARS)]);
    const notes = [];
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none'];

    let toolNames = sandbox === 'read-only' ? READ_TOOLS : WRITE_TOOLS;
    if (sandbox === 'bypass' || sandbox === 'danger-full-access') {
      args.push('--permission-mode', 'bypassPermissions');
    } else {
      args.push('--permission-mode', sandbox === 'read-only' ? 'dontAsk' : 'acceptEdits');
      const allowed = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
      if (insideCodexSandbox()) {
        // A second OS sandbox cannot start inside Codex's. Codex's own limits still apply to the
        // shell, but they may allow project writes, so a read-only agent loses the shell.
        if (sandbox === 'read-only') {
          toolNames = toolNames.filter((t) => t !== 'Bash');
          notes.push('inside a Codex sandbox: this read-only Claude agent runs without a shell');
        } else if (isolated) {
          throw new ProviderError('setup', "inside a Codex sandbox a Claude agent's shell could still write to the main project, so worktree isolation would not hold; run crossflow with escalated permissions");
        } else allowed.push('Bash');
      } else {
        // A writer may change its folder, with two exceptions. The other agents' worktrees
        // (`protect`), unless it is in one of them itself. And the parts of git's own folder that
        // name programs: settings and hooks. Git runs those the next time anyone uses the
        // repository, crossflow and the owner included, and neither of them is in a sandbox. The
        // shell is held by the OS, the edit tools by a rule.
        const real = fs.realpathSync(cwd);
        const closed = [
          ...protect.map(realOf).filter((dir) => !`${real}/`.startsWith(`${dir}/`)),
          ...(sandbox === 'read-only' ? [] : await gitPrograms(real)),
        ];
        const denyWrite = sandbox === 'read-only' ? [`/${real}`] : closed.map((p) => `/${p}`);
        args.push('--settings', JSON.stringify({
          sandbox: {
            enabled: true,
            failIfUnavailable: true, // no sandbox, no run
            autoAllowBashIfSandboxed: true,
            allowUnsandboxedCommands: false,
            ...(denyWrite.length ? { filesystem: { denyWrite } } : {}),
          },
          ...(sandbox !== 'read-only' && closed.length ? { permissions: { deny: closed.flatMap((p) => [`Edit(/${p})`, `Edit(/${p}/**)`]) } } : {}),
        }));
      }
      args.push('--allowedTools', allowed.join(','));
    }

    if (tools === 'all') args.push('--setting-sources', 'user,project,local', '--disallowedTools', AGENT_TOOLS);
    else {
      // No settings files at all: not the owner's personal hooks, plugins, MCP servers and
      // connected accounts, and not the project's either. Hooks in a settings file run outside the
      // sandbox, and the project's settings files are files that an earlier agent could have
      // written. CLAUDE.md is not a setting: it always loads.
      args.push('--setting-sources', '', '--strict-mcp-config', '--tools', toolNames.join(','));
    }

    args.push('--model', model, '--effort', effort);
    if (schema) args.push('--json-schema', JSON.stringify(schema));
    if (resume) args.push('--resume', resume);
    else if (label) args.push('--name', `crossflow: ${oneLine(label, 60)}`);
    return { args, env, stdin: prompt, notes };
  },

  parser(emit, stop) {
    const s = { sessionId: null, usage: null, lastMessage: null, errorText: null, costUsd: null, isError: false, finished: false };
    const perMessage = new Map(); // one message arrives as several events carrying the same usage
    const total = (u) => ({
      in: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      cachedIn: u.cache_read_input_tokens ?? 0,
      out: u.output_tokens ?? 0,
    });
    return {
      event(ev) {
        if (ev.type === 'system' && ev.subtype === 'init') {
          s.sessionId = ev.session_id;
          emit({ type: 'session', sessionId: ev.session_id, model: ev.model });
          if (!apiBilling() && ev.apiKeySource && ev.apiKeySource !== 'none') {
            stop('billing', `Claude Code would bill an API key (${oneLine(ev.apiKeySource, 40)}) instead of your plan, so the agent was stopped. Set CROSSFLOW_CLAUDE_BILLING=api to allow it`);
          }
        } else if (ev.type === 'assistant' && !ev.parent_tool_use_id) {
          for (const block of ev.message?.content ?? []) {
            if (block.type === 'text' && block.text?.trim()) s.lastMessage = block.text;
            else if (block.type === 'tool_use' && block.name !== 'StructuredOutput') emit({ type: 'activity', text: toolLine(block) });
          }
          if (ev.message?.usage && ev.message.id) {
            perMessage.set(ev.message.id, total(ev.message.usage));
            s.usage = [...perMessage.values()].reduce((a, u) => ({ in: a.in + u.in, cachedIn: a.cachedIn + u.cachedIn, out: a.out + u.out }), { in: 0, cachedIn: 0, out: 0 });
            emit({ type: 'tokens', usage: s.usage });
          }
        } else if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
          const { status, rateLimitType, resetsAt, unifiedWindows } = ev.rate_limit_info;
          emit({ type: 'limit', status, window: rateLimitType, resetsAt: resetsAt ?? null, used: unifiedWindows?.[rateLimitType]?.utilization ?? null });
        } else if (ev.type === 'result') {
          s.finished = true;
          s.sessionId = ev.session_id ?? s.sessionId;
          s.costUsd = ev.total_cost_usd ?? null;
          // `subtype` can say "success" on a failed run; is_error is the field that counts.
          s.isError = Boolean(ev.is_error);
          if (s.isError) s.errorText = oneLine(ev.result || (ev.errors ?? []).join('; ') || ev.subtype, 400);
          else if (ev.structured_output !== undefined && ev.structured_output !== null) s.lastMessage = JSON.stringify(ev.structured_output);
          else if (typeof ev.result === 'string') s.lastMessage = ev.result;
          if (ev.usage && ev.usage.output_tokens) {
            s.usage = total(ev.usage); // final and exact; the running figures undercount output
            emit({ type: 'tokens', usage: s.usage });
          }
        }
      },
      summary: () => s,
    };
  },

  describe(ev) {
    if (ev.type === 'assistant') {
      const lines = (ev.message?.content ?? []).map((b) => (b.type === 'text' ? b.text : b.type === 'tool_use' ? `$ ${toolLine(b)}` : null));
      return lines.filter(Boolean).join('\n') || null;
    }
    if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      const failed = ev.message.content.filter((b) => b.type === 'tool_result' && b.is_error);
      const text = (b) => (typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text).join(' '));
      return failed.map((b) => `  failed: ${oneLine(text(b), 200)}`).join('\n') || null;
    }
    if (ev.type === 'result' && ev.is_error) return `! ${oneLine(ev.result || ev.subtype, 300)}`;
    return null;
  },

  openArgs: (sessionId) => ['--resume', sessionId],
};

function toolLine({ name, input = {} }) {
  if (name === 'Bash') return oneLine(input.command, 200);
  const subject = input.file_path ?? input.notebook_path ?? input.pattern ?? input.query ?? input.url ?? '';
  return oneLine(`${name} ${subject}`, 200);
}
