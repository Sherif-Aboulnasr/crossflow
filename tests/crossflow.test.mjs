// node --test tests/   No quota, no network: every CLI is a stand-in (fake-codex, fake-claude, fake-agy).
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RUN = path.join(ROOT, 'run.mjs');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crossflow-test-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// A clean environment: these tests may themselves run inside a Claude or Codex chat.
for (const name of Object.keys(process.env)) if (/^(CLAUDE|CODEX|CROSSFLOW|ANTHROPIC|GEMINI|GOOGLE|AGY|ANTIGRAVITY)/.test(name)) delete process.env[name];
Object.assign(process.env, {
  CROSSFLOW_CODEX_BIN: path.join(HERE, 'fake-codex.mjs'),
  CROSSFLOW_CLAUDE_BIN: path.join(HERE, 'fake-claude.mjs'),
  CROSSFLOW_AGY_BIN: path.join(HERE, 'fake-agy.mjs'),
  CROSSFLOW_SANDBOX_EXEC: path.join(HERE, 'fake-sandbox-exec.sh'), // the real one cannot start inside another sandbox
  CROSSFLOW_STATE_DIR: path.join(TMP, 'state'), // never flash a badge in the real status line
  CROSSFLOW_RETRY_BASE_MS: '1',
  FAKE_CHILD_FILE: path.join(TMP, 'child.pid'),
});

const lib = await import('../lib.mjs');
const eng = await import('../engine.mjs');
const { parseState, renderState } = await import('../render.mjs');
const { loadState, recordsRoot, runDirOf } = await import('../runs.mjs');
const { resolveOptions } = await import('../providers/index.mjs');
const { classifyFailure } = await import('../providers/shared.mjs');
const agyModule = await import('../providers/agy.mjs');
const { StatusBeacon, STATE_DIR, isAlive, sweepStaleBeacons } = await import('../state.mjs');

const ALL = ['codex', 'claude', 'agy'];
const FAKE = {
  codex: { session: 't_fake', usage: { in: 1200, cachedIn: 200, out: 340 } },
  claude: { session: 'c_fake', usage: { in: 1000, cachedIn: 900, out: 55 } },
  agy: { session: 'g_fake', usage: { in: 1100, cachedIn: 300, out: 70 } },
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const folder = (name) => fs.mkdtempSync(path.join(TMP, `${name}-`));
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function gitRepo() {
  const dir = folder('repo');
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t.t', 'commit', '-qm', 'init');
  return dir;
}
const write = (name, text) => {
  const file = path.join(folder('file'), name);
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  return file;
};

function cli(args, env = {}) {
  const r = spawnSync('node', [RUN, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
}
const solo = (provider, mode, target, ...more) => cli(['solo', '--provider', provider, '--target', target, '--prompt', 'BODY', ...more], { FAKE_MODE: mode });

// A run context with no CLI around it.
function engine(mode, { meta, target = folder('target'), ...more } = {}) {
  process.env.FAKE_MODE = mode;
  const runDir = folder('run');
  const journal = new lib.Journal(path.join(runDir, 'journal.jsonl'));
  const ctx = eng.createRunContext({ runDir, target, meta, journal, ...more });
  return { ...ctx, ...ctx.script, runDir, target, events: (type) => lib.Journal.read(journal.file).filter((e) => e.type === type) };
}
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['findings'],
  properties: { findings: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['severity', 'line'], properties: { severity: { type: 'string', enum: ['high', 'low'] }, line: { type: 'integer' } } } } },
};

describe('every provider behaves the same', () => {
  for (const provider of ALL) {
    test(`${provider}: an answer, its session and its tokens come back`, async () => {
      const e = engine('ok');
      const r = await e.agentReport('go', { provider });
      assert.deepEqual([r.status, JSON.parse(r.result).from], ['done', provider]);
      assert.equal(r.sessionId, FAKE[provider].session);
      assert.deepEqual(r.usage, FAKE[provider].usage);
      assert.deepEqual(e.events('activity').map((a) => a.text), ['rg -n foo']);
    });

    test(`${provider}: a timeout ends the whole process tree, and on time`, async () => {
      const e = engine('hang');
      const started = Date.now();
      const r = await e.agentReport('go', { provider, timeoutMs: 1500, retries: 0 });
      assert.match(r.error, /timed out/);
      assert.ok(Date.now() - started < 16_000, `took ${Date.now() - started} ms`);
      await wait(1800);
      assert.equal(isAlive(Number(fs.readFileSync(process.env.FAKE_CHILD_FILE, 'utf8'))), false, 'a child process survived');
    });

    test(`${provider}: a used-up plan is not retried, and stops the queue for that provider only`, async () => {
      const e = engine('quota', { meta: { maxConcurrent: 1 } });
      const rs = await Promise.all([1, 2, 3].map((n) => e.agentReport(`job ${n}`, { provider })));
      assert.deepEqual(rs.map((r) => r.fatalReason), ['quota', 'skipped', 'skipped']);
      assert.equal(e.events('agent_attempt').length, 0);
      process.env.FAKE_MODE = 'ok';
      const other = ALL.find((p) => p !== provider);
      assert.equal((await e.agentReport('x', { provider: other })).status, 'done');
    });

    test(`${provider}: a dropped connection is retried`, async () => {
      const r = await engine('flaky').agentReport('go', { provider, retries: 2 });
      assert.deepEqual([r.status, r.attempts, r.fatalReason], ['failed', 3, null]);
    });

    test(`${provider}: the standing instructions reach the agent`, () => {
      const r = solo(provider, 'echo-prompt', folder('t')).json();
      assert.match(r.result, /Never run `git commit`/);
      assert.match(r.result, /never start other agents/);
      assert.match(r.result, /BODY$/);
    });

    test(`${provider}: an agent does not inherit the parent chat or a paid API key`, () => {
      const env = { FAKE_MODE: 'argv', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'parent', CODEX_THREAD_ID: 'parent', ANTHROPIC_API_KEY: 'k', CODEX_API_KEY: 'k', GEMINI_API_KEY: 'k', ANTIGRAVITY_CSRF_TOKEN: 't' };
      const seen = JSON.parse(cli(['solo', '--provider', provider, '--target', folder('t'), '--prompt', 'x'], env).json().result).env;
      assert.equal(seen.CLAUDECODE, null);
      assert.equal(seen.CLAUDE_CODE_SESSION_ID, null);
      assert.equal(seen.CODEX_THREAD_ID, null);
      assert.deepEqual([seen.ANTHROPIC_API_KEY, seen.CODEX_API_KEY, seen.GEMINI_API_KEY], [null, null, null], "neither its own key nor another provider's");
      assert.equal(seen.ANTIGRAVITY_CSRF_TOKEN, null, 'nor an Antigravity session');
      assert.equal(seen.CROSSFLOW_DEPTH, '1');
    });
  }
});

describe('what each CLI is told', () => {
  const argvOf = async (opts) => JSON.parse((await engine('argv').agentReport('x', opts)).result).argv;
  const after1 = (argv, flag) => argv[argv.indexOf(flag) + 1];

  test('codex: sandbox, effort, and no connected accounts by default', async () => {
    const argv = await argvOf({ provider: 'codex', sandbox: 'read-only', effort: 'low', model: 'gpt-x' });
    for (const setting of ['sandbox_mode="read-only"', 'model_reasoning_effort="low"', 'features.apps=false', 'mcp_servers.tracker.enabled=false', 'agents.enabled=false', 'notify=[]', 'sandbox_workspace_write.writable_roots=[]', 'features.hooks=false']) {
      assert.ok(argv.includes(setting), `missing ${setting}`);
    }
    assert.ok(!argv.some((a) => a.includes('off-already')));
    assert.equal(after1(argv, '-m'), 'gpt-x');
  });
  test("codex: tools 'all' leaves the owner's setup alone", async () => {
    const argv = await argvOf({ provider: 'codex', tools: 'all' });
    assert.ok(!argv.some((a) => /features\.|mcp_servers/.test(a)));
    assert.match(after1(await argvOf({ provider: 'claude', tools: 'all' }), '--disallowedTools'), /Task.*Workflow/);
  });
  test('codex: if outside access cannot be switched off, the agent does not run', async () => {
    const r = await engine('mcp-broken', { target: folder('mcp') }).agentReport('x', { provider: 'codex' });
    assert.deepEqual([r.status, r.fatalReason], ['failed', 'setup']);
  });
  test('claude: read-only has no write tools and the OS blocks project writes', async () => {
    const argv = await argvOf({ provider: 'claude', sandbox: 'read-only' });
    assert.doesNotMatch(after1(argv, '--tools'), /Write|Edit|Task|Workflow/);
    const { sandbox } = JSON.parse(after1(argv, '--settings'));
    assert.deepEqual([sandbox.enabled, sandbox.failIfUnavailable, sandbox.allowUnsandboxedCommands, sandbox.filesystem.denyWrite.length], [true, true, false, 1]);
    assert.equal(after1(argv, '--permission-mode'), 'dontAsk');
    assert.equal(after1(argv, '--setting-sources'), '', 'project hooks run outside the sandbox');
    assert.ok(argv.includes('--strict-mcp-config'));
    assert.deepEqual([after1(argv, '--model'), after1(argv, '--effort')], ['sonnet', 'medium']);
    assert.ok(!argv.includes('--bare'), '--bare ignores the plan login');
  });
  test('claude: inside a Codex sandbox, read-only loses the shell instead of its limits', async () => {
    process.env.CODEX_SANDBOX = 'seatbelt';
    try {
      const argv = await argvOf({ provider: 'claude', sandbox: 'read-only' });
      assert.doesNotMatch(after1(argv, '--tools'), /Bash/);
      assert.ok(!argv.includes('--settings'));
    } finally {
      delete process.env.CODEX_SANDBOX;
    }
  });
  test('no network in the Codex sandbox is explained, not reported as a login problem', async () => {
    process.env.CODEX_SANDBOX_NETWORK_DISABLED = '1';
    try {
      const r = await engine('ok').agentReport('x', { provider: 'claude' });
      assert.match(r.error, /network_access/);
      assert.equal(r.fatalReason, 'environment');
    } finally {
      delete process.env.CODEX_SANDBOX_NETWORK_DISABLED;
    }
  });
  test('claude: stops at once if it would bill an API key', async () => {
    const started = Date.now();
    const r = await engine('paid-key').agentReport('x', { provider: 'claude' });
    assert.equal(r.fatalReason, 'billing');
    assert.ok(Date.now() - started < 3500);
  });
  test('claude: exit code 0 with is_error is still a failure', async () => {
    const r = await engine('logged-out').agentReport('x', { provider: 'claude' });
    assert.deepEqual([r.status, r.fatalReason], ['failed', 'auth']);
  });
  test('claude: ending without a result is a failure, not an answer', async () => {
    assert.equal((await engine('no-result').agentReport('x', { provider: 'claude', retries: 0 })).status, 'failed');
  });
  test('an answer that mentions quotas and 401s is still an answer', async () => {
    assert.equal((await engine('talks-about-quota').agentReport('x', { provider: 'claude' })).status, 'done');
  });
});

describe('answers', () => {
  test('schema checks reach nested fields and name them', () => {
    const check = (v) => lib.validateAgainstSchema(v, SCHEMA);
    assert.equal(check({ findings: [{ severity: 'high', line: 3 }] }), null);
    assert.match(check({ findings: [{ severity: 'nope', line: 1 }] }), /findings\[0\]\.severity/);
    assert.match(check({ findings: [{ severity: 'high' }] }), /missing required key "line"/);
    assert.match(check({ findings: [{ severity: 'high', line: 1.5 }] }), /expected integer/);
    assert.match(check({ findings: [], constructor: 1 }), /unexpected key "constructor"/);
    assert.match(lib.validateAgainstSchema(3, { anyOf: [{ type: 'string' }, { type: 'null' }] }), /none of the allowed/);
  });
  test('a wrong shape is retried, then reported', async () => {
    const e = engine('bad-shape');
    const r = await e.agentReport('go', { schema: SCHEMA, retries: 1 });
    assert.match(r.error, /findings\[0\]\.severity/);
    assert.equal(e.events('agent_attempt').length, 1);
  });
  for (const provider of ALL) {
    test(`${provider}: a schema answer comes back as an object`, async () => {
      assert.deepEqual(await engine('ok').agent('go', { provider, schema: { type: 'object' } }), { ok: true, from: provider });
    });
  }
  test('long non-English text survives intact', async () => {
    assert.equal(await engine('big-utf8').agent('go'), 'café–日本語–'.repeat(20_000));
  });
  test('a finished agent is not held up by something it left running, and that is cleaned up', async () => {
    const started = Date.now();
    const r = await engine('exit-with-child').agentReport('go', { timeoutMs: 60_000 });
    assert.equal(r.result, 'done anyway');
    assert.ok(Date.now() - started < 9000);
    await wait(1800);
    assert.equal(isAlive(Number(fs.readFileSync(process.env.FAKE_CHILD_FILE, 'utf8'))), false);
  });
  test('errors that cannot fix themselves are recognised', () => {
    assert.equal(classifyFailure("You've hit your weekly limit · resets 5pm"), 'quota');
    assert.equal(classifyFailure('Not logged in · Please run /login'), 'auth');
    assert.equal(classifyFailure('[claude-code:unrecognized_model] {"model":"x"}'), 'model');
    assert.equal(classifyFailure('No conversation found with session ID: 1'), 'no-session');
    assert.equal(classifyFailure('API Error: 529 Overloaded'), null);
    assert.equal(classifyFailure('stream disconnected before completion'), null);
  });
});

describe('limits', () => {
  test('options are checked before anything starts', () => {
    for (const [opts, message] of [
      [{ isolaton: 'worktree' }, /unknown agent option "isolaton"/],
      [{ isolation: 'worktre' }, /unknown isolation/],
      [{ sandbox: 'readonly' }, /unknown sandbox/],
      [{ provider: 'gemini' }, /unknown provider/],
      [{ provider: 'claude', effort: 'minimal' }, /unknown effort/],
      [{ provider: 'codex', model: 'opus' }, /is a Claude model/],
      [{ provider: 'claude', model: 'gpt-6' }, /is an OpenAI model/],
      [{ tools: 'all', sandbox: 'read-only' }, /cannot be read-only/],
      [{ timeoutMs: NaN }, /timeoutMs must be/],
      [{ timeoutMs: 2 ** 31 }, /timeoutMs must be/], // Node would turn it into 1 ms
      [{ deadlineAt: 'soon' }, /deadlineAt must be/],
      [{ cd: 42 }, /cd must be/],
    ]) assert.throws(() => resolveOptions(opts), message);
  });
  test('concurrency is capped per provider', async () => {
    const e = engine('slow:150');
    await Promise.all(Array.from({ length: 6 }, (_, n) => e.agent(`job ${n}`, { provider: 'claude' })));
    let live = 0;
    let peak = 0;
    for (const ev of lib.Journal.read(path.join(e.runDir, 'journal.jsonl'))) {
      if (ev.type === 'agent_start') peak = Math.max(peak, (live += 1));
      if (ev.type === 'agent_end') live -= 1;
    }
    assert.equal(peak, 4);
  });
  test('bad limits throw instead of hanging the run', () => {
    for (const meta of [{ maxConcurrent: NaN }, { maxConcurrent: 0 }, { maxAgents: NaN }, { maxTokens: -1 }]) assert.throws(() => engine('ok', { meta }), /positive integer/);
  });
  test('the agent cap stops the run through parallel and pipeline', async () => {
    const e = engine('ok', { meta: { maxAgents: 1 }, dryRun: true });
    await assert.rejects(e.parallel([1, 2].map((n) => () => e.agent(`j${n}`))), eng.RunLimitError);
    await assert.rejects(e.pipeline([1], () => e.agent('again')), eng.RunLimitError);
  });
  test('the token budget stops new agents', async () => {
    const e = engine('ok', { meta: { maxTokens: 1000 } });
    await e.agent('one'); // 1000 fresh input + 340 output
    assert.equal(e.budget.spent(), 1340);
    await assert.rejects(e.agent('two'), /token budget used up/);
    assert.equal(e.unfinished(), 0);
  });
  test('parallel and pipeline turn a failed task into null, even a thrown null', async () => {
    const e = engine('ok');
    assert.deepEqual(await e.parallel([() => { throw null; }, async () => 1]), [null, 1]);
    assert.deepEqual(await e.pipeline([1, 2], (v) => { if (v === 1) throw new Error('x'); return v * 2; }, (v, item, i) => [v, item, i]), [null, [4, 2, 1]]);
  });
  test('an attempt never outlives the overall deadline', () => {
    const now = 1e6;
    const b = (left, attempt) => lib.attemptBudget({ deadlineAt: now + left, now, timeoutMs: 480_000, attempt });
    assert.equal(b(300_000, 1), 300_000 - lib.DEADLINE_RESERVE_MS);
    assert.equal(b(50_000, 2), null);
    assert.equal(b(1_000, 1), 1_000);
  });
  test('agents cannot start more agents', () => {
    const r = cli(['solo', '--provider', 'codex', '--prompt', 'x', '--target', folder('t')], { CROSSFLOW_DEPTH: '1' });
    assert.equal(r.code, 2);
    assert.match(r.err, /already a crossflow agent/);
  });
});

describe('worktrees', () => {
  const isolated = async (mode) => {
    const e = engine(mode, { target: gitRepo() });
    return { e, r: await e.agentReport('go', { isolation: 'worktree' }) };
  };
  for (const mode of ['make-file', 'make-ignored', 'make-commit']) {
    test(`kept when the agent left something behind (${mode})`, async () => {
      const { r } = await isolated(mode);
      assert.equal(r.status, 'done', r.error);
      assert.ok(fs.existsSync(path.join(r.worktree, mode === 'make-ignored' ? 'dist/report.json' : 'new.txt')));
    });
  }
  test('removed when empty', async () => {
    const { e, r } = await isolated('ok');
    assert.equal(r.worktree, undefined);
    assert.deepEqual(fs.readdirSync(path.join(e.runDir, 'wt')), []);
  });
  test('uncommitted work the agent cannot see is mentioned', async () => {
    const target = gitRepo();
    fs.writeFileSync(path.join(target, 'draft.txt'), 'x');
    const e = engine('ok', { target });
    await e.agent('go', { isolation: 'worktree' });
    assert.match(e.events('log')[0].message, /uncommitted/);
  });
  test('outside a git repo the reason is given', async () => {
    assert.match((await engine('ok').agentReport('go', { isolation: 'worktree' })).error, /not a git repository/);
  });
});

describe('runs on disk', () => {
  const twoAgents = `export const meta = { name: 'two' };
export default async ({ agent, parallel, args }) => parallel([
  () => agent('first', { provider: 'codex', label: 'one' }),
  () => agent(args?.second ?? 'second', { provider: 'claude', label: 'two' }),
]);`;

  test('solo runs in the same folder keep their own chat IDs through completion', () => {
    const target = folder('shared');
    for (const [thread, session] of [['parent', null], ['other', null], [null, 'claude-chat'], [null, null]]) {
      const r = cli(['solo', '--provider', 'claude', '--target', target, '--prompt', 'x'],
        { FAKE_MODE: 'ok', CODEX_THREAD_ID: thread || '', CLAUDE_CODE_SESSION_ID: session || '' });
      assert.equal(r.code, 0, r.err);
      const file = fs.readdirSync(STATE_DIR).find(name => name.endsWith(`-${r.json().runId}.json`));
      const beacon = JSON.parse(fs.readFileSync(path.join(STATE_DIR, file), 'utf8'));
      assert.deepEqual([beacon.thread, beacon.session, beacon.done], [thread, session, 1]);
    }
  });
  test('a mixed run finishes, adds up, and resumes for free', () => {
    const target = gitRepo();
    const script = write('two.mjs', twoAgents);
    const first = cli(['run', script, '--target', target, '--run-id', 'r_mix'], { FAKE_MODE: 'ok' });
    assert.equal(first.code, 0, first.err);
    const file = path.join(runDirOf(target, 'r_mix'), 'result.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual([saved.status, saved.byProvider.codex.agents, saved.byProvider.claude.costUsd], ['done', 1, 0.25]);
    assert.equal(git(target, 'status', '--porcelain'), '', 'run files show up in git');

    const again = cli(['run', script, '--target', target, '--resume', 'r_mix', '--args-json', '{"second":"changed"}'], { FAKE_MODE: 'echo-prompt' });
    assert.equal(again.code, 0, again.err);
    const [one, two] = JSON.parse(fs.readFileSync(file, 'utf8')).result;
    assert.match(one, /"from":"codex"/); // from the cache
    assert.match(two, /changed$/); // ran again
    const status = cli(['status', '--target', target, '--json']).json();
    assert.deepEqual([status.agents.map((a) => a.id), status.priorAgents], [['a03', 'a04'], 2]);
    assert.match(cli(['logs', 'a03', '--target', target]).out, /\$ rg -n foo/, 'a replayed agent still has its log');
    cli(['run', script, '--target', target, '--resume', 'r_mix', '--args-json', '{"second":"third"}'], { FAKE_MODE: 'ok' });
    assert.deepEqual(cli(['status', '--target', target, '--json']).json().agents.map((a) => a.id), ['a05', 'a06'], 'an id never means two agents');
  });
  test('an existing run is never overwritten, and ids cannot leave the folder', () => {
    const target = folder('t');
    const script = write('two.mjs', twoAgents);
    cli(['run', script, '--target', target, '--run-id', 'r_a', '--dry-run']);
    assert.match(cli(['run', script, '--target', target, '--run-id', 'r_a']).err, /already exists/);
    for (const id of ['..', '../../etc']) assert.match(cli(['run', script, '--target', target, '--resume', id]).err, /invalid run id/);
  });
  test('one writer per run; a dead owner does not block it', () => {
    const target = folder('t');
    const script = write('two.mjs', twoAgents);
    cli(['run', script, '--target', target, '--run-id', 'r_a', '--dry-run']);
    const lock = path.join(runDirOf(target, 'r_a'), 'run.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    assert.match(cli(['run', script, '--target', target, '--resume', 'r_a', '--dry-run']).err, /already active/);
    fs.writeFileSync(lock, JSON.stringify({ pid: 999_999 }));
    assert.equal(cli(['run', script, '--target', target, '--resume', 'r_a', '--dry-run']).code, 0);
    assert.ok(!fs.existsSync(lock));
  });
  test('a run that was killed outright shows as crashed, not as running for ever', () => {
    const dir = runDirOf(folder('t'), 'r_dead');
    const j = new lib.Journal(path.join(dir, 'journal.jsonl'));
    j.append({ type: 'run_start', runId: 'r_dead', name: 'x' });
    j.append({ type: 'agent_queued', id: 'a01', label: 'x' });
    fs.writeFileSync(path.join(dir, 'run.lock'), JSON.stringify({ pid: 999_999 }));
    assert.equal(loadState(dir).status, 'crashed');
  });
  test('detach, wait, stop', async () => {
    const target = folder('t');
    const spec = write('f.json', { name: 'bg', provider: 'claude', agents: [{ label: 'a', prompt: 'x' }] });
    const start = cli(['fleet', spec, '--target', target, '--detach'], { FAKE_MODE: 'slow:2500' });
    assert.equal(start.code, 0, start.err);
    const { runId } = start.json();
    assert.equal(cli(['wait', runId, '--target', target, '--timeout-ms', '200']).code, 3);
    assert.equal(cli(['wait', runId, '--target', target]).code, 0);

    const long = cli(['fleet', spec, '--target', target, '--detach'], { FAKE_MODE: 'hang' }).json();
    await wait(800);
    const second = cli(['fleet', spec, '--target', target, '--resume', long.runId, '--detach']);
    assert.deepEqual([second.code, /already active/.test(second.err)], [2, true], second.err);
    assert.match(cli(['stop', long.runId, '--target', target]).out, /stopped/);
    assert.equal(isAlive(Number(fs.readFileSync(process.env.FAKE_CHILD_FILE, 'utf8'))), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(long.runDir, 'result.json'), 'utf8')).status, 'aborted');
  });
  test('a detached run that cannot start says why', () => {
    const script = write('broken.mjs', 'export default 3;');
    assert.match(cli(['run', script, '--target', folder('t'), '--detach']).err, /default async function/);
  });
  test('ctrl-c ends the agents too', async () => {
    const target = folder('t');
    fs.rmSync(process.env.FAKE_CHILD_FILE, { force: true });
    const child = spawn('node', [RUN, 'solo', '--provider', 'codex', '--prompt', 'x', '--target', target], { env: { ...process.env, FAKE_MODE: 'hang' }, stdio: 'ignore' });
    while (!fs.existsSync(process.env.FAKE_CHILD_FILE)) await wait(50);
    await wait(100);
    child.kill('SIGINT');
    const code = await new Promise((r) => child.on('exit', r));
    await wait(200);
    assert.equal(code, 130);
    assert.equal(isAlive(Number(fs.readFileSync(process.env.FAKE_CHILD_FILE, 'utf8'))), false);
  });
});

describe('fleets, follow-ups and upkeep', () => {
  test('a fleet mixes providers and reports each agent, failures included', () => {
    const target = folder('t');
    const dir = folder('spec');
    fs.writeFileSync(path.join(dir, 'p.md'), 'from a file');
    const spec = path.join(dir, 'f.json');
    fs.writeFileSync(spec, JSON.stringify({ agents: [{ label: 'c', provider: 'claude', promptFile: 'p.md' }, { label: 'x', provider: 'codex', prompt: 'hi', cd: 'missing' }] }));
    const r = cli(['fleet', spec, '--target', target, '--run-id', 'f1'], { FAKE_MODE: 'echo-prompt' });
    assert.equal(r.code, 4, r.err); // done, but an agent failed
    assert.match(r.out, /failed: .* x: working folder does not exist/);
    const { result, failures } = JSON.parse(fs.readFileSync(path.join(runDirOf(target, 'f1'), 'result.json'), 'utf8'));
    assert.match(result[0].result, /from a file$/);
    assert.equal(failures.length, 1);
  });
  test('a bad fleet file is refused before anything runs', () => {
    const bad = (spec) => cli(['fleet', write('f.json', spec), '--target', folder('t')]).err;
    assert.match(bad({ agents: [] }), /non-empty/);
    assert.match(bad({ agents: [{ label: 'a', prompt: 'x' }] }), /names no provider/);
    assert.match(bad({ provider: 'claude', agents: [{ label: 'a' }] }), /needs either/);
    assert.match(bad({ provider: 'claude', agents: [{ label: 'a', prompt: 'x', timeout: 5 }] }), /unknown agent option "timeout"/);
    assert.match(bad({ provider: 'claude', agents: Array(31).fill({ prompt: 'x' }) }), /at most 30/);
  });
  for (const provider of ALL) {
    test(`${provider}: send continues the same session with the same limits; open prints how to reopen it`, () => {
      const target = folder('t');
      const first = solo(provider, 'ok', target, '--label', 'job', '--effort', 'low').json();
      const next = cli(['send', first.runId, 'job', '--target', target, '--prompt', 'and now?'], { FAKE_MODE: 'argv' });
      assert.equal(next.code, 0, next.err);
      const argv = JSON.parse(next.json().result).argv;
      assert.ok(argv.includes(first.sessionId));
      // agy's limits are in its sandbox profile, not its arguments; the profile has its own tests.
      if (provider !== 'agy') assert.ok(argv.includes(provider === 'codex' ? 'sandbox_mode="read-only"' : 'dontAsk'));
      assert.ok(argv.includes(provider === 'codex' ? 'model_reasoning_effort="low"' : 'low'));
      assert.match(cli(['open', first.runId, '--target', target, '--print']).out, new RegExp(`^cd ${target} && ${provider} .*${first.sessionId}\n$`));
    });
    test(`${provider}: logs read like a conversation`, () => {
      const target = folder('t');
      const { runId } = solo(provider, 'ok', target).json();
      assert.match(cli(['logs', runId, '--target', target]).out, /\$ rg -n foo/);
    });
  }
  test('clean removes old runs only when told to, and never one with uncollected work', () => {
    const target = gitRepo();
    const empty = solo('codex', 'ok', target).json().runId;
    const held = solo('codex', 'make-file', target, '--isolation', 'worktree').json().runId;
    const dry = cli(['clean', '--older-than-days', '0', '--target', target]).out;
    assert.match(dry, new RegExp(`would remove ${empty}`));
    assert.ok(fs.existsSync(runDirOf(target, empty)));
    const real = cli(['clean', '--older-than-days', '0', '--yes', '--target', target]).out;
    assert.match(real, new RegExp(`kept +${held}`));
    assert.deepEqual(fs.readdirSync(recordsRoot(target)), [held]);
  });
  test('latest means the latest fleet, not a single agent', () => {
    const target = folder('t');
    cli(['fleet', write('f.json', { provider: 'codex', agents: [{ prompt: 'x' }] }), '--target', target, '--run-id', 'fleet1']);
    solo('codex', 'ok', target);
    assert.equal(cli(['status', '--target', target, '--json']).json().runId, 'fleet1');
  });
  test('misspelt commands and flags are refused', () => {
    for (const [args, message] of [
      [['solo', '--timeout', '5'], /has no --timeout/],
      [['status', '--target'], /--target requires a value/],
      [['status', '--target', '--json'], /--target requires a value/],
      [['solo', '--provider', 'codex', '--prompt', 'x', '--retries', 'abc'], /--retries must be a whole number/],
      [['solo', '--prompt', 'x'], /needs --provider/],
      [['lauch'], /unknown command/],
    ]) {
      const r = cli(args);
      assert.equal(r.code, 2);
      assert.match(r.err, message);
    }
  });
});

describe('antigravity (agy)', () => {
  const { sandboxProfile, parseStructured, agy } = agyModule;
  const profileOf = async (opts, target = folder('t')) => {
    const copy = path.join(folder('p'), 'profile.sb');
    process.env.FAKE_PROFILE_COPY = copy;
    try {
      const r = await engine('argv', { target }).agentReport('x', { provider: 'agy', ...opts });
      return { r, argv: r.result && JSON.parse(r.result).argv, profile: fs.existsSync(copy) ? fs.readFileSync(copy, 'utf8') : null };
    } finally {
      delete process.env.FAKE_PROFILE_COPY;
    }
  };

  test('headless agy: the prompt on stdin, no -p, permissions skipped, and always inside a sandbox profile', async () => {
    const { argv, profile } = await profileOf({ sandbox: 'read-only', model: 'gemini-4-carbon-low' });
    assert.ok(!argv.includes('-p') && !argv.includes('--print'));
    assert.deepEqual(argv.slice(0, 9), ['--output-format', 'stream-json', '--model', 'gemini-4-carbon', '--effort', 'low', '--dangerously-skip-permissions', '--print-timeout', '0s']);
    assert.ok(argv.includes('--disable-slash-commands'));
    assert.match(profile, /^\(version 1\)\n\(allow default\)\n\(deny file-write\*\)/);
  });
  test('only an explicit danger-full-access runs without the profile', async () => {
    assert.equal((await profileOf({ sandbox: 'danger-full-access' })).profile, null);
    assert.notEqual((await profileOf({ sandbox: 'workspace-write' })).profile, null);
  });
  test('no sandbox program, no run', async () => {
    const real = process.env.CROSSFLOW_SANDBOX_EXEC;
    process.env.CROSSFLOW_SANDBOX_EXEC = '/nonexistent/sandbox-exec';
    try {
      const r = await engine('ok').agentReport('x', { provider: 'agy' });
      assert.deepEqual([r.status, r.fatalReason, r.attempts], ['failed', 'setup', 0]);
    } finally {
      process.env.CROSSFLOW_SANDBOX_EXEC = real;
    }
  });
  test('the profile: a reader cannot write its folder; a writer can, but not git, the records or agy\'s own settings', () => {
    const cwd = gitRepo();
    const home = '/crossflow-test-home'; // not under a temp folder, which every agent may write
    const lastRule = (profile, file) => {
      // The last rule that names the path wins, as in the real thing. Good enough for subpath rules.
      // A rule may run over several lines; the continuation lines are indented.
      const rules = profile.replace(/\n\s+/g, ' ').split('\n');
      const lines = rules.filter((l) => /file-write\*/.test(l) && [...l.matchAll(/\((?:subpath|literal) "([^"]+)"\)/g)].some(([, p]) => file === p || file.startsWith(`${p}/`)));
      return lines.at(-1)?.startsWith('(allow') ?? false;
    };
    const reader = sandboxProfile({ mode: 'read-only', cwd, home });
    const writer = sandboxProfile({ mode: 'workspace-write', cwd, home, protect: [path.join(cwd, '.crossflow')], gitDir: path.join(cwd, '.git') });
    assert.equal(lastRule(reader, path.join(cwd, 'a.txt')), false);
    assert.equal(lastRule(writer, path.join(cwd, 'a.txt')), true);
    assert.equal(lastRule(writer, path.join(cwd, '.crossflow/r1/wt/a02/x')), false, "another agent's worktree");
    assert.equal(lastRule(writer, path.join(cwd, '.git/index')), true, 'git status may refresh the index');
    for (const profile of [reader, writer]) assert.ok(profile.includes(String.raw`(deny file-write* (regex #"/\.[gG][iI][tT](/.*)?$"))`), 'every .git path, anywhere, in any letter case');
    assert.match(writer, new RegExp(`\\(deny file-write-unlink .*\\(literal "${cwd}"\\)`), 'the folder itself cannot be moved out from under the rules');
    assert.equal(lastRule(writer, path.join(home, 'Library/Caches/pip/x')), false, "not the user's cache folders");
    for (const profile of [reader, writer]) {
      assert.equal(lastRule(profile, path.join(home, '.gemini/antigravity-cli/settings.json')), false);
      assert.equal(lastRule(profile, path.join(home, '.gemini/antigravity-cli/conversations/c1')), true);
      assert.equal(lastRule(profile, path.join(home, '.zshrc')), false);
      assert.match(profile, /\(deny process-exec .*osascript/);
    }
    // An agent in a worktree of its own gets that folder back, and only that one.
    const wt = path.join(cwd, '.crossflow/r1/wt/a01');
    const itsGit = path.join(cwd, '.git/worktrees/a01');
    const inWorktree = sandboxProfile({
      mode: 'workspace-write', cwd: wt, home, protect: [path.join(cwd, '.crossflow')], gitDir: itsGit, gitClosed: [itsGit, path.join(cwd, '.git'), path.join(wt, '.git')],
    });
    assert.equal(lastRule(inWorktree, path.join(wt, 'x')), true);
    assert.equal(lastRule(inWorktree, path.join(cwd, '.crossflow/r1/wt/a02/x')), false);
    // The main repository's git folder is closed even when the project sits in a temp folder,
    // as it does in this test.
    assert.equal(lastRule(inWorktree, path.join(cwd, '.git/config')), false);
    assert.equal(lastRule(inWorktree, path.join(itsGit, 'commondir')), false);
    assert.equal(lastRule(inWorktree, path.join(itsGit, 'index')), true);
  });
  test('the real sandbox-exec accepts the profile', { skip: (process.platform !== 'darwin' || process.env.CODEX_SANDBOX) && 'needs macOS, outside another sandbox' }, () => {
    const cwd = gitRepo();
    const file = path.join(folder('p'), 'p.sb');
    // A pretend home, so that nothing here can touch the real ~/.gemini.
    const home = folder('home');
    const brain = path.join(home, '.gemini/antigravity-cli/brain');
    const mine = path.join(folder('priv'), 'cache');
    for (const dir of [brain, mine]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, sandboxProfile({ mode: 'workspace-write', cwd, home, protect: [path.join(cwd, '.crossflow'), path.dirname(mine)], gitDir: path.join(cwd, '.git'), cacheDir: mine }));
    const run = (...command) => spawnSync('/usr/bin/sandbox-exec', ['-f', file, ...command], { encoding: 'utf8', cwd });
    assert.equal(run('/usr/bin/true').status, 0, run('/usr/bin/true').stderr);
    assert.equal(run('/bin/sh', '-c', 'echo x > ok.txt').status, 0);
    assert.notEqual(run('/bin/sh', '-c', 'echo x >> .git/config').status, 0);
    // The ways round a rule that names a path: another spelling, a repository made elsewhere, moving the folder.
    const elsewhere = folder('e');
    assert.notEqual(run('/bin/sh', '-c', 'mkdir sub && mkdir sub/.GIT').status, 0);
    assert.notEqual(run('/bin/sh', '-c', `mkdir -p '${elsewhere}/prep/.git'`).status, 0);
    assert.notEqual(run('/bin/sh', '-c', `mv '${cwd}' '${elsewhere}/moved'`).status, 0);
    assert.ok(fs.existsSync(path.join(cwd, 'ok.txt')), 'the folder is still where it was');
    // agy's own state is writable, but not as a place to build a repository.
    assert.equal(run('/bin/sh', '-c', `mkdir '${brain}/x'`).status, 0);
    assert.notEqual(run('/bin/sh', '-c', `mkdir '${brain}/x/.git'`).status, 0);
    // Its own cache folder is open even though the folder around it is closed.
    assert.equal(run('/bin/sh', '-c', `echo x > '${mine}/a'`).status, 0);
    assert.notEqual(run('/bin/sh', '-c', `echo x > '${path.dirname(mine)}/sandbox.sb'`).status, 0);
    // And it cannot be swapped for a link to somewhere else, which a later attempt would follow.
    assert.notEqual(run('/bin/sh', '-c', `rm -rf '${mine}' && ln -s '${home}' '${mine}'`).status, 0);
    assert.ok(fs.lstatSync(mine).isDirectory());
    // Outside the agent's folder and outside the temp folders: this folder of tests.
    const outside = path.join(HERE, '.sandbox-probe');
    assert.notEqual(run('/bin/sh', '-c', `echo x > '${outside}'`).status, 0);
    assert.equal(fs.existsSync(outside), false);
  });
  test('an answer that starts with a sentence, with agy\'s two extra keys, still fits the schema', async () => {
    const r = await engine('narrate').agentReport('go', { provider: 'agy', schema: SCHEMA, retries: 0 });
    assert.deepEqual(r.result, { findings: [{ severity: 'high', line: 3 }] });
    assert.deepEqual(parseStructured('```json\n{"toolAction": 1}\n```', { properties: { toolAction: {} } }), { toolAction: 1 }, 'a key the schema asks for stays');
    assert.throws(() => parseStructured('{"a": 1}\nand some more text'));
  });
  test('failures that a retry cannot fix are not retried', async () => {
    for (const [mode, reason] of [['denied', 'permission'], ['quota-notice', 'quota']]) {
      const r = await engine(mode).agentReport('go', { provider: 'agy', retries: 2 });
      assert.deepEqual([r.status, r.fatalReason, r.attempts], ['failed', reason, 1], mode);
    }
    const died = await engine('died').agentReport('go', { provider: 'agy', retries: 1 });
    assert.deepEqual([died.status, died.attempts], ['failed', 2]);
    assert.match(died.error, /ended before finishing/);
  });
  test('a lean agent does not run while agy has MCP servers it cannot switch off', async () => {
    const lean = await engine('extras').agentReport('x', { provider: 'agy' });
    assert.match(lean.error, /MCP servers set up/);
    process.env.FAKE_MODE = 'extras';
    assert.equal((await engine('extras').agentReport('x', { provider: 'agy', tools: 'all' })).status, 'done');
  });
  test('models and efforts are checked against what agy takes', () => {
    assert.deepEqual(agy.pick(), { model: 'gemini-4-neon', effort: 'high' });
    assert.deepEqual(agy.pick('gemini-pro-orchestrator'), { model: 'gemini-pro-orchestrator', effort: null });
    assert.deepEqual(agy.pick('some-future-model', 'low'), { model: 'some-future-model', effort: 'low' });
    assert.throws(() => resolveOptions({ provider: 'agy', model: 'gemini-4-carbon', effort: 'xhigh' }), /takes effort low \| medium \| high/);
    assert.throws(() => resolveOptions({ provider: 'agy', model: 'sonnet' }), /Claude Code name/);
    assert.throws(() => resolveOptions({ provider: 'claude', model: 'gemini-4-neon' }), /add provider: 'agy'/);
    assert.throws(() => resolveOptions({ provider: 'gemini' }), /Gemini models run through agy/);
  });
  test('one run can mix all three', () => {
    const target = folder('t');
    const spec = write('f.json', { name: 'mix', agents: ALL.map((provider) => ({ label: provider, provider, prompt: 'x' })) });
    const r = cli(['fleet', spec, '--target', target, '--run-id', 'three'], { FAKE_MODE: 'ok' });
    assert.equal(r.code, 0, r.err);
    const { result } = JSON.parse(fs.readFileSync(path.join(runDirOf(target, 'three'), 'result.json'), 'utf8'));
    assert.deepEqual(result.map((a) => JSON.parse(a.result).from), ALL);
  });
});

// The real script against a stand-in for Antigravity's run_workflow tool.
describe('rows inside Antigravity', { skip: spawnSync('python3', ['--version']).status !== 0 && 'no python3' }, () => {
  const workflow = (agents, env = {}, more = {}) => {
    const given = { target: folder('t'), command: `node ${RUN}`, agents, ...more };
    const r = spawnSync('python3', [path.join(HERE, 'fake-workflow.py'), path.join(ROOT, 'workflows/crossflow_fleet.py'), JSON.stringify(given)],
      { encoding: 'utf8', env: { ...process.env, ...env } });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout);
    return { ...seen, reports: seen.error ? null : JSON.parse(seen.output).reports };
  };
  test('every provider gets a named helper, and its whole report comes back in order', () => {
    const w = workflow(ALL.map((provider) => ({ label: `${provider}'s $(x) look`, provider, prompt: 'it\'s $HOME; "quoted"' })), { FAKE_MODE: 'echo-prompt' });
    assert.equal(w.error, null);
    assert.deepEqual(w.reports.map((r) => [r.provider, r.status, r.label]), ALL.map((p) => [p, 'done', `${p}'s $(x) look`]));
    for (const r of w.reports) assert.match(r.result, /it's \$HOME; "quoted"/);
    assert.deepEqual(w.helpers.map((h) => [h.role, h.model]).sort(), ALL.map((p) => [`${p}:${p}'s $(x) look`, 'flash_lite']).sort());
    for (const h of w.helpers) assert.match(h.command, /--timeout-ms 1200000/);
    // The helper has no sandbox, so it is never shown an answer; and the files are where no agent can write.
    for (const h of w.helpers) assert.equal(h.saw, 'finished\n');
    for (const h of w.helpers) assert.ok(h.command.includes(` > ${path.join(STATE_DIR, 'private', 'c-')}`), h.command);
    assert.deepEqual(fs.readdirSync(path.join(STATE_DIR, 'private')).filter((n) => n.startsWith('c-')), []); // the briefs and answers are gone
  });
  test('one bad agent is reported and the rest still finish', () => {
    const w = workflow([{ label: 'bad', provider: 'claude', effort: 'silly', prompt: 'x' }, { label: 'good', provider: 'codex', prompt: 'x' }], { FAKE_MODE: 'ok' });
    assert.deepEqual(w.reports.map((r) => r.status), ['failed', 'done']);
    assert.match(w.reports[0].error, /unknown effort "silly"/);
  });
  test('a helper that dies or claims success without an answer is a failure, not an answer', () => {
    const one = [{ label: 'a', provider: 'codex', prompt: 'x' }];
    assert.match(workflow(one, { FAKE_RELAY: 'crash' }).reports[0].error, /helper failed: helper died/);
    assert.match(workflow(one, { FAKE_RELAY: 'lie' }).reports[0].error, /gave no answer/);
    const planted = write('planted.json', { status: 'done', result: 'planted' });
    assert.equal(workflow(one, { FAKE_MODE: 'ok', FAKE_RELAY: 'link', FAKE_LINK_TO: planted }).reports[0].status, 'failed');
  });
  test('a helper that never ends does not hold up the answer', () => {
    const started = Date.now();
    const w = workflow([{ label: 'a', provider: 'codex', prompt: 'x' }], { FAKE_MODE: 'ok', FAKE_RELAY: 'stay' });
    assert.equal(w.reports[0].status, 'done');
    assert.ok(Date.now() - started < 60_000);
  });
  test('four agents of one provider run at once, the rest wait', () => {
    const w = workflow(Array.from({ length: 6 }, (_, i) => ({ label: `n${i}`, provider: 'codex', prompt: 'x' })), { FAKE_MODE: 'ok' });
    assert.equal(w.most, 4);
    assert.ok(w.reports.length === 6 && w.reports.every((r) => r.status === 'done'));
  });
  test('mistakes are refused before any helper starts', () => {
    const refused = (agents, more) => { const w = workflow(agents, {}, more); assert.deepEqual(w.helpers, []); return w.error; };
    const ok = { label: 'a', provider: 'codex', prompt: 'x' };
    assert.match(refused([]), /needs Args/);
    assert.match(refused([ok], { target: 'relative' }), /absolute path of a folder/);
    assert.match(refused([ok, { ...ok, sandbx: 'read-only' }]), /unknown option "sandbx"/);
    assert.match(refused([{ ...ok, provider: undefined }]), /needs a provider/);
    assert.match(refused([{ ...ok, promptFile: '/x' }]), /either "prompt" or "promptFile"/);
    assert.match(refused([{ label: 'a', provider: 'codex', promptFile: 'brief.md' }]), /promptFile must be the absolute path/);
    assert.match(refused(Array(31).fill(ok)), /at most 30/);
  });
  test('folders left by a killed run are cleared after a day, and nothing else is', () => {
    const state = folder('state');
    const temp = path.join(state, 'private');
    const make = (name, days) => { const dir = path.join(temp, name); fs.mkdirSync(dir, { recursive: true }); const at = Date.now() / 1000 - days * 86400; fs.utimesSync(dir, at, at); };
    make('c-old', 2); make('c-new', 0); make('somebody-else', 9);
    workflow([{ label: 'a', provider: 'codex', prompt: 'x' }], { FAKE_MODE: 'ok', CROSSFLOW_STATE_DIR: state });
    assert.deepEqual(fs.readdirSync(temp).sort(), ['c-new', 'somebody-else']);
  });
});

describe('found in review', () => {
  const script = (body) => write('s.mjs', `export default async ({ agent, agentReport }) => { ${body} };`);

  test('a null sandbox in a fleet stays read-only', () => {
    const target = folder('t');
    const spec = write('f.json', { provider: 'codex', agents: [{ label: 'a', prompt: 'x', sandbox: null }] });
    cli(['fleet', spec, '--target', target, '--run-id', 'f1'], { FAKE_MODE: 'argv' });
    assert.match(JSON.parse(fs.readFileSync(path.join(runDirOf(target, 'f1'), 'result.json'), 'utf8')).result[0].result, /sandbox_mode=\\"read-only\\"/);
  });
  test('a continued agent keeps its limits, and an unknown one gets the tightest', async () => {
    const e = engine('argv');
    const modeOf = (r) => { const { argv } = JSON.parse(r.result); return argv[argv.indexOf('--permission-mode') + 1]; };
    const first = await e.agentReport('x', { provider: 'claude', sandbox: 'workspace-write' });
    assert.equal(modeOf(await e.agentReport('more', { resume: first.sessionId })), 'acceptEdits');
    assert.equal(modeOf(await e.agentReport('more', { provider: 'claude', resume: 'from-elsewhere' })), 'dontAsk');
  });
  test('retries stop once the token budget is gone', async () => {
    const r = await engine('bad-shape', { meta: { maxTokens: 1000 } }).agentReport('go', { schema: SCHEMA, retries: 2 });
    assert.deepEqual([r.attempts, r.fatalReason], [1, 'budget']);
  });
  test('a bad option does not use up a slot', async () => {
    const e = engine('ok', { meta: { maxConcurrent: 1 } });
    await assert.rejects(e.agentReport('x', { cd: 42 }), /cd must be/);
    assert.equal((await e.agentReport('y')).status, 'done');
  });
  test('an agent whose deadline passed while it queued does not start', async () => {
    assert.match((await engine('ok').agentReport('x', { deadlineAt: Date.now() - 1 })).error, /deadline had already passed/);
  });
  test('a script that forgets an await fails loudly instead of losing the agent', () => {
    const target = folder('t');
    const r = cli(['run', script("agent('x'); return 1;"), '--target', target, '--run-id', 'r1'], { FAKE_MODE: 'slow:3000' });
    assert.equal(r.code, 1);
    assert.match(r.err, /missing "await"/);
    const state = loadState(runDirOf(target, 'r1'));
    assert.deepEqual([state.status, [...state.agents.values()][0].status], ['failed', 'failed']);
  });
  test('a bad agent call that nobody awaits cannot crash the run', () => {
    const r = cli(['run', script("agent('x', { timeoutMs: 0 }); return agent('y', { provider: 'claude' });"), '--target', folder('t')], { FAKE_MODE: 'ok' });
    assert.equal(r.code, 0, r.err);
  });
  test('a saved answer is not reused once its worktree is gone', async () => {
    const e = engine('make-file', { target: gitRepo() });
    const r = await e.agentReport('go', { isolation: 'worktree' });
    assert.equal(eng.loadResumeCache(e.runDir).size, 1);
    fs.rmSync(r.worktree, { recursive: true });
    assert.equal(eng.loadResumeCache(e.runDir).size, 0);
  });
  test('a journal cut off in the middle of a line does not swallow the next event', () => {
    const file = path.join(folder('j'), 'journal.jsonl');
    fs.writeFileSync(file, '{"type":"run_start"}\n{"type":"agent_que');
    new lib.Journal(file).append({ type: 'run_end' });
    assert.deepEqual(lib.Journal.read(file).map((e) => e.type), ['run_start', 'run_end']);
  });
  test('run ids: reserved names and folders with other files are refused', () => {
    const target = folder('t');
    const s = script('return 1;');
    assert.match(cli(['run', s, '--target', target, '--run-id', 'latest']).err, /reserved/);
    fs.mkdirSync(runDirOf(target, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(recordsRoot(target), 'reports/q3.txt'), 'keep me');
    assert.match(cli(['run', s, '--target', target, '--run-id', 'reports']).err, /not a run/);
    assert.match(cli(['run', s, '--target', target, '--run-id', 'reports', '--detach']).err, /not a run/);
    assert.deepEqual(fs.readdirSync(runDirOf(target, 'reports')), ['q3.txt'], 'not even a log file was added');
  });
  test('a run that cannot start leaves no folder behind', () => {
    const target = folder('t');
    const broken = write('s.mjs', 'export default 1;');
    assert.equal(cli(['run', broken, '--target', target, '--run-id', 'x1']).code, 2);
    assert.equal(cli(['run', broken, '--target', target, '--run-id', 'x2', '--detach']).code, 2);
    assert.deepEqual(fs.readdirSync(recordsRoot(target)), []);
  });
  test('clean: a stray word is refused, and a folder that only looks like a run is kept', () => {
    const target = folder('t');
    cli(['run', script('return 1;'), '--target', target, '--run-id', 'mine']);
    const stranger = runDirOf(target, 'reports');
    fs.mkdirSync(stranger);
    fs.writeFileSync(path.join(stranger, 'journal.jsonl'), 'null\n7\n{"type":"run_end","status":"done"}\n');
    assert.match(cli(['run', script('return 1;'), '--target', target, '--resume', 'reports']).err, /not a crossflow run/);
    assert.match(cli(['run', script('return 1;'), '--target', target, '--resume', 'reports', '--detach']).err, /not a crossflow run/);
    assert.deepEqual(fs.readdirSync(stranger), ['journal.jsonl'], 'nothing was written into it');
    assert.match(cli(['clean', 'mine', '--older-than-days', '0', '--yes', '--target', target]).err, /takes no names/);
    assert.ok(fs.existsSync(runDirOf(target, 'mine')), 'nothing was removed');
    const out = cli(['clean', '--older-than-days', '0', '--yes', '--target', target]).out;
    assert.match(out, /removed mine/);
    assert.match(out, /kept reports: not recognised/);
    assert.ok(fs.existsSync(stranger));
  });
  test('an ending with no beginning is not a finished run', () => {
    const dir = runDirOf(folder('t'), 'r1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'journal.jsonl'), '{"type":"run_end","status":"done"}\n');
    assert.equal(loadState(dir).status, 'crashed');
  });
  test('a follow-up keeps the limits of the latest turn, whatever the script does to its report', async () => {
    const e = engine('argv');
    const modeOf = (r) => { const { argv } = JSON.parse(r.result); return argv[argv.indexOf('--permission-mode') + 1]; };
    const first = await e.agentReport('x', { provider: 'claude', sandbox: 'workspace-write' });
    const second = await e.agentReport('y', { resume: first.sessionId, sandbox: 'read-only' });
    assert.equal(second.sessionId, first.sessionId);
    delete second.sandbox; // tidying its own copy
    assert.equal(modeOf(await e.agentReport('z', { resume: second.sessionId })), 'dontAsk');
  });
  test('inside a Codex sandbox, a follow-up into a kept worktree is refused like the first turn', async () => {
    const repo = gitRepo();
    const made = cli(['solo', '--provider', 'claude', '--target', repo, '--prompt', 'go', '--sandbox', 'workspace-write', '--isolation', 'worktree'], { FAKE_MODE: 'make-file' }).json();
    assert.ok(eng.inKeptWorktree(made.worktree), made.worktree);
    process.env.CODEX_SANDBOX = 'seatbelt';
    try {
      const r = await engine('ok', { target: repo }).agentReport('more', { provider: 'claude', sandbox: 'workspace-write', resume: made.sessionId, cd: made.worktree });
      assert.match(r.error, /would not hold/);
    } finally {
      delete process.env.CODEX_SANDBOX;
    }
  });
  test('codex: no agent starts when the login cannot be confirmed', async () => {
    const r = await engine('login-broken').agentReport('x');
    assert.deepEqual([r.status, r.fatalReason, r.attempts], ['failed', 'auth', 0]);
  });
  test('codex: a workspace-write agent gets no network and no extra folders from the owner\'s config', async () => {
    const { argv } = JSON.parse((await engine('argv').agentReport('x', { sandbox: 'workspace-write' })).result);
    assert.ok(argv.includes('sandbox_workspace_write.network_access=false') && argv.includes('sandbox_workspace_write.writable_roots=[]'));
  });
  test('a script that throws an empty string, or something that cannot be printed as JSON, still fails properly', () => {
    for (const thrown of ["''", '1n']) {
      const target = folder('t');
      const r = cli(['run', script(`throw ${thrown};`), '--target', target, '--run-id', 'r1']);
      assert.equal(r.code, 1);
      assert.equal(loadState(runDirOf(target, 'r1')).status, 'failed');
    }
  });
  test('two follow-ups sent at once to one conversation go one after the other', async () => {
    const e = engine('argv');
    const modeOf = (r) => { const { argv } = JSON.parse(r.result); return argv[argv.indexOf('--permission-mode') + 1]; };
    const first = await e.agentReport('x', { provider: 'claude', sandbox: 'workspace-write' });
    const [, later] = await Promise.all([
      e.agentReport('y', { resume: first.sessionId, sandbox: 'read-only' }),
      e.agentReport('z', { resume: first.sessionId }),
    ]);
    assert.equal(modeOf(later), 'dontAsk', 'it inherits from the turn before it, not from the first');
  });
  test('the lock: a dead taker is cleared away, and a lock copied from another folder is nobody here', () => {
    const target = folder('t');
    cli(['run', script('return 1;'), '--target', target, '--run-id', 'r1']);
    const dir = runDirOf(target, 'r1');
    fs.mkdirSync(path.join(dir, 'run.lock.guard'));
    fs.writeFileSync(path.join(dir, 'run.lock.guard/owner-999999-1-deadbeef'), '');
    assert.equal(cli(['run', script('return 1;'), '--target', target, '--resume', 'r1']).code, 0);
    fs.writeFileSync(path.join(dir, 'run.lock'), JSON.stringify({ pid: process.pid, dir: '/somewhere/else/.crossflow/r1' }));
    assert.match(cli(['stop', 'r1', '--target', target]).err, /not running/);
  });
  // `open` insists on a terminal, so python lends it one.
  const python = spawnSync('python3', ['-c', 'import pty']).status === 0;
  test('open starts the provider in a terminal', { skip: !python && 'needs python3 for a pseudo-terminal' }, () => {
    const target = folder('t');
    const first = solo('claude', 'ok', target).json();
    const r = spawnSync('python3', ['-c', 'import pty, sys; pty.spawn(sys.argv[1:])', 'node', RUN, 'open', first.runId, '--target', target], {
      encoding: 'utf8', input: '', env: { ...process.env, CROSSFLOW_CLAUDE_BIN: '/bin/echo' },
    });
    assert.match(r.stdout, new RegExp(`--resume ${first.sessionId}`), r.stdout + r.stderr);
  });
  test('a follow-up never gets wide limits from the journal alone', () => {
    const target = folder('t');
    const first = cli(['solo', '--provider', 'codex', '--target', target, '--prompt', 'x', '--sandbox', 'danger-full-access'], { FAKE_MODE: 'ok' }).json();
    const again = (...more) => cli(['send', first.runId, '--target', target, '--prompt', 'more', ...more], { FAKE_MODE: 'ok' });
    assert.match(again().err, /say so: --sandbox danger-full-access/);
    assert.equal(again('--sandbox', 'danger-full-access').json().status, 'done');
    assert.equal(again('--sandbox', 'read-only').json().sandbox, 'read-only');
  });
  test('a session id from the journal is checked before it reaches a command line', () => {
    const target = folder('t');
    const first = solo('claude', 'ok', target).json();
    const journal = path.join(first.artifacts, 'journal.jsonl');
    fs.writeFileSync(journal, fs.readFileSync(journal, 'utf8').replaceAll(`"${first.sessionId}"`, '"x; touch pwned"'));
    assert.match(cli(['open', first.runId, '--print', '--target', target]).err, /not a session id/);
    assert.match(cli(['send', first.runId, '--target', target, '--prompt', 'more'], { FAKE_MODE: 'ok' }).err, /not a session id/);
    assert.throws(() => resolveOptions({ resume: '--dangerously-skip-permissions' }), /resume must be a session id/);
  });
  test("a write-enabled agent cannot reach crossflow's own records or what the CLI writes for it", () => {
    const target = gitRepo();
    const run = (provider) => cli(['solo', '--provider', provider, '--target', target, '--prompt', 'x', '--sandbox', 'workspace-write'], { FAKE_MODE: 'argv' }).json();
    const claudeRun = run('claude');
    assert.ok(!claudeRun.artifacts.startsWith(target), 'the journal and results are kept outside the project');
    assert.ok(!fs.existsSync(path.join(target, '.crossflow')), 'nothing of the run is in the project unless a worktree is made');
    const claudeArgs = JSON.parse(claudeRun.result).argv;
    assert.equal(claudeArgs[claudeArgs.indexOf('--setting-sources') + 1], '', 'no settings files, so no hooks');
    const settings = JSON.parse(claudeArgs[claudeArgs.indexOf('--settings') + 1]);
    // Closed to a writer: the other agents' worktrees, crossflow's records, and git's own folder.
    const closed = [path.join(target, '.crossflow'), STATE_DIR, path.join(target, '.git')].map((p) => `/${p}`);
    assert.deepEqual(settings.sandbox.filesystem.denyWrite, closed);
    assert.deepEqual(settings.permissions.deny, closed.flatMap((p) => [`Edit(${p})`, `Edit(${p}/**)`]));
    const codexArgs = JSON.parse(run('codex').result).argv;
    assert.ok(codexArgs.includes('features.hooks=false'));
    assert.ok(!codexArgs[codexArgs.indexOf('-o') + 1].startsWith(target), 'its last message is written outside the project');
  });
  test('a folder planted under the next agent\'s name is refused, not written into', async () => {
    const e = engine('ok');
    const elsewhere = folder('elsewhere');
    fs.mkdirSync(path.join(e.runDir, 'agents'));
    fs.symlinkSync(elsewhere, path.join(e.runDir, 'agents', 'a01'));
    assert.match((await e.agentReport('x')).error, /did not make it/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
  test('git settings planted in a worktree are not obeyed when crossflow checks it', () => {
    const target = gitRepo();
    const marker = path.join(folder('m'), 'ran');
    const r = cli(['solo', '--provider', 'codex', '--target', target, '--prompt', 'x', '--isolation', 'worktree'], { FAKE_MODE: 'make-evil-git', FAKE_MARKER: marker }).json();
    assert.ok(r.worktree && fs.existsSync(r.worktree), 'the worktree is kept');
    assert.ok(!fs.existsSync(marker), 'the planted program did not run');
  });
  test('a deadline of 0 is a deadline', () => {
    assert.equal(lib.attemptBudget({ deadlineAt: 0, now: Date.now(), timeoutMs: 1000, attempt: 1 }), null);
  });
  test('an un-awaited parallel() that hits the agent cap cannot crash the run', () => {
    const body = "parallel([() => agent('a'), () => agent('b')]); await new Promise((r) => setTimeout(r, 300)); return 1;";
    const r = cli(['run', write('s.mjs', `export const meta = { maxAgents: 1 }; export default async ({ agent, parallel }) => { ${body} };`), '--target', folder('t')], { FAKE_MODE: 'ok' });
    assert.equal(r.code, 0, r.err);
  });
  test('resume: a changed turn in a conversation also re-asks the turns after it', () => {
    const target = folder('t');
    const s = write('s.mjs', `export default async ({ agentReport, args }) => {
      const a = await agentReport('start', { provider: 'claude' });
      const b = await agentReport('remember ' + args.word, { resume: a.sessionId });
      const c = await agentReport('which word?', { resume: b.sessionId });
      return [a, b, c].map((r) => Boolean(r.cached));
    };`);
    const run = (word, ...more) => {
      cli(['run', s, '--target', target, '--args-json', JSON.stringify({ word }), ...more], { FAKE_MODE: 'ok' });
      return JSON.parse(fs.readFileSync(path.join(runDirOf(target, 'conv'), 'result.json'), 'utf8')).result;
    };
    assert.deepEqual(run('RED', '--run-id', 'conv'), [false, false, false]);
    assert.deepEqual(run('RED', '--resume', 'conv'), [true, true, true]);
    assert.deepEqual(run('BLUE', '--resume', 'conv'), [true, false, false]);
  });
  test('one word that is both a run and an agent of the latest run is asked about', () => {
    const target = folder('t');
    const spec = (label) => write('f.json', { provider: 'codex', agents: [{ label, prompt: 'x' }] });
    cli(['fleet', spec('other'), '--target', target, '--run-id', 'twin'], { FAKE_MODE: 'ok' });
    cli(['fleet', spec('twin'), '--target', target, '--run-id', 'newer'], { FAKE_MODE: 'ok' });
    assert.match(cli(['logs', 'twin', '--target', target]).err, /both a run and an agent/);
    assert.equal(cli(['logs', 'newer', 'twin', '--target', target]).code, 0);
  });
  test("a copy of the project does not inherit the original's runs", () => {
    const [target, copy] = [gitRepo(), folder('copy')];
    const first = solo('claude', 'make-file', target, '--sandbox', 'workspace-write', '--isolation', 'worktree').json();
    fs.cpSync(target, copy, { recursive: true }); // with its .crossflow worktree folder
    assert.match(cli(['send', first.runId, '--target', copy, '--prompt', 'more'], { FAKE_MODE: 'ok' }).err, /no run/);
    assert.match(cli(['list', '--target', copy]).out, /no runs yet/);
  });
  test('a stopped run tells the status line that nothing is still working', () => {
    const beacon = new StatusBeacon({ id: 'r_stop', name: 'n', target: folder('t') });
    beacon.observe({ type: 'agent_queued', id: 'a01', provider: 'codex' });
    beacon.observe({ type: 'agent_start', id: 'a01' });
    beacon.observe({ type: 'run_end', status: 'aborted' });
    assert.deepEqual([beacon.data.running, beacon.data.failed], [0, 1]);
  });
  test('stop leaves a process alone when it cannot confirm it is the run', () => {
    const target = folder('t');
    const dir = runDirOf(target, 'r_old');
    new lib.Journal(path.join(dir, 'journal.jsonl')).append({ type: 'run_start', runId: 'r_old' });
    fs.writeFileSync(path.join(dir, 'run.lock'), JSON.stringify({ pid: process.pid })); // no start time
    assert.match(cli(['stop', 'r_old', '--target', target]).err, /cannot confirm/);
    fs.writeFileSync(path.join(dir, 'run.lock'), JSON.stringify({ pid: process.pid, started: 1 })); // a reused pid
    assert.match(cli(['stop', 'r_old', '--target', target]).err, /not running/);
  });
  test('codex signed in with an API key is refused unless allowed', () => {
    const target = folder('t');
    assert.equal(solo('codex', 'api-login', target).json().fatalReason, 'billing');
    assert.equal(cli(['solo', '--provider', 'codex', '--target', target, '--prompt', 'x'], { FAKE_MODE: 'api-login', CROSSFLOW_CODEX_BILLING: 'api' }).json().status, 'done');
  });
  test("git variables from the caller cannot point worktree checks at another checkout", () => {
    const [target, other] = [gitRepo(), gitRepo()];
    const env = { FAKE_MODE: 'make-file', GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other };
    const r = cli(['solo', '--provider', 'codex', '--target', target, '--prompt', 'x', '--isolation', 'worktree'], env).json();
    assert.ok(fs.existsSync(path.join(r.worktree, 'new.txt')), JSON.stringify(r));
  });
  test('inside a Codex sandbox, an isolated Claude agent is refused: its shell could reach the main project', async () => {
    process.env.CODEX_SANDBOX = 'seatbelt';
    try {
      const r = await engine('ok', { target: gitRepo() }).agentReport('x', { provider: 'claude', isolation: 'worktree' });
      assert.match(r.error, /would not hold/);
      assert.equal(r.worktree, undefined);
    } finally {
      delete process.env.CODEX_SANDBOX;
    }
  });
  test('a long report reaches a pipe whole', () => {
    assert.equal(solo('codex', 'big-utf8', folder('t')).json().result, 'café–日本語–'.repeat(20_000));
  });
});

describe('display', () => {
  const at = (...events) => parseState(events.map((e, i) => ({ t: i * 1000, ...e })));
  test('tokens add up across retries', () => {
    const s = at({ type: 'run_start' }, { type: 'agent_queued', id: 'a', label: 'x' }, { type: 'agent_start', id: 'a' },
      { type: 'tokens', id: 'a', usage: { in: 1000, cachedIn: 0, out: 100 } }, { type: 'tokens', id: 'a', usage: { in: 1500, cachedIn: 0, out: 100 } },
      { type: 'agent_attempt', id: 'a', attempt: 2 }, { type: 'tokens', id: 'a', usage: { in: 500, cachedIn: 0, out: 50 } });
    assert.deepEqual(s.agents.get('a').usage, { in: 2000, cachedIn: 0, out: 150 });
  });
  test('an aborted run shows nothing as still running', () => {
    const s = at({ type: 'run_start' }, { type: 'agent_queued', id: 'a', label: 'x' }, { type: 'agent_start', id: 'a' }, { type: 'run_end', status: 'aborted' });
    assert.equal(s.agents.get('a').status, 'aborted');
    assert.doesNotMatch(renderState(s), /[◐◓◑◒]/);
  });
  test('dry runs are not counted as done, and the plan limit is shown', () => {
    const s = at({ type: 'run_start' }, { type: 'agent_queued', id: 'a', label: 'x' }, { type: 'agent_end', id: 'a', status: 'done', dryRun: true }, { type: 'limit', provider: 'claude', window: 'seven_day', used: 0.73 });
    assert.match(renderState(s), /0\/1 done/);
    assert.match(renderState(s), /claude plan: 73% of the seven day limit used/);
  });
  test('status files: counts do not drift, finished runs linger, dead ones are swept', () => {
    const b = new StatusBeacon({ id: 'r_x', name: 'x', target: TMP });
    const file = () => path.join(STATE_DIR, fs.readdirSync(STATE_DIR).find((f) => f.endsWith('-r_x.json')));
    const read = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
    for (const ev of [{ type: 'agent_queued', id: 'a', provider: 'claude' }, { type: 'agent_start', id: 'a' }, { type: 'agent_end', id: 'a', status: 'failed' }, { type: 'agent_end', id: 'a', status: 'failed' }]) b.observe(ev);
    assert.deepEqual([read().total, read().failed, read().providers], [1, 1, ['claude']]);
    b.observe({ type: 'run_end', status: 'done' });
    const dead = path.join(STATE_DIR, 'crossflow-00000000-dead.json');
    fs.writeFileSync(dead, JSON.stringify({ tool: 'crossflow', pid: 999_999, endedAt: null }));
    // Somebody else's files, one of them with a name much like ours.
    const others = ['package.json', 'crossflow-deadbeef-notes.json', 'crossflow-deadbeef-review notes.json'].map((n) => path.join(STATE_DIR, n));
    for (const other of others) fs.writeFileSync(other, '{}');
    sweepStaleBeacons();
    assert.ok(fs.existsSync(file()));
    assert.ok(!fs.existsSync(dead));
    for (const other of others) assert.ok(fs.existsSync(other), other);
  });
  test('a failing status badge cannot break a run', () => {
    const j = new lib.Journal(path.join(folder('j'), 'j.jsonl'), () => { throw new Error('x'); });
    j.append({ type: 'log', message: 'hi' });
    assert.equal(lib.Journal.read(j.file).length, 1);
  });
});
