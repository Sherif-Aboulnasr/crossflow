// render.mjs: rebuilds a run from its journal and draws it for `status` and `watch`.
import path from 'node:path';
import { billable } from './lib.mjs';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const [bold, dim, red, green, cyan] = [1, 2, 31, 32, 36].map((n) => c(n));
const SPINNER = ['◐', '◓', '◑', '◒'];
const NO_USAGE = { in: 0, cachedIn: 0, out: 0 };
const add = (a, b) => ({ in: a.in + b.in, cachedIn: a.cachedIn + b.cachedIn, out: a.out + b.out });

export function parseState(events) {
  const fresh = () => ({ run: null, end: null, phases: [], agents: new Map(), logs: [], limits: {} });
  let state = { ...fresh(), priorSegments: 0, priorAgents: 0 };
  const finish = (status, t, why) => {
    for (const a of state.agents.values()) {
      if (a.status === 'queued' || a.status === 'running') Object.assign(a, { status, endedAt: t, error: a.error ?? why });
    }
  };
  for (const ev of events) {
    const agent = state.agents.get(ev.id);
    if (ev.type === 'run_start') {
      // A resume adds a second run_start and lists every cached agent again. Show the newest part.
      // Whatever came before the first start (a damaged journal) is not part of any run.
      state = { ...fresh(), priorSegments: state.priorSegments + (state.run ? 1 : 0), priorAgents: state.priorAgents + (state.run ? state.agents.size : 0) };
      state.run = ev;
    } else if (ev.type === 'run_end') {
      if (!state.run) continue; // an ending with no beginning says nothing
      state.end = ev;
      finish(ev.status === 'aborted' ? 'aborted' : 'failed', ev.t, 'the run ended first');
    } else if (ev.type === 'phase') {
      if (!state.phases.includes(ev.title)) state.phases.push(ev.title);
    } else if (ev.type === 'log') state.logs.push(ev);
    else if (ev.type === 'limit') state.limits[ev.provider] = ev;
    else if (ev.type === 'agent_queued') {
      state.agents.set(ev.id, {
        id: ev.id, label: ev.label, provider: ev.provider ?? null, model: ev.model ?? null, effort: ev.effort ?? null,
        phase: ev.phase ?? null, status: 'queued', queuedAt: ev.t, startedAt: null, endedAt: null,
        usage: null, finishedAttempts: NO_USAGE, activity: null, attempts: 1, error: null,
        sandbox: ev.sandbox ?? null, tools: ev.tools ?? null, sourceId: ev.id, // sourceId: whose files on disk
        sessionId: null, cwd: null, worktree: null, costUsd: null, cached: false, dryRun: false,
      });
      if (ev.phase && !state.phases.includes(ev.phase)) state.phases.push(ev.phase);
    } else if (!agent) continue;
    else if (ev.type === 'agent_start') {
      Object.assign(agent, { status: 'running', startedAt: ev.t, cached: Boolean(ev.cached), cwd: ev.cwd ?? null, sourceId: ev.sourceId ?? ev.id });
    } else if (ev.type === 'agent_attempt') {
      // Each attempt counts its tokens from zero, so bank the last attempt's first.
      Object.assign(agent, { attempts: ev.attempt, finishedAttempts: agent.usage ?? agent.finishedAttempts });
    } else if (ev.type === 'tokens') agent.usage = add(agent.finishedAttempts, ev.usage);
    else if (ev.type === 'activity') agent.activity = ev.text;
    else if (ev.type === 'session') Object.assign(agent, { sessionId: ev.sessionId, model: ev.model ?? agent.model });
    else if (ev.type === 'agent_end') {
      Object.assign(agent, {
        status: ev.status === 'done' ? 'done' : 'failed', endedAt: ev.t, error: ev.error ?? null,
        fatalReason: ev.fatalReason ?? null, cached: Boolean(ev.cached), dryRun: Boolean(ev.dryRun),
        worktree: ev.worktree ?? null, costUsd: ev.costUsd ?? null, model: ev.model ?? agent.model,
        sessionId: ev.sessionId ?? agent.sessionId, cwd: ev.cwd ?? agent.cwd,
      });
    }
  }
  return state;
}

export const fmtTokens = (n) => (n == null ? '–' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
export function fmtDur(ms) {
  if (ms == null || ms < 0) return '–';
  const sec = Math.floor(ms / 1000);
  const two = (n) => String(n).padStart(2, '0');
  return sec >= 3600 ? `${Math.floor(sec / 3600)}:${two(Math.floor((sec % 3600) / 60))}:${two(sec % 60)}` : `${Math.floor(sec / 60)}:${two(sec % 60)}`;
}

export const shortModel = (a) => [a.provider, a.model?.replace(/^claude-/, ''), a.effort].filter(Boolean).join(' ');

function agentLine(a, now, tick) {
  const glyph = a.dryRun ? dim('◌') : {
    done: green('✔'), failed: red('✖'), aborted: red('⊘'), running: cyan(SPINNER[tick % SPINNER.length]), queued: dim('·'),
  }[a.status];
  const time = a.status === 'queued' ? 'queued' : fmtDur((a.endedAt ?? now) - (a.startedAt ?? a.queuedAt));
  const parts = [`${glyph} ${dim(a.id)} ${a.label.padEnd(32).slice(0, 32)} ${dim(shortModel(a).padEnd(22).slice(0, 22))} ${time.padStart(7)}`];
  if (a.dryRun) parts.push(dim('dry run, not executed'));
  else if (a.cached) parts.push(dim('cached'));
  else if (a.usage) parts.push(dim(`${fmtTokens(a.usage.in)} in · ${fmtTokens(a.usage.out)} out`));
  if (a.status === 'running' && a.activity) parts.push(dim(`$ ${a.activity.slice(0, 50)}`));
  if (a.attempts > 1) parts.push(dim(`(attempt ${a.attempts})`));
  if (a.status === 'failed' && a.error) parts.push(red(a.error.slice(0, 90)));
  if (a.worktree) parts.push(dim(`changes in ${path.basename(path.dirname(a.worktree))}/${path.basename(a.worktree)}`));
  return `  ${parts.join('  ')}`;
}

export function renderState(state, { now = Date.now(), tick = 0 } = {}) {
  const agents = [...state.agents.values()];
  const status = state.status ?? state.end?.status ?? 'running';
  const tag = { done: green, running: cyan }[status] ?? red;
  const lines = [`${bold(`crossflow · ${state.run?.name ?? 'run'}`)} ${dim(`(${state.run?.runId ?? '?'})`)}  ${fmtDur((state.end?.t ?? now) - (state.run?.t ?? now))}  ${tag(`[${status}]`)}`];
  if (state.priorSegments) lines.push(dim(`│ resumed: ${state.priorAgents} agent(s) in ${state.priorSegments} earlier part(s) not shown`));
  for (const entry of state.logs.slice(-4)) lines.push(dim(`│ ${entry.message.slice(0, 140)}`));
  for (const title of [...state.phases, null]) {
    const members = agents.filter((a) => a.phase === title);
    if (!members.length) continue;
    if (title !== null) lines.push(bold(`├─ ${title}`));
    for (const a of members) lines.push(agentLine(a, now, tick));
  }
  const done = agents.filter((a) => a.status === 'done' && !a.dryRun).length;
  const failed = agents.filter((a) => a.status === 'failed' || a.status === 'aborted').length;
  const sum = agents.reduce((total, a) => (a.usage ? add(total, a.usage) : total), NO_USAGE);
  lines.push(bold(`└─ ${done}/${agents.length} done${failed ? ` · ${red(`${failed} failed`)}` : ''} · ${fmtTokens(sum.in)} in (${fmtTokens(sum.cachedIn)} cached) / ${fmtTokens(sum.out)} out`));
  for (const [provider, l] of Object.entries(state.limits)) {
    if (l.used != null) lines.push(dim(`   ${provider} plan: ${Math.round(l.used * 100)}% of the ${String(l.window).replace(/_/g, ' ')} limit used`));
  }
  if (state.end?.error) lines.push(red(`   run error: ${state.end.error}`));
  return lines.join('\n');
}

export function stateAsJson(state) {
  const agents = [...state.agents.values()].map(({ finishedAttempts, ...a }) => a);
  return {
    runId: state.run?.runId ?? null, name: state.run?.name ?? null, status: state.status,
    priorSegments: state.priorSegments, priorAgents: state.priorAgents, limits: state.limits,
    tokens: agents.reduce((n, a) => n + billable(a.usage), 0),
    agents, logs: state.logs.map((l) => l.message),
  };
}

// Redraws once a second until the run ends. On a pipe it prints a plain line per change instead, so
// another agent can follow along without control codes.
export async function watchRun(load) {
  const tty = process.stdout.isTTY;
  let seen = '';
  for (let tick = 0; ; tick += 1) {
    const state = load();
    if (tty) process.stdout.write(`\x1b[2J\x1b[H${state.run ? renderState(state, { tick }) : 'waiting for the run to start'}\n${dim('ctrl-c stops watching, not the run')}\n`);
    else {
      const now = [...state.agents.values()].map((a) => `${a.status.padEnd(7)} ${a.id} ${a.label}`).join('\n');
      const before = new Set(seen.split('\n'));
      for (const line of now.split('\n')) if (line && !before.has(line)) process.stdout.write(`${line}\n`);
      seen = now;
    }
    if (state.status !== 'running') {
      if (!tty) process.stdout.write(`${renderState(state)}\n`);
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
