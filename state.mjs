// state.mjs: one small file per live run, read by the Claude Code status line and the Codex footer.
//
// The files sit in one known folder because a status line only knows its own chat, not which repo a
// run was aimed at. A reader must check that `pid` is alive: kill -9 leaves the file behind.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './lib.mjs';

export const STATE_DIR = process.env.CROSSFLOW_STATE_DIR || path.join(os.homedir(), '.claude', 'crossflow-state');

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0); // only asks whether it exists
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

// A new folder that a sandboxed agent cannot reach: not in its project and not in the temp folders
// its sandbox may write to. For what a CLI writes on an agent's behalf from outside the sandbox.
const PRIVATE = path.join(STATE_DIR, 'private');
export function privateFolder() {
  fs.mkdirSync(PRIVATE, { recursive: true, mode: 0o700 });
  return fs.mkdtempSync(path.join(PRIVATE, 'a-'));
}

// Clears files whose run is gone. Finished runs stay a minute so a status line can show the verdict.
export function sweepStaleBeacons() {
  let entries;
  try {
    entries = fs.readdirSync(STATE_DIR);
    // Private folders are removed when their agent ends; one left by a crash goes after a day.
    for (const name of fs.existsSync(PRIVATE) ? fs.readdirSync(PRIVATE) : []) {
      const dir = path.join(PRIVATE, name);
      if (/^a-\w+$/.test(name) && Date.now() - fs.statSync(dir).mtimeMs > 86_400_000) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    return;
  }
  // Only files this code wrote: CROSSFLOW_STATE_DIR may point at a folder with other things in it.
  // That takes a name it could have produced and contents that say so.
  for (const entry of entries.filter((e) => /^crossflow-[0-9a-f]{8}-[\w.-]+\.json$/.test(e))) {
    const file = path.join(STATE_DIR, entry);
    let keep = true;
    try {
      const { tool, pid, endedAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (tool === 'crossflow') keep = endedAt ? Date.now() - endedAt < 60_000 : isAlive(pid);
    } catch {
      /* not readable as ours: leave it */
    }
    try {
      if (!keep) fs.rmSync(file, { force: true });
    } catch {
      /* not ours to remove */
    }
  }
}

export class StatusBeacon {
  constructor({ id, name, kind = 'run', target }) {
    // The project is part of the name: two projects may both have a run called "review".
    this.file = path.join(STATE_DIR, `crossflow-${sha256(target).slice(0, 8)}-${String(id).replace(/[^\w.-]+/g, '_')}.json`);
    this.agents = new Map(); // id → { provider, status }: counts are derived, so a repeat cannot drift them
    this.data = {
      tool: 'crossflow', id, name, kind, target,
      session: process.env.CLAUDE_CODE_SESSION_ID || null, // the Claude chat that started this run
      thread: process.env.CODEX_THREAD_ID || null, // or the Codex chat
      pid: process.pid,
      startedAt: Date.now(),
      endedAt: null,
      status: 'running',
      total: 0, done: 0, failed: 0, running: 0,
      providers: [],
    };
    this.write();
    process.on('exit', () => this.release());
  }

  write() {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      // Write then rename, so a status line never reads half a file.
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch {
      /* cosmetic only */
    }
  }

  // Receives every journal event; only starts and ends matter here.
  observe(event) {
    if (event.type === 'agent_queued') this.agents.set(event.id, { provider: event.provider, status: 'queued' });
    else if (event.type === 'agent_start') this.mark(event.id, 'running');
    else if (event.type === 'agent_end') this.mark(event.id, event.status === 'done' ? 'done' : 'failed');
    else if (event.type === 'run_end') {
      this.data.status = event.status ?? 'done';
      this.data.endedAt = Date.now();
      // A stopped run ends without a word from each agent; none of them is still working.
      for (const [id, a] of this.agents) if (a.status === 'queued' || a.status === 'running') this.mark(id, 'failed');
    } else return;
    const all = [...this.agents.values()];
    const count = (status) => all.filter((a) => a.status === status).length;
    Object.assign(this.data, {
      total: all.length, done: count('done'), failed: count('failed'), running: count('running'),
      providers: [...new Set(all.map((a) => a.provider).filter(Boolean))].sort(),
    });
    this.write();
  }

  mark(id, status) {
    this.agents.set(id, { ...this.agents.get(id), status });
  }

  // A run that ended properly leaves its file for the verdict; a crashed one must not, or it would
  // look like a run that never stops.
  release() {
    if (this.data.endedAt) return;
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      /* already gone */
    }
  }
}
