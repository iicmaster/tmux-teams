#!/usr/bin/env node
// dashboard.mjs — Live offline-first dashboard for tmux-teams projects.
//
// Shows live workflow/task run state, workflow inventory, and configured/installed
// subagents (Persona + Skills + Scripts) across all 5 harnesses. Zero external
// runtime dependencies: Node 20+ built-ins only.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import {
  chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { KANIT_FONT_CSS } from '../assets/kanit/kanit-embedded.mjs'
import { SHADCN_HTML_CSS } from '../assets/shadcn-html/shadcn-embedded.mjs'
import {
  readAgentRunLedger,
  summarizeAgentRuns,
} from './agent-loop-runner.mjs'
import {
  AGENT_WORKFLOW_FILE,
  readAgentWorkflow,
  resolveProjectWorkflowMode,
} from './agent-workflow.mjs'
import { WORKFLOW_GRAPH_FILE } from './workflow-graph.mjs'

const SELF_SCRIPT = fileURLToPath(import.meta.url)
const HERE = dirname(SELF_SCRIPT)
const ROSTER_PATH = join(HERE, '..', '..', '..', 'templates', 'agents', 'bmad-roster.json')

export const DASHBOARD_SCHEMA = 'tmux-teams.dashboard'
export const DASHBOARD_VERSION = 1
export const DASHBOARD_HTML_FILE = 'dashboard.html'
export const DASHBOARD_STATE_FILE = 'dashboard.json'
export const DASHBOARD_REGISTRY_SCHEMA = 'tmux-teams.dashboard.registry'
export const DASHBOARD_REGISTRY_FILE = 'dashboard-registry.json'

const MANAGED_MARKER_RE = /managed-by:\s*tmux-teams-setup;\s*template_version:\s*([^;\s]+);/

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function loadRosterMap(rosterPath = ROSTER_PATH) {
  const byId = new Map()
  const byAgySlug = new Map()
  try {
    const parsed = JSON.parse(readFileSync(rosterPath, 'utf8'))
    for (const agent of parsed?.agents ?? []) {
      byId.set(agent.id, agent)
      if (agent.agy_slug) byAgySlug.set(agent.agy_slug, agent)
    }
  } catch {
    // Missing or unreadable roster returns empty maps
  }
  return { byId, byAgySlug }
}

function parseSimpleMetaFromSubagentFile(content, format) {
  const text = String(content ?? '').replace(/\r\n/g, '\n')
  const markerMatch = text.match(MANAGED_MARKER_RE)
  const managed = Boolean(markerMatch)
  const templateVersion = markerMatch ? Number(markerMatch[1]) || markerMatch[1] : null
  let description = null
  if (format === 'toml') {
    const descMatch = text.match(/^description\s*=\s*("(?:\\.|[^"])*")/m)
    if (descMatch) {
      try { description = JSON.parse(descMatch[1]) } catch { description = null }
    }
  } else {
    const fmMatch = text.match(/^---\n([\s\S]*?)\n---/)
    if (fmMatch) {
      const descLine = fmMatch[1].match(/^description:\s*(.+)$/m)
      if (descLine) {
        const raw = descLine[1].trim()
        try { description = raw.startsWith('"') ? JSON.parse(raw) : raw.replace(/^['"]|['"]$/g, '') } catch { description = raw }
      }
    }
  }
  return { managed, templateVersion, description }
}

function listFilesMatching(dir, ext) {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(ext))
      .map((e) => join(dir, e.name))
      .sort()
  } catch {
    return []
  }
}

export function scanInstalledSubagents(projectRoot, { rosterPath = ROSTER_PATH } = {}) {
  const repo = resolve(projectRoot)
  const { byId, byAgySlug } = loadRosterMap(rosterPath)
  const merged = new Map()
  let totalFiles = 0
  const harnessesSet = new Set()

  const recordEntry = ({ id, harness, filePath, content, format }) => {
    totalFiles += 1
    harnessesSet.add(harness)
    const rosterEntry = byId.get(id) ?? byAgySlug.get(id) ?? null
    const canonicalId = rosterEntry?.id ?? id
    const meta = parseSimpleMetaFromSubagentFile(content, format)

    if (!merged.has(canonicalId)) {
      merged.set(canonicalId, {
        id: canonicalId,
        name: rosterEntry?.name ?? canonicalId,
        title: rosterEntry?.title ?? canonicalId,
        description: rosterEntry?.description ?? meta.description ?? '',
        capability: rosterEntry?.capability ?? 'unknown',
        roster_tier: rosterEntry?.roster_tier ?? 'custom',
        skills: Array.isArray(rosterEntry?.skills) ? [...rosterEntry.skills] : [],
        scripts: Array.isArray(rosterEntry?.scripts) ? rosterEntry.scripts.map((s) => ({ ...s })) : [],
        harnesses: [],
        files: [],
      })
    }
    const entry = merged.get(canonicalId)
    if (!entry.harnesses.includes(harness)) entry.harnesses.push(harness)
    entry.files.push({
      harness,
      path: filePath,
      managed: meta.managed,
      template_version: meta.templateVersion,
    })
  }

  for (const [harness, dir, ext, fmt] of [
    ['claude', join(repo, '.claude', 'agents'), '.md', 'markdown'],
    ['zcode', join(repo, '.zcode', 'agents'), '.md', 'markdown'],
    ['codex', join(repo, '.codex', 'agents'), '.toml', 'toml'],
    ['opencode', join(repo, '.opencode', 'agents'), '.md', 'markdown'],
  ]) {
    for (const filePath of listFilesMatching(dir, ext)) {
      const id = basename(filePath, ext)
      let content = ''
      try { content = readFileSync(filePath, 'utf8') } catch { content = '' }
      recordEntry({ id, harness, filePath, content, format: fmt })
    }
  }

  const agySkillsDir = join(repo, '.agents', 'skills')
  if (existsSync(agySkillsDir)) {
    try {
      const dirs = readdirSync(agySkillsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
      for (const dirName of dirs) {
        const skillMd = join(agySkillsDir, dirName, 'SKILL.md')
        if (!existsSync(skillMd)) continue
        let content = ''
        try { content = readFileSync(skillMd, 'utf8') } catch { content = '' }
        const isPersonaSkill = dirName.startsWith('bmad-agent-')
          || byAgySlug.has(dirName)
          || MANAGED_MARKER_RE.test(content)
          || /Skill-Based Persona/i.test(content)
        if (!isPersonaSkill) continue
        recordEntry({ id: dirName, harness: 'agy', filePath: skillMd, content, format: 'markdown' })
      }
    } catch {
      // ignore unreadable .agents/skills
    }
  }

  const subagents = [...merged.values()].sort((a, b) => a.id.localeCompare(b.id))
  return {
    subagents,
    unique_count: subagents.length,
    file_count: totalFiles,
    harnesses: [...harnessesSet].sort(),
  }
}

export function analyzeWorkflowGraph({ entry, nodes = [], edges = [] } = {}) {
  const nodeMap = new Map((nodes ?? []).map((n) => [n.id, n]))
  const isBlockedTerminal = (nodeId) => {
    const n = nodeMap.get(nodeId)
    return Boolean(n && n.type === 'terminal' && (n.status === 'blocked' || n.id === 'halted'))
  }

  const normalizedEdges = (edges ?? []).map((e, idx) => ({
    index: idx,
    from: e.from,
    to: e.to,
    when: e.when ?? '',
    max_revisits: Number.isInteger(e.max_revisits) ? e.max_revisits : null,
    is_halted_exit: isBlockedTerminal(e.to),
    is_loop: false,
  }))

  const outgoing = new Map()
  for (const edge of normalizedEdges) {
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, [])
    outgoing.get(edge.from).push(edge)
  }
  // Prefer forward edges (without max_revisits and not targeting blocked terminals)
  // before bounded back-edges so the DFS spanning tree follows the forward spine.
  for (const list of outgoing.values()) {
    list.sort((a, b) => {
      const score = (x) => (x.max_revisits !== null ? 2 : 0) + (x.is_halted_exit ? 1 : 0)
      return score(a) - score(b) || a.index - b.index
    })
  }

  const state = new Map() // undefined = unvisited, 1 = visiting (on stack), 2 = done
  const loopIndices = new Set()
  function dfs(u) {
    state.set(u, 1)
    for (const edge of outgoing.get(u) ?? []) {
      const vState = state.get(edge.to)
      if (vState === 1) {
        loopIndices.add(edge.index)
      } else if (!vState) {
        dfs(edge.to)
      }
    }
    state.set(u, 2)
  }

  if (entry && nodeMap.has(entry)) dfs(entry)
  for (const n of nodes ?? []) {
    if (!state.get(n.id)) dfs(n.id)
  }

  const analyzedEdges = normalizedEdges.map(({ index, ...rest }) => ({
    ...rest,
    is_loop: loopIndices.has(index),
  }))
  const loopCount = analyzedEdges.filter((e) => e.is_loop).length
  const hasLoops = loopCount > 0

  return {
    has_loops: hasLoops,
    loop_count: loopCount,
    topology: hasLoops ? 'loopable' : 'dag',
    edges: analyzedEdges,
  }
}

export function computeProjectKey(projectRoot) {
  const canon = canonicalPath(projectRoot)
  const slug = basename(canon)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'project'
  const hash = createHash('sha256').update(canon, 'utf8').digest('hex').slice(0, 8)
  return `${slug}-${hash}`
}

export function resolveRegistryPath(env = process.env) {
  const raw = env?.TMUX_TEAMS_DASHBOARD_REGISTRY
  if (raw === '0' || raw === 'off' || raw === 'none') return null
  if (typeof raw === 'string' && raw.trim()) return resolve(raw.trim())
  if (env?.NODE_TEST_CONTEXT) return null
  return join(homedir(), '.tmux-teams', DASHBOARD_REGISTRY_FILE)
}

export function resolvePrimaryProjectRoot(projectRoot) {
  const repo = resolve(projectRoot)
  let raw = ''
  try {
    raw = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return repo
  }
  const firstLine = String(raw || '').split(/\r?\n/).find((l) => l.startsWith('worktree '))
  if (!firstLine) return repo
  const mainRoot = firstLine.slice('worktree '.length).trim()
  if (!mainRoot || canonicalPath(mainRoot) === canonicalPath(repo)) return repo
  if (existsSync(join(mainRoot, '.tmux-teams'))) {
    return resolve(mainRoot)
  }
  return repo
}

export function readDashboardRegistry({ registryPath, env = process.env } = {}) {
  const empty = { schema: DASHBOARD_REGISTRY_SCHEMA, version: 1, projects: {} }
  const target = registryPath !== undefined ? (registryPath ? resolve(registryPath) : null) : resolveRegistryPath(env)
  if (!target || !existsSync(target)) return empty
  try {
    if (lstatSync(target).isSymbolicLink()) return empty
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || typeof parsed.projects !== 'object' || Array.isArray(parsed.projects)) {
      return empty
    }
    return {
      schema: DASHBOARD_REGISTRY_SCHEMA,
      version: 1,
      projects: { ...parsed.projects },
    }
  } catch {
    return empty
  }
}

function isStaleLockContent(raw, statObj) {
  let owner = null
  try { owner = JSON.parse(raw) } catch {}
  if (Number.isInteger(owner?.pid) && owner.pid > 0) {
    return !pidAlive(owner.pid)
  }
  return (Date.now() - statObj.mtimeMs) > 5000
}

function acquireRegistryLock(lockPath) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0)
  const reclaimPath = `${lockPath}.reclaim`
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const fd = openSync(lockPath, flags, 0o600)
      let lockIdentity
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
        const st = fstatSync(fd)
        lockIdentity = { held: true, dev: st.dev, ino: st.ino }
      } finally {
        closeSync(fd)
      }
      return lockIdentity
    } catch (err) {
      if (err?.code === 'ELOOP') return null
      if (err?.code !== 'EEXIST') throw err
      let staleStat
      let staleRaw
      try {
        staleStat = lstatSync(lockPath)
        if (staleStat.isSymbolicLink()) return null
        staleRaw = readFileSync(lockPath, 'utf8')
      } catch (inspectErr) {
        if (inspectErr?.code === 'ENOENT') continue
        return null
      }
      if (isStaleLockContent(staleRaw, staleStat)) {
        let rfd = null
        let reclaimIdentity = null
        try {
          rfd = openSync(reclaimPath, flags, 0o600)
          try {
            writeSync(rfd, JSON.stringify({ pid: process.pid, at: Date.now() }))
            const rSt = fstatSync(rfd)
            reclaimIdentity = { dev: rSt.dev, ino: rSt.ino }
          } finally {
            closeSync(rfd)
            rfd = null
          }
          try {
            const curStat = lstatSync(lockPath)
            const curRaw = readFileSync(lockPath, 'utf8')
            if (
              !curStat.isSymbolicLink()
              && curStat.dev === staleStat.dev
              && curStat.ino === staleStat.ino
              && curRaw === staleRaw
            ) {
              unlinkSync(lockPath)
            }
          } catch {}
          continue
        } catch (reclaimErr) {
          if (reclaimErr?.code === 'EEXIST') {
            try {
              const rCur = lstatSync(reclaimPath)
              if (!rCur.isSymbolicLink()) {
                const rRaw = readFileSync(reclaimPath, 'utf8')
                if (isStaleLockContent(rRaw, rCur)) {
                  const rAgain = lstatSync(reclaimPath)
                  if (rAgain.dev === rCur.dev && rAgain.ino === rCur.ino) {
                    unlinkSync(reclaimPath)
                  }
                }
              }
            } catch {}
          }
        } finally {
          if (rfd !== null) try { closeSync(rfd) } catch {}
          if (reclaimIdentity) {
            try {
              const rEnd = lstatSync(reclaimPath)
              if (!rEnd.isSymbolicLink() && rEnd.dev === reclaimIdentity.dev && rEnd.ino === reclaimIdentity.ino) {
                unlinkSync(reclaimPath)
              }
            } catch {}
          }
        }
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  return null
}

export function registerDashboardProject(projectRoot, meta = {}, { registryPath, env = process.env } = {}) {
  const target = registryPath !== undefined ? (registryPath ? resolve(registryPath) : null) : resolveRegistryPath(env)
  if (!target) return null
  let lock = null
  const lockPath = `${target}.lock`
  try {
    const parent = dirname(target)
    try {
      if (lstatSync(parent).isSymbolicLink()) return null
    } catch {}
    const parentExisted = existsSync(parent)
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    if (lstatSync(parent).isSymbolicLink()) return null
    if (!parentExisted || basename(parent) === '.tmux-teams') {
      try {
        chmodSync(parent, 0o700)
      } catch {}
    }
    try {
      if (lstatSync(target).isSymbolicLink()) return null
    } catch {}

    lock = acquireRegistryLock(lockPath)
    if (!lock?.held) return null
    try {
      if (lstatSync(target).isSymbolicLink()) return null
    } catch {}

    const current = readDashboardRegistry({ registryPath: target, env })
    const canon = canonicalPath(projectRoot)
    const projectKey = computeProjectKey(canon)
    const existing = current.projects[projectKey] || null
    const clearServer = Boolean(meta?.clearServer)
    const entry = {
      project_key: projectKey,
      project_id: meta.project_id || existing?.project_id || basename(canon) || 'project',
      project_root: canon,
      url: clearServer ? null : (meta.url ?? existing?.url ?? null),
      port: clearServer ? null : (meta.port ?? existing?.port ?? null),
      pid: clearServer ? null : (meta.pid ?? existing?.pid ?? null),
      updated_at: new Date().toISOString(),
    }
    const next = {
      schema: DASHBOARD_REGISTRY_SCHEMA,
      version: 1,
      projects: {
        ...current.projects,
        [projectKey]: entry,
      },
    }
    const tmp = `${target}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
    const tmpFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0)
    const payload = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8')
    let tmpFd = null
    try {
      tmpFd = openSync(tmp, tmpFlags, 0o600)
      writeSync(tmpFd, payload, 0, payload.length)
      closeSync(tmpFd)
      tmpFd = null
      try {
        chmodSync(tmp, 0o600)
      } catch {}
      renameSync(tmp, target)
    } finally {
      if (tmpFd !== null) try { closeSync(tmpFd) } catch {}
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
    }
    return entry
  } catch {
    return null
  } finally {
    if (lock?.held) {
      try {
        const endStat = lstatSync(lockPath)
        if (!endStat.isSymbolicLink() && endStat.dev === lock.dev && endStat.ino === lock.ino) {
          unlinkSync(lockPath)
        }
      } catch {}
    }
  }
}

export function listRegisteredProjects({ currentProjectRoot = null, registryPath, env = process.env } = {}) {
  const reg = readDashboardRegistry({ registryPath, env })
  const currentCanon = currentProjectRoot ? canonicalPath(currentProjectRoot) : null
  const currentKey = currentCanon ? computeProjectKey(currentCanon) : null
  const map = new Map()

  for (const [key, entry] of Object.entries(reg.projects || {})) {
    if (!entry?.project_root || !existsSync(entry.project_root)) continue
    const canon = canonicalPath(entry.project_root)
    const projectKey = entry.project_key || computeProjectKey(canon)
    if (key !== projectKey && map.has(projectKey)) continue
    const alive = Boolean(
      Number.isInteger(entry.pid)
      && pidAlive(entry.pid)
      && parseLoopbackDashboardUrl(entry.url, entry.port ?? null),
    )
    map.set(projectKey, {
      project_key: projectKey,
      project_id: entry.project_id || basename(canon) || 'project',
      project_root: canon,
      url: alive ? entry.url : null,
      port: alive ? entry.port : null,
      pid: alive ? entry.pid : null,
      server_alive: alive,
      is_current: currentKey === projectKey,
    })
  }

  if (currentCanon && currentKey && !map.has(currentKey)) {
    map.set(currentKey, {
      project_key: currentKey,
      project_id: basename(currentCanon) || 'project',
      project_root: currentCanon,
      url: null,
      port: null,
      pid: null,
      server_alive: false,
      is_current: true,
    })
  }

  return [...map.values()].sort((a, b) => {
    if (a.is_current !== b.is_current) return a.is_current ? -1 : 1
    const idCmp = String(a.project_id).localeCompare(String(b.project_id))
    return idCmp !== 0 ? idCmp : String(a.project_key).localeCompare(String(b.project_key))
  })
}

export function discoverProjectWorktrees(projectRoot) {
  const repo = resolve(projectRoot)
  const primaryCanonical = canonicalPath(repo)
  const entries = [{ root: repo, canonical: primaryCanonical, branch: null, is_primary: true }]
  const seen = new Set([primaryCanonical])

  let raw = ''
  try {
    raw = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return entries
  }

  const blocks = String(raw || '').split(/\r?\n\r?\n/)
  for (const block of blocks) {
    if (!block.trim()) continue
    let wtPath = null
    let rawBranch = null
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim()
      else if (line.startsWith('branch ')) rawBranch = line.slice('branch '.length).trim()
    }
    if (!wtPath || !existsSync(wtPath)) continue
    const normalizedPath = wtPath.replace(/\\/g, '/')
    if (
      normalizedPath.includes('/.tmux-teams/worktrees/')
      || (rawBranch && rawBranch.startsWith('refs/heads/tmux-teams/'))
    ) {
      continue
    }
    const branch = rawBranch
      ? (rawBranch.startsWith('refs/heads/') ? rawBranch.slice('refs/heads/'.length) : rawBranch)
      : null
    const canon = canonicalPath(wtPath)
    if (canon === primaryCanonical) {
      if (!entries[0].branch && branch) entries[0].branch = branch
      continue
    }
    if (seen.has(canon)) continue
    seen.add(canon)
    entries.push({ root: wtPath, canonical: canon, branch, is_primary: false })
  }
  return entries
}

export function collectDashboardState(projectRoot, { rosterPath = ROSTER_PATH, registryPath, env = process.env } = {}) {
  const repo = resolve(projectRoot)
  const worktrees = discoverProjectWorktrees(repo)
  const modeInfo = resolveProjectWorkflowMode(repo)
  const agentWorkflowPath = join(repo, '.tmux-teams', AGENT_WORKFLOW_FILE)
  const wfRes = existsSync(agentWorkflowPath) ? readAgentWorkflow(repo) : null

  const workflows = []
  let configuredAgents = {}
  let projectId = basename(repo) || 'project'

  if (wfRes?.ok && wfRes.value) {
    const wf = wfRes.value
    projectId = wf.project_id || projectId
    configuredAgents = wf.agents ?? {}
    for (const [id, def] of Object.entries(wf.workflows ?? {})) {
      const nodes = Object.entries(def.nodes ?? {}).map(([nodeId, nodeDef]) => ({
        id: nodeId,
        type: nodeDef.type,
        status: nodeDef.status ?? null,
        agent: nodeDef.agent ?? null,
        kind: nodeDef.kind ?? null,
        command: nodeDef.command ?? null,
      }))
      const analysis = analyzeWorkflowGraph({
        entry: def.entry,
        nodes,
        edges: def.edges ?? [],
      })
      const boundedEdges = analysis.edges
        .filter((e) => e.max_revisits !== null || e.is_loop)
        .map((e) => `${e.from} --(${e.when}${e.max_revisits !== null ? `, max=${e.max_revisits}` : ''})--> ${e.to}`)
      workflows.push({
        id,
        mode: 'agent',
        entry: def.entry,
        worktree_policy: def.worktree_policy ?? 'shared',
        node_count: nodes.length,
        edge_count: analysis.edges.length,
        has_loops: analysis.has_loops,
        loop_count: analysis.loop_count,
        topology: analysis.topology,
        nodes,
        edges: analysis.edges,
        bounded_cycles: boundedEdges,
      })
    }
  }

  let teamGraphPresent = false
  const teamGraphPath = join(repo, '.tmux-teams', WORKFLOW_GRAPH_FILE)
  if (existsSync(teamGraphPath)) {
    teamGraphPresent = true
    try {
      const graph = JSON.parse(readFileSync(teamGraphPath, 'utf8'))
      if (graph?.routes && typeof graph.routes === 'object') {
        for (const [routeId, teams] of Object.entries(graph.routes)) {
          const teamList = Array.isArray(teams) ? teams : []
          const nodes = teamList.map((t) => ({ id: t, type: 'team', status: null, agent: null }))
          const rawEdges = teamList.slice(0, -1).map((from, i) => ({
            from,
            to: teamList[i + 1],
            when: 'next',
          }))
          const analysis = analyzeWorkflowGraph({
            entry: teamList[0] ?? null,
            nodes,
            edges: rawEdges,
          })
          workflows.push({
            id: `team:${routeId}`,
            mode: 'team',
            entry: teamList[0] ?? 'unknown',
            worktree_policy: 'team',
            node_count: nodes.length,
            edge_count: analysis.edges.length,
            has_loops: analysis.has_loops,
            loop_count: analysis.loop_count,
            topology: analysis.topology,
            nodes,
            edges: analysis.edges,
            bounded_cycles: [],
          })
        }
      }
    } catch {
      // Ignore malformed legacy graph when summarizing
    }
  }

  const installed = scanInstalledSubagents(repo, { rosterPath })
  const runs = []
  const seenTokenIds = new Set()
  for (const wt of worktrees) {
    const rawRuns = summarizeAgentRuns(wt.root)
    for (const summary of rawRuns) {
      if (seenTokenIds.has(summary.token_id)) continue
      seenTokenIds.add(summary.token_id)
      const ledger = readAgentRunLedger(wt.root, summary.token_id)
      const events = Array.isArray(ledger?.events) ? ledger.events : []
      const first = events[0] ?? null
      const latest = events[events.length - 1] ?? null
      const receipts = events.filter((e) => e.receipt_identity).map((e) => ({
        hop_index: e.hop_index,
        node_id: e.node_id,
        receipt_identity: e.receipt_identity,
      }))
      const recentHops = events
        .filter((e) => e.event === 'hop_completed' || e.event === 'waiting_human' || e.event === 'blocked' || e.event === 'completed')
        .slice(-5)
        .map((e) => ({
          hop_index: e.hop_index,
          node_id: e.node_id,
          event: e.event,
          verdict: e.verdict,
          verdict_source: e.verdict_source,
          receipt_identity: e.receipt_identity,
          summary: e.summary,
        }))
      const specEvent = [...events].reverse().find((e) => e.spec_path || e.spec_hash) ?? null
      runs.push({
        ...summary,
        prompt: first?.prompt ?? null,
        spec_path: specEvent?.spec_path ?? null,
        spec_hash: specEvent?.spec_hash ?? null,
        started_at: first?.at ?? null,
        updated_at: latest?.at ?? null,
        latest_receipt: receipts.length > 0 ? receipts[receipts.length - 1].receipt_identity : null,
        recent_hops: recentHops,
        worktree_root: wt.root,
        worktree_name: wt.is_primary ? null : basename(wt.root),
        worktree_branch: wt.branch,
      })
    }
  }
  runs.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))

  const claimedPaths = new Set()
  const claimedHashes = new Set()
  for (const r of runs) {
    if (r.spec_path) claimedPaths.add(r.spec_path.replace(/\\/g, '/'))
    if (r.spec_hash) claimedHashes.add(r.spec_hash)
  }
  const queuedSpecs = []
  const seenSpecHashes = new Set()
  const seenSpecKeys = new Set()
  for (const wt of worktrees) {
    const wtSpecs = scanQueuedSpecs(wt.root, { claimedPaths, claimedHashes })
    for (const spec of wtSpecs) {
      const specKey = `${wt.canonical}:${spec.spec_path}`
      if (seenSpecHashes.has(spec.spec_hash) || seenSpecKeys.has(specKey)) continue
      seenSpecHashes.add(spec.spec_hash)
      seenSpecKeys.add(specKey)
      queuedSpecs.push({
        ...spec,
        worktree_root: wt.root,
        worktree_name: wt.is_primary ? null : basename(wt.root),
        worktree_branch: wt.branch,
      })
    }
  }
  queuedSpecs.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))
  const kanban = {
    todo: queuedSpecs.filter((s) => s.declared_status === 'todo'),
    doing: runs.filter((r) => r.status === 'running' || r.status === 'waiting_human' || r.status === 'blocked'),
    done: runs.filter((r) => r.status === 'completed'),
  }

  const counts = {
    workflows: workflows.length,
    loopable_workflows: workflows.filter((w) => w.has_loops).length,
    dag_workflows: workflows.filter((w) => !w.has_loops).length,
    agent_workflows: workflows.filter((w) => w.mode === 'agent').length,
    team_routes: workflows.filter((w) => w.mode === 'team').length,
    unique_subagents: installed.unique_count,
    subagent_files: installed.file_count,
    harnesses: installed.harnesses,
    configured_agents: Object.keys(configuredAgents).length,
    runs_total: runs.length,
    runs_running: runs.filter((r) => r.status === 'running').length,
    runs_waiting_human: runs.filter((r) => r.status === 'waiting_human').length,
    runs_completed: runs.filter((r) => r.status === 'completed').length,
    runs_blocked: runs.filter((r) => r.status === 'blocked').length,
    tasks_todo: kanban.todo.length,
    tasks_doing: kanban.doing.length,
    tasks_done: kanban.done.length,
    tasks_total: kanban.todo.length + kanban.doing.length + kanban.done.length,
  }

  const siblingPages = ['pulse.html', 'graph.html', 'kanban.html']
    .filter((f) => existsSync(join(repo, '.tmux-teams', f)))

  return {
    schema: DASHBOARD_SCHEMA,
    version: DASHBOARD_VERSION,
    project_key: computeProjectKey(repo),
    project_id: projectId,
    project_root: repo,
    mode: modeInfo.mode,
    workflow_error: wfRes && !wfRes.ok ? wfRes.reason : null,
    team_graph_present: teamGraphPresent,
    updated_at: new Date().toISOString(),
    counts,
    workflows,
    configured_agents: configuredAgents,
    subagents: installed.subagents,
    worktrees: worktrees.map((w) => ({
      root: w.root,
      name: basename(w.root),
      branch: w.branch,
      is_primary: w.is_primary,
    })),
    projects: listRegisteredProjects({ currentProjectRoot: repo, registryPath, env }),
    runs,
    kanban,
    sibling_pages: siblingPages,
  }
}

function scanQueuedSpecs(repo, { claimedPaths = new Set(), claimedHashes = new Set() } = {}) {
  const specsDir = join(repo, 'docs', 'specs')
  if (!existsSync(specsDir)) return []
  const found = []
  const walk = (dir) => {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        found.push(full)
      }
    }
  }
  walk(specsDir)

  const queued = []
  for (const absPath of found.sort()) {
    const relPath = relative(repo, absPath).replace(/\\/g, '/')
    if (claimedPaths.has(relPath)) continue
    let raw = ''
    let mtimeIso = null
    try {
      raw = readFileSync(absPath, 'utf8')
      mtimeIso = statSync(absPath).mtime.toISOString()
    } catch {
      continue
    }
    const specHash = `sha256:${createHash('sha256').update(raw, 'utf8').digest('hex')}`
    if (claimedHashes.has(specHash)) continue
    const headingMatch = raw.match(/^#\s+(.+)$/m)
    const wfMatch = raw.match(/^-\s*workflow:\s*([A-Za-z0-9_.:-]+)\s*$/m)
    const statusMatch = raw.match(/^-\s*status:\s*([A-Za-z0-9_.:-]+)\s*$/m)
    queued.push({
      spec_path: relPath,
      spec_hash: specHash,
      title: headingMatch ? headingMatch[1].replace(/^Spec:\s*/i, '').trim() : basename(absPath, '.md'),
      workflow_hint: wfMatch ? wfMatch[1] : 'party-auto',
      declared_status: statusMatch ? statusMatch[1] : 'todo',
      updated_at: mtimeIso,
    })
  }
  return queued.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))
}

export function renderWorkflowDiagramSvg(workflow, { activeNodeId = null } = {}) {
  const esc = (v) => String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')

  const wfId = String(workflow?.id ?? 'workflow')
  const uid = wfId.replace(/[^A-Za-z0-9_-]/g, '_') || 'wf'
  const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : []
  const edges = Array.isArray(workflow?.edges) ? workflow.edges : []
  if (nodes.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 72" width="360" height="72" data-workflow-id="${esc(wfId)}" data-topology="dag" data-has-loops="false" data-loop-count="0"><text x="16" y="40" fill="#94a3b8" font-size="12">No nodes defined</text></svg>`
  }

  const nodeMap = new Map(nodes.map((n) => [n.id, n]))
  const isBlockedNode = (n) => Boolean(n && n.type === 'terminal' && (n.status === 'blocked' || n.id === 'halted'))
  const forwardNodes = nodes.filter((n) => !isBlockedNode(n))
  const haltedNodes = nodes.filter((n) => isBlockedNode(n))

  const forwardEdges = edges.filter((e) => !e.is_loop && !e.is_halted_exit)
  const loopEdges = edges.filter((e) => e.is_loop)
  const haltedEdges = edges.filter((e) => e.is_halted_exit)

  // Longest-path column assignment over forward DAG
  const col = new Map()
  const inDeg = new Map(forwardNodes.map((n) => [n.id, 0]))
  const fwdOut = new Map(forwardNodes.map((n) => [n.id, []]))
  for (const e of forwardEdges) {
    if (!inDeg.has(e.from) || !inDeg.has(e.to)) continue
    fwdOut.get(e.from).push(e.to)
    inDeg.set(e.to, inDeg.get(e.to) + 1)
  }
  const queue = []
  if (workflow?.entry && inDeg.has(workflow.entry) && inDeg.get(workflow.entry) === 0) {
    queue.push(workflow.entry)
    col.set(workflow.entry, 0)
  }
  for (const n of forwardNodes) {
    if (inDeg.get(n.id) === 0 && !col.has(n.id)) {
      queue.push(n.id)
      col.set(n.id, 0)
    }
  }
  let head = 0
  while (head < queue.length) {
    const u = queue[head++]
    const uCol = col.get(u) ?? 0
    for (const v of fwdOut.get(u) ?? []) {
      const nextCol = uCol + 1
      if ((col.get(v) ?? -1) < nextCol) col.set(v, nextCol)
      inDeg.set(v, inDeg.get(v) - 1)
      if (inDeg.get(v) === 0) queue.push(v)
    }
  }
  let fallbackCol = 0
  for (const n of forwardNodes) {
    if (!col.has(n.id)) col.set(n.id, fallbackCol++)
  }

  // Group forward nodes sharing the same column cleanly without overlap
  const byCol = new Map()
  let maxCol = 0
  for (const n of forwardNodes) {
    const c = col.get(n.id) ?? 0
    if (c > maxCol) maxCol = c
    if (!byCol.has(c)) byCol.set(c, [])
    byCol.get(c).push(n)
  }
  let maxRowCount = 1
  for (const list of byCol.values()) {
    if (list.length > maxRowCount) maxRowCount = list.length
  }

  const nodeW = 136
  const nodeH = 54
  const colStep = 186
  const rowStep = 78
  const padX = 28

  const sortedLoops = [...loopEdges].sort((a, b) => {
    const spanA = Math.abs((col.get(a.from) ?? 0) - (col.get(a.to) ?? 0))
    const spanB = Math.abs((col.get(b.from) ?? 0) - (col.get(b.to) ?? 0))
    return spanA - spanB
  })

  const skipEdges = forwardEdges.filter((e) => {
    const cf = col.get(e.from) ?? 0
    const ct = col.get(e.to) ?? 0
    return Math.abs(ct - cf) > 1
  })

  const topReserve = Math.max(32, sortedLoops.length * 32 + 24)
  const row0Y = topReserve
  const spineBottom = row0Y + (maxRowCount - 1) * rowStep + nodeH
  const skipReserve = skipEdges.length > 0 ? 44 + (skipEdges.length - 1) * 26 : 16
  const haltedLabelRowY = spineBottom + 20
  const haltedBoxY = haltedEdges.length > 0
    ? Math.max(spineBottom + skipReserve + 46, haltedLabelRowY + 46)
    : spineBottom + 16
  const hasHaltedRow = haltedNodes.length > 0
  const svgW = Math.max(360, padX * 2 + maxCol * colStep + nodeW)
  const svgH = (hasHaltedRow ? haltedBoxY + nodeH + 34 : spineBottom + skipReserve + 28)

  const pos = new Map()
  for (const [c, list] of byCol.entries()) {
    list.forEach((n, rIdx) => {
      pos.set(n.id, {
        x: padX + c * colStep,
        y: row0Y + rIdx * rowStep,
        col: c,
        row: rIdx,
      })
    })
  }
  haltedNodes.forEach((n, idx) => {
    const center = svgW / 2 - (haltedNodes.length * nodeW + (haltedNodes.length - 1) * 28) / 2
    pos.set(n.id, {
      x: Math.max(padX, center + idx * (nodeW + 28)),
      y: haltedBoxY,
      col: -1,
      row: maxRowCount,
    })
  })

  const typeStyle = (n) => {
    if (n.type === 'terminal' && n.status === 'blocked') return { fill: '#2c121b', stroke: '#f87171', badge: '#fca5a5', label: 'blocked terminal' }
    if (n.type === 'terminal') return { fill: '#0d2b22', stroke: '#34d399', badge: '#6ee7b7', label: 'completed' }
    if (n.type === 'human_gate') return { fill: '#2b200e', stroke: '#fbbf24', badge: '#fde68a', label: 'human_gate' }
    if (n.type === 'review_gate') return { fill: '#22183b', stroke: '#a78bfa', badge: '#ddd6fe', label: 'review_gate' }
    if (n.type === 'command') return { fill: '#102836', stroke: '#38bdf8', badge: '#7dd3fc', label: 'command' }
    if (n.type === 'gate') return { fill: '#1b2436', stroke: '#60a5fa', badge: '#93c5fd', label: 'gate' }
    if (n.type === 'agent') return { fill: '#162542', stroke: '#38bdf8', badge: '#bae6fd', label: `agent: ${n.agent || 'auto'}` }
    if (n.type === 'team') return { fill: '#102836', stroke: '#22d3ee', badge: '#a5f3fc', label: 'team' }
    return { fill: '#18223d', stroke: '#64748b', badge: '#cbd5e1', label: n.type || 'node' }
  }

  const labelPill = (x, y, text, color, bg = '#0f172a', borderColor = color) => {
    const t = String(text ?? '')
    const w = Math.max(36, Math.min(168, t.length * 6.4 + 12))
    const clipped = t.length > 25 ? `${t.slice(0, 23)}…` : t
    return `<g><rect x="${(x - w / 2).toFixed(1)}" y="${(y - 9).toFixed(1)}" width="${w.toFixed(1)}" height="18" rx="9" fill="${bg}" stroke="${borderColor}" stroke-width="1" opacity="0.96"/><text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="middle" fill="${color}" font-size="10" font-weight="500">${esc(clipped)}</text></g>`
  }

  const defs = `<defs>
    <marker id="arr-fwd-${uid}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#64748b"/></marker>
    <marker id="arr-skip-${uid}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#38bdf8"/></marker>
    <marker id="arr-loop-${uid}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#fbbf24"/></marker>
    <marker id="arr-halt-${uid}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#f87171"/></marker>
  </defs>`

  const edgeParts = []
  let skipIdx = 0

  // 1. Halted exits (drawn underneath spine)
  const haltedGroupCount = new Map()
  for (const e of haltedEdges) {
    const pFrom = pos.get(e.from)
    const pTo = pos.get(e.to)
    if (!pFrom || !pTo) continue
    const idxForTarget = haltedGroupCount.get(e.to) ?? 0
    haltedGroupCount.set(e.to, idxForTarget + 1)
    const totalForTarget = haltedEdges.filter((x) => x.to === e.to).length
    const spread = totalForTarget > 1 ? ((idxForTarget / (totalForTarget - 1)) - 0.5) * 90 : 0
    const sx = pFrom.x + nodeW / 2
    const sy = pFrom.y + nodeH
    const tx = pTo.x + nodeW / 2 + spread
    const ty = pTo.y - 2
    const d = `M ${sx} ${sy} C ${sx} ${sy + 36}, ${tx} ${ty - 32}, ${tx} ${ty}`
    edgeParts.push(`<path data-edge-kind="halted" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${d}" fill="none" stroke="#f87171" stroke-opacity="0.55" stroke-width="1.4" marker-end="url(#arr-halt-${uid})"/>`)
    edgeParts.push(labelPill(sx, sy + 18, e.when, '#fca5a5', '#1f1117', 'rgba(248,113,113,0.45)'))
  }

  // 2. Forward edges (straight adjacent + skip arcs)
  for (const e of forwardEdges) {
    const pFrom = pos.get(e.from)
    const pTo = pos.get(e.to)
    if (!pFrom || !pTo) continue
    const colDiff = pTo.col - pFrom.col
    if (colDiff === 1 && pFrom.row === pTo.row) {
      const sx = pFrom.x + nodeW
      const sy = pFrom.y + nodeH / 2
      const tx = pTo.x - 2
      const ty = pTo.y + nodeH / 2
      edgeParts.push(`<path data-edge-kind="forward" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="M ${sx} ${sy} L ${tx} ${ty}" fill="none" stroke="#64748b" stroke-width="1.8" marker-end="url(#arr-fwd-${uid})"/>`)
      edgeParts.push(labelPill((sx + tx) / 2, sy - 14, e.when, '#cbd5e1', '#0b1122', '#475569'))
    } else if (colDiff > 1 || pFrom.row !== pTo.row) {
      const sx = pFrom.x + nodeW * 0.68
      const sy = pFrom.y + nodeH
      const tx = pTo.x + nodeW * 0.32
      const ty = pTo.y + nodeH + 2
      const arcY = spineBottom + 36 + skipIdx * 24
      skipIdx += 1
      const d = `M ${sx} ${sy} C ${sx} ${arcY}, ${tx} ${arcY}, ${tx} ${ty}`
      edgeParts.push(`<path data-edge-kind="skip" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${d}" fill="none" stroke="#38bdf8" stroke-width="1.8" marker-end="url(#arr-skip-${uid})"/>`)
      edgeParts.push(labelPill((sx + tx) / 2, arcY - 2, e.when, '#7dd3fc', '#0b1122', '#0284c7'))
    } else {
      // Same column fallback edge
      const sx = pFrom.x + nodeW / 2
      const sy = pFrom.y + nodeH
      const tx = pTo.x + nodeW / 2
      const ty = pTo.y - 2
      edgeParts.push(`<path data-edge-kind="forward" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="M ${sx} ${sy} L ${tx} ${ty}" fill="none" stroke="#64748b" stroke-width="1.6" marker-end="url(#arr-fwd-${uid})"/>`)
      edgeParts.push(labelPill(sx + 28, (sy + ty) / 2, e.when, '#cbd5e1', '#0b1122', '#475569'))
    }
  }

  // 3. Loop / back-edges arched cleanly above Row 0
  sortedLoops.forEach((e, idx) => {
    const pFrom = pos.get(e.from)
    const pTo = pos.get(e.to)
    if (!pFrom || !pTo) return
    const sx = pFrom.x + nodeW * 0.42
    const sy = pFrom.y
    const tx = pTo.x + nodeW * 0.58
    const ty = pTo.y - 2
    const apexY = Math.max(18, row0Y - 30 - idx * 30)
    const d = pFrom.x === pTo.x
      ? `M ${pFrom.x + nodeW * 0.72} ${sy} C ${pFrom.x + nodeW + 18} ${apexY}, ${pTo.x - 18} ${apexY}, ${pTo.x + nodeW * 0.28} ${ty}`
      : `M ${sx} ${sy} C ${sx} ${apexY}, ${tx} ${apexY}, ${tx} ${ty}`
    const lbl = e.max_revisits !== null ? `${e.when} · max ${e.max_revisits}` : `${e.when} · loop`
    edgeParts.push(`<path data-edge-kind="loop" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${d}" fill="none" stroke="#fbbf24" stroke-width="2" stroke-dasharray="5 4" marker-end="url(#arr-loop-${uid})"/>`)
    edgeParts.push(labelPill((sx + tx) / 2, apexY + 8, lbl, '#fde68a', '#21180a', '#d97706'))
  })

  // 4. Node boxes
  const nodeParts = nodes.map((n) => {
    const p = pos.get(n.id)
    if (!p) return ''
    const st = typeStyle(n)
    const isActive = activeNodeId && activeNodeId === n.id
    const isEntry = workflow?.entry === n.id
    const borderStroke = isActive ? '#34d399' : st.stroke
    const strokeW = isActive ? '2.6' : isEntry ? '2.2' : '1.5'
    const title = n.id.length > 17 ? `${n.id.slice(0, 16)}…` : n.id
    const sub = st.label.length > 20 ? `${st.label.slice(0, 19)}…` : st.label
    const entryTag = isEntry
      ? `<rect x="${p.x + 8}" y="${p.y - 8}" width="38" height="14" rx="7" fill="#0ea5e9"/><text x="${p.x + 27}" y="${p.y + 2}" text-anchor="middle" fill="#082f49" font-size="8.5" font-weight="700">ENTRY</text>`
      : ''
    const activeGlow = isActive
      ? `<rect x="${p.x - 3}" y="${p.y - 3}" width="${nodeW + 6}" height="${nodeH + 6}" rx="12" fill="none" stroke="#34d399" stroke-opacity="0.45" stroke-width="2"/>`
      : ''
    return `<g data-node-id="${esc(n.id)}">${activeGlow}<rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="10" fill="${st.fill}" stroke="${borderStroke}" stroke-width="${strokeW}"/>${entryTag}<text x="${p.x + nodeW / 2}" y="${p.y + 24}" text-anchor="middle" fill="#f1f5f9" font-size="11.5" font-weight="600">${esc(title)}</text><text x="${p.x + nodeW / 2}" y="${p.y + 41}" text-anchor="middle" fill="${st.badge}" font-size="9.5">${esc(sub)}</text></g>`
  })

  const hasLoops = sortedLoops.length > 0
  const legendItems = [
    `<line x1="0" y1="6" x2="22" y2="6" stroke="#64748b" stroke-width="2"/><text x="28" y="10" fill="#94a3b8" font-size="10">Forward edge</text>`,
  ]
  if (skipEdges.length > 0) {
    legendItems.push(`<line x1="112" y1="6" x2="134" y2="6" stroke="#38bdf8" stroke-width="2"/><text x="140" y="10" fill="#7dd3fc" font-size="10">Skip branch</text>`)
  }
  const loopOffset = skipEdges.length > 0 ? 222 : 112
  if (hasLoops) {
    legendItems.push(`<line x1="${loopOffset}" y1="6" x2="${loopOffset + 22}" y2="6" stroke="#fbbf24" stroke-width="2" stroke-dasharray="4 3"/><text x="${loopOffset + 28}" y="10" fill="#fde68a" font-size="10">Bounded loop (${sortedLoops.length})</text>`)
  } else {
    legendItems.push(`<circle cx="${loopOffset + 8}" cy="6" r="4" fill="#34d399"/><text x="${loopOffset + 18}" y="10" fill="#6ee7b7" font-size="10">Acyclic DAG (no loops)</text>`)
  }
  const legendY = svgH - 18
  const legend = `<g transform="translate(${padX},${legendY})">${legendItems.join('')}</g>`

  const topology = hasLoops ? 'loopable' : 'dag'
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" style="max-width:100%;height:auto;display:block" role="img" aria-label="${esc(wfId)} workflow diagram (${topology})" data-workflow-id="${esc(wfId)}" data-topology="${topology}" data-has-loops="${hasLoops}" data-loop-count="${sortedLoops.length}">${defs}${edgeParts.join('')}${nodeParts.join('')}${legend}</svg>`
}

export function renderDashboardHtml(state) {
  const serializedState = JSON.stringify(state)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')

  const css = `
:root{--font-sans:"Kanit",ui-sans-serif,system-ui,-apple-system,sans-serif;--status-good:oklch(0.527 0.154 150.069);--status-warn:oklch(0.646 0.172 67.3);--status-bad:oklch(0.577 0.245 27.325);--status-accent:oklch(0.546 0.245 262.881)}
.dark{--status-good:oklch(0.765 0.177 163.223);--status-warn:oklch(0.828 0.189 84.429);--status-bad:oklch(0.704 0.191 22.216);--status-accent:oklch(0.746 0.16 232.661)}
*{box-sizing:border-box}
body{margin:0;padding:1.5rem;font-family:var(--font-sans);background:var(--background);color:var(--foreground);line-height:1.45}
code,pre{font-family:var(--font-mono);font-size:.92em}
.wrap{max-width:1280px;margin:0 auto;display:flex;flex-direction:column;gap:1.25rem}
.topbar-inner{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:1rem;padding:1.1rem 1.35rem}
.title-group h1{margin:0;font-size:1.35rem;font-weight:600;display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;letter-spacing:-0.01em}
.subpath{font-size:.82rem;color:var(--muted-foreground);word-break:break-all;margin-top:.2rem}
.controls{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap}
.badge[data-tone="good"]{background:color-mix(in oklch,var(--status-good) 14%,transparent);border-color:color-mix(in oklch,var(--status-good) 40%,transparent);color:var(--status-good)}
.badge[data-tone="warn"]{background:color-mix(in oklch,var(--status-warn) 14%,transparent);border-color:color-mix(in oklch,var(--status-warn) 40%,transparent);color:var(--status-warn)}
.badge[data-tone="bad"]{background:color-mix(in oklch,var(--status-bad) 14%,transparent);border-color:color-mix(in oklch,var(--status-bad) 40%,transparent);color:var(--status-bad)}
.badge[data-tone="accent"]{background:color-mix(in oklch,var(--status-accent) 14%,transparent);border-color:color-mix(in oklch,var(--status-accent) 40%,transparent);color:var(--status-accent)}
.badge.tag{padding:.05rem .45rem;font-size:.72rem;line-height:1.25rem;border-radius:var(--radius-sm)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:.9rem}
.kpi-card .card-content{padding:1rem 1.2rem}
.section-header{flex-direction:row;align-items:center;justify-content:space-between;gap:.75rem;padding:1.15rem 1.35rem 0}
.section-header .card-title{font-size:1.05rem}
.section-content{padding:1rem 1.35rem 1.35rem}
.collapsible.card{border-radius:var(--radius-xl)}
.collapsible-trigger{padding:.95rem 1.35rem;font-size:1.02rem;font-weight:600;gap:.7rem;background:transparent;border:0;text-align:left}
.collapsible-meta{margin-left:auto;display:inline-flex;align-items:center;gap:.45rem;flex-wrap:wrap}
.collapsible-content{padding:.15rem 1.35rem 1.35rem;color:var(--card-foreground)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:.85rem}
.wf-stack{display:flex;flex-direction:column;gap:1rem}
.kanban-board{display:grid;grid-template-columns:minmax(240px,1fr) minmax(460px,2.15fr) minmax(240px,1fr);gap:1rem;align-items:start}
@media(max-width:1080px){.kanban-board{grid-template-columns:1fr}}
.kanban-col{background:var(--muted);border:1px solid var(--border);border-radius:var(--radius-lg);padding:.85rem;display:flex;flex-direction:column;gap:.7rem;min-height:140px;min-width:0}
.kanban-col-head{display:flex;justify-content:space-between;align-items:center;gap:.5rem;padding-bottom:.5rem;border-bottom:1px solid var(--border)}
.kanban-col-title{font-weight:600;font-size:.92rem;letter-spacing:.01em;display:flex;align-items:center;gap:.4rem}
.kanban-items{display:flex;flex-direction:column;gap:.65rem;min-width:0}
.task-card,.subagent-card,.workflow-card{padding:.9rem 1rem;display:flex;flex-direction:column;gap:.55rem;min-width:0;border-radius:var(--radius-lg)}
.doing-wf-card{border-color:color-mix(in oklch,var(--status-warn) 45%,var(--border))}
.done-card{border-color:color-mix(in oklch,var(--status-good) 38%,var(--border))}
.card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:.5rem;flex-wrap:wrap;min-width:0}
.card-head>*{min-width:0;max-width:100%}
.task-card .card-title,.subagent-card .card-title,.workflow-card .card-title{font-weight:600;font-size:.96rem;overflow-wrap:anywhere;word-break:break-word;min-width:0}
.tags{display:flex;flex-wrap:wrap;gap:.35rem}
.diagram-wrap{background:#0b1122;border:1px solid var(--border);border-radius:var(--radius-md);padding:.65rem;overflow-x:auto;cursor:zoom-in}
dialog.dialog#diagram-modal[open]{display:flex;flex-direction:column;height:calc(100vh - 2.5rem);overflow:hidden}
.diagram-modal-bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.75rem;padding:.75rem 1.25rem;background:var(--card);color:var(--card-foreground);border-bottom:1px solid var(--border)}
.diagram-modal-title{display:flex;align-items:center;gap:.6rem;font-weight:600;font-size:1rem;flex-wrap:wrap}
.diagram-modal-controls{display:flex;align-items:center;gap:.45rem;flex-wrap:wrap}
.diagram-modal-controls .zoom-pct{min-width:3.4rem;text-align:center;font-size:.82rem;font-variant-numeric:tabular-nums;color:var(--muted-foreground)}
.diagram-stage{flex:1;position:relative;overflow:hidden;cursor:grab;user-select:none;touch-action:none;background:radial-gradient(circle at 1px 1px,rgba(148,163,184,.14) 1px,transparent 0) 0 0/24px 24px #080d1a}
.diagram-stage.dragging{cursor:grabbing}
.diagram-canvas{position:absolute;left:0;top:0;transform-origin:0 0}
.diagram-modal-hint{font-size:.76rem;color:var(--muted-foreground);padding:.45rem 1.25rem;background:var(--card);border-top:1px solid var(--border);display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap}
.script-list{margin:0;padding-left:1.05rem;font-size:.8rem;color:var(--muted-foreground)}
.script-list li{margin:.2rem 0}
.script-list code{color:var(--foreground)}
.hop-list{margin:.4rem 0 0;padding-left:1.1rem;font-size:.82rem;color:var(--muted-foreground)}
.empty{color:var(--muted-foreground);font-size:.9rem;padding:.5rem 0}
.cmd-box{margin-top:.35rem;padding:.45rem .65rem;background:var(--muted);color:var(--foreground);border:1px solid var(--border);border-radius:var(--radius-md);font-size:.78rem;overflow-x:auto}
.project-select{height:2rem;max-width:240px;padding:0 .55rem;border-radius:var(--radius-md);border:1px solid var(--border);background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:.8rem;cursor:pointer}
.project-select:focus-visible{outline:2px solid var(--ring);outline-offset:1px}
a.nav-link{font-size:.8rem;color:var(--status-accent);text-decoration:none}
a.nav-link:hover{text-decoration:underline}
`.trim()

  const clientScript = `
(function(){
  const esc = (v) => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  const shellQuote = (v) => {
    const s = String(v ?? '');
    if (/[\x00-\x1f\x7f]/.test(s)) return null;
    return "'" + s.replace(/'/g, "'\\u0022'\\u0022'") + "'";
  };
  const statusClass = (s) => s === 'completed' ? 'good' : (s === 'waiting_human' || s === 'running') ? 'warn' : s === 'blocked' ? 'bad' : 'accent';
  const renderWorkflowDiagramSvg = ${renderWorkflowDiagramSvg.toString()};
  let latestState = null;
  let openModalWfId = null;
  const zoomView = { scale: 1, tx: 0, ty: 0, natW: 800, natH: 300 };
  const initial = JSON.parse(document.getElementById('initial-state').textContent);
  let activeProjectKey = (new URLSearchParams(location.search)).get('project') || initial.project_key || '';

  function renderProjectSwitcher(state){
    const switcher = document.getElementById('project-switcher');
    const tabBtn = document.getElementById('open-project-tab-btn');
    const projects = Array.isArray(state.projects) ? state.projects : [];
    const currentKey = state.project_key || activeProjectKey || '';
    if (switcher) {
      const idCounts = {};
      for (const p of projects) {
        const name = p.project_id || 'project';
        idCounts[name] = (idCounts[name] || 0) + 1;
      }
      switcher.innerHTML = projects.map((p) => {
        const name = p.project_id || 'project';
        const suffix = (idCounts[name] > 1 && p.project_key) ? ' [' + p.project_key.slice(-8) + ']' : '';
        const liveTag = p.server_alive ? ' (live)' : '';
        return '<option value="' + esc(p.project_key) + '">' + esc(name + suffix + liveTag) + '</option>';
      }).join('');
      if (currentKey) switcher.value = currentKey;
      switcher.disabled = projects.length <= 1;
    }
    if (tabBtn) {
      const canOpen = (location.protocol === 'http:' || location.protocol === 'https:') && Boolean(currentKey);
      tabBtn.style.display = canOpen ? '' : 'none';
      if (canOpen) tabBtn.href = '/?project=' + encodeURIComponent(currentKey);
    }
  }

  function syncThemeButton(){
    const btn = document.getElementById('theme-toggle-btn');
    if (!btn) return;
    const isDark = document.documentElement.classList.contains('dark');
    btn.textContent = isDark ? '☀ Light' : '☾ Dark';
    btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
  }

  const themeBtn = document.getElementById('theme-toggle-btn');
  if (themeBtn) {
    syncThemeButton();
    themeBtn.addEventListener('click', () => {
      const nextDark = !document.documentElement.classList.contains('dark');
      document.documentElement.classList.toggle('dark', nextDark);
      try { localStorage.setItem('tmux-teams-theme', nextDark ? 'dark' : 'light'); } catch {}
      syncThemeButton();
    });
  }

  function applyZoomTransform(){
    const canvasEl = document.getElementById('diagram-canvas');
    const pctEl = document.getElementById('zoom-pct');
    if (canvasEl) {
      canvasEl.style.transform = 'translate(' + zoomView.tx.toFixed(1) + 'px,' + zoomView.ty.toFixed(1) + 'px) scale(' + zoomView.scale.toFixed(3) + ')';
    }
    if (pctEl) {
      pctEl.textContent = Math.round(zoomView.scale * 100) + '%';
    }
  }

  function fitDiagram(){
    const stage = document.getElementById('diagram-stage');
    if (!stage || !zoomView.natW || !zoomView.natH) return;
    const sw = Math.max(240, stage.clientWidth - 48);
    const sh = Math.max(180, stage.clientHeight - 48);
    const fit = Math.min(sw / zoomView.natW, sh / zoomView.natH, 2.5);
    zoomView.scale = Math.max(0.25, fit);
    zoomView.tx = Math.max(24, (stage.clientWidth - zoomView.natW * zoomView.scale) / 2);
    zoomView.ty = Math.max(24, (stage.clientHeight - zoomView.natH * zoomView.scale) / 2);
    applyZoomTransform();
  }

  function zoomAt(factor, clientX, clientY){
    const stage = document.getElementById('diagram-stage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const px = typeof clientX === 'number' ? clientX - rect.left : rect.width / 2;
    const py = typeof clientY === 'number' ? clientY - rect.top : rect.height / 2;
    const nextScale = Math.min(4, Math.max(0.25, zoomView.scale * factor));
    const ratio = nextScale / zoomView.scale;
    zoomView.tx = px - (px - zoomView.tx) * ratio;
    zoomView.ty = py - (py - zoomView.ty) * ratio;
    zoomView.scale = nextScale;
    applyZoomTransform();
  }

  function renderModalDiagram(w, activeNodeId, { refit = false } = {}){
    const canvas = document.getElementById('diagram-canvas');
    const titleEl = document.getElementById('diagram-modal-wf');
    const badgeEl = document.getElementById('diagram-modal-badge');
    if (!canvas || !w) return;
    titleEl.textContent = w.id || 'workflow';
    badgeEl.textContent = w.has_loops
      ? 'Loopable · ' + w.loop_count + ' bounded loop' + (w.loop_count === 1 ? '' : 's')
      : 'Linear / DAG · No loops';
    badgeEl.className = 'badge';
    badgeEl.setAttribute('data-variant', 'outline');
    badgeEl.setAttribute('data-tone', w.has_loops ? 'warn' : 'good');
    canvas.innerHTML = renderWorkflowDiagramSvg(w, { activeNodeId });
    const svg = canvas.querySelector('svg');
    if (svg) {
      const vb = svg.viewBox && svg.viewBox.baseVal;
      const nw = (vb && vb.width) ? vb.width : Number(svg.getAttribute('width')) || 800;
      const nh = (vb && vb.height) ? vb.height : Number(svg.getAttribute('height')) || 300;
      zoomView.natW = nw;
      zoomView.natH = nh;
      svg.style.maxWidth = 'none';
      svg.style.width = nw + 'px';
      svg.style.height = nh + 'px';
    }
    if (refit) fitDiagram();
    else applyZoomTransform();
  }

  function openDiagramModal(wfId, activeNodeOverride = null){
    if (!latestState) return;
    const w = (latestState.workflows || []).find((x) => x.id === wfId);
    if (!w) return;
    openModalWfId = wfId;
    const modal = document.getElementById('diagram-modal');
    if (modal) {
      if (typeof modal.showModal === 'function') {
        if (!modal.open) modal.showModal();
      } else {
        modal.setAttribute('open', '');
      }
    }
    const activeRun = (latestState.runs || []).find((r) => (r.status === 'running' || r.status === 'waiting_human') && r.workflow_id === wfId);
    renderModalDiagram(w, activeNodeOverride || (activeRun ? activeRun.current_node : null), { refit: true });
  }

  function closeDiagramModal(){
    openModalWfId = null;
    const modal = document.getElementById('diagram-modal');
    if (!modal) return;
    if (typeof modal.close === 'function') {
      if (modal.open) modal.close();
    } else {
      modal.removeAttribute('open');
    }
  }

  function render(state){
    latestState = state;
    if (state.project_key) activeProjectKey = state.project_key;
    document.title = (state.project_id || 'tmux-teams') + ' — tmux-teams Live Dashboard';
    document.getElementById('proj-title').textContent = state.project_id || 'tmux-teams';
    document.getElementById('mode-pill').textContent = 'mode: ' + (state.mode || 'unconfigured');
    document.getElementById('proj-path').textContent = state.project_root || '';
    document.getElementById('updated-at').textContent = 'Updated: ' + (state.updated_at || '');
    renderProjectSwitcher(state);
    const c = state.counts || {};
    document.getElementById('kpi-wf').textContent = String(c.workflows ?? 0);
    const loopWf = c.loopable_workflows ?? 0;
    const dagWf = c.dag_workflows ?? 0;
    const wfSummaryText = (c.workflows ?? 0) === 0
      ? 'none configured'
      : loopWf + ' loopable · ' + dagWf + ' DAG (no loops)';
    document.getElementById('kpi-wf-sub').textContent = wfSummaryText;
    const wfSecCount = document.getElementById('wf-section-count');
    if (wfSecCount) wfSecCount.textContent = String(c.workflows ?? 0) + ' (' + wfSummaryText + ')';
    document.getElementById('kpi-sub').textContent = String(c.unique_subagents ?? 0);
    const subSummaryText = (c.subagent_files ?? 0) + ' files across ' + ((c.harnesses || []).join(', ') || 'no harness');
    document.getElementById('kpi-sub-sub').textContent = subSummaryText;
    const subSecCount = document.getElementById('sub-section-count');
    if (subSecCount) subSecCount.textContent = String(c.unique_subagents ?? 0) + ' (' + subSummaryText + ')';
    document.getElementById('kpi-runs').textContent = String(c.tasks_total ?? c.runs_total ?? 0);
    document.getElementById('kpi-runs-sub').textContent =
      (c.tasks_todo ?? 0) + ' todo · ' + (c.tasks_doing ?? 0) + ' doing · ' + (c.tasks_done ?? 0) + ' done';
    const laneCount = c.configured_agents ?? 0;
    document.getElementById('kpi-lanes').textContent = String(laneCount);
    const laneNames = Object.entries(state.configured_agents || {}).map(([k, v]) => k + ': ' + v.adapter + '/' + v.model).join(' · ');
    document.getElementById('kpi-lanes-sub').textContent = laneNames || 'none';

    const activeByWf = {};
    for (const r of (state.runs || [])) {
      if ((r.status === 'running' || r.status === 'waiting_human') && r.workflow_id && !activeByWf[r.workflow_id]) {
        activeByWf[r.workflow_id] = r.current_node;
      }
    }

    const wfEl = document.getElementById('workflows-list');
    wfEl.innerHTML = (state.workflows || []).length === 0
      ? '<div class="empty">No workflows configured yet. Run <code>tmux-teams-setup bootstrap --yes</code>.</div>'
      : state.workflows.map((w) => {
          const hasLoops = Boolean(w.has_loops);
          const topoBadge = hasLoops
            ? '<span class="badge" data-variant="outline" data-tone="warn">Loopable · ' + esc(w.loop_count) + ' bounded loop' + (w.loop_count === 1 ? '' : 's') + '</span>'
            : '<span class="badge" data-variant="outline" data-tone="good">Linear / DAG · No loops</span>';
          const diagramSvg = renderWorkflowDiagramSvg(w, { activeNodeId: activeByWf[w.id] || null });
          const cycles = (w.bounded_cycles || []).length > 0
            ? '<div class="subpath">Bounded loops: ' + esc(w.bounded_cycles.join(' | ')) + '</div>'
            : '<div class="subpath">Forward-only path (no backward retry cycles)</div>';
          return '<div class="card workflow-card"><div class="card-head"><div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap"><span class="card-title">' + esc(w.id) + '</span>' + topoBadge + '</div><div style="display:flex;align-items:center;gap:.45rem;flex-wrap:wrap"><span class="badge" data-variant="outline" data-tone="accent">' + esc(w.mode) + ' · ' + esc(w.node_count) + ' nodes · ' + esc(w.edge_count ?? 0) + ' edges</span><button class="btn" data-variant="outline" data-size="xs" type="button" data-zoom-wf="' + esc(w.id) + '" title="Open fullscreen interactive zoom viewer">&#x26F6; Fullscreen</button></div></div><div class="subpath">entry: <code>' + esc(w.entry) + '</code> · worktree: <code>' + esc(w.worktree_policy) + '</code></div><div class="diagram-wrap" data-zoom-wf="' + esc(w.id) + '" title="Click to zoom fullscreen">' + diagramSvg + '</div>' + cycles + '</div>';
        }).join('');

    if (openModalWfId) {
      const openWf = (state.workflows || []).find((x) => x.id === openModalWfId);
      if (openWf) renderModalDiagram(openWf, activeByWf[openWf.id] || null, { refit: false });
    }

    const subEl = document.getElementById('subagents-list');
    subEl.innerHTML = (state.subagents || []).length === 0
      ? '<div class="empty">No subagents installed in this project yet.</div>'
      : state.subagents.map((s) => {
          const harnesses = (s.harnesses || []).map((h) => '<span class="badge tag" data-variant="secondary">' + esc(h) + '</span>').join('');
          const skills = (s.skills || []).map((sk) => '<span class="badge tag" data-variant="secondary">' + esc(sk) + '</span>').join('');
          const scripts = (s.scripts || []).map((sc) => '<li><code>' + esc(sc.id) + '</code> (<code>' + esc(sc.path) + '</code>) — ' + esc(sc.purpose) + '</li>').join('');
          return '<div class="card subagent-card"><div class="card-head"><div><div class="card-title">' + esc(s.name) + ' — ' + esc(s.title) + '</div><div class="subpath"><code>' + esc(s.id) + '</code></div></div><span class="badge" data-variant="outline" data-tone="' + (s.capability === 'write' ? 'warn' : 'accent') + '">' + esc(s.capability) + '</span></div>'
            + '<div style="font-size:.82rem">' + esc(s.description) + '</div>'
            + '<div><div class="statistic-title">Harnesses (' + esc((s.files || []).length) + ' files)</div><div class="tags">' + harnesses + '</div></div>'
            + (skills ? '<div><div class="statistic-title">Skills</div><div class="tags">' + skills + '</div></div>' : '')
            + (scripts ? '<div><div class="statistic-title">Scripts</div><ul class="script-list">' + scripts + '</ul></div>' : '')
            + '</div>';
        }).join('');

    const kanban = state.kanban || {
      todo: [],
      doing: (state.runs || []).filter((r) => r.status === 'running' || r.status === 'waiting_human' || r.status === 'blocked'),
      done: (state.runs || []).filter((r) => r.status === 'completed'),
    };
    const wfById = {};
    for (const w of (state.workflows || [])) wfById[w.id] = w;

    document.getElementById('todo-count').textContent = String((kanban.todo || []).length);
    document.getElementById('doing-count').textContent = String((kanban.doing || []).length);
    document.getElementById('done-count').textContent = String((kanban.done || []).length);

    document.getElementById('kanban-todo').innerHTML = (kanban.todo || []).length === 0
      ? '<div class="empty">No queued specs. Run <code>/task-add "..."</code> to queue work.</div>'
      : kanban.todo.map((t) => '<div class="card task-card todo-card">'
          + '<div class="card-head"><div class="card-title">' + esc(t.title) + '</div><div class="tags">' + (t.worktree_name ? '<span class="badge tag" data-variant="secondary">worktree: ' + esc(t.worktree_name) + '</span>' : '') + '<span class="badge" data-variant="outline" data-tone="accent">' + esc(t.workflow_hint || 'party-auto') + '</span></div></div>'
          + '<div class="subpath"><code>' + esc(t.spec_path) + '</code></div>'
          + '<div class="cmd-box">Run: <code>/task-run ' + esc(t.spec_path) + '</code></div>'
          + '</div>').join('');

    document.getElementById('kanban-doing').innerHTML = (kanban.doing || []).length === 0
      ? '<div class="empty">No active workflow running right now. Pick a Todo spec or start <code>/task-run "&lt;prompt&gt;"</code>.</div>'
      : kanban.doing.map((r) => {
          const wfObj = wfById[r.workflow_id] || null;
          const hops = (r.recent_hops || []).map((h) => '<li>hop ' + esc(h.hop_index) + ' [<code>' + esc(h.node_id) + '</code>] → <strong>' + esc(h.verdict || h.event) + '</strong>' + (h.verdict_source ? ' (' + esc(h.verdict_source) + ')' : '') + (h.receipt_identity ? ' · receipt: <code>' + esc(h.receipt_identity) + '</code>' : '') + '</li>').join('');
          const needsRootFlag = Boolean(r.worktree_root && r.worktree_root !== state.project_root);
          const quotedRoot = needsRootFlag ? shellQuote(r.worktree_root) : '';
          const quotedTok = shellQuote(r.token_id);
          const quotedHash = r.pending_gate ? shellQuote(r.pending_gate.question_hash) : null;
          const canRenderCmd = r.pending_gate && quotedTok && quotedHash && (!needsRootFlag || quotedRoot) && Number.isInteger(Number(r.pending_gate.hop_index));
          const rootFlag = needsRootFlag && quotedRoot ? '--project-root ' + esc(quotedRoot) + ' ' : '';
          const nextCmd = r.pending_gate
            ? (canRenderCmd
                ? '<div class="cmd-box">Gate <code>' + esc(r.pending_gate.node_id) + '</code>:<br><code>node plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs ' + rootFlag + '--answer ' + esc(quotedTok) + ' --hop ' + esc(r.pending_gate.hop_index) + ' --question-hash ' + esc(quotedHash) + ' --outcome approved --text "approved" --resume</code></div>'
                : '<div class="cmd-box">Gate <code>' + esc(r.pending_gate.node_id) + '</code>: copy-paste command omitted because the worktree path contains unsafe control characters.</div>')
            : '';
          const blockBox = r.block_reason ? '<div class="cmd-box">Blocked: ' + esc(r.block_reason) + '</div>' : '';
          const diagramBlock = wfObj
            ? '<div class="diagram-wrap" data-zoom-wf="' + esc(wfObj.id) + '" data-zoom-node="' + esc(r.current_node || '') + '" title="Click to zoom live workflow">' + renderWorkflowDiagramSvg(wfObj, { activeNodeId: r.current_node || null }) + '</div>'
            : '<div class="subpath">Workflow diagram unavailable for <code>' + esc(r.workflow_id || '-') + '</code></div>';
          const zoomBtn = wfObj
            ? '<button class="btn" data-variant="outline" data-size="xs" type="button" data-zoom-wf="' + esc(wfObj.id) + '" data-zoom-node="' + esc(r.current_node || '') + '">&#x26F6; Fullscreen</button>'
            : '';
          return '<div class="card task-card doing-wf-card">'
            + '<div class="card-head"><div><div class="card-title">' + esc(r.token_id) + '</div><div class="tags" style="margin-top:.25rem">' + (r.worktree_name ? '<span class="badge tag" data-variant="secondary">worktree: ' + esc(r.worktree_name) + '</span>' : '') + '<span class="badge tag" data-variant="secondary">' + esc(r.workflow_id || '-') + '</span><span class="badge tag" data-variant="secondary">active node: <strong>' + esc(r.current_node || '-') + '</strong></span><span class="badge tag" data-variant="secondary">hops: ' + esc(r.hops ?? 0) + '</span></div></div><div style="display:flex;align-items:center;gap:.4rem;flex-wrap:wrap"><span class="badge" data-variant="outline" data-tone="' + statusClass(r.status) + '">' + esc(r.status) + '</span>' + zoomBtn + '</div></div>'
            + (r.prompt ? '<div style="font-size:.82rem">' + esc(r.prompt) + '</div>' : '')
            + (r.spec_path ? '<div class="subpath">spec: <code>' + esc(r.spec_path) + '</code></div>' : '')
            + diagramBlock
            + (r.latest_receipt ? '<div class="subpath">Verified identity: <code>' + esc(r.latest_receipt) + '</code></div>' : '')
            + (hops ? '<ul class="hop-list">' + hops + '</ul>' : '')
            + nextCmd + blockBox + '</div>';
        }).join('');

    document.getElementById('kanban-done').innerHTML = (kanban.done || []).length === 0
      ? '<div class="empty">No completed tasks yet.</div>'
      : kanban.done.map((r) => {
          const hops = (r.recent_hops || []).slice(-3).map((h) => '<li>hop ' + esc(h.hop_index) + ' [<code>' + esc(h.node_id) + '</code>] → <strong>' + esc(h.verdict || h.event) + '</strong></li>').join('');
          return '<div class="card task-card done-card">'
            + '<div class="card-head"><div class="card-title">' + esc(r.token_id) + '</div><span class="badge" data-variant="outline" data-tone="good">' + esc(r.status) + '</span></div>'
            + '<div class="tags">' + (r.worktree_name ? '<span class="badge tag" data-variant="secondary">worktree: ' + esc(r.worktree_name) + '</span>' : '') + '<span class="badge tag" data-variant="secondary">' + esc(r.workflow_id || '-') + '</span><span class="badge tag" data-variant="secondary">hops: ' + esc(r.hops ?? 0) + '</span></div>'
            + (r.prompt ? '<div style="font-size:.82rem">' + esc(r.prompt) + '</div>' : '')
            + (r.spec_path ? '<div class="subpath">spec: <code>' + esc(r.spec_path) + '</code></div>' : '')
            + (r.latest_receipt ? '<div class="subpath">receipt: <code>' + esc(r.latest_receipt) + '</code></div>' : '')
            + (hops ? '<ul class="hop-list">' + hops + '</ul>' : '')
            + '</div>';
        }).join('');
  }

  render(initial);

  document.addEventListener('click', (ev) => {
    const trigger = ev.target && ev.target.closest ? ev.target.closest('[data-zoom-wf]') : null;
    if (trigger) openDiagramModal(trigger.getAttribute('data-zoom-wf'), trigger.getAttribute('data-zoom-node') || null);
  });
  document.getElementById('zoom-in-btn').addEventListener('click', () => zoomAt(1.25));
  document.getElementById('zoom-out-btn').addEventListener('click', () => zoomAt(0.8));
  document.getElementById('zoom-fit-btn').addEventListener('click', fitDiagram);
  document.getElementById('zoom-reset-btn').addEventListener('click', () => {
    const stage = document.getElementById('diagram-stage');
    zoomView.scale = 1;
    zoomView.tx = Math.max(24, (stage.clientWidth - zoomView.natW) / 2);
    zoomView.ty = Math.max(24, (stage.clientHeight - zoomView.natH) / 2);
    applyZoomTransform();
  });
  document.getElementById('zoom-close-btn').addEventListener('click', closeDiagramModal);
  const modalEl = document.getElementById('diagram-modal');
  if (modalEl) {
    modalEl.addEventListener('close', () => { openModalWfId = null; });
    modalEl.addEventListener('click', (ev) => {
      if (ev.target === modalEl) closeDiagramModal();
    });
  }

  const stageEl = document.getElementById('diagram-stage');
  let dragState = null;
  stageEl.addEventListener('wheel', (ev) => {
    if (!openModalWfId) return;
    ev.preventDefault();
    zoomAt(ev.deltaY < 0 ? 1.14 : 0.88, ev.clientX, ev.clientY);
  }, { passive: false });
  stageEl.addEventListener('pointerdown', (ev) => {
    if (!openModalWfId || ev.button !== 0) return;
    dragState = { x: ev.clientX, y: ev.clientY, tx: zoomView.tx, ty: zoomView.ty };
    stageEl.classList.add('dragging');
    if (stageEl.setPointerCapture) stageEl.setPointerCapture(ev.pointerId);
  });
  stageEl.addEventListener('pointermove', (ev) => {
    if (!dragState) return;
    zoomView.tx = dragState.tx + (ev.clientX - dragState.x);
    zoomView.ty = dragState.ty + (ev.clientY - dragState.y);
    applyZoomTransform();
  });
  const endDrag = () => {
    dragState = null;
    stageEl.classList.remove('dragging');
  };
  stageEl.addEventListener('pointerup', endDrag);
  stageEl.addEventListener('pointercancel', endDrag);
  document.addEventListener('keydown', (ev) => {
    if (!openModalWfId) return;
    if (ev.key === 'Escape') closeDiagramModal();
    else if (ev.key === '+' || ev.key === '=') zoomAt(1.2);
    else if (ev.key === '-') zoomAt(0.83);
    else if (ev.key === '0') fitDiagram();
  });

  const liveBadge = document.getElementById('live-badge');
  const isHttp = location.protocol === 'http:' || location.protocol === 'https:';
  async function refresh() {
    if (!isHttp) return;
    try {
      const query = activeProjectKey ? '?project=' + encodeURIComponent(activeProjectKey) : '';
      const res = await fetch('/api/state' + query, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const next = await res.json();
      render(next);
      liveBadge.textContent = 'Live · 2s';
      liveBadge.className = 'badge';
      liveBadge.setAttribute('data-variant', 'outline');
      liveBadge.setAttribute('data-tone', 'good');
    } catch {
      liveBadge.textContent = 'Reconnecting…';
      liveBadge.className = 'badge';
      liveBadge.setAttribute('data-variant', 'outline');
      liveBadge.setAttribute('data-tone', 'warn');
    }
  }
  const switcherEl = document.getElementById('project-switcher');
  if (switcherEl) {
    switcherEl.addEventListener('change', () => {
      const chosen = switcherEl.value;
      if (!chosen) return;
      activeProjectKey = chosen;
      closeDiagramModal();
      if (isHttp && typeof history !== 'undefined' && typeof history.replaceState === 'function') {
        history.replaceState(null, '', '/?project=' + encodeURIComponent(chosen));
      }
      refresh();
    });
  }
  document.getElementById('refresh-btn').addEventListener('click', refresh);
  if (isHttp) {
    liveBadge.textContent = 'Live · 2s';
    liveBadge.className = 'badge';
    liveBadge.setAttribute('data-variant', 'outline');
    liveBadge.setAttribute('data-tone', 'good');
    setInterval(refresh, 2000);
  } else {
    liveBadge.textContent = 'Static snapshot';
    liveBadge.className = 'badge';
    liveBadge.setAttribute('data-variant', 'outline');
    liveBadge.setAttribute('data-tone', 'accent');
  }
})();
`.trim()

  const siblingLinks = (state.sibling_pages ?? [])
    .map((f) => `<a class="nav-link" href="${escapeHtml(f)}">${escapeHtml(f.replace('.html', ''))}</a>`)
    .join('')

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(state.project_id)} — tmux-teams Live Dashboard</title>
<script>(function(){try{var t=localStorage.getItem('tmux-teams-theme');if(t==='light')document.documentElement.classList.remove('dark');else if(t==='dark')document.documentElement.classList.add('dark');}catch(e){}})();</script>
<style>
${KANIT_FONT_CSS}
${SHADCN_HTML_CSS}
${css}
</style>
</head>
<body>
<div class="wrap">
  <header class="card topbar">
    <div class="card-content topbar-inner">
      <div class="title-group">
        <h1><span id="proj-title">${escapeHtml(state.project_id)}</span> <span id="mode-pill" class="badge" data-variant="outline" data-tone="accent">mode: ${escapeHtml(state.mode)}</span></h1>
        <div id="proj-path" class="subpath">${escapeHtml(state.project_root)}</div>
      </div>
      <div class="controls">
        ${siblingLinks}
        <select id="project-switcher" class="project-select" aria-label="Switch project" title="Switch project board"></select>
        <a id="open-project-tab-btn" class="btn" data-variant="outline" data-size="sm" href="#" target="_blank" rel="noopener" title="Open selected project in a new tab">&#x2197; New tab</a>
        <span id="live-badge" class="badge" data-variant="outline" data-tone="accent">Loading…</span>
        <span id="updated-at" class="subpath">Updated: ${escapeHtml(state.updated_at)}</span>
        <button id="theme-toggle-btn" class="btn" data-variant="outline" data-size="sm" type="button" title="Toggle light/dark theme">☀ Light</button>
        <button id="refresh-btn" class="btn" data-variant="secondary" data-size="sm" type="button">Refresh</button>
      </div>
    </div>
  </header>

  <section class="kpis" aria-label="Project Summary">
    <div class="card kpi-card"><div class="card-content"><div class="statistic"><div class="statistic-title">Workflows</div><div id="kpi-wf" class="statistic-value">${state.counts.workflows}</div><div id="kpi-wf-sub" class="statistic-description"></div></div></div></div>
    <div class="card kpi-card"><div class="card-content"><div class="statistic"><div class="statistic-title">Subagents</div><div id="kpi-sub" class="statistic-value">${state.counts.unique_subagents}</div><div id="kpi-sub-sub" class="statistic-description"></div></div></div></div>
    <div class="card kpi-card"><div class="card-content"><div class="statistic"><div class="statistic-title">Task Board</div><div id="kpi-runs" class="statistic-value">${state.counts.tasks_total ?? state.counts.runs_total}</div><div id="kpi-runs-sub" class="statistic-description"></div></div></div></div>
    <div class="card kpi-card"><div class="card-content"><div class="statistic"><div class="statistic-title">Configured Lanes</div><div id="kpi-lanes" class="statistic-value">${state.counts.configured_agents}</div><div id="kpi-lanes-sub" class="statistic-description"></div></div></div></div>
  </section>

  <section class="card">
    <div class="card-header section-header">
      <div>
        <h2 class="card-title">Task Board (Todo &rarr; Doing &rarr; Done)</h2>
        <p class="card-description">Queued specs, active live workflow diagram, and completed runs</p>
      </div>
    </div>
    <div class="card-content section-content">
      <div class="kanban-board">
        <div class="kanban-col">
          <div class="kanban-col-head"><span class="kanban-col-title">Todo</span><span id="todo-count" class="badge" data-variant="outline" data-tone="accent">0</span></div>
          <div id="kanban-todo" class="kanban-items"></div>
        </div>
        <div class="kanban-col">
          <div class="kanban-col-head"><span class="kanban-col-title">Doing (Live Workflow)</span><span id="doing-count" class="badge" data-variant="outline" data-tone="warn">0</span></div>
          <div id="kanban-doing" class="kanban-items"></div>
        </div>
        <div class="kanban-col">
          <div class="kanban-col-head"><span class="kanban-col-title">Done</span><span id="done-count" class="badge" data-variant="outline" data-tone="good">0</span></div>
          <div id="kanban-done" class="kanban-items"></div>
        </div>
      </div>
    </div>
  </section>

  <details id="workflows-section" class="collapsible card">
    <summary class="collapsible-trigger">
      <span>Workflows (Flowchart Diagrams)</span>
      <span class="collapsible-meta"><span id="wf-section-count" class="badge" data-variant="secondary">${state.counts.workflows}</span></span>
      <svg class="collapsible-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </summary>
    <div class="collapsible-content">
      <div id="workflows-list" class="wf-stack"></div>
    </div>
  </details>

  <details id="subagents-section" class="collapsible card">
    <summary class="collapsible-trigger">
      <span>Subagents (Persona + Skills &amp; Scripts)</span>
      <span class="collapsible-meta"><span id="sub-section-count" class="badge" data-variant="secondary">${state.counts.unique_subagents}</span></span>
      <svg class="collapsible-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </summary>
    <div class="collapsible-content">
      <div id="subagents-list" class="grid"></div>
    </div>
  </details>
</div>
<dialog id="diagram-modal" class="dialog" data-size="full" aria-label="Fullscreen workflow diagram viewer">
  <div class="diagram-modal-bar">
    <div class="diagram-modal-title">
      <span id="diagram-modal-wf">workflow</span>
      <span id="diagram-modal-badge" class="badge" data-variant="outline" data-tone="accent">diagram</span>
    </div>
    <div class="diagram-modal-controls">
      <button id="zoom-out-btn" class="btn" data-variant="outline" data-size="xs" type="button" title="Zoom out (-)">−</button>
      <span id="zoom-pct" class="zoom-pct">100%</span>
      <button id="zoom-in-btn" class="btn" data-variant="outline" data-size="xs" type="button" title="Zoom in (+)">+</button>
      <button id="zoom-fit-btn" class="btn" data-variant="outline" data-size="xs" type="button" title="Fit to screen (0)">Fit</button>
      <button id="zoom-reset-btn" class="btn" data-variant="outline" data-size="xs" type="button" title="Actual size">100%</button>
      <button id="zoom-close-btn" class="btn" data-variant="secondary" data-size="xs" type="button" title="Close (Esc)">✕ Close</button>
    </div>
  </div>
  <div id="diagram-stage" class="diagram-stage">
    <div id="diagram-canvas" class="diagram-canvas"></div>
  </div>
  <div class="diagram-modal-hint">
    <span>Drag to pan · Scroll wheel to zoom · Keys: + / − / 0 (Fit) / Esc (Close)</span>
    <span>tmux-teams interactive workflow viewer</span>
  </div>
</dialog>
<script id="initial-state" type="application/json">${serializedState}</script>
<script>${clientScript}</script>
</body>
</html>
`
}

function assertConfinedWritePath(rootDir, targetPath) {
  const realRoot = realpathSync(rootDir)
  const absTarget = resolve(rootDir, targetPath)
  const rel = relative(rootDir, absTarget)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw new Error(`refusing dashboard write outside project root: ${targetPath}`)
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
      if (err?.code === 'ENOENT') continue
      throw err
    }
    if (st.isSymbolicLink()) {
      throw new Error(`refusing dashboard write through symlink: ${cur}`)
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new Error(`dashboard ancestor is not a directory: ${cur}`)
    }
  }
  const existingParent = dirname(absTarget)
  if (existsSync(existingParent)) {
    const realParent = realpathSync(existingParent)
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`dashboard parent escapes project root: ${existingParent}`)
    }
  }
  return absTarget
}

export function writeDashboardSnapshot(projectRoot, { registryPath, env = process.env } = {}) {
  const repo = resolve(projectRoot)
  const dir = join(repo, '.tmux-teams')
  const htmlPath = assertConfinedWritePath(repo, join(dir, DASHBOARD_HTML_FILE))
  mkdirSync(dir, { recursive: true })
  assertConfinedWritePath(repo, htmlPath)
  const state = collectDashboardState(repo, { registryPath, env })
  writeFileSync(htmlPath, renderDashboardHtml(state), 'utf8')
  try {
    registerDashboardProject(repo, { project_id: state.project_id }, { registryPath, env })
  } catch {}
  return { htmlPath, state }
}

export function startDashboardServer(projectRoot, { port = 0, host = '127.0.0.1', stateFile = null, registryPath, env = process.env } = {}) {
  const repo = resolve(projectRoot)
  const targetStateFile = stateFile ? resolve(repo, stateFile) : null
  const primaryProjectKey = computeProjectKey(repo)
  const resolveTargetProject = (requestedKey) => {
    const projects = listRegisteredProjects({ currentProjectRoot: repo, registryPath, env })
    if (!requestedKey) return { ok: true, root: repo, project_key: primaryProjectKey, projects }
    const match = projects.find((p) => p.project_key === requestedKey)
    if (!match || !existsSync(match.project_root)) return { ok: false, projects }
    return { ok: true, root: match.project_root, project_key: match.project_key, projects }
  }
  const server = createServer((req, res) => {
    const hostHeader = String(req.headers?.host ?? '').trim().toLowerCase()
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(hostHeader)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    let reqUrl
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad request')
      return
    }
    const reqPath = reqUrl.pathname
    const requestedKey = reqUrl.searchParams.get('project')
    if (reqPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, pid: process.pid, project_root: repo, project_key: primaryProjectKey }))
      return
    }
    if (reqPath === '/api/projects') {
      const projects = listRegisteredProjects({ currentProjectRoot: repo, registryPath, env })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, current_project_key: primaryProjectKey, projects }))
      return
    }
    if (reqPath === '/api/state') {
      const target = resolveTargetProject(requestedKey)
      if (!target.ok) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'unknown_project' }))
        return
      }
      const state = collectDashboardState(target.root, { registryPath, env })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(state))
      return
    }
    if (reqPath === '/' || reqPath === '/index.html' || reqPath === '/dashboard.html') {
      const target = resolveTargetProject(requestedKey)
      if (!target.ok) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Unknown project')
        return
      }
      const html = renderDashboardHtml(collectDashboardState(target.root, { registryPath, env }))
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })

  return new Promise((resolvePromise, rejectPromise) => {
    if (targetStateFile) {
      try {
        assertConfinedWritePath(repo, targetStateFile)
      } catch (err) {
        rejectPromise(err)
        return
      }
    }
    server.once('error', rejectPromise)
    server.listen(port, host, () => {
      server.removeListener('error', rejectPromise)
      const addr = server.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : port
      const url = `http://${host}:${boundPort}/`
      if (targetStateFile) {
        try {
          assertConfinedWritePath(repo, targetStateFile)
          mkdirSync(dirname(targetStateFile), { recursive: true })
          assertConfinedWritePath(repo, targetStateFile)
          writeFileSync(targetStateFile, JSON.stringify({
            schema: `${DASHBOARD_SCHEMA}.server`,
            pid: process.pid,
            port: boundPort,
            host,
            url,
            project_root: repo,
            started_at: new Date().toISOString(),
          }, null, 2), 'utf8')
        } catch (err) {
          server.close(() => rejectPromise(err))
          return
        }
      }
      try {
        registerDashboardProject(repo, { url, port: boundPort, pid: process.pid }, { registryPath, env })
      } catch {}
      resolvePromise({
        server,
        port: boundPort,
        url,
        close: () => new Promise((closeResolve) => {
          server.close(() => {
            if (targetStateFile && existsSync(targetStateFile)) {
              try {
                const cur = JSON.parse(readFileSync(targetStateFile, 'utf8'))
                if (cur?.pid === process.pid && cur?.port === boundPort) {
                  unlinkSync(targetStateFile)
                }
              } catch {}
            }
            try {
              const reg = readDashboardRegistry({ registryPath, env })
              if (reg.projects?.[primaryProjectKey]?.pid === process.pid) {
                registerDashboardProject(repo, { clearServer: true }, { registryPath, env })
              }
            } catch {}
            closeResolve()
          })
        }),
      })
    })
  })
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function openBrowserUrl(url, { platform = process.platform, run = spawn } = {}) {
  try {
    let cmd
    let args
    if (platform === 'darwin') {
      cmd = 'open'
      args = [url]
    } else if (platform === 'win32') {
      cmd = 'cmd'
      args = ['/c', 'start', '', url]
    } else {
      cmd = 'xdg-open'
      args = [url]
    }
    const child = run(cmd, args, { detached: true, stdio: 'ignore' })
    child?.on?.('error', () => {})
    child?.unref?.()
    return true
  } catch {
    return false
  }
}

function canonicalPath(p) {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p || '')
  }
}

function parseLoopbackDashboardUrl(rawUrl, expectedPort = null) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return null
  }
  const portNum = parsed.port ? Number(parsed.port) : 80
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null
  if (expectedPort !== null && expectedPort !== undefined && portNum !== expectedPort) return null
  return new URL('/health', parsed.origin).toString()
}

async function isHealthyDashboardServer(state, expectedRepo) {
  if (state?.schema !== `${DASHBOARD_SCHEMA}.server` || !pidAlive(state?.pid)) return false
  if (canonicalPath(state.project_root) !== canonicalPath(expectedRepo)) return false
  const healthUrl = parseLoopbackDashboardUrl(state.url, state.port ?? null)
  if (!healthUrl) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 600)
  try {
    const res = await fetch(healthUrl, { signal: controller.signal, redirect: 'error' })
    if (!res.ok) return false
    const json = await res.json()
    return json?.ok === true
      && json?.pid === state.pid
      && canonicalPath(json?.project_root) === canonicalPath(expectedRepo)
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export async function ensureDashboard(projectRoot, {
  open = true,
  port = 0,
  env = process.env,
  opener = openBrowserUrl,
  registryPath,
} = {}) {
  const repo = resolvePrimaryProjectRoot(projectRoot)
  const projectKey = computeProjectKey(repo)
  const { htmlPath } = writeDashboardSnapshot(repo, { registryPath, env })
  const statePath = join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)

  const disabledByEnv = env.TMUX_TEAMS_NO_DASHBOARD === '1'
  const insideNodeTest = Boolean(env.NODE_TEST_CONTEXT) && env.TMUX_TEAMS_ALLOW_TEST_DASHBOARD !== '1'
  if (disabledByEnv || insideNodeTest) {
    return {
      ok: true,
      mode: 'snapshot_only',
      project_key: projectKey,
      htmlPath,
      statePath,
      url: null,
      port: null,
      pid: null,
      opened: false,
      reused: false,
    }
  }

  let existing = null
  if (existsSync(statePath)) {
    try { existing = JSON.parse(readFileSync(statePath, 'utf8')) } catch { existing = null }
  }
  let reused = false
  let active = null
  if (existing && await isHealthyDashboardServer(existing, repo)) {
    active = existing
    reused = true
  } else if (
    existing
    && existing.schema === `${DASHBOARD_SCHEMA}.server`
    && Number.isInteger(existing.pid)
    && pidAlive(existing.pid)
    && canonicalPath(existing.project_root) === canonicalPath(repo)
    && parseLoopbackDashboardUrl(existing.url, existing.port ?? null)
  ) {
    // Existing same-project dashboard PID is alive with valid loopback metadata but failed
    // its health probe (e.g. transient stall). Preserve custody file and avoid orphan spawn.
    return {
      ok: false,
      mode: 'unverified_existing',
      htmlPath,
      statePath,
      url: existing.url,
      port: existing.port ?? null,
      pid: existing.pid,
      opened: false,
      reused: false,
      reason: 'existing_pid_unhealthy',
    }
  } else {
    if (existsSync(statePath)) {
      try { unlinkSync(statePath) } catch {}
    }
    const child = spawn(
      process.execPath,
      [SELF_SCRIPT, 'serve', repo, '--port', String(port), '--state-file', statePath],
      { cwd: repo, env, detached: true, stdio: 'ignore' },
    )
    child.unref()

    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (existsSync(statePath)) {
        try {
          const candidate = JSON.parse(readFileSync(statePath, 'utf8'))
          if (candidate?.url && pidAlive(candidate.pid)) {
            active = candidate
            break
          }
        } catch {
          // Wait until atomic/complete write lands
        }
      }
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  const shouldOpen = Boolean(
    open
    && active?.url
    && env.TMUX_TEAMS_NO_OPEN !== '1'
    && !env.CI
    && (env.NODE_ENV !== 'test' || env.TMUX_TEAMS_ALLOW_TEST_OPEN === '1'),
  )
  if (active?.url) {
    try {
      registerDashboardProject(repo, { url: active.url, port: active.port, pid: active.pid }, { registryPath, env })
    } catch {}
  }
  const opened = shouldOpen ? Boolean(opener(active.url, { env })) : false

  return {
    ok: true,
    mode: active?.url ? 'live' : 'snapshot_only',
    project_key: projectKey,
    htmlPath,
    statePath,
    url: active?.url ?? null,
    port: active?.port ?? null,
    pid: active?.pid ?? null,
    opened,
    reused,
  }
}

function verifyDashboardPidSync(state, expectedRepo) {
  if (state?.schema !== `${DASHBOARD_SCHEMA}.server`) return false
  if (!Number.isInteger(state?.pid) || !pidAlive(state.pid)) return false
  const expectedCanonical = canonicalPath(expectedRepo)
  if (canonicalPath(state.project_root) !== expectedCanonical) return false
  const healthUrl = parseLoopbackDashboardUrl(state.url, state.port ?? null)
  if (!healthUrl) return false
  try {
    const probeScript = [
      'const [u,p,r]=process.argv.slice(1);',
      'const c=new AbortController();setTimeout(()=>c.abort(),600);',
      'fetch(u,{signal:c.signal,redirect:"error"}).then(async res=>{',
      'if(!res.ok)process.exit(1);',
      'const j=await res.json();',
      'if(j?.ok===true&&j?.pid===Number(p))console.log(j.project_root||"");else process.exit(1);',
      '}).catch(()=>process.exit(1));',
    ].join('')
    const reportedRoot = execFileSync(
      process.execPath,
      ['-e', probeScript, healthUrl, String(state.pid)],
      { encoding: 'utf8', timeout: 1500 },
    ).trim()
    return canonicalPath(reportedRoot) === expectedCanonical
  } catch {
    return false
  }
}

export function stopDashboard(projectRoot, { registryPath, env = process.env } = {}) {
  const repo = resolvePrimaryProjectRoot(projectRoot)
  const statePath = join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)
  if (!existsSync(statePath)) {
    return { ok: true, stopped: false, pid: null, reason: 'not_running' }
  }
  let state = null
  try { state = JSON.parse(readFileSync(statePath, 'utf8')) } catch { state = null }
  const pid = state?.pid
  let stopped = false
  let reason = undefined
  if (verifyDashboardPidSync(state, repo)) {
    try {
      process.kill(pid, 'SIGTERM')
      stopped = true
      try { rmSync(statePath, { force: true }) } catch {}
      try { registerDashboardProject(repo, { clearServer: true }, { registryPath, env }) } catch {}
    } catch {
      stopped = false
      reason = 'kill_failed'
    }
  } else {
    reason = 'unverified_state'
    if (!Number.isInteger(pid) || !pidAlive(pid)) {
      try { rmSync(statePath, { force: true }) } catch {}
      try { registerDashboardProject(repo, { clearServer: true }, { registryPath, env }) } catch {}
    }
  }
  return { ok: true, stopped, pid: pid ?? null, ...(reason ? { reason } : {}) }
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
  } catch {
    return false
  }
}

async function runCli(argv) {
  const args = [...argv]
  const cmd = args.shift()
  const repoArg = args[0] && !args[0].startsWith('-') ? args.shift() : process.cwd()
  let port = 0
  let noOpen = false
  let stateFile = null
  let asJson = false

  while (args.length > 0) {
    const tok = args.shift()
    if (tok === '--json') asJson = true
    else if (tok === '--no-open') noOpen = true
    else if (tok === '--port' || tok === '--state-file') {
      const val = args.shift()
      if (!val) {
        console.error(`missing value for ${tok}`)
        return 2
      }
      if (tok === '--port') port = Number(val)
      else stateFile = resolve(val)
    } else {
      console.error(`unknown option: ${tok}`)
      return 2
    }
  }

  const repo = resolve(repoArg)
  if (cmd === 'list') {
    const projects = listRegisteredProjects()
    if (asJson) {
      console.log(JSON.stringify({ ok: true, projects }, null, 2))
    } else if (projects.length === 0) {
      console.log('no registered projects')
    } else {
      for (const p of projects) {
        const status = p.server_alive ? `live (${p.url})` : 'snapshot/offline'
        console.log(`${p.project_key} | ${p.project_id} | ${status} | ${p.project_root}`)
      }
    }
    return 0
  }
  if (cmd === 'json') {
    console.log(JSON.stringify(collectDashboardState(repo), null, 2))
    return 0
  }
  if (cmd === 'once') {
    const { htmlPath, state } = writeDashboardSnapshot(repo)
    console.log(asJson ? JSON.stringify({ ok: true, htmlPath, counts: state.counts }, null, 2) : `dashboard snapshot: ${htmlPath}`)
    return 0
  }
  if (cmd === 'open') {
    const res = await ensureDashboard(repo, { open: !noOpen, port })
    console.log(asJson ? JSON.stringify(res, null, 2) : `dashboard ${res.url || res.htmlPath} (opened=${res.opened}, reused=${res.reused})`)
    return 0
  }
  if (cmd === 'stop') {
    const res = stopDashboard(repo)
    console.log(asJson ? JSON.stringify(res, null, 2) : `dashboard stopped=${res.stopped} pid=${res.pid ?? 'none'}`)
    return 0
  }
  if (cmd === 'serve') {
    const effectiveStateFile = stateFile || join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)
    const srv = await startDashboardServer(repo, { port, stateFile: effectiveStateFile })
    if (asJson) console.log(JSON.stringify({ ok: true, url: srv.url, port: srv.port, pid: process.pid }))
    else console.log(`dashboard listening on ${srv.url}`)
    const watcher = setInterval(() => {
      if (!existsSync(repo)) {
        clearInterval(watcher)
        srv.close().then(() => process.exit(0))
      }
    }, 30000)
    watcher.unref()
    const shutdown = () => {
      clearInterval(watcher)
      srv.close().then(() => process.exit(0))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    return null
  }
  console.error('usage: dashboard.mjs [list|json|once|open|serve|stop] [repo] [--port N] [--no-open] [--json]')
  return 2
}

if (invokedDirectly()) {
  runCli(process.argv.slice(2)).then((code) => {
    if (typeof code === 'number') process.exitCode = code
  })
}
