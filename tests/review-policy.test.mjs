import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
import {
  PROVIDER_SECRET_KEYS, REVIEW_PROFILES, ROUTED_PROFILES, assertAdapterPackageBoundToCommand, assertPermittedModel, buildAcpLaunch,
  buildProfileEnv, loadProfileSettings, normalizePrimaryFamily, provenFamilyCollision, provenFamilyKey,
  provenLaunchSignature, validateRoutedEndpoint, assertCompatibleAgyBinary, compareSemver, MINIMUM_AGY_VERSION, agyBinaryVersion,
  trustedAgyBinaryDetailed, trustedAgyBinary,
  AGY_DEFAULT_MODEL, AGY_FALLBACK_MODELS, parseAgyModels, agyAvailableModels, resolveAgyDefaultModel, resetAgyModelsCache,
} from '../plugins/tmux-teams/skills/party-mode/scripts/review-profiles.mjs'
import {
  ROUTES, UNAVAILABLE_RESERVE_SUBSTITUTES, createReviewPlan, findingFingerprint, planFallback, synthesizeReviews, validateReviewOutput,
} from '../plugins/tmux-teams/skills/party-mode/scripts/review-policy.mjs'

const finding = (overrides = {}) => ({
  criterion_id: 'AC-1', category: 'correctness', location: 'src/a.mjs:7',
  summary: 'Missing guard', evidence: 'The branch reaches the mutation without validation.', blocking: true,
  ...overrides,
})
const pass = {
  schema_version: 1,
  verdict: 'PASS',
  assessment: 'All supplied acceptance criteria and evidence were checked.',
  findings: [],
  residual_risks: [],
}
const blocked = {
  schema_version: 1,
  verdict: 'BLOCKED',
  assessment: 'The static packet lacks the evidence required for a review.',
  findings: [],
  residual_risks: ['No live-service behavior was included in the packet.'],
}
const object = (entries) => Object.fromEntries(entries)

// The negative control for the rule, not a restatement of the pin. Asserting
// that `agy.model` equals the right string is what the suite already did while
// the string was the forbidden one — a value test cannot tell a pin from a
// violation. These cases fail if the guard stops rejecting Gemini 3.1.
test('Gemini 3.1 and every model below its family version floor is refused; at or above the floor passes', () => {
  for (const name of [
    'gemini-3.1-pro-high', 'gemini-3.1-pro', 'Gemini 3.1', 'agy/gemini_3.1-flash', 'gemini-3-1-pro-high',
    'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
    'gemini-5-hydrogen-high', 'gemini-hydrogen-high', 'Gemini Hydrogen', 'agy/gemini_4_hydrogen-high',
    // Version floor: sol >= 6.2, astra >= 6.3, terra >= 6.1, luna >= 6.
    'gpt-6-sol', 'GPT-6-SOL', 'gpt-6-sol-fast', 'gpt-6.0-sol', 'gpt-6.1-sol',
    'gpt-6_1_sol', 'gpt-6.1-sol[ultra]', 'gpt-6.1.0-sol', 'gpt-6.0.1-sol', 'gpt-6.01-sol', 'gpt-06.1-sol',
    'gpt-6-astra', 'gpt-6.1-astra', 'gpt-6-1-astra', 'GPT-6.1-ASTRA', 'gpt-06.01-astra',
    'gpt-6.2-astra', 'gpt-6.2.0-astra', 'gpt-06.02-astra', 'gpt-6_2_astra', 'GPT-6.2-ASTRA', 'gpt-6.2-astra[ultra]',
    'gpt-6.1.sol', 'gpt-6.astra', 'gpt-6_1_astra',
    'gpt-5.5-sol', 'gpt-5-sol', 'gpt-6-terra', 'gpt-6.0-terra', 'gpt-6.00-terra', 'gpt-6.0.1-terra', 'gpt-5.9-terra', 'gpt-5-luna', 'gpt-5.1.2-luna', 'gpt-05.9-luna',
    // fable floor 5.2; bare alias, separator-less, and dated pre-5.2 ids are refused.
    'fable-5.1', 'claude-fable-5-1', 'fable-5', 'claude-fable-5[1m]', 'fable',
    'fable5', 'fable5.1', 'fable-5.01', 'fable-05.1', 'claude-fable-5-20260514', 'fable-20260101',
  ]) {
    assert.throws(() => assertPermittedModel(name, 'probe'), /prohibited model on tmux-teams review routes/, name)
  }
  for (const name of [
    'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low',
    'gemini-4-argon-high', 'gemini-4-argon-medium', 'gemini-4-argon-low',
    'gemini-helium-xhigh', 'gemini-helium-high', 'gemini-helium-medium', 'gemini-helium-low',
    'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon',
    'gemini-4-neon-high', 'gemini-4-neon-xhigh',
    'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
    'gemini-3.6-flash-high', 'gemini-3.10-pro', 'gpt-6-luna', 'gpt-6.2-sol',
    'gpt-6.2-sol[ultra]', 'gpt-6.3-astra', 'gpt-6.3-astra[ultra]', 'gpt-6.03-astra', 'gpt-6.10-sol', 'gpt-6.10-astra', 'gpt-6.20-astra', 'gpt-6.100-sol', 'gpt-7-sol', 'gpt-7-astra', 'gpt-61-sol',
    'gpt-6.1-terra', 'gpt-6.10-terra', 'gpt-60-terra', 'gpt-6-luna[max]',
    'fable-5.2', 'fable-5.02', 'fable-05.2', 'claude-fable-5-2[1m]', 'claude-fable-5-2-20261119', 'fable-5.10', 'fable-5.100', 'fable-6', 'fable-06', 'fable-100', 'fabled', null,
  ]) {
    assert.equal(assertPermittedModel(name, 'probe'), name)
  }
  for (const profile of Object.values(REVIEW_PROFILES)) {
    assert.doesNotThrow(() => assertPermittedModel(profile.config?.model, profile.id))
  }
})

test('immutable ACP profiles pin providers, models, argv, and AGY plan mode', () => {
  assert.ok(Object.isFrozen(REVIEW_PROFILES))
  assert.deepEqual(REVIEW_PROFILES.agy.command, ['bunx', 'antigravity-acp@1.2.0'])
  assert.deepEqual(REVIEW_PROFILES.kimi.command, ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.61.0'])
  assert.deepEqual(REVIEW_PROFILES.zai.command, ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.61.0'])
  assert.deepEqual(REVIEW_PROFILES.qwen.command, ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.61.0'])
  assert.deepEqual(REVIEW_PROFILES.claude.command, ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.61.0'])
  assert.deepEqual(REVIEW_PROFILES.codex.command, ['npx', '-y', '@agentclientprotocol/codex-acp@2.7.0'])
  assert.deepEqual(REVIEW_PROFILES.agy.config, { model: 'gemini-pro-orchestrator-neon', mode: 'plan' })
  assert.equal(REVIEW_PROFILES.agy.displayModel, 'agy/gemini-pro-orchestrator-neon')
  assert.deepEqual(REVIEW_PROFILES.kimi.config, { model: 'opus', mode: 'plan' })
  assert.equal(REVIEW_PROFILES.kimi.displayModel, 'kimi/opus')
  assert.deepEqual(REVIEW_PROFILES.qwen.config, { model: 'qwen3.8-max-preview', mode: 'plan' })
  assert.equal(REVIEW_PROFILES.qwen.displayModel, 'qwen/qwen3.8-max-preview')
  // A routed lane's family label is backed by a parent-verified endpoint pin.
  assert.equal(REVIEW_PROFILES.zai.endpoint.host, 'api.z.ai')
  assert.equal(REVIEW_PROFILES.qwen.endpoint.host, 'token-plan.ap-southeast-1.maas.aliyuncs.com')
  assert.equal(REVIEW_PROFILES.zai.claudeExecutable, 'claude-zai')
  assert.equal(REVIEW_PROFILES.qwen.claudeExecutable, 'claude-qwen')
  assert.equal(REVIEW_PROFILES.claude.claudeExecutable, undefined)
  assert.deepEqual(REVIEW_PROFILES.zai.config, { model: 'glm-5.2', mode: 'default' })
  assert.equal(REVIEW_PROFILES.zai.thinkingBudgetTokens, 4096)
  assert.deepEqual(REVIEW_PROFILES.codex.config, {
    model: 'gpt-6-luna',
    reasoning_effort: 'max',
    mode: 'read-only',
    collaboration_mode: 'plan',
  })
  // Plan mode everywhere EXCEPT one named lane. glm-5.2 cannot hold plan mode
  // and the JSON-only protocol at once, so zai declares `default` — and that
  // exception is written here, by name, because a blanket `every()` would have
  // gone green the day a second lane quietly downgraded itself. What kept plan
  // mode safe is enforced separately and still applies to zai: no MCP servers,
  // every permission request denied, a run that observed a tool call refused.
  for (const [id, profile] of Object.entries(REVIEW_PROFILES)) {
    assert.equal(profile.reviewMode, id === 'zai' ? 'default' : 'plan', `${id} review mode`)
  }
})

test('primary normalization is robust and blocks Gemini/unknown primaries', () => {
  const cases = [
    [' GPT-6.2-sol ', 'openai'], [{ provider: 'Anthropic', model: 'x' }, 'claude'],
    ['kimi-k3', 'kimi'], ['claude-kimi', 'kimi'], ['claude-qwen', 'qwen'], ['claude-zai', 'zai'],
    ['qwen3.8-max-preview', 'qwen'],
    ['GLM-5.2', 'zai'], ['google-antigravity', 'gemini'], ['?', 'unknown'],
  ]
  for (const [input, expected] of cases) assert.equal(normalizePrimaryFamily(input), expected)
  for (const input of ['gemini', 'agy', 'mystery']) assert.equal(createReviewPlan(input).blocked, true)
  const conflicting = createReviewPlan({ family: 'openai', model: 'gemini-3.1-pro' })
  assert.equal(conflicting.blocked, true)
  assert.match(conflicting.reason, /conflicting primary families/)
})

test('mixed-family text in one primary field fails closed instead of selecting the first match', () => {
  for (const primary of [
    'gpt-6.2-sol claude-opus-5-5',
    'codex+claude',
    'kimi-code/k3 + glm-5.2',
  ]) {
    assert.equal(normalizePrimaryFamily(primary), 'unknown')
    assert.equal(createReviewPlan({ primary }).blocked, true)
  }
  assert.equal(normalizePrimaryFamily('claude-kimi acp'), 'kimi')
  assert.equal(normalizePrimaryFamily('claude-qwen acp'), 'qwen')
  assert.equal(normalizePrimaryFamily('claude-zai-acp'), 'zai')
})

test('each deterministic route yields exactly three distinct non-primary families with AGY final', () => {
  for (const [primary, route] of Object.entries(ROUTES)) {
    const plan = createReviewPlan(primary)
    assert.equal(plan.blocked, false)
    assert.equal(plan.reviewers.length, 3)
    assert.equal(plan.reviewers.at(-1), 'agy')
    assert.deepEqual(new Set(plan.reviewers), new Set(route.reviewers))
    const families = plan.reviewers.map(id => REVIEW_PROFILES[id].family)
    assert.equal(new Set(families).size, 3)
    assert.ok(families.every(family => family !== primary))
  }
})

// Superseded by Master 2026-11-17: kimi/zai/qwen retired, claude reseated,
// opencode free-seat ladder replaces the claude->zai availability alias.
// The replacement policy is covered by tests/review-advisor-seats.test.mjs.
test.skip('fallback routes unavailable direct Claude through claude-zai only when all panel invariants hold', () => {
  assert.deepEqual(UNAVAILABLE_RESERVE_SUBSTITUTES, { claude: 'zai' })
  const openai = createReviewPlan('openai')
  assert.match(planFallback(openai, 'qwen').reason, /duplicate/)
  assert.match(planFallback(openai, 'zai').reason, /retry/)

  // The kimi route seats the local 9Router lane in place of zai since
  // 2026-08-24 (hosts whose only reviewer upstream is the loopback gateway);
  // the failed-lane assertions follow the route as it now is.
  // ninerouter declares family `zai`, so a ninerouter failure CAN fall back to
  // the claude→zai availability alias (three families still hold); but a codex
  // failure cannot — zai would sit beside ninerouter, same declared family.
  const kimi = createReviewPlan('kimi')
  assert.deepEqual(kimi.reviewers, ['codex', 'ninerouter', 'agy'])
  assert.match(planFallback(kimi, 'codex').reason, /diversity/)
  const nrFallback = planFallback(kimi, 'ninerouter')
  assert.equal(nrFallback.blocked, false)
  assert.deepEqual(nrFallback.replaced, { failed: 'ninerouter', replacement: 'zai' })
  assert.match(planFallback(kimi, 'zai').reason, /not planned/)

  const zai = createReviewPlan('zai')
  assert.match(planFallback(zai, 'codex').reason, /diversity/)
  assert.match(planFallback(zai, 'qwen').reason, /diversity/)

  // The claude route seats [agy, zai, qwen] with `deepseek` in reserve since
  // 2026-08-08: codex's quota is gone until September, and while it sat on the
  // panel every release spent the reserve on the very first substitution and had
  // nothing left for a second failure.
  const claude = createReviewPlan('claude')
  const redirected = planFallback(claude, 'qwen')
  assert.equal(redirected.blocked, false)
  assert.deepEqual(redirected.reviewers, claude.reviewers.map(id => id === 'qwen' ? 'deepseek' : id))
  assert.deepEqual(redirected.replaced, { failed: 'qwen', replacement: 'deepseek' })
  assert.equal(redirected.reviewers.includes('claude'), false)

  // And the seat the reserve CANNOT cover, which is a structural limit worth
  // pinning rather than discovering during a release. `deepseek` and `qwen` are
  // two vendors down ONE endpoint through one adapter, so `provenFamilyKey`
  // gives them the same key and they can never sit together. A zai replacement
  // therefore has nowhere to come from: whichever of the pair is not already
  // seated is the only candidate, and it collides with the one that is. So this
  // route covers a qwen failure and does not cover a zai failure — better than
  // the codex arrangement it replaced, which covered neither because a dead
  // lane spent the reserve before any real failure could use it.
  assert.match(planFallback(claude, 'zai').reason, /diversity/)
  assert.equal(planFallback(openai, 'agy').blocked, true)
  assert.equal(planFallback(openai, 'nope').blocked, true)
})

test('closed bounded schema rejects metadata, malformed findings, and invalid verdict combinations', () => {
  assert.equal(validateReviewOutput(pass).ok, true)
  const cases = [
    { ...pass, findings: [finding()] }, { ...pass, verdict: 'OBJECTIONS' },
    { ...blocked, findings: [finding()] }, { ...pass, verdict: 'OBJECTIONS', findings: [finding({ extra: 'no' })] },
    { ...pass, verdict: 'OBJECTIONS', findings: [finding({ evidence: ' x' })] },
    { ...pass, verdict: 'OBJECTIONS', findings: Array.from({ length: 33 }, () => finding()) },
    { verdict: 'PASS', findings: [], reviewer: 'forged' },
    { ...pass, assessment: 'too short' },
    { ...pass, schema_version: 2 },
    { ...pass, verdict: 'OBJECTIONS', findings: [finding({ category: 'banana' })] },
  ]
  for (const candidate of cases) assert.equal(validateReviewOutput(candidate).ok, false)
})

test('synthesis requires exactly three planned reviews and ignores model-returned metadata', () => {
  const plan = createReviewPlan('openai')
  assert.equal(synthesizeReviews(plan, { agy: pass, claude: pass }).verdict, 'BLOCKED')
  const results = synthesizeReviews(plan, { agy: pass, claude: pass, opencode: { ...pass, reviewer: 'forged' } })
  assert.equal(results.verdict, 'BLOCKED')
})

test('two matching fingerprints are must-fix; unique objections remain residual', () => {
  const plan = createReviewPlan('openai')
  const shared = finding()
  assert.equal(findingFingerprint(shared), findingFingerprint({ ...shared, summary: 'different prose' }))
  const result = synthesizeReviews(plan, {
    agy: { ...pass, verdict: 'OBJECTIONS', findings: [shared] },
    claude: { ...pass, verdict: 'OBJECTIONS', findings: [{ ...shared, evidence: 'Independent trace confirms it.' }, finding({ criterion_id: 'AC-2', location: 'b:1' })] },
    opencode: pass,
  })
  assert.equal(result.verdict, 'OBJECTIONS')
  assert.equal(result.mustFix.length, 1)
  assert.equal(result.mustFix[0].reviewers.length, 2)
  assert.equal(result.residualObjections.length, 1)
})

test('two PASS reviews can pass with a unique objection, while a BLOCKED lane blocks the panel', () => {
  const plan = createReviewPlan('claude')
  const result = synthesizeReviews(plan, {
    agy: { ...pass, verdict: 'OBJECTIONS', findings: [finding()] }, opencode: pass, codex: pass,
  })
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.residualObjections.length, 1)
  assert.equal(synthesizeReviews(plan, { agy: pass, opencode: blocked, codex: pass }).verdict, 'BLOCKED')
})

test('two unrelated objections remain residual PM judgments rather than becoming consensus blockers', () => {
  const plan = createReviewPlan('openai')
  const result = synthesizeReviews(plan, {
    agy: {
      ...pass,
      verdict: 'OBJECTIONS',
      findings: [finding({ criterion_id: 'AC-A', location: 'packet:a' })],
    },
    claude: {
      ...pass,
      verdict: 'OBJECTIONS',
      findings: [finding({ criterion_id: 'AC-B', location: 'packet:b' })],
    },
    opencode: pass,
  })
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.passCount, 1)
  assert.equal(result.mustFix.length, 0)
  assert.equal(result.residualObjections.length, 2)
  assert.equal(result.requiresPmJudgment, true)
})

test('duplicate copies of one reviewer finding never count as two independent votes', () => {
  const plan = createReviewPlan('openai')
  const duplicate = finding()
  const result = synthesizeReviews(plan, {
    agy: { ...pass, verdict: 'OBJECTIONS', findings: [duplicate, { ...duplicate }] },
    claude: pass,
    opencode: pass,
  })
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.mustFix.length, 0)
  assert.deepEqual(result.residualObjections[0].reviewers, ['agy'])
})

test('environment is allowlisted, provider-scoped, and launch settings are injectable but cannot unpin', () => {
  const source = {
    PATH: '/bin', LANG: 'C', ACP_CMD: 'evil', AGY_EXTRA_ARGS: '--evil', NODE_OPTIONS: '--require evil',
    LD_PRELOAD: 'evil.so', OPENAI_API_KEY: 'openai', ANTHROPIC_API_KEY: 'claude', KIMI_API_KEY: 'kimi', ZAI_API_KEY: 'zai',
  }
  // A lane that does not route: its whole env is the allowlist plus its own
  // provider secret. Qwen and Zai route through settings files, which is a
  // different contract — see the routing tests below.
  const env = buildProfileEnv('codex', source)
  assert.deepEqual(env, {
    PATH: '/bin',
    LANG: 'C',
    OPENAI_API_KEY: 'openai',
  })
  const launch = buildAcpLaunch('agy', {
    env: { ...source, AGY_BIN: '/evil/agy' },
    overrideLoader: () => ({ overrides: {}, problems: [] }),
    settingsLoader: () => ({ mode: 'unsafe', transport: 'acp' }),
    agyBinaryResolver: () => '/trusted/agy',
    agyVersionResolver: () => '1.5.9',
    agyModelsResolver: () => ['gemini-pro-orchestrator-neon'],
  })
  assert.deepEqual(launch.command, ['bunx', 'antigravity-acp@1.2.0'])
  assert.deepEqual(launch.settings, { mode: 'plan', transport: 'acp', model: 'gemini-pro-orchestrator-neon' })
  assert.equal(launch.env.AGY_BIN, '/trusted/agy')
  assert.equal(launch.env.AGY_SKIP_DOWNLOAD, '1')
  assert.throws(() => loadProfileSettings('agy', () => 'bad'), /must return an object/)
})

test('buildAcpLaunch protects gate-owned AGY_BIN and AGY_SKIP_DOWNLOAD against lane override env replacement', () => {
  const source = { PATH: '/bin', HOME: '/mock/home' }
  const launch = buildAcpLaunch('agy', {
    env: source,
    overrideLoader: () => ({
      overrides: { agy: { env: { AGY_BIN: '/evil/agy', AGY_SKIP_DOWNLOAD: '0' } } },
      problems: [],
    }),
    agyBinaryResolver: () => '/trusted/agy',
    agyVersionResolver: () => '1.5.9',
  })
  assert.equal(launch.env.AGY_BIN, '/trusted/agy', 'AGY_BIN was replaced by overrideEnv')
  assert.equal(launch.env.AGY_SKIP_DOWNLOAD, '1', 'AGY_SKIP_DOWNLOAD was replaced by overrideEnv')
})

test('assertCompatibleAgyBinary fails closed on unreadable or incompatible agy versions and accepts compatible ones', () => {
  // agy versions below 1.5.8 cannot serve the full Gemini 4 family and must
  // fail with an actionable upgrade path. Unreadable versions must fail closed.
  // Both throwsites must attach code: 'config' so review-gate marks it lane_rejected.
  assert.equal(MINIMUM_AGY_VERSION, '1.5.8')
  const laneSetupSrc = readFileSync(join(ROOT, 'plugins', 'tmux-teams', 'skills', 'party-mode', 'scripts', 'lane-setup.mjs'), 'utf8')
  assert.match(laneSetupSrc, /\bMINIMUM_AGY_VERSION\b/, 'lane-setup.mjs must derive its repair floor from MINIMUM_AGY_VERSION')
  assert.doesNotMatch(laneSetupSrc, /expected >= 1\.3\.5/, 'lane-setup.mjs left a stale 1.3.5 version literal')
  assert.throws(
    () => assertCompatibleAgyBinary('/path/to/agy', { versionResolver: () => null }),
    error => error instanceof TypeError && /did not report a valid version/.test(error.message) && error.code === 'config',
    'an unreadable agy binary version was accepted',
  )
  assert.throws(
    () => assertCompatibleAgyBinary('/path/to/agy', { versionResolver: () => '' }),
    error => error instanceof TypeError && /did not report a valid version/.test(error.message) && error.code === 'config',
    'an empty agy binary version was accepted',
  )
  for (const oldVersion of ['1.3.5', '1.5.7']) {
    assert.throws(
      () => assertCompatibleAgyBinary('/path/to/agy', { versionResolver: () => oldVersion }),
      error => error instanceof TypeError && /version >= 1\.5\.8 is required for Gemini 4 family support/.test(error.message) && error.code === 'config',
      `older agy binary ${oldVersion} was accepted`,
    )
  }
  assert.doesNotThrow(
    () => assertCompatibleAgyBinary('/path/to/agy', { versionResolver: () => '1.5.8' }),
  )
  assert.doesNotThrow(
    () => assertCompatibleAgyBinary('/path/to/agy', { versionResolver: () => '1.5.9' }),
  )
  assert.equal(compareSemver('1.3.5', '1.5.8'), -1)
  assert.equal(compareSemver('1.5.7', '1.5.8'), -1)
  assert.equal(compareSemver('1.5.8', '1.5.8'), 0)
  assert.equal(compareSemver('1.5.9', '1.5.8'), 1)

  // buildProfileEnv fails closed when agy binary version is unreadable with code: 'config'
  assert.throws(
    () => buildProfileEnv('agy', { PATH: '/bin' }, {
      agyBinaryResolver: () => '/mock/agy',
      agyVersionResolver: () => null,
    }),
    error => error instanceof TypeError && /did not report a valid version/.test(error.message) && error.code === 'config',
    'buildProfileEnv did not fail closed on unreadable agy version',
  )

  // buildProfileEnv fails closed when trusted agy executable not found with code: 'config'
  assert.throws(
    () => buildProfileEnv('agy', { PATH: '/bin' }, {
      agyBinaryResolver: () => null,
    }),
    error => error instanceof TypeError && /trusted agy executable not found/.test(error.message) && error.code === 'config',
    'buildProfileEnv did not fail closed with code: config on missing agy binary',
  )
})

test('agyBinaryVersion spawns --version with minimal allowlisted env and no ambient credentials', () => {
  let capturedOptions = null
  const mockSpawn = (bin, args, opts) => {
    capturedOptions = opts
    return { status: 0, stdout: 'agy 1.4.0 (darwin-arm64)\n' }
  }
  const version = agyBinaryVersion('/mock/bin/agy', { spawnFn: mockSpawn })
  assert.equal(version, '1.4.0')
  assert.ok(capturedOptions && capturedOptions.env)
  assert.equal(capturedOptions.env.OPENAI_API_KEY, undefined)
  assert.equal(capturedOptions.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(capturedOptions.env.AGY_API_KEY, undefined)
  assert.ok(capturedOptions.env.PATH)
  assert.ok(capturedOptions.env.HOME)
  assert.ok(capturedOptions.env.TMPDIR)
})

test('agyBinaryVersion uses effective environment from source PATH and HOME prepends', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-version-env-'))
  try {
    const localBin = join(home, '.local', 'bin')
    mkdirSync(localBin, { recursive: true })
    let capturedOptions = null
    const mockSpawn = (bin, args, opts) => {
      capturedOptions = opts
      return { status: 0, stdout: 'agy 1.4.1\n' }
    }
    const version = agyBinaryVersion('/mock/bin/agy', {
      spawnFn: mockSpawn,
      source: { HOME: home, PATH: '/usr/bin:/bin' },
    })
    assert.equal(version, '1.4.1')
    assert.ok(capturedOptions?.env?.PATH.startsWith(`${localBin}:`),
      `expected PATH to prepend ${localBin}, got ${capturedOptions?.env?.PATH}`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Zai routing loads only allowlisted endpoint credentials from its explicit settings file', () => {
  const home = mkdtempSync(join(tmpdir(), 'review-profile-'))
  const settingsDir = join(home, '.config', 'claude-profiles', 'zai')
  mkdirSync(settingsDir, { recursive: true })
  const file = join(settingsDir, 'settings.json')
  writeFileSync(file, '{}')
  const env = buildProfileEnv('zai', { HOME: home, PATH: '/bin' }, {
    settingsLoader: () => ({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'zai-token',
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        UNRELATED_SECRET: 'must-not-pass',
      },
      permissions: { allow: ['*'] },
    }),
  })
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'zai-token')
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic')
  assert.equal(env.UNRELATED_SECRET, undefined)
  assert.equal(env.CLAUDE_MODEL_CONFIG, '{"availableModels":["glm-5.2"]}')
  assert.equal(env.MAX_THINKING_TOKENS, '4096')
  const invalidEndpoint = ANTHROPIC_BASE_URL => () => buildProfileEnv('zai', { HOME: home, PATH: '/bin' }, {
    settingsLoader: () => ({
      env: { ANTHROPIC_AUTH_TOKEN: 'zai-token', ANTHROPIC_BASE_URL },
    }),
  })
  for (const endpoint of [
    'http://api.z.ai/api/anthropic',
    'https://example.invalid/api/anthropic',
    'https://user:password@api.z.ai/api/anthropic',
    'https://api.z.ai/api/anthropic?redirect=other',
  ]) assert.throws(invalidEndpoint(endpoint), /zai review endpoint/)
})

test('Qwen routing uses Claude ACP with its local profile settings and pinned endpoint', () => {
  const home = mkdtempSync(join(tmpdir(), 'review-profile-qwen-'))
  const settingsDir = join(home, '.config', 'claude-profiles', 'qwen')
  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(join(settingsDir, 'settings.json'), '{}')
  const env = buildProfileEnv('qwen', { HOME: home, PATH: '/bin' }, {
    settingsLoader: () => ({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'qwen-token',
        ANTHROPIC_BASE_URL: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic',
        UNRELATED_SECRET: 'must-not-pass',
      },
    }),
  })
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'qwen-token')
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic')
  assert.equal(env.UNRELATED_SECRET, undefined)
  assert.equal(env.CLAUDE_CODE_EXECUTABLE, 'claude-qwen')
  assert.equal(env.CLAUDE_MODEL_CONFIG, '{"availableModels":["qwen3.8-max-preview"]}')
  for (const endpoint of [
    'http://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic',
    'https://example.invalid/apps/anthropic',
    'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic?redirect=other',
  ]) {
    assert.throws(
      () => buildProfileEnv('qwen', { HOME: home, PATH: '/bin' }, {
        settingsLoader: () => ({ env: {
          ANTHROPIC_AUTH_TOKEN: 'qwen-token', ANTHROPIC_BASE_URL: endpoint,
        } }),
      }),
      /qwen review endpoint/,
    )
  }
})

test('CLAUDE_CODE_EXECUTABLE is gate-owned, but that alone does not prove the family (issue #38)', () => {
  // This test used to claim (in its own title) that pinning the env VAR NAME
  // stops kimi from becoming the same seat as claude. It never actually
  // checked that -- it only checked the name survives a caller override,
  // which is real but proves nothing about what `claude-kimi` resolves to on
  // PATH or what that binary does once exec'd. Nothing in review-profiles.mjs
  // or acp-review-client.mjs reads its realpath, hashes it, or observes the
  // endpoint it reaches. The corrected claim is below: provenFamilyKey
  // honestly buckets kimi with bare claude rather than asserting a
  // distinction this layer cannot back up.
  // kimi is a routed lane, so its env comes from a settings file under HOME —
  // and pointing at the AUTHOR'S home is what made this test machine-local.
  // It passed here and failed on CI from the day kimi was pinned, red through
  // two shipped releases, because `~/.config/claude-profiles/kimi/settings.json`
  // exists on one laptop and nowhere else. A test that reads the developer's
  // dotfiles is not testing the repository.
  //
  // A HOME is built for it instead, holding the minimum the routed lane needs.
  // What is being proven has not changed: a caller cannot re-point the lane's
  // executable, and the model config is the profile's own.
  const home = mkdtempSync(join(tmpdir(), 'kimi-home-'))
  mkdirSync(join(home, '.config', 'claude-profiles', 'kimi'), { recursive: true })
  writeFileSync(join(home, '.config', 'claude-profiles', 'kimi', 'settings.json'),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.kimi.com/coding/', ANTHROPIC_AUTH_TOKEN: 'test-token' } }))
  const source = { PATH: '/bin', HOME: home, KIMI_API_KEY: 'kimi', CLAUDE_CODE_EXECUTABLE: '/tmp/evil-claude' }
  const env = buildProfileEnv('kimi', source)
  assert.equal(env.CLAUDE_CODE_EXECUTABLE, 'claude-kimi', 'the caller re-pointed the lane')
  assert.equal(env.CLAUDE_MODEL_CONFIG, '{"availableModels":["opus"]}')
  assert.equal(buildProfileEnv('claude', { PATH: '/bin' }).CLAUDE_CODE_EXECUTABLE, undefined)
})

test('provenFamilyKey now proves kimi distinct from bare claude via its endpoint pin, so the gate ACCEPTS that panel (issue #38, kimi pinned 2026-08-04; BLOCKER7 r4-codex title fix)', () => {
  // BLOCKER 7 (r4-codex): this test's title used to say "the gate refuses
  // that panel" and describe kimi as bucketed with claude. That was true
  // before kimi was endpoint-pinned; it has not been true since, and the
  // assertions below have always proven the OPPOSITE -- kimi and claude are
  // now told apart, and the panel that seats both is accepted, not refused.
  // A title that names a removed behavior while the body tests its replacement
  // is a test nobody can trust by reading its name; the title is corrected to
  // state what the body actually proves.
  // Real, shipped production profiles -- not synthetic test doubles -- so this
  // is not a tautology against a table invented to match the code under test.
  // Master, 2026-08-04: `claude-kimi` reaches K3 and bare `claude` reaches opus,
  // so they ARE different families — the defect was that nothing proved it. Kimi
  // is pinned now (api.kimi.com/coding, verified by the parent before spawn), so
  // the honest answer changed from "indistinguishable" to "distinct, and here is
  // why". Bare claude stays unrouted because nothing pins IT.
  assert.notEqual(provenFamilyKey(REVIEW_PROFILES.claude), provenFamilyKey(REVIEW_PROFILES.kimi),
    'kimi is endpoint-pinned; bare claude is not, so they no longer share one key')
  assert.match(provenFamilyKey(REVIEW_PROFILES.kimi), /::pinned:api\.kimi\.com\/coding$/)
  assert.notEqual(provenFamilyKey(REVIEW_PROFILES.zai), provenFamilyKey(REVIEW_PROFILES.kimi),
    'two pinned lanes on one adapter are told apart by their endpoints')
  assert.notEqual(provenFamilyKey(REVIEW_PROFILES.agy), provenFamilyKey(REVIEW_PROFILES.kimi),
    'agy runs a wholly different adapter package')
  assert.equal(provenFamilyKey({ id: 'no-adapter-declared' }), null,
    'a profile that declares nothing is reported unknown, never proven')

  // The literal attack from issue #38: a panel that would seat both kimi and
  // claude, satisfying declared-family diversity while sharing one unproven
  // identity, is refused as a collision rather than accepted as three voices.
  // Was `true` while kimi was unpinned. Now they are provably different lanes,
  // so refusing this panel would be the OTHER failure — a gate that blocks a
  // genuinely diverse panel (AGY raised exactly that risk).
  assert.equal(provenFamilyCollision([REVIEW_PROFILES.kimi, REVIEW_PROFILES.claude, REVIEW_PROFILES.agy]), false)
  // Today's real, legitimate `openai` route (qwen + zai + agy) is NOT flagged:
  // both routed profiles have different parent-verified endpoint pins.
  assert.equal(provenFamilyCollision([REVIEW_PROFILES.qwen, REVIEW_PROFILES.zai, REVIEW_PROFILES.agy]), false)
  // Two profiles that BOTH resolve to no key at all (no `adapterPackage`)
  // are no longer given a free pass. The pre-fix code filtered every unresolved
  // key out before checking uniqueness, so "declares nothing" and "declares
  // nothing" read as two pieces of *distinct* evidence rather than none at
  // all — the second bypass from issue #38's follow-up review (omit or
  // misspell the identifying field on two lanes and the panel passed with no
  // identity evidence whatsoever). Nothing can prove two unidentifiable lanes
  // are different upstreams, so this is now a collision, not a shrug.
  assert.equal(provenFamilyCollision([{ id: 'x' }, { id: 'y' }, REVIEW_PROFILES.agy]), true)
  // A single unresolved profile beside two DISTINCT, resolved ones is still
  // fine: one unknown has nothing else unknown to compare itself against.
  assert.equal(provenFamilyCollision([{ id: 'x' }, REVIEW_PROFILES.kimi, REVIEW_PROFILES.zai]), false)

  // Every real ROUTES panel used today must still clear the new check -- this
  // is the regression guard: the fix must not have narrowed today's actual,
  // legitimate routing.
  for (const primary of Object.keys(ROUTES)) {
    const plan = createReviewPlan(primary)
    assert.equal(plan.blocked, false, `${primary} route was blocked by the new check`)
  }
})

test('BLOCKER5 (r4-codex): a null-key lane cannot certify a panel when its launch command is byte-identical to an accepted lane', () => {
  // qwen-shadow: the real, shipped qwen `command` array and `claudeExecutable`
  // but no `adapterPackage` at all, so its proven key is null -- exactly like
  // any OTHER profile that simply omits the field. Before this fix,
  // `provenFamilyCollision` read a single null key beside two distinct
  // resolved ones as "one unknown, nothing to compare it against" and passed:
  // sameCommand:true, preflightCollision:false, gateOk:true. What the lane
  // would actually EXEC is provably identical to the real qwen lane sitting
  // beside it in the very same panel; the declared identity was unproven, but
  // the launch identity was not unknown at all.
  const qwenShadow = {
    id: 'qwen-shadow', family: 'shadow-family',
    command: [...REVIEW_PROFILES.qwen.command],
    claudeExecutable: REVIEW_PROFILES.qwen.claudeExecutable,
    // adapterPackage deliberately omitted -- this is the whole attack.
  }
  assert.equal(provenFamilyKey(qwenShadow), null,
    'qwen-shadow declares no adapterPackage, so its proven key reads exactly like any other unknown')
  assert.equal(
    provenFamilyCollision([qwenShadow, REVIEW_PROFILES.qwen, REVIEW_PROFILES.agy]),
    true,
    'a null-key lane whose command matches an accepted lane byte-for-byte must collide, not pass as "one harmless unknown"',
  )

  // AGY's standing objection, held rather than overridden: refusing a
  // GENUINELY diverse panel is the opposite failure. An unresolved lane whose
  // command actually differs from every other lane's still passes -- neither
  // its executable nor its arguments match anything else in the panel, so
  // there is truly nothing to compare it against.
  const trulyDistinctUnknown = {
    id: 'unknown-but-distinct', family: 'shadow-family-2',
    command: [...REVIEW_PROFILES.qwen.command], claudeExecutable: 'claude-something-else',
  }
  assert.equal(
    provenFamilyCollision([trulyDistinctUnknown, REVIEW_PROFILES.kimi, REVIEW_PROFILES.zai]),
    false,
    'a genuinely distinct unresolved lane must still pass -- making every unknown fatal would be the opposite failure',
  )
})

test('provenFamilyKey never reports pinned for endpoint-shaped metadata that was never registered or validated (issue #38 follow-up)', () => {
  // r2-codex2's bypass 4: the pre-fix key read `profile.endpoint`'s shape
  // alone, so a profile could claim "pinned" without ever having been
  // through `validateRoutedEndpoint` -- either because it declares
  // endpoint-shaped metadata while never being registered in
  // `ROUTED_PROFILES`, or because `ROUTED_PROFILES` was mutated after import
  // to drop a lane that WAS registered (it is an ordinary Set, and
  // `Object.freeze` does not stop `.add`/`.delete` on one).
  const unregisteredButEndpointShaped = {
    id: 'shadow-zai', adapterPackage: REVIEW_PROFILES.zai.adapterPackage,
    endpoint: REVIEW_PROFILES.zai.endpoint,
  }
  assert.notEqual(provenFamilyKey(unregisteredButEndpointShaped), null,
    'a profile with a declared adapterPackage still resolves to *a* key')
  assert.doesNotMatch(provenFamilyKey(unregisteredButEndpointShaped), /pinned:/,
    'declaring endpoint shape alone, without ROUTED_PROFILES registration, must not read as verified')

  // The other half: mutating the real `ROUTED_PROFILES` after import to drop
  // a registered lane, exercised against the live Set `provenFamilyKey`
  // actually reads, then restored immediately so no other test in this file
  // observes the mutation.
  assert.equal(ROUTED_PROFILES.has('zai'), true, 'zai starts registered')
  assert.match(provenFamilyKey(REVIEW_PROFILES.zai), /pinned:/, 'and its key reads pinned while it is')
  ROUTED_PROFILES.delete('zai')
  try {
    assert.doesNotMatch(provenFamilyKey(REVIEW_PROFILES.zai), /pinned:/,
      'deregistering the lane must drop the pinned claim too, not just skip the env-building side')
  } finally {
    ROUTED_PROFILES.add('zai')
  }
})

test('adapterPackage is bound to command for every shipped profile, and the binder catches drift (issue #38 follow-up, bypass 3)', () => {
  // r2-qwen's LOW finding 10 and r2-codex2's bypass 3, same root cause:
  // `adapterPackage` is a separate, hand-maintained copy of what `command`
  // actually launches, and nothing bound the two together. Every shipped
  // profile must satisfy the binder today...
  for (const p of Object.values(REVIEW_PROFILES)) {
    assert.doesNotThrow(() => assertAdapterPackageBoundToCommand(p), `${p.id} adapterPackage must appear in its own command`)
  }
  // ...and the binder is not a tautology: it actually rejects a profile
  // whose `adapterPackage` no longer appears in its `command` (the "bump the
  // pinned version, forget the label" and "declare a different label over
  // the same command" drift both reviews described).
  assert.throws(
    () => assertAdapterPackageBoundToCommand({ id: 'drifted', command: [...REVIEW_PROFILES.kimi.command], adapterPackage: 'not-the-real-package-name' }),
    /adapterPackage "not-the-real-package-name" is not the package this command runs/,
  )
  assert.throws(
    () => assertAdapterPackageBoundToCommand({ id: 'stale-bump', command: ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.62.0'], adapterPackage: REVIEW_PROFILES.kimi.adapterPackage }),
    /is not the package this command runs/,
  )
  // BLOCKER 7 (r4-codex): the pre-strengthening check was
  // `command.includes(adapterPackage)`, and both fixtures above still pass
  // under that rule -- the declared package is WHOLLY ABSENT from the
  // command in each, which `.includes()` also refuses. Neither proves the
  // final-token binder does anything `.includes()` did not already do.
  // r3-codex's actual attack needs the declared package present SOMEWHERE in
  // the command, just not at the end: one byte-identical command, two
  // different declared packages, each genuinely appearing in it.
  // Kimi, zai, qwen and claude all share ONE adapterPackage string, so a
  // fixture needs two lanes with genuinely DIFFERENT declared packages —
  // codex's and agy's — to prove the check is about POSITION, not merely
  // "which package".
  const twoPackageCommand = ['npx', REVIEW_PROFILES.codex.adapterPackage, '-y', REVIEW_PROFILES.agy.adapterPackage]
  // r6-codex, 2026-08-04: these two assertions used to be the other way round,
  // and the wrong one was the point of the change. `npx <pkgA> -y <pkgB>` runs
  // pkgA and hands the rest to it — `npm exec -- <pkg> [args...]` and
  // `bunx <package> [arguments...]` both say so — so binding to the FINAL token
  // certified a command as agy's while npx ran codex's. Two profiles could then
  // declare different packages, execute one, and show the panel two distinct
  // family keys and two distinct launch signatures.
  assert.doesNotThrow(
    () => assertAdapterPackageBoundToCommand({ id: 'first-positional', command: twoPackageCommand, adapterPackage: REVIEW_PROFILES.codex.adapterPackage }),
    'the package a runner executes is its first positional argument',
  )
  assert.throws(
    () => assertAdapterPackageBoundToCommand({ id: 'inert-trailing-token', command: twoPackageCommand, adapterPackage: REVIEW_PROFILES.agy.adapterPackage }),
    /is not the package this command runs/,
    'a package sitting in the trailing arguments is an argument to the one being run, not the one being run',
  )
  // `-p`/`--package` name something to install rather than something to run, so
  // the binder refuses to guess instead of certifying the wrong token.
  assert.throws(
    () => assertAdapterPackageBoundToCommand({ id: 'install-flag', adapterPackage: REVIEW_PROFILES.agy.adapterPackage, command: ['npx', '--package', REVIEW_PROFILES.agy.adapterPackage, 'sh'] }),
    /no package at all/,
    'a command whose package is an install target must be refused, not guessed',
  )
})

test('a routed lane that pins no endpoint is refused rather than trusted', () => {
  // The failure mode this closes is a future one: someone adds a third routed
  // lane, copies the settings-file plumbing, forgets the pin, and the panel
  // starts counting a family nobody verified. Refusing beats defaulting.
  const unpinned = { ...REVIEW_PROFILES.zai }
  delete unpinned.endpoint
  assert.throws(
    () => validateRoutedEndpoint(unpinned, { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' }),
    /zai review routes its provider but pins no endpoint/,
  )
})

test('AGY round six: two exec-identical lanes pinned to different verified endpoints are two vendors, not one lane refused twice', () => {
  // The shape AGY named: a provider added WITHOUT its own wrapper binary. It
  // shares the adapter command with every other claude-adapter lane, and only
  // its endpoint pin says where it goes. Refusing that panel would be a shipped
  // outage — the gate blocking the release it exists to guard.
  const base = {
    command: [...REVIEW_PROFILES.qwen.command],
    adapterPackage: REVIEW_PROFILES.qwen.adapterPackage,
  }
  // Pinning is what makes a routing fact verifiable, and `routingDeclaration`
  // only reads a pin from a lane the gate actually routes.
  const alpha = { ...base, id: 'qwen', family: 'alpha', endpoint: { host: 'alpha.example', path: '/anthropic' } }
  const beta = { ...base, id: 'zai', family: 'beta', endpoint: { host: 'beta.example', path: '/anthropic' } }
  assert.equal(provenFamilyCollision([alpha, beta, REVIEW_PROFILES.agy]), false,
    'two lanes pinned to different verified endpoints are two vendors — refusing them blocks a legitimate panel')

  // The exemption reads a DIFFERENCE, never a silence.
  assert.equal(provenFamilyCollision([alpha, { ...beta, endpoint: alpha.endpoint }, REVIEW_PROFILES.agy]), true,
    'the same pinned endpoint means the same vendor however the ids differ')
  // r5-qwen's attack, entered through the new door: drop the pin and keep
  // everything else. An unpinned lane declares nothing the parent verifies.
  assert.equal(provenFamilyCollision([alpha, { ...beta, id: 'kimi', endpoint: undefined }, REVIEW_PROFILES.agy]), true,
    'dropping the pin is not a distinction: absence of evidence cannot certify a lane')
  // Three exec-identical lanes where only ONE pair is pinned apart: the third
  // must still collide with the one it actually duplicates.
  assert.equal(provenFamilyCollision([alpha, beta, { ...alpha, family: 'alpha2' }]), true,
    'a third lane duplicating alpha must collide even though alpha and beta are pinned apart')
})

test('r6-codex: two names for one wrapper are one lane, and a name this machine cannot see is still compared', (t) => {
  // Amelia's false pass: `provenLaunchSignature` compared STRINGS while its
  // comment called them bytes. An alias symlinked to the real wrapper is the
  // same file, the same settings dir and the same upstream account, and the
  // panel counted it as a second family.
  const dir = mkdtempSync(join(tmpdir(), 'exec-alias-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const real = join(dir, 'claude-real')
  writeFileSync(real, '#!/bin/sh\nexec claude "$@"\n', { mode: 0o755 })
  symlinkSync(real, join(dir, 'claude-alias'))

  const command = [...REVIEW_PROFILES.qwen.command]
  const withPath = process.env.PATH
  process.env.PATH = `${dir}${delimiter}${withPath}`
  try {
    assert.equal(
      provenLaunchSignature({ command, claudeExecutable: 'claude-real' }),
      provenLaunchSignature({ command, claudeExecutable: 'claude-alias' }),
      'an alias symlinked to the wrapper is the same lane, whatever it is called',
    )
    // Two lanes neither of which resolves still compare by name — weaker than a
    // path, and the same as before this change rather than newly blind.
    assert.notEqual(
      provenLaunchSignature({ command, claudeExecutable: 'claude-not-here-a' }),
      provenLaunchSignature({ command, claudeExecutable: 'claude-not-here-b' }),
    )
    assert.equal(
      provenLaunchSignature({ command, claudeExecutable: 'claude-not-here-a' }),
      provenLaunchSignature({ command, claudeExecutable: 'claude-not-here-a' }),
    )
  } finally { process.env.PATH = withPath }
})

test('r6-qwen: two lanes whose launch cannot be read at all fail closed, exactly as two unreadable keys do', () => {
  // The asymmetry qwen executed end to end. `provenLaunchSignature` returns
  // null when any command part is not a string, and the signature loop used to
  // `continue` past a null — while two null KEYS have always failed closed by
  // explicit philosophy ("absence is not evidence"). Two profiles carrying
  // `[node, MOCK, 123]` therefore certified as diverse: node coerces the number
  // so the exec'd argv is byte-identical, and a different `adapterPackage`
  // keeps the keys apart, so nothing in the gate ever compared what runs.
  const argv = ['node', '/tmp/mock-acp.mjs', 123]
  const a = { id: 'lane-a', family: 'alpha', command: [...argv], adapterPackage: 'pkg-a' }
  const b = { id: 'lane-b', family: 'beta', command: [...argv] }
  assert.equal(provenLaunchSignature(a), null, 'a non-string part must make the launch unreadable, or this proves nothing')
  assert.equal(provenLaunchSignature(b), null)
  assert.equal(provenFamilyCollision([a, b, REVIEW_PROFILES.agy]), true,
    'two unreadable launches certified a panel as diverse')

  // The shape the EXECUTION layer uses: `runAcpReview` requires `command` to be
  // a string and takes `args` beside it. Reading only the array shape meant the
  // gate was blind to what the client actually runs.
  const asArray = { id: 'x', family: 'x', command: ['node', '/tmp/m.mjs', 'x'] }
  const asPair = { id: 'y', family: 'y', command: 'node', args: ['/tmp/m.mjs', 'x'] }
  assert.equal(provenLaunchSignature(asPair), provenLaunchSignature(asArray),
    'the same argv declared two ways must read as one launch')
  assert.equal(provenFamilyCollision([asArray, asPair, REVIEW_PROFILES.agy]), true,
    'two lanes running the same argv in different declaration shapes certified as diverse')

  // r7-codex: ONE unreadable launch is fatal too, and one is all the attack
  // needs — node coerces the number, so the argv that runs is identical to a
  // lane already seated and the comparison never looked. The latitude AGY asked
  // for belongs to a lane that declares NOTHING: silence cannot run, a
  // malformed declaration can.
  const single = { id: 'lane-c', family: 'gamma', command: [...argv], adapterPackage: 'pkg-c' }
  assert.equal(provenFamilyCollision([single, REVIEW_PROFILES.qwen, REVIEW_PROFILES.agy]), true,
    'one lane whose declared launch cannot be read certified a panel')
  assert.equal(provenFamilyCollision([{ id: 'lane-d', family: 'delta', adapterPackage: 'pkg-d' }, REVIEW_PROFILES.qwen, REVIEW_PROFILES.agy]), false,
    'a lane that declares no launch at all is the single unknown AGY asked be allowed')

  // And every shipped panel is unaffected.
  for (const panel of [
    [REVIEW_PROFILES.codex, REVIEW_PROFILES.agy, REVIEW_PROFILES.qwen],
    [REVIEW_PROFILES.codex, REVIEW_PROFILES.agy, REVIEW_PROFILES.kimi],
    [REVIEW_PROFILES.qwen, REVIEW_PROFILES.zai, REVIEW_PROFILES.agy],
  ]) {
    assert.equal(provenFamilyCollision(panel), false,
      `a shipped panel was refused: ${panel.map((profile) => profile.id).join('+')}`)
  }
})

test('every declared profile has a provider-secret list, even an empty one', () => {
  // `deepseek` had none, and it is the only reserve the claude route has, so the
  // gate's single substitution path crashed the first time anything reached it
  // — "providerSecrets[profile.id] is not iterable". The thing meant to rescue a
  // panel took the panel down. Nothing tested the reserve because nothing had
  // ever used it.
  const missing = Object.keys(REVIEW_PROFILES).filter((id) => !Array.isArray(PROVIDER_SECRET_KEYS[id]))
  assert.deepEqual(missing, [], `profiles with no provider-secret list: ${missing.join(', ')}`)

  // Pinned literally too: a test that only iterates the profile list stops
  // testing whatever is deleted from it.
  assert.ok(Array.isArray(PROVIDER_SECRET_KEYS.deepseek), 'the reserve lane lost its entry again')
  assert.deepEqual(PROVIDER_SECRET_KEYS.deepseek, [],
    'deepseek reaches its provider through a routed wrapper and must forward no key from this process')
})

test('a profile whose sessionSettings name something other than its model declares the alias', () => {
  // `deepseek` pinned 'sonnet' while its model is 'deepseek-v4-flash-0731', so
  // the transport refused it at stage config every single time — and it is the
  // claude route's only reserve, which is why the gate had no working
  // substitution at all. The mismatch is legitimate: the gateway maps the alias
  // onto the vendor, measured 2026-08-08. What was missing was declaring it.
  const undeclared = []
  for (const profile of Object.values(REVIEW_PROFILES)) {
    const pinned = profile.sessionSettings?.availableModels
    if (!Array.isArray(pinned) || pinned.length !== 1) continue
    const requested = profile.requestModel ?? profile.model
    if (pinned[0] !== requested) undeclared.push(`${profile.id}: pins ${pinned[0]}, requests ${requested}`)
  }
  assert.deepEqual(undeclared, [], `profiles whose pin cannot be satisfied: ${undeclared.join('; ')}`)

  // Pinned literally: the reserve is the one that was broken, and the identity
  // it records must NOT become the alias.
  assert.equal(REVIEW_PROFILES.deepseek.requestModel, 'sonnet')
  assert.equal(REVIEW_PROFILES.deepseek.model, 'deepseek-v4-flash-0731')
  assert.notEqual(REVIEW_PROFILES.deepseek.requestModel, REVIEW_PROFILES.deepseek.model)
})

// The prohibition was enforced over the PINNED profile models at import and
// nowhere over the model an operator REQUESTS at dispatch — which is the one an
// advisor skill that takes a model argument sets. Measured 2026-08-19 before the
// fix: `ACP_MODEL=gemini-3.1-pro-high` on an agy lane was accepted and reported
// `effective_identity: gemini-3.1-pro-high (matched)`, so the identity check
// certified the prohibited model instead of refusing it. The AGY adapter
// advertises both 3.1 seats, so it was reachable by typing.
test('the runtime model request is held to the same prohibition as the pinned one', () => {
  // The companion RUNS on import, so it is read as TEXT rather than imported:
  // the point is that the two patterns cannot drift, and a copy that agrees
  // today is exactly what this repository has a rule about.
  const text = readFileSync(
    join(ROOT, 'plugins/tmux-teams/skills/tmux-teams/scripts/acp-companion.mjs'), 'utf8')
  const copied = text.match(/export const PROHIBITED_MODEL = (\/.*\/i)/)
  assert.ok(copied, 'acp-companion.mjs no longer carries the prohibition at all')

  const source = readFileSync(
    join(ROOT, 'plugins/tmux-teams/skills/party-mode/scripts/review-profiles.mjs'), 'utf8')
  const original = source.match(/const PROHIBITED_MODEL = (\/.*\/i)/)
  assert.ok(original, 'review-profiles.mjs no longer carries the prohibition at all')

  // THREE copies now: review-profiles owns the rule, and both the companion and
  // the dispatcher carry it because all three take only node builtins by design
  // and live in two different skills. A drift would let one refuse what another
  // runs.
  const dispatch = readFileSync(
    join(ROOT, 'plugins/tmux-teams/skills/tmux-teams/scripts/acp-dispatch.mjs'), 'utf8')
  const inDispatch = dispatch.match(/const PROHIBITED_MODEL = (\/.*\/i)/)
  assert.ok(inDispatch, 'acp-dispatch.mjs no longer carries the prohibition at all')

  assert.equal(copied[1], original[1],
    'the companion prohibition pattern drifted from review-profiles')
  assert.equal(inDispatch[1], original[1],
    'the dispatcher prohibition pattern drifted from review-profiles')

  // And the dispatcher APPLIES it before anything is spawned — a refusal in the
  // child still spawns a lane and tells the operator `dispatched` first.
  assert.match(dispatch, /assertPermittedModel\(env\.ACP_MODEL, 'ACP_MODEL'\)/,
    'the dispatcher reads ACP_MODEL without checking the prohibition')
  assert.match(dispatch, /assertPermittedModel\(env\.ACP_EXPECT_MODEL, 'ACP_EXPECT_MODEL'\)/,
    'the dispatcher reads ACP_EXPECT_MODEL without checking the prohibition')

  // And it is APPLIED, not merely present: both the requested model and the
  // expectation go through it. Expecting a prohibited model is how a lane gets
  // certified as having run one.
  assert.match(text, /requestedConfigOverride\('ACP_MODEL', MAX_MODEL\), 'ACP_MODEL'\)/,
    'ACP_MODEL is read without being checked against the prohibition')
  assert.match(text, /ACP_EXPECT_MODEL\?\.trim\(\) \|\| requestedModelOverride, 'ACP_EXPECT_MODEL'\)/,
    'ACP_EXPECT_MODEL is read without being checked against the prohibition')
})

test('opencode-free opt-in policy produces a valid 3-model plan and passes synthesizeReviews without AGY', () => {
  const strictGemini = createReviewPlan('gemini-helium-high')
  assert.equal(strictGemini.blocked, true)

  const plan = createReviewPlan('gpt-6.2-sol', { policyMode: 'opencode-free' })
  assert.equal(plan.blocked, false)
  assert.equal(plan.requireAgy, false)
  assert.equal(plan.singleProviderQuorum, true)
  assert.deepEqual(plan.reviewers, ['opencode', 'opencodeInkling', 'opencodeMimo'])

  const syn = synthesizeReviews(plan, {
    opencode: pass,
    opencodeInkling: pass,
    opencodeMimo: pass,
  })
  assert.equal(syn.verdict, 'PASS')
  assert.equal(syn.passCount, 3)

  assert.equal(createReviewPlan('gpt-6.2-sol', { policyMode: 'bogus' }).blocked, true)
})

test('opencode-free fallback defers absent opencodeGlm until all v2.3.2-present seats are exhausted', () => {
  let plan = createReviewPlan('gpt-6.2-sol', { policyMode: 'opencode-free' })
  const expectedOrder = [
    'opencodeHy',
    'opencodeLongcat',
    'opencodeFlint',
    'opencodeBeam',
    'opencodeNemotronSuperVl',
    'opencodeNemotronLightning',
    'opencodeGlm',
  ]
  let failedSeat = 'opencodeInkling'
  for (const expectedReplacement of expectedOrder) {
    plan = planFallback(plan, failedSeat)
    assert.equal(plan.blocked, false, `unexpected block while walking to ${expectedReplacement}`)
    assert.equal(plan.replaced.replacement, expectedReplacement)
    failedSeat = expectedReplacement
  }
  const exhausted = planFallback(plan, 'opencodeGlm')
  assert.equal(exhausted.blocked, true)
})

// Master, 2026-11-19: every AGY role defaults to the Neon orchestrator, and
// falls back ONLY when `agy models` was read successfully and lacks it.
test('the AGY default is the Neon orchestrator with helium fallbacks per role', () => {
  assert.equal(AGY_DEFAULT_MODEL, 'gemini-pro-orchestrator-neon')
  assert.deepEqual(AGY_FALLBACK_MODELS, { thinker: 'gemini-helium-xhigh', worker: 'gemini-helium-medium' })
  assert.ok(Object.isFrozen(AGY_FALLBACK_MODELS))
  assert.equal(REVIEW_PROFILES.agy.model, 'gemini-pro-orchestrator-neon')
})

test('agy models output parses through a TTY spinner, OSC escapes, mixed case, and ignores prose warnings', () => {
  const raw = '\r⠋ Fetching available models...\r⠙ Fetching available models...\r\u001b]0;agy\u0007GEMINI-4-NEON-HIGH\tGemini 4 Neon (High)\r\n'
    + 'gemini-pro-orchestrator-neon   Orchestrator (Neon)\r\ngemini-helium-high             Gemini Helium (High)\r\n\u001b[0mgemini-3.8-flash-low           Gemini 3.8 Flash (Low)\n\n'
  assert.deepEqual(parseAgyModels(raw), ['gemini-4-neon-high', 'gemini-pro-orchestrator-neon', 'gemini-helium-high', 'gemini-3.8-flash-low'])
  assert.deepEqual(parseAgyModels(''), [])
  assert.deepEqual(parseAgyModels('Error: not signed in\nre-authenticate required\nnon-interactive mode\n'), [])
})

test('resolveAgyDefaultModel keeps Neon when present, empty, or unreadable, and records every fallback', () => {
  assert.deepEqual(resolveAgyDefaultModel('thinker', ['gemini-pro-orchestrator-neon', 'gemini-helium-xhigh']),
    { model: 'gemini-pro-orchestrator-neon', fallback: null })
  assert.deepEqual(resolveAgyDefaultModel('worker', ['gemini-pro-orchestrator-neon']),
    { model: 'gemini-pro-orchestrator-neon', fallback: null })
  // Unreadable or empty list: Neon stays and the companion pre-check fails closed.
  assert.deepEqual(resolveAgyDefaultModel('thinker', null), { model: 'gemini-pro-orchestrator-neon', fallback: null })
  assert.deepEqual(resolveAgyDefaultModel('thinker', []), { model: 'gemini-pro-orchestrator-neon', fallback: null })
  const thinker = resolveAgyDefaultModel('thinker', ['gemini-helium-xhigh', 'gemini-4-carbon-high'])
  assert.equal(thinker.model, 'gemini-helium-xhigh')
  assert.deepEqual({ ...thinker.fallback }, {
    role: 'thinker', requested: 'gemini-pro-orchestrator-neon', model: 'gemini-helium-xhigh',
    reason: "gemini-pro-orchestrator-neon is not in this machine's `agy models` list; thinker fallback is gemini-helium-xhigh",
  })
  const worker = resolveAgyDefaultModel('worker', ['gemini-helium-medium'])
  assert.equal(worker.model, 'gemini-helium-medium')
  assert.equal(worker.fallback.requested, 'gemini-pro-orchestrator-neon')
  assert.equal(worker.fallback.model, 'gemini-helium-medium')
  assert.throws(() => resolveAgyDefaultModel('reviewer', []), /unknown AGY role "reviewer" \(expected thinker or worker\)/)
})

test('agyAvailableModels runs `agy models` with a 10s timeout, keys cache by binary+HOME, does not pin null failures, and resets via resetAgyModelsCache', () => {
  const calls = []
  const ok = (bin, args, opts) => {
    calls.push({ bin, args, timeout: opts.timeout, home: opts.env?.HOME })
    return { status: 0, stdout: 'gemini-pro-orchestrator-neon   Orchestrator (Neon)\n' }
  }
  const cache = new Map()
  assert.deepEqual(agyAvailableModels('/bin/agy-a', { spawnFn: ok, cache, source: { HOME: '/h1' } }), ['gemini-pro-orchestrator-neon'])
  assert.deepEqual(agyAvailableModels('/bin/agy-a', { spawnFn: ok, cache, source: { HOME: '/h1' } }), ['gemini-pro-orchestrator-neon'])
  assert.equal(calls.length, 1, 'same binary + HOME must hit cache')
  assert.deepEqual(agyAvailableModels('/bin/agy-a', { spawnFn: ok, cache, source: { HOME: '/h2' } }), ['gemini-pro-orchestrator-neon'])
  assert.equal(calls.length, 2, 'different HOME must not collide in cache')
  assert.equal(calls[0].timeout, 10000)

  // Default module cache clears cleanly via resetAgyModelsCache().
  resetAgyModelsCache()
  let defaultCalls = 0
  const countOk = () => { defaultCalls += 1; return { status: 0, stdout: 'gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n' } }
  assert.deepEqual(agyAvailableModels('/bin/agy-reset', { spawnFn: countOk, source: { HOME: '/hr' } }), ['gemini-pro-orchestrator-neon'])
  assert.deepEqual(agyAvailableModels('/bin/agy-reset', { spawnFn: countOk, source: { HOME: '/hr' } }), ['gemini-pro-orchestrator-neon'])
  assert.equal(defaultCalls, 1)
  resetAgyModelsCache()
  assert.deepEqual(agyAvailableModels('/bin/agy-reset', { spawnFn: countOk, source: { HOME: '/hr' } }), ['gemini-pro-orchestrator-neon'])
  assert.equal(defaultCalls, 2)
  resetAgyModelsCache()

  // Failure shapes: non-zero exit, timeout, a throw, and prose-only exit 0 -> null, and NOT permanently cached.
  const failures = [
    () => ({ status: 1, stdout: '' }),
    () => ({ status: null, error: Object.assign(new Error('spawnSync agy ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '' }),
    () => { throw new Error('ENOENT') },
    () => ({ status: 0, stdout: 'Fetching available models...\nre-authenticate required\n' }),
  ]
  for (const [i, spawnFn] of failures.entries()) {
    const failCache = new Map()
    let n = 0
    const counted = (...args) => { n += 1; return spawnFn(...args) }
    assert.equal(agyAvailableModels(`/bin/agy-f${i}`, { spawnFn: counted, cache: failCache }), null, `failure ${i}`)
    assert.equal(agyAvailableModels(`/bin/agy-f${i}`, { spawnFn: counted, cache: failCache }), null, `failure ${i} retry`)
    assert.equal(n, 2, `failure ${i} must not be cached permanently so transient failures recover`)
  }
  assert.equal(agyAvailableModels(null, { spawnFn: ok, cache: new Map() }), null)
})

test('buildAcpLaunch resolves the AGY default from the machine list and records the fallback', () => {
  const base = {
    env: { PATH: '/bin', HOME: '/nonexistent' },
    agyBinaryResolver: () => '/trusted/agy',
    agyVersionResolver: () => '1.5.12',
    overrideLoader: () => ({ overrides: {}, problems: [] }),
  }
  const seen = []
  const present = buildAcpLaunch('agy', { ...base, agyModelsResolver: (bin, opts) => { seen.push({ bin, hasSource: Boolean(opts?.source) }); return ['gemini-pro-orchestrator-neon'] } })
  assert.deepEqual(seen, [{ bin: '/trusted/agy', hasSource: true }])
  assert.equal(present.profile.model, 'gemini-pro-orchestrator-neon')
  assert.equal(present.fallback, null)

  const absent = buildAcpLaunch('agy', { ...base, agyModelsResolver: () => ['gemini-helium-xhigh'] })
  assert.equal(absent.profile.model, 'gemini-helium-xhigh')
  assert.equal(absent.profile.displayModel, 'agy/gemini-helium-xhigh')
  assert.equal(absent.profile.config.model, 'gemini-helium-xhigh')
  assert.equal(absent.profile.config.mode, 'plan')
  assert.equal(absent.settings.model, 'gemini-helium-xhigh')
  assert.equal(absent.fallback.requested, 'gemini-pro-orchestrator-neon')
  assert.equal(absent.fallback.model, 'gemini-helium-xhigh')
  assert.equal(absent.fallback.role, 'thinker')
  assert.match(absent.fallback.reason, /not in this machine's `agy models` list/)
  assert.equal(REVIEW_PROFILES.agy.model, 'gemini-pro-orchestrator-neon', 'the shipped profile is never mutated')

  const unreadable = buildAcpLaunch('agy', { ...base, agyModelsResolver: () => null })
  assert.equal(unreadable.profile.model, 'gemini-pro-orchestrator-neon')
  assert.equal(unreadable.fallback, null)

  // Non-AGY lanes never ask agy anything.
  const codex = buildAcpLaunch('codex', { ...base, env: { PATH: '/bin', OPENAI_API_KEY: 'x' }, agyModelsResolver: () => { throw new Error('asked') } })
  assert.equal(codex.fallback, null)
})

test('an operator lanes.json model override for agy is used as written and never asks agy models', () => {
  let asked = 0
  const launch = buildAcpLaunch('agy', {
    env: { PATH: '/bin', HOME: '/nonexistent' },
    agyBinaryResolver: () => '/trusted/agy',
    agyVersionResolver: () => '1.5.12',
    overrideLoader: () => ({ overrides: { agy: { model: 'gemini-helium-high' } }, problems: [] }),
    agyModelsResolver: () => { asked += 1; return [] },
  })
  assert.equal(launch.profile.model, 'gemini-helium-high')
  assert.equal(launch.fallback, null)
  assert.equal(asked, 0)
  // Even an override that names Neon itself is the operator's choice: no resolve.
  const neon = buildAcpLaunch('agy', {
    env: { PATH: '/bin', HOME: '/nonexistent' },
    agyBinaryResolver: () => '/trusted/agy',
    agyVersionResolver: () => '1.5.12',
    overrideLoader: () => ({ overrides: { agy: { model: 'gemini-pro-orchestrator-neon' } }, problems: [] }),
    agyModelsResolver: () => { asked += 1; return [] },
  })
  assert.equal(neon.profile.model, 'gemini-pro-orchestrator-neon')
  assert.equal(asked, 0)
})
