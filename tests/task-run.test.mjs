// task-run.test.mjs — 1-command task execution, spec-only authoring, mode mismatch
// fail-fast, and CLI spawn from paths containing spaces.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AGENT_WORKFLOW_FILE, buildDefaultAgentWorkflow } from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-workflow.mjs'
import { readAgentRunLedger } from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-loop-runner.mjs'
import { executeTaskRun, parseTaskRunArgs, persistApprovedSpec } from '../plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs'

const TASK_RUN_CLI = fileURLToPath(
  new URL('../plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs', import.meta.url),
)

async function withTempRepo(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    mkdirSync(join(dir, '.tmux-teams'), { recursive: true })
    writeFileSync(
      join(dir, '.tmux-teams', AGENT_WORKFLOW_FILE),
      JSON.stringify(buildDefaultAgentWorkflow({ projectId: 'task-run-test' }), null, 2),
      'utf8',
    )
    spawnSync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, encoding: 'utf8' })
    writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, encoding: 'utf8' })
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('--spec skips spec_author and completes party-auto cleanly', async () => {
  await withTempRepo('taskrun-spec-', async (repo) => {
    mkdirSync(join(repo, 'docs', 'specs'), { recursive: true })
    const specFile = join(repo, 'docs', 'specs', '2026-12-08-login.md')
    writeFileSync(specFile, '# Login Spec\nMust validate tokens.\n', 'utf8')

    const visited = []
    const executors = {
      execAgent: ({ nodeId, agentSpec }) => {
        visited.push(nodeId)
        const verdict = nodeId === 'plan' ? 'plan_ready' : 'done'
        return { ok: true, outbox_text: `AGENT_VERDICT: ${verdict}\n`, verdict, receipt_identity: agentSpec.model }
      },
      execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
    }

    const first = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--spec', 'docs/specs/2026-12-08-login.md', '--token', 'tok_spec']),
      { executors },
    )
    assert.equal(first.status, 'waiting_human')
    assert.equal(first.node_id, 'grill_gate_plan')
    assert.equal(visited.includes('spec_author'), false)

    const done = await executeTaskRun(
      parseTaskRunArgs([
        '--project-root', repo,
        '--answer', 'tok_spec',
        '--hop', String(first.hop_index),
        '--question-hash', first.question_hash,
        '--outcome', 'approved',
        '--text', 'ship it',
        '--resume', 'tok_spec',
      ]),
      { executors },
    )
    assert.equal(done.ok, true, done.reason)
    assert.equal(done.status, 'completed')
  })
})

test('--prompt without spec pauses at grill_gate_spec and saves approved spec to docs/specs/ (--spec-only)', async () => {
  await withTempRepo('taskrun-prompt-', async (repo) => {
    const executors = {
      execAgent: ({ nodeId, outboxPath, agentSpec }) => {
        if (nodeId === 'spec_author') {
          mkdirSync(join(outboxPath, '..'), { recursive: true })
          writeFileSync(outboxPath, '# Auth Spec Draft\n- OAuth2 flow\nAGENT_VERDICT: spec_ready\n', 'utf8')
        }
        return {
          ok: true,
          outbox_text: '# Auth Spec Draft\n- OAuth2 flow\nAGENT_VERDICT: spec_ready\n',
          verdict: 'spec_ready',
          receipt_identity: agentSpec.model,
        }
      },
    }

    const paused = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--prompt', 'Add OAuth2 login', '--token', 'tok_prompt']),
      { executors },
    )
    assert.equal(paused.status, 'waiting_human')
    assert.equal(paused.node_id, 'grill_gate_spec')

    const saved = await executeTaskRun(
      parseTaskRunArgs([
        '--project-root', repo,
        '--prompt', 'Add OAuth2 login',
        '--answer', 'tok_prompt',
        '--hop', String(paused.hop_index),
        '--question-hash', paused.question_hash,
        '--outcome', 'approved',
        '--text', 'looks good',
        '--spec-only',
      ]),
      { executors },
    )
    assert.equal(saved.ok, true, saved.reason)
    assert.equal(saved.status, 'spec_saved')
    assert.match(saved.spec_path, /^docs\/specs\/\d{4}-\d{2}-\d{2}-add-oauth2-login\.md$/)
    assert.equal(existsSync(join(repo, saved.spec_path)), true)
    const savedText = readFileSync(join(repo, saved.spec_path), 'utf8')
    assert.match(savedText, /Auth Spec Draft/)
    assert.doesNotMatch(savedText, /AGENT_VERDICT:/)
  })
})

test('contract: git linked-worktree preserves prompt and spec across separate --answer and --resume, and blocks unsafe --spec', async () => {
  await withTempRepo('taskrun-git-', async (repo) => {
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    // Unsafe --spec path outside repo rejected
    const outside = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--spec', '../outside.md']),
    )
    assert.equal(outside.ok, false)
    assert.equal(outside.code, 'unsafe_spec_path')

    const seenBriefs = []
    const executors = {
      execAgent: ({ nodeId, outboxPath, briefText, agentSpec, workdir }) => {
        seenBriefs.push({ nodeId, briefText, hasSpecInWorkdir: existsSync(join(workdir, 'docs', 'specs')) })
        if (nodeId === 'spec_author') {
          mkdirSync(join(outboxPath, '..'), { recursive: true })
          writeFileSync(outboxPath, '# Git Spec\nRequirements.\nAGENT_VERDICT: spec_ready\nTEAM_DONE x\n', 'utf8')
          return {
            ok: true,
            outbox_text: '# Git Spec\nRequirements.\nAGENT_VERDICT: spec_ready\nTEAM_DONE x\n',
            verdict: 'spec_ready',
            receipt_identity: `${agentSpec.model} (matched)`,
          }
        }
        const verdict = nodeId === 'plan' ? 'plan_ready' : 'done'
        return {
          ok: true,
          outbox_text: `AGENT_VERDICT: ${verdict}\n`,
          verdict,
          receipt_identity: `${agentSpec.model} (matched)`,
        }
      },
      execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
    }

    const p1 = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--prompt', 'Build billing widget', '--token', 'tok_git']),
      { executors },
    )
    assert.equal(p1.status, 'waiting_human')
    assert.equal(p1.node_id, 'grill_gate_spec')
    assert.match(p1.next_command, /--answer tok_git/)

    // Answer WITHOUT --resume (no --prompt re-passed) -> writes spec inside worktree & keeps main clean
    const a1 = await executeTaskRun(
      parseTaskRunArgs([
        '--project-root', repo,
        '--answer', 'tok_git',
        '--hop', String(p1.hop_index),
        '--question-hash', p1.question_hash,
        '--outcome', 'approved',
        '--text', 'go ahead',
      ]),
      { executors },
    )
    assert.equal(a1.ok, true)
    assert.match(a1.spec_path, /^docs\/specs\/\d{4}-\d{2}-\d{2}-build-billing-widget\.md$/)
    assert.equal(existsSync(join(repo, a1.spec_path)), false)
    assert.equal(existsSync(join(repo, '.tmux-teams', 'worktrees', 'tok_git', a1.spec_path)), true)

    // Separate --resume -> reaches grill_gate_plan with prompt & spec preserved
    const p2 = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--resume', 'tok_git']),
      { executors },
    )
    assert.equal(p2.status, 'waiting_human')
    assert.equal(p2.node_id, 'grill_gate_plan')
    const planBrief = seenBriefs.find((b) => b.nodeId === 'plan')
    assert.match(planBrief.briefText, /Build billing widget/)
    assert.match(planBrief.briefText, new RegExp(a1.spec_path))
    assert.equal(planBrief.hasSpecInWorkdir, true)
  })
})

test('--mode team on agent-only repo fails fast with mode_mismatch', async () => {
  await withTempRepo('taskrun-mismatch-', async (repo) => {
    const res = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--prompt', 'test', '--mode', 'team']),
    )
    assert.equal(res.ok, false)
    assert.equal(res.exitCode, 1)
    assert.equal(res.code, 'mode_mismatch')
  })
})

test('task-run CLI runs cleanly from a working directory with spaces in its path', async () => {
  await withTempRepo('taskrun spaces ', async (repo) => {
    const cli = spawnSync(
      process.execPath,
      [TASK_RUN_CLI, '--project-root', repo, '--prompt', 'x', '--mode', 'team', '--json'],
      { cwd: repo, encoding: 'utf8' },
    )
    assert.equal(cli.status, 1)
    const payload = JSON.parse(cli.stdout)
    assert.equal(payload.code, 'mode_mismatch')
  })
})

test('--add queues structured spec into docs/specs/ and positional {path-of-specs-file} / {prompt} both execute cleanly', async () => {
  await withTempRepo('taskrun-add-pos-', async (repo) => {
    const queued = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--add', '--title', 'Add dark mode', '--workflow', 'quick-fix', 'Support OS dark theme toggle']),
    )
    assert.equal(queued.ok, true)
    assert.equal(queued.status, 'queued')
    assert.match(queued.spec_path, /^docs\/specs\/\d{4}-\d{2}-\d{2}-add-dark-mode\.md$/)
    assert.equal(existsSync(join(repo, queued.spec_path)), true)
    const savedText = readFileSync(join(repo, queued.spec_path), 'utf8')
    assert.match(savedText, /- status: todo/)
    assert.match(savedText, /- workflow: quick-fix/)
    assert.match(savedText, /Support OS dark theme toggle/)

    const executors = {
      execAgent: ({ nodeId, agentSpec }) => ({
        ok: true,
        outbox_text: `${nodeId}\nAGENT_VERDICT: ${nodeId === 'plan' ? 'plan_ready' : 'done'}\n`,
        verdict: nodeId === 'plan' ? 'plan_ready' : 'done',
        receipt_identity: `${agentSpec.model} (matched)`,
      }),
      execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
      execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
    }

    // Positional {path-of-specs-file} -> auto-detects spec file and executes quick-fix directly
    const bySpec = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--workflow', 'quick-fix', queued.spec_path]),
      { executors },
    )
    assert.equal(bySpec.ok, true)
    assert.equal(bySpec.status, 'completed')

    // Positional {prompt} -> treats non-file argument as prompt and runs spec_author -> grill_gate_spec
    const byPrompt = await executeTaskRun(
      parseTaskRunArgs(['--project-root', repo, '--review-gate-mode', 'strict', '--review-tier', 'top', 'Create export button']),
      { executors: { ...executors, execAgent: ({ agentSpec }) => ({ ok: true, outbox_text: 'draft\nAGENT_VERDICT: spec_ready\n', verdict: 'spec_ready', receipt_identity: `${agentSpec.model} (matched)` }) } },
    )
    assert.equal(byPrompt.ok, true)
    assert.equal(byPrompt.status, 'waiting_human')
    assert.equal(byPrompt.node_id, 'grill_gate_spec')
    assert.match(byPrompt.next_command, /--review-gate-mode strict --review-tier top/)

    // Dangling / escaping symlink under docs/specs/ must NOT overwrite outside project
    const outsideDir = mkdtempSync(join(tmpdir(), 'taskrun-outside-'))
    try {
      const outsideTarget = join(outsideDir, 'escaped.md')
      const today = new Date().toISOString().slice(0, 10)
      mkdirSync(join(repo, 'docs', 'specs'), { recursive: true })
      const danglingLink = join(repo, 'docs', 'specs', `${today}-dangling-symlink-test.md`)
      symlinkSync(outsideTarget, danglingLink)

      const queuedSafe = await executeTaskRun(
        parseTaskRunArgs(['--project-root', repo, '--add', '--title', 'Dangling Symlink Test', 'body']),
      )
      assert.equal(queuedSafe.ok, true)
      assert.notEqual(queuedSafe.spec_path, `docs/specs/${today}-dangling-symlink-test.md`)
      assert.equal(existsSync(outsideTarget), false)

      const realTarget = join(outsideDir, 'real.md')
      writeFileSync(realTarget, '# Outside\n', 'utf8')
      const symlinkSpec = join(repo, 'docs', 'specs', 'escape-link.md')
      symlinkSync(realTarget, symlinkSpec)
      const refusedSpec = await executeTaskRun(
        parseTaskRunArgs(['--project-root', repo, '--spec', 'docs/specs/escape-link.md']),
      )
      assert.equal(refusedSpec.ok, false)
      assert.equal(refusedSpec.code, 'unsafe_spec_path')

      // --add emits auto-merge note and failed answer leaves no orphan spec file
      assert.match(queuedSafe.note ?? '', /--auto-merge/)
      const pFail = await executeTaskRun(
        parseTaskRunArgs(['--project-root', repo, '--prompt', 'Rollback atomicity test', '--token', 'tok_atomic']),
        { executors: { execAgent: ({ agentSpec }) => ({ ok: true, outbox_text: 'draft\nAGENT_VERDICT: spec_ready\n', verdict: 'spec_ready', receipt_identity: `${agentSpec.model} (matched)` }) } },
      )
      assert.equal(pFail.status, 'waiting_human')
      const badAns = await executeTaskRun(
        parseTaskRunArgs(['--project-root', repo, '--answer', 'tok_atomic', '--hop', String(pFail.hop_index), '--question-hash', 'sha256:wrong', '--outcome', 'approved', '--text', 'ok']),
      )
      assert.equal(badAns.ok, false)
      assert.equal(existsSync(join(repo, 'docs', 'specs', `${today}-rollback-atomicity-test.md`)), false)

      // Symlinked token worktree must be rejected BEFORE writing approved spec or answering gate
      const wtDir = join(repo, '.tmux-teams', 'worktrees', 'tok_atomic')
      rmSync(wtDir, { recursive: true, force: true })
      const outsideWt = join(outsideDir, 'escaped-worktree')
      mkdirSync(outsideWt, { recursive: true })
      symlinkSync(outsideWt, wtDir)
      const wtAns = await executeTaskRun(
        parseTaskRunArgs(['--project-root', repo, '--answer', 'tok_atomic', '--hop', String(pFail.hop_index), '--question-hash', pFail.question_hash, '--outcome', 'approved', '--text', 'ok']),
      )
      assert.equal(wtAns.ok, false)
      assert.equal(wtAns.code, 'unsafe_worktree_path')
      assert.equal(existsSync(join(outsideWt, 'docs', 'specs')), false)
      const ledgerAfterRefusal = readAgentRunLedger(repo, 'tok_atomic')
      assert.equal(ledgerAfterRefusal.ok, true)
      assert.equal(ledgerAfterRefusal.state.status, 'waiting_human')
      assert.equal(ledgerAfterRefusal.state.pendingGate?.question_hash, pFail.question_hash)

      // Exclusive O_EXCL creation + inode ownership rollback
      const saved1 = persistApprovedSpec(repo, { slugSeed: 'Excl Race', content: '# First\n' })
      const saved2 = persistApprovedSpec(repo, { slugSeed: 'Excl Race', content: '# Second\n' })
      assert.notEqual(saved1.specPath, saved2.specPath)
      assert.equal(readFileSync(saved1.absPath, 'utf8'), '# First\n')
      assert.equal(readFileSync(saved2.absPath, 'utf8'), '# Second\n')
      saved1.rollback()
      assert.equal(existsSync(saved1.absPath), false)
      rmSync(saved2.absPath, { force: true })
      writeFileSync(saved2.absPath, '# Replacement owned by winner\n', 'utf8')
      saved2.rollback()
      assert.equal(existsSync(saved2.absPath), true, 'ownership rollback must never unlink another writer inode')
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})
