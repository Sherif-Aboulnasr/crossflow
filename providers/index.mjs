import { agy } from './agy.mjs';
import { claude } from './claude.mjs';
import { codex } from './codex.mjs';
import { SANDBOXES, TOOLSETS } from './shared.mjs';

export const PROVIDERS = { claude, codex, agy };

export function getProvider(name) {
  if (!Object.hasOwn(PROVIDERS, name)) {
    throw new Error(`unknown provider "${name}" (use ${Object.keys(PROVIDERS).join(' | ')}${/gemini|google|antigravity/i.test(String(name)) ? '; Gemini models run through agy' : ''})`);
  }
  return PROVIDERS[name];
}

const AGENT_OPTIONS = new Set([
  'provider', 'label', 'phase', 'schema', 'model', 'effort', 'sandbox', 'tools', 'isolation', 'cd',
  'timeoutMs', 'retries', 'resume', 'deadlineAt',
]);

const oneOf = (name, value, allowed) => {
  if (!allowed.includes(value)) throw new Error(`unknown ${name} "${value}" (use ${allowed.join(' | ')})`);
};

// A session id ends up on a CLI's command line and in a command printed for the owner to paste. It
// is read back from files an agent may have been able to write, so it is never trusted to be one:
// a leading dash would be taken for a flag, a semicolon for the end of the command.
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Every choice that changes what an agent does, with defaults filled in. Throws before anything
// launches: a misspelt option used to be ignored, so `isolaton: 'worktree'` ran in the shared tree.
export function resolveOptions(opts = {}, defaultProvider = 'codex') {
  for (const key of Object.keys(opts)) {
    if (!AGENT_OPTIONS.has(key)) throw new Error(`unknown agent option "${key}" (use ${[...AGENT_OPTIONS].join(', ')})`);
  }
  const provider = getProvider(opts.provider ?? defaultProvider);
  // A provider whose efforts depend on the model settles both together (pick).
  const { model, effort } = provider.pick
    ? provider.pick(opts.model ?? undefined, opts.effort ?? null)
    : { model: opts.model ?? provider.defaults.model, effort: opts.effort ?? provider.defaults.effort };
  const sandbox = opts.sandbox ?? 'workspace-write';
  const tools = opts.tools ?? 'lean';
  provider.checkModel(model);
  if (effort !== null) oneOf('effort', effort, provider.efforts);
  oneOf('sandbox', sandbox, SANDBOXES);
  oneOf('tools', tools, TOOLSETS);
  if (opts.isolation != null) oneOf('isolation', opts.isolation, ['worktree']);
  if (tools === 'all' && sandbox === 'read-only') {
    throw new Error("tools: 'all' includes connected accounts that can write, so it cannot be read-only; pick another sandbox");
  }
  if (opts.isolation && opts.resume) throw new Error('resume continues in the folder the agent used, so it cannot take isolation');
  // Node turns a timer past 2^31 ms (about 24 days) into one that fires at once.
  for (const [name, min, max] of [['timeoutMs', 1000, 2 ** 31 - 1], ['retries', 0, 100], ['deadlineAt', 0, Number.MAX_SAFE_INTEGER]]) {
    if (opts[name] != null && (!Number.isInteger(opts[name]) || opts[name] < min || opts[name] > max)) {
      throw new Error(`${name} must be a whole number from ${min} to ${max} (got ${JSON.stringify(opts[name])})`);
    }
  }
  for (const name of ['cd', 'resume', 'model', 'phase', 'label']) {
    if (opts[name] != null && (typeof opts[name] !== 'string' || !opts[name])) throw new Error(`${name} must be a non-empty string`);
  }
  if (opts.resume != null && !SESSION_ID.test(opts.resume)) throw new Error(`resume must be a session id (got ${JSON.stringify(opts.resume.slice(0, 40))})`);
  if (opts.schema != null && (typeof opts.schema !== 'object' || Array.isArray(opts.schema))) throw new Error('schema must be a JSON Schema object');
  return { provider, model, effort, sandbox, tools, isolation: opts.isolation ?? null, resume: opts.resume ?? null };
}
