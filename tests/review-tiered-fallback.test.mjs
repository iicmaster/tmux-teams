import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareReviewPacket, ReviewTransportError } from '../plugins/tmux-teams/skills/party-mode/scripts/acp-review-client.mjs'
import { runReviewGate } from '../plugins/tmux-teams/skills/party-mode/scripts/review-gate.mjs'
import { REVIEW_PROFILES } from '../plugins/tmux-teams/skills/party-mode/scripts/review-profiles.mjs'
import {
  TIERED_REVIEW_MATRIX,
  createReviewPlan,
  planFallback,
} from '../plugins/tmux-teams/skills/party-mode/scripts/review-policy.mjs'
import { parseTaskRunArgs } from '../plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs'

const packet = (primary = 'openai') => ({
  primary,
  objective: 'verify tiered 3-model review gate fallback',
  artifact: { title: 'tiered-fallback' },
})

const validReview = {
  schema_version: 1,
  verdict: 'PASS',
  assessment: 'The supplied evidence passes every verification criterion without findings.',
  findings: [],
  residual_risks: [],
}

function mockRunnerResult(profile, staticPacket) {
  const isAgy = profile.provider === 'google-antigravity'
  return {
    profile: profile.id,
    provider: profile.provider,
    model: profile.model,
    displayModel: profile.displayModel ?? `${profile.provider}/${profile.model}`,
    mode: profile.reviewMode ?? 'plan',
    acknowledgements: Object.fromEntries(
      Object.entries(profile.config ?? {}).map(([id, value]) => [id, { value, source: 'session_config' }]),
    ),
    isolation: {
      workspace: 'temporary',
      targetRepositoryCwd: false,
      targetRepositoryHidden: false,
      hostRootBaseReadOnly: false,
      hostDataRootsMasked: false,
      hostProcessNamespaceIsolated: false,
      mcpServers: 0,
      builtInToolsRequested: false,
      toolCallsObserved: 0,
      reasoningUpdatesObserved: isAgy ? 2 : 0,
      safeRuntimeReadsObserved: 0,
      safeWorkspaceReadsObserved: 0,
      temporaryModelSettings: Boolean(profile.sessionSettings),
      hostProviderHomeVisible: true,
      ephemeralProviderStateWritable: false,
      hostProviderStatePersistent: true,
      providerMayPersistRemoteState: true,
      networkSharedWithHost: true,
      acpPermissionRequests: 'deny',
    },
    review: validReview,
    inputHash: prepareReviewPacket(staticPacket).inputHash,
    provenance: `review-runner:test-${profile.id}`,
    packetBytes: 128,
  }
}

test('createReviewPlan in tiered mode seats the exact 3x3 tier combos across any primary and rejects bad tier', () => {
  const def = createReviewPlan('openai', { policyMode: 'tiered' })
  assert.equal(def.blocked, false)
  assert.equal(def.tier, 'default')
  assert.deepEqual(def.reviewers, [TIERED_REVIEW_MATRIX.default.codex, TIERED_REVIEW_MATRIX.default.claude, TIERED_REVIEW_MATRIX.default.agy])
  assert.deepEqual(def.reviewers, ['codexSol', 'claude', 'agy'])

  const top = createReviewPlan('gemini-4-hydrogen-xhigh', { policyMode: 'tiered', tier: 'top' })
  assert.equal(top.blocked, false)
  assert.equal(top.tier, 'top')
  assert.deepEqual(top.reviewers, ['codexAstra', 'claudeFable', 'agyCarbon'])

  const base = createReviewPlan('deepseek', { policyMode: 'tiered', tier: 'base' })
  assert.equal(base.blocked, false)
  assert.equal(base.tier, 'base')
  assert.deepEqual(base.reviewers, ['codex', 'claudeSonnet', 'agyHydrogen'])

  const badTier = createReviewPlan('openai', { policyMode: 'tiered', tier: 'ultra-mega' })
  assert.equal(badTier.blocked, true)
  assert.equal(badTier.reason, 'unsupported review tier')
})

test('tiered planFallback downgrades within failed provider first (default -> base -> top)', () => {
  const plan = createReviewPlan('claude', { policyMode: 'tiered', tier: 'default' })

  // Codex column: sol -> luna -> astra
  const codexStep1 = planFallback(plan, 'codexSol')
  assert.equal(codexStep1.blocked, false)
  assert.equal(codexStep1.replaced.replacement, 'codex')
  const codexStep2 = planFallback(codexStep1, 'codex')
  assert.equal(codexStep2.blocked, false)
  assert.equal(codexStep2.replaced.replacement, 'codexAstra')

  // Claude column: opus -> sonnet -> fable
  const claudeStep1 = planFallback(plan, 'claude')
  assert.equal(claudeStep1.blocked, false)
  assert.equal(claudeStep1.replaced.replacement, 'claudeSonnet')
  const claudeStep2 = planFallback(claudeStep1, 'claudeSonnet')
  assert.equal(claudeStep2.blocked, false)
  assert.equal(claudeStep2.replaced.replacement, 'claudeFable')

  // AGY column: neon -> hydrogen -> carbon
  const agyStep1 = planFallback(plan, 'agy')
  assert.equal(agyStep1.blocked, false)
  assert.equal(agyStep1.replaced.replacement, 'agyHydrogen')
  const agyStep2 = planFallback(agyStep1, 'agyHydrogen')
  assert.equal(agyStep2.blocked, false)
  assert.equal(agyStep2.replaced.replacement, 'agyCarbon')

  // Top tier downgrades top -> default -> base
  const topPlan = createReviewPlan('openai', { policyMode: 'tiered', tier: 'top' })
  const top1 = planFallback(topPlan, 'codexAstra')
  assert.equal(top1.replaced.replacement, 'codexSol')
  const top2 = planFallback(top1, 'codexSol')
  assert.equal(top2.replaced.replacement, 'codex')
})

test('tiered planFallback cross-mixes paid models before touching opencode free seats', () => {
  let plan = createReviewPlan('openai', { policyMode: 'tiered', tier: 'default' })
  // Exhaust entire codex column: codexSol -> codex -> codexAstra
  plan = planFallback(plan, 'codexSol')
  assert.equal(plan.replaced.replacement, 'codex')
  plan = planFallback(plan, 'codex')
  assert.equal(plan.replaced.replacement, 'codexAstra')

  // When codexAstra also fails, it MUST cross-mix to paid claude/agy models (not opencode yet)
  plan = planFallback(plan, 'codexAstra')
  assert.equal(plan.blocked, false)
  assert.equal(plan.replaced.replacement, 'claudeSonnet')
  assert.deepEqual(plan.reviewers, ['claudeSonnet', 'claude', 'agy'])

  // Fail remaining paid backups one by one until none remain outside seated [claude, agy]
  plan = planFallback(plan, 'claudeSonnet')
  assert.equal(plan.replaced.replacement, 'claudeFable')
  plan = planFallback(plan, 'claudeFable')
  assert.equal(plan.replaced.replacement, 'agyHydrogen')
  plan = planFallback(plan, 'agyHydrogen')
  assert.equal(plan.replaced.replacement, 'agyCarbon')

  // Now all 9 paid seats have been tried/seated except claude and agy -> NEXT failure MUST pull opencode free
  plan = planFallback(plan, 'agyCarbon')
  assert.equal(plan.blocked, false)
  assert.equal(plan.replaced.replacement, 'opencode')
  assert.deepEqual(plan.reviewers, ['opencode', 'claude', 'agy'])
})

test('runReviewGate tiered mode supports top-tier agyCarbon reasoning updates and AGY fallback to hydrogen', async () => {
  const pkt = packet('openai')
  const launchedTop = []
  const topReport = await runReviewGate(pkt, {
    policyMode: 'tiered',
    tier: 'top',
    buildProfileEnv: () => ({}),
    runAcpReview: async ({ profile }) => {
      launchedTop.push(profile.id)
      return mockRunnerResult(profile, pkt)
    },
  })
  assert.equal(topReport.ok, true)
  assert.equal(topReport.singleProviderQuorum, false)
  assert.deepEqual(topReport.route, ['codexAstra', 'claudeFable', 'agyCarbon'])
  assert.deepEqual(launchedTop, ['codexAstra', 'claudeFable', 'agyCarbon'])

  // Fail primary AGY neon -> automatically falls back to agyHydrogen and passes
  const launchedFallback = []
  const fallbackReport = await runReviewGate(pkt, {
    policyMode: 'tiered',
    tier: 'default',
    buildProfileEnv: () => ({}),
    runAcpReview: async ({ profile }) => {
      launchedFallback.push(profile.id)
      if (profile.id === 'agy') {
        throw new ReviewTransportError('transport', 'neon quota exhausted')
      }
      return mockRunnerResult(profile, pkt)
    },
  })
  assert.equal(fallbackReport.ok, true)
  assert.equal(fallbackReport.singleProviderQuorum, false)
  assert.deepEqual(fallbackReport.route, ['codexSol', 'claude', 'agyHydrogen'])
  assert.ok(launchedFallback.includes('agyHydrogen'))
})

test('runReviewGate tiered mode fills missing seats from OpenCode free when all paid models fail', async () => {
  const pkt = packet('claude')
  const paidIds = new Set([
    'codexSol', 'codex', 'codexAstra',
    'claude', 'claudeSonnet', 'claudeFable',
    'agy', 'agyHydrogen', 'agyCarbon',
  ])
  const launched = []
  const report = await runReviewGate(pkt, {
    policyMode: 'tiered',
    tier: 'default',
    buildProfileEnv: () => ({}),
    runAcpReview: async ({ profile }) => {
      launched.push(profile.id)
      if (paidIds.has(profile.id)) {
        throw new ReviewTransportError('transport', `${profile.id} quota exhausted`)
      }
      return mockRunnerResult(profile, pkt)
    },
  })
  assert.equal(report.ok, true)
  assert.equal(report.policyMode, 'tiered')
  assert.equal(report.singleProviderQuorum, true)
  assert.deepEqual(report.route, ['opencode', 'opencodeInkling', 'opencodeMimo'])
  for (const paidId of paidIds) {
    assert.ok(launched.includes(paidId), `expected paid seat ${paidId} to be tried before full OpenCode fallback`)
  }
})

test('parseTaskRunArgs parses --review-gate-mode and --review-tier flags', () => {
  const opts = parseTaskRunArgs([
    '--project-root', '/tmp/demo',
    '--review-gate-mode', 'tiered',
    '--review-tier', 'top',
    'Add smoke test',
  ])
  assert.equal(opts.error, undefined)
  assert.equal(opts.reviewGateMode, 'tiered')
  assert.equal(opts.reviewTier, 'top')
  assert.equal(opts.input, 'Add smoke test')
})

test('createReviewPlan in tiered mode excludes exact primary model collision while preserving same-provider distinct models', () => {
  // Primary claude-opus-5-5 collides with default row `claude`, so it must step to claudeSonnet (and never re-seat claude on fallback)
  const opusPlan = createReviewPlan('claude-opus-5-5', { policyMode: 'tiered', tier: 'default' })
  assert.equal(opusPlan.blocked, false)
  assert.deepEqual(opusPlan.reviewers, ['codexSol', 'claudeSonnet', 'agy'])
  assert.ok(opusPlan.excludedSeats.includes('claude'))
  const opusFallback = planFallback(opusPlan, 'claudeSonnet')
  assert.equal(opusFallback.blocked, false)
  assert.equal(opusFallback.replaced.replacement, 'claudeFable')

  // Primary gpt-6.2-sol collides with codexSol -> steps to codex (gpt-6-luna)
  const solPlan = createReviewPlan('gpt-6.2-sol', { policyMode: 'tiered', tier: 'default' })
  assert.equal(solPlan.blocked, false)
  assert.deepEqual(solPlan.reviewers, ['codex', 'claude', 'agy'])

  // Primary gemini-pro-orchestrator-neon collides with agy -> steps to agyHydrogen
  const neonPlan = createReviewPlan('gemini-pro-orchestrator-neon', { policyMode: 'tiered', tier: 'default' })
  assert.equal(neonPlan.blocked, false)
  assert.deepEqual(neonPlan.reviewers, ['codexSol', 'claude', 'agyHydrogen'])

  // Top-tier collision on claude-fable-5-2 -> steps to claude (opus-5.5)
  const fablePlan = createReviewPlan({ family: 'claude', model: 'claude-fable-5-2' }, { policyMode: 'tiered', tier: 'top' })
  assert.equal(fablePlan.blocked, false)
  assert.deepEqual(fablePlan.reviewers, ['codexAstra', 'claude', 'agyCarbon'])
})
