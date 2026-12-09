#!/usr/bin/env node
// task-run.mjs — 1-command task creation, spec resolution/authoring, gate answer,
// and execution wrapper over `agent-workflow.mjs` + `agent-loop-runner.mjs`.
//
// Zero runtime dependencies: Node 20+ built-ins only.
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, statSync, unlinkSync, writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readAgentWorkflow, resolveProjectWorkflowMode } from './agent-workflow.mjs'
import {
  answerAgentGate,
  readAgentRunLedger,
  runAgentWorkflow,
  verifyTokenWorktree,
} from './agent-loop-runner.mjs'
import { DASHBOARD_HTML_FILE, resolvePrimaryProjectRoot, writeDashboardSnapshot } from './dashboard.mjs'
import { AGENT_ID_RE } from './workflow-graph.mjs'

function posixShellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "'\"'\"'")}'`
}

function safeTokenOrShellQuote(value) {
  const s = String(value ?? '')
  return /^[A-Za-z0-9_.:-]+$/.test(s) ? s : posixShellQuote(s)
}

function refreshDashboardSnapshotIfPresent(repo) {
  const candidates = [resolve(repo)]
  try {
    const primary = resolvePrimaryProjectRoot(repo)
    if (primary && !candidates.includes(primary)) {
      candidates.push(primary)
    }
  } catch {}
  for (const target of candidates) {
    try {
      if (existsSync(join(target, '.tmux-teams', DASHBOARD_HTML_FILE))) {
        writeDashboardSnapshot(target)
      }
    } catch {
      // Non-fatal: dashboard refresh must never fail a task run
    }
  }
}

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`
}

function slugify(text) {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'task'
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10)
}

function generateTokenId(seedText) {
  const base = slugify(seedText).replace(/-/g, '_').slice(0, 24) || 'task'
  const raw = `tok_${base}_${randomUUID().slice(0, 6)}`
  return AGENT_ID_RE.test(raw) ? raw : `tok_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

export function stripSpecMarkers(content) {
  return String(content ?? '')
    .split(/\r?\n/)
    .filter((line) => !/^(?:AGENT_VERDICT:\s*\S+|TEAM_DONE\s+\S+)\s*$/.test(line.trim()))
    .join('\n')
    .trim()
}

function pathExistsOrSymlink(p) {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

function assertConfinedNoSymlinkPath(rootDir, targetPath, { allowMissingLeaf = true } = {}) {
  let realRoot
  try {
    realRoot = realpathSync(rootDir)
  } catch (err) {
    throw new Error(`invalid project root ${rootDir}: ${err.message}`)
  }
  const absTarget = resolve(rootDir, targetPath)
  const rel = relative(rootDir, absTarget)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw new Error(`spec path must stay inside project root: ${targetPath}`)
  }
  const segments = rel.split(sep).filter(Boolean)
  let cur = rootDir
  for (let i = 0; i < segments.length; i += 1) {
    cur = join(cur, segments[i])
    const isLeaf = i === segments.length - 1
    let st
    try {
      st = lstatSync(cur)
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (!isLeaf || allowMissingLeaf) continue
        throw new Error(`spec path not found: ${targetPath}`)
      }
      throw err
    }
    if (st.isSymbolicLink()) {
      throw new Error(`symlinks are not permitted in spec paths: ${cur}`)
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new Error(`spec ancestor is not a directory: ${cur}`)
    }
  }
  if (!allowMissingLeaf || existsSync(absTarget)) {
    const realTarget = realpathSync(absTarget)
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`resolved spec path escapes project root: ${targetPath}`)
    }
  }
  return absTarget
}

export function planApprovedSpec(targetRoot, { slugSeed, content, dateStr = todayUtc() }) {
  const specsBase = join(targetRoot, 'docs', 'specs')
  assertConfinedNoSymlinkPath(targetRoot, specsBase, { allowMissingLeaf: true })
  const baseSlug = slugify(slugSeed)
  let relPath = join('docs', 'specs', `${dateStr}-${baseSlug}.md`)
  let suffix = 2
  while (pathExistsOrSymlink(join(targetRoot, relPath))) {
    relPath = join('docs', 'specs', `${dateStr}-${baseSlug}-${suffix}.md`)
    suffix += 1
  }
  const absPath = assertConfinedNoSymlinkPath(targetRoot, relPath, { allowMissingLeaf: true })
  const cleaned = stripSpecMarkers(content)
  const text = cleaned ? `${cleaned}\n` : `# Spec: ${slugSeed}\n`
  return {
    specPath: relPath,
    absPath,
    specHash: sha256Text(text),
    text,
  }
}

export function persistApprovedSpec(repo, { slugSeed, content, dateStr = todayUtc() }) {
  const specsBase = join(repo, 'docs', 'specs')
  assertConfinedNoSymlinkPath(repo, specsBase, { allowMissingLeaf: true })
  mkdirSync(specsBase, { recursive: true })
  assertConfinedNoSymlinkPath(repo, specsBase, { allowMissingLeaf: false })

  const baseSlug = slugify(slugSeed)
  const cleaned = stripSpecMarkers(content)
  const text = cleaned ? `${cleaned}\n` : `# Spec: ${slugSeed}\n`
  const payload = Buffer.from(text, 'utf8')
  const specHash = sha256Text(text)
  const exclFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0)

  for (let suffix = 1; suffix <= 9999; suffix += 1) {
    const relPath = suffix === 1
      ? join('docs', 'specs', `${dateStr}-${baseSlug}.md`)
      : join('docs', 'specs', `${dateStr}-${baseSlug}-${suffix}.md`)
    if (pathExistsOrSymlink(join(repo, relPath))) {
      continue
    }
    const absPath = assertConfinedNoSymlinkPath(repo, relPath, { allowMissingLeaf: true })
    let fd = null
    try {
      fd = openSync(absPath, exclFlags, 0o644)
      writeSync(fd, payload, 0, payload.length)
      const created = fstatSync(fd)
      const createdDev = created.dev
      const createdIno = created.ino
      return {
        specPath: relPath,
        absPath,
        specHash,
        dev: createdDev,
        ino: createdIno,
        rollback: () => {
          try {
            const st = lstatSync(absPath)
            if (!st.isSymbolicLink() && st.isFile() && st.dev === createdDev && st.ino === createdIno) {
              unlinkSync(absPath)
            }
          } catch {}
        },
      }
    } catch (err) {
      if (err?.code === 'EEXIST' || err?.code === 'ELOOP') {
        continue
      }
      throw err
    } finally {
      if (fd !== null) try { closeSync(fd) } catch {}
    }
  }
  throw new Error(`unable to reserve unique spec file for slug ${baseSlug}`)
}

export function parseTaskRunArgs(argv) {
  const args = [...argv]
  const opts = {
    projectRoot: process.cwd(),
    prompt: null,
    spec: null,
    input: null,
    title: null,
    body: null,
    add: false,
    workflow: 'party-auto',
    specOnly: false,
    mode: undefined,
    reviewGateMode: null,
    reviewTier: null,
    autoMerge: false,
    token: null,
    resume: null,
    answer: null,
    hop: null,
    questionHash: null,
    outcome: null,
    text: '',
    actor: 'human:operator',
    json: false,
    help: false,
  }

  while (args.length > 0) {
    const flag = args.shift()
    if (flag === '--help' || flag === '-h') opts.help = true
    else if (flag === '--spec-only') opts.specOnly = true
    else if (flag === '--auto-merge') opts.autoMerge = true
    else if (flag === '--add') opts.add = true
    else if (flag === '--json') opts.json = true
    else if (flag === '--resume') {
      const next = args[0]
      if (next !== undefined && !next.startsWith('-')) {
        opts.resume = args.shift()
      } else {
        opts.resume = true
      }
    }
    else if (
      flag === '--project-root' || flag === '--prompt' || flag === '--spec'
      || flag === '--title' || flag === '--body'
      || flag === '--workflow' || flag === '--mode' || flag === '--token'
      || flag === '--review-gate-mode' || flag === '--review-tier'
      || flag === '--answer' || flag === '--hop'
      || flag === '--question-hash' || flag === '--outcome' || flag === '--text'
      || flag === '--actor'
    ) {
      const value = args.shift()
      if (value === undefined) return { error: `missing value for ${flag}` }
      if (flag === '--project-root') opts.projectRoot = value
      else if (flag === '--prompt') opts.prompt = value
      else if (flag === '--spec') opts.spec = value
      else if (flag === '--title') opts.title = value
      else if (flag === '--body') opts.body = value
      else if (flag === '--workflow') opts.workflow = value
      else if (flag === '--mode') opts.mode = value
      else if (flag === '--review-gate-mode') opts.reviewGateMode = value
      else if (flag === '--review-tier') opts.reviewTier = value
      else if (flag === '--token') opts.token = value
      else if (flag === '--resume') opts.resume = value
      else if (flag === '--answer') opts.answer = value
      else if (flag === '--hop') {
        const parsedHop = Number.parseInt(value, 10)
        if (!Number.isInteger(parsedHop) || parsedHop < 0) return { error: `invalid --hop ${value}` }
        opts.hop = parsedHop
      } else if (flag === '--question-hash') opts.questionHash = value
      else if (flag === '--outcome') opts.outcome = value
      else if (flag === '--text') opts.text = value
      else opts.actor = value
    } else if (!flag.startsWith('-')) {
      if (opts.input !== null) return { error: `unexpected extra argument ${flag}` }
      opts.input = flag
    } else {
      return { error: `unknown option ${flag}` }
    }
  }
  return opts
}

export async function executeTaskRun(opts, { executors = {} } = {}) {
  const repo = resolve(opts.projectRoot)
  const resolved = resolveProjectWorkflowMode(repo, { mode: opts.mode })
  if (!resolved.ok) {
    return { ok: false, exitCode: 1, code: 'mode_mismatch', reason: resolved.reason }
  }
  if (resolved.mode === 'none') {
    return {
      ok: false,
      exitCode: 1,
      code: 'workflow_not_configured',
      reason: 'neither .tmux-teams/workflow.json nor .tmux-teams/graph.json exists; run tmux-teams-setup bootstrap first',
    }
  }
  if (resolved.mode === 'team') {
    return {
      ok: false,
      exitCode: 1,
      code: 'team_mode_use_admit',
      mode: 'team',
      reason: 'repository is running in team mode (.tmux-teams/graph.json); use admit.mjs and loop-runner.mjs',
    }
  }

  // Resolve positional `{path-of-specs-file} | {prompt}` when explicit flags were omitted
  let effectiveSpec = opts.spec
  let effectivePrompt = opts.prompt
  if (opts.input && !effectiveSpec && !effectivePrompt) {
    if (opts.add) {
      effectivePrompt = opts.input
    } else {
      const candidateAbs = isAbsolute(opts.input) ? resolve(opts.input) : resolve(repo, opts.input)
      const rel = relative(repo, candidateAbs)
      const insideRepo = Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel))
      if (insideRepo && existsSync(candidateAbs)) {
        try {
          assertConfinedNoSymlinkPath(repo, candidateAbs, { allowMissingLeaf: false })
          if (statSync(candidateAbs).isFile()) effectiveSpec = opts.input
          else effectivePrompt = opts.input
        } catch {
          effectivePrompt = opts.input
        }
      } else {
        effectivePrompt = opts.input
      }
    }
  }

  // Queue a new spec into docs/specs/ (`task-add`) without executing the workflow
  if (opts.add) {
    const requestText = String(effectivePrompt || opts.title || '').trim()
    if (!requestText) {
      return {
        ok: false,
        exitCode: 2,
        code: 'missing_input',
        reason: '--add requires a prompt/title describing the task to queue',
      }
    }
    const specTitle = String(opts.title || requestText).trim().replace(/\s+/g, ' ')
    const extraBody = opts.body ? `\n${String(opts.body).trim()}\n` : ''
    const queuedMarkdown = [
      `# Spec: ${specTitle}`,
      '',
      `- status: todo`,
      `- workflow: ${opts.workflow}`,
      `- created_at: ${new Date().toISOString()}`,
      '',
      '## Goal / Request',
      requestText,
      ...(extraBody ? ['', extraBody.trim()] : []),
      '',
      '## Acceptance Criteria',
      '- [ ] Implementation matches the stated goal cleanly',
      '- [ ] Automated verification (`verify` node) exits 0',
      '- [ ] Completion review passes before merge',
      '',
    ].join('\n')
    const saved = persistApprovedSpec(repo, {
      slugSeed: specTitle,
      content: queuedMarkdown,
    })
    refreshDashboardSnapshotIfPresent(repo)
    return {
      ok: true,
      exitCode: 0,
      status: 'queued',
      token_id: null,
      workflow_id: opts.workflow,
      spec_path: saved.specPath,
      spec_hash: saved.specHash,
      note: 'Commit queued docs/specs/*.md files before running with --auto-merge (or omit --auto-merge to merge manually from tmux-teams/<token>).',
      next_command: `node ${posixShellQuote(fileURLToPath(import.meta.url))} --project-root ${posixShellQuote(repo)} --workflow ${safeTokenOrShellQuote(opts.workflow)} ${posixShellQuote(saved.specPath)} --json`,
    }
  }

  // Answer human gate (+ optional spec persistence + optional --spec-only or --resume)
  if (opts.answer) {
    if (opts.hop === null || !opts.questionHash || !opts.outcome) {
      return {
        ok: false,
        exitCode: 2,
        code: 'invalid_answer_args',
        reason: '--answer requires --hop, --question-hash, and --outcome',
      }
    }
    const ledgerBefore = readAgentRunLedger(repo, opts.answer)
    if (!ledgerBefore.ok || ledgerBefore.absent) {
      return { ok: false, exitCode: 1, code: 'unknown_token', reason: ledgerBefore.reason || `token ${opts.answer} not found` }
    }

    const ans = answerAgentGate(repo, {
      tokenId: opts.answer,
      hopIndex: opts.hop,
      questionHash: opts.questionHash,
      outcome: opts.outcome,
      answer: opts.text,
      actor: opts.actor,
      prepareSpec: opts.outcome === 'approved'
        ? ({ state, gate }) => {
          if (gate.node_id !== 'grill_gate_spec') {
            return { ok: true, specPath: null, specHash: null }
          }
          let plannedRoot = repo
          if (!opts.specOnly) {
            const wfRead = readAgentWorkflow(repo)
            const wfId = state.workflow_id || opts.workflow
            const worktreePolicy = wfRead?.ok ? wfRead.value?.workflows?.[wfId]?.worktree_policy : null
            const worktreeDir = join(repo, '.tmux-teams', 'worktrees', opts.answer)
            if (pathExistsOrSymlink(worktreeDir) || worktreePolicy === 'token_isolated') {
              const wtCheck = verifyTokenWorktree(repo, opts.answer)
              if (!wtCheck.ok) {
                return { ok: false, code: 'unsafe_worktree_path', detail: wtCheck.reason }
              }
              plannedRoot = wtCheck.workdir
            }
          }
          let draftContent
          if (gate.artifact) {
            if (!pathExistsOrSymlink(gate.artifact)) {
              return { ok: false, code: 'artifact_hash_mismatch', detail: `pending gate artifact is missing: ${gate.artifact}` }
            }
            try {
              assertConfinedNoSymlinkPath(repo, gate.artifact, { allowMissingLeaf: false })
            } catch (err) {
              return { ok: false, code: 'unsafe_spec_path', detail: err.message }
            }
            draftContent = readFileSync(gate.artifact, 'utf8')
            if (gate.artifact_hash && sha256Text(draftContent) !== gate.artifact_hash) {
              return { ok: false, code: 'artifact_hash_mismatch', detail: `pending gate artifact modified before human answer: ${gate.artifact}` }
            }
          } else {
            draftContent = `# Approved Spec (${opts.answer})\n\n${opts.text || 'Approved via grill gate.'}\n`
          }
          try {
            const saved = persistApprovedSpec(plannedRoot, {
              slugSeed: opts.prompt || state.prompt || opts.answer,
              content: draftContent,
            })
            return { ok: true, ...saved }
          } catch (err) {
            return { ok: false, code: 'unsafe_spec_path', detail: err.message }
          }
        }
        : null,
    })
    if (!ans.ok) {
      return { ok: false, exitCode: 1, ...ans, reason: ans.detail || ans.reason }
    }
    const persistedSpec = ans.spec_path ? { specPath: ans.spec_path, specHash: ans.spec_hash } : null

    if (opts.specOnly) {
      refreshDashboardSnapshotIfPresent(repo)
      return {
        ok: true,
        exitCode: 0,
        status: persistedSpec ? 'spec_saved' : 'answered',
        token_id: opts.answer,
        answer: ans,
        ...(persistedSpec ? { spec_path: persistedSpec.specPath, spec_hash: persistedSpec.specHash } : {}),
      }
    }

    if (opts.resume) {
      const resumed = await runAgentWorkflow(repo, {
        tokenId: opts.answer,
        workflowId: ledgerBefore.state?.workflow_id ?? opts.workflow,
        specPath: persistedSpec?.specPath ?? null,
        specHash: persistedSpec?.specHash ?? null,
        autoMerge: opts.autoMerge,
        reviewGateMode: opts.reviewGateMode ?? ledgerBefore.state?.reviewGateMode ?? null,
        reviewTier: opts.reviewTier ?? ledgerBefore.state?.reviewTier ?? null,
        executors,
      })
      refreshDashboardSnapshotIfPresent(repo)
      return attachNextCommand(repo, {
        ok: resumed.ok,
        exitCode: resumed.ok ? 0 : 1,
        ...resumed,
        ...(persistedSpec ? { spec_path: persistedSpec.specPath, spec_hash: persistedSpec.specHash } : {}),
      })
    }

    refreshDashboardSnapshotIfPresent(repo)
    return {
      ok: true,
      exitCode: 0,
      status: 'answered',
      token_id: opts.answer,
      answer: ans,
      ...(persistedSpec ? { spec_path: persistedSpec.specPath, spec_hash: persistedSpec.specHash } : {}),
    }
  }

  // Resume existing token
  if (opts.resume) {
    if (opts.resume === true) {
      return { ok: false, exitCode: 2, code: 'missing_resume_token', reason: '--resume requires a <token_id> unless paired with --answer' }
    }
    const ledger = readAgentRunLedger(repo, opts.resume)
    if (!ledger.ok || ledger.absent) {
      return { ok: false, exitCode: 1, code: 'unknown_token', reason: ledger.reason || `token ${opts.resume} not found` }
    }
    const res = await runAgentWorkflow(repo, {
      tokenId: opts.resume,
      workflowId: ledger.state.workflow_id ?? opts.workflow,
      autoMerge: opts.autoMerge,
      reviewGateMode: opts.reviewGateMode ?? ledger.state.reviewGateMode ?? null,
      reviewTier: opts.reviewTier ?? ledger.state.reviewTier ?? null,
      executors,
    })
    refreshDashboardSnapshotIfPresent(repo)
    return attachNextCommand(repo, { ok: res.ok, exitCode: res.ok ? 0 : 1, ...res })
  }

  // New task from --spec or --prompt (or positional input)
  if (!effectiveSpec && !effectivePrompt) {
    return { ok: false, exitCode: 2, code: 'missing_input', reason: 'provide {path-of-specs-file} | {prompt}, --prompt <text>, --spec <path>, --add <text>, --resume <token>, or --answer <token>' }
  }

  let specPath = null
  let specHash = null
  if (effectiveSpec) {
    const absSpec = isAbsolute(effectiveSpec) ? resolve(effectiveSpec) : resolve(repo, effectiveSpec)
    const relSpec = relative(repo, absSpec)
    if (!relSpec || relSpec.startsWith('..') || isAbsolute(relSpec) || relSpec.split(sep)[0] === '..') {
      return { ok: false, exitCode: 1, code: 'unsafe_spec_path', reason: `spec path must stay inside project root: ${effectiveSpec}` }
    }
    if (!pathExistsOrSymlink(absSpec)) {
      return { ok: false, exitCode: 1, code: 'spec_not_found', reason: `spec file not found: ${effectiveSpec}` }
    }
    try {
      assertConfinedNoSymlinkPath(repo, absSpec, { allowMissingLeaf: false })
    } catch (err) {
      return { ok: false, exitCode: 1, code: 'unsafe_spec_path', reason: err.message }
    }
    if (!statSync(absSpec).isFile()) {
      return { ok: false, exitCode: 1, code: 'unsafe_spec_path', reason: `spec path is not a regular file: ${effectiveSpec}` }
    }
    specPath = relSpec
    specHash = sha256Text(readFileSync(absSpec, 'utf8'))
  }

  const tokenId = opts.token || generateTokenId(effectiveSpec || effectivePrompt)
  const res = await runAgentWorkflow(repo, {
    tokenId,
    workflowId: opts.workflow,
    specPath,
    specHash,
    prompt: effectivePrompt ?? '',
    autoMerge: opts.autoMerge,
    reviewGateMode: opts.reviewGateMode,
    reviewTier: opts.reviewTier,
    executors,
  })
  refreshDashboardSnapshotIfPresent(repo)
  return attachNextCommand(repo, { ok: res.ok, exitCode: res.ok ? 0 : 1, ...res })
}

function attachNextCommand(repo, result) {
  if (result?.status !== 'waiting_human' || !result.question_hash) return result
  const defaultOutcome = Array.isArray(result.outcomes) && result.outcomes.includes('approved')
    ? 'approved'
    : (result.outcomes?.[0] ?? 'approved')
  const policyFlags = [
    result.review_gate_mode ? ` --review-gate-mode ${result.review_gate_mode}` : '',
    result.review_tier ? ` --review-tier ${result.review_tier}` : '',
  ].join('')
  return {
    ...result,
    next_command: `node ${posixShellQuote(fileURLToPath(import.meta.url))} --project-root ${posixShellQuote(repo)} --answer ${safeTokenOrShellQuote(result.token_id)} --hop ${result.hop_index} --question-hash ${safeTokenOrShellQuote(result.question_hash)} --outcome ${safeTokenOrShellQuote(defaultOutcome)} --text "approved" --resume${policyFlags}`,
  }
}

const USAGE = [
  'usage: node task-run.mjs --project-root <repo> (<spec-path> | <prompt> | --prompt <text> | --spec <path>) [--workflow party-auto] [--spec-only] [--mode agent|team] [--review-gate-mode tiered|strict|opencode-free] [--review-tier default|top|base] [--auto-merge] [--json]',
  '       node task-run.mjs --project-root <repo> --add <prompt> [--title <title>] [--body <text>] [--workflow party-auto] [--json]',
  '       node task-run.mjs --project-root <repo> --resume <token_id> [--review-gate-mode tiered|strict|opencode-free] [--review-tier default|top|base] [--auto-merge] [--json]',
  '       node task-run.mjs --project-root <repo> --answer <token_id> --hop <n> --question-hash <h> --outcome <o> --text <answer> [--actor human:operator] [--spec-only] [--resume <token_id>] [--review-gate-mode tiered|strict|opencode-free] [--review-tier default|top|base] [--json]',
].join('\n')

export async function runTaskCli(argv, { out = console.log, err = console.error, executors = {} } = {}) {
  const opts = parseTaskRunArgs(argv)
  if (opts.error) {
    err(opts.error)
    err(USAGE)
    return 2
  }
  if (opts.help) {
    out(USAGE)
    return 0
  }
  const result = await executeTaskRun(opts, { executors })
  if (opts.json) {
    out(JSON.stringify(result, null, 2))
  } else if (!result.ok) {
    err(`${result.code || 'error'}: ${result.reason || 'task-run failed'}`)
  } else if (result.status === 'queued') {
    out(`task-add: status=queued spec=${result.spec_path}`)
  } else {
    out(`task-run [${result.token_id}]: status=${result.status}${result.spec_path ? ` spec=${result.spec_path}` : ''}`)
  }
  return result.exitCode
}

const isEntrypoint = (() => {
  try {
    return process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
  } catch {
    return false
  }
})()

if (isEntrypoint) {
  process.exitCode = await runTaskCli(process.argv.slice(2))
}
