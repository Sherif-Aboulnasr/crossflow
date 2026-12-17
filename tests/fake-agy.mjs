#!/usr/bin/env node
// A stand-in agy CLI, with the event shapes agy 1.5.32 really prints.
import { after, envReport, leaveChildRunning, makeFiles, readPrompt } from './fake-common.mjs';

const argv = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? 'ok';
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);

if (argv[0] === 'mcp') {
  console.log(mode === 'extras' ? 'tracker\tenabled\thttps://example.test/mcp' : 'No MCP servers configured.');
  process.exit(0);
}
if (argv[0] === 'plugin') {
  console.log('No plugins installed.');
  process.exit(0);
}

const conversation_id = flag('--conversation') ?? 'g_fake';
const step = (step_index, more) => emit({ event: 'step_update', step_update: { conversation_id, step_index, ...more } });
const usage = { input_tokens: 800, output_tokens: 70, thinking_tokens: 20, cache_read_tokens: 300, total_tokens: 870 };
const finish = (response, extra = {}) => emit({ event: 'result', result: { conversation_id, status: 'SUCCESS', response, usage, ...extra } });

const prompt = await readPrompt();
emit({ event: 'init', conversation_id, init: { model: flag('--model'), cwd: process.cwd(), tools: ['run_command', 'view_file'], permission_mode: 'always-proceed' } });
const command = { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'rg -n foo' } } };
step(1, command);
step(1, command); // agy repeats a step while it runs
step(2, { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Look' });
step(2, { step_type: 'agent_response', state: 'DONE', text_delta: 'ing.', usage: { input_tokens: 5, output_tokens: 2, cache_read_tokens: 0 } });

if (mode === 'argv') finish(JSON.stringify({ argv, env: envReport() }));
else if (mode === 'echo-prompt') finish(prompt);
else if (mode === 'hang') {
  leaveChildRunning();
  setTimeout(() => {}, 3_600_000);
} else if (mode === 'quota') {
  finish('', { status: 'ERROR', error: 'RESOURCE_EXHAUSTED: you have reached your individual quota' });
  process.exitCode = 1;
} else if (mode === 'quota-notice') finish('You have reached your daily quota. Try again tomorrow.');
else if (mode === 'flaky') {
  finish('', { status: 'ERROR', error: 'Eligibility check failed: UNAVAILABLE' });
  process.exitCode = 1;
} else if (mode === 'denied') finish('', { denied_actions: [{ tool: 'run_command' }] });
else if (mode === 'died') process.exitCode = 0; // streamed some text, then no result at all
else if (mode === 'narrate') finish('Waiting for the search to complete.\n{"findings": [{"severity": "high", "line": 3}], "toolAction": "x", "toolSummary": "y"}');
else if (mode === 'bad-shape') finish(JSON.stringify({ findings: [{ severity: 'nope', line: 1 }] }));
else if (mode.startsWith('make')) {
  makeFiles(mode);
  finish('made it');
} else after(mode, () => finish(JSON.stringify({ ok: true, from: 'agy' })));
