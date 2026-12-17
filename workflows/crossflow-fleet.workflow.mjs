// Gives crossflow agents their own rows in Claude Code's footer and /workflows view.
//
// Each agent gets a small native helper that runs `crossflow solo` once and passes its JSON back.
// Run with the Workflow tool:
//   Workflow({ scriptPath: '<absolute path to this file>', args: {
//     target: '/abs/repo',
//     agents: [{ label, provider: 'codex' | 'claude', promptFile: '/abs/brief.md', sandbox?, model?, effort?,
//                schemaFile?, tools?, isolation?, timeoutMs?, retries? }],
//     command?: 'crossflow'   // or "node /abs/run.mjs" when crossflow is not on PATH
//   } })
// An agent must finish inside one helper Bash call (about 9 minutes). Longer work belongs in
// `crossflow run` or `crossflow fleet` as a background command.
export const meta = {
  name: 'crossflow-fleet',
  description: 'Run Codex or Claude CLI agents as native workflow rows',
  whenToUse: 'When crossflow agents should be visible in the footer and /workflows.',
  phases: [{ title: 'Crossflow fleet' }],
}

const input = typeof args === 'string' ? JSON.parse(args) : args
if (!input || typeof input.target !== 'string' || !Array.isArray(input.agents) || input.agents.length === 0) {
  throw new Error('crossflow-fleet needs args { target, agents: [{ label, provider, promptFile, ... }] }')
}
// fleet-cap: 30 (one haiku helper per agent; a larger fleet belongs in a run script)
const MAX_AGENTS = 30
if (input.agents.length > MAX_AGENTS) throw new Error(`crossflow-fleet takes at most ${MAX_AGENTS} agents (got ${input.agents.length})`)

const BASH_TIMEOUT_MS = 590000
const DEADLINE_MS = 560000 // crossflow always answers before the helper's Bash call runs out
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

// Checked before anything launches: a throw inside parallel() would only lose that one agent.
const jobs = input.agents.map((a, i) => {
  const label = String(a.label ?? `agent ${i + 1}`)
  if (!a.provider || !a.promptFile) throw new Error(`crossflow-fleet: "${label}" needs a provider and a promptFile`)
  const flags = {
    provider: a.provider, target: input.target, label, 'prompt-file': a.promptFile, sandbox: a.sandbox, model: a.model,
    effort: a.effort, tools: a.tools, isolation: a.isolation, 'schema-file': a.schemaFile,
    'timeout-ms': a.timeoutMs ?? 480000, retries: a.retries ?? 1, 'deadline-ms': DEADLINE_MS,
  }
  const set = Object.entries(flags).filter(([, v]) => v !== undefined && v !== null)
  return { label, provider: a.provider, cmd: `${input.command ?? 'crossflow'} solo ${set.map(([k, v]) => `--${k} ${q(v)}`).join(' ')}` }
})

phase('Crossflow fleet')
const reports = await parallel(jobs.map(({ label, provider, cmd }) => () => agent(
  `You are a relay for ONE external agent. Run its command and pass its answer back. Do not attempt the task yourself, do not explore the repo, do not change anything.

Run this exact command with Bash, with the Bash timeout set to ${BASH_TIMEOUT_MS} ms:
${cmd}

It prints ONE JSON object to stdout when the agent finishes. A non-zero exit with a JSON body is still a valid report. Run it once only. If it prints no JSON at all, report ${JSON.stringify({ status: 'failed', label, error: 'LAST_LINE' })} with LAST_LINE replaced by the last line the command printed (it starts with "crossflow:"), or by "the helper got no answer" if it printed nothing.

Return AS YOUR FINAL TEXT exactly the JSON object printed on stdout: verbatim, no commentary, no code fences.`,
  // Pure relay, no reasoning: the cheapest tier is right.
  { label: `${provider}:${label}`, phase: 'Crossflow fleet', model: 'haiku', effort: 'low' },
)))

const delivered = reports.filter(Boolean)
log(`${delivered.length}/${jobs.length} agents reported`)
return { reports: delivered }
