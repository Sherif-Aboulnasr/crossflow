#!/usr/bin/env node
// A stand-in codex CLI. $FAKE_MODE picks the behaviour; `slow:N` waits N ms before answering.
import fs from 'node:fs';
import { after, envReport, leaveChildRunning, makeFiles, readPrompt } from './fake-common.mjs';

const argv = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? 'ok';
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (argv[0] === '--version') {
  console.log('codex-cli 0.0.0-fake');
  process.exit(0);
}
if (argv[0] === 'login') {
  if (mode === 'login-broken') process.exit(1);
  console.log(mode === 'api-login' ? 'Logged in using an API key - sk-***' : 'Logged in using ChatGPT');
  process.exit(0);
}
if (argv[0] === 'mcp') {
  if (mode === 'mcp-broken') process.exit(1);
  console.log(JSON.stringify([{ name: 'tracker', enabled: true }, { name: 'off-already', enabled: false }]));
  process.exit(0);
}

const outFile = argv[argv.indexOf('-o') + 1];
const finish = (text) => {
  fs.writeFileSync(outFile, text);
  emit({ type: 'item.completed', item: { type: 'agent_message', text } });
  emit({ type: 'turn.completed', usage: { input_tokens: 1200, output_tokens: 340, cached_input_tokens: 200 } });
};

const prompt = await readPrompt();
emit({ type: 'thread.started', thread_id: 't_fake' });
emit({ type: 'item.completed', item: { type: 'error', message: 'a harmless 403 billing warning' } });
emit({ type: 'item.started', item: { type: 'command_execution', command: "/bin/zsh -lc 'rg -n foo'" } });
emit({ type: 'item.completed', item: { type: 'command_execution', command: "/bin/zsh -lc 'rg -n foo'" } });

if (mode === 'argv') finish(JSON.stringify({ argv, env: envReport() }));
else if (mode === 'echo-prompt') finish(prompt);
else if (mode === 'hang') {
  leaveChildRunning();
  setTimeout(() => {}, 3_600_000); // a bare pending promise would let Node exit
} else if (mode === 'exit-with-child') {
  leaveChildRunning();
  finish('done anyway'); // ends by itself, so stdout is flushed first
} else if (mode === 'quota') {
  emit({ type: 'error', message: "You've hit your usage limit. Try again at 9:13 PM." });
  process.exitCode = 1;
} else if (mode === 'flaky') {
  emit({ type: 'error', message: 'stream disconnected before completion' });
  process.exitCode = 1;
} else if (mode === 'bad-shape') finish(JSON.stringify({ findings: [{ severity: 'nope', line: 1 }] }));
else if (mode === 'big-utf8') finish('café–日本語–'.repeat(20_000)); // larger than one pipe read
else if (mode.startsWith('make')) {
  makeFiles(mode);
  finish('made it');
} else after(mode, () => finish(JSON.stringify({ ok: true, from: 'codex' })));
