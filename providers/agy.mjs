// providers/agy.mjs: Google's Antigravity CLI (`agy`), which runs Gemini models on a Google plan.
// Flags, events and state paths checked against agy 1.5.32. Three obvious-looking choices are
// wrong and must not come back:
//   `-p` takes the prompt as its value, so headless mode is "prompt on stdin, no -p".
//   `--mode plan` writes nothing but only drafts a plan; it is not a read-only mode.
//   agy's own `--sandbox` covers its terminal only, not its file-writing tool.
//
// agy has no switch for which tools an agent gets, and in headless mode it refuses every tool that
// would have asked for permission. So every agent runs with --dangerously-skip-permissions inside a
// macOS sandbox-exec profile written here, and that profile is the only guard. No profile, no run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from '../spawn.mjs';
import {
  CREDENTIAL_VARS, PARENT_SESSION_VARS, ProviderError, gitFolders, insideCodexSandbox, oneLine, othersCredentials, realOf as realpathLoose, refuseWithoutNetwork, without,
} from './shared.mjs';

const SANDBOX_EXEC = () => process.env.CROSSFLOW_SANDBOX_EXEC || '/usr/bin/sandbox-exec';
const UNSANDBOXED = new Set(['danger-full-access', 'bypass']);

// The efforts each model takes, from `agy models`, which lists one id per model and effort
// (gemini-4-neon-high). agy takes that full id or the family name plus --effort; crossflow always
// sends the family plus --effort. An empty list is a model that takes no effort at all (agy refuses
// the flag for it). A model that is not listed is passed through, so one agy adds later still runs.
export const MODEL_EFFORTS = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-pro-orchestrator-neon': [],
  'gemini-pro-orchestrator': [],
  'gemini-pro-orchestrator-argon': [],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high'],
};
const DEFAULTS = { model: 'gemini-4-neon', effort: 'high' };

// --- the sandbox profile ------------------------------------------------------

const quote = (p) => `"${String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const sub = (p) => `(subpath ${quote(p)})`;
const asRegex = (dir) => dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/"/g, '\\"');
const isInside = (child, parent) => child === parent || child.startsWith(`${parent}/`);

// The only places under ~/.gemini an agent may write: agy's conversations and runtime state.
// Everything else there (settings with the trusted folders, the MCP list, plugins, agent
// definitions, agy's helper programs) is configuration or code that the owner's later sessions
// load, so an agent that could write it could outlive its run. The list is every path agy was seen
// to write, from the kernel's own denial log, minus its self-updater.
const AGY_DIR = '.gemini/antigravity-cli';
const STATE_DIRS = ['brain', 'conversations', 'annotations', 'cache', 'crashes', 'log', 'presence'];
const STATE_FILES = '(conversation_summaries\\.db(-wal|-shm|-journal)?|jetbox_summaries_proto\\.pb(\\.[0-9a-f-]+\\.tmp)?|cli\\.log(\\.tmp)?)';
// One file in bin/ is not the updater's: agy rewrites this two-line shim before every shell
// command it runs. Refused, every command fails. Each session rewrites it before use, so a planted
// copy does not survive into the owner's next command.
const SHIM = 'bin/agentapi';
// Programs that hand work to the system or to other apps, which then run it outside the sandbox.
const HANDOFF = ['/bin/launchctl', '/usr/bin/open', '/usr/bin/osascript'];

// The last matching rule wins, so the order carries meaning:
//   1. allow everything, deny every write, re-allow the terminal agy runs commands through;
//   2. allow agy's state, the caches and temp folders and, for a writer, its working folder;
//   3. deny `protect` (the other agents' worktrees); a writer whose own folder is one of them gets
//      it back;
//   4. read-only: deny the working folder wherever it is (it may itself be under a temp folder);
//   5. allow the agent's own cache folder; deny all of ~/.gemini, then re-allow agy's state;
//   6. deny every path with a `.git` part, anywhere and in any letter case, agy's state included:
//      an agent can then neither change a repository nor prepare one somewhere else and move it in;
//   7. writer: deny git's own folders for this checkout wherever they are and whatever they are
//      called (see gitFolders in shared.mjs), then re-allow the index, so `git status` and
//      `git diff` still work;
//   8. deny moving or removing any folder the rules above name, or a folder above one;
//   9. deny Apple Events, launchd jobs, the LaunchServices lookup and the hand-off programs.
// The profile starts from "allow", so it is a fence for an agent that means well, not a cage for
// code that is trying to get out: it does not limit the network or other system services.
export function sandboxProfile({ mode, cwd, protect = [], gitDir = null, gitClosed = [], cacheDir = null, home = os.homedir() }) {
  const realCwd = realpathLoose(cwd);
  const uniq = (list) => [...new Set(list.filter(Boolean).map(realpathLoose))];
  const agyDir = realpathLoose(path.join(home, AGY_DIR));
  const state = [
    ...STATE_DIRS.map((d) => sub(path.join(agyDir, d))),
    `(regex #"^${asRegex(agyDir)}/${STATE_FILES}$")`,
    `(literal ${quote(path.join(agyDir, SHIM))})`,
  ];
  // Not ~/Library/Caches: other programs run what they find in their caches. Tools that want a
  // cache are pointed at a folder of the agent's own instead (see cacheEnv).
  const scratch = uniq(['/private/tmp', '/private/var/folders']);
  const writer = mode === 'workspace-write';
  const closed = uniq(protect);
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow pseudo-tty)',
    '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))',
    '(allow file-write*',
    ...[...state, ...(writer ? [...scratch, realCwd] : scratch).map(sub)].map((rule) => `  ${rule}`),
    '  (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
  ];
  if (closed.length) {
    lines.push(`(deny file-write* ${closed.map(sub).join(' ')})`);
    if (writer && closed.some((dir) => isInside(realCwd, dir) && realCwd !== dir)) lines.push(`(allow file-write* ${sub(realCwd)})`);
  }
  if (!writer) {
    lines.push(`(deny file-write* ${sub(realCwd)})`);
    // A read-only run over a folder that contains scratch space must not lock agy out of it.
    const inner = scratch.filter((p) => isInside(p, realCwd));
    if (inner.length) lines.push(`(allow file-write* ${inner.map(sub).join(' ')})`);
  }
  // This agent's own cache folder, wherever the rules above left it. Named through its parent,
  // which the agent cannot write: the folder itself is the agent's, and following a link it put
  // there would open whatever the link points at.
  const cache = cacheDir ? path.join(realpathLoose(path.dirname(cacheDir)), path.basename(cacheDir)) : null;
  if (cache) lines.push(`(allow file-write* ${sub(cache)})`);
  lines.push(
    `(deny file-write* ${sub(realpathLoose(path.join(home, '.gemini')))})`,
    `(allow file-write* ${state.join(' ')})`,
    // After every allow, agy's own state included: a repository built there could be moved in too.
    `(deny file-write* (regex #"/\\.[gG][iI][tT](/.*)?$"))`,
  );
  const gitOwn = writer ? uniq(gitClosed) : [];
  if (gitOwn.length) lines.push(`(deny file-write* ${gitOwn.map(sub).join(' ')})`);
  if (writer && gitDir) {
    const index = path.join(realpathLoose(gitDir), 'index');
    lines.push(`(allow file-write* (literal ${quote(index)}) (literal ${quote(`${index}.lock`)}))`);
  }
  // The rules above name folders by path, and a folder that is moved takes its contents out from
  // under them. So nothing they name, and nothing above it, may be moved or removed.
  const pinned = new Set();
  for (const start of [realCwd, ...closed, ...gitOwn, ...(cache ? [cache] : [])]) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      pinned.add(dir);
      if (dir === path.dirname(dir)) break;
    }
  }
  pinned.delete('/');
  lines.push(`(deny file-write-unlink ${[...pinned].map((p) => `(literal ${quote(p)})`).join(' ')})`);
  lines.push(
    '(deny appleevent-send)',
    '(deny job-creation)', // launchd jobs; macOS also kills a copy of launchctl run from another path
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))',
    `(deny process-exec ${HANDOFF.map((b) => `(literal ${quote(b)})`).join(' ')})`,
  );
  return `${lines.join('\n')}\n`;
}

// Where the tools an agent runs may keep their caches: a folder of this agent's own, gone when it
// finishes, in place of the user's cache folders, which the profile keeps closed. Never one that
// agents share: what one agent leaves in a cache, the next one's tools would run. A variable the
// user has set stays as it is.
function cacheEnv(env, root) {
  const folders = { XDG_CACHE_HOME: 'xdg', GOCACHE: 'go-build', PIP_CACHE_DIR: 'pip', npm_config_cache: 'npm' };
  return Object.fromEntries(Object.entries(folders).filter(([name]) => !env[name]).map(([name, dir]) => [name, path.join(root, dir)]));
}

// --- answers --------------------------------------------------------------------

// agy adds these two keys to an answer that was asked for with a schema.
const LEAKED_KEYS = ['toolAction', 'toolSummary'];

// Gemini often says a sentence first ("Waiting for the search to complete.") and then ends its
// message with the object. So when the whole text is not JSON, an object (or a fenced one) that
// starts a line and runs to the very end is the answer. Text after it still fails. Throws on
// anything else, and the engine then retries.
export function parseStructured(text, schema = null) {
  let body = String(text).trim();
  const fence = /^```[\w-]*\s*\n([\s\S]*?)\n?```\s*$/.exec(body);
  if (fence) body = fence[1].trim();
  let value;
  try {
    value = JSON.parse(body);
  } catch (err) {
    value = trailingObject(body);
    if (value === undefined) throw err;
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    // A leaked key that the caller's own schema asks for is part of the answer and stays.
    const asked = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of LEAKED_KEYS) if (!Object.hasOwn(asked, key)) delete value[key];
  }
  return value;
}

function trailingObject(body) {
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const candidates = [];
  const fence = /\n```[\w-]*\s*\n([\s\S]*?)\n?```\s*$/.exec(body);
  if (fence) candidates.push(fence[1].trim());
  for (let i = body.indexOf('\n{'); i !== -1; i = body.indexOf('\n{', i + 1)) candidates.push(body.slice(i + 1));
  for (const text of candidates) {
    try {
      const value = JSON.parse(text);
      if (isObject(value)) return value;
    } catch {
      /* not this one */
    }
  }
  return undefined;
}

// A run that "succeeded" with nothing but a quota notice for an answer. Narrow on purpose (short
// text, exact wording): a long review that mentions rate limits must not read as one.
const isQuotaNotice = (text) => Boolean(text) && text.length <= 400
  && /RESOURCE_EXHAUSTED|(individual|daily|usage) quota|quota (exceeded|reached|exhausted)|reached your .{0,30}(quota|limit)/i.test(text);

const FATAL = [
  [/quota|RESOURCE_EXHAUSTED|\b429\b|rate[ -]?limit|usage limit|out of credits/i, 'quota'],
  [/unauthenticated|credentials|\bsign[ -]?in\b|\blog[ -]?in\b|not logged in|\b401\b|\b403\b|unauthorized/i, 'auth'],
  [/unexpected argument|unknown (flag|option|command|agent)|unrecognized (option|argument)|took .{1,40} as its prompt|invalid value for|not supported for model/i, 'cli-usage'],
];

// agy counts what it read from cache beside its input, not inside it (seen: 26k input, 65k cached).
// crossflow's `in` is everything the model read, cached or not, as for the other two.
const usageOf = (u) => {
  const cachedIn = u?.cache_read_tokens ?? 0;
  return { in: (u?.input_tokens ?? 0) + cachedIn, cachedIn, out: u?.output_tokens ?? 0 };
};

// --- the provider -----------------------------------------------------------------

const isExecutable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};
const lastLine = (r) => oneLine(`${r.stderr}\n${r.stdout}`.trim().split('\n').pop() || (r.timedOut ? 'no answer in time' : `exit ${r.code}`), 120);

// agy cannot switch its MCP servers or plugins off for one run. So a lean agent only runs when
// there are none to switch off; otherwise the caller has to say tools: 'all'.
async function refuseExtras(bin, options) {
  for (const [what, args, none] of [['MCP servers', ['mcp', 'list'], /no mcp servers configured/i], ['plugins', ['plugin', 'list'], /no plugins installed/i]]) {
    const r = await capture(bin, args, options);
    if (r.code !== 0) throw new ProviderError('setup', `could not check Antigravity's ${what} (${lastLine(r)}); use tools: 'all' to run with whatever it has`);
    if (!none.test(r.stdout)) throw new ProviderError('setup', `Antigravity has ${what} set up and cannot switch them off for one run; use tools: 'all' to allow them, or remove them with "agy ${args[0]}"`);
  }
}

export const agy = {
  name: 'agy',
  title: 'Antigravity',
  efforts: ['low', 'medium', 'high', 'xhigh'],
  defaults: DEFAULTS,
  maxConcurrent: 4,

  // The model and effort an agent really runs with. A full id (gemini-4-neon-high) is split, so
  // both spellings are one agent to the resume cache.
  pick(model = DEFAULTS.model, effort = null) {
    const full = /^(.+)-(low|medium|high|xhigh)$/.exec(model);
    if (full && MODEL_EFFORTS[full[1]]?.includes(full[2])) {
      if (effort && effort !== full[2]) throw new Error(`"${model}" already names effort ${full[2]}, so it cannot also take effort ${effort}`);
      [, model, effort] = full;
    }
    const takes = Object.hasOwn(MODEL_EFFORTS, model) ? MODEL_EFFORTS[model] : null;
    if (!takes) return { model, effort: effort ?? DEFAULTS.effort };
    if (!takes.length) {
      if (effort) throw new Error(`${model} takes no effort`);
      return { model, effort: null };
    }
    if (effort && !takes.includes(effort)) throw new Error(`${model} takes effort ${takes.join(' | ')} (got "${effort}")`);
    return { model, effort: effort ?? (takes.includes(DEFAULTS.effort) ? DEFAULTS.effort : takes.at(-1)) };
  },

  async resolveBin() {
    const override = process.env.CROSSFLOW_AGY_BIN || process.env.AGY_FLOW_BIN;
    if (override) return override;
    // Looked for by hand, not with `agy --version`: the installer's folder is not on every PATH.
    const dirs = [...(process.env.PATH ?? '').split(':'), path.join(os.homedir(), '.local', 'bin')];
    const found = dirs.find((dir) => dir && isExecutable(path.join(dir, 'agy')));
    if (found) return path.join(found, 'agy');
    throw new ProviderError('missing-binary', 'agy CLI not found. Install Antigravity, or set CROSSFLOW_AGY_BIN to its path');
  },

  checkModel(model) {
    if (/^(gpt|codex|o\d)/i.test(model ?? '')) throw new Error(`"${model}" is an OpenAI model; add provider: 'codex' or pick a model from "agy models"`);
    if (/^(haiku|sonnet|opus|fable)$/i.test(model ?? '')) throw new Error(`"${model}" is a Claude Code name; add provider: 'claude', or pick a model from "agy models"`);
  },

  preflight({ sandbox }) {
    refuseWithoutNetwork('Antigravity');
    if (UNSANDBOXED.has(sandbox)) return;
    // Elsewhere there is no such program, unless a test or a port names a stand-in.
    if ((process.platform !== 'darwin' && !process.env.CROSSFLOW_SANDBOX_EXEC) || !isExecutable(SANDBOX_EXEC())) {
      throw new ProviderError('setup', `an Antigravity agent is only held by macOS's sandbox-exec, which is not here (${SANDBOX_EXEC()}); it will not run without it`);
    }
    if (insideCodexSandbox()) throw new ProviderError('setup', 'an Antigravity agent cannot be sandboxed from inside a Codex sandbox; run crossflow with escalated permissions');
  },

  async invocation({ bin, prompt, cwd, model, effort, sandbox, tools, schemaFile, resume, protect = [], privateDir }) {
    const onPlan = process.env.CROSSFLOW_AGY_BILLING !== 'api';
    const env = without(process.env, [...PARENT_SESSION_VARS, ...othersCredentials('agy'), ...(onPlan ? CREDENTIAL_VARS.agy : [])]);
    const args = [
      '--output-format', 'stream-json',
      '--model', model,
      ...(effort ? ['--effort', effort] : []),
      '--dangerously-skip-permissions', // see the top of this file
      '--print-timeout', '0s', // crossflow keeps the time itself, over the whole process tree
    ];
    if (schemaFile) args.push('--json-schema', schemaFile);
    if (resume) args.push('--conversation', resume);
    if (tools !== 'all') {
      args.push('--disable-slash-commands'); // a prompt that starts with "/" is a prompt, not a command
      await refuseExtras(bin, { cwd, env });
    }
    if (UNSANDBOXED.has(sandbox)) return { args, env, stdin: prompt, notes: [] };

    // Written where the agent cannot reach it: it is the agent's own fence.
    if (!privateDir) throw new ProviderError('setup', 'no private folder for the sandbox profile; refusing to run unsandboxed');
    const git = sandbox === 'workspace-write' ? await gitFolders(cwd) : { gitDir: null, closed: [] };
    const profile = path.join(privateDir, 'sandbox.sb');
    // A new one for every attempt: an earlier attempt of this agent could write the last one.
    const cacheDir = fs.mkdtempSync(path.join(realpathLoose(privateDir), 'cache-'));
    fs.writeFileSync(profile, sandboxProfile({ mode: sandbox, cwd, protect, gitDir: git.gitDir, gitClosed: git.closed, cacheDir }));
    // sandbox-exec replaces itself with agy, so the process crossflow tracks and ends is agy.
    const caches = cacheEnv(env, cacheDir);
    for (const dir of Object.values(caches)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { command: SANDBOX_EXEC(), args: ['-f', profile, bin, ...args], env: { ...env, ...caches }, stdin: prompt, notes: [] };
  },

  parser(emit) {
    const s = { sessionId: null, usage: null, lastMessage: null, errorText: null, costUsd: null, isError: false, finished: false };
    const stepUsage = new Map(); // usage comes per step, not as a running total
    const stepText = new Map();
    const announced = new Set(); // agy repeats a tool step while it runs
    const fail = (text) => Object.assign(s, { isError: true, errorText: oneLine(text, 400) });
    const onResult = (r) => {
      s.finished = true;
      s.sessionId = r.conversation_id ?? s.sessionId;
      if (typeof r.response === 'string') s.lastMessage = r.response;
      if (r.usage) {
        s.usage = usageOf(r.usage); // the total for the run; replaces the per-step sum
        emit({ type: 'tokens', usage: s.usage });
      }
      const denied = Array.isArray(r.denied_actions) ? r.denied_actions.length : 0;
      if (r.status === 'ERROR') fail(r.error ?? 'agy reported status ERROR');
      else if (denied && !s.lastMessage?.trim()) fail(`agy refused ${denied} action(s) it would have had to ask about (denied_actions)`);
      else if (isQuotaNotice(s.lastMessage?.trim())) fail(s.lastMessage);
    };
    return {
      event(ev) {
        // --output-format json prints the result object bare; take that too.
        if (ev.event === undefined && 'status' in ev && 'conversation_id' in ev) return onResult(ev);
        if (ev.event === 'init') {
          const id = ev.conversation_id ?? ev.init?.conversation_id;
          if (id && !s.sessionId) {
            s.sessionId = id;
            emit({ type: 'session', sessionId: id, model: ev.init?.model });
          }
        } else if (ev.event === 'result' && ev.result) onResult(ev.result);
        else if (ev.event === 'step_update' && ev.step_update) {
          const step = ev.step_update;
          const at = step.step_index;
          if (step.step_type === 'agent_response') {
            if (typeof step.text_delta === 'string') {
              stepText.set(at, (stepText.get(at) ?? '') + step.text_delta);
              if (!s.finished) s.lastMessage = stepText.get(at); // if agy dies before its result
            }
            if (step.state === 'DONE' && step.usage && !s.finished) {
              stepUsage.set(at, usageOf(step.usage));
              s.usage = [...stepUsage.values()].reduce((a, u) => ({ in: a.in + u.in, cachedIn: a.cachedIn + u.cachedIn, out: a.out + u.out }), { in: 0, cachedIn: 0, out: 0 });
              emit({ type: 'tokens', usage: s.usage });
            }
          } else if (step.step_type === 'tool' && step.state === 'ACTIVE' && !announced.has(at)) {
            const text = toolLine(step);
            if (text) {
              announced.add(at);
              emit({ type: 'activity', text });
            }
          }
        }
        return undefined;
      },
      summary: () => s,
    };
  },

  // Why a failed attempt must not be tried again, or null. By exit code and the wrapper's own
  // wording first; the broad patterns only ever see agy's own error text, never an agent's answer.
  classify(r) {
    const stderr = r.stderrTail ?? '';
    if (r.settledBy === 'spawn-error') return r.errorCode === 'ENOENT' || r.errorCode === 'EACCES' ? 'missing-binary' : null;
    // sandbox-exec failed before agy ran: 65 is a profile it cannot read, 71 is agy not starting.
    const wrapper = /^sandbox-exec: .*$/m.exec(stderr)?.[0];
    if ((r.exitCode === 65 || r.exitCode === 71) && wrapper) return /execvp\(\) of .* failed/.test(wrapper) ? 'missing-binary' : 'sandbox';
    if (/denied_actions/.test(r.errorText ?? '')) return 'permission';
    const text = [r.errorText, stderr].filter(Boolean).join('\n');
    for (const [pattern, reason] of FATAL) if (pattern.test(text)) return reason;
    if (r.exitCode === 2 && !r.finished) return 'cli-usage';
    return null;
  },

  structured: parseStructured,

  describe(ev) {
    if (ev.event === 'result' && ev.result) return ev.result.status === 'ERROR' ? `! ${oneLine(ev.result.error, 300)}` : ev.result.response?.trim() || null;
    const step = ev.event === 'step_update' ? ev.step_update : null;
    if (step?.step_type !== 'tool' || step.state !== 'ACTIVE') return null;
    const key = `${step.conversation_id}:${step.step_index}`;
    if (key === lastDescribed) return null;
    lastDescribed = key;
    const text = toolLine(step);
    return text ? `$ ${text}` : null;
  },

  openArgs: (sessionId) => ['--conversation', sessionId],
};

let lastDescribed = null;
function toolLine(step) {
  return oneLine(step.tool_info?.parameters?.CommandLine ?? step.tool_name ?? step.tool_info?.name ?? '', 200);
}
