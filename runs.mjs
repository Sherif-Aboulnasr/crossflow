// runs.mjs: run folders on disk: naming, finding, locking and reading them.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Journal, sha256 } from './lib.mjs';
import { parseState } from './render.mjs';
import { STATE_DIR, isAlive } from './state.mjs';

// A run lives in two places.
//   Its records (journal, each agent's files, result, lock) are outside the project, under the
//   state folder, in a folder named after the project's real path. crossflow reads them back and
//   acts on them from outside any sandbox (a follow-up takes its limits from the journal), so they
//   must be where no agent can write.
//   Its worktrees are inside the project, in .crossflow/<run>/wt/<agent>, because an agent working
//   in one has to see the project's own rule files above it.
export const RUNS = '.crossflow';
export const SOLO_PREFIX = 's_';
export const recordsRoot = (target) => path.join(STATE_DIR, 'runs', sha256(realDir(target)).slice(0, 16));
export const runDirOf = (target, id) => path.join(recordsRoot(target), id);
export const worktreesOf = (target, id) => path.join(target, RUNS, id, 'wt');

// A mistake by the caller: printed as one line, exit code 2.
export class UsageError extends Error {}

// Run ids become folder names; `..` once made a run write into the repo root.
export function checkRunId(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id) || /^\.+$/.test(id)) throw new UsageError(`invalid run id "${id}": use letters, digits, dot, dash and underscore`);
  return id;
}
export function checkNewRunId(id) {
  if (id === 'latest' || id.startsWith(SOLO_PREFIX)) throw new UsageError(`"${id}" is a reserved run id; pick another`);
  return checkRunId(id);
}

const journalOf = (runDir) => path.join(runDir, 'journal.jsonl');

export function allRuns(target) {
  const root = recordsRoot(target);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap((id) => {
    const dir = path.join(root, id);
    // The journal's own time, not the folder's: a resume appends to it without touching the folder.
    return fs.existsSync(journalOf(dir)) ? [{ id, dir, wt: worktreesOf(target, id), at: fs.statSync(journalOf(dir)).mtimeMs }] : [];
  }).sort((a, b) => b.at - a.at);
}

export function findRun(target, id = 'latest') {
  const runs = allRuns(target);
  // `latest` means the latest fleet; single agents only count when there is nothing else.
  const run = id === 'latest' ? runs.find((r) => !r.id.startsWith(SOLO_PREFIX)) ?? runs[0] : runs.find((r) => r.id === checkRunId(id));
  if (!run) throw new UsageError(id === 'latest' ? `no runs yet for ${target}` : `no run "${id}" for ${target}`);
  return run;
}

// Keeps run folders out of `git status` without touching .gitignore. Asking git for the path also
// works in linked worktrees, where .git is a file.
export function hideFromGit(target) {
  try {
    const file = execFileSync('git', ['-C', target, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current.split('\n').includes(`${RUNS}/`)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${RUNS}/\n`);
  } catch {
    /* not a git repo, or not ours to edit */
  }
}

// --- the lock ------------------------------------------------------------------
// One writer per run folder: two would hand out the same agent ids and overwrite each other. The
// lock names its owner by pid AND start time, because the system hands old pids to new processes.

function startTime(pid) {
  try {
    const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return Date.parse(`${text.trim()} UTC`) || null;
  } catch {
    return null; // gone, or ps is not allowed here
  }
}

// The live owner of a run: { pid, certain }, or null. `certain` is false when its start time could
// not be compared, which is good enough to leave it alone but not to send it a signal.
export function lockHolder(runDir) {
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(runDir, 'run.lock'), 'utf8'));
  } catch {
    return null;
  }
  if (!isAlive(lock.pid)) return null;
  // A project copied while a run was going carries a copy of that run's lock. It names a process
  // that works on the original, not on this folder.
  if (lock.dir && lock.dir !== realDir(runDir)) return null;
  const purpose = lock.purpose ?? 'run';
  const now = startTime(lock.pid);
  if (!now || !lock.started) return { pid: lock.pid, certain: false, purpose };
  return Math.abs(now - lock.started) <= 2_000 ? { pid: lock.pid, certain: true, purpose } : null; // ps rounds to seconds
}

const GUARD_SETUP_MS = 30_000;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const realDir = (dir) => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
};
let ownStart; // looked up once: it does not change
const myStart = () => (ownStart ??= startTime(process.pid) ?? 0);

// Removes a guard whose owner died inside it. Each owner is a file with a name of its own (pid,
// start time, random part), and unlinking a name succeeds for one process only, so two rescuers
// cannot both clear it, and neither can touch the fresh guard that the winner makes next. An owner
// that is alive keeps its guard however long it takes; anything in the folder that is not an owner
// file is somebody else's, and then the folder is left exactly as it is.
function clearAbandonedGuard(guard) {
  let names;
  try {
    if (!fs.lstatSync(guard).isDirectory()) return;
    names = fs.readdirSync(guard);
  } catch {
    return;
  }
  const owners = names.map((name) => /^owner-(\d+)-(\d+)-[0-9a-f]{8}$/.exec(name));
  if (owners.includes(null)) return;
  // Empty: its maker is between making it and signing it, unless that was long ago.
  if (!names.length && Date.now() - fs.statSync(guard).mtimeMs < GUARD_SETUP_MS) return;
  for (const [name, pid, started] of owners) {
    if (isAlive(Number(pid))) {
      const now = startTime(Number(pid));
      // Same process as the one that signed, or no way to tell: leave it.
      if (!now || !Number(started) || Math.abs(now - Number(started)) <= 2_000) return;
    }
    try {
      fs.unlinkSync(path.join(guard, name));
    } catch {
      return; // somebody else is clearing it
    }
  }
  try {
    fs.rmdirSync(guard); // only if empty
  } catch {
    /* in use again */
  }
}

// Runs `work` while nobody else is taking or replacing this run's lock. Both the ordinary taking and
// the replacing of a dead owner's lock go through here; held for milliseconds.
function guarded(runDir, work) {
  const guard = path.join(runDir, 'run.lock.guard');
  const mine = path.join(guard, `owner-${process.pid}-${myStart()}-${randomBytes(4).toString('hex')}`);
  const giveUp = Date.now() + 10_000;
  for (;;) {
    if (!fs.existsSync(runDir)) throw new UsageError(`run "${path.basename(runDir)}" is gone`);
    try {
      fs.mkdirSync(guard);
      fs.writeFileSync(mine, '');
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'ENOENT') throw err;
    }
    clearAbandonedGuard(guard);
    if (Date.now() > giveUp) throw new UsageError(`run "${path.basename(runDir)}" is being started or stopped by someone else; try again`);
    pause(25);
  }
  try {
    return work(() => fs.existsSync(mine));
  } finally {
    fs.rmSync(mine, { force: true });
    try {
      fs.rmdirSync(guard);
    } catch {
      /* gone with the run folder */
    }
  }
}

// Takes the lock and returns a function that gives it back. `purpose` says what the owner is doing
// ('run' or 'clean'), so `stop` never signals a tidy-up.
export function lockRun(runDir, purpose = 'run') {
  const file = path.join(runDir, 'run.lock');
  return guarded(runDir, (stillMine) => {
    const holder = lockHolder(runDir);
    if (holder) throw new UsageError(`run "${path.basename(runDir)}" is already active (pid ${holder.pid})`);
    // Written in full first, then put in place in one step, so nobody ever reads half a lock.
    const draft = `${file}.${process.pid}`;
    fs.writeFileSync(draft, JSON.stringify({ pid: process.pid, started: myStart() || null, purpose, dir: realDir(runDir) }));
    if (!stillMine()) {
      // The guard was taken from us (this process stood still for a long time). Whoever has it now
      // may already hold the lock.
      fs.rmSync(draft, { force: true });
      throw new UsageError(`run "${path.basename(runDir)}" is being started by someone else; try again`);
    }
    fs.renameSync(draft, file);
    return () => {
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.rmSync(file, { force: true });
      } catch {
        /* already gone */
      }
    };
  });
}

// --- reading -------------------------------------------------------------------

// A run killed outright never writes its ending, so no ending and no live owner means it crashed.
export function loadState(runDir) {
  const read = () => parseState(Journal.read(journalOf(runDir)));
  let state = read();
  let crashed = false;
  if (!state.end && !lockHolder(runDir)) {
    state = read(); // it may have finished between reading the journal and checking the owner
    crashed = !state.end;
  }
  state.status = crashed ? 'crashed' : state.end?.status ?? 'running';
  if (crashed) {
    for (const a of state.agents.values()) {
      if (a.status === 'queued' || a.status === 'running') Object.assign(a, { status: 'aborted', error: 'the run crashed' });
    }
  }
  return state;
}

export function describeRun(run) {
  const state = loadState(run.dir);
  const agents = [...state.agents.values()];
  const worktrees = run.wt;
  return {
    id: run.id, name: state.run?.name ?? null, status: state.status, ageMs: Date.now() - run.at,
    // Its journal says, in its own words, that it is this run. A folder that merely holds a file
    // called journal.jsonl is somebody else's, and `clean` leaves it alone.
    ours: state.run?.runId === run.id,
    done: agents.filter((a) => a.status === 'done' && !a.dryRun).length, total: agents.length,
    providers: [...new Set(agents.map((a) => a.provider).filter(Boolean))],
    worktrees: fs.existsSync(worktrees) ? fs.readdirSync(worktrees).map((w) => path.join(worktrees, w)) : [],
    dir: run.dir,
  };
}

// True when the folder's journal says, in its own words, that it is this run.
export const isRun = (runDir, id) => parseState(Journal.read(journalOf(runDir))).run?.runId === id;

// Removes an old run, unless something happened to it since it was listed.
export function removeRun(run) {
  let unlock;
  try {
    unlock = lockRun(run.dir, 'clean');
  } catch {
    return false;
  }
  const worktrees = run.wt;
  const changed = fs.statSync(journalOf(run.dir), { throwIfNoEntry: false })?.mtimeMs !== run.at || (fs.existsSync(worktrees) && fs.readdirSync(worktrees).length);
  if (changed) unlock();
  else {
    fs.rmSync(run.dir, { recursive: true, force: true });
    // What it left in the project: folders that are empty by now. Anything in them stays.
    for (const dir of [worktrees, path.dirname(worktrees), path.dirname(path.dirname(worktrees))]) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
    }
    // And the project's folder of records, once its last run is gone.
    try {
      fs.rmdirSync(path.dirname(run.dir));
    } catch {
      /* other runs are still in it */
    }
  }
  return !changed;
}
