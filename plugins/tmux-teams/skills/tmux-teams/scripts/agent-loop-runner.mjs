#!/usr/bin/env node
// agent-loop-runner.mjs — thin, evidence-driven state machine for `.tmux-teams/workflow.json`.
//
// Reuses existing `tmux-teams` primitives (`agent-workflow.mjs`, `acp-dispatch.mjs`,
// `review-gate.mjs`) without adding runtime dependencies or duplicating transport logic.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, appendFileSync, closeSync, constants as fsConstants, copyFileSync, existsSync,
  linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { OPENCODE_PACKAGE_SPEC } from '../../party-mode/scripts/review-profiles.mjs'
import { REVIEW_POLICY_MODES, REVIEW_TIERS } from '../../party-mode/scripts/review-policy.mjs'
import { readAgentWorkflow } from './agent-workflow.mjs'
import { AGENT_ID_RE } from './workflow-graph.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ACP_DISPATCH_SCRIPT = join(HERE, 'acp-dispatch.mjs')
const REVIEW_GATE_SCRIPT = join(HERE, '..', '..', 'party-mode', 'scripts', 'review-gate.mjs')
const ROSTER_PATH = join(HERE, '..', '..', '..', 'templates', 'agents', 'bmad-roster.json')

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

export function resolveBinaryPath(name, pathEnv = process.env.PATH ?? '') {
  if (!name) return null
  for (const dir of String(pathEnv).split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, fsConstants.X_OK)
      return realpathSync(candidate)
    } catch {
      // continue searching PATH
    }
  }
  return null
}

export function buildAgentDispatchEnv(agentSpec, baseEnv = process.env) {
  const isReadOnly = agentSpec.execution_mode === 'read-only' || agentSpec.execution_mode === 'plan'
  const env = {
    ...baseEnv,
    INITIAL_AGENT_MODE: isReadOnly ? 'read-only' : 'agent-full-access',
    ACP_PERMISSIONS: isReadOnly ? 'deny' : 'default',
    ACP_SESSION_RECEIPT_REQUIRED: '1',
    ACP_SESSION_OPERATION: 'new',
  }

  let adapterArg = agentSpec.adapter
  if (agentSpec.adapter === 'opencode') {
    const qualified = agentSpec.model.includes('/') ? agentSpec.model : `opencode/${agentSpec.model}`
    env.ACP_CMD = `npx -y ${OPENCODE_PACKAGE_SPEC} acp`
    env.ACP_MODEL = qualified
    env.ACP_EXPECT_MODEL = qualified
    adapterArg = 'claude'
  } else if (agentSpec.adapter === 'claude') {
    const claudeAlias = agentSpec.model.startsWith('claude-opus')
      ? 'opus'
      : agentSpec.model.startsWith('claude-sonnet')
        ? 'sonnet'
        : agentSpec.model.startsWith('claude-haiku')
          ? 'haiku'
          : null
    if (claudeAlias) {
      env.ANTHROPIC_MODEL = agentSpec.model
      env.ACP_MODEL = claudeAlias
      env.ACP_EXPECT_MODEL = claudeAlias
    } else {
      env.ACP_MODEL = agentSpec.model
      env.ACP_EXPECT_MODEL = agentSpec.model
    }
  } else {
    env.ACP_MODEL = agentSpec.model
    env.ACP_EXPECT_MODEL = agentSpec.model
  }

  if (agentSpec.adapter === 'codex' && !env.CODEX_PATH) {
    const resolvedCodex = resolveBinaryPath('codex', env.PATH)
    if (resolvedCodex) env.CODEX_PATH = resolvedCodex
  }

  if (agentSpec.adapter === 'agy') {
    if (!env.AGY_BIN) {
      const resolvedAgy = resolveBinaryPath('agy', env.PATH)
      if (resolvedAgy) env.AGY_BIN = resolvedAgy
    }
    if (!env.AGY_SKIP_DOWNLOAD) {
      env.AGY_SKIP_DOWNLOAD = '1'
    }
    delete env.ACP_REASONING_EFFORT
    delete env.ACP_EXPECT_REASONING_EFFORT
  } else if (agentSpec.reasoning_effort) {
    env.ACP_REASONING_EFFORT = agentSpec.reasoning_effort
    env.ACP_EXPECT_REASONING_EFFORT = agentSpec.reasoning_effort
  }

  return { adapterArg, env }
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
  const reclaimFile = `${lockFile}.reclaim`
  const payload = JSON.stringify({ pid: process.pid, run_id: runId, acquired_at: new Date().toISOString() })

  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Publish owner payload atomically: write complete JSON to a unique temp file
    // and linkSync into place so readers never see a truncated/empty lock file.
    const tmpFile = `${lockFile}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
    let published = false
    try {
      const fd = openSync(tmpFile, 'wx', 0o600)
      try {
        writeFileSync(fd, `${payload}\n`, 'utf8')
      } finally {
        closeSync(fd)
      }
      linkSync(tmpFile, lockFile)
      published = true
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        return { ok: false, code: 'lease_error', detail: error?.message || 'failed to acquire lease' }
      }
    } finally {
      try { unlinkSync(tmpFile) } catch {}
    }
    if (published) return { ok: true, lockFile }

    let existing = null
    let staleStat = null
    let rawBefore = null
    try {
      staleStat = lstatSync(lockFile)
      rawBefore = readFileSync(lockFile, 'utf8')
      existing = JSON.parse(rawBefore)
    } catch {
      return { ok: false, code: 'lease_held', detail: `token ${tokenId} lock is unreadable or still initializing` }
    }
    if (!existing || !Number.isInteger(existing.pid)) {
      return { ok: false, code: 'lease_held', detail: `token ${tokenId} lock has no valid owner pid` }
    }
    if (pidAlive(existing.pid)) {
      return {
        ok: false,
        code: 'lease_held',
        detail: `token ${tokenId} lease is held by active pid ${existing.pid} (run ${existing.run_id})`,
      }
    }
    // Atomic stale-lock reclamation: serialize reclaimers via O_EXCL reclaim lock
    // and re-verify file identity + valid parsed dead PID inside the critical section.
    let rfd = null
    try {
      rfd = openSync(reclaimFile, 'wx', 0o600)
      writeFileSync(rfd, `${JSON.stringify({ pid: process.pid, run_id: runId })}\n`, 'utf8')
    } catch (reclaimErr) {
      if (reclaimErr?.code === 'EEXIST') {
        let reclaimOwner = null
        try { reclaimOwner = JSON.parse(readFileSync(reclaimFile, 'utf8')) } catch {}
        if (reclaimOwner && Number.isInteger(reclaimOwner.pid) && !pidAlive(reclaimOwner.pid)) {
          try { unlinkSync(reclaimFile) } catch {}
        }
        continue
      }
      return { ok: false, code: 'lease_held', detail: `stale lock reclamation failed: ${reclaimErr.message}` }
    }
    try {
      let curStat = null
      let curRaw = null
      let curParsed = null
      try {
        curStat = lstatSync(lockFile)
        curRaw = readFileSync(lockFile, 'utf8')
        curParsed = JSON.parse(curRaw)
      } catch (readErr) {
        if (readErr?.code === 'ENOENT') continue
        return { ok: false, code: 'lease_held', detail: `token ${tokenId} lock is unreadable during reclamation` }
      }
      if (!curParsed || !Number.isInteger(curParsed.pid)) {
        return { ok: false, code: 'lease_held', detail: `token ${tokenId} lock owner missing during reclamation` }
      }
      if (pidAlive(curParsed.pid)) {
        return {
          ok: false,
          code: 'lease_held',
          detail: `token ${tokenId} lease is held by active pid ${curParsed.pid} (run ${curParsed.run_id})`,
        }
      }
      const sameFile = Boolean(
        staleStat && curStat
        && staleStat.ino === curStat.ino
        && staleStat.dev === curStat.dev
        && rawBefore === curRaw,
      )
      if (!sameFile) continue
      try {
        unlinkSync(lockFile)
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          return { ok: false, code: 'lease_held', detail: `stale lock could not be cleared: ${unlinkErr.message}` }
        }
      }
    } finally {
      try { closeSync(rfd) } catch {}
      try { unlinkSync(reclaimFile) } catch {}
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
    artifact_hash: eventObj.artifact_hash ?? null,
    workflow_digest: eventObj.workflow_digest ?? null,
    review_gate_mode: eventObj.review_gate_mode ?? null,
    review_tier: eventObj.review_tier ?? null,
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
  let prompt = ''
  let lastAnswered = null
  let workflowDigest = null
  let reviewGateMode = null
  let reviewTier = null

  for (const ev of events) {
    if (ev.workflow_id) workflowId = ev.workflow_id
    if (ev.spec_path) specPath = ev.spec_path
    if (ev.spec_hash) specHash = ev.spec_hash
    if (ev.prompt && ev.event === 'started') prompt = ev.prompt
    if (ev.event === 'started') {
      if (ev.workflow_digest) workflowDigest = ev.workflow_digest
      if (ev.review_gate_mode) reviewGateMode = ev.review_gate_mode
      if (ev.review_tier) reviewTier = ev.review_tier
    }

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
        artifact_hash: ev.artifact_hash ?? null,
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
      prompt,
      lastAnswered,
      workflowDigest,
      reviewGateMode,
      reviewTier,
    },
    reason: null,
  }
}

function isGitRepo(dir) {
  const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, encoding: 'utf8' })
  return res.status === 0 && res.stdout.trim() === 'true'
}

function hashGitFileList(hash, tag, workdir, nullSeparatedPaths) {
  const paths = String(nullSeparatedPaths ?? '').split('\0').filter(Boolean).sort()
  for (const rel of paths) {
    if (
      rel === '.tmux-teams' || rel.startsWith('.tmux-teams/')
      || rel === '.mailbox-out' || rel.startsWith('.mailbox-out/')
    ) continue
    const abs = join(workdir, rel)
    hash.update(tag).update(':').update(rel).update('\0')
    try {
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        hash.update('L:').update(readlinkSync(abs)).update('\0')
      } else if (st.isFile()) {
        hash.update('F:').update(readFileSync(abs)).update('\0')
      } else if (st.isDirectory()) {
        hash.update('D').update('\0')
      }
    } catch {
      hash.update('E').update('\0')
    }
  }
}

function walkTreeEntries(rootDir) {
  const files = []
  const skipNames = new Set(['.git', '.tmux-teams', '.mailbox-out', 'node_modules'])
  const walk = (dir) => {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (skipNames.has(entry.name)) continue
      const abs = join(dir, entry.name)
      const rel = relative(rootDir, abs).replace(/\\/g, '/')
      if (entry.isSymbolicLink()) {
        files.push({ rel, kind: 'L', abs })
      } else if (entry.isDirectory()) {
        files.push({ rel, kind: 'D', abs })
        walk(abs)
      } else if (entry.isFile()) {
        files.push({ rel, kind: 'F', abs })
      }
    }
  }
  walk(rootDir)
  return files
}

export function captureTreeDigest(workdir) {
  if (!isGitRepo(workdir)) {
    const hash = createHash('sha256')
    hash.update('fs-walk\0')
    for (const item of walkTreeEntries(workdir)) {
      hash.update(item.kind).update(':').update(item.rel).update('\0')
      try {
        if (item.kind === 'L') hash.update(readlinkSync(item.abs)).update('\0')
        else if (item.kind === 'F') hash.update(readFileSync(item.abs)).update('\0')
      } catch {
        hash.update('E').update('\0')
      }
    }
    return `sha256:${hash.digest('hex')}`
  }
  const headRes = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workdir, encoding: 'utf8' })
  const statusRes = spawnSync(
    'git',
    ['status', '--porcelain', '-z', '-uall', '--', '.', ':!.tmux-teams', ':!.mailbox-out'],
    { cwd: workdir, encoding: 'utf8' },
  )
  const diffRes = spawnSync(
    'git',
    ['diff', '--', '.', ':!.tmux-teams', ':!.mailbox-out'],
    { cwd: workdir, encoding: 'utf8' },
  )
  const cachedRes = spawnSync(
    'git',
    ['diff', '--cached', '--', '.', ':!.tmux-teams', ':!.mailbox-out'],
    { cwd: workdir, encoding: 'utf8' },
  )
  const untrackedRes = spawnSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ':!.tmux-teams', ':!.mailbox-out'],
    { cwd: workdir, encoding: 'utf8' },
  )
  const ignoredRes = spawnSync(
    'git',
    ['ls-files', '--others', '-i', '--exclude-standard', '-z', '--', '.', ':!.tmux-teams', ':!.mailbox-out'],
    { cwd: workdir, encoding: 'utf8' },
  )
  const hash = createHash('sha256')
  hash.update(headRes.stdout ?? '').update('\0')
  hash.update(statusRes.stdout ?? '').update('\0')
  hash.update(diffRes.stdout ?? '').update('\0')
  hash.update(cachedRes.stdout ?? '').update('\0')
  hashGitFileList(hash, 'U', workdir, untrackedRes.stdout)
  hashGitFileList(hash, 'I', workdir, ignoredRes.stdout)
  return `sha256:${hash.digest('hex')}`
}

function isRealDir(p) {
  try {
    const st = lstatSync(p)
    return !st.isSymbolicLink() && st.isDirectory()
  } catch {
    return false
  }
}

function pathExistsOrSymlink(p) {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

export function verifyTokenWorktree(repo, tokenId) {
  assertSafeTokenId(tokenId)
  const tmuxDir = join(repo, '.tmux-teams')
  const worktreesDir = join(tmuxDir, 'worktrees')
  const worktreeDir = join(worktreesDir, tokenId)
  const branch = `tmux-teams/${tokenId}`

  if (pathExistsOrSymlink(tmuxDir) && !isRealDir(tmuxDir)) {
    return { ok: false, reason: '.tmux-teams is a symlink or not a directory' }
  }
  if (pathExistsOrSymlink(worktreesDir) && !isRealDir(worktreesDir)) {
    return { ok: false, reason: '.tmux-teams/worktrees is a symlink or not a directory' }
  }
  if (!isRealDir(worktreeDir)) {
    return { ok: false, reason: `token worktree ${worktreeDir} is missing, a symlink, or not a directory` }
  }

  let realWt
  let realParent
  try {
    realWt = realpathSync(worktreeDir)
    realParent = realpathSync(worktreesDir)
  } catch (err) {
    return { ok: false, reason: `cannot resolve worktree path: ${err.message}` }
  }
  if (dirname(realWt) !== realParent) {
    return { ok: false, reason: `worktree path escapes ${worktreesDir}` }
  }

  const topRes = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: realWt, encoding: 'utf8' })
  if (topRes.status !== 0) {
    return { ok: false, reason: `worktree is not a valid git working tree: ${topRes.stderr.trim()}` }
  }
  let gitTop
  try { gitTop = realpathSync(topRes.stdout.trim()) } catch { gitTop = topRes.stdout.trim() }
  if (gitTop !== realWt) {
    return { ok: false, reason: `worktree root mismatch: expected ${realWt}, got ${gitTop}` }
  }

  const wtCommon = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: realWt, encoding: 'utf8' })
  const repoCommon = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: repo, encoding: 'utf8' })
  if (wtCommon.status !== 0 || repoCommon.status !== 0) {
    return { ok: false, reason: 'cannot verify git common-dir for worktree' }
  }
  let wtCommonReal
  let repoCommonReal
  try {
    wtCommonReal = realpathSync(resolve(realWt, wtCommon.stdout.trim()))
    repoCommonReal = realpathSync(resolve(repo, repoCommon.stdout.trim()))
  } catch {
    return { ok: false, reason: 'cannot canonicalize git common-dir paths' }
  }
  if (wtCommonReal !== repoCommonReal) {
    return { ok: false, reason: 'worktree belongs to a different git repository' }
  }

  const branchRes = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: realWt, encoding: 'utf8' })
  if (branchRes.status !== 0 || branchRes.stdout.trim() !== branch) {
    return { ok: false, reason: `worktree branch mismatch: expected ${branch}, got ${branchRes.stdout.trim() || 'unknown'}` }
  }
  return { ok: true, workdir: worktreeDir, branch }
}

export function ensureTokenWorktree(repo, tokenId, { allowReuseExisting = true } = {}) {
  assertSafeTokenId(tokenId)
  if (!isGitRepo(repo)) {
    return {
      ok: false,
      isGit: false,
      workdir: null,
      branch: null,
      reason: 'worktree_policy "token_isolated" requires a git repository',
    }
  }
  const tmuxDir = join(repo, '.tmux-teams')
  const worktreesDir = join(tmuxDir, 'worktrees')
  const worktreeDir = join(worktreesDir, tokenId)
  const branch = `tmux-teams/${tokenId}`

  if (pathExistsOrSymlink(tmuxDir) && !isRealDir(tmuxDir)) {
    return { ok: false, isGit: true, workdir: null, branch, reason: '.tmux-teams is a symlink or not a directory' }
  }
  if (pathExistsOrSymlink(worktreesDir) && !isRealDir(worktreesDir)) {
    return { ok: false, isGit: true, workdir: null, branch, reason: '.tmux-teams/worktrees is a symlink or not a directory' }
  }

  if (pathExistsOrSymlink(worktreeDir)) {
    if (!allowReuseExisting) {
      return { ok: false, isGit: true, workdir: null, branch, reason: `worktree path already exists for fresh token ${tokenId}` }
    }
    const check = verifyTokenWorktree(repo, tokenId)
    if (!check.ok) {
      return { ok: false, isGit: true, workdir: null, branch, reason: check.reason }
    }
    return { ok: true, isGit: true, workdir: worktreeDir, branch }
  }

  mkdirSync(dirname(worktreeDir), { recursive: true })
  const branchExists = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo })
  if (branchExists.status === 0 && !allowReuseExisting) {
    return { ok: false, isGit: true, workdir: null, branch, reason: `stale branch ${branch} already exists for fresh token ${tokenId}` }
  }
  const args = branchExists.status === 0
    ? ['worktree', 'add', worktreeDir, branch]
    : ['worktree', 'add', '-b', branch, worktreeDir, 'HEAD']
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  if (res.status !== 0) {
    return { ok: false, isGit: true, workdir: null, branch, reason: `git worktree add failed: ${res.stderr.trim()}` }
  }
  const postCheck = verifyTokenWorktree(repo, tokenId)
  if (!postCheck.ok) {
    return { ok: false, isGit: true, workdir: null, branch, reason: postCheck.reason }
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
  if (pathExistsOrSymlink(worktreeDir)) {
    const verified = verifyTokenWorktree(repo, tokenId)
    if (!verified.ok) {
      return { ok: false, code: 'unsafe_worktree', isGit: true, main_dirty: mainDirty, branch, worktree_dir: worktreeDir, diff_stat: '', reason: verified.reason }
    }
    const wtStatus = spawnSync('git', ['status', '--porcelain'], { cwd: worktreeDir, encoding: 'utf8' })
    const logStat = spawnSync('git', ['diff', '--stat', `HEAD..${branch}`], { cwd: repo, encoding: 'utf8' })
    diffStat = [logStat.stdout.trim(), wtStatus.stdout.trim()].filter(Boolean).join('\n')
  }
  return { ok: true, isGit: true, main_dirty: mainDirty, branch, worktree_dir: worktreeDir, diff_stat: diffStat }
}

export function mergeTokenWorktree(repo, tokenId, { autoMerge = false } = {}) {
  const info = inspectWorktreeDelivery(repo, tokenId)
  if (!info.ok) {
    return { ok: false, code: info.code || 'unsafe_worktree', merged: false, branch: info.branch, reason: info.reason }
  }
  if (!info.isGit) return { ok: true, merged: false, isGit: false, reason: 'not a git repository' }
  if (!pathExistsOrSymlink(info.worktree_dir)) {
    if (autoMerge && info.main_dirty) {
      return {
        ok: false,
        code: 'main_tree_dirty',
        merged: false,
        branch: info.branch,
        diff_stat: info.diff_stat,
        reason: 'main working tree has uncommitted changes — refusing automatic merge to protect user work',
      }
    }
    return { ok: true, merged: false, branch: info.branch, reason: 'no isolated worktree created' }
  }
  if (!autoMerge) {
    return {
      ok: true,
      merged: false,
      ready_to_merge: !info.main_dirty,
      main_dirty: info.main_dirty,
      branch: info.branch,
      worktree_dir: info.worktree_dir,
      diff_stat: info.diff_stat,
    }
  }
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
  // Stage and commit pending non-runtime changes inside the verified isolated worktree only when autoMerge is enabled
  const wtStatus = spawnSync(
    'git',
    ['status', '--porcelain', '-z', '-uall', '--', '.', ':!.tmux-teams', ':!.mailbox-out'],
    { cwd: info.worktree_dir, encoding: 'utf8' },
  )
  if (wtStatus.status !== 0) {
    return {
      ok: false,
      code: 'worktree_stage_failed',
      merged: false,
      branch: info.branch,
      reason: `git status in worktree failed: ${wtStatus.stderr.trim()}`,
    }
  }
  const rawTokens = wtStatus.stdout.split('\0')
  const stagePaths = []
  for (let i = 0; i < rawTokens.length; i++) {
    const entry = rawTokens[i]
    if (!entry) continue
    const xy = entry.slice(0, 2)
    const filePath = entry.slice(3)
    const isRuntime = (p) => (
      p === '.tmux-teams' || p.startsWith('.tmux-teams/')
      || p === '.mailbox-out' || p.startsWith('.mailbox-out/')
    )
    if (filePath && !isRuntime(filePath)) stagePaths.push(filePath)
    if (xy[0] === 'R' || xy[0] === 'C') {
      const origPath = rawTokens[++i]
      if (origPath && !isRuntime(origPath)) stagePaths.push(origPath)
    }
  }
  if (stagePaths.length > 0) {
    const addRes = spawnSync(
      'git',
      ['add', '-A', '--', ...stagePaths],
      { cwd: info.worktree_dir, encoding: 'utf8' },
    )
    if (addRes.status !== 0) {
      return {
        ok: false,
        code: 'worktree_stage_failed',
        merged: false,
        branch: info.branch,
        reason: `git add in worktree failed: ${addRes.stderr.trim()}`,
      }
    }
    const diffCached = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: info.worktree_dir })
    if (diffCached.status === 1) {
      const commitRes = spawnSync(
        'git',
        ['commit', '-m', `chore(tmux-teams): token ${tokenId} delivery`],
        { cwd: info.worktree_dir, encoding: 'utf8' },
      )
      if (commitRes.status !== 0) {
        return {
          ok: false,
          code: 'worktree_commit_failed',
          merged: false,
          branch: info.branch,
          reason: `git commit in worktree failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
        }
      }
    }
  }
  const postInfo = inspectWorktreeDelivery(repo, tokenId)
  if (!postInfo.ok) {
    return { ok: false, code: postInfo.code || 'unsafe_worktree', merged: false, branch: postInfo.branch, reason: postInfo.reason }
  }
  if (postInfo.main_dirty) {
    return {
      ok: false,
      code: 'main_tree_dirty',
      merged: false,
      branch: postInfo.branch,
      diff_stat: postInfo.diff_stat,
      reason: 'main working tree has uncommitted changes — refusing automatic merge to protect user work',
    }
  }
  const mergeRes = spawnSync('git', ['merge', '--no-ff', '--no-edit', postInfo.branch], { cwd: repo, encoding: 'utf8' })
  if (mergeRes.status !== 0) {
    return {
      ok: false,
      code: 'merge_conflict',
      merged: false,
      branch: postInfo.branch,
      reason: `git merge failed: ${mergeRes.stderr.trim()}`,
    }
  }
  return { ok: true, merged: true, branch: postInfo.branch, worktree_dir: postInfo.worktree_dir, diff_stat: postInfo.diff_stat }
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

  const { adapterArg, env } = buildAgentDispatchEnv(agentSpec, process.env)

  const dispatchRes = spawnSync(
    process.execPath,
    [ACP_DISPATCH_SCRIPT, adapterArg, workdir, taskId, briefFile, String(stallSec)],
    { cwd: workdir, env, encoding: 'utf8' },
  )
  // Exit 0 = booted & matched; Exit 1 = still booting after 120s (process stays detached and wait polls it)
  if (dispatchRes.status !== 0 && dispatchRes.status !== 1) {
    const errText = `${dispatchRes.stdout}\n${dispatchRes.stderr}`
    return {
      ok: false,
      error_code: /identity/i.test(errText) ? 'identity_mismatch' : 'dispatch_failed',
      reason: errText.trim() || 'acp-dispatch failed',
      receipt_identity: null,
      outbox_text: null,
    }
  }
  const waitSec = Math.max(stallSec, 3600)
  const waitRes = spawnSync(process.execPath, [ACP_DISPATCH_SCRIPT, 'wait', workdir, taskId, String(waitSec)], {
    cwd: workdir,
    env,
    encoding: 'utf8',
  })
  const flatOutbox = join(workdir, '.mailbox-out', taskId)
  if (waitRes.status === 1) {
    return {
      ok: false,
      error_code: 'still_running',
      reason: `acp lane ${taskId} still running after wait (${waitSec}s); check acp-dispatch status`,
      receipt_identity: null,
      outbox_text: null,
    }
  }
  if (waitRes.status !== 0 || !existsSync(flatOutbox)) {
    return {
      ok: false,
      error_code: 'no_outbox',
      reason: `acp wait exited ${waitRes.status} without outbox`,
      receipt_identity: null,
      outbox_text: null,
    }
  }
  const idMatch = waitRes.stdout.match(/effective_identity:\s*(.+)/)
  const observedIdentity = idMatch ? idMatch[1].trim() : ''
  if (!observedIdentity || !/\(matched\)/i.test(observedIdentity)) {
    return {
      ok: false,
      error_code: 'identity_mismatch',
      reason: `unverified ACP receipt identity: ${observedIdentity || 'missing'}`,
      receipt_identity: observedIdentity || null,
      outbox_text: null,
    }
  }
  const text = readFileSync(flatOutbox, 'utf8')
  writeFileSync(outboxPath, text, 'utf8')
  return {
    ok: true,
    outbox_text: text,
    verdict: parseAgentOutboxVerdict(text),
    receipt_identity: observedIdentity,
    summary: text.slice(0, 400),
  }
}

export function parseReviewGateReport(stdout, stderr, exitStatus, kind) {
  let report = null
  try {
    report = JSON.parse(stdout)
  } catch {
    report = null
  }
  const mustFix = Array.isArray(report?.synthesis?.mustFix) ? report.synthesis.mustFix : []
  const reviewFindings = (report?.reviews ?? []).flatMap((r) => {
    const list = r?.review?.findings ?? r?.findings ?? []
    return Array.isArray(list)
      ? list.filter((f) => f?.blocking === true || String(f?.severity || '').toLowerCase() === 'blocking')
      : []
  })
  const legacyFindings = report?.findings ?? report?.blockingFindings ?? []
  const allBlockers = [...mustFix, ...reviewFindings, ...legacyFindings]

  if (report?.synthesis?.verdict === 'OBJECTIONS' || allBlockers.length > 0) {
    return {
      outcome: 'blocking',
      report,
      findings: allBlockers,
      failure_digest: sha256Text(JSON.stringify(allBlockers)),
      summary: `review_gate ${kind}: ${allBlockers.length} blocking objection(s) raised`,
    }
  }
  if (exitStatus !== 0 || !report || report.ok === false) {
    return {
      outcome: 'blocked',
      report,
      findings: [],
      failure_digest: sha256Text(stdout || stderr || `${kind}:blocked`),
      summary: `review_gate ${kind} blocked (exit ${exitStatus})`,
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

export function resolveReviewPrimaryModel({ wf, agents, artifacts, nodeId, kind }) {
  const modelForNode = (nId) => {
    const nodeDef = wf?.nodes?.[nId]
    if (!nodeDef || nodeDef.type !== 'agent') return null
    const agentDef = agents?.[nodeDef.agent]
    const m = typeof agentDef?.model === 'string' ? agentDef.model.trim() : ''
    return m || null
  }
  const isWriteNode = (nId) => {
    const nodeDef = wf?.nodes?.[nId]
    if (!nodeDef || nodeDef.type !== 'agent') return false
    const agentDef = agents?.[nodeDef.agent]
    return Boolean(nodeDef.write === true || agentDef?.execution_mode === 'write')
  }

  const list = Array.isArray(artifacts) ? artifacts : []
  if (kind === 'completion_review') {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const hopNode = list[i]?.node_id
      if (isWriteNode(hopNode)) {
        const m = modelForNode(hopNode)
        if (m) return m
      }
    }
    const upstreamEdges = (wf?.edges ?? []).filter((e) => e.to === nodeId)
    if (upstreamEdges.length > 0 && upstreamEdges.every((e) => isWriteNode(e.from) && Boolean(modelForNode(e.from)))) {
      const models = new Set(upstreamEdges.map((e) => modelForNode(e.from)))
      if (models.size === 1) return [...models][0]
    }
    return null
  }

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const hopNode = list[i]?.node_id
    if (wf?.nodes?.[hopNode]?.type === 'agent') {
      const m = modelForNode(hopNode)
      if (m) return m
    }
  }
  const upstreamEdges = (wf?.edges ?? []).filter((e) => e.to === nodeId)
  if (upstreamEdges.length > 0 && upstreamEdges.every((e) => wf?.nodes?.[e.from]?.type === 'agent' && Boolean(modelForNode(e.from)))) {
    const models = new Set(upstreamEdges.map((e) => modelForNode(e.from)))
    if (models.size === 1) return [...models][0]
  }
  return null
}

export function inferReviewPartyType({ kind, prompt = '', specPath = '', diffExcerpt = '' } = {}) {
  if (kind === 'plan_review') return 'plan_critique'
  const text = `${prompt ?? ''}\n${specPath ?? ''}\n${diffExcerpt ?? ''}`.toLowerCase()
  if (/\b(auth(?:enticat\w*|oriz\w*|n|z)?|unauthenticat\w*|unauthoriz\w*|oauth|token|secret|symlink|ssrf|sandbox|confinement|xss|csrf|injection|permission|security)\b/.test(text)) {
    return 'security_audit'
  }
  if (/\b(release|deploy|migration|rollback|ci\/cd|bump|tag|upgrade|helm|dockerfile)\b/.test(text)) {
    return 'release_ops'
  }
  if (/\b(ux|ui|dashboard|layout|modal|kanban|css|shadcn|accessibility|a11y|onboarding|copy)\b/.test(text)) {
    return 'ux_product'
  }
  return 'code_review'
}

function defaultExecReviewGate({ repo, workdir, kind, packetPath, reviewGateMode = null, reviewTier = null }) {
  const realGate = realpathSync(REVIEW_GATE_SCRIPT)
  const targetRepo = resolve(workdir || repo)
  const env = {
    ...process.env,
    REVIEW_GATE_MODE: reviewGateMode || process.env.REVIEW_GATE_MODE || 'tiered',
    ...(reviewTier ? { REVIEW_GATE_TIER: reviewTier } : {}),
  }
  const res = spawnSync(process.execPath, [realGate, packetPath, targetRepo], {
    cwd: repo,
    env,
    encoding: 'utf8',
  })
  return parseReviewGateReport(res.stdout ?? '', res.stderr ?? '', res.status ?? 1, kind)
}

function loadRolePersona(roleId) {
  if (!roleId) return null
  try {
    const raw = JSON.parse(readFileSync(ROSTER_PATH, 'utf8'))
    return (raw?.agents ?? []).find((a) => a.id === roleId || a.agy_slug === roleId) ?? null
  } catch {
    return null
  }
}

function buildBrief({ tokenId, workflowId, hopIndex, nodeId, node, agentSpec, specPath, specHash, artifacts, prompt }) {
  const recent = artifacts.slice(-6)
  const persona = loadRolePersona(agentSpec?.role)
  const personaSkills = Array.isArray(persona?.skills) && persona.skills.length > 0
    ? persona.skills.map((s) => `\`${s}\``).join(', ')
    : null
  const personaScripts = Array.isArray(persona?.scripts) && persona.scripts.length > 0
    ? persona.scripts.map((sc) => `- \`${sc.id}\` (\`${sc.path}\`) — ${sc.purpose}`).join('\n')
    : null
  return [
    `# Agent Task Hop`,
    `- token_id: ${tokenId}`,
    `- workflow_id: ${workflowId}`,
    `- hop_index: ${hopIndex}`,
    `- node_id: ${nodeId}`,
    persona ? `- persona: ${persona.title} (${persona.name})` : '',
    `- role_outputs: ${(node.outputs ?? []).join(', ') || 'none'}`,
    `- expected_outcomes: ${node.outcomes.join(', ')}`,
    `- spec_path: ${specPath ?? 'none'}`,
    `- spec_hash: ${specHash ?? 'none'}`,
    persona ? [
      '',
      '## Role Instructions & Tools',
      persona.instructions,
      personaSkills ? `- Skills: ${personaSkills}` : '',
      personaScripts ? `- Scripts:\n${personaScripts}` : '',
    ].filter(Boolean).join('\n') : '',
    prompt ? `\n## Operator Request\n${prompt}` : '',
    `\n## Context Handoff Manifest (Recent Hops)`,
    recent.length === 0
      ? '- (entry hop — no prior artifacts)'
      : recent.map((a) => `- hop ${a.hop_index} [${a.node_id}] -> ${a.verdict} (${a.verdict_source}) outbox=${a.outbox_path ?? 'none'} summary=${JSON.stringify(a.summary ?? '')}`).join('\n'),
    `\nIn your outbox, include a line \`AGENT_VERDICT: <one of: ${node.outcomes.join(' | ')}>\` immediately BEFORE the final \`TEAM_DONE <task-id>\` line.`,
  ].filter(Boolean).join('\n')
}

export function answerAgentGate(repo, {
  tokenId,
  hopIndex,
  questionHash,
  outcome,
  answer,
  specPath = null,
  specHash = null,
  actor = 'human:operator',
  prepareSpec = null,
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
    if (state.workflowDigest && wfRes.value.source_digest && state.workflowDigest !== wfRes.value.source_digest) {
      return {
        ok: false,
        code: 'workflow_digest_mismatch',
        detail: `workflow ${state.workflow_id} digest changed while waiting at human gate (expected ${state.workflowDigest}, got ${wfRes.value.source_digest})`,
      }
    }
    if (gate.artifact) {
      if (!existsSync(gate.artifact)) {
        return {
          ok: false,
          code: 'artifact_hash_mismatch',
          detail: `pending gate artifact is missing: ${gate.artifact}`,
        }
      }
      if (gate.artifact_hash) {
        const currentArtifactHash = sha256Text(readFileSync(gate.artifact, 'utf8'))
        if (currentArtifactHash !== gate.artifact_hash) {
          return {
            ok: false,
            code: 'artifact_hash_mismatch',
            detail: `pending gate artifact modified before human answer (expected ${gate.artifact_hash}, got ${currentArtifactHash})`,
          }
        }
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

    let preparedSpec = null
    if (typeof prepareSpec === 'function') {
      preparedSpec = prepareSpec({ state, gate })
      if (!preparedSpec?.ok) {
        return preparedSpec
      }
    }
    const effectiveSpecPath = preparedSpec?.specPath ?? specPath
    const effectiveSpecHash = preparedSpec?.specHash ?? specHash

    try {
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
        spec_path: effectiveSpecPath ?? undefined,
        spec_hash: effectiveSpecHash ?? undefined,
        actor,
        summary: String(answer ?? '').slice(0, 400),
      })
    } catch (err) {
      preparedSpec?.rollback?.()
      throw err
    }
    return {
      ok: true,
      token_id: tokenId,
      hop_index: gate.hop_index,
      outcome,
      next_node: edge.to,
      answer_hash: answerHash,
      ...(effectiveSpecPath ? { spec_path: effectiveSpecPath, spec_hash: effectiveSpecHash } : {}),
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
  reviewGateMode = null,
  reviewTier = null,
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
  const onSpecPresence = executors.checkSpecPresence ?? (({ repo: r, workdir: wd, specPath: sp, specHash: sh }) => {
    if (!sp || !sh) return false
    const inWd = wd ? join(wd, sp) : null
    const inRepo = join(r, sp)
    const target = inWd && existsSync(inWd) ? inWd : (existsSync(inRepo) ? inRepo : null)
    if (!target) return false
    try {
      return sha256Text(readFileSync(target, 'utf8')) === sh
    } catch {
      return false
    }
  })
  const buildQuestion = executors.buildGateQuestion ?? (({ nodeId, node, artifacts }) => ({
    prompt: `Human decision required at ${nodeId} (${node.kind}): choose one of [${node.outcomes.join(', ')}]`,
    artifact: artifacts.at(-1)?.outbox_path ?? null,
  }))

  try {
    let ledger = readAgentRunLedger(repo, tokenId)
    if (!ledger.ok) return { ok: false, status: 'blocked', code: 'ledger_corrupt', reason: ledger.reason }

    let state = ledger.state
    const isFreshRun = ledger.absent
    let effectiveReviewGateMode = null
    let effectiveReviewTier = null
    if (ledger.absent) {
      const envMode = process.env.REVIEW_GATE_MODE || 'tiered'
      const envTier = process.env.REVIEW_GATE_TIER || 'default'
      effectiveReviewGateMode = reviewGateMode ?? envMode
      effectiveReviewTier = reviewTier ?? envTier
      if (!REVIEW_POLICY_MODES.includes(effectiveReviewGateMode)) {
        return {
          ok: false,
          status: 'blocked',
          code: 'invalid_review_policy',
          token_id: tokenId,
          reason: `unsupported review_gate_mode: ${effectiveReviewGateMode}`,
        }
      }
      if (!REVIEW_TIERS.includes(effectiveReviewTier)) {
        return {
          ok: false,
          status: 'blocked',
          code: 'invalid_review_policy',
          token_id: tokenId,
          reason: `unsupported review_tier: ${effectiveReviewTier}`,
        }
      }
      appendAgentRunEvent(repo, tokenId, {
        run_id: runId,
        workflow_id: workflowId,
        hop_index: 0,
        node_id: wf.entry,
        node_type: wf.nodes[wf.entry].type,
        event: 'started',
        spec_path: specPath,
        spec_hash: specHash,
        prompt: prompt || null,
        workflow_digest: wfRes.value.source_digest ?? null,
        review_gate_mode: effectiveReviewGateMode,
        review_tier: effectiveReviewTier,
        actor: 'runner',
      })
      ledger = readAgentRunLedger(repo, tokenId)
      state = ledger.state
      effectiveReviewGateMode = state.reviewGateMode ?? effectiveReviewGateMode
      effectiveReviewTier = state.reviewTier ?? effectiveReviewTier
    } else {
      effectiveReviewGateMode = state.reviewGateMode ?? reviewGateMode ?? null
      effectiveReviewTier = state.reviewTier ?? reviewTier ?? null
      if (state.workflowDigest && wfRes.value.source_digest && state.workflowDigest !== wfRes.value.source_digest) {
        const reason = `workflow ${workflowId} digest changed mid-run (expected ${state.workflowDigest}, got ${wfRes.value.source_digest})`
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: state.currentNode,
          node_type: wf.nodes[state.currentNode]?.type ?? 'terminal',
          event: 'blocked',
          verdict: 'workflow_digest_mismatch',
          reason,
        })
        return { ok: false, status: 'blocked', code: 'workflow_digest_mismatch', token_id: tokenId, reason }
      }
      if ((reviewGateMode && state.reviewGateMode && reviewGateMode !== state.reviewGateMode)
        || (reviewTier && state.reviewTier && reviewTier !== state.reviewTier)) {
        const reason = `review policy mismatch on resume (run pinned mode=${state.reviewGateMode || 'default'} tier=${state.reviewTier || 'default'})`
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: state.currentNode,
          node_type: wf.nodes[state.currentNode]?.type ?? 'terminal',
          event: 'blocked',
          verdict: 'review_policy_mismatch',
          reason,
        })
        return { ok: false, status: 'blocked', code: 'review_policy_mismatch', token_id: tokenId, reason }
      }
      if (state.status === 'waiting_human') {
        return {
          ok: true,
          status: 'waiting_human',
          token_id: tokenId,
          workflow_id: state.workflow_id,
          review_gate_mode: effectiveReviewGateMode,
          review_tier: effectiveReviewTier,
          ...state.pendingGate,
        }
      } else if (state.status === 'completed' || state.status === 'blocked') {
        return { ok: state.status === 'completed', status: state.status, token_id: tokenId, reason: state.blockReason }
      }
    }

    const effectiveSpecPath = specPath ?? state.specPath
    const effectiveSpecHash = specHash ?? state.specHash
    const effectivePrompt = prompt || state.prompt || ''

    let workdir = repo
    let worktreeInfo = { ok: true, isGit: false, workdir: repo, branch: null }
    if (wf.worktree_policy === 'token_isolated') {
      worktreeInfo = executors.ensureWorktree
        ? executors.ensureWorktree(repo, tokenId)
        : ensureTokenWorktree(repo, tokenId, { allowReuseExisting: !isFreshRun })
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
      // Verify & sync approved spec into isolated worktree using exact specHash
      if (effectiveSpecPath && workdir !== repo) {
        const srcSpec = join(repo, effectiveSpecPath)
        const dstSpec = join(workdir, effectiveSpecPath)
        if (!existsSync(dstSpec) && existsSync(srcSpec)) {
          const srcHash = sha256Text(readFileSync(srcSpec, 'utf8'))
          if (effectiveSpecHash && srcHash !== effectiveSpecHash) {
            const reason = `spec ${effectiveSpecPath} hash mismatch before sync: expected ${effectiveSpecHash}, got ${srcHash}`
            appendAgentRunEvent(repo, tokenId, {
              run_id: runId,
              workflow_id: workflowId,
              hop_index: state.hopIndex,
              node_id: state.currentNode,
              node_type: wf.nodes[state.currentNode].type,
              event: 'blocked',
              verdict: 'spec_hash_mismatch',
              reason,
            })
            return { ok: false, status: 'blocked', code: 'spec_hash_mismatch', token_id: tokenId, reason }
          }
          mkdirSync(dirname(dstSpec), { recursive: true })
          copyFileSync(srcSpec, dstSpec)
        }
      }
    }

    if (effectiveSpecPath && effectiveSpecHash && !executors.checkSpecPresence) {
      const checkPath = existsSync(join(workdir, effectiveSpecPath))
        ? join(workdir, effectiveSpecPath)
        : join(repo, effectiveSpecPath)
      if (!existsSync(checkPath)) {
        const reason = `approved spec ${effectiveSpecPath} is missing`
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: state.currentNode,
          node_type: wf.nodes[state.currentNode].type,
          event: 'blocked',
          verdict: 'spec_hash_mismatch',
          reason,
        })
        return { ok: false, status: 'blocked', code: 'spec_hash_mismatch', token_id: tokenId, reason }
      }
      const actualSpecHash = sha256Text(readFileSync(checkPath, 'utf8'))
      if (actualSpecHash !== effectiveSpecHash) {
        const reason = `spec ${effectiveSpecPath} hash mismatch: expected ${effectiveSpecHash}, got ${actualSpecHash}`
        appendAgentRunEvent(repo, tokenId, {
          run_id: runId,
          workflow_id: workflowId,
          hop_index: state.hopIndex,
          node_id: state.currentNode,
          node_type: wf.nodes[state.currentNode].type,
          event: 'blocked',
          verdict: 'spec_hash_mismatch',
          reason,
        })
        return { ok: false, status: 'blocked', code: 'spec_hash_mismatch', token_id: tokenId, reason }
      }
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
          artifact_hash: artifactHash,
        })
        return {
          ok: true,
          status: 'waiting_human',
          token_id: tokenId,
          workflow_id: workflowId,
          review_gate_mode: effectiveReviewGateMode,
          review_tier: effectiveReviewTier,
          hop_index: state.hopIndex,
          node_id: nodeId,
          question_hash: questionHash,
          prompt: q.prompt,
          outcomes: node.outcomes,
          artifact: q.artifact ?? null,
          artifact_hash: artifactHash,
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
        const hasSpec = onSpecPresence({ repo, workdir, specPath: effectiveSpecPath, specHash: effectiveSpecHash })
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
        const primaryCandidate = resolveReviewPrimaryModel({
          wf,
          agents: wfRes.value.agents,
          artifacts: state.artifacts,
          nodeId,
          kind: node.kind,
        })
        if (!primaryCandidate) {
          const reason = `unable to determine primary agent model for review_gate ${nodeId}`
          appendAgentRunEvent(repo, tokenId, {
            run_id: runId,
            workflow_id: workflowId,
            hop_index: state.hopIndex,
            node_id: nodeId,
            node_type: 'review_gate',
            event: 'blocked',
            verdict: 'missing_primary_identity',
            verdict_source: 'review_gate',
            reason,
          })
          return { ok: false, status: 'blocked', code: 'missing_primary_identity', token_id: tokenId, reason }
        }
        const specText = effectiveSpecPath && existsSync(join(workdir, effectiveSpecPath))
          ? readFileSync(join(workdir, effectiveSpecPath), 'utf8').slice(0, 8192)
          : null
        const recentOutboxes = state.artifacts.slice(-3).map((a) => ({
          hop_index: a.hop_index,
          node_id: a.node_id,
          verdict: a.verdict,
          content: a.outbox_path && existsSync(a.outbox_path)
            ? readFileSync(a.outbox_path, 'utf8').slice(0, 6144)
            : a.summary,
        }))
        const diffExcerpt = node.kind === 'completion_review' && isGitRepo(workdir)
          ? spawnSync('git', ['diff', 'HEAD', '--', '.', ':!.tmux-teams', ':!.mailbox-out'], { cwd: workdir, encoding: 'utf8' }).stdout.slice(0, 10240)
          : null
        const reviewScope = node.kind === 'plan_review'
          ? { schema: 'tmux-teams.pre-dispatch-plan-review.v1', stage: 'before_worker_dispatch' }
          : (node.kind === 'completion_review'
            ? { schema: 'tmux-teams.post-execution-completion-review.v1', stage: 'after_execution' }
            : null)
        const partyType = inferReviewPartyType({
          kind: node.kind,
          prompt: effectivePrompt,
          specPath: effectiveSpecPath,
          diffExcerpt,
        })
        writeFileSync(packetPath, JSON.stringify({
          primary: primaryCandidate,
          objective: `${workflowId} ${node.kind} for ${tokenId}: ${effectivePrompt || effectiveSpecPath || 'review task'}`,
          spec: specText,
          recent_artifacts: recentOutboxes,
          diff_excerpt: diffExcerpt,
          review_gate: {
            ...(reviewScope ? { review_scope: reviewScope } : {}),
            party_type: partyType,
          },
        }, null, 2), 'utf8')
        const revRes = await execReviewGate({
          repo,
          workdir,
          kind: node.kind,
          packetPath,
          tokenId,
          hopIndex: state.hopIndex,
          reviewGateMode: effectiveReviewGateMode,
          reviewTier: effectiveReviewTier,
        })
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
          agentSpec,
          specPath: effectiveSpecPath,
          specHash: effectiveSpecHash,
          artifacts: state.artifacts,
          prompt: effectivePrompt,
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

        if ((agentSpec.execution_mode === 'read-only' || agentSpec.execution_mode === 'plan') && producedTreeSha !== baseTreeSha) {
          const reason = `${agentSpec.execution_mode} agent ${node.agent} mutated repository tree (${baseTreeSha} -> ${producedTreeSha})`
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
        receiptIdentity = agentRes.receipt_identity ?? null
        if (!receiptIdentity) {
          appendAgentRunEvent(repo, tokenId, {
            run_id: runId,
            workflow_id: workflowId,
            hop_index: state.hopIndex,
            node_id: nodeId,
            node_type: 'agent',
            event: 'blocked',
            verdict: 'identity_mismatch',
            verdict_source: 'agent_outbox',
            outbox_path: outboxPath,
            outbox_hash: outboxHash,
            reason: 'missing verified ACP receipt_identity',
          })
          return { ok: false, status: 'blocked', code: 'identity_mismatch', token_id: tokenId, reason: 'missing verified ACP receipt_identity' }
        }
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
