#!/usr/bin/env node
// agent-loop-runner.mjs — thin, evidence-driven state machine for `.tmux-teams/workflow.json`.
//
// Reuses existing `tmux-teams` primitives (`agent-workflow.mjs`, `acp-dispatch.mjs`,
// `review-gate.mjs`) without adding runtime dependencies or duplicating transport logic.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readAgentWorkflow } from './agent-workflow.mjs'
import { AGENT_ID_RE } from './workflow-graph.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ACP_DISPATCH_SCRIPT = join(HERE, 'acp-dispatch.mjs')
const REVIEW_GATE_SCRIPT = join(HERE, '..', '..', 'party-mode', 'scripts', 'review-gate.mjs')

export const AGENT_RUN_SCHEMA = 'tmux-teams.agent-run-event'
export const AGENT_RUN_VERSION = 1
export const AGENT_RUNS_DIR = 'agent-runs'

const VALID_EVENTS = new Set([
  'started',
  'hop_completed',
  'waiting_human',
  'human_answered',
  'blocked',
  'completed',
])

const VALID_VERDICT_SOURCES = new Set([
  'runner_check',
  'command_exit',
  'review_gate',
  'human_answer',
  'agent_outbox',
])

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`
}

function assertSafeTokenId(tokenId) {
  if (typeof tokenId !== 'string' || !AGENT_ID_RE.test(tokenId)) {
    throw Object.assign(new Error(`invalid token_id ${JSON.stringify(tokenId)}`), { code: 'invalid_token_id' })
  }
  return tokenId
}

export function agentRunsDir(repo) {
  return join(repo, '.tmux-teams', AGENT_RUNS_DIR)
}

export function agentRunLedgerPath(repo, tokenId) {
  assertSafeTokenId(tokenId)
  return join(agentRunsDir(repo), `${tokenId}.jsonl`)
}

export function agentRunLockPath(repo, tokenId) {
  assertSafeTokenId(tokenId)
  return join(agentRunsDir(repo), `${tokenId}.lock`)
}

export function hopOutboxPath(repo, tokenId, hopIndex, nodeId) {
  assertSafeTokenId(tokenId)
  assertSafeTokenId(nodeId)
  return join(repo, '.mailbox-out', tokenId, `hop-${hopIndex}-${nodeId}`)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function acquireTokenLease(repo, tokenId, runId) {
  assertSafeTokenId(tokenId)
  const dir = agentRunsDir(repo)
  mkdirSync(dir, { recursive: true })
  const lockFile = agentRunLockPath(repo, tokenId)
  const payload = JSON.stringify({ pid: process.pid, run_id: runId, acquired_at: new Date().toISOString() })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600)
      try {
        writeFileSync(fd, `${payload}\n`, 'utf8')
      } finally {
        closeSync(fd)
      }
      return { ok: true, lockFile }
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        return { ok: false, code: 'lease_error', detail: error?.message || 'failed to acquire lease' }
      }
      let existing = null
      try {
        existing = JSON.parse(readFileSync(lockFile, 'utf8'))
      } catch {
        existing = null
      }
      if (existing && pidAlive(existing.pid)) {
        return {
          ok: false,
          code: 'lease_held',
          detail: `token ${tokenId} lease is held by active pid ${existing.pid} (run ${existing.run_id})`,
        }
      }
      try {
        unlinkSync(lockFile)
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          return { ok: false, code: 'lease_held', detail: `stale lock could not be cleared: ${unlinkErr.message}` }
        }
      }
    }
  }
  return { ok: false, code: 'lease_held', detail: `token ${tokenId} lease contention` }
}

export function releaseTokenLease(repo, tokenId, runId) {
  const lockFile = agentRunLockPath(repo, tokenId)
  try {
    const existing = JSON.parse(readFileSync(lockFile, 'utf8'))
    if (existing?.run_id === runId) unlinkSync(lockFile)
  } catch {
    // Ignore absent or unreadable lock on release
  }
}

export function appendAgentRunEvent(repo, tokenId, eventObj) {
  assertSafeTokenId(tokenId)
  if (!eventObj || typeof eventObj !== 'object') {
    throw new Error('eventObj must be an object')
  }
  if (!VALID_EVENTS.has(eventObj.event)) {
    throw new Error(`invalid agent-run event ${JSON.stringify(eventObj.event)}`)
  }
  if (eventObj.verdict_source !== null && eventObj.verdict_source !== undefined
    && !VALID_VERDICT_SOURCES.has(eventObj.verdict_source)) {
    throw new Error(`invalid verdict_source ${JSON.stringify(eventObj.verdict_source)}`)
  }
  const record = {
    schema: AGENT_RUN_SCHEMA,
    version: AGENT_RUN_VERSION,
    run_id: eventObj.run_id,
    token_id: tokenId,
    workflow_id: eventObj.workflow_id,
    hop_index: eventObj.hop_index,
    attempt_id: eventObj.attempt_id ?? 1,
    node_id: eventObj.node_id,
    node_type: eventObj.node_type,
    event: eventObj.event,
    verdict: eventObj.verdict ?? null,
    verdict_source: eventObj.verdict_source ?? null,
    outbox_path: eventObj.outbox_path ?? null,
    outbox_hash: eventObj.outbox_hash ?? null,
    receipt_identity: eventObj.receipt_identity ?? null,
    base_tree_sha: eventObj.base_tree_sha ?? null,
    produced_tree_sha: eventObj.produced_tree_sha ?? null,
    failure_digest: eventObj.failure_digest ?? null,
    edge_from: eventObj.edge_from ?? null,
    edge_to: eventObj.edge_to ?? null,
    edge_when: eventObj.edge_when ?? null,
    revisit_count: eventObj.revisit_count ?? null,
    question_hash: eventObj.question_hash ?? null,
    answer_hash: eventObj.answer_hash ?? null,
    spec_path: eventObj.spec_path ?? null,
    spec_hash: eventObj.spec_hash ?? null,
    actor: eventObj.actor ?? 'runner',
    reason: eventObj.reason ?? null,
    prompt: eventObj.prompt ?? null,
    outcomes: eventObj.outcomes ?? null,
    artifact: eventObj.artifact ?? null,
    summary: eventObj.summary ?? null,
    at: eventObj.at ?? new Date().toISOString(),
  }

  const ledgerFile = agentRunLedgerPath(repo, tokenId)
  mkdirSync(dirname(ledgerFile), { recursive: true })
  appendFileSync(ledgerFile, `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

export function readAgentRunLedger(repo, tokenId) {
  const ledgerFile = agentRunLedgerPath(repo, tokenId)
  if (!existsSync(ledgerFile)) {
    return { ok: true, absent: true, events: [], state: null, reason: null }
  }
  let raw
  try {
    raw = readFileSync(ledgerFile, 'utf8')
  } catch (error) {
    return { ok: false, absent: false, events: [], state: null, reason: `failed to read ledger: ${error.message}` }
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const events = []
  for (let idx = 0; idx < lines.length; idx += 1) {
    let parsed
    try {
      parsed = JSON.parse(lines[idx])
    } catch (error) {
      return { ok: false, absent: false, events: [], state: null, reason: `corrupt JSONL at line ${idx + 1}: ${error.message}` }
    }
    if (parsed?.schema !== AGENT_RUN_SCHEMA || parsed?.version !== AGENT_RUN_VERSION || !VALID_EVENTS.has(parsed?.event)) {
      return { ok: false, absent: false, events: [], state: null, reason: `invalid event record at line ${idx + 1}` }
    }
    events.push(parsed)
  }

  const edgeRevisits = new Map()
  const consecutiveFailures = new Map()
  const artifacts = []
  let workflowId = null
  let currentNode = null
  let hopIndex = 0
  let status = 'idle'
  let pendingGate = null
  let blockReason = null
  let specPath = null
  let specHash = null
  let lastAnswered = null

  for (const ev of events) {
    if (ev.workflow_id) workflowId = ev.workflow_id
    if (ev.spec_path) specPath = ev.spec_path
    if (ev.spec_hash) specHash = ev.spec_hash

    if (ev.event === 'started') {
      currentNode = ev.node_id
      status = 'running'
      hopIndex = ev.hop_index ?? 0
    } else if (ev.event === 'hop_completed') {
      hopIndex = (ev.hop_index ?? hopIndex) + 1
      if (ev.edge_from && ev.edge_when && Number.isInteger(ev.revisit_count)) {
        edgeRevisits.set(`${ev.edge_from}\0${ev.edge_when}`, ev.revisit_count)
      }
      if (ev.failure_digest) {
        const failKey = `${ev.node_id}\0${ev.failure_digest}`
        for (const key of [...consecutiveFailures.keys()]) {
          if (key.startsWith(`${ev.node_id}\0`) && key !== failKey) consecutiveFailures.delete(key)
        }
        consecutiveFailures.set(failKey, (consecutiveFailures.get(failKey) ?? 0) + 1)
      } else {
        for (const key of [...consecutiveFailures.keys()]) {
          if (key.startsWith(`${ev.node_id}\0`)) consecutiveFailures.delete(key)
        }
      }
      artifacts.push({
        hop_index: ev.hop_index,
        node_id: ev.node_id,
        node_type: ev.node_type,
        verdict: ev.verdict,
        verdict_source: ev.verdict_source,
        outbox_path: ev.outbox_path,
        outbox_hash: ev.outbox_hash,
        failure_digest: ev.failure_digest,
        summary: ev.summary,
      })
      if (ev.edge_to) currentNode = ev.edge_to
      pendingGate = null
      status = 'running'
    } else if (ev.event === 'waiting_human') {
      status = 'waiting_human'
      pendingGate = {
        hop_index: ev.hop_index,
        node_id: ev.node_id,
        question_hash: ev.question_hash,
        prompt: ev.prompt,
        outcomes: ev.outcomes,
        artifact: ev.artifact,
      }
      currentNode = ev.node_id
    } else if (ev.event === 'human_answered') {
      hopIndex = (ev.hop_index ?? hopIndex) + 1
      if (ev.edge_from && ev.edge_when && Number.isInteger(ev.revisit_count)) {
        edgeRevisits.set(`${ev.edge_from}\0${ev.edge_when}`, ev.revisit_count)
      }
      lastAnswered = {
        hop_index: ev.hop_index,
        node_id: ev.node_id,
        outcome: ev.verdict,
        answer_hash: ev.answer_hash,
        summary: ev.summary,
      }
      artifacts.push({
        hop_index: ev.hop_index,
        node_id: ev.node_id,
        node_type: ev.node_type,
        verdict: ev.verdict,
        verdict_source: 'human_answer',
        outbox_path: null,
        outbox_hash: ev.answer_hash,
        failure_digest: null,
        summary: ev.summary,
      })
      pendingGate = null
      currentNode = ev.edge_to ?? currentNode
      status = 'running'
    } else if (ev.event === 'blocked') {
      status = 'blocked'
      blockReason = ev.reason ?? ev.verdict ?? 'blocked'
      pendingGate = null
    } else if (ev.event === 'completed') {
      status = 'completed'
      pendingGate = null
      currentNode = ev.node_id
    }
  }

  return {
    ok: true,
    absent: false,
    events,
    state: {
      token_id: tokenId,
      workflow_id: workflowId,
      currentNode,
      hopIndex,
      edgeRevisits,
      consecutiveFailures,
      artifacts,
      status,
      pendingGate,
      blockReason,
      specPath,
      specHash,
      lastAnswered,
    },
    reason: null,
  }
}

function isGitRepo(dir) {
  const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, encoding: 'utf8' })
  return res.status === 0 && res.stdout.trim() === 'true'
}

function captureTreeDigest(workdir) {
  if (!isGitRepo(workdir)) return 'non-git'
  const headRes = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workdir, encoding: 'utf8' })
  const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: workdir, encoding: 'utf8' })
  const diffRes = spawnSync('git', ['diff'], { cwd: workdir, encoding: 'utf8' })
  const cachedRes = spawnSync('git', ['diff', '--cached'], { cwd: workdir, encoding: 'utf8' })
  return sha256Text(`${headRes.stdout}\0${statusRes.stdout}\0${diffRes.stdout}\0${cachedRes.stdout}`)
}

export function ensureTokenWorktree(repo, tokenId) {
  assertSafeTokenId(tokenId)
  if (!isGitRepo(repo)) {
    return { ok: true, isGit: false, workdir: repo, branch: null }
  }
  const worktreeDir = join(repo, '.tmux-teams', 'worktrees', tokenId)
  const branch = `tmux-teams/${tokenId}`
  if (existsSync(worktreeDir)) {
    return { ok: true, isGit: true, workdir: worktreeDir, branch }
  }
  mkdirSync(dirname(worktreeDir), { recursive: true })
  const branchExists = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo })
  const args = branchExists.status === 0
    ? ['worktree', 'add', worktreeDir, branch]
    : ['worktree', 'add', '-b', branch, worktreeDir, 'HEAD']
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  if (res.status !== 0) {
    return { ok: false, isGit: true, workdir: null, branch, reason: `git worktree add failed: ${res.stderr.trim()}` }
  }
  return { ok: true, isGit: true, workdir: worktreeDir, branch }
}

export function inspectWorktreeDelivery(repo, tokenId) {
  assertSafeTokenId(tokenId)
  if (!isGitRepo(repo)) {
    return { ok: true, isGit: false, main_dirty: false, branch: null, worktree_dir: repo, diff_stat: '' }
  }
  const worktreeDir = join(repo, '.tmux-teams', 'worktrees', tokenId)
  const branch = `tmux-teams/${tokenId}`
  const mainStatus = spawnSync(
    'git',
    ['status', '--porcelain', '--', '.', ':!.tmux-teams', ':!.mailbox-out'],
    { cwd: repo, encoding: 'utf8' },
  )
  const mainDirty = mainStatus.stdout.trim().length > 0
  let diffStat = ''
  if (existsSync(worktreeDir)) {
    const wtStatus = spawnSync('git', ['status', '--porcelain'], { cwd: worktreeDir, encoding: 'utf8' })
    const logStat = spawnSync('git', ['diff', '--stat', `HEAD..${branch}`], { cwd: repo, encoding: 'utf8' })
    diffStat = [logStat.stdout.trim(), wtStatus.stdout.trim()].filter(Boolean).join('\n')
  }
  return { ok: true, isGit: true, main_dirty: mainDirty, branch, worktree_dir: worktreeDir, diff_stat: diffStat }
}

export function mergeTokenWorktree(repo, tokenId, { autoMerge = false } = {}) {
  const info = inspectWorktreeDelivery(repo, tokenId)
  if (!info.isGit) return { ok: true, merged: false, isGit: false, reason: 'not a git repository' }
  if (info.main_dirty) {
    return {
      ok: false,
      code: 'main_tree_dirty',
      merged: false,
      branch: info.branch,
      diff_stat: info.diff_stat,
      reason: 'main working tree has uncommitted changes — refusing automatic merge to protect user work',
    }
  }
  if (!existsSync(info.worktree_dir)) {
    return { ok: true, merged: false, branch: info.branch, reason: 'no isolated worktree created' }
  }
  // Auto-commit pending tracked/untracked work in isolated token worktree before evaluating merge
  const wtStatus = spawnSync('git', ['status', '--porcelain'], { cwd: info.worktree_dir, encoding: 'utf8' })
  if (wtStatus.stdout.trim().length > 0) {
    spawnSync('git', ['add', '-A'], { cwd: info.worktree_dir, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', `chore(tmux-teams): token ${tokenId} delivery`], {
      cwd: info.worktree_dir,
      encoding: 'utf8',
    })
  }
  if (!autoMerge) {
    return {
      ok: true,
      merged: false,
      ready_to_merge: true,
      branch: info.branch,
      worktree_dir: info.worktree_dir,
      diff_stat: info.diff_stat,
    }
  }
  const mergeRes = spawnSync('git', ['merge', '--no-ff', '--no-edit', info.branch], { cwd: repo, encoding: 'utf8' })
  if (mergeRes.status !== 0) {
    return {
      ok: false,
      code: 'merge_conflict',
      merged: false,
      branch: info.branch,
      reason: `git merge failed: ${mergeRes.stderr.trim()}`,
    }
  }
  return { ok: true, merged: true, branch: info.branch, worktree_dir: info.worktree_dir, diff_stat: info.diff_stat }
}

export function parseAgentOutboxVerdict(outboxText) {
  const match = String(outboxText ?? '').match(/^AGENT_VERDICT:\s*([A-Za-z0-9_-]+)\s*$/m)
  return match ? match[1] : null
}

function defaultExecCommand({ command, cwd }) {
  const res = spawnSync(command[0], command.slice(1), { cwd, encoding: 'utf8' })
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
  return {
    ok: res.status === 0,
    exit_code: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    failure_digest: res.status === 0 ? null : sha256Text(combined),
  }
}

function defaultExecAgent({ agentId, agentSpec, workdir, outboxPath, briefText, stallSec = 600 }) {
  mkdirSync(dirname(outboxPath), { recursive: true })
  const taskId = `${agentId}_${randomUUID().slice(0, 8)}`
  const briefFile = `${outboxPath}.brief.md`
  writeFileSync(briefFile, briefText, 'utf8')

  const env = {
    ...process.env,
    INITIAL_AGENT_MODE: agentSpec.execution_mode === 'write' ? 'agent-full-access' : 'read-only',
    ACP_SESSION_RECEIPT_REQUIRED: '1',
    ACP_SESSION_OPERATION: 'new',
    ACP_MODEL: agentSpec.model,
    ACP_EXPECT_MODEL: agentSpec.adapter === 'claude' && agentSpec.model.startsWith('claude-opus') ? 'opus' : agentSpec.model,
  }
  if (agentSpec.reasoning_effort && agentSpec.adapter !== 'agy') {
    env.ACP_REASONING_EFFORT = agentSpec.reasoning_effort
    env.ACP_EXPECT_REASONING_EFFORT = agentSpec.reasoning_effort
  }

  const dispatchRes = spawnSync(
    process.execPath,
    [ACP_DISPATCH_SCRIPT, agentSpec.adapter, workdir, taskId, briefFile, String(stallSec)],
    { cwd: workdir, env, encoding: 'utf8' },
  )
  if (dispatchRes.status !== 0) {
    const errText = `${dispatchRes.stdout}\n${dispatchRes.stderr}`
    return {
      ok: false,
      error_code: /identity/i.test(errText) ? 'identity_mismatch' : 'dispatch_failed',
      reason: errText.trim() || 'acp-dispatch failed',
      receipt_identity: null,
      outbox_text: null,
    }
  }
  const waitRes = spawnSync(process.execPath, [ACP_DISPATCH_SCRIPT, 'wait', workdir, taskId, String(stallSec)], {
    cwd: workdir,
    env,
    encoding: 'utf8',
  })
  const flatOutbox = join(workdir, '.mailbox-out', taskId)
  if (waitRes.status !== 0 || !existsSync(flatOutbox)) {
    return {
      ok: false,
      error_code: 'no_outbox',
      reason: `acp wait exited ${waitRes.status} without outbox`,
      receipt_identity: null,
      outbox_text: null,
    }
  }
  const text = readFileSync(flatOutbox, 'utf8')
  writeFileSync(outboxPath, text, 'utf8')
  const idMatch = waitRes.stdout.match(/effective_identity:\s*(.+)/)
  return {
    ok: true,
    outbox_text: text,
    verdict: parseAgentOutboxVerdict(text),
    receipt_identity: idMatch ? idMatch[1].trim() : `${agentSpec.model} (matched)`,
    summary: text.slice(0, 400),
  }
}

function defaultExecReviewGate({ repo, workdir, kind, packetPath }) {
  const realGate = realpathSync(REVIEW_GATE_SCRIPT)
  const targetRepo = resolve(workdir || repo)
  const res = spawnSync(process.execPath, [realGate, packetPath, targetRepo], {
    cwd: repo,
    env: process.env,
    encoding: 'utf8',
  })
  let report = null
  try {
    report = JSON.parse(res.stdout)
  } catch {
    report = null
  }
  if (res.status !== 0 || !report || report.ok === false) {
    const findings = report?.findings ?? report?.blockingFindings ?? []
    return {
      outcome: findings.length > 0 ? 'blocking' : 'blocked',
      report,
      findings,
      failure_digest: sha256Text(res.stdout || res.stderr || `${kind}:blocked`),
      summary: `review_gate ${kind} blocked (exit ${res.status})`,
    }
  }
  const blockingFindings = (report.reviews ?? []).flatMap((r) =>
    (r.findings ?? []).filter((f) => String(f.severity || '').toLowerCase() === 'blocking'),
  )
  if (blockingFindings.length > 0) {
    return {
      outcome: 'blocking',
      report,
      findings: blockingFindings,
      failure_digest: sha256Text(JSON.stringify(blockingFindings)),
      summary: `${blockingFindings.length} blocking finding(s) raised (fail-closed union)`,
    }
  }
  return {
    outcome: 'pass',
    report,
    findings: [],
    failure_digest: null,
    summary: `review_gate ${kind} passed (3/3 verified)`,
  }
}

function buildBrief({ tokenId, workflowId, hopIndex, nodeId, node, specPath, specHash, outboxPath, artifacts, prompt }) {
  const recent = artifacts.slice(-6)
  return [
    `# Agent Task Hop`,
    `- token_id: ${tokenId}`,
    `- workflow_id: ${workflowId}`,
    `- hop_index: ${hopIndex}`,
    `- node_id: ${nodeId}`,
    `- role_outputs: ${(node.outputs ?? []).join(', ') || 'none'}`,
    `- expected_outcomes: ${node.outcomes.join(', ')}`,
    `- spec_path: ${specPath ?? 'none'}`,
    `- spec_hash: ${specHash ?? 'none'}`,
    `- outbox_path: ${outboxPath}`,
    prompt ? `\n## Operator Request\n${prompt}` : '',
    `\n## Context Handoff Manifest (Recent Hops)`,
    recent.length === 0
      ? '- (entry hop — no prior artifacts)'
      : recent.map((a) => `- hop ${a.hop_index} [${a.node_id}] -> ${a.verdict} (${a.verdict_source}) outbox=${a.outbox_path ?? 'none'} summary=${JSON.stringify(a.summary ?? '')}`).join('\n'),
    `\nEnd your outbox with exact line: AGENT_VERDICT: <one of: ${node.outcomes.join(' | ')}>`,
  ].filter(Boolean).join('\n')
}

export function answerAgentGate(repo, {
  tokenId,
  hopIndex,
  questionHash,
  outcome,
  answer,
  actor = 'human:operator',
} = {}) {
  assertSafeTokenId(tokenId)
  if (typeof actor !== 'string' || !actor.startsWith('human:') || actor.length <= 6) {
    return { ok: false, code: 'invalid_actor', detail: 'human_gate answer actor must start with "human:<name>"' }
  }
  const wfRes = readAgentWorkflow(repo)
  if (!wfRes.ok) return { ok: false, code: 'workflow_invalid', detail: wfRes.reason }

  const runId = randomUUID()
  const lease = acquireTokenLease(repo, tokenId, runId)
  if (!lease.ok) return lease

  try {
    const ledger = readAgentRunLedger(repo, tokenId)
    if (!ledger.ok || ledger.absent) {
      return { ok: false, code: 'unknown_token', detail: ledger.reason || `token ${tokenId} has no ledger` }
    }
    const { state } = ledger
    if (state.status !== 'waiting_human' || !state.pendingGate) {
      return { ok: false, code: 'not_waiting_human', detail: `token ${tokenId} status is ${state.status}` }
    }
    const gate = state.pendingGate
    if (gate.hop_index !== hopIndex || gate.question_hash !== questionHash) {
      return {
        ok: false,
        code: 'stale_or_mismatched_gate',
        detail: `expected hop=${gate.hop_index} question_hash=${gate.question_hash}, got hop=${hopIndex} question_hash=${questionHash}`,
      }
    }
    const wf = wfRes.value.workflows[state.workflow_id]
    const node = wf?.nodes?.[gate.node_id]
    if (!node || !node.outcomes.includes(outcome)) {
      return { ok: false, code: 'invalid_outcome', detail: `outcome ${JSON.stringify(outcome)} is not allowed on ${gate.node_id}` }
    }
    const edge = wf.edges.find((e) => e.from === gate.node_id && e.when === outcome)
    if (!edge) {
      return { ok: false, code: 'unmatched_verdict', detail: `no edge from ${gate.node_id} for outcome ${outcome}` }
    }

    const edgeKey = `${edge.from}\0${edge.when}`
    const prevRevisits = state.edgeRevisits.get(edgeKey) ?? 0
    if (edge.max_revisits !== undefined && prevRevisits >= edge.max_revisits) {
      appendAgentRunEvent(repo, tokenId, {
        run_id: runId,
        workflow_id: state.workflow_id,
        hop_index: gate.hop_index,
        node_id: gate.node_id,
        node_type: node.type,
        event: 'blocked',
        verdict: 'max_revisits_exceeded',
        verdict_source: 'human_answer',
        edge_from: edge.from,
        edge_to: edge.to,
        edge_when: edge.when,
        revisit_count: prevRevisits,
        actor,
        reason: `edge ${edge.from} -> ${edge.to} (${edge.when}) exceeded max_revisits (${edge.max_revisits})`,
      })
      return { ok: false, code: 'max_revisits_exceeded', detail: `max_revisits (${edge.max_revisits}) exceeded on ${edge.from} -> ${edge.to}` }
    }

    const nextRevisits = edge.max_revisits !== undefined ? prevRevisits + 1 : null
    const answerHash = sha256Text(String(answer ?? ''))
    appendAgentRunEvent(repo, tokenId, {
      run_id: runId,
      workflow_id: state.workflow_id,
      hop_index: gate.hop_index,
      node_id: gate.node_id,
      node_type: node.type,
      event: 'human_answered',
      verdict: outcome,
      verdict_source: 'human_answer',
      edge_from: edge.from,
      edge_to: edge.to,
      edge_when: edge.when,
      revisit_count: nextRevisits,
      question_hash: gate.question_hash,
      answer_hash: answerHash,
      actor,
      summary: String(answer ?? '').slice(0, 400),
    })
    return {
      ok: true,
      token_id: tokenId,
      hop_index: gate.hop_index,
      outcome,
      next_node: edge.to,
      answer_hash: answerHash,
    }
  } finally {
    releaseTokenLease(repo, tokenId, runId)
  }
}

export async function runAgentWorkflow(repo, {
  tokenId,
  workflowId = 'party-auto',
  specPath = null,
  specHash = null,
  prompt = '',
  autoMerge = false,
  executors = {},
} = {}) {
  assertSafeTokenId(tokenId)
  const wfRes = readAgentWorkflow(repo)
  if (!wfRes.ok) return { ok: false, status: 'blocked', code: 'workflow_invalid', reason: wfRes.reason }

  const wf = wfRes.value.workflows[workflowId]
  if (!wf) return { ok: false, status: 'blocked', code: 'unknown_workflow', reason: `unknown workflow ${workflowId}` }

  const runId = randomUUID()
  const lease = acquireTokenLease(repo, tokenId, runId)
  if (!lease.ok) return { ok: false, status: 'blocked', code: lease.code, reason: lease.detail }

  const execCommand = executors.execCommand ?? defaultExecCommand
  const execAgent = executors.execAgent ?? defaultExecAgent
  const execReviewGate = executors.execReviewGate ?? defaultExecReviewGate
  const onSpecPresence = executors.checkSpecPresence ?? (({ specPath: sp, specHash: sh }) => Boolean(sp && sh))
  const buildQuestion = executors.buildGateQuestion ?? (({ nodeId, node, artifacts }) => ({
    prompt: `Human decision required at ${nodeId} (${node.kind}): choose one of [${node.outcomes.join(', ')}]`,
    artifact: artifacts.at(-1)?.outbox_path ?? null,
  }))

  try {
    let ledger = readAgentRunLedger(repo, tokenId)
    if (!ledger.ok) return { ok: false, status: 'blocked', code: 'ledger_corrupt', reason: ledger.reason }

    let state = ledger.state
    if (ledger.absent) {
      appendAgentRunEvent(repo, tokenId, {
        run_id: runId,
        workflow_id: workflowId,
        hop_index: 0,
        node_id: wf.entry,
        node_type: wf.nodes[wf.entry].type,
        event: 'started',
        spec_path: specPath,
        spec_hash: specHash,
        actor: 'runner',
      })
      ledger = readAgentRunLedger(repo, tokenId)
      state = ledger.state
    } else if (state.status === 'waiting_human') {
      return {
        ok: true,
        status: 'waiting_human',
        token_id: tokenId,
        workflow_id: state.workflow_id,
        ...state.pendingGate,
      }
    } else if (state.status === 'completed' || state.status === 'blocked') {
      return { ok: state.status === 'completed', status: state.status, token_id: tokenId, reason: state.blockReason }
    }

    const effectiveSpecPath = specPath ?? state.specPath
    const effectiveSpecHash = specHash ?? state.specHash

    let workdir = repo
    let worktreeInfo = { ok: true, isGit: false, workdir: repo, branch: null }
    if (wf.worktree_policy === 'token_isolated') {
      worktreeInfo = executors.ensureWorktree
        ? executors.ensureWorktree(repo, tokenId)
        : ensureTokenWorktree(repo, tokenId)
      if (!worktreeInfo.ok) {
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: state.currentNode,
          node_type: wf.nodes[state.currentNode].type,
          event: 'blocked',
          verdict: 'worktree_failed',
          reason: worktreeInfo.reason,
        })
        return { ok: false, status: 'blocked', code: 'worktree_failed', reason: worktreeInfo.reason }
      }
      workdir = worktreeInfo.workdir
    }

    const limits = wfRes.value.limits
    while (true) {
      const nodeId = state.currentNode
      const node = wf.nodes[nodeId]
      if (!node) {
        return { ok: false, status: 'blocked', code: 'invalid_state', reason: `unknown node ${nodeId}` }
      }

      if (node.type === 'terminal') {
        if (node.status === 'completed') {
          let delivery = { ok: true, merged: false }
          if (wf.worktree_policy === 'token_isolated') {
            delivery = executors.mergeWorktree
              ? executors.mergeWorktree(repo, tokenId, { autoMerge })
              : mergeTokenWorktree(repo, tokenId, { autoMerge })
            if (!delivery.ok) {
              appendAgentRunEvent(repo, tokenId, {
                run_id: runId,
                workflow_id: workflowId,
                hop_index: state.hopIndex,
                node_id: nodeId,
                node_type: 'terminal',
                event: 'blocked',
                verdict: delivery.code || 'delivery_failed',
                reason: delivery.reason,
              })
              return { ok: false, status: 'blocked', code: delivery.code, reason: delivery.reason, delivery }
            }
          }
          appendAgentRunEvent(repo, tokenId, {
            run_id: runId,
            workflow_id: workflowId,
            hop_index: state.hopIndex,
            node_id: nodeId,
            node_type: 'terminal',
            event: 'completed',
            verdict: 'completed',
          })
          return {
            ok: true,
            status: 'completed',
            token_id: tokenId,
            workflow_id: workflowId,
            hops: state.hopIndex,
            delivery,
          }
        }
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: nodeId,
          node_type: 'terminal',
          event: 'blocked',
          verdict: node.status,
          reason: `reached terminal ${nodeId} (${node.status})`,
        })
        return { ok: false, status: 'blocked', code: node.status, token_id: tokenId, reason: `reached terminal ${nodeId}` }
      }

      if (state.hopIndex >= limits.max_hops) {
        const reason = `hop_index (${state.hopIndex}) reached limits.max_hops (${limits.max_hops})`
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: nodeId,
          node_type: node.type,
          event: 'blocked',
          verdict: 'max_hops_exceeded',
          reason,
        })
        return { ok: false, status: 'blocked', code: 'max_hops_exceeded', token_id: tokenId, reason }
      }

      if (node.type === 'human_gate') {
        const q = buildQuestion({ nodeId, node, artifacts: state.artifacts, repo, tokenId })
        const artifactHash = q.artifact && existsSync(q.artifact)
          ? sha256Text(readFileSync(q.artifact, 'utf8'))
          : sha256Text(q.artifact ?? '')
        const questionHash = sha256Text(JSON.stringify({ node_id: nodeId, prompt: q.prompt, artifact_hash: artifactHash }))
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: nodeId,
          node_type: 'human_gate',
          event: 'waiting_human',
          verdict_source: 'human_answer',
          question_hash: questionHash,
          prompt: q.prompt,
          outcomes: node.outcomes,
          artifact: q.artifact ?? null,
        })
        return {
          ok: true,
          status: 'waiting_human',
          token_id: tokenId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: nodeId,
          question_hash: questionHash,
          prompt: q.prompt,
          outcomes: node.outcomes,
          artifact: q.artifact ?? null,
        }
      }

      let outcome = null
      let verdictSource = null
      let outboxPath = null
      let outboxHash = null
      let receiptIdentity = null
      let baseTreeSha = null
      let producedTreeSha = null
      let failureDigest = null
      let summary = null

      if (node.type === 'gate') {
        verdictSource = 'runner_check'
        const hasSpec = onSpecPresence({ repo, specPath: effectiveSpecPath, specHash: effectiveSpecHash })
        outcome = hasSpec ? 'spec_exists' : 'missing_spec'
        summary = `spec_presence=${outcome}`
      } else if (node.type === 'command') {
        verdictSource = 'command_exit'
        const cmdRes = await execCommand({ command: node.command, cwd: workdir, repo, tokenId, hopIndex: state.hopIndex, nodeId })
        outcome = cmdRes.ok ? 'pass' : 'fail'
        failureDigest = cmdRes.ok ? null : (cmdRes.failure_digest ?? sha256Text(`${cmdRes.stdout}\n${cmdRes.stderr}`))
        outboxPath = hopOutboxPath(repo, tokenId, state.hopIndex, nodeId)
        mkdirSync(dirname(outboxPath), { recursive: true })
        const logText = `exit=${cmdRes.exit_code}\n---stdout---\n${cmdRes.stdout ?? ''}\n---stderr---\n${cmdRes.stderr ?? ''}`
        writeFileSync(outboxPath, logText, 'utf8')
        outboxHash = sha256Text(logText)
        summary = `command ${node.command.join(' ')} exited ${cmdRes.exit_code}`
      } else if (node.type === 'review_gate') {
        verdictSource = 'review_gate'
        outboxPath = hopOutboxPath(repo, tokenId, state.hopIndex, nodeId)
        mkdirSync(dirname(outboxPath), { recursive: true })
        const packetPath = `${outboxPath}.packet.json`
        writeFileSync(packetPath, JSON.stringify({
          primary: wfRes.value.agents.architect?.model ?? 'claude-opus-5-5',
          objective: `${workflowId} ${node.kind} for ${tokenId}`,
          artifacts: state.artifacts.slice(-4),
        }, null, 2), 'utf8')
        const revRes = await execReviewGate({ repo, workdir, kind: node.kind, packetPath, tokenId, hopIndex: state.hopIndex })
        outcome = revRes.outcome
        failureDigest = revRes.failure_digest ?? null
        const reportText = JSON.stringify(revRes.report ?? { outcome, findings: revRes.findings ?? [] }, null, 2)
        writeFileSync(outboxPath, reportText, 'utf8')
        outboxHash = sha256Text(reportText)
        summary = revRes.summary ?? `review_gate ${outcome}`
      } else if (node.type === 'agent') {
        verdictSource = 'agent_outbox'
        const agentSpec = wfRes.value.agents[node.agent]
        outboxPath = hopOutboxPath(repo, tokenId, state.hopIndex, nodeId)
        baseTreeSha = executors.captureTree ? executors.captureTree(workdir) : captureTreeDigest(workdir)
        const briefText = buildBrief({
          tokenId,
          workflowId,
          hopIndex: state.hopIndex,
          nodeId,
          node,
          specPath: effectiveSpecPath,
          specHash: effectiveSpecHash,
          outboxPath,
          artifacts: state.artifacts,
          prompt,
        })
        const agentRes = await execAgent({
          agentId: node.agent,
          agentSpec,
          workdir,
          repo,
          tokenId,
          hopIndex: state.hopIndex,
          nodeId,
          outboxPath,
          briefText,
        })
        producedTreeSha = executors.captureTree ? executors.captureTree(workdir) : captureTreeDigest(workdir)

        if (!agentRes.ok) {
          const reason = agentRes.error_code || 'agent_failed'
          appendAgentRunEvent(repo, tokenId, {
            run_id: runId,
            workflow_id: workflowId,
            hop_index: state.hopIndex,
            node_id: nodeId,
            node_type: 'agent',
            event: 'blocked',
            verdict: reason,
            verdict_source: 'agent_outbox',
            outbox_path: outboxPath,
            receipt_identity: agentRes.receipt_identity ?? null,
            base_tree_sha: baseTreeSha,
            produced_tree_sha: producedTreeSha,
            reason: agentRes.reason ?? reason,
          })
          return { ok: false, status: 'blocked', code: reason, token_id: tokenId, reason: agentRes.reason ?? reason }
        }

        if (agentSpec.execution_mode === 'read-only' && producedTreeSha !== baseTreeSha) {
          const reason = `read-only agent ${node.agent} mutated repository tree (${baseTreeSha} -> ${producedTreeSha})`
          appendAgentRunEvent(repo, tokenId, {
            run_id: runId,
            workflow_id: workflowId,
            hop_index: state.hopIndex,
            node_id: nodeId,
            node_type: 'agent',
            event: 'blocked',
            verdict: 'readonly_tree_mutated',
            verdict_source: 'agent_outbox',
            outbox_path: outboxPath,
            outbox_hash: sha256Text(agentRes.outbox_text ?? ''),
            receipt_identity: agentRes.receipt_identity ?? null,
            base_tree_sha: baseTreeSha,
            produced_tree_sha: producedTreeSha,
            reason,
          })
          return { ok: false, status: 'blocked', code: 'readonly_tree_mutated', token_id: tokenId, reason }
        }

        const outboxText = agentRes.outbox_text ?? (existsSync(outboxPath) ? readFileSync(outboxPath, 'utf8') : null)
        if (!outboxText) {
          appendAgentRunEvent(repo, tokenId, {
            run_id: runId,
            workflow_id: workflowId,
            hop_index: state.hopIndex,
            node_id: nodeId,
            node_type: 'agent',
            event: 'blocked',
            verdict: 'no_outbox',
            verdict_source: 'agent_outbox',
            outbox_path: outboxPath,
            reason: 'agent completed without writing hop outbox',
          })
          return { ok: false, status: 'blocked', code: 'no_outbox', token_id: tokenId, reason: 'no_outbox' }
        }
        mkdirSync(dirname(outboxPath), { recursive: true })
        if (!existsSync(outboxPath)) writeFileSync(outboxPath, outboxText, 'utf8')
        outboxHash = sha256Text(outboxText)
        receiptIdentity = agentRes.receipt_identity ?? agentSpec.model
        outcome = agentRes.verdict ?? parseAgentOutboxVerdict(outboxText)
        summary = agentRes.summary ?? outboxText.slice(0, 400)
      }

      const edge = wf.edges.find((e) => e.from === nodeId && e.when === outcome)
      if (!edge) {
        const reason = `unmatched_verdict: node ${nodeId} produced ${JSON.stringify(outcome)} with no matching edge`
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: nodeId,
          node_type: node.type,
          event: 'blocked',
          verdict: outcome ?? 'unmatched_verdict',
          verdict_source: verdictSource,
          outbox_path: outboxPath,
          outbox_hash: outboxHash,
          receipt_identity: receiptIdentity,
          base_tree_sha: baseTreeSha,
          produced_tree_sha: producedTreeSha,
          reason,
        })
        return { ok: false, status: 'blocked', code: 'unmatched_verdict', token_id: tokenId, reason }
      }

      if (failureDigest) {
        const failKey = `${nodeId}\0${failureDigest}`
        const nextFailCount = (state.consecutiveFailures.get(failKey) ?? 0) + 1
        if (nextFailCount >= limits.stagnation_threshold) {
          const reason = `stagnation_detected on ${nodeId}: identical failure ${failureDigest} repeated ${nextFailCount} times`
          appendAgentRunEvent(repo, tokenId, {
            run_id: runId,
            workflow_id: workflowId,
            hop_index: state.hopIndex,
            node_id: nodeId,
            node_type: node.type,
            event: 'blocked',
            verdict: 'stagnation_detected',
            verdict_source: verdictSource,
            outbox_path: outboxPath,
            outbox_hash: outboxHash,
            failure_digest: failureDigest,
            reason,
          })
          return { ok: false, status: 'blocked', code: 'stagnation_detected', token_id: tokenId, reason }
        }
      }

      const edgeKey = `${edge.from}\0${edge.when}`
      const prevRevisits = state.edgeRevisits.get(edgeKey) ?? 0
      if (edge.max_revisits !== undefined && prevRevisits >= edge.max_revisits) {
        const reason = `max_revisits_exceeded on ${edge.from} -> ${edge.to} (${edge.when}): ${prevRevisits}/${edge.max_revisits}`
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: nodeId,
          node_type: node.type,
          event: 'blocked',
          verdict: 'max_revisits_exceeded',
          verdict_source: verdictSource,
          outbox_path: outboxPath,
          outbox_hash: outboxHash,
          failure_digest: failureDigest,
          edge_from: edge.from,
          edge_to: edge.to,
          edge_when: edge.when,
          revisit_count: prevRevisits,
          reason,
        })
        return { ok: false, status: 'blocked', code: 'max_revisits_exceeded', token_id: tokenId, reason }
      }

      const nextRevisits = edge.max_revisits !== undefined ? prevRevisits + 1 : null
      appendAgentRunEvent(repo, tokenId, {
        run_id: runId,
        workflow_id: workflowId,
        hop_index: state.hopIndex,
        node_id: nodeId,
        node_type: node.type,
        event: 'hop_completed',
        verdict: outcome,
        verdict_source: verdictSource,
        outbox_path: outboxPath,
        outbox_hash: outboxHash,
        receipt_identity: receiptIdentity,
        base_tree_sha: baseTreeSha,
        produced_tree_sha: producedTreeSha,
        failure_digest: failureDigest,
        edge_from: edge.from,
        edge_to: edge.to,
        edge_when: edge.when,
        revisit_count: nextRevisits,
        summary,
      })

      ledger = readAgentRunLedger(repo, tokenId)
      state = ledger.state
    }
  } finally {
    releaseTokenLease(repo, tokenId, runId)
  }
}

export function summarizeAgentRuns(repo, tokenId = null) {
  const dir = agentRunsDir(repo)
  if (!existsSync(dir)) return []
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.slice(0, -6))
    .filter((id) => !tokenId || id === tokenId)
    .sort()

  return files.map((id) => {
    const res = readAgentRunLedger(repo, id)
    if (!res.ok) return { token_id: id, ok: false, status: 'corrupt', reason: res.reason }
    const s = res.state
    return {
      token_id: id,
      ok: true,
      workflow_id: s.workflow_id,
      status: s.status,
      current_node: s.currentNode,
      hops: s.hopIndex,
      block_reason: s.blockReason,
      pending_gate: s.pendingGate,
      revisits: Object.fromEntries(s.edgeRevisits),
    }
  })
}

function runCli(argv) {
  const [cmd, repoArg, ...rest] = argv
  let json = false
  let tokenId = null
  for (const arg of rest) {
    if (arg === '--json') json = true
    else if (!tokenId) tokenId = arg
    else {
      process.stderr.write(`unknown argument: ${arg}\n`)
      process.exit(2)
    }
  }
  if (cmd !== 'status' || !repoArg) {
    process.stderr.write('usage: agent-loop-runner.mjs status <repo> [token-id] [--json]\n')
    process.exit(2)
  }
  const summary = summarizeAgentRuns(resolve(repoArg), tokenId)
  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  } else if (summary.length === 0) {
    process.stdout.write('no agent runs recorded\n')
  } else {
    for (const row of summary) {
      process.stdout.write(`${row.token_id}: status=${row.status} node=${row.current_node} hops=${row.hops}${row.block_reason ? ` reason=${row.block_reason}` : ''}\n`)
    }
  }
  process.exit(0)
}

const isEntrypoint = (() => {
  try {
    return process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
  } catch {
    return false
  }
})()

if (isEntrypoint) {
  runCli(process.argv.slice(2))
}
