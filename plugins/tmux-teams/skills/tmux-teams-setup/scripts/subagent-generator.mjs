// subagent-generator.mjs — 5-harness custom subagent / persona generator and
// default `.tmux-teams/workflow.json` bootstrapper.
//
// Zero runtime dependencies: Node 20+ built-ins only.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync,
  readFileSync, writeFileSync, writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readinessReport } from '../../party-mode/scripts/lane-readiness.mjs'
import { REVIEW_PROFILES } from '../../party-mode/scripts/review-profiles.mjs'
import {
  AGENT_WORKFLOW_FILE,
  buildDefaultAgentWorkflow,
  validateAgentWorkflow,
} from '../../tmux-teams/scripts/agent-workflow.mjs'
import { WORKFLOW_GRAPH_FILE } from '../../tmux-teams/scripts/workflow-graph.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = resolve(HERE, '..', '..', '..')
export const ROSTER_PATH = join(PLUGIN_ROOT, 'templates', 'agents', 'bmad-roster.json')

export const SUPPORTED_HARNESSES = Object.freeze(['claude', 'zcode', 'codex', 'opencode', 'agy'])
export const VALID_ROSTERS = new Set(['core', 'full'])
export const VALID_SCOPES = new Set(['project', 'global'])
export const DEFAULT_TEMPLATE_VERSION = 2

const MD_MARKER_RE = /^<!-- managed-by: tmux-teams-setup; template_version: ([^;]+); body_sha256: ([a-f0-9]{64}) -->$/m
const TOML_MARKER_RE = /^# managed-by: tmux-teams-setup; template_version: ([^;]+); body_sha256: ([a-f0-9]{64})$/m

const normalizeLf = (text) => String(text ?? '').replace(/\r\n/g, '\n')
const sha256Lf = (text) => createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex')

export function loadBmadRoster(rosterPath = ROSTER_PATH) {
  const parsed = JSON.parse(readFileSync(rosterPath, 'utf8'))
  if (!Array.isArray(parsed?.agents)) {
    throw new Error('invalid bmad-roster.json: agents array missing')
  }
  return parsed.agents
}

function commandExists(name, env = process.env) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return res.status === 0
}

export function detectEnabledHarnesses({
  projectRoot,
  env = process.env,
  hasCommand = commandExists,
} = {}) {
  const home = env?.HOME || env?.USERPROFILE || homedir()
  const detected = []
  if (
    existsSync(join(projectRoot, '.claude'))
    || existsSync(join(home, '.claude'))
    || hasCommand('claude', env)
  ) detected.push('claude')

  if (
    existsSync(join(projectRoot, '.zcode'))
    || existsSync(join(home, '.zcode'))
    || hasCommand('zcode', env)
  ) detected.push('zcode')

  if (
    existsSync(join(projectRoot, '.codex'))
    || existsSync(join(home, '.codex'))
    || hasCommand('codex', env)
  ) detected.push('codex')

  if (
    existsSync(join(projectRoot, '.opencode'))
    || existsSync(join(home, '.config', 'opencode'))
    || hasCommand('opencode', env)
  ) detected.push('opencode')

  if (
    existsSync(join(projectRoot, '.agents'))
    || existsSync(join(home, '.gemini', 'antigravity'))
    || existsSync(join(home, '.agents'))
    || hasCommand('agy', env)
  ) detected.push('agy')

  return detected.length > 0 ? detected : ['claude']
}

function yamlScalar(value) {
  return JSON.stringify(String(value ?? ''))
}

function tomlBasicString(value) {
  return JSON.stringify(String(value ?? ''))
}

function tomlMultilineString(value) {
  const text = normalizeLf(value)
  if (!text.includes("'''")) {
    return `'''\n${text}\n'''`
  }
  return tomlBasicString(text)
}

export function harnessTargetPath(agent, harness, { projectRoot, scope = 'project', env = process.env } = {}) {
  const home = env?.HOME || env?.USERPROFILE || homedir()
  if (harness === 'claude') {
    const base = scope === 'global' ? join(home, '.claude', 'agents') : join(projectRoot, '.claude', 'agents')
    return join(base, `${agent.id}.md`)
  }
  if (harness === 'zcode') {
    const base = scope === 'global' ? join(home, '.zcode', 'agents') : join(projectRoot, '.zcode', 'agents')
    return join(base, `${agent.id}.md`)
  }
  if (harness === 'codex') {
    const base = scope === 'global' ? join(home, '.codex', 'agents') : join(projectRoot, '.codex', 'agents')
    return join(base, `${agent.id}.toml`)
  }
  if (harness === 'opencode') {
    const base = scope === 'global'
      ? join(home, '.config', 'opencode', 'agents')
      : join(projectRoot, '.opencode', 'agents')
    return join(base, `${agent.id}.md`)
  }
  if (harness === 'agy') {
    const base = scope === 'global' ? join(home, '.agents', 'skills') : join(projectRoot, '.agents', 'skills')
    return join(base, agent.agy_slug, 'SKILL.md')
  }
  throw new Error(`unsupported harness ${JSON.stringify(harness)}`)
}

export function renderPersonaAndToolsSection(agent, { advisory = '', titleSuffix = '' } = {}) {
  const skills = Array.isArray(agent.skills) ? agent.skills : []
  const scripts = Array.isArray(agent.scripts) ? agent.scripts : []
  const lines = [
    `# ${agent.title} (${agent.name})${titleSuffix}`,
    '',
  ]
  if (advisory) {
    lines.push(advisory, '')
  }
  lines.push(
    '## Persona',
    `- Role: \`${agent.id}\` (${agent.name})`,
    `- Capability: \`${agent.capability ?? 'read-only'}\``,
    '',
    agent.instructions,
    '',
    '## Tools (Skills & Scripts)',
    '### Skills',
    ...(skills.length > 0 ? skills.map((s) => `- \`${s}\``) : ['- (none)']),
    '',
    '### Scripts',
    ...(scripts.length > 0
      ? scripts.map((sc) => `- \`${sc.id}\` (\`${sc.path}\`) — ${sc.purpose}`)
      : ['- (none)']),
    '',
  )
  return lines.join('\n')
}

export function renderAgentForHarness(agent, harness, { templateVersion = DEFAULT_TEMPLATE_VERSION } = {}) {
  const isWrite = agent.capability === 'write'
  if (harness === 'claude') {
    const tools = isWrite
      ? ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']
      : ['Read', 'Grep', 'Glob', 'Bash']
    const frontmatter = [
      '---',
      `name: ${agent.id}`,
      `description: ${yamlScalar(agent.description)}`,
      `tools: ${tools.join(', ')}`,
      'model: inherit',
      'skills:',
      ...agent.skills.map((s) => `  - ${s}`),
      '---',
    ].join('\n')
    const advisory = isWrite
      ? ''
      : '> Advisory read-only: Bash is retained for read-only inspection; automated workflow loops enforce tree-mutation guards.'
    const body = renderPersonaAndToolsSection(agent, { advisory })
    const unmarkered = `${frontmatter}\n\n${body}`
    const bodyHash = sha256Lf(unmarkered)
    const marker = `<!-- managed-by: tmux-teams-setup; template_version: ${templateVersion}; body_sha256: ${bodyHash} -->`
    return {
      content: `${frontmatter}\n${marker}\n\n${body}`,
      bodyHash,
      format: 'markdown',
    }
  }

  if (harness === 'zcode') {
    const tools = isWrite
      ? ['Skill', 'Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'TodoWrite']
      : ['Skill', 'Read', 'Bash', 'Grep', 'Glob', 'TodoWrite']
    const frontmatter = [
      '---',
      `name: ${agent.id}`,
      `description: ${yamlScalar(agent.description)}`,
      'tools:',
      ...tools.map((t) => `  - ${t}`),
      'skills:',
      ...agent.skills.map((s) => `  - ${s}`),
      '---',
    ].join('\n')
    const advisory = isWrite
      ? ''
      : '> Advisory read-only: Bash is retained for read-only inspection; automated workflow loops enforce tree-mutation guards.'
    const body = renderPersonaAndToolsSection(agent, { advisory })
    const unmarkered = `${frontmatter}\n\n${body}`
    const bodyHash = sha256Lf(unmarkered)
    const marker = `<!-- managed-by: tmux-teams-setup; template_version: ${templateVersion}; body_sha256: ${bodyHash} -->`
    return {
      content: `${frontmatter}\n${marker}\n\n${body}`,
      bodyHash,
      format: 'markdown',
    }
  }

  if (harness === 'opencode') {
    const frontmatter = [
      '---',
      `description: ${yamlScalar(agent.description)}`,
      'mode: subagent',
      'tools:',
      `  write: ${isWrite}`,
      `  edit: ${isWrite}`,
      '  bash: true',
      '---',
    ].join('\n')
    const advisory = isWrite
      ? ''
      : '> Advisory read-only: `write`/`edit` are disabled and `bash` is retained for read-only inspection; automated workflow loops enforce tree-mutation guards.'
    const body = renderPersonaAndToolsSection(agent, { advisory })
    const unmarkered = `${frontmatter}\n\n${body}`
    const bodyHash = sha256Lf(unmarkered)
    const marker = `<!-- managed-by: tmux-teams-setup; template_version: ${templateVersion}; body_sha256: ${bodyHash} -->`
    return {
      content: `${frontmatter}\n${marker}\n\n${body}`,
      bodyHash,
      format: 'markdown',
    }
  }

  if (harness === 'codex') {
    const body = renderPersonaAndToolsSection(agent).trimEnd()
    const fields = [
      `name = ${tomlBasicString(agent.id)}`,
      `description = ${tomlBasicString(agent.description)}`,
      ...(isWrite ? [] : ['sandbox_mode = "read-only"']),
      `developer_instructions = ${tomlMultilineString(body)}`,
      '',
    ]
    const bodyLines = fields.join('\n')
    const bodyHash = sha256Lf(bodyLines)
    const marker = `# managed-by: tmux-teams-setup; template_version: ${templateVersion}; body_sha256: ${bodyHash}`
    return {
      content: `${marker}\n${bodyLines}`,
      bodyHash,
      format: 'toml',
    }
  }

  if (harness === 'agy') {
    const frontmatter = [
      '---',
      `name: ${agent.agy_slug}`,
      `description: ${yamlScalar(`${agent.description} (Antigravity skill-based persona)`)}`,
      '---',
    ].join('\n')
    const advisory = '> Note: Antigravity loads personas via skills (`.agents/skills/*/SKILL.md`) rather than isolated `.agents/agents/*.md` files.'
    const body = renderPersonaAndToolsSection(agent, { advisory, titleSuffix: ' — Skill-Based Persona' })
    const unmarkered = `${frontmatter}\n\n${body}`
    const bodyHash = sha256Lf(unmarkered)
    const marker = `<!-- managed-by: tmux-teams-setup; template_version: ${templateVersion}; body_sha256: ${bodyHash} -->`
    return {
      content: `${frontmatter}\n${marker}\n\n${body}`,
      bodyHash,
      format: 'markdown',
    }
  }

  throw new Error(`unsupported harness ${JSON.stringify(harness)}`)
}

export function inspectManagedFile(diskContent, format) {
  const normalized = normalizeLf(diskContent)
  const re = format === 'toml' ? TOML_MARKER_RE : MD_MARKER_RE
  const match = normalized.match(re)
  if (!match) {
    return { managed: false, templateVersion: null, recordedHash: null, actualHash: null }
  }
  const stripped = normalized
    .split('\n')
    .filter((line) => !re.test(line))
    .join('\n')
  return {
    managed: true,
    templateVersion: match[1],
    recordedHash: match[2],
    actualHash: sha256Lf(stripped),
  }
}

function lstatSafe(targetPath) {
  try {
    return lstatSync(targetPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function hasSymlinkInChain(targetPath, baseRoot) {
  const absTarget = resolve(targetPath)
  const absBase = resolve(baseRoot)
  if (absTarget.startsWith(absBase + sep)) {
    const relSegments = absTarget.slice(absBase.length + 1).split(sep).filter(Boolean)
    let cur = absBase
    for (const seg of relSegments) {
      cur = join(cur, seg)
      const st = lstatSafe(cur)
      if (st?.isSymbolicLink()) return cur
    }
    return null
  }
  for (const probe of [dirname(absTarget), absTarget]) {
    const st = lstatSafe(probe)
    if (st?.isSymbolicLink()) return probe
  }
  return null
}

export function generateSubagents({
  projectRoot,
  scope = 'project',
  roster = 'core',
  harnesses = 'auto',
  dryRun = true,
  force = false,
  env = process.env,
  templateVersion = DEFAULT_TEMPLATE_VERSION,
  rosterPath = ROSTER_PATH,
  hasCommand = commandExists,
} = {}) {
  if (!VALID_SCOPES.has(scope)) {
    throw new Error(`invalid scope ${JSON.stringify(scope)} — expected "project" or "global"`)
  }
  if (!VALID_ROSTERS.has(roster)) {
    throw new Error(`invalid roster ${JSON.stringify(roster)} — expected "core" or "full"`)
  }

  const allAgents = loadBmadRoster(rosterPath)
  const selectedAgents = roster === 'core'
    ? allAgents.filter((a) => a.roster_tier === 'core')
    : allAgents

  const targetHarnesses = harnesses === 'auto'
    ? detectEnabledHarnesses({ projectRoot, env, hasCommand })
    : (Array.isArray(harnesses) ? harnesses : String(harnesses).split(',').map((s) => s.trim()).filter(Boolean))

  for (const h of targetHarnesses) {
    if (!SUPPORTED_HARNESSES.includes(h)) {
      throw new Error(`unsupported harness ${JSON.stringify(h)}`)
    }
  }

  const actions = []
  for (const harness of targetHarnesses) {
    for (const agent of selectedAgents) {
      const targetPath = harnessTargetPath(agent, harness, { projectRoot, scope, env })
      const rendered = renderAgentForHarness(agent, harness, { templateVersion })
      let action = 'create'

      const homeBase = resolve(env?.HOME || env?.USERPROFILE || homedir())
      const chainRoot = scope === 'global' ? homeBase : projectRoot
      const symlinkAt = hasSymlinkInChain(targetPath, chainRoot)
      if (symlinkAt) {
        actions.push({ harness, agent: agent.id, path: targetPath, action: 'skip_symlink', symlink: symlinkAt })
        continue
      }

      const targetStat = lstatSafe(targetPath)
      if (targetStat) {
        if (!targetStat.isFile()) {
          actions.push({ harness, agent: agent.id, path: targetPath, action: 'skip_non_file' })
          continue
        }
        const existing = readFileSync(targetPath, 'utf8')
        if (normalizeLf(existing) === normalizeLf(rendered.content)) {
          action = 'unchanged'
        } else {
          const info = inspectManagedFile(existing, rendered.format)
          if (info.managed && info.actualHash === info.recordedHash) {
            action = 'upgrade'
          } else if (force) {
            action = 'overwrite_forced'
          } else {
            action = info.managed ? 'skip_user_modified' : 'skip_unmanaged_existing'
          }
        }
      }

      if (!dryRun && (action === 'create' || action === 'upgrade' || action === 'overwrite_forced')) {
        mkdirSync(dirname(targetPath), { recursive: true })
        writeFileSync(targetPath, rendered.content, 'utf8')
      }
      actions.push({ harness, agent: agent.id, path: targetPath, action })
    }
  }

  return {
    ok: true,
    scope,
    roster,
    harnesses: targetHarnesses,
    dryRun,
    actions,
  }
}

function detectVerifyCommand(projectRoot, explicitCommand) {
  if (Array.isArray(explicitCommand) && explicitCommand.length > 0) {
    return { command: explicitCommand, detected: true, note: null }
  }
  const pkgPath = join(projectRoot, 'package.json')
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const testScript = pkg?.scripts?.test
    if (typeof testScript === 'string' && testScript.trim() && !/no test specified/i.test(testScript)) {
      return { command: ['npm', 'test'], detected: true, note: null }
    }
  } catch {
    // No readable package.json
  }
  return {
    command: [
      'node',
      '-e',
      'console.error("verify.command is unconfigured — set verify.command in .tmux-teams/workflow.json or pass --verify-command"); process.exit(2)',
    ],
    detected: false,
    note: 'No project test command detected; verify.command fails closed (exit 2) and needsConfig=true until you pass --verify-command or set verify.command in .tmux-teams/workflow.json.',
  }
}

export function generateDefaultWorkflow({
  projectRoot,
  dryRun = true,
  force = false,
  probeLanes = null,
  reviewGateMode = null,
  verifyCommand = null,
  env = process.env,
} = {}) {
  const dir = join(projectRoot, '.tmux-teams')
  const workflowPath = join(dir, AGENT_WORKFLOW_FILE)
  const teamGraphPath = join(dir, WORKFLOW_GRAPH_FILE)

  const symlinkAt = hasSymlinkInChain(workflowPath, projectRoot)
  if (symlinkAt) {
    throw new Error(`refusing symlink path component while generating workflow.json: ${symlinkAt}`)
  }

  // Never touch existing graph.json (team mode)
  const hasTeamGraph = existsSync(teamGraphPath)

  const readiness = probeLanes ? probeLanes() : readinessReport(REVIEW_PROFILES, env)
  const byLane = new Map((readiness?.lanes ?? []).map((l) => [l.lane, l]))
  const claudeReady = byLane.get('claude')?.available === true
  const codexReady = byLane.get('codex')?.available === true
  const agyReady = byLane.get('agy')?.available === true
  const ocReady = byLane.get('opencode')?.available === true

  let agents
  let needsConfig = false
  const notes = []

  if (claudeReady && codexReady) {
    agents = {
      analyst: { role: 'bmad-analyst', adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'read-only' },
      architect: { role: 'bmad-architect', adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'read-only' },
      dev: { role: 'bmad-dev', adapter: 'codex', model: 'gpt-6-luna', reasoning_effort: 'max', execution_mode: 'write' },
    }
  } else if (claudeReady) {
    agents = {
      analyst: { role: 'bmad-analyst', adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'read-only' },
      architect: { role: 'bmad-architect', adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'read-only' },
      dev: { role: 'bmad-dev', adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'write' },
    }
  } else if (codexReady) {
    agents = {
      analyst: { role: 'bmad-analyst', adapter: 'codex', model: 'gpt-6-luna', reasoning_effort: 'max', execution_mode: 'read-only' },
      architect: { role: 'bmad-architect', adapter: 'codex', model: 'gpt-6-luna', reasoning_effort: 'max', execution_mode: 'read-only' },
      dev: { role: 'bmad-dev', adapter: 'codex', model: 'gpt-6-luna', reasoning_effort: 'max', execution_mode: 'write' },
    }
  } else if (agyReady) {
    agents = {
      analyst: { role: 'bmad-analyst', adapter: 'agy', model: 'gemini-pro-orchestrator-neon', execution_mode: 'read-only' },
      architect: { role: 'bmad-architect', adapter: 'agy', model: 'gemini-pro-orchestrator-neon', execution_mode: 'read-only' },
      dev: { role: 'bmad-dev', adapter: 'agy', model: 'gemini-pro-orchestrator-neon', execution_mode: 'write' },
    }
  } else if (ocReady || reviewGateMode === 'opencode-free') {
    agents = {
      analyst: { role: 'bmad-analyst', adapter: 'opencode', model: 'deepseek-v4.1-flash-free', execution_mode: 'read-only' },
      architect: { role: 'bmad-architect', adapter: 'opencode', model: 'deepseek-v4.1-flash-free', execution_mode: 'read-only' },
      dev: { role: 'bmad-dev', adapter: 'opencode', model: 'deepseek-v4.1-flash-free', execution_mode: 'write' },
    }
  } else {
    needsConfig = true
    agents = {
      analyst: { role: 'bmad-analyst', adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'read-only' },
      architect: { role: 'bmad-architect', adapter: 'claude', model: 'claude-opus-5-5', execution_mode: 'read-only' },
      dev: { role: 'bmad-dev', adapter: 'codex', model: 'gpt-6-luna', reasoning_effort: 'max', execution_mode: 'write' },
    }
    notes.push('No ready worker lane probed (claude/codex/agy/opencode). Run `lane-setup` before executing workflows.')
  }

  let reviewGateHint = null
  const effectiveGateMode = reviewGateMode ?? 'tiered'
  const strictReady = agyReady && claudeReady && codexReady
  const missingPaid = [
    !agyReady ? 'agy' : null,
    !claudeReady ? 'claude' : null,
    !codexReady ? 'codex' : null,
  ].filter(Boolean)
  if (effectiveGateMode === 'strict' && !strictReady) {
    needsConfig = true
    reviewGateHint = ocReady
      ? 'Strict 3-family review_gate requires agy + claude + codex; run `lane-setup` or opt into `REVIEW_GATE_MODE=opencode-free`.'
      : 'Strict 3-family review_gate requires agy + claude + codex; run `lane-setup` or install OpenCode (`tmux-teams-setup install`) for `REVIEW_GATE_MODE=opencode-free`.'
    notes.push(reviewGateHint)
  } else if (effectiveGateMode === 'tiered' && !strictReady) {
    if (!agyReady && !claudeReady && !codexReady && !ocReady) {
      needsConfig = true
      reviewGateHint = 'Tiered review_gate found no ready paid or opencode lanes; run `lane-setup` or install OpenCode (`tmux-teams-setup install`) for `REVIEW_GATE_MODE=opencode-free`.'
      notes.push(reviewGateHint)
    } else {
      reviewGateHint = `Tiered default active (sol+neon+opus -> paid mix -> opencode free fill). Missing paid lanes: ${missingPaid.join(', ')}; configure them with \`lane-setup\` or run with \`REVIEW_GATE_MODE=opencode-free\`.`
      notes.push(reviewGateHint)
    }
  }

  const detectedVerify = detectVerifyCommand(projectRoot, verifyCommand)
  if (!detectedVerify.detected) needsConfig = true
  if (detectedVerify.note) notes.push(detectedVerify.note)

  const projectId = basename(resolve(projectRoot)).replace(/[^A-Za-z0-9_.:-]/g, '_') || 'project'
  const workflowObj = buildDefaultAgentWorkflow({ projectId, agents, verifyCommand: detectedVerify.command })
  const validation = validateAgentWorkflow(workflowObj)
  if (!validation.ok) {
    throw new Error(`internal error: generated workflow failed validation: ${validation.reason}`)
  }

  let action = 'create'
  let backupPath = null
  const wfSymlink = hasSymlinkInChain(workflowPath, projectRoot)
  if (wfSymlink) {
    throw new Error(`refusing workflow write through symlink: ${wfSymlink}`)
  }
  const existingWfStat = lstatSafe(workflowPath)
  if (existingWfStat) {
    if (!existingWfStat.isFile()) {
      throw new Error(`refusing workflow overwrite on non-regular file: ${workflowPath}`)
    }
    if (!force) {
      action = 'skip_existing'
    } else {
      action = 'overwrite_forced'
      backupPath = `${workflowPath}.bak`
      const bakSymlink = hasSymlinkInChain(backupPath, projectRoot)
      if (bakSymlink) {
        throw new Error(`refusing workflow backup through symlink: ${bakSymlink}`)
      }
      const existingBakStat = lstatSafe(backupPath)
      if (existingBakStat && !existingBakStat.isFile()) {
        throw new Error(`refusing workflow backup to non-regular file: ${backupPath}`)
      }
    }
  }

  if (!dryRun && (action === 'create' || action === 'overwrite_forced')) {
    mkdirSync(dir, { recursive: true })
    if (backupPath && existingWfStat) {
      const bakSymlinkPost = hasSymlinkInChain(backupPath, projectRoot)
      if (bakSymlinkPost) {
        throw new Error(`refusing workflow backup through symlink: ${bakSymlinkPost}`)
      }
      const postBakStat = lstatSafe(backupPath)
      if (postBakStat && !postBakStat.isFile()) {
        throw new Error(`refusing workflow backup to non-regular file: ${backupPath}`)
      }
      let srcFd = null
      let dstFd = null
      try {
        srcFd = openSync(workflowPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0))
        const buf = readFileSync(srcFd)
        dstFd = openSync(
          backupPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0),
          0o600,
        )
        writeSync(dstFd, buf, 0, buf.length)
      } finally {
        if (srcFd !== null) try { closeSync(srcFd) } catch {}
        if (dstFd !== null) try { closeSync(dstFd) } catch {}
      }
    }
    const wfSymlinkPost = hasSymlinkInChain(workflowPath, projectRoot)
    if (wfSymlinkPost) {
      throw new Error(`refusing workflow write through symlink: ${wfSymlinkPost}`)
    }
    let wfFd = null
    try {
      const payload = Buffer.from(`${JSON.stringify(workflowObj, null, 2)}\n`, 'utf8')
      wfFd = openSync(
        workflowPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0),
        0o644,
      )
      writeSync(wfFd, payload, 0, payload.length)
    } finally {
      if (wfFd !== null) try { closeSync(wfFd) } catch {}
    }
  }

  return {
    ok: true,
    action,
    dryRun,
    workflowPath,
    backupPath,
    hasTeamGraph,
    needsConfig,
    reviewGateHint,
    notes,
    workflow: workflowObj,
  }
}
