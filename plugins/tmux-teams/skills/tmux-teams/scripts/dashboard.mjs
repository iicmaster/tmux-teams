#!/usr/bin/env node
// dashboard.mjs — Live offline-first dashboard for tmux-teams projects.
//
// Shows live workflow/task run state, workflow inventory, and configured/installed
// subagents (Persona + Skills + Scripts) across all 5 harnesses. Zero external
// runtime dependencies: Node 20+ built-ins only.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { KANIT_FONT_CSS } from '../assets/kanit/kanit-embedded.mjs'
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

export function collectDashboardState(projectRoot, { rosterPath = ROSTER_PATH } = {}) {
  const repo = resolve(projectRoot)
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
        agent: nodeDef.agent ?? null,
        kind: nodeDef.kind ?? null,
        command: nodeDef.command ?? null,
      }))
      const boundedEdges = (def.edges ?? [])
        .filter((e) => Number.isInteger(e.max_revisits))
        .map((e) => `${e.from} --(${e.when}, max=${e.max_revisits})--> ${e.to}`)
      workflows.push({
        id,
        mode: 'agent',
        entry: def.entry,
        worktree_policy: def.worktree_policy ?? 'shared',
        node_count: nodes.length,
        edge_count: (def.edges ?? []).length,
        nodes,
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
          workflows.push({
            id: `team:${routeId}`,
            mode: 'team',
            entry: Array.isArray(teams) ? teams[0] ?? 'unknown' : 'unknown',
            worktree_policy: 'team',
            node_count: Array.isArray(teams) ? teams.length : 0,
            edge_count: Math.max(0, (Array.isArray(teams) ? teams.length : 0) - 1),
            nodes: Array.isArray(teams) ? teams.map((t) => ({ id: t, type: 'team', agent: null })) : [],
            bounded_cycles: [],
          })
        }
      }
    } catch {
      // Ignore malformed legacy graph when summarizing
    }
  }

  const installed = scanInstalledSubagents(repo, { rosterPath })
  const rawRuns = summarizeAgentRuns(repo)
  const runs = rawRuns.map((summary) => {
    const ledger = readAgentRunLedger(repo, summary.token_id)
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
    return {
      ...summary,
      prompt: first?.prompt ?? null,
      spec_path: latest?.spec_path ?? first?.spec_path ?? null,
      started_at: first?.at ?? null,
      updated_at: latest?.at ?? null,
      latest_receipt: receipts.length > 0 ? receipts[receipts.length - 1].receipt_identity : null,
      recent_hops: recentHops,
    }
  }).sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))

  const counts = {
    workflows: workflows.length,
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
  }

  const siblingPages = ['pulse.html', 'graph.html', 'kanban.html']
    .filter((f) => existsSync(join(repo, '.tmux-teams', f)))

  return {
    schema: DASHBOARD_SCHEMA,
    version: DASHBOARD_VERSION,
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
    runs,
    sibling_pages: siblingPages,
  }
}

export function renderDashboardHtml(state) {
  const serializedState = JSON.stringify(state)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')

  const css = `
:root{color-scheme:dark light;--bg:#0b1020;--surface:#131a2d;--surface2:#19223b;--border:rgba(148,163,184,.2);--text:#e2e8f0;--muted:#94a3b8;--accent:#38bdf8;--good:#34d399;--warn:#fbbf24;--bad:#f87171;--purple:#a78bfa}
@media(prefers-color-scheme:light){:root{--bg:#f8fafc;--surface:#ffffff;--surface2:#f1f5f9;--border:rgba(15,23,42,.12);--text:#0f172a;--muted:#475569;--accent:#0284c7;--good:#059669;--warn:#d97706;--bad:#dc2626;--purple:#7c3aed}}
*{box-sizing:border-box}
body{margin:0;padding:1.5rem;font-family:"Kanit",ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--text);line-height:1.45}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.wrap{max-width:1280px;margin:0 auto;display:flex;flex-direction:column;gap:1.25rem}
.topbar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:1rem;padding:1rem 1.25rem;background:var(--surface);border:1px solid var(--border);border-radius:14px}
.title-group h1{margin:0;font-size:1.35rem;font-weight:600;display:flex;align-items:center;gap:.6rem;flex-wrap:wrap}
.subpath{font-size:.82rem;color:var(--muted);word-break:break-all;margin-top:.2rem}
.controls{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap}
.pill{display:inline-flex;align-items:center;gap:.35rem;font-size:.78rem;padding:.24rem .62rem;border-radius:999px;border:1px solid var(--border);background:var(--surface2);font-weight:500}
.pill.good{border-color:color-mix(in srgb,var(--good) 45%,transparent);color:var(--good)}
.pill.warn{border-color:color-mix(in srgb,var(--warn) 45%,transparent);color:var(--warn)}
.pill.bad{border-color:color-mix(in srgb,var(--bad) 45%,transparent);color:var(--bad)}
.pill.accent{border-color:color-mix(in srgb,var(--accent) 45%,transparent);color:var(--accent)}
.btn{cursor:pointer;font:inherit;font-size:.82rem;padding:.35rem .8rem;border-radius:8px;border:1px solid var(--border);background:var(--surface2);color:var(--text)}
.btn:hover{border-color:var(--accent)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:.9rem}
.kpi{padding:1rem 1.15rem;background:var(--surface);border:1px solid var(--border);border-radius:14px}
.kpi-label{font-size:.8rem;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.kpi-val{font-size:2rem;font-weight:600;line-height:1.15;margin:.25rem 0}
.kpi-sub{font-size:.82rem;color:var(--muted)}
.section{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:1.1rem 1.25rem}
.section h2{margin:0 0 .85rem;font-size:1.05rem;font-weight:600;display:flex;justify-content:space-between;align-items:center;gap:.5rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:.85rem}
.card{background:var(--surface2);border:1px solid var(--border);border-radius:12px;padding:.9rem 1rem;display:flex;flex-direction:column;gap:.55rem}
.card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:.5rem;flex-wrap:wrap}
.card-title{font-weight:600;font-size:.98rem}
.tags{display:flex;flex-wrap:wrap;gap:.32rem}
.tag{font-size:.74rem;padding:.15rem .48rem;border-radius:6px;background:rgba(148,163,184,.12);border:1px solid var(--border)}
.script-list{margin:0;padding-left:1.05rem;font-size:.8rem;color:var(--muted)}
.script-list li{margin:.2rem 0}
.script-list code{color:var(--text)}
.run-card{background:var(--surface2);border:1px solid var(--border);border-radius:12px;padding:.9rem 1rem;margin-bottom:.7rem}
.run-card:last-child{margin-bottom:0}
.hop-list{margin:.45rem 0 0;padding-left:1.1rem;font-size:.82rem;color:var(--muted)}
.empty{color:var(--muted);font-size:.9rem;padding:.5rem 0}
.cmd-box{margin-top:.45rem;padding:.45rem .65rem;background:var(--bg);border:1px solid var(--border);border-radius:8px;font-size:.78rem;overflow-x:auto}
a.nav-link{font-size:.8rem;color:var(--accent);text-decoration:none}
a.nav-link:hover{text-decoration:underline}
`.trim()

  const clientScript = `
(function(){
  const esc = (v) => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  const statusClass = (s) => s === 'completed' ? 'good' : (s === 'waiting_human' || s === 'running') ? 'warn' : s === 'blocked' ? 'bad' : 'accent';
  function render(state){
    document.getElementById('proj-title').textContent = state.project_id || 'tmux-teams';
    document.getElementById('mode-pill').textContent = 'mode: ' + (state.mode || 'unconfigured');
    document.getElementById('proj-path').textContent = state.project_root || '';
    document.getElementById('updated-at').textContent = 'Updated: ' + (state.updated_at || '');
    const c = state.counts || {};
    document.getElementById('kpi-wf').textContent = String(c.workflows ?? 0);
    document.getElementById('kpi-wf-sub').textContent = (state.workflows || []).map((w) => w.id).join(', ') || 'none configured';
    document.getElementById('kpi-sub').textContent = String(c.unique_subagents ?? 0);
    document.getElementById('kpi-sub-sub').textContent = (c.subagent_files ?? 0) + ' files across ' + ((c.harnesses || []).join(', ') || 'no harness');
    document.getElementById('kpi-runs').textContent = String(c.runs_total ?? 0);
    document.getElementById('kpi-runs-sub').textContent =
      (c.runs_running ?? 0) + ' running · ' + (c.runs_waiting_human ?? 0) + ' waiting · ' + (c.runs_completed ?? 0) + ' completed · ' + (c.runs_blocked ?? 0) + ' blocked';
    const laneCount = c.configured_agents ?? 0;
    document.getElementById('kpi-lanes').textContent = String(laneCount);
    const laneNames = Object.entries(state.configured_agents || {}).map(([k, v]) => k + ': ' + v.adapter + '/' + v.model).join(' · ');
    document.getElementById('kpi-lanes-sub').textContent = laneNames || 'none';

    const wfEl = document.getElementById('workflows-list');
    wfEl.innerHTML = (state.workflows || []).length === 0
      ? '<div class="empty">No workflows configured yet. Run <code>tmux-teams-setup bootstrap --yes</code>.</div>'
      : state.workflows.map((w) => {
          const nodes = (w.nodes || []).map((n) => '<span class="tag">' + esc(n.id) + ' <small>(' + esc(n.type) + ')</small></span>').join('');
          const cycles = (w.bounded_cycles || []).length > 0
            ? '<div class="subpath">Cycles: ' + esc(w.bounded_cycles.join(' | ')) + '</div>'
            : '';
          return '<div class="card"><div class="card-head"><span class="card-title">' + esc(w.id) + '</span><span class="pill accent">' + esc(w.mode) + ' · ' + esc(w.node_count) + ' nodes</span></div><div class="subpath">entry: <code>' + esc(w.entry) + '</code> · worktree: <code>' + esc(w.worktree_policy) + '</code></div><div class="tags">' + nodes + '</div>' + cycles + '</div>';
        }).join('');

    const subEl = document.getElementById('subagents-list');
    subEl.innerHTML = (state.subagents || []).length === 0
      ? '<div class="empty">No subagents installed in this project yet.</div>'
      : state.subagents.map((s) => {
          const harnesses = (s.harnesses || []).map((h) => '<span class="tag">' + esc(h) + '</span>').join('');
          const skills = (s.skills || []).map((sk) => '<span class="tag">' + esc(sk) + '</span>').join('');
          const scripts = (s.scripts || []).map((sc) => '<li><code>' + esc(sc.id) + '</code> (<code>' + esc(sc.path) + '</code>) — ' + esc(sc.purpose) + '</li>').join('');
          return '<div class="card"><div class="card-head"><div><div class="card-title">' + esc(s.name) + ' — ' + esc(s.title) + '</div><div class="subpath"><code>' + esc(s.id) + '</code></div></div><span class="pill ' + (s.capability === 'write' ? 'warn' : 'accent') + '">' + esc(s.capability) + '</span></div>'
            + '<div style="font-size:.82rem">' + esc(s.description) + '</div>'
            + '<div><div class="kpi-label">Harnesses (' + esc((s.files || []).length) + ' files)</div><div class="tags">' + harnesses + '</div></div>'
            + (skills ? '<div><div class="kpi-label">Skills</div><div class="tags">' + skills + '</div></div>' : '')
            + (scripts ? '<div><div class="kpi-label">Scripts</div><ul class="script-list">' + scripts + '</ul></div>' : '')
            + '</div>';
        }).join('');

    const runsEl = document.getElementById('runs-list');
    runsEl.innerHTML = (state.runs || []).length === 0
      ? '<div class="empty">No agent runs recorded yet. Start one with <code>task-run.mjs --prompt "..."</code>.</div>'
      : state.runs.map((r) => {
          const hops = (r.recent_hops || []).map((h) => '<li>hop ' + esc(h.hop_index) + ' [<code>' + esc(h.node_id) + '</code>] → <strong>' + esc(h.verdict || h.event) + '</strong>' + (h.verdict_source ? ' (' + esc(h.verdict_source) + ')' : '') + (h.receipt_identity ? ' · receipt: <code>' + esc(h.receipt_identity) + '</code>' : '') + '</li>').join('');
          const nextCmd = r.pending_gate
            ? '<div class="cmd-box">Pending gate (' + esc(r.pending_gate.node_id) + '):<br><code>node plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs --resume ' + esc(r.token_id) + ' --answer approved</code></div>'
            : '';
          const blockBox = r.block_reason ? '<div class="cmd-box">Blocked: ' + esc(r.block_reason) + '</div>' : '';
          return '<div class="run-card"><div class="card-head"><div><span class="card-title">' + esc(r.token_id) + '</span> <span class="tag">' + esc(r.workflow_id || '-') + '</span> <span class="tag">node: ' + esc(r.current_node || '-') + '</span> <span class="tag">hops: ' + esc(r.hops ?? 0) + '</span></div><span class="pill ' + statusClass(r.status) + '">' + esc(r.status) + '</span></div>'
            + (r.prompt ? '<div class="subpath">Prompt: ' + esc(r.prompt) + '</div>' : '')
            + (r.latest_receipt ? '<div class="subpath">Verified identity: <code>' + esc(r.latest_receipt) + '</code></div>' : '')
            + (hops ? '<ul class="hop-list">' + hops + '</ul>' : '')
            + nextCmd + blockBox + '</div>';
        }).join('');
  }

  const initial = JSON.parse(document.getElementById('initial-state').textContent);
  render(initial);

  const liveBadge = document.getElementById('live-badge');
  const isHttp = location.protocol === 'http:' || location.protocol === 'https:';
  async function refresh() {
    if (!isHttp) return;
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const next = await res.json();
      render(next);
      liveBadge.textContent = 'Live · 2s';
      liveBadge.className = 'pill good';
    } catch {
      liveBadge.textContent = 'Reconnecting…';
      liveBadge.className = 'pill warn';
    }
  }
  document.getElementById('refresh-btn').addEventListener('click', refresh);
  if (isHttp) {
    liveBadge.textContent = 'Live · 2s';
    liveBadge.className = 'pill good';
    setInterval(refresh, 2000);
  } else {
    liveBadge.textContent = 'Static snapshot';
    liveBadge.className = 'pill accent';
  }
})();
`.trim()

  const siblingLinks = (state.sibling_pages ?? [])
    .map((f) => `<a class="nav-link" href="${escapeHtml(f)}">${escapeHtml(f.replace('.html', ''))}</a>`)
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(state.project_id)} — tmux-teams Live Dashboard</title>
<style>
${KANIT_FONT_CSS}
${css}
</style>
</head>
<body>
<div class="wrap">
  <header class="topbar">
    <div class="title-group">
      <h1><span id="proj-title">${escapeHtml(state.project_id)}</span> <span id="mode-pill" class="pill accent">mode: ${escapeHtml(state.mode)}</span></h1>
      <div id="proj-path" class="subpath">${escapeHtml(state.project_root)}</div>
    </div>
    <div class="controls">
      ${siblingLinks}
      <span id="live-badge" class="pill accent">Loading…</span>
      <span id="updated-at" class="subpath">Updated: ${escapeHtml(state.updated_at)}</span>
      <button id="refresh-btn" class="btn" type="button">Refresh</button>
    </div>
  </header>

  <section class="kpis" aria-label="Project Summary">
    <div class="kpi"><div class="kpi-label">Workflows</div><div id="kpi-wf" class="kpi-val">${state.counts.workflows}</div><div id="kpi-wf-sub" class="kpi-sub"></div></div>
    <div class="kpi"><div class="kpi-label">Subagents</div><div id="kpi-sub" class="kpi-val">${state.counts.unique_subagents}</div><div id="kpi-sub-sub" class="kpi-sub"></div></div>
    <div class="kpi"><div class="kpi-label">Task Runs</div><div id="kpi-runs" class="kpi-val">${state.counts.runs_total}</div><div id="kpi-runs-sub" class="kpi-sub"></div></div>
    <div class="kpi"><div class="kpi-label">Configured Lanes</div><div id="kpi-lanes" class="kpi-val">${state.counts.configured_agents}</div><div id="kpi-lanes-sub" class="kpi-sub"></div></div>
  </section>

  <section class="section">
    <h2><span>Live Task Runs</span></h2>
    <div id="runs-list"></div>
  </section>

  <section class="section">
    <h2><span>Workflows</span></h2>
    <div id="workflows-list" class="grid"></div>
  </section>

  <section class="section">
    <h2><span>Subagents (Persona + Skills &amp; Scripts)</span></h2>
    <div id="subagents-list" class="grid"></div>
  </section>
</div>
<script id="initial-state" type="application/json">${serializedState}</script>
<script>${clientScript}</script>
</body>
</html>
`
}

export function writeDashboardSnapshot(projectRoot) {
  const repo = resolve(projectRoot)
  const dir = join(repo, '.tmux-teams')
  mkdirSync(dir, { recursive: true })
  const htmlPath = join(dir, DASHBOARD_HTML_FILE)
  const state = collectDashboardState(repo)
  writeFileSync(htmlPath, renderDashboardHtml(state), 'utf8')
  return { htmlPath, state }
}

export function startDashboardServer(projectRoot, { port = 0, host = '127.0.0.1', stateFile = null } = {}) {
  const repo = resolve(projectRoot)
  const server = createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0]
    if (reqPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, pid: process.pid, project_root: repo }))
      return
    }
    if (reqPath === '/api/state') {
      const state = collectDashboardState(repo)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(state))
      return
    }
    if (reqPath === '/' || reqPath === '/index.html' || reqPath === '/dashboard.html') {
      const html = renderDashboardHtml(collectDashboardState(repo))
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })

  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(port, host, () => {
      server.removeListener('error', rejectPromise)
      const addr = server.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : port
      const url = `http://${host}:${boundPort}/`
      if (stateFile) {
        mkdirSync(dirname(stateFile), { recursive: true })
        writeFileSync(stateFile, JSON.stringify({
          schema: `${DASHBOARD_SCHEMA}.server`,
          pid: process.pid,
          port: boundPort,
          host,
          url,
          project_root: repo,
          started_at: new Date().toISOString(),
        }, null, 2), 'utf8')
      }
      resolvePromise({
        server,
        port: boundPort,
        url,
        close: () => new Promise((closeResolve) => {
          server.close(() => {
            if (stateFile && existsSync(stateFile)) {
              try { unlinkSync(stateFile) } catch {}
            }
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
    child?.unref?.()
    return true
  } catch {
    return false
  }
}

async function isHealthyDashboardServer(state, expectedRepo) {
  if (!state?.url || !pidAlive(state.pid)) return false
  try {
    if (realpathSync(state.project_root) !== realpathSync(expectedRepo)) return false
  } catch {
    if (resolve(state.project_root || '') !== resolve(expectedRepo)) return false
  }
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 600)
    const res = await fetch(`${state.url}health`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return false
    const json = await res.json()
    return json?.ok === true && json?.pid === state.pid
  } catch {
    return false
  }
}

export async function ensureDashboard(projectRoot, {
  open = true,
  port = 0,
  env = process.env,
  opener = openBrowserUrl,
} = {}) {
  const repo = resolve(projectRoot)
  const { htmlPath } = writeDashboardSnapshot(repo)
  const statePath = join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)

  const disabledByEnv = env.TMUX_TEAMS_NO_DASHBOARD === '1'
  const insideNodeTest = Boolean(env.NODE_TEST_CONTEXT) && env.TMUX_TEAMS_ALLOW_TEST_DASHBOARD !== '1'
  if (disabledByEnv || insideNodeTest) {
    return {
      ok: true,
      mode: 'snapshot_only',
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
  const opened = shouldOpen ? Boolean(opener(active.url, { env })) : false

  return {
    ok: true,
    mode: active?.url ? 'live' : 'snapshot_only',
    htmlPath,
    statePath,
    url: active?.url ?? null,
    port: active?.port ?? null,
    pid: active?.pid ?? null,
    opened,
    reused,
  }
}

export function stopDashboard(projectRoot) {
  const repo = resolve(projectRoot)
  const statePath = join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)
  if (!existsSync(statePath)) {
    return { ok: true, stopped: false, pid: null, reason: 'not_running' }
  }
  let state = null
  try { state = JSON.parse(readFileSync(statePath, 'utf8')) } catch { state = null }
  const pid = state?.pid
  let stopped = false
  if (Number.isInteger(pid) && pidAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM')
      stopped = true
    } catch {
      stopped = false
    }
  }
  try { rmSync(statePath, { force: true }) } catch {}
  return { ok: true, stopped, pid: pid ?? null }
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
  console.error('usage: dashboard.mjs [json|once|open|serve|stop] [repo] [--port N] [--no-open] [--json]')
  return 2
}

if (invokedDirectly()) {
  runCli(process.argv.slice(2)).then((code) => {
    if (typeof code === 'number') process.exitCode = code
  })
}
