#!/usr/bin/env node
// run.mjs: the crossflow command line. `crossflow help` prints the usage text at the bottom.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRunContext, loadResumeCache, summarize } from './engine.mjs';
import { Journal, sha256, writeFileSafely } from './lib.mjs';
import { PROVIDERS, SESSION_ID, getProvider, resolveOptions } from './providers/index.mjs';
import { PARENT_SESSION_VARS, without } from './providers/shared.mjs';
import { fmtDur, fmtTokens, renderState, shortModel, stateAsJson, watchRun } from './render.mjs';
import {
  RUNS, SOLO_PREFIX, UsageError, allRuns, checkNewRunId, checkRunId, describeRun, findRun, hideFromGit, isRun, loadState, lockHolder, lockRun, removeRun, runDirOf, worktreesOf,
} from './runs.mjs';
import { killAll } from './spawn.mjs';
import { STATE_DIR, StatusBeacon, isAlive, sweepStaleBeacons } from './state.mjs';

const SELF = fileURLToPath(import.meta.url);
const EXIT = { done: 0, failed: 1, crashed: 1, aborted: 1, usage: 2, running: 3, someFailed: 4 };
const START_LIMIT_MS = 60_000;

const fail = (message) => { throw new UsageError(message); };
const print = (text) => process.stdout.write(`${text}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quoted = (s) => (/^[\w./:@-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// Exits once everything printed has really been handed over: process.exit() alone cuts off a long
// report after the first 64 KB when stdout is a pipe.
function exitWhenWritten(code) {
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
  return new Promise(() => {});
}

// --- arguments ---------------------------------------------------------------

const BOOLEANS = new Set(['dry-run', 'json', 'detach', 'follow', 'print', 'yes']);
const RUN_FLAGS = ['target', 'resume', 'run-id', 'dry-run', 'max-concurrent', 'max-tokens', 'provider', 'detach'];
const AGENT_FLAGS = ['target', 'provider', 'prompt', 'prompt-file', 'label', 'model', 'effort', 'sandbox', 'tools', 'schema-file', 'timeout-ms', 'retries', 'deadline-ms'];
// How many bare words each command takes. `clean review --yes` must not ignore "review" and then
// clean everything.
const WORDS = { run: 1, fleet: 1, solo: 0, send: 2, open: 2, logs: 2, status: 1, watch: 1, wait: 1, stop: 1, list: 0, clean: 0 };
const FLAGS = {
  run: [...RUN_FLAGS, 'args-json'],
  fleet: RUN_FLAGS,
  solo: [...AGENT_FLAGS, 'isolation'],
  send: AGENT_FLAGS.filter((f) => f !== 'provider'),
  open: ['target', 'print'],
  logs: ['target', 'follow'],
  status: ['target', 'json'],
  watch: ['target'],
  wait: ['target', 'timeout-ms'],
  stop: ['target'],
  list: ['target', 'json'],
  clean: ['target', 'older-than-days', 'yes'],
};

function parseArgs(command, argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) {
      positional.push(argv[i]);
      continue;
    }
    const name = argv[i].slice(2);
    // A misspelt flag used to be dropped in silence, so `--timeout 60` ran with the default.
    if (!FLAGS[command].includes(name)) fail(`${command} has no --${name} (it takes ${FLAGS[command].map((f) => `--${f}`).join(', ')})`);
    if (BOOLEANS.has(name)) flags[name] = true;
    else {
      const value = argv[i + 1];
      if (value === undefined || (value.startsWith('--') && name !== 'prompt')) fail(`--${name} requires a value`);
      flags[name] = value;
      i += 1;
    }
  }
  if (positional.length > WORDS[command]) fail(`${command} takes ${WORDS[command] || 'no'} name${WORDS[command] === 1 ? '' : 's'}, so "${positional[WORDS[command]]}" was not understood; see crossflow help`);
  return { flags, positional };
}

function numFlag(flags, name, min = 1) {
  if (flags[name] === undefined) return undefined;
  const value = Number(flags[name]);
  if (!Number.isInteger(value) || value < min) fail(`--${name} must be a whole number >= ${min} (got "${flags[name]}")`);
  return value;
}

function readJson(file, what) {
  if (!fs.existsSync(file)) fail(`no ${what} at ${file}`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return fail(`${what} is not valid JSON: ${err.message}`);
  }
}

function checked(options, label) {
  try {
    resolveOptions(options);
  } catch (err) {
    fail(label ? `"${label}": ${err.message}` : err.message);
  }
  return options;
}

function resolveTarget(flags) {
  let target = flags.target && path.resolve(flags.target);
  if (!target) {
    try {
      target = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      target = process.cwd();
    }
  }
  if (!fs.existsSync(target)) fail(`target does not exist: ${target}`);
  return target;
}

// An agent that starts its own fleet multiplies without anyone deciding it should.
function refuseNested() {
  if (Number(process.env.CROSSFLOW_DEPTH || 0) >= 1) {
    fail('this is already a crossflow agent; agents do the work themselves instead of starting more agents');
  }
}

// --- running -----------------------------------------------------------------

// Everything a run needs around its script: folder, lock, journal, badge, clean shutdown, result
// file. `body(context)` returns the run's result.
// A new run's folder is made in one step that fails if the name is taken, so two runs started
// together cannot share one, and a run never moves into a folder that holds somebody else's files
// (`clean` deletes whole run folders). Returns how to undo it if the run then fails to start.
function reserveRunFolder(runDir, runId) {
  fs.mkdirSync(path.dirname(runDir), { recursive: true });
  try {
    fs.mkdirSync(runDir);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (fs.existsSync(path.join(runDir, 'journal.jsonl'))) fail(`run "${runId}" already exists; continue it with --resume ${runId}`);
    fail(`${runDir} already exists and is not a run; pick another run id`);
  }
  return () => {
    // Only what a start can have put there. Folders go only if empty, so anything else stays.
    for (const name of ['run.log', 'run.lock']) fs.rmSync(path.join(runDir, name), { force: true });
    for (const dir of [path.join(runDir, 'agents'), runDir]) {
      try {
        fs.rmdirSync(dir);
      } catch {
        /* not empty, or never made */
      }
    }
  };
}

// A run can only be continued if the folder's journal says it is that run. A folder that merely
// holds a file called journal.jsonl is somebody else's, and must not be written into.
function requireRun(runDir, runId, target) {
  if (!fs.existsSync(path.join(runDir, 'journal.jsonl'))) fail(`cannot resume: no run "${runId}" for ${target}`);
  if (!isRun(runDir, runId)) fail(`cannot resume: ${runDir} is not a crossflow run called "${runId}"`);
}

async function execute({ target, runId, name, kind = 'run', resuming = false, startInfo = {}, contextOptions = {}, body }) {
  const runDir = runDirOf(target, runId);
  const journalFile = path.join(runDir, 'journal.jsonl');
  const resultFile = path.join(runDir, 'result.json');
  const worktreeRoot = worktreesOf(target, runId);
  // A detached start made the folder for us and says so.
  const handedOver = process.env.CROSSFLOW_RESERVED === runDir;
  let undo = () => {};
  if (resuming) requireRun(runDir, runId, target);
  else if (!handedOver) undo = reserveRunFolder(runDir, runId);

  let context;
  let journal;
  let beacon = null;
  let resumeCache;
  try {
    const unlock = lockRun(runDir);
    process.on('exit', unlock);
    // Again, now that nobody else can change it: `clean` may have removed the run a moment ago, and
    // then this would quietly start everything from nothing.
    if (resuming && !isRun(runDir, runId)) fail(`cannot resume: run "${runId}" was removed`);
    if (handedOver && fs.readdirSync(runDir).some((f) => !['run.log', 'run.lock', 'run.lock.guard'].includes(f))) fail(`${runDir} is not empty; pick another run id`);
    hideFromGit(target);
    fs.mkdirSync(path.join(runDir, 'agents'), { recursive: true });
    resumeCache = resuming ? loadResumeCache(runDir) : undefined;
    journal = new Journal(journalFile, (ev) => beacon?.observe(ev));
    try {
      context = createRunContext({ runDir, target, journal, resumeCache, worktreeRoot, protect: [path.join(target, RUNS), STATE_DIR], ...contextOptions });
    } catch (err) {
      fail(err.message);
    }
    // The earlier part's result steps aside before the new start is on record: if this part
    // crashes, nobody must take that result for this one's. If the start cannot be recorded at all,
    // it steps back.
    const earlier = path.join(runDir, 'result.previous.json');
    const retired = resuming && fs.existsSync(resultFile);
    if (retired) fs.renameSync(resultFile, earlier);
    try {
      journal.append({ type: 'run_start', runId, name, kind, target, pid: process.pid, token: process.env.CROSSFLOW_START_TOKEN, ...startInfo });
    } catch (err) {
      if (retired) fs.renameSync(earlier, resultFile);
      throw err;
    }
  } catch (err) {
    undo();
    throw err;
  }
  sweepStaleBeacons();
  beacon = new StatusBeacon({ id: runId, name, kind, target });
  if (resuming) journal.append({ type: 'log', message: `resume: ${resumeCache.size} finished agent(s) loaded` });

  let final = null;
  const save = (status, result, error) => {
    if (final) return final; // a late signal must not replace a finished result
    const totals = summarize(context.reports(), runDir, worktreeRoot);
    const record = { runId, name, status, finishedAt: new Date().toISOString(), error: error ?? null, ...totals };
    let text;
    try {
      text = JSON.stringify({ ...record, result: result ?? null }, null, 2);
    } catch (err) {
      status = 'failed';
      error = `the script's return value cannot be saved as JSON: ${err.message}`;
      text = JSON.stringify({ ...record, status, error, result: null }, null, 2);
    }
    // The file first, whole, and only then the ending: whoever waits for the ending reads the file.
    writeFileSafely(resultFile, text);
    final = { runDir, file: resultFile, status, error, totals, result };
    journal.append({ type: 'run_end', status, error: error ? String(error).slice(0, 500) : undefined });
    return final;
  };

  // Agents run in their own process groups, so they outlive us unless every way out ends them.
  process.on('exit', () => killAll('SIGKILL'));
  let stopping = false;
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      // First end the agents and whatever else is running, then write the ending: "stopped" must
      // mean nothing is still working, and the list of folders with unfinished work must be whole.
      await Promise.race([context.close(), sleep(8_000)]);
      const { status, totals } = save('aborted', null, `stopped by ${signal}`);
      if (status === 'aborted') {
        process.stderr.write(`\ncrossflow: stopped by ${signal}; agents ended. Continue with --resume ${runId}\n`);
        for (const w of totals.worktrees) process.stderr.write(`crossflow: unfinished work in ${w.worktree}\n`);
      }
      process.exit(code);
    });
  }

  let result;
  let error = null;
  let threw = false;
  try {
    result = await body(context);
  } catch (err) {
    threw = true; // a script can throw anything: '', null, 1n
    error = err?.stack ?? `the script threw ${typeof err === 'string' ? JSON.stringify(err) : String(err)}`;
  }
  if (stopping) return new Promise(() => {}); // the signal handler writes the ending and exits
  const forgotten = context.unfinished();
  await context.close();
  if (stopping) return new Promise(() => {});
  if (forgotten && !threw) error = `the script ended while ${forgotten} agent(s) were still working, so they were stopped; add the missing "await"`;
  return save(threw || forgotten ? 'failed' : 'done', result, error);
}

// Starts the same command again in the background and comes back once that process says, in the
// journal, that it has begun. A run that cannot start is reported here and now.
async function startDetached(command, rest, target, runId, resuming) {
  const runDir = runDirOf(target, runId);
  const journalFile = path.join(runDir, 'journal.jsonl');
  let undo = () => {};
  // Before the log is opened: opening it must never touch a folder that is not this run's.
  if (!resuming) undo = reserveRunFolder(runDir, runId);
  else requireRun(runDir, runId, target);
  const logFile = path.join(runDir, 'run.log');
  const logStart = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
  const out = fs.openSync(logFile, 'a');
  const args = rest.filter((a) => a !== '--detach');
  if (!resuming && !args.includes('--run-id')) args.push('--run-id', runId);
  // The child repeats this token in its first journal line. A process id would not do: the system
  // reuses them, and an earlier part of a resumed run may have had the same one.
  const token = randomBytes(8).toString('hex');
  const env = { ...process.env, CROSSFLOW_START_TOKEN: token, ...(resuming ? {} : { CROSSFLOW_RESERVED: runDir }) };
  let exited = false;
  let child;
  try {
    child = spawn(process.execPath, [SELF, command, ...args], { detached: true, stdio: ['ignore', out, out], env });
  } finally {
    fs.closeSync(out);
  }
  // 'error' instead of 'exit' when the system could not start it at all (out of processes, say).
  child.on('error', (err) => {
    fs.appendFileSync(logFile, `crossflow: could not start the run: ${err.message}\n`);
    exited = true;
  });
  child.on('exit', () => { exited = true; });
  const begun = () => Journal.read(journalFile).some((ev) => ev.type === 'run_start' && ev.token === token);
  const deadline = Date.now() + START_LIMIT_MS;
  while (!exited && !begun() && Date.now() < deadline) await sleep(100);
  if (!begun()) {
    if (!exited && child.pid) child.kill('SIGKILL'); // or it would start later, after we said it did not
    process.stderr.write(fs.readFileSync(logFile).subarray(logStart).toString('utf8').slice(-2000));
    undo();
    fail('the run did not start');
  }
  child.unref();
  print(JSON.stringify({ runId, pid: child.pid, runDir, next: `crossflow wait ${runId} --target ${quoted(target)}` }));
}

async function runScript(command, { flags, positional }, rest) {
  refuseNested();
  const target = resolveTarget(flags);
  const file = positional[0] && path.resolve(positional[0]);
  if (!file || !fs.existsSync(file)) fail(`${command} needs a path to ${command === 'fleet' ? 'a fleet file (.json)' : 'a run script (.mjs)'}`);
  if (flags.provider) checked({ provider: flags.provider });
  const resuming = flags.resume !== undefined;
  const runId = resuming ? checkRunId(flags.resume) : checkNewRunId(flags['run-id'] ?? `r_${randomBytes(3).toString('hex')}`);
  // Before loading the script: whatever it does while loading must happen once, not twice.
  if (flags.detach) return startDetached(command, rest, target, runId, resuming);

  let meta;
  let body;
  let args;
  if (command === 'fleet') ({ meta, body } = loadFleet(file, flags.provider));
  else {
    if (flags['args-json'] !== undefined) {
      try {
        args = JSON.parse(flags['args-json']);
      } catch {
        fail('--args-json is not valid JSON');
      }
    }
    let script;
    try {
      script = await import(pathToFileURL(file).href);
    } catch (err) {
      fail(`could not load the script: ${err.message}`);
    }
    if (typeof script.default !== 'function') fail('the script must export a default async function');
    meta = script.meta ?? {};
    body = ({ script: api }) => script.default(api);
  }

  const scriptHash = sha256(fs.readFileSync(file));
  const earlier = resuming ? Journal.read(path.join(runDirOf(target, runId), 'journal.jsonl')).filter((ev) => ev.type === 'run_start').pop() : null;
  const changed = Boolean(earlier?.scriptHash) && earlier.scriptHash !== scriptHash;
  print(`crossflow run ${runId}\n  watch: crossflow watch ${runId} --target ${quoted(target)}`);
  const { status, error, totals, file: resultFile } = await execute({
    target, runId, resuming,
    name: meta.name ?? path.basename(file).replace(/\.\w+$/, ''),
    startInfo: { script: file, scriptHash, dryRun: Boolean(flags['dry-run']) },
    contextOptions: {
      meta, args, dryRun: Boolean(flags['dry-run']), defaultProvider: flags.provider,
      maxConcurrent: numFlag(flags, 'max-concurrent'), maxTokens: numFlag(flags, 'max-tokens'),
    },
    body: (context) => {
      if (changed) {
        // The cache goes by each agent's own prompt and options, not by order, because pipelines
        // interleave. So an unchanged read replays even if a new step changes what it would read.
        const warning = 'the script changed since this run; agents whose prompt did not change keep their earlier answers. Start a fresh run if a new step changes what they read';
        context.script.log(`warning: ${warning}`);
        process.stderr.write(`crossflow: warning: ${warning}\n`);
      }
      return body(context);
    },
  });
  print(`\nrun ${runId} ${status}\n  result: ${resultFile}`);
  for (const [provider, t] of Object.entries(totals.byProvider)) {
    print(`  ${provider}: ${t.agents - t.failed}/${t.agents} agents done, ${fmtTokens(t.in)} in (${fmtTokens(t.cachedIn)} cached), ${fmtTokens(t.out)} out${t.costUsd != null ? `, worth $${t.costUsd.toFixed(2)} at API prices` : ''}`);
  }
  if (totals.dryRunAgents) print(`  dry run: ${totals.dryRunAgents} agent(s) would have started`);
  for (const f of totals.failures) print(`  failed: ${f.id} ${f.label}: ${f.error}`);
  for (const w of totals.worktrees) print(`  changes to collect: ${w.worktree} (${w.label})`);
  if (error) process.stderr.write(`${error}\n`);
  return exitWhenWritten(status === 'done' && totals.failures.length ? EXIT.someFailed : EXIT[status]);
}

// A fleet file is the no-script way to run agents side by side:
//   { "name", "provider"?, "maxConcurrent"?, "maxTokens"?, "agents": [{ "label", "prompt" | "promptFile", "schemaFile"?, ...agent options }] }
const FLEET_CAP = 30;
function loadFleet(file, flagProvider) {
  const spec = readJson(file, 'fleet file');
  const here = (p) => path.resolve(path.dirname(file), p);
  if (!Array.isArray(spec?.agents) || !spec.agents.length) fail('the fleet file needs a non-empty "agents" list');
  if (spec.agents.length > FLEET_CAP) fail(`a fleet takes at most ${FLEET_CAP} agents (got ${spec.agents.length}); split it, or write a run script that states its own meta.maxAgents`);
  // Every entry is checked before the first one starts.
  const jobs = spec.agents.map((entry, i) => {
    const { prompt: inline, promptFile, schemaFile, ...opts } = entry ?? {};
    const label = opts.label ?? `agent ${i + 1}`;
    const provider = opts.provider ?? flagProvider ?? spec.provider;
    if (!provider) fail(`"${label}" names no provider; add "provider": one of ${Object.keys(PROVIDERS).join(', ')}`);
    if (Boolean(inline) === Boolean(promptFile)) fail(`"${label}" needs either "prompt" or "promptFile"`);
    if (promptFile && !fs.existsSync(here(promptFile))) fail(`"${label}": no prompt file at ${here(promptFile)}`);
    const prompt = promptFile ? fs.readFileSync(here(promptFile), 'utf8') : inline;
    if (typeof prompt !== 'string' || !prompt.trim()) fail(`"${label}": its prompt is empty or not text`);
    const schema = schemaFile ? readJson(here(schemaFile), 'schema file') : opts.schema;
    // `?? 'read-only'` last, so an explicit null cannot widen it.
    return { prompt, options: checked({ ...opts, label, provider, schema, sandbox: opts.sandbox ?? 'read-only' }, label) };
  });
  return {
    meta: { name: spec.name, maxConcurrent: spec.maxConcurrent, maxTokens: spec.maxTokens },
    body: async ({ script }) => {
      const reports = await Promise.all(jobs.map((job) => script.agentReport(job.prompt, job.options)));
      return reports.map(({ id, label, provider, status, result, error, sessionId, worktree, dryRun }) => ({ id, label, provider, status, result, error, sessionId, worktree, dryRun }));
    },
  };
}

// One agent, one JSON report on stdout. A helper agent in Claude's or Codex's own interface can wrap
// exactly one of these, which is how a crossflow agent gets a row in that interface.
async function oneAgent({ flags, target, provider, extra = {}, startInfo = {} }) {
  refuseNested();
  let prompt = flags.prompt;
  if (flags['prompt-file']) {
    if (prompt) fail('give --prompt or --prompt-file, not both');
    const file = flags['prompt-file'] === '-' ? 0 : path.resolve(flags['prompt-file']);
    if (file !== 0 && !fs.existsSync(file)) fail(`no prompt file at ${file}`);
    prompt = fs.readFileSync(file, 'utf8');
  }
  if (!prompt?.trim()) fail('needs --prompt or --prompt-file');
  const deadline = numFlag(flags, 'deadline-ms', 1000);
  const label = flags.label ?? 'solo';
  const options = checked({
    provider, label,
    sandbox: flags.sandbox ?? 'read-only',
    timeoutMs: numFlag(flags, 'timeout-ms', 1000) ?? 8 * 60_000,
    retries: numFlag(flags, 'retries', 0) ?? 1,
    model: flags.model, effort: flags.effort, tools: flags.tools, isolation: flags.isolation,
    ...(flags['schema-file'] ? { schema: readJson(path.resolve(flags['schema-file']), 'schema file') } : {}),
    ...extra,
    deadlineAt: deadline && Date.now() + deadline,
  });
  const runId = `${SOLO_PREFIX}${label.replace(/[^\w.-]+/g, '_').slice(0, 40)}-${randomBytes(3).toString('hex')}`;
  const done = await execute({ target, runId, name: label, kind: 'solo', startInfo, body: ({ script }) => script.agentReport(prompt, options) });
  const report = done.result ?? { status: 'failed', label, error: done.error };
  print(JSON.stringify({ ...report, runId, artifacts: done.runDir }, null, 2));
  return exitWhenWritten(report.status === 'done' ? EXIT.done : EXIT.failed);
}

// --- working with finished and running agents --------------------------------

function agentFor({ flags, positional }) {
  const target = resolveTarget(flags);
  let [runRef, ref] = positional;
  const named = (list, word) => list.filter((a) => a.id === word || a.label === word);
  if (runRef && !ref && runRef !== 'latest') {
    // One word: a run, or an agent of the latest run (`logs a01`). If it could be either, ask.
    const isRun = allRuns(target).some((r) => r.id === runRef);
    const latest = allRuns(target).length ? findRun(target) : null;
    const isAgent = latest && latest.id !== runRef && named([...loadState(latest.dir).agents.values()], runRef).length > 0;
    if (isRun && isAgent) fail(`"${runRef}" is both a run and an agent of run ${latest.id}; say which: "${runRef} AGENT" or "${latest.id} ${runRef}"`);
    if (!isRun) [runRef, ref] = ['latest', runRef];
  }
  const run = findRun(target, runRef);
  const agents = [...loadState(run.dir).agents.values()];
  const matches = ref ? named(agents, ref) : agents;
  if (matches.length !== 1) {
    fail(`${ref ? `"${ref}" matches ${matches.length} agents` : 'name an agent'} in run ${run.id}. Agents: ${agents.map((a) => `${a.id} (${a.label})`).join(', ')}`);
  }
  return { target, run, agent: matches[0] };
}

function requireSession(agent, target) {
  if (!agent.sessionId) fail(`${agent.id} (${agent.label}) never got a session, so there is nothing to continue`);
  if (typeof agent.sessionId !== 'string' || !SESSION_ID.test(agent.sessionId)) fail(`the session recorded for ${agent.id} is not a session id, so it was not used`);
  if (!agent.cwd || !fs.existsSync(agent.cwd)) fail(`the folder ${agent.id} worked in is gone (${agent.cwd}), so its session cannot be continued`);
  // A project copied with its run folders still names the folders of the original. Continuing
  // there would change a checkout nobody pointed at.
  const outside = path.relative(fs.realpathSync(target), fs.realpathSync(agent.cwd));
  if (outside === '..' || outside.startsWith(`..${path.sep}`) || path.isAbsolute(outside)) fail(`${agent.id} worked in ${agent.cwd}, which is not inside ${target}; this run was made in another copy of the project`);
}

function sendCommand(parsed) {
  const { target, run, agent } = agentFor(parsed);
  if (agent.status === 'running' || agent.status === 'queued') fail(`${agent.id} (${agent.label}) is still working; wait for it, then send`);
  requireSession(agent, target);
  // The agent's own limits, unless this command names others. They are read from the run's journal,
  // which sits in the project where a write-enabled agent could have changed it. So the journal may
  // keep a follow-up narrow, but it may never be what makes one wide: that takes a flag.
  for (const [flag, wide] of [['sandbox', ['danger-full-access', 'bypass']], ['tools', ['all']]]) {
    if (wide.includes(agent[flag]) && !parsed.flags[flag]) {
      fail(`${agent.id} (${agent.label}) is recorded as having run with ${flag} ${agent[flag]}; to continue it like that, say so: --${flag} ${agent[flag]}`);
    }
  }
  const kept = Object.fromEntries(['label', 'model', 'effort', 'sandbox', 'tools'].map((k) => [k, parsed.flags[k] ?? agent[k] ?? undefined]));
  return oneAgent({
    target, provider: agent.provider, flags: { ...parsed.flags, ...kept },
    extra: { resume: agent.sessionId, cd: agent.cwd },
    startInfo: { continues: `${run.id}/${agent.id}` },
  });
}

async function openCommand(parsed) {
  const { target, run, agent } = agentFor(parsed);
  if (agent.status === 'running') fail(`${agent.id} (${agent.label}) is still working; follow it with: crossflow logs ${run.id} ${agent.id} --follow`);
  requireSession(agent, target);
  const provider = PROVIDERS[agent.provider];
  const args = provider.openArgs(agent.sessionId);
  if (parsed.flags.print) {
    print(`cd ${quoted(agent.cwd)} && ${[provider.name, ...args].map(quoted).join(' ')}`);
    return;
  }
  if (!process.stdin.isTTY) fail('open needs a terminal; use --print to get the command instead');
  const child = spawn(await provider.resolveBin(), args, { cwd: agent.cwd, stdio: 'inherit', env: without(process.env, PARENT_SESSION_VARS) });
  child.on('error', (err) => {
    process.stderr.write(`crossflow: could not start ${provider.name}: ${err.message}\n`);
    process.exit(EXIT.failed);
  });
  child.on('exit', (code) => process.exit(code ?? 1));
}

async function logsCommand(parsed) {
  const { run, agent } = agentFor(parsed);
  const file = path.join(run.dir, 'agents', agent.sourceId, 'events.jsonl');
  const provider = getProvider(agent.provider);
  print(`${agent.id} ${agent.label} · ${shortModel(agent)} · ${agent.status}`);
  let offset = 0;
  let rest = Buffer.alloc(0);
  for (;;) {
    const running = ['running', 'queued'].includes(loadState(run.dir).agents.get(agent.id)?.status);
    if (fs.existsSync(file)) {
      const fd = fs.openSync(file, 'r');
      const chunk = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - offset));
      offset += fs.readSync(fd, chunk, 0, chunk.length, offset);
      fs.closeSync(fd);
      rest = Buffer.concat([rest, chunk]);
      const end = rest.lastIndexOf(10) + 1; // whole lines only
      for (const line of rest.subarray(0, end).toString('utf8').split('\n')) {
        let text = null;
        try {
          text = line && provider.describe(JSON.parse(line));
        } catch {
          /* not an event */
        }
        if (text) print(text);
      }
      rest = rest.subarray(end);
    }
    if (!parsed.flags.follow || !running) return;
    await sleep(500);
  }
}

async function waitCommand({ flags, positional }) {
  const run = findRun(resolveTarget(flags), positional[0]);
  const until = Date.now() + (numFlag(flags, 'timeout-ms', 0) ?? Infinity);
  let state = loadState(run.dir);
  while (state.status === 'running' && Date.now() < until) {
    await sleep(500);
    state = loadState(run.dir);
  }
  print(renderState(state));
  const result = path.join(run.dir, 'result.json');
  if (state.status !== 'running' && fs.existsSync(result)) print(`result: ${result}`);
  const someFailed = state.status === 'done' && [...state.agents.values()].some((a) => a.status !== 'done');
  process.exitCode = someFailed ? EXIT.someFailed : EXIT[state.status];
}

async function stopCommand({ flags, positional }) {
  if (!positional[0]) fail('stop needs a run id');
  const run = findRun(resolveTarget(flags), positional[0]);
  const holder = lockHolder(run.dir);
  if (!holder || holder.purpose !== 'run') fail(`run "${run.id}" is not running`); // a tidy-up holds the lock too, briefly
  if (!holder.certain) fail(`cannot confirm that process ${holder.pid} is still run "${run.id}", so it was left alone`);
  process.kill(holder.pid, 'SIGTERM');
  for (let i = 0; i < 100 && isAlive(holder.pid); i += 1) await sleep(100);
  print(isAlive(holder.pid) ? `run ${run.id} was told to stop but is still ending` : `run ${run.id} stopped`);
}

function listCommand({ flags }) {
  const runs = allRuns(resolveTarget(flags)).map(describeRun);
  if (flags.json) {
    print(JSON.stringify(runs, null, 2));
    return;
  }
  if (!runs.length) print('no runs yet');
  for (const r of runs) {
    const left = r.worktrees.length ? `  (${r.worktrees.length} worktree${r.worktrees.length > 1 ? 's' : ''} to collect)` : '';
    print(`${r.status.padEnd(8)} ${r.id.padEnd(30)} ${`${r.done}/${r.total}`.padStart(6)}  ${r.providers.join('+').padEnd(13)} ${fmtDur(r.ageMs).padStart(9)} ago  ${r.name}${left}`);
  }
}

function cleanCommand({ flags }) {
  const days = numFlag(flags, 'older-than-days', 0) ?? 14;
  const old = allRuns(resolveTarget(flags)).map((run) => ({ run, ...describeRun(run) })).filter((r) => r.status !== 'running' && r.ageMs >= days * 86_400_000);
  // A kept worktree holds an agent's uncollected changes, so its run is never removed.
  for (const r of old.filter((o) => o.worktrees.length)) print(`kept ${r.id}: changes to collect in ${r.worktrees.join(', ')}`);
  // Only folders whose journal says they are that run are removed. Anything else is somebody's files.
  for (const r of old.filter((o) => !o.ours && !o.worktrees.length)) print(`kept ${r.id}: not recognised as a crossflow run`);
  const free = old.filter((r) => r.ours && !r.worktrees.length);
  for (const r of free) print(!flags.yes ? `would remove ${r.id}` : removeRun(r.run) ? `removed ${r.id}` : `kept ${r.id}: it is in use again`);
  if (free.length && !flags.yes) print('nothing removed yet; add --yes to remove these');
  if (!old.length) print(`no finished runs older than ${days} days`);
}

// --- dispatch ----------------------------------------------------------------

const USAGE = `crossflow: run Claude, Codex and Gemini (Antigravity) agents side by side, from any of them

Start
  crossflow solo  --provider claude|codex|agy --prompt TEXT | --prompt-file FILE   one agent, JSON on stdout
  crossflow fleet FILE.json                                                     several agents at once
  crossflow run   SCRIPT.mjs [--args-json JSON]                                 a scripted, multi-step run
Follow
  crossflow list | status [RUN] | watch [RUN] | wait [RUN] [--timeout-ms N]
  crossflow logs [RUN] [AGENT] [--follow]          what one agent is doing
  crossflow stop RUN
Continue
  crossflow send [RUN] AGENT --prompt TEXT         give a finished agent a follow-up
  crossflow open [RUN] AGENT [--print]             reopen it as a normal interactive chat
  crossflow clean [--older-than-days N] [--yes]    remove old run folders

RUN defaults to the latest run. AGENT is an id (a01) or a label.
Every command takes --target DIR (default: this git repo).
run, fleet:  --detach  --resume RUN  --run-id ID  --dry-run  --max-concurrent N  --max-tokens N  --provider P
solo, send:  --model  --effort  --sandbox read-only|workspace-write|danger-full-access
             --tools lean|all  --schema-file  --timeout-ms  --retries  --deadline-ms  --label
solo only:   --isolation worktree
Exit codes:  0 done   1 failed   2 bad usage   3 still running (wait)   4 done, but some agents failed
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command) || rest.includes('--help')) return print(`${USAGE}\nInstalled in ${path.dirname(SELF)}`);
  if (!Object.hasOwn(FLAGS, command)) fail(`unknown command "${command}"; see crossflow help`);
  const parsed = parseArgs(command, rest);
  const { flags, positional } = parsed;
  switch (command) {
    case 'run':
    case 'fleet': return runScript(command, parsed, rest);
    case 'solo':
      // This tool was codex-flow until 2026-12; a call through that old path still means Codex.
      if (process.argv[1].includes('/codex-flow/')) flags.provider ??= 'codex';
      if (!flags.provider) fail(`solo needs --provider (${Object.keys(PROVIDERS).join(', ')})`);
      return oneAgent({ flags, target: resolveTarget(flags), provider: flags.provider });
    case 'send': return sendCommand(parsed);
    case 'open': return openCommand(parsed);
    case 'logs': return logsCommand(parsed);
    case 'wait': return waitCommand(parsed);
    case 'stop': return stopCommand(parsed);
    case 'list': return listCommand(parsed);
    case 'clean': return cleanCommand(parsed);
    default: {
      const { dir } = findRun(resolveTarget(flags), positional[0]);
      if (command === 'watch') return watchRun(() => loadState(dir));
      const state = loadState(dir);
      return print(flags.json ? JSON.stringify(stateAsJson(state), null, 2) : renderState(state));
    }
  }
}

main().catch((err) => {
  const usage = err instanceof UsageError;
  process.stderr.write(`crossflow: ${usage ? err.message : err?.stack ?? err}\n`);
  exitWhenWritten(usage ? EXIT.usage : EXIT.failed);
});
