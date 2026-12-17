// engine.mjs: runs agents. Gives a run script agent/parallel/pipeline/phase/log over any provider,
// with concurrency limits, a token budget, retries, worktrees and a resume cache.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal, Semaphore, attemptBudget, billable, sha256, stableStringify, validateAgainstSchema, writeFileSafely } from './lib.mjs';
import { PROVIDERS, resolveOptions } from './providers/index.mjs';
import { PROVIDER_DOWN, ProviderError, classifyFailure } from './providers/shared.mjs';
import { addWorktree, hasUncommittedChanges, killAll, removeWorktreeIfClean, runOnce } from './spawn.mjs';
import { STATE_DIR, privateFolder } from './state.mjs';

export const DEFAULTS = {
  provider: 'codex',
  timeoutMs: 20 * 60_000,
  retries: 2, // = 3 attempts
  maxAgents: 50,
  maxConcurrent: Math.min(8, Math.max(1, os.cpus().length - 2)),
};

export const PREAMBLE = `You are a crossflow subagent. Your final message is consumed as a raw return value by an orchestrating program, not read by a human: return exactly the data asked for, with no preamble or commentary. Never run \`git commit\`, \`git add\`, or \`git push\`; leave every change in the working tree. Do the work yourself: never start other agents or run crossflow, codex or claude.

---

`;

// Thrown when a run hits a limit it set for itself. parallel() and pipeline() pass these on
// instead of turning them into null, so the run stops instead of quietly returning nothing.
export class RunLimitError extends Error {}

// A folder crossflow made for one agent: .crossflow/<run>/wt/<agent>, or anything below it.
export const inKeptWorktree = (dir) => /[/\\]\.crossflow[/\\][^/\\]+[/\\]wt[/\\][^/\\]+/.test(String(dir ?? ''));

// One attempt's outcome → { ok: true, result } or { ok: false, error, fatalReason, transient }.
export function evaluateAttempt(r, { provider, schema, timeoutMs, outFile }) {
  const fail = (error, fatalReason = null, transient = false) => ({ ok: false, error, fatalReason, transient });
  if (r.stopReason) return fail(r.errorText, r.stopReason);
  if (r.timedOut) return fail(`timed out after ${Math.round(timeoutMs / 1000)}s`);
  if (r.settledBy === 'spawn-error') return fail(r.errorText, r.errorCode === 'ENOENT' || r.errorCode === 'EACCES' ? 'missing-binary' : null, true);
  if (r.exitCode !== 0 || r.isError) {
    const error = r.errorText ?? `${provider.name} exited ${r.exitCode}`;
    return fail(error, provider.classify ? provider.classify(r) : classifyFailure(error), true);
  }
  if (!r.finished) return fail(`${provider.name} ended before finishing its turn`, null, true);
  let text = null;
  if (outFile && fs.existsSync(outFile)) text = fs.readFileSync(outFile, 'utf8').trim();
  text = text || (r.lastMessage ?? '').trim();
  if (!text) return fail('agent produced no final message');
  if (!schema) return { ok: true, result: text };
  let result;
  try {
    result = provider.structured ? provider.structured(text, schema) : JSON.parse(text);
  } catch {
    return fail('final message was not valid JSON despite the schema');
  }
  const problem = validateAgainstSchema(result, schema);
  return problem ? fail(`schema mismatch: ${problem}`) : { ok: true, result };
}

// A saved answer is only worth replaying while the folder it worked in exists: the work itself is
// there, whether the agent made that worktree or was a follow-up into it.
const stillThere = (saved) => [saved.worktree, saved.cwd].every((dir) => !dir || fs.existsSync(dir));

// What an earlier part of this run left: finished agents by prompt-and-options hash, and the
// highest agent id ever given out. Ids come from the journal as well as the folders, because an
// agent replayed from the cache has an id but no folder, and an id must never mean two agents.
export function loadResumeCache(runDir) {
  const cache = new Map();
  const agentsDir = path.join(runDir, 'agents');
  const folders = fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : [];
  const ids = [...folders, ...Journal.read(path.join(runDir, 'journal.jsonl')).map((ev) => (ev.type === 'agent_queued' ? ev.id : ''))];
  const priorSeq = ids.reduce((max, id) => Math.max(max, Number(/^a(\d+)$/.exec(id)?.[1] ?? 0)), 0);
  for (const entry of folders) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(agentsDir, entry, 'result.json'), 'utf8'));
      if (!saved.hash || !stillThere(saved)) continue;
      cache.set(saved.hash, [...(cache.get(saved.hash) ?? []), saved]);
    } catch {
      /* no result, or a damaged one: run it again */
    }
  }
  return { cache, priorSeq, size: [...cache.values()].flat().length };
}

const positive = (value, name) => {
  if (value === undefined || value === null) return null;
  // NaN slips through a plain default: a semaphore of NaN never opens and the run hangs.
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer (got ${JSON.stringify(value)})`);
  return value;
};
const addUsage = (a, b) => (a && b ? { in: a.in + b.in, cachedIn: a.cachedIn + b.cachedIn, out: a.out + b.out } : a ?? b ?? null);
const given = (options) => Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== null));
const textOf = (err) => err?.message ?? String(err);
// A promise a script may never await must not take the process down when it rejects.
const observed = (promise) => {
  promise.catch(() => {});
  return promise;
};

// runDir holds the run's records and is not a place agents can write. worktreeRoot is where this
// run's worktrees go (in the project). protect lists folders a write-enabled agent that is not in a
// worktree of its own must still not write to: the other agents' worktrees.
export function createRunContext({
  runDir, target, meta = {}, args, journal, resumeCache, dryRun = false, maxConcurrent, maxTokens, defaultProvider,
  worktreeRoot = path.join(runDir, 'wt'), protect = [],
}) {
  const askedConcurrency = positive(maxConcurrent, '--max-concurrent') ?? positive(meta.maxConcurrent, 'meta.maxConcurrent');
  const overall = new Semaphore(askedConcurrency ?? DEFAULTS.maxConcurrent);
  const perProvider = Object.fromEntries(Object.values(PROVIDERS).map((p) => [p.name, new Semaphore(askedConcurrency ?? p.maxConcurrent)]));
  const maxAgents = positive(meta.maxAgents, 'meta.maxAgents') ?? DEFAULTS.maxAgents;
  const tokenLimit = positive(maxTokens, '--max-tokens') ?? positive(meta.maxTokens, 'meta.maxTokens');
  const fallbackProvider = defaultProvider ?? meta.provider ?? DEFAULTS.provider;
  resolveOptions({}, fallbackProvider); // an unknown default fails now, not inside the first agent
  // Part of every agent's identity: a run folder copied to another checkout must not replay there.
  const home = fs.realpathSync(target);

  const cache = resumeCache?.cache ?? new Map();
  const bins = new Map(); // provider name → promise of its command
  const down = new Map(); // provider name → why nothing more is launched on it
  const reports = []; // ours alone: scripts get copies
  const sessions = new Map(); // session id → the limits, folder and identity of its latest turn
  const turns = new Map(); // session id → the promise of its latest follow-up
  const open = new Map(); // id → what is known so far about an agent that has not finished
  const pending = new Set(); // their promises
  let seq = resumeCache?.priorSeq ?? 0;
  let issued = 0;
  let spent = 0;
  let currentPhase = null;
  let warnedDirty = false;
  let closed = false;
  let announceClose;
  const closing = new Promise((resolve) => { announceClose = resolve; });

  const log = (message) => journal.append({ type: 'log', message: String(message) });
  const phase = (title) => {
    currentPhase = title;
    journal.append({ type: 'phase', title });
  };
  const budget = { total: tokenLimit, spent: () => spent, remaining: () => (tokenLimit ? Math.max(0, tokenLimit - spent) : Infinity) };
  const limitHit = (message) => {
    log(message);
    throw new RunLimitError(message);
  };

  // Why nothing may be launched on this provider right now. Asked before an agent sets up and again
  // right before every attempt, because another agent can end the run, use up the budget or find
  // the plan exhausted while this one waits.
  const blocked = (provider) => {
    if (closed) return new ProviderError('stopped', 'not started: the run ended first');
    if (down.has(provider.name)) return new ProviderError('skipped', `not started: ${provider.title} is unavailable (${down.get(provider.name)})`);
    if (tokenLimit && spent >= tokenLimit) return new ProviderError('budget', `not started: token budget used up (${spent} of ${tokenLimit})`);
    return null;
  };
  const binOf = (provider) => {
    if (!bins.has(provider.name)) bins.set(provider.name, observed(Promise.resolve().then(() => provider.resolveBin())));
    return bins.get(provider.name);
  };

  async function runAgent(prompt, options) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('agent() needs a non-empty string prompt');
    // A copy, so a script that reuses and changes one options object cannot change this agent. null
    // counts as not given: it must never replace a careful default with a wider one.
    const opts = given(structuredClone(options));
    if (!opts.resume) return runTurn(prompt, opts);
    // Turns of one conversation go one after the other, even when a script sends two at once: each
    // inherits its limits from the turn before it, which must have finished to be known.
    const before = turns.get(opts.resume) ?? Promise.resolve();
    const mine = before.then(() => runTurn(prompt, opts));
    turns.set(opts.resume, mine.catch(() => {}));
    return mine;
  }

  async function runTurn(prompt, asked) {
    let opts = asked;
    let after = null;
    if (opts.resume) {
      // A continued agent keeps the limits of the turn it continues. Unknown session: the tightest.
      const earlier = sessions.get(opts.resume);
      const { provider, sandbox, tools, effort, model, cwd } = earlier ?? { sandbox: 'read-only' };
      opts = { ...given({ provider, sandbox, tools, effort, model, cd: cwd }), ...opts };
      after = earlier?.hash ?? null;
    }
    const choice = resolveOptions(opts, fallbackProvider);
    const { provider } = choice;
    if (closed) throw blocked(provider);
    issued += 1;
    if (issued > maxAgents) limitHit(`agent cap reached (${maxAgents}); raise meta.maxAgents if a run this large is intended`);

    const fullPrompt = PREAMBLE + prompt;
    // `after` ties a follow-up to the conversation so far: if an earlier turn of the session ran
    // again with other words, the saved answers to the later turns no longer apply.
    const hash = sha256(`${fullPrompt} ${stableStringify({ ...choice, provider: provider.name, schema: opts.schema, cd: opts.cd, home, after })}`);
    seq += 1;
    const id = `a${String(seq).padStart(2, '0')}`;
    const label = opts.label ?? prompt.replace(/\s+/g, ' ').trim().slice(0, 48);
    const base = { id, label, provider: provider.name, model: choice.model, effort: choice.effort, sandbox: choice.sandbox, tools: choice.tools };
    journal.append({ type: 'agent_queued', ...base, phase: opts.phase ?? currentPhase });

    const settle = (outcome) => {
      const report = { ...base, ...outcome };
      open.delete(id);
      reports.push(report);
      if (report.sessionId) {
        const { sandbox, tools, effort, model, cwd } = report;
        sessions.set(report.sessionId, { provider: provider.name, sandbox, tools, effort, model, cwd, hash });
      }
      const { result, ...rest } = report;
      const preview = typeof result === 'string' ? result : JSON.stringify(result ?? null);
      journal.append({ type: 'agent_end', ...rest, resultPreview: result == null ? undefined : preview.slice(0, 200) });
      // The script gets its own copy: what it does to a report must not change what a later
      // follow-up inherits or what the run adds up to.
      return structuredClone(report);
    };

    // Checked now, not only when the cache was loaded: its worktree may have been collected since.
    const saved = (cache.get(hash) ?? []).filter(stillThere);
    cache.set(hash, saved);
    if (saved.length) {
      // Identical agents give interchangeable answers, but a label is how people tell them apart,
      // so one with the same label goes first.
      const at = Math.max(0, saved.findIndex((s) => s.label === label));
      const { result, sessionId, cwd, worktree, model, sourceId } = saved.splice(at, 1)[0];
      journal.append({ type: 'agent_start', id, cached: true, sourceId });
      return settle({ status: 'done', result, cached: true, ms: 0, ...given({ sessionId, cwd, model, sourceId, worktree }) });
    }
    if (dryRun) return settle({ status: 'done', result: null, dryRun: true, ms: 0 });

    const facts = { ms: 0, attempts: 0, sessionId: null, usage: null, costUsd: null, cwd: null };
    open.set(id, { base, facts });
    await perProvider[provider.name].acquire();
    await overall.acquire();
    const startedAt = Date.now();
    const pastDeadline = () => opts.deadlineAt != null && Date.now() >= opts.deadlineAt;
    let worktree = null;
    let worktreeBase = null;
    let verdict = null;
    let limit = null;
    let leftover = false; // a process of this agent could not be ended
    let outDir = null;
    try {
      const stop = blocked(provider);
      if (stop) throw stop;
      // Before any setup: creating a worktree runs the repository's own checkout hooks.
      if (pastDeadline()) throw new Error('not started: its deadline had already passed');
      provider.preflight({ sandbox: choice.sandbox });
      const bin = await binOf(provider);

      // This agent's records sit in the project, where an earlier write-enabled agent could have
      // left something under the same name. So the folder must be new, made here, and really be
      // where its path says: crossflow writes into it from outside the sandbox.
      const agentDir = path.join(runDir, 'agents', id);
      fs.mkdirSync(path.dirname(agentDir), { recursive: true });
      try {
        fs.mkdirSync(agentDir);
      } catch (err) {
        throw new Error(err.code === 'EEXIST' ? `${agentDir} already exists, and this agent did not make it` : err.message);
      }
      if (fs.realpathSync(agentDir) !== path.join(fs.realpathSync(runDir), 'agents', id)) throw new Error(`${agentDir} leads somewhere else, so it was not used`);
      // What the CLI itself writes for the agent (its last message) goes where no agent can reach.
      outDir = privateFolder();
      fs.writeFileSync(path.join(agentDir, 'prompt.md'), fullPrompt);
      const schemaFile = opts.schema ? path.join(agentDir, 'schema.json') : null;
      if (schemaFile) fs.writeFileSync(schemaFile, JSON.stringify(opts.schema, null, 2));

      facts.cwd = opts.cd ? path.resolve(target, opts.cd) : target;
      if (choice.isolation === 'worktree') {
        if (!warnedDirty && await hasUncommittedChanges(target)) {
          warnedDirty = true;
          log('note: worktrees start from the last commit, so these agents do not see the uncommitted changes in the target');
        }
        // The run may have been stopped while git answered. A new checkout runs the repository's
        // hooks, and nothing may start after a stop.
        const late = blocked(provider) ?? (pastDeadline() ? new Error('not started: its deadline had already passed') : null);
        if (late) throw late;
        const dir = path.join(worktreeRoot, id);
        worktreeBase = await addWorktree(target, dir);
        worktree = dir;
        facts.cwd = dir;
      }
      const { cwd } = facts;
      if (!fs.existsSync(cwd)) throw new Error(`working folder does not exist: ${cwd}`);
      // Records are only safe from a writer while they are outside its folder. Not every CLI can
      // be told to keep one folder closed, so a writer whose folder holds them does not start.
      if (choice.sandbox !== 'read-only' && fs.existsSync(STATE_DIR) && `${fs.realpathSync(STATE_DIR)}/`.startsWith(`${fs.realpathSync(cwd)}/`)) {
        throw new Error(`crossflow keeps its records in ${STATE_DIR}, which is inside this agent's folder; a write-enabled agent cannot be given that. Point the agent at a narrower folder, or set CROSSFLOW_STATE_DIR elsewhere`);
      }
      // True for a follow-up into a kept worktree as well, where no new worktree is made. By its
      // real path, so a link to it under another name counts too.
      const isolated = Boolean(worktree) || inKeptWorktree(fs.realpathSync(cwd));
      journal.append({ type: 'agent_start', id, isolation: choice.isolation, cwd });

      const retries = opts.retries ?? DEFAULTS.retries;
      const timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
      let lastActivity = null;
      let bankedUsage = null;
      let bankedCost = null;
      for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
        const outFile = path.join(outDir, `last-${attempt}.md`);
        let why = blocked(provider);
        let invocation = null;
        let timeLeft = null;
        if (!why) {
          timeLeft = attemptBudget({ deadlineAt: opts.deadlineAt, now: Date.now(), timeoutMs, attempt });
          if (timeLeft === null) why = new Error(verdict ? 'no time left for another attempt' : 'not started: its deadline had already passed');
        }
        if (!why) {
          invocation = await provider.invocation({
            ...choice, bin, prompt: fullPrompt, cwd, schema: opts.schema, schemaFile, outFile, label, isolated,
            protect, privateDir: outDir,
          });
          // Again: all of it can change while the line above waits, the time left included.
          why = blocked(provider);
          timeLeft = attemptBudget({ deadlineAt: opts.deadlineAt, now: Date.now(), timeoutMs, attempt });
          if (!why && timeLeft === null) why = new Error(verdict ? 'no time left for another attempt' : 'not started: its deadline had already passed');
        }
        if (why) {
          if (!verdict) throw why;
          verdict = { ...verdict, error: `${verdict.error}; not retried: ${textOf(why).replace(/^not started: /, '')}`, fatalReason: why.reason ?? verdict.fatalReason };
          break;
        }
        if (attempt > 1) journal.append({ type: 'agent_attempt', id, attempt, lastError: verdict.error });
        else for (const note of invocation.notes) log(`${label}: ${note}`);
        facts.attempts = attempt;
        const r = await runOnce({
          provider, bin, invocation, cwd, timeoutMs: timeLeft,
          eventsFile: path.join(agentDir, 'events.jsonl'),
          stderrFile: path.join(agentDir, 'stderr.log'),
          onEvent: (ev) => {
            if (ev.type === 'activity') {
              if (ev.text === lastActivity) return;
              lastActivity = ev.text;
            }
            if (ev.type === 'session') {
              facts.sessionId = ev.sessionId;
              base.model = ev.model ?? base.model;
            }
            if (ev.type === 'tokens') facts.usage = addUsage(bankedUsage, ev.usage);
            journal.append(ev.type === 'limit' ? { ...ev, provider: provider.name } : { ...ev, id });
          },
        });
        spent += billable(r.usage);
        bankedUsage = addUsage(bankedUsage, r.usage);
        if (r.costUsd != null) bankedCost = (bankedCost ?? 0) + r.costUsd;
        Object.assign(facts, { sessionId: r.sessionId ?? facts.sessionId, usage: bankedUsage, costUsd: bankedCost });
        verdict = evaluateAttempt(r, { provider, schema: opts.schema, timeoutMs: timeLeft, outFile });
        // A copy beside the agent's other records, for whoever looks into the run later.
        try {
          if (r.groupGone && fs.existsSync(outFile)) writeFileSafely(path.join(agentDir, `last-${attempt}.md`), fs.readFileSync(outFile));
        } catch {
          /* a courtesy copy: the answer itself is already in hand */
        }
        if (!r.groupGone) {
          // Something it started is still alive and may still be writing: no second attempt on
          // top of it, and its folder is not touched.
          leftover = true;
          if (!verdict.ok) verdict = { ...verdict, error: `${verdict.error}; a process it started could not be ended`, fatalReason: verdict.fatalReason ?? 'cleanup' };
          else log(`${label}: a process this agent started could not be ended`);
          break;
        }
        if (verdict.ok || verdict.fatalReason) break;
        // A dropped connection or an overloaded service needs a moment; a bad answer does not.
        if (verdict.transient && attempt <= retries) {
          const pause = Math.min(30_000, Number(process.env.CROSSFLOW_RETRY_BASE_MS ?? 3_000) * 2 ** (attempt - 1));
          if (attemptBudget({ deadlineAt: opts.deadlineAt, now: Date.now() + pause, timeoutMs, attempt: attempt + 1 }) !== null) {
            let timer;
            await Promise.race([closing, new Promise((resolve) => { timer = setTimeout(resolve, pause); })]);
            clearTimeout(timer);
          }
        }
      }
    } catch (err) {
      // Out of budget before a single attempt: that ends the run's fan-out, not just this agent.
      if (err instanceof ProviderError && err.reason === 'budget' && !facts.attempts) limit = err.message.replace(/^not started: /, '');
      verdict = { ok: false, error: textOf(err), fatalReason: err instanceof ProviderError ? err.reason : null };
    }
    // At once, before the slower tidying below: agents waiting to retry must see it.
    if (PROVIDER_DOWN.has(verdict.fatalReason)) down.set(provider.name, verdict.error);

    let report;
    try {
      facts.ms = Date.now() - startedAt;
      if (worktree && (leftover || !await removeWorktreeIfClean(target, worktree, worktreeBase))) facts.worktree = worktree;
      if (verdict.ok) {
        report = settle({ status: 'done', result: verdict.result, ...facts });
        // Not saved for replay while something of it may still be writing.
        if (!leftover) writeFileSafely(path.join(runDir, 'agents', id, 'result.json'), JSON.stringify({ hash, sourceId: id, ...report }, null, 2));
      } else report = settle({ status: 'failed', result: null, error: verdict.error, fatalReason: verdict.fatalReason ?? null, ...facts });
    } finally {
      if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
      overall.release();
      perProvider[provider.name].release();
    }
    if (limit) limitHit(limit);
    return report;
  }

  // The whole report. A script may forget to await this; its error must then not take down the run,
  // and the run must still know the agent is there.
  function agentReport(prompt, options = {}) {
    const work = runAgent(prompt, options);
    const tracked = work.catch((err) => {
      try {
        if (!(err instanceof RunLimitError)) log(`agent not started: ${textOf(err)}`);
      } catch {
        /* the journal is gone too; the caller still gets the error */
      }
    }).finally(() => pending.delete(tracked));
    pending.add(tracked);
    // Once the run is being stopped, the script hears nothing more. Otherwise it would wake up
    // with the answers of agents that were cut short, and carry on to act on them.
    const silence = new Promise(() => {});
    return observed(work.then((report) => (closed ? silence : report), (err) => (closed ? silence : Promise.reject(err))));
  }

  // The answer alone: a string, the checked object when a schema was given, or null on failure.
  const agent = (prompt, options) => observed(agentReport(prompt, options).then((r) => r.result));

  const orNull = async (what, work) => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof RunLimitError) throw err;
      log(`${what}: ${textOf(err)}`); // a stage can throw null
      return null;
    }
  };
  const parallel = (thunks) => observed(Promise.all(thunks.map((thunk) => orNull('parallel task failed', thunk))));
  const pipeline = (items, ...stages) => observed(Promise.all(items.map((item, index) => orNull(`pipeline item ${index} dropped`, async () => {
    let value = item;
    for (const stage of stages) value = await stage(value, item, index);
    return value;
  }))));

  return {
    script: { agent, agentReport, parallel, pipeline, phase, log, budget, args, target, runDir },
    // Finished agents, plus what is known about unfinished ones.
    reports: () => [...reports, ...[...open.values()].map(({ base, facts }) => ({ ...base, ...facts, status: 'failed', result: null, error: 'stopped before it finished', fatalReason: 'stopped' }))],
    unfinished: () => open.size,
    // Ends everything still going and waits until it has ended.
    async close() {
      closed = true;
      announceClose();
      killAll();
      const force = setTimeout(() => killAll('SIGKILL'), 3_000);
      await Promise.all(pending);
      clearTimeout(force);
    },
  };
}

// What a finished run adds up to, for result.json and the closing line. The worktree list comes
// from the disk, so it also has those left by earlier parts of a resumed run.
export function summarize(reports, runDir, worktreeRoot = path.join(runDir, 'wt')) {
  const byProvider = {};
  const real = reports.filter((r) => !r.dryRun);
  for (const r of real) {
    const p = (byProvider[r.provider] ??= { agents: 0, failed: 0, in: 0, cachedIn: 0, out: 0, costUsd: null });
    p.agents += 1;
    if (r.status !== 'done') p.failed += 1;
    if (r.usage) {
      p.in += r.usage.in;
      p.cachedIn += r.usage.cachedIn;
      p.out += r.usage.out;
    }
    if (r.costUsd != null) p.costUsd = (p.costUsd ?? 0) + r.costUsd;
  }
  const labels = new Map(Journal.read(path.join(runDir, 'journal.jsonl')).filter((ev) => ev.type === 'agent_queued').map((ev) => [ev.id, ev.label]));
  const root = worktreeRoot;
  const left = fs.existsSync(root) ? fs.readdirSync(root) : [];
  return {
    byProvider,
    dryRunAgents: reports.length - real.length || undefined,
    failures: real.filter((r) => r.status !== 'done').map(({ id, label, provider, error, fatalReason }) => ({ id, label, provider, error, fatalReason })),
    worktrees: left.map((id) => ({ id, label: labels.get(id) ?? null, worktree: path.join(root, id) })),
  };
}
