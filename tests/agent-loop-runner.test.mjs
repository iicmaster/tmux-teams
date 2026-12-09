// agent-loop-runner.test.mjs — runtime custody, loop-safety, worktree isolation,
// and human_gate pause/resume tests for `.tmux-teams/workflow.json`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_WORKFLOW_FILE, buildDefaultAgentWorkflow } from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-workflow.mjs'
import { createReviewPlan } from '../plugins/tmux-teams/skills/party-mode/scripts/review-policy.mjs'
import { REVIEW_PROFILES } from '../plugins/tmux-teams/skills/party-mode/scripts/review-profiles.mjs'
import {
  acquireTokenLease,
  answerAgentGate,
  buildAgentDispatchEnv,
  captureTreeDigest,
  ensureTokenWorktree,
  hopOutboxPath,
  inferReviewPartyType,
  mergeTokenWorktree,
  parseReviewGateReport,
  readAgentRunLedger,
  releaseTokenLease,
  resolveReviewPrimaryModel,
  runAgentWorkflow,
  summarizeAgentRuns,
} from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-loop-runner.mjs'

const RUNNER_CLI = fileURLToPath(
  new URL('../plugins/tmux-teams/skills/tmux-teams/scripts/agent-loop-runner.mjs', import.meta.url),
)

async function withTempRepo(prefix, fn, { initGit = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    mkdirSync(join(dir, '.tmux-teams'), { recursive: true })
    writeFileSync(
      join(dir, '.tmux-teams', AGENT_WORKFLOW_FILE),
      JSON.stringify(buildDefaultAgentWorkflow({ projectId: 'runner-test' }), null, 2),
      'utf8',
    )
    if (initGit) {
      spawnSync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8' })
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, encoding: 'utf8' })
      spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, encoding: 'utf8' })
      writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8')
      spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8' })
      spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, encoding: 'utf8' })
    }
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('happy path party-auto with spec_exists + grill_gate_plan pause, answer, and resume completes with custody ledger', async () => {
  await withTempRepo('runner-happy-', async (repo) => {
    const seenBriefs = []
    const executors = {
      checkSpecPresence: () => true,
      execAgent: ({ nodeId, briefText, agentSpec }) => {
        seenBriefs.push({ nodeId, briefText })
        const verdict = nodeId === 'plan' ? 'plan_ready' : 'done'
        return {
          ok: true,
          outbox_text: `summary for ${nodeId}\nAGENT_VERDICT: ${verdict}\n`,
          verdict,
          receipt_identity: `${agentSpec.model} (matched)`,
        }
      },
      execReviewGate: ({ kind }) => ({
        outcome: 'pass',
        report: { ok: true, kind, reviews: [] },
        findings: [],
      }),
      execCommand: () => ({ ok: true, exit_code: 0, stdout: 'all pass', stderr: '' }),
    }

    const paused = await runAgentWorkflow(repo, {
      tokenId: 'tok_happy',
      workflowId: 'party-auto',
      specPath: 'docs/specs/demo.md',
      specHash: 'sha256:abc',
      executors,
    })
    assert.equal(paused.ok, true)
    assert.equal(paused.status, 'waiting_human')
    assert.equal(paused.node_id, 'grill_gate_plan')
    assert.match(paused.question_hash, /^sha256:/)

    const ans = answerAgentGate(repo, {
      tokenId: 'tok_happy',
      hopIndex: paused.hop_index,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'Approved plan',
      actor: 'human:master',
    })
    assert.equal(ans.ok, true, ans.detail)
    assert.equal(ans.next_node, 'implement')

    const finished = await runAgentWorkflow(repo, {
      tokenId: 'tok_happy',
      workflowId: 'party-auto',
      executors,
    })
    assert.equal(finished.ok, true, finished.reason)
    assert.equal(finished.status, 'completed')

    const ledger = readAgentRunLedger(repo, 'tok_happy')
    assert.equal(ledger.ok, true)
    assert.equal(ledger.state.status, 'completed')
    assert.ok(seenBriefs.some((b) => b.nodeId === 'implement' && b.briefText.includes('Approved plan')))
  })
})

test('bounded verify loop retries up to max_revisits with context handoff manifest, then blocks when exceeded', async () => {
  await withTempRepo('runner-loop-', async (repo) => {
    let verifyCalls = 0
    const implementBriefs = []
    const executors = {
      execAgent: ({ nodeId, briefText, agentSpec }) => {
        if (nodeId === 'implement') implementBriefs.push(briefText)
        return {
          ok: true,
          outbox_text: `impl ok\nAGENT_VERDICT: done\n`,
          verdict: 'done',
          receipt_identity: `${agentSpec.model} (matched)`,
        }
      },
      execCommand: () => {
        verifyCalls += 1
        if (verifyCalls <= 2) {
          return { ok: false, exit_code: 1, stdout: '', stderr: `fail #${verifyCalls}` }
        }
        return { ok: true, exit_code: 0, stdout: 'ok', stderr: '' }
      },
      execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
    }

    const res = await runAgentWorkflow(repo, {
      tokenId: 'tok_loop_pass',
      workflowId: 'quick-fix',
      executors,
    })
    assert.equal(res.ok, true, res.reason)
    assert.equal(res.status, 'completed')
    assert.equal(verifyCalls, 3)
    assert.equal(implementBriefs.length, 3)
    // Context handoff manifest on hop after first verify fail references hop outbox
    assert.match(implementBriefs[1], /\[verify\] -> fail \(command_exit\)/)

    // Exceeding max_revisits (quick-fix verify->implement max_revisits=5, unique digests so stagnation won't trip first)
    let failSeq = 0
    const resExceed = await runAgentWorkflow(repo, {
      tokenId: 'tok_loop_exceed',
      workflowId: 'quick-fix',
      executors: {
        ...executors,
        execCommand: () => {
          failSeq += 1
          return { ok: false, exit_code: 1, stdout: '', stderr: `distinct error ${failSeq}` }
        },
      },
    })
    assert.equal(resExceed.ok, false)
    assert.equal(resExceed.status, 'blocked')
    assert.equal(resExceed.code, 'max_revisits_exceeded')
  })
})

test('stagnation detector blocks after consecutive identical failure_digest reaches threshold', async () => {
  await withTempRepo('runner-stag-', async (repo) => {
    const res = await runAgentWorkflow(repo, {
      tokenId: 'tok_stag',
      workflowId: 'quick-fix',
      executors: {
        execAgent: ({ agentSpec }) => ({
          ok: true,
          outbox_text: 'AGENT_VERDICT: done\n',
          verdict: 'done',
          receipt_identity: agentSpec.model,
        }),
        execCommand: () => ({ ok: false, exit_code: 1, stdout: 'same error', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(res.ok, false)
    assert.equal(res.status, 'blocked')
    assert.equal(res.code, 'stagnation_detected')
  })
})

test('blocks on no_outbox, identity_mismatch, unmatched_verdict, and readonly_tree_mutated', async () => {
  await withTempRepo('runner-neg-', async (repo) => {
    const baseExecutors = {
      checkSpecPresence: () => true,
      execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
    }

    const rNoOutbox = await runAgentWorkflow(repo, {
      tokenId: 'tok_no_outbox',
      workflowId: 'quick-fix',
      executors: {
        ...baseExecutors,
        execAgent: () => ({ ok: true, outbox_text: null, receipt_identity: 'gpt-6-luna' }),
      },
    })
    assert.equal(rNoOutbox.code, 'no_outbox')

    const rIdMismatch = await runAgentWorkflow(repo, {
      tokenId: 'tok_id_mismatch',
      workflowId: 'quick-fix',
      executors: {
        ...baseExecutors,
        execAgent: () => ({ ok: false, error_code: 'identity_mismatch', reason: 'expected gpt-6-luna' }),
      },
    })
    assert.equal(rIdMismatch.code, 'identity_mismatch')

    const rUnmatched = await runAgentWorkflow(repo, {
      tokenId: 'tok_unmatched',
      workflowId: 'quick-fix',
      executors: {
        ...baseExecutors,
        execAgent: ({ agentSpec }) => ({
          ok: true,
          outbox_text: 'AGENT_VERDICT: mystery\n',
          verdict: 'mystery',
          receipt_identity: agentSpec.model,
        }),
      },
    })
    assert.equal(rUnmatched.code, 'unmatched_verdict')

    // Read-only mutation guard on party-auto `plan` (`architect` is execution_mode: read-only)
    let treeSeq = 0
    const rMutated = await runAgentWorkflow(repo, {
      tokenId: 'tok_ro_mutated',
      workflowId: 'party-auto',
      executors: {
        ...baseExecutors,
        captureTree: () => {
          treeSeq += 1
          return `sha256:tree_${treeSeq}`
        },
        execAgent: ({ agentSpec }) => ({
          ok: true,
          outbox_text: 'AGENT_VERDICT: plan_ready\n',
          verdict: 'plan_ready',
          receipt_identity: agentSpec.model,
        }),
      },
    })
    assert.equal(rMutated.code, 'readonly_tree_mutated')
  })
})

test('human_gate rejects stale question_hash, wrong hop_index, non-human actor, duplicate answer, and active lease lock', async () => {
  await withTempRepo('runner-gate-sec-', async (repo) => {
    const paused = await runAgentWorkflow(repo, {
      tokenId: 'tok_gate',
      workflowId: 'party-auto',
      executors: {
        checkSpecPresence: () => true,
        execAgent: ({ agentSpec }) => ({
          ok: true,
          outbox_text: 'AGENT_VERDICT: plan_ready\n',
          verdict: 'plan_ready',
          receipt_identity: agentSpec.model,
        }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(paused.status, 'waiting_human')

    // Non-human actor
    const badActor = answerAgentGate(repo, {
      tokenId: 'tok_gate',
      hopIndex: paused.hop_index,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'ok',
      actor: 'agent:claude',
    })
    assert.equal(badActor.ok, false)
    assert.equal(badActor.code, 'invalid_actor')

    // Stale hash
    const staleHash = answerAgentGate(repo, {
      tokenId: 'tok_gate',
      hopIndex: paused.hop_index,
      questionHash: 'sha256:stale',
      outcome: 'approved',
      answer: 'ok',
    })
    assert.equal(staleHash.ok, false)
    assert.equal(staleHash.code, 'stale_or_mismatched_gate')

    // Wrong hop index
    const wrongHop = answerAgentGate(repo, {
      tokenId: 'tok_gate',
      hopIndex: paused.hop_index + 1,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'ok',
    })
    assert.equal(wrongHop.ok, false)
    assert.equal(wrongHop.code, 'stale_or_mismatched_gate')

    // Active lease lock prevents concurrent resume
    const lease = acquireTokenLease(repo, 'tok_gate', 'other-run')
    assert.equal(lease.ok, true)
    const lockedRes = await runAgentWorkflow(repo, { tokenId: 'tok_gate', workflowId: 'party-auto' })
    assert.equal(lockedRes.ok, false)
    assert.equal(lockedRes.code, 'lease_held')
    releaseTokenLease(repo, 'tok_gate', 'other-run')

    // Valid answer succeeds; duplicate answer rejected
    const good = answerAgentGate(repo, {
      tokenId: 'tok_gate',
      hopIndex: paused.hop_index,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'proceed',
      actor: 'human:master',
    })
    assert.equal(good.ok, true)

    const dup = answerAgentGate(repo, {
      tokenId: 'tok_gate',
      hopIndex: paused.hop_index,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'proceed again',
      actor: 'human:master',
    })
    assert.equal(dup.ok, false)
    assert.equal(dup.code, 'not_waiting_human')
  })
})

test('token-scoped worktree delivery completes when autoMerge=false on dirty main, and fails closed when autoMerge=true', async () => {
  await withTempRepo('runner-wt-', async (repo) => {
    // Dirty main repo
    writeFileSync(join(repo, 'README.md'), 'user dirty edit\n', 'utf8')

    // autoMerge=false succeeds and reports main_dirty without touching user files
    const resNoMerge = await runAgentWorkflow(repo, {
      tokenId: 'tok_wt_nomerge',
      workflowId: 'quick-fix',
      autoMerge: false,
      executors: {
        execAgent: ({ workdir, agentSpec }) => {
          writeFileSync(join(workdir, 'feature.txt'), 'new work\n', 'utf8')
          return {
            ok: true,
            outbox_text: 'AGENT_VERDICT: done\n',
            verdict: 'done',
            receipt_identity: `${agentSpec.model} (matched)`,
          }
        },
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(resNoMerge.ok, true, resNoMerge.reason)
    assert.equal(resNoMerge.status, 'completed')
    assert.equal(resNoMerge.delivery.merged, false)
    assert.equal(resNoMerge.delivery.main_dirty, true)
    assert.equal(resNoMerge.delivery.ready_to_merge, false)
    assert.equal(existsSync(hopOutboxPath(repo, 'tok_wt_nomerge', 0, 'implement')), true)

    // autoMerge=true fails closed on dirty main repo
    const res = await runAgentWorkflow(repo, {
      tokenId: 'tok_wt',
      workflowId: 'quick-fix',
      autoMerge: true,
      executors: {
        execAgent: ({ workdir, agentSpec }) => {
          writeFileSync(join(workdir, 'feature.txt'), 'new work\n', 'utf8')
          return {
            ok: true,
            outbox_text: 'AGENT_VERDICT: done\n',
            verdict: 'done',
            receipt_identity: `${agentSpec.model} (matched)`,
          }
        },
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })

    assert.equal(res.ok, false)
    assert.equal(res.status, 'blocked')
    assert.equal(res.code, 'main_tree_dirty')
    // User's dirty file in main repo was NOT overwritten
    assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'user dirty edit\n')

    // CLI status + summarizeAgentRuns
    const summary = summarizeAgentRuns(repo, 'tok_wt')
    assert.equal(summary.length, 1)
    assert.equal(summary[0].status, 'blocked')
    const cli = spawnSync(process.execPath, [RUNNER_CLI, 'status', repo, '--json'], { encoding: 'utf8' })
    assert.equal(cli.status, 0, cli.stderr)
    assert.equal(JSON.parse(cli.stdout)[0].token_id, 'tok_wt')
  }, { initGit: true })
})

test('autoMerge succeeds on clean main repo even when .tmux-teams and .mailbox-out exist untracked', async () => {
  await withTempRepo('runner-automerge-', async (repo) => {
    // Commit workflow.json so main repo has clean tracked state (with untracked agent-runs & mailbox-out)
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'add workflow'], { cwd: repo, encoding: 'utf8' })

    const res = await runAgentWorkflow(repo, {
      tokenId: 'tok_merge_ok',
      workflowId: 'quick-fix',
      autoMerge: true,
      executors: {
        execAgent: ({ workdir, agentSpec }) => {
          writeFileSync(join(workdir, 'delivered.txt'), 'shipped\n', 'utf8')
          return {
            ok: true,
            outbox_text: 'AGENT_VERDICT: done\n',
            verdict: 'done',
            receipt_identity: agentSpec.model,
          }
        },
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })

    assert.equal(res.ok, true, res.reason)
    assert.equal(res.status, 'completed')
    assert.equal(res.delivery.merged, true)
    assert.equal(readFileSync(join(repo, 'delivered.txt'), 'utf8'), 'shipped\n')
  }, { initGit: true })
})

test('contract: parseReviewGateReport maps review-gate OBJECTIONS (synthesis.mustFix + blocking findings) to blocking, not blocked', () => {
  const objectionsReport = JSON.stringify({
    ok: false,
    count: 3,
    synthesis: { verdict: 'OBJECTIONS', mustFix: [{ id: 'f1', summary: 'missing edge guard' }] },
    reviews: [
      { profile: 'agy', review: { findings: [{ blocking: true, detail: 'race condition' }] } },
    ],
  })
  const parsedObj = parseReviewGateReport(objectionsReport, '', 5, 'completion_review')
  assert.equal(parsedObj.outcome, 'blocking')
  assert.equal(parsedObj.findings.length, 2)
  assert.match(parsedObj.failure_digest, /^sha256:/)

  const transportFail = parseReviewGateReport('', 'transport error', 3, 'plan_review')
  assert.equal(transportFail.outcome, 'blocked')

  const passReport = JSON.stringify({ ok: true, count: 3, synthesis: { verdict: 'PASS', mustFix: [] }, reviews: [] })
  assert.equal(parseReviewGateReport(passReport, '', 0, 'plan_review').outcome, 'pass')
})

test('contract: captureTreeDigest ignores .tmux-teams and .mailbox-out even without global gitignore', async () => {
  await withTempRepo('runner-ro-clean-', async (repo) => {
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'clean'], { cwd: repo, encoding: 'utf8' })

    const prevGlobal = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    try {
      const before = captureTreeDigest(repo)
      mkdirSync(join(repo, '.mailbox-out'), { recursive: true })
      writeFileSync(join(repo, '.mailbox-out', 'task123'), 'outbox bytes\n', 'utf8')
      mkdirSync(join(repo, '.tmux-teams', 'liveness'), { recursive: true })
      writeFileSync(join(repo, '.tmux-teams', 'liveness', 'task123.json'), '{}', 'utf8')
      const after = captureTreeDigest(repo)
      assert.equal(after, before)

      writeFileSync(join(repo, 'README.md'), 'real mutation\n', 'utf8')
      assert.notEqual(captureTreeDigest(repo), before)
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal
    }
  }, { initGit: true })
})

test('buildAgentDispatchEnv resolves CODEX_PATH / AGY_BIN and strips AGY reasoning effort', () => {
  const binDir = mkdtempSync(join(tmpdir(), 'runner-bin-'))
  try {
    const fakeCodex = join(binDir, 'codex')
    const fakeAgy = join(binDir, 'agy')
    writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n', 'utf8')
    writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(fakeCodex, 0o755)
    chmodSync(fakeAgy, 0o755)

    const codexRes = buildAgentDispatchEnv(
      { adapter: 'codex', model: 'gpt-6-luna', reasoning_effort: 'max', execution_mode: 'write' },
      { PATH: binDir },
    )
    assert.equal(codexRes.adapterArg, 'codex')
    assert.equal(codexRes.env.CODEX_PATH, realpathSync(fakeCodex))
    assert.equal(codexRes.env.ACP_PERMISSIONS, 'default')
    assert.equal(codexRes.env.ACP_REASONING_EFFORT, 'max')
    assert.equal(codexRes.env.ACP_EXPECT_REASONING_EFFORT, 'max')

    const agyRes = buildAgentDispatchEnv(
      { adapter: 'agy', model: 'gemini-pro-orchestrator-neon', reasoning_effort: 'high', execution_mode: 'read-only' },
      { PATH: binDir, ACP_REASONING_EFFORT: 'high', ACP_EXPECT_REASONING_EFFORT: 'high' },
    )
    assert.equal(agyRes.adapterArg, 'agy')
    assert.equal(agyRes.env.AGY_BIN, realpathSync(fakeAgy))
    assert.equal(agyRes.env.AGY_SKIP_DOWNLOAD, '1')
    assert.equal(agyRes.env.ACP_PERMISSIONS, 'deny')
    assert.equal(agyRes.env.ACP_REASONING_EFFORT, undefined)
    assert.equal(agyRes.env.ACP_EXPECT_REASONING_EFFORT, undefined)

    const ocRes = buildAgentDispatchEnv(
      { adapter: 'opencode', model: 'deepseek-v4.1-flash-free', execution_mode: 'write' },
      { PATH: binDir },
    )
    assert.equal(ocRes.adapterArg, 'claude')
    assert.equal(ocRes.env.ACP_MODEL, 'opencode/deepseek-v4.1-flash-free')
    assert.equal(ocRes.env.ACP_EXPECT_MODEL, 'opencode/deepseek-v4.1-flash-free')
    assert.match(ocRes.env.ACP_CMD, /^npx -y /)

    const claudeRes = buildAgentDispatchEnv(
      { adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'read-only' },
      { PATH: binDir },
    )
    assert.equal(claudeRes.adapterArg, 'claude')
    assert.equal(claudeRes.env.ANTHROPIC_MODEL, 'claude-opus-5-5')
    assert.equal(claudeRes.env.ACP_MODEL, 'opus')
    assert.equal(claudeRes.env.ACP_EXPECT_MODEL, 'opus')
    assert.equal(claudeRes.env.ACP_PERMISSIONS, 'deny')
  } finally {
    rmSync(binDir, { recursive: true, force: true })
  }
})

test('mergeTokenWorktree stages and merges when .gitignore ignores .tmux-teams and .mailbox-out', async () => {
  await withTempRepo('runner-gitignore-merge-', async (repo) => {
    writeFileSync(join(repo, '.gitignore'), '.tmux-teams/agent-runs/\n.tmux-teams/worktrees/\n.mailbox-out/\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'add gitignore'], { cwd: repo, encoding: 'utf8' })

    const wt = ensureTokenWorktree(repo, 'tok_gi_merge')
    assert.equal(wt.ok, true)
    mkdirSync(join(wt.workdir, '.tmux-teams', 'runner-logs'), { recursive: true })
    writeFileSync(join(wt.workdir, '.tmux-teams', 'runner-logs', 'dev.log'), 'log\n', 'utf8')
    mkdirSync(join(wt.workdir, '.mailbox-out'), { recursive: true })
    writeFileSync(join(wt.workdir, '.mailbox-out', 'dev'), 'outbox\n', 'utf8')
    writeFileSync(join(wt.workdir, 'feature.txt'), 'hello\n', 'utf8')

    const res = mergeTokenWorktree(repo, 'tok_gi_merge', { autoMerge: true })
    assert.equal(res.ok, true, res.reason)
    assert.equal(res.merged, true)
    assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'hello\n')
  }, { initGit: true })
})

test('captureTreeDigest detects byte edits inside existing untracked and gitignored files', async () => {
  await withTempRepo('runner-untracked-digest-', async (repo) => {
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    writeFileSync(join(repo, 'untracked-note.txt'), 'version-1\n', 'utf8')
    writeFileSync(join(repo, 'ignored.log'), 'log-1\n', 'utf8')
    const d1 = captureTreeDigest(repo)

    // Mutate bytes of the ALREADY untracked file (status path stays `?? untracked-note.txt`)
    writeFileSync(join(repo, 'untracked-note.txt'), 'version-2\n', 'utf8')
    const d2 = captureTreeDigest(repo)
    assert.notEqual(d2, d1, 'digest must change when untracked file bytes change')

    // Mutate bytes of an ignored non-runtime file
    writeFileSync(join(repo, 'ignored.log'), 'log-2\n', 'utf8')
    const d3 = captureTreeDigest(repo)
    assert.notEqual(d3, d2, 'digest must change when ignored file bytes change')
  }, { initGit: true })
})

test('ensureTokenWorktree & mergeTokenWorktree reject symlinked/foreign worktrees and stale fresh-token paths', async () => {
  await withTempRepo('runner-wt-verify-', async (repo) => {
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    const outside = mkdtempSync(join(tmpdir(), 'runner-outside-'))
    try {
      mkdirSync(join(repo, '.tmux-teams', 'worktrees'), { recursive: true })
      symlinkSync(outside, join(repo, '.tmux-teams', 'worktrees', 'tok_symlink'))
      const resSym = ensureTokenWorktree(repo, 'tok_symlink')
      assert.equal(resSym.ok, false)
      assert.match(resSym.reason, /symlink|not a directory/)

      const mergeSym = mergeTokenWorktree(repo, 'tok_symlink', { autoMerge: true })
      assert.equal(mergeSym.ok, false)
      assert.equal(mergeSym.code, 'unsafe_worktree')

      // Stale pre-existing branch or directory must fail closed for a fresh run
      mkdirSync(join(repo, '.tmux-teams', 'worktrees', 'tok_stale_fresh', '.git'), { recursive: true })
      const freshFail = await runAgentWorkflow(repo, {
        tokenId: 'tok_stale_fresh',
        workflowId: 'quick-fix',
      })
      assert.equal(freshFail.ok, false)
      assert.equal(freshFail.code, 'worktree_failed')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  }, { initGit: true })
})

test('runAgentWorkflow verifies specHash bytes and rejects tampered spec files', async () => {
  await withTempRepo('runner-spechash-', async (repo) => {
    mkdirSync(join(repo, 'docs', 'specs'), { recursive: true })
    const specRel = 'docs/specs/my-spec.md'
    const original = '# Spec: Tamper Check\n\n- status: todo\n'
    writeFileSync(join(repo, specRel), original, 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    // Pass a mismatched hash -> must fail closed immediately with spec_hash_mismatch
    const res = await runAgentWorkflow(repo, {
      tokenId: 'tok_bad_spec',
      workflowId: 'quick-fix',
      specPath: specRel,
      specHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'spec_hash_mismatch')
  }, { initGit: true })
})

test('acquireTokenLease safely reclaims dead-PID stale lock and preserves live lock', async () => {
  await withTempRepo('runner-lease-race-', async (repo) => {
    const lockPath = join(repo, '.tmux-teams', 'agent-runs', 'tok_race.lock')
    mkdirSync(join(repo, '.tmux-teams', 'agent-runs'), { recursive: true })
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, run_id: 'dead-run' }), 'utf8')

    const got = acquireTokenLease(repo, 'tok_race', 'live-run-1')
    assert.equal(got.ok, true)
    const held = acquireTokenLease(repo, 'tok_race', 'live-run-2')
    assert.equal(held.ok, false)
    assert.equal(held.code, 'lease_held')
    releaseTokenLease(repo, 'tok_race', 'live-run-1')

    // Corrupt / partial / unreadable lock must fail closed and NEVER be unlinked
    writeFileSync(lockPath, '{partial-json', 'utf8')
    const corrupt = acquireTokenLease(repo, 'tok_race', 'live-run-3')
    assert.equal(corrupt.ok, false)
    assert.equal(corrupt.code, 'lease_held')
    assert.equal(readFileSync(lockPath, 'utf8'), '{partial-json')
    rmSync(lockPath, { force: true })
  })
})

test('non-git token_isolated fails closed and non-git captureTreeDigest tracks file edits', async () => {
  await withTempRepo('runner-nongit-', async (repo) => {
    const wtFail = ensureTokenWorktree(repo, 'tok_nongit')
    assert.equal(wtFail.ok, false)
    assert.match(wtFail.reason, /requires a git repository/)

    writeFileSync(join(repo, 'note.txt'), 'v1\n', 'utf8')
    const d1 = captureTreeDigest(repo)
    assert.match(d1, /^sha256:/)
    writeFileSync(join(repo, 'note.txt'), 'v2\n', 'utf8')
    const d2 = captureTreeDigest(repo)
    assert.notEqual(d2, d1, 'non-git captureTreeDigest must detect file edits')

    // Workflow with token_isolated in non-git repo blocks cleanly
    const blocked = await runAgentWorkflow(repo, { tokenId: 'tok_nongit_run', workflowId: 'quick-fix' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'worktree_failed')
  }, { initGit: false })
})

test('workflow_digest, review_gate_mode, artifact_hash, and missing spec fail closed across pause/resume', async () => {
  await withTempRepo('runner-continuity-', async (repo) => {
    mkdirSync(join(repo, 'docs', 'specs'), { recursive: true })
    const specRel = 'docs/specs/cont.md'
    const specText = '# Spec\n\n- status: todo\n'
    writeFileSync(join(repo, specRel), specText, 'utf8')
    const specHash = `sha256:${createHash('sha256').update(specText, 'utf8').digest('hex')}`
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'add spec'], { cwd: repo, encoding: 'utf8' })

    const seenGateModes = []
    const paused = await runAgentWorkflow(repo, {
      tokenId: 'tok_cont',
      workflowId: 'party-auto',
      specPath: specRel,
      specHash,
      reviewGateMode: 'strict',
      reviewTier: 'top',
      executors: {
        execAgent: ({ agentSpec, workdir, nodeId }) => {
          const out = join(workdir, '.tmux-teams', 'agent-runs', `${nodeId}.md`)
          mkdirSync(join(workdir, '.tmux-teams', 'agent-runs'), { recursive: true })
          writeFileSync(out, 'plan content\nAGENT_VERDICT: plan_ready\n', 'utf8')
          return {
            ok: true,
            outbox_path: out,
            outbox_text: 'plan content\nAGENT_VERDICT: plan_ready\n',
            verdict: 'plan_ready',
            receipt_identity: `${agentSpec.model} (matched)`,
          }
        },
        execReviewGate: ({ reviewGateMode, reviewTier }) => {
          seenGateModes.push({ reviewGateMode, reviewTier })
          return { outcome: 'pass', report: { ok: true }, findings: [] }
        },
      },
    })
    assert.equal(paused.status, 'waiting_human')
    assert.equal(paused.review_gate_mode, 'strict')
    assert.equal(paused.review_tier, 'top')
    assert.deepEqual(seenGateModes[0], { reviewGateMode: 'strict', reviewTier: 'top' })

    // Missing/modified pending artifact fails answerAgentGate
    const savedOutbox = paused.artifact
    const origOutbox = readFileSync(savedOutbox, 'utf8')
    writeFileSync(savedOutbox, 'tampered artifact\n', 'utf8')
    const tamperedAns = answerAgentGate(repo, {
      tokenId: 'tok_cont',
      hopIndex: paused.hop_index,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'ok',
    })
    assert.equal(tamperedAns.ok, false)
    assert.equal(tamperedAns.code, 'artifact_hash_mismatch')
    writeFileSync(savedOutbox, origOutbox, 'utf8')

    // Modifying workflow.json mid-run fails closed with workflow_digest_mismatch
    const wfPath = join(repo, '.tmux-teams', AGENT_WORKFLOW_FILE)
    const origWf = readFileSync(wfPath, 'utf8')
    const parsedWf = JSON.parse(origWf)
    parsedWf.limits.max_hops += 1
    writeFileSync(wfPath, JSON.stringify(parsedWf, null, 2), 'utf8')
    const wfMismatch = answerAgentGate(repo, {
      tokenId: 'tok_cont',
      hopIndex: paused.hop_index,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'ok',
    })
    assert.equal(wfMismatch.ok, false)
    assert.equal(wfMismatch.code, 'workflow_digest_mismatch')
    writeFileSync(wfPath, origWf, 'utf8')

    // Valid answer succeeds; resume preserves pinned reviewGateMode/reviewTier and detects missing spec
    const okAns = answerAgentGate(repo, {
      tokenId: 'tok_cont',
      hopIndex: paused.hop_index,
      questionHash: paused.question_hash,
      outcome: 'approved',
      answer: 'approved plan',
    })
    assert.equal(okAns.ok, true)

    // Delete approved spec from worktree and repo -> resume must fail closed with spec_hash_mismatch
    rmSync(join(repo, '.tmux-teams', 'worktrees', 'tok_cont', specRel), { force: true })
    rmSync(join(repo, specRel), { force: true })
    const missingSpec = await runAgentWorkflow(repo, {
      tokenId: 'tok_cont',
      workflowId: 'party-auto',
    })
    assert.equal(missingSpec.ok, false)
    assert.equal(missingSpec.code, 'spec_hash_mismatch')

    // Mismatched review policy on resume fails closed on a separate fresh token
    writeFileSync(join(repo, specRel), specText, 'utf8')
    const paused2 = await runAgentWorkflow(repo, {
      tokenId: 'tok_cont_pol',
      workflowId: 'party-auto',
      specPath: specRel,
      specHash,
      reviewGateMode: 'strict',
      reviewTier: 'top',
      executors: {
        execAgent: ({ agentSpec }) => ({
          ok: true,
          outbox_text: 'plan\nAGENT_VERDICT: plan_ready\n',
          verdict: 'plan_ready',
          receipt_identity: `${agentSpec.model} (matched)`,
        }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(paused2.status, 'waiting_human')
    const ans2 = answerAgentGate(repo, {
      tokenId: 'tok_cont_pol',
      hopIndex: paused2.hop_index,
      questionHash: paused2.question_hash,
      outcome: 'approved',
      answer: 'ok',
    })
    assert.equal(ans2.ok, true)
    const badPolicy = await runAgentWorkflow(repo, {
      tokenId: 'tok_cont_pol',
      workflowId: 'party-auto',
      reviewGateMode: 'opencode-free',
    })
    assert.equal(badPolicy.ok, false)
    assert.equal(badPolicy.code, 'review_policy_mismatch')

    // Env-configured policy (REVIEW_GATE_MODE / REVIEW_GATE_TIER) must persist across pause/resume even if env changes later
    const savedMode = process.env.REVIEW_GATE_MODE
    const savedTier = process.env.REVIEW_GATE_TIER
    process.env.REVIEW_GATE_MODE = 'opencode-free'
    process.env.REVIEW_GATE_TIER = 'base'
    let envSeenOnResume = null
    try {
      const pausedEnv = await runAgentWorkflow(repo, {
        tokenId: 'tok_cont_env',
        workflowId: 'party-auto',
        specPath: specRel,
        specHash,
        executors: {
          execAgent: ({ agentSpec }) => ({
            ok: true,
            outbox_text: 'plan\nAGENT_VERDICT: plan_ready\n',
            verdict: 'plan_ready',
            receipt_identity: `${agentSpec.model} (matched)`,
          }),
          execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
        },
      })
      assert.equal(pausedEnv.status, 'waiting_human')
      assert.equal(pausedEnv.review_gate_mode, 'opencode-free')
      assert.equal(pausedEnv.review_tier, 'base')
      const ansEnv = answerAgentGate(repo, {
        tokenId: 'tok_cont_env',
        hopIndex: pausedEnv.hop_index,
        questionHash: pausedEnv.question_hash,
        outcome: 'approved',
        answer: 'go',
      })
      assert.equal(ansEnv.ok, true)

      // Flip env before resuming -> runner MUST keep pinned opencode-free + base
      process.env.REVIEW_GATE_MODE = 'strict'
      process.env.REVIEW_GATE_TIER = 'top'
      const resumedEnv = await runAgentWorkflow(repo, {
        tokenId: 'tok_cont_env',
        workflowId: 'party-auto',
        executors: {
          execAgent: ({ agentSpec }) => ({
            ok: true,
            outbox_text: 'done\nAGENT_VERDICT: done\n',
            verdict: 'done',
            receipt_identity: `${agentSpec.model} (matched)`,
          }),
          execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
          execReviewGate: ({ reviewGateMode, reviewTier }) => {
            envSeenOnResume = { reviewGateMode, reviewTier }
            return { outcome: 'pass', report: { ok: true }, findings: [] }
          },
        },
      })
      assert.equal(resumedEnv.ok, true, resumedEnv.reason)
      assert.deepEqual(envSeenOnResume, { reviewGateMode: 'opencode-free', reviewTier: 'base' })
    } finally {
      if (savedMode === undefined) delete process.env.REVIEW_GATE_MODE
      else process.env.REVIEW_GATE_MODE = savedMode
      if (savedTier === undefined) delete process.env.REVIEW_GATE_TIER
      else process.env.REVIEW_GATE_TIER = savedTier
    }
  })
})

test('review_gate passes actual AGY worker model as primaryCandidate so tiered panel never seats AGY against itself', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-agy-only-'))
  try {
    mkdirSync(join(dir, '.tmux-teams'), { recursive: true })
    const wf = buildDefaultAgentWorkflow({ projectId: 'agy-only-wf' })
    for (const agent of Object.values(wf.agents)) {
      agent.adapter = 'agy'
      agent.model = 'gemini-pro-orchestrator-neon'
      delete agent.reasoning_effort
    }
    writeFileSync(join(dir, '.tmux-teams', AGENT_WORKFLOW_FILE), JSON.stringify(wf, null, 2), 'utf8')
    spawnSync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, encoding: 'utf8' })
    mkdirSync(join(dir, 'docs', 'specs'), { recursive: true })
    const specRel = 'docs/specs/2026-12-09-agy-only.md'
    const specText = '# AGY Only Spec\nMust review with non-AGY models.\n'
    writeFileSync(join(dir, specRel), specText, 'utf8')
    writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, encoding: 'utf8' })
    const specHash = `sha256:${createHash('sha256').update(specText, 'utf8').digest('hex')}`

    let observedPacketPrimary = null
    let completionReviewers = null
    const runRes = await runAgentWorkflow(dir, {
      tokenId: 'tok_agy_only',
      workflowId: 'quick-fix',
      specPath: specRel,
      specHash,
      reviewGateMode: 'tiered',
      reviewTier: 'default',
      executors: {
        execAgent: ({ nodeId, agentSpec }) => ({
          ok: true,
          outbox_text: `${nodeId}\nAGENT_VERDICT: ${nodeId === 'plan' ? 'plan_ready' : 'done'}\n`,
          verdict: nodeId === 'plan' ? 'plan_ready' : 'done',
          receipt_identity: `${agentSpec.model} (matched)`,
        }),
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: ({ packetPath, kind, reviewGateMode, reviewTier }) => {
          const pkt = JSON.parse(readFileSync(packetPath, 'utf8'))
          if (kind === 'plan_review') {
            assert.equal(pkt.review_gate?.review_scope?.schema, 'tmux-teams.pre-dispatch-plan-review.v1')
            assert.equal(pkt.review_gate?.review_scope?.stage, 'before_worker_dispatch')
            assert.equal(pkt.review_gate?.party_type, 'plan_critique')
          }
          if (kind === 'completion_review') {
            assert.equal(pkt.review_gate?.review_scope?.schema, 'tmux-teams.post-execution-completion-review.v1')
            assert.equal(pkt.review_gate?.review_scope?.stage, 'after_execution')
            assert.equal(pkt.review_gate?.party_type, 'code_review')
            observedPacketPrimary = pkt.primary
            const plan = createReviewPlan(pkt.primary, { policyMode: reviewGateMode, tier: reviewTier })
            assert.equal(plan.blocked, false)
            completionReviewers = plan.reviewers.map((id) => REVIEW_PROFILES[id]?.model)
          }
          return { outcome: 'pass', report: { ok: true }, findings: [] }
        },
      },
    })
    assert.equal(runRes.ok, true, runRes.reason)
    assert.equal(observedPacketPrimary, 'gemini-pro-orchestrator-neon')
    assert.equal(Array.isArray(completionReviewers), true)
    assert.equal(completionReviewers.includes('gemini-pro-orchestrator-neon'), false)

    // Unexecuted review_gate without executed or unambiguous predecessor fails closed (returns null)
    const customWf = buildDefaultAgentWorkflow({ projectId: 'ambig-wf' })
    const unexecutedCompletion = resolveReviewPrimaryModel({
      wf: customWf.workflows['party-auto'],
      agents: customWf.agents,
      artifacts: [],
      nodeId: 'completion_review',
      kind: 'completion_review',
    })
    assert.equal(unexecutedCompletion, null)

    const ambigEdgesWf = {
      nodes: {
        a1: { type: 'agent', agent: 'architect' },
        a2: { type: 'agent', agent: 'dev' },
        rg: { type: 'review_gate', kind: 'plan_review' },
      },
      edges: [
        { from: 'a1', to: 'rg', when: 'done' },
        { from: 'a2', to: 'rg', when: 'done' },
      ],
    }
    assert.equal(
      resolveReviewPrimaryModel({ wf: ambigEdgesWf, agents: customWf.agents, artifacts: [], nodeId: 'rg', kind: 'plan_review' }),
      null,
    )
    const uniqEdgesWf = {
      nodes: ambigEdgesWf.nodes,
      edges: [{ from: 'a1', to: 'rg', when: 'plan_ready' }],
    }
    assert.equal(
      resolveReviewPrimaryModel({ wf: uniqEdgesWf, agents: customWf.agents, artifacts: [], nodeId: 'rg', kind: 'plan_review' }),
      customWf.agents.architect.model,
    )
    assert.equal(inferReviewPartyType({ kind: 'plan_review', prompt: 'Add OAuth token auth' }), 'plan_critique')
    assert.equal(inferReviewPartyType({ kind: 'completion_review', prompt: 'Fix symlink confinement and auth token' }), 'security_audit')
    assert.equal(inferReviewPartyType({ kind: 'completion_review', prompt: 'Review the authentication and authorization flow' }), 'security_audit')
    assert.equal(inferReviewPartyType({ kind: 'completion_review', prompt: 'Handle unauthorized session state' }), 'security_audit')
    assert.equal(inferReviewPartyType({ kind: 'completion_review', prompt: 'Bump release version tag and CI migration' }), 'release_ops')
    assert.equal(inferReviewPartyType({ kind: 'completion_review', prompt: 'Redesign dashboard modal CSS layout' }), 'ux_product')
    assert.equal(inferReviewPartyType({ kind: 'completion_review', prompt: 'Refactor array helper' }), 'code_review')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
