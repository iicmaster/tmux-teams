// task-run.test.mjs — 1-command task execution, spec-only authoring, mode mismatch
// fail-fast, and CLI spawn from paths containing spaces.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { AGENT_WORKFLOW_FILE, buildDefaultAgentWorkflow } from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-workflow.mjs'
import { executeTaskRun, parseTaskRunArgs } from '../plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs'

const TASK_RUN_CLI = resolve('plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs')

async function withTempRepo(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    mkdirSync(join(dir, '.tmux-teams'), { recursive: true })
    writeFileSync(
      join(dir, '.tmux-teams', AGENT_WORKFLOW_FILE),
      JSON.stringify(buildDefaultAgentWorkflow({ projectId: 'task-run-test' }), null, 2),
      'utf8',
    )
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
    assert.match(readFileSync(join(repo, saved.spec_path), 'utf8'), /Auth Spec Draft/)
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
