// agent-workflow.test.mjs — static validator, loop-safety invariants, and
// mode-resolution tests for `.tmux-teams/workflow.json` (`mode: "agent"`).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  AGENT_WORKFLOW_FILE,
  AGENT_WORKFLOW_SCHEMA,
  AGENT_WORKFLOW_VERSION,
  buildDefaultAgentWorkflow,
  readAgentWorkflow,
  resolveProjectWorkflowMode,
  validateAgentWorkflow,
} from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-workflow.mjs'

const SCRIPT_PATH = fileURLToPath(
  new URL('../plugins/tmux-teams/skills/tmux-teams/scripts/agent-workflow.mjs', import.meta.url),
)

function clone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

function withTempRepo(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('default buildDefaultAgentWorkflow validates cleanly with zero warnings and deterministic digest', () => {
  const rawA = buildDefaultAgentWorkflow({ projectId: 'demo-app' })
  const rawB = buildDefaultAgentWorkflow({ projectId: 'demo-app' })

  const resA = validateAgentWorkflow(rawA)
  const resB = validateAgentWorkflow(rawB)

  assert.equal(resA.ok, true, resA.reason)
  assert.deepEqual(resA.warnings, [])
  assert.equal(resA.value.schema, AGENT_WORKFLOW_SCHEMA)
  assert.equal(resA.value.version, AGENT_WORKFLOW_VERSION)
  assert.equal(resA.value.mode, 'agent')
  assert.ok('party-auto' in resA.value.workflows)
  assert.ok('quick-fix' in resA.value.workflows)
  assert.match(resA.value.source_digest, /^sha256:[0-9a-f]{64}$/)
  assert.equal(resA.value.source_digest, resB.value.source_digest)
})

test('rejects unbounded cycles while permitting bounded cycles with max_revisits', () => {
  const unbounded = buildDefaultAgentWorkflow()
  const verifyFailEdge = unbounded.workflows['quick-fix'].edges.find(
    (e) => e.from === 'verify' && e.to === 'implement',
  )
  delete verifyFailEdge.max_revisits

  const badRes = validateAgentWorkflow(unbounded)
  assert.equal(badRes.ok, false)
  assert.match(badRes.reason, /unbounded cycle/i)
  assert.match(badRes.reason, /implement/)
  assert.match(badRes.reason, /verify/)

  // Nested cycles: outer cycle bounded, inner cycle unbounded -> still rejected
  const nested = buildDefaultAgentWorkflow()
  const partyVerifyFail = nested.workflows['party-auto'].edges.find(
    (e) => e.from === 'verify' && e.to === 'implement',
  )
  delete partyVerifyFail.max_revisits

  const nestedRes = validateAgentWorkflow(nested)
  assert.equal(nestedRes.ok, false)
  assert.match(nestedRes.reason, /unbounded cycle/i)
})

test('rejects missing outcome coverage, duplicate (from, when), terminal outgoing edge, and dead-end nodes', () => {
  // 1. Missing outcome coverage
  const missingOutcome = buildDefaultAgentWorkflow()
  missingOutcome.workflows['quick-fix'].edges = missingOutcome.workflows['quick-fix'].edges.filter(
    (e) => !(e.from === 'verify' && e.when === 'fail'),
  )
  const resMissing = validateAgentWorkflow(missingOutcome)
  assert.equal(resMissing.ok, false)
  assert.match(resMissing.reason, /missing outgoing edge for outcome "fail"/)

  // 2. Duplicate (from, when)
  const dupEdge = buildDefaultAgentWorkflow()
  dupEdge.workflows['quick-fix'].edges.push({ from: 'implement', to: 'halted', when: 'done' })
  const resDup = validateAgentWorkflow(dupEdge)
  assert.equal(resDup.ok, false)
  assert.match(resDup.reason, /duplicate outgoing edge for \(implement, done\)/)

  // 3. Terminal node with outgoing edge
  const termOut = buildDefaultAgentWorkflow()
  termOut.workflows['quick-fix'].edges.push({ from: 'done', to: 'implement', when: 'loop' })
  const resTerm = validateAgentWorkflow(termOut)
  assert.equal(resTerm.ok, false)
  assert.match(resTerm.reason, /terminal node done cannot have outgoing edges/)

  // 4. Dead-end node with no path to any terminal (self-loop only with max_revisits)
  const deadEnd = clone(buildDefaultAgentWorkflow())
  deadEnd.workflows['quick-fix'] = {
    entry: 'implement',
    nodes: {
      implement: { type: 'agent', agent: 'dev', outcomes: ['done', 'blocked'] },
      trap: { type: 'agent', agent: 'analyst', outcomes: ['retry'] },
      halted: { type: 'terminal', status: 'blocked' },
    },
    edges: [
      { from: 'implement', to: 'trap', when: 'done' },
      { from: 'implement', to: 'halted', when: 'blocked' },
      { from: 'trap', to: 'trap', when: 'retry', max_revisits: 2 },
    ],
  }
  const resDead = validateAgentWorkflow(deadEnd)
  assert.equal(resDead.ok, false)
  assert.match(resDead.reason, /node trap is a dead-end with no path to any terminal node/)
})

test('enforces Evidence over Attestation: agent cannot transition directly to completed terminal, but may transition to blocked terminal', () => {
  const selfAttest = clone(buildDefaultAgentWorkflow())
  selfAttest.workflows['quick-fix'] = {
    entry: 'implement',
    nodes: {
      implement: { type: 'agent', agent: 'dev', outcomes: ['done', 'blocked'] },
      done: { type: 'terminal', status: 'completed' },
      halted: { type: 'terminal', status: 'blocked' },
    },
    edges: [
      { from: 'implement', to: 'done', when: 'done' },
      { from: 'implement', to: 'halted', when: 'blocked' },
    ],
  }
  const res = validateAgentWorkflow(selfAttest)
  assert.equal(res.ok, false)
  assert.match(res.reason, /violates evidence over attestation/)
  assert.match(res.reason, /implement/)

  // Allowed when going through command/review_gate, or directly to blocked terminal
  const onlyBlocked = clone(buildDefaultAgentWorkflow())
  onlyBlocked.workflows['quick-fix'] = {
    entry: 'implement',
    nodes: {
      implement: { type: 'agent', agent: 'dev', outcomes: ['done', 'blocked'] },
      verify: { type: 'command', command: ['node', '--test'] },
      done: { type: 'terminal', status: 'completed' },
      halted: { type: 'terminal', status: 'blocked' },
    },
    edges: [
      { from: 'implement', to: 'verify', when: 'done' },
      { from: 'implement', to: 'halted', when: 'blocked' },
      { from: 'verify', to: 'done', when: 'pass' },
      { from: 'verify', to: 'implement', when: 'fail', max_revisits: 2 },
    ],
  }
  assert.equal(validateAgentWorkflow(onlyBlocked).ok, true)
})

test('enforces referential integrity, strict keys, prohibited models, and rejects reasoning_effort on agy', () => {
  // Unknown agent ref
  const badAgentRef = buildDefaultAgentWorkflow()
  badAgentRef.workflows['quick-fix'].nodes.implement.agent = 'ghost'
  assert.match(validateAgentWorkflow(badAgentRef).reason, /references unknown agent "ghost"/)

  // Unknown top-level / agent / node / edge keys
  const badTop = { ...buildDefaultAgentWorkflow(), extra: 1 }
  assert.match(validateAgentWorkflow(badTop).reason, /unknown key "extra"/)

  const badAgentKey = buildDefaultAgentWorkflow()
  badAgentKey.agents.dev.extra_field = true
  assert.match(validateAgentWorkflow(badAgentKey).reason, /declares unknown key "extra_field"/)

  const badNodeKey = buildDefaultAgentWorkflow()
  badNodeKey.workflows['quick-fix'].nodes.verify.extra = 'x'
  assert.match(validateAgentWorkflow(badNodeKey).reason, /declares unknown key "extra"/)

  const badEdgeKey = buildDefaultAgentWorkflow()
  badEdgeKey.workflows['quick-fix'].edges[0].extra = 'y'
  assert.match(validateAgentWorkflow(badEdgeKey).reason, /edge declares unknown key "extra"/)

  // Prohibited model rejected
  const badModel = buildDefaultAgentWorkflow()
  badModel.agents.analyst.model = 'gemini-3.1-pro-high'
  assert.match(validateAgentWorkflow(badModel).reason, /prohibited model/)

  // reasoning_effort on agy rejected
  const agyEffort = buildDefaultAgentWorkflow()
  agyEffort.agents.analyst = {
    role: 'bmad-analyst',
    adapter: 'agy',
    model: 'gemini-pro-orchestrator-neon',
    reasoning_effort: 'high',
    execution_mode: 'read-only',
  }
  assert.match(validateAgentWorkflow(agyEffort).reason, /reasoning_effort.*unsupported on agy/)
})

test('emits budget coherence warning when worst-case hops exceed limits.max_hops', () => {
  const highBudget = buildDefaultAgentWorkflow()
  const verifyFail = highBudget.workflows['party-auto'].edges.find(
    (e) => e.from === 'verify' && e.to === 'implement',
  )
  verifyFail.max_revisits = 16

  const res = validateAgentWorkflow(highBudget)
  assert.equal(res.ok, true, res.reason)
  assert.equal(res.warnings.length, 1)
  assert.match(res.warnings[0], /party-auto/)
  assert.match(res.warnings[0], /limits\.max_hops \(40\)/)
})

test('readAgentWorkflow handles absent vs invalid JSON fail-closed vs valid workflow', () => {
  withTempRepo('agent-wf-read-', (repo) => {
    const absent = readAgentWorkflow(repo)
    assert.equal(absent.ok, false)
    assert.equal(absent.absent, true)
    assert.equal(absent.source, 'absent')

    const dir = join(repo, '.tmux-teams')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, AGENT_WORKFLOW_FILE), '{not-valid-json', 'utf8')

    const corrupt = readAgentWorkflow(repo)
    assert.equal(corrupt.ok, false)
    assert.equal(corrupt.absent, false)
    assert.match(corrupt.reason, /not valid JSON/)

    writeFileSync(join(dir, AGENT_WORKFLOW_FILE), JSON.stringify(buildDefaultAgentWorkflow()), 'utf8')
    const valid = readAgentWorkflow(repo)
    assert.equal(valid.ok, true, valid.reason)
    assert.equal(valid.absent, false)
    assert.equal(valid.source, AGENT_WORKFLOW_FILE)
  })
})

test('resolveProjectWorkflowMode covers team-only, agent-only, both (agent default / explicit team), neither, and mismatch fail-fast', () => {
  // Neither present
  withTempRepo('wf-mode-none-', (repo) => {
    const res = resolveProjectWorkflowMode(repo)
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'none')

    const failAgent = resolveProjectWorkflowMode(repo, { mode: 'agent' })
    assert.equal(failAgent.ok, false)
    assert.match(failAgent.reason, /workflow\.json is absent/)

    const failTeam = resolveProjectWorkflowMode(repo, { mode: 'team' })
    assert.equal(failTeam.ok, false)
    assert.match(failTeam.reason, /graph\.json is absent/)
  })

  // Team only (graph.json)
  withTempRepo('wf-mode-team-', (repo) => {
    mkdirSync(join(repo, '.tmux-teams'), { recursive: true })
    writeFileSync(join(repo, '.tmux-teams', 'graph.json'), '{}', 'utf8')

    const def = resolveProjectWorkflowMode(repo)
    assert.equal(def.ok, true)
    assert.equal(def.mode, 'team')
    assert.equal(def.file, 'graph.json')

    const mismatch = resolveProjectWorkflowMode(repo, { mode: 'agent' })
    assert.equal(mismatch.ok, false)
    assert.match(mismatch.reason, /workflow\.json is absent/)
  })

  // Agent only (workflow.json)
  withTempRepo('wf-mode-agent-', (repo) => {
    mkdirSync(join(repo, '.tmux-teams'), { recursive: true })
    writeFileSync(join(repo, '.tmux-teams', AGENT_WORKFLOW_FILE), '{}', 'utf8')

    const def = resolveProjectWorkflowMode(repo)
    assert.equal(def.ok, true)
    assert.equal(def.mode, 'agent')
    assert.equal(def.file, AGENT_WORKFLOW_FILE)

    const mismatch = resolveProjectWorkflowMode(repo, { mode: 'team' })
    assert.equal(mismatch.ok, false)
    assert.match(mismatch.reason, /graph\.json is absent/)
  })

  // Both present -> agent default, explicit --mode team works
  withTempRepo('wf-mode-both-', (repo) => {
    mkdirSync(join(repo, '.tmux-teams'), { recursive: true })
    writeFileSync(join(repo, '.tmux-teams', AGENT_WORKFLOW_FILE), '{}', 'utf8')
    writeFileSync(join(repo, '.tmux-teams', 'graph.json'), '{}', 'utf8')

    const def = resolveProjectWorkflowMode(repo)
    assert.equal(def.ok, true)
    assert.equal(def.mode, 'agent')
    assert.equal(def.hasAgent, true)
    assert.equal(def.hasTeam, true)

    const explicitTeam = resolveProjectWorkflowMode(repo, { mode: 'team' })
    assert.equal(explicitTeam.ok, true)
    assert.equal(explicitTeam.mode, 'team')
    assert.equal(explicitTeam.file, 'graph.json')
  })
})

test('CLI check and mode run cleanly from a working directory with spaces in its path', () => {
  withTempRepo('agent workflow spaces ', (repo) => {
    // Absent -> check exits 1
    const resAbsent = spawnSync(process.execPath, [SCRIPT_PATH, 'check', repo], {
      cwd: repo,
      encoding: 'utf8',
    })
    assert.equal(resAbsent.status, 1)
    assert.match(resAbsent.stderr, /workflow\.json is absent/)

    // Write valid workflow.json -> check exits 0
    mkdirSync(join(repo, '.tmux-teams'), { recursive: true })
    writeFileSync(
      join(repo, '.tmux-teams', AGENT_WORKFLOW_FILE),
      JSON.stringify(buildDefaultAgentWorkflow({ projectId: 'space-repo' })),
      'utf8',
    )

    const resValid = spawnSync(process.execPath, [SCRIPT_PATH, 'check', repo], {
      cwd: repo,
      encoding: 'utf8',
    })
    assert.equal(resValid.status, 0, resValid.stderr)
    assert.match(resValid.stdout, /^ok \(workflow\.json\): 2 workflows, 3 agents/)

    const resMode = spawnSync(process.execPath, [SCRIPT_PATH, 'mode', repo, '--json'], {
      cwd: repo,
      encoding: 'utf8',
    })
    assert.equal(resMode.status, 0, resMode.stderr)
    const parsed = JSON.parse(resMode.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.mode, 'agent')
    assert.equal(parsed.file, 'workflow.json')
  })
})
