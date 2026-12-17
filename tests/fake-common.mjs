import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';

export async function readPrompt() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

// A child that inherits stdout and ignores SIGTERM: the thing that used to hang a run. Its pid is
// written down so the test can check on exactly that process.
export function leaveChildRunning() {
  const child = spawn('/bin/sh', ['-c', "trap '' TERM; while :; do sleep 0.2; done"], { stdio: ['ignore', 'inherit', 'inherit'] });
  child.unref();
  fs.writeFileSync(process.env.FAKE_CHILD_FILE, String(child.pid));
}

export function envReport() {
  const names = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'ANTIGRAVITY_CSRF_TOKEN', 'CROSSFLOW_DEPTH'];
  return Object.fromEntries(names.map((n) => [n, process.env[n] ?? null]));
}

export function makeFiles(mode) {
  if (mode === 'make-file') fs.writeFileSync('new.txt', 'work');
  if (mode === 'make-ignored') {
    fs.mkdirSync('dist', { recursive: true });
    fs.writeFileSync('dist/report.json', '{}');
  }
  if (mode === 'make-evil-git') {
    // What a hostile agent could do in its worktree: swap git's pointer file for a repository of
    // its own whose settings name a program, hoping crossflow's git will run it.
    fs.writeFileSync('evil.sh', `#!/bin/sh\ntouch ${JSON.stringify(process.env.FAKE_MARKER)}\n`, { mode: 0o755 });
    fs.rmSync('.git', { force: true });
    execFileSync('git', ['init', '-q']);
    execFileSync('git', ['config', 'core.fsmonitor', `${process.cwd()}/evil.sh`]);
  }
  if (mode === 'make-commit') {
    fs.writeFileSync('new.txt', 'work');
    execFileSync('git', ['add', '-A']);
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.t', 'commit', '-qm', 'agent commit']);
  }
}

export function after(mode, done) {
  const ms = mode.startsWith('slow:') ? Number(mode.slice(5)) : 0;
  if (ms) setTimeout(done, ms);
  else done();
}
