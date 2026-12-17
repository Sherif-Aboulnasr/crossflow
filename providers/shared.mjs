// providers/shared.mjs: what both adapters use.
//
// A provider is everything that is specific to one agent CLI. The engine (spawn.mjs, lib.mjs)
// never mentions a CLI by name; it calls these members. `req.isolated` tells invocation() that the
// agent works in a worktree of its own, whether new or one it is continuing in:
//
//   name, title          'claude' / 'Claude'
//   efforts              accepted reasoning efforts
//   defaults             { model, effort } used when an agent names neither (null = CLI decides)
//   maxConcurrent        how many of these run at once unless the run says otherwise
//   resolveBin()         async path or command; throws ProviderError('missing-binary')
//   checkModel(model)    throws on a model that clearly belongs to another provider
//   preflight(req)       throws ProviderError when this environment cannot run an agent at all
//   invocation(req)      async { args, env, stdin, notes[] } for one attempt
//   parser(emit, stop)   { event(ev), summary() } over the CLI's JSON event stream
//   describe(ev)         one readable line for `crossflow logs`, or null to skip the event
//   openArgs(sessionId)  argv that reopens a finished agent as a normal interactive chat
import { capture } from '../spawn.mjs';

// 'read-only'           may read and run commands; the OS blocks writes to the project
// 'workspace-write'     may also write inside its working folder
// 'danger-full-access'  no limits; explicit opt-in only. 'bypass' is the same thing, older name
export const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access', 'bypass'];

// 'lean' = shell, files and web only. 'all' = whatever the owner's own CLI setup has, including
// connected accounts and MCP servers.
export const TOOLSETS = ['lean', 'all'];

// Reasons that take a whole provider down: every other queued agent on it would fail the same
// way, so the engine stops launching them. Reason 'setup' is about one agent's own options.
export const PROVIDER_DOWN = new Set(['quota', 'auth', 'billing', 'missing-binary', 'environment']);

export class ProviderError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const COMMON_FATAL = [
  [/usage limit|hit your [\w\s-]*limit|limit reached|quota|out of credits|credit balance|insufficient_quota|billing|plan limit/i, 'quota'],
  [/\b401\b|\b403\b|unauthorized|not logged in|please run \/login|authentication[ _](failed|error)|invalid api key|token (has )?expired/i, 'auth'],
  [/unrecognized_model|issue with the selected model|model[^.\n]{0,60}(not found|does not exist|not supported|not available)/i, 'model'],
  [/unexpected argument|unrecognized (option|argument)|unknown (option|feature)|invalid value for|error loading config/i, 'cli-usage'],
  [/no conversation found|no rollout found|session not found|thread not found/i, 'no-session'],
  [/cli not found|\bENOENT\b/i, 'missing-binary'],
];

// A short reason when the failure must NOT be retried, else null. Only ever fed a CLI's own error
// text, never an agent's answer: an answer may legitimately talk about quotas or a 403.
export function classifyFailure(text) {
  if (!text) return null;
  for (const [pattern, reason] of COMMON_FATAL) if (pattern.test(text)) return reason;
  return null;
}

// Not the blocking kind: while one CLI takes its time to answer, other agents' timeouts must still fire.
export async function commandWorks(command) {
  return (await capture(command, ['--version'], { timeoutMs: 20_000 })).code === 0;
}

// What signs each CLI in, or makes it bill an API account. An agent never gets the other
// provider's, and gets its own provider's billing variables only when the owner allowed API billing.
export const CREDENTIAL_VARS = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
};

export function without(env, names) {
  const copy = { ...env };
  for (const name of names) delete copy[name];
  return copy;
}

// Variables that tie a process to the chat that started it. An agent that inherits them would
// report into, or be mistaken for, its parent's session.
export const PARENT_SESSION_VARS = [
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS',
  'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_SAFE_MODE',
  'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_CI',
];

// Codex runs its own shell commands under macOS seatbelt or a Linux sandbox and says so in the
// environment. `bypass` sessions set neither variable.
export const insideCodexSandbox = (env = process.env) => Boolean(env.CODEX_SANDBOX);
export function refuseWithoutNetwork(title, env = process.env) {
  if (!env.CODEX_SANDBOX_NETWORK_DISABLED) return;
  throw new ProviderError(
    'environment',
    `${title} needs the internet, and this Codex session's sandbox blocks it. Run crossflow with ` +
      'escalated permissions, or set [sandbox_workspace_write] network_access = true in ~/.codex/config.toml',
  );
}

export const oneLine = (text, max = 160) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
