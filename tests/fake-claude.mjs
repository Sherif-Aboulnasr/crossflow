#!/usr/bin/env node
// A stand-in claude CLI, with the event shapes Claude Code 2.1.351 really prints.
import { after, envReport, leaveChildRunning, makeFiles, readPrompt } from './fake-common.mjs';

const argv = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? 'ok';
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);

if (argv[0] === '--version') {
  console.log('0.0.0 (fake)');
  process.exit(0);
}

const session_id = flag('--resume') ?? 'c_fake';
const say = (id, content, usage) => emit({ type: 'assistant', parent_tool_use_id: null, session_id, message: { id, content, usage } });
const finish = (text, extra = {}) => {
  const structured = flag('--json-schema') ? { structured_output: JSON.parse(text) } : {};
  emit({
    type: 'result', subtype: 'success', is_error: false, session_id, result: text, total_cost_usd: 0.25,
    usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 900, output_tokens: 55 }, ...structured, ...extra,
  });
};

const prompt = await readPrompt();
emit({ type: 'system', subtype: 'hook_started', session_id: 'not-this-one' });
emit({ type: 'system', subtype: 'init', session_id, model: 'claude-fake-5', apiKeySource: mode === 'paid-key' ? 'ANTHROPIC_API_KEY' : 'none' });
if (mode === 'paid-key') setTimeout(() => finish('should have been stopped'), 4000);
else {
  const usage = { input_tokens: 2, cache_creation_input_tokens: 90, cache_read_input_tokens: 0, output_tokens: 1 };
  say('m1', [{ type: 'text', text: 'Looking.' }], usage);
  say('m1', [{ type: 'tool_use', name: 'Bash', input: { command: 'rg -n foo' } }], usage); // same message, same usage
  emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', resetsAt: 1, unifiedWindows: { seven_day: { utilization: 0.73 } } } });

  if (mode === 'argv') finish(JSON.stringify({ argv, env: envReport() }));
  else if (mode === 'echo-prompt') finish(prompt);
  else if (mode === 'hang') {
    leaveChildRunning();
    setTimeout(() => {}, 3_600_000);
  } else if (mode === 'quota') {
    emit({ type: 'result', subtype: 'success', is_error: true, session_id, result: "You've hit your weekly limit · resets 5pm", total_cost_usd: 0, usage: {} });
    process.exitCode = 1;
  } else if (mode === 'logged-out') {
    emit({ type: 'result', subtype: 'success', is_error: true, session_id, result: 'Not logged in · Please run /login', total_cost_usd: 0, usage: {} });
  } else if (mode === 'flaky') {
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id, result: 'API Error: 529 Overloaded', total_cost_usd: 0, usage: {} });
    process.exitCode = 1;
  } else if (mode === 'no-result') process.exitCode = 0;
  else if (mode === 'talks-about-quota') finish('The code returns 401 unauthorized when the quota is hit.');
  else if (mode.startsWith('make')) {
    makeFiles(mode);
    finish('made it');
  } else after(mode, () => finish(JSON.stringify({ ok: true, from: 'claude' })));
}
