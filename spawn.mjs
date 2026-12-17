// spawn.mjs: starts processes and always gets them back.
//
// PROCESS-TREE RULES (do not refactor away):
// Agent CLIs run their tool calls as child shells that inherit our stdout pipe. So:
//   1. Killing the CLI alone leaves those shells running. Every process here is spawned `detached`,
//      which gives it its own process group, and signals go to the whole group (-pid).
//   2. Node's 'close' waits for every inherited pipe, which a surviving shell can hold open for
//      ever. A 600 s timeout once took 4,646 s. Every way out below is therefore time-limited.
//   3. An attempt is over only when its whole group is gone. Otherwise a leftover shell could still
//      be writing while the next agent starts or its worktree is checked.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Set when crossflow is started from a git hook, for example. They override `git -C`, so a check on
// an agent's worktree would silently look at another checkout.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_NAMESPACE']) delete process.env[name];

export const SIGKILL_GRACE_MS = 10_000; // timeout → SIGTERM, then SIGKILL after this
export const FORCE_SETTLE_MS = 2_000; // SIGKILL → stop waiting
const POST_EXIT_MS = 5_000; // the CLI exited but something it started still holds the pipe
const LEFTOVER_GRACE_MS = 1_500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const liveGroups = new Set(); // pids of process groups we started and have not seen end

// True while the group still exists.
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function killAll(signal = 'SIGTERM') {
  for (const pid of liveGroups) signalGroup(pid, signal);
}

// An agent can leave a dev server or a watcher behind in its group. Nothing will read their output
// again, so end them. Returns whether the group is really gone.
async function endGroup(pid, signal) {
  const gone = async (ms) => {
    const until = Date.now() + ms;
    while (signalGroup(pid, 0)) {
      if (Date.now() >= until) return false;
      await sleep(25);
    }
    return true;
  };
  let ended = !signalGroup(pid, signal) || await gone(LEFTOVER_GRACE_MS);
  if (!ended) {
    signalGroup(pid, 'SIGKILL');
    ended = await gone(1_000);
  }
  if (ended) liveGroups.delete(pid); // otherwise killAll keeps trying on the way out
  return ended;
}

// Runs a helper program (git, a CLI's own status command) to its end and returns what it printed.
// Never rejects and never hangs: it has its own process group and a hard time limit, and stopping
// the run takes it down too.
export function capture(command, args, { cwd, env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timers = [];
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      if (child.pid) {
        signalGroup(child.pid, 'SIGKILL');
        liveGroups.delete(child.pid);
      }
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on('error', (err) => {
      stderr += String(err.message ?? err);
      finish(-1);
    });
    if (child.pid === undefined || !child.stdout) return;
    liveGroups.add(child.pid);
    timers = [
      setTimeout(() => {
        timedOut = true;
        signalGroup(child.pid, 'SIGTERM');
      }, timeoutMs),
      setTimeout(() => finish(-1), timeoutMs + FORCE_SETTLE_MS),
    ];
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => finish(timedOut ? -1 : code ?? -1));
  });
}

// One attempt. Resolves, never rejects:
//   { exitCode, timedOut, settledBy, sessionId, usage, lastMessage, errorText, errorCode, costUsd,
//     isError, finished, stopReason, groupGone }
export function runOnce({ provider, bin, invocation, cwd, eventsFile, stderrFile, timeoutMs, onEvent = () => {} }) {
  const env = { ...invocation.env };
  // Agent CLIs may be scripts with an `env node` first line; make sure a node is reachable.
  const extra = [path.isAbsolute(bin) ? path.dirname(bin) : null, path.dirname(process.execPath)].filter(Boolean);
  env.PATH = [env.PATH, ...extra].filter(Boolean).join(':');
  env.CROSSFLOW_DEPTH = String(Number(process.env.CROSSFLOW_DEPTH || 0) + 1);

  return new Promise((resolve) => {
    // The logs sit in the project, and a second attempt appends to what the first left there. An
    // agent could have swapped a log for a link, so a link is refused instead of followed.
    let eventsOut;
    let stderrOut;
    try {
      const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
      const open = (file) => fs.createWriteStream(null, { fd: fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o644) });
      eventsOut = open(eventsFile);
      stderrOut = open(stderrFile);
    } catch (err) {
      eventsOut?.destroy();
      resolve({
        ...provider.parser(() => {}, () => {}).summary(),
        exitCode: -1, timedOut: false, settledBy: 'stopped', stopReason: 'internal', errorCode: err.code ?? null, groupGone: true,
        errorText: `could not open this agent's log files safely (${err.code ?? err.message})`,
      });
      return;
    }
    // A provider may wrap its CLI in another program (a sandbox) by naming that as the command.
    const child = spawn(invocation.command ?? bin, invocation.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    if (child.pid) liveGroups.add(child.pid);
    eventsOut.on('error', () => {}); // a full disk must not lose the agent's answer
    stderrOut.on('error', () => {});

    let settled = false;
    let timedOut = false;
    let exited = false;
    let exitCode = null;
    let processError = null;
    let errorCode = null;
    let stopReason = null;
    let stopText = null;
    let stderrTail = '';
    let buffer = '';
    const timers = [];

    const kill = (then) => {
      if (!child.pid) return;
      signalGroup(child.pid, 'SIGTERM');
      timers.push(setTimeout(() => {
        signalGroup(child.pid, 'SIGKILL');
        timers.push(setTimeout(() => finish(then), FORCE_SETTLE_MS));
      }, SIGKILL_GRACE_MS));
    };
    const stop = (reason, text) => {
      if (stopReason) return;
      stopReason = reason;
      stopText = text;
      if (settled) return; // raised by the very last line, while finishing: nothing left to end
      if (exited) finish('stopped');
      else kill('stopped');
    };
    const parser = provider.parser(onEvent, stop);

    const handleLine = (line) => {
      if (!line.trim()) return;
      eventsOut.write(`${line}\n`);
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return; // not an event; kept in the file only
      }
      try {
        if (ev && typeof ev === 'object') parser.event(ev);
      } catch (err) {
        // The journal could not be written, say. One agent fails; the run and its other agents go on.
        stop('internal', `crossflow could not record this agent's progress: ${err?.message ?? err}`);
      }
    };

    // `solo` exits right after this, so let the log files reach the disk, within reason.
    const closeLogs = () => {
      let cap;
      return Promise.race([
        Promise.all([eventsOut, stderrOut].map((s) => new Promise((done) => s.end(done)))),
        new Promise((done) => { cap = setTimeout(done, 500); }),
      ]).finally(() => clearTimeout(cap));
    };

    const finish = async (settledBy) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      if (buffer) handleLine(buffer);
      buffer = '';
      for (const stream of [child.stdout, child.stderr, child.stdin]) stream?.destroy();
      const groupGone = child.pid ? await endGroup(child.pid, timedOut || stopReason ? 'SIGKILL' : 'SIGTERM') : true;
      await closeLogs();
      const s = parser.summary();
      const lastStderr = stderrTail.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? null;
      resolve({
        ...s,
        exitCode: exitCode ?? -1,
        timedOut,
        settledBy,
        stopReason,
        errorCode,
        groupGone,
        stderrTail,
        errorText: stopText ?? s.errorText ?? processError ?? (exitCode === 0 ? null : lastStderr),
      });
    };

    child.on('error', (err) => {
      processError = String(err.message ?? err);
      errorCode = err.code ?? null;
      if (child.pid === undefined) finish('spawn-error'); // no 'exit' or 'close' will follow
    });
    if (child.pid === undefined || !child.stdout) return; // out of file handles, say: 'error' is coming

    if (timeoutMs) {
      timers.push(setTimeout(() => {
        // Already exited cleanly with only a leftover process holding the pipe: not a timeout.
        if (exited) {
          finish('post-exit-deadline');
          return;
        }
        timedOut = true;
        kill('timeout');
      }, timeoutMs));
    }

    child.stdout.setEncoding('utf8'); // keeps characters split across two reads intact
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (!settled) stderrOut.write(chunk);
      stderrTail = (stderrTail + chunk).slice(-4000);
    });

    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code ?? -1;
      if (signal) processError = `killed by ${signal}`;
      // After a kill there is nothing left worth reading; otherwise give stdout a moment to drain.
      if (timedOut || stopReason) finish(timedOut ? 'timeout' : 'stopped');
      else timers.push(setTimeout(() => finish('post-exit'), POST_EXIT_MS));
    });
    child.on('close', () => finish('close'));

    child.stdin.on('error', () => {}); // the CLI can die before reading the prompt
    child.stdin.end(invocation.stdin);
  });
}

// --- worktrees ---------------------------------------------------------------

// crossflow runs git from outside the sandbox, on folders that an agent has written in. Git runs
// programs that its settings name (a file watcher, hooks), and a worktree's `.git` file says where
// those settings are. So: no watcher, no hooks, and after a worktree is made its settings are read
// from the place recorded then, never from what the folder says later.
const NO_PROGRAMS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

export const runGit = (args, cwd) => git(args, cwd);
async function git(args, cwd) {
  // Time-limited: git can hang on a lock or a slow disk.
  const r = await capture('git', [...NO_PROGRAMS, ...args], { cwd, timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(r.timedOut ? 'git took too long' : r.stderr.trim().split('\n').pop() || `git exited ${r.code}`);
  return r.stdout.trim();
}

// Returns what removeWorktreeIfClean needs later: the commit the worktree starts from, where git
// keeps its records for it, and its `.git` pointer file as git wrote it.
export async function addWorktree(repo, dir) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try {
    await git(['-C', repo, 'worktree', 'add', '--detach', dir]);
    return {
      base: await git(['-C', dir, 'rev-parse', 'HEAD']),
      gitDir: await git(['-C', dir, 'rev-parse', '--absolute-git-dir']),
      pointer: fs.readFileSync(path.join(dir, '.git'), 'utf8'),
    };
  } catch (err) {
    throw new Error(`could not create a worktree: ${err.message}`);
  }
}

export async function hasUncommittedChanges(repo) {
  return (await git(['-C', repo, 'status', '--porcelain']).catch(() => '')) !== '';
}

// Removes a worktree only when the agent left nothing in it: no changes, no ignored files (an
// agent's only output can be a git-ignored report), nothing in a submodule's folder and no commits
// of its own. No --force: if git itself objects, it stays.
export async function removeWorktreeIfClean(repo, dir, { base, gitDir, pointer }) {
  try {
    const inTree = (...args) => git([`--git-dir=${gitDir}`, `--work-tree=${dir}`, ...args], dir);
    const link = fs.lstatSync(path.join(dir, '.git'));
    if (!link.isFile() || fs.readFileSync(path.join(dir, '.git'), 'utf8') !== pointer) return false;
    if (await inTree('status', '--porcelain', '--ignored=matching', '--ignore-submodules=all') !== '') return false;
    if (await inTree('rev-parse', 'HEAD') !== base) return false;
    // Submodule folders start empty in a new worktree. Git is not sent into them (it would use
    // whatever settings it found there), so anything at all in one counts as work.
    const entries = (await inTree('ls-files', '--stage', '-z')).split('\0').filter((entry) => entry.startsWith('160000 '));
    for (const entry of entries) {
      const folder = path.join(dir, entry.slice(entry.indexOf('\t') + 1));
      if (fs.existsSync(folder) && fs.readdirSync(folder).length) return false;
    }
    await git(['-C', repo, 'worktree', 'remove', dir]);
    return true;
  } catch {
    return false;
  }
}
