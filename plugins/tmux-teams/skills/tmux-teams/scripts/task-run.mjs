#!/usr/bin/env node
// task-run.mjs — 1-command task creation, spec resolution/authoring, gate answer,
// and execution wrapper over `agent-workflow.mjs` + `agent-loop-runner.mjs`.
//
// Zero runtime dependencies: Node 20+ built-ins only.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveProjectWorkflowMode } from './agent-workflow.mjs'
import {
  answerAgentGate,
  readAgentRunLedger,
  runAgentWorkflow,
} from './agent-loop-runner.mjs'
import { AGENT_ID_RE } from './workflow-graph.mjs'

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

export function persistApprovedSpec(repo, { slugSeed, content, dateStr = todayUtc() }) {
  const relPath = join('docs', 'specs', `${dateStr}-${slugify(slugSeed)}.md`)
  const absPath = join(repo, relPath)
  mkdirSync(dirname(absPath), { recursive: true })
  const text = String(content ?? '').trim() ? `${String(content).trim()}\n` : `# Spec: ${slugSeed}\n`
  writeFileSync(absPath, text, 'utf8')
  return {
    specPath: relPath,
    absPath,
    specHash: sha256Text(text),
  }
}

export function parseTaskRunArgs(argv) {
  const args = [...argv]
  const opts = {
    projectRoot: process.cwd(),
    prompt: null,
    spec: null,
    workflow: 'party-auto',
    specOnly: false,
    mode: undefined,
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
    else if (flag === '--json') opts.json = true
    else if (
      flag === '--project-root' || flag === '--prompt' || flag === '--spec'
      || flag === '--workflow' || flag === '--mode' || flag === '--token'
      || flag === '--resume' || flag === '--answer' || flag === '--hop'
      || flag === '--question-hash' || flag === '--outcome' || flag === '--text'
      || flag === '--actor'
    ) {
      const value = args.shift()
      if (value === undefined) return { error: `missing value for ${flag}` }
      if (flag === '--project-root') opts.projectRoot = value
      else if (flag === '--prompt') opts.prompt = value
      else if (flag === '--spec') opts.spec = value
      else if (flag === '--workflow') opts.workflow = value
      else if (flag === '--mode') opts.mode = value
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
    const pendingNode = ledgerBefore?.state?.pendingGate?.node_id
    const pendingArtifact = ledgerBefore?.state?.pendingGate?.artifact

    const ans = answerAgentGate(repo, {
      tokenId: opts.answer,
      hopIndex: opts.hop,
      questionHash: opts.questionHash,
      outcome: opts.outcome,
      answer: opts.text,
      actor: opts.actor,
    })
    if (!ans.ok) {
      return { ok: false, exitCode: 1, ...ans, reason: ans.detail }
    }

    let persistedSpec = null
    if (pendingNode === 'grill_gate_spec' && opts.outcome === 'approved') {
      const draftContent = pendingArtifact && existsSync(pendingArtifact)
        ? readFileSync(pendingArtifact, 'utf8')
        : `# Approved Spec (${opts.answer})\n\n${opts.text || 'Approved via grill gate.'}\n`
      persistedSpec = persistApprovedSpec(repo, {
        slugSeed: opts.prompt || opts.answer,
        content: draftContent,
      })
    }

    if (opts.specOnly) {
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
        executors,
      })
      return {
        ok: resumed.ok,
        exitCode: resumed.ok ? 0 : 1,
        ...resumed,
        ...(persistedSpec ? { spec_path: persistedSpec.specPath, spec_hash: persistedSpec.specHash } : {}),
      }
    }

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
    const ledger = readAgentRunLedger(repo, opts.resume)
    if (!ledger.ok || ledger.absent) {
      return { ok: false, exitCode: 1, code: 'unknown_token', reason: ledger.reason || `token ${opts.resume} not found` }
    }
    const res = await runAgentWorkflow(repo, {
      tokenId: opts.resume,
      workflowId: ledger.state.workflow_id ?? opts.workflow,
      autoMerge: opts.autoMerge,
      executors,
    })
    return { ok: res.ok, exitCode: res.ok ? 0 : 1, ...res }
  }

  // New task from --spec or --prompt
  if (!opts.spec && !opts.prompt) {
    return { ok: false, exitCode: 2, code: 'missing_input', reason: 'provide --prompt <text>, --spec <path>, --resume <token>, or --answer <token>' }
  }

  let specPath = null
  let specHash = null
  if (opts.spec) {
    const absSpec = isAbsolute(opts.spec) ? opts.spec : resolve(repo, opts.spec)
    if (!existsSync(absSpec)) {
      return { ok: false, exitCode: 1, code: 'spec_not_found', reason: `spec file not found: ${opts.spec}` }
    }
    specPath = relative(repo, absSpec) || opts.spec
    specHash = sha256Text(readFileSync(absSpec, 'utf8'))
  }

  const tokenId = opts.token || generateTokenId(opts.spec || opts.prompt)
  const res = await runAgentWorkflow(repo, {
    tokenId,
    workflowId: opts.workflow,
    specPath,
    specHash,
    prompt: opts.prompt ?? '',
    autoMerge: opts.autoMerge,
    executors,
  })
  return { ok: res.ok, exitCode: res.ok ? 0 : 1, ...res }
}

const USAGE = [
  'usage: node task-run.mjs --project-root <repo> (--prompt <text> | --spec <path>) [--workflow party-auto] [--spec-only] [--mode agent|team] [--auto-merge] [--json]',
  '       node task-run.mjs --project-root <repo> --resume <token_id> [--auto-merge] [--json]',
  '       node task-run.mjs --project-root <repo> --answer <token_id> --hop <n> --question-hash <h> --outcome <o> --text <answer> [--actor human:operator] [--spec-only] [--resume <token_id>] [--json]',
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
