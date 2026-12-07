#!/usr/bin/env node
// agent-workflow.mjs — schema, static cycle/reachability validator, and mode
// resolver for Agent-Based (ACP) loopable workflows (`.tmux-teams/workflow.json`).
//
// Additive companion to `workflow-graph.mjs` (`.tmux-teams/graph.json`):
//   - `.tmux-teams/graph.json` remains owned by `mode: "team"` (legacy / classic).
//   - `.tmux-teams/workflow.json` is owned by `mode: "agent"` (new default).
//
// Zero runtime dependencies: Node 20+ built-ins only.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isProhibitedModel } from '../../party-mode/scripts/review-profiles.mjs'
import {
  AGENT_ID_RE,
  GRAPH_ID_RE,
  LEGACY_WORKFLOW_GRAPH_FILE,
  WORKFLOW_GRAPH_FILE,
  deriveWorkflowGraphDigest,
} from './workflow-graph.mjs'

export const AGENT_WORKFLOW_FILE = 'workflow.json'
export const AGENT_WORKFLOW_SCHEMA = 'tmux-teams.agent-workflow'
export const AGENT_WORKFLOW_VERSION = 1

export const AGENT_ADAPTERS = new Set(['claude', 'codex', 'agy', 'opencode'])
export const EXECUTION_MODES = new Set(['read-only', 'plan', 'write'])
export const NODE_TYPES = new Set(['gate', 'agent', 'command', 'review_gate', 'human_gate', 'terminal'])
export const WORKTREE_POLICIES = new Set(['token_isolated', 'none'])

export const DEFAULT_LIMITS = Object.freeze({
  max_hops: 40,
  default_max_revisits: 3,
  stagnation_threshold: 3,
})

const REVIEW_GATE_REQUIRED_OUTCOMES = Object.freeze(['pass', 'blocking', 'blocked'])
const COMMAND_ALLOWED_OUTCOMES = new Set(['pass', 'fail'])
const REVIEW_GATE_KINDS = new Set(['plan_review', 'completion_review', 'custom'])
const HUMAN_GATE_KINDS = new Set(['grill', 'approval', 'custom'])
const GATE_KINDS = new Set(['spec_presence', 'custom'])
const TERMINAL_STATUSES = new Set(['completed', 'blocked', 'cancelled'])

const TOP_LEVEL_KEYS = new Set(['schema', 'version', 'mode', 'project_id', 'limits', 'agents', 'workflows'])
const LIMITS_KEYS = new Set(['max_hops', 'default_max_revisits', 'stagnation_threshold'])
const AGENT_KEYS = new Set(['role', 'adapter', 'model', 'execution_mode', 'reasoning_effort'])
const WORKFLOW_KEYS = new Set(['entry', 'worktree_policy', 'nodes', 'edges'])
const EDGE_KEYS = new Set(['from', 'to', 'when', 'max_revisits'])

const NODE_ALLOWED_KEYS = Object.freeze({
  gate: new Set(['type', 'kind', 'outcomes']),
  agent: new Set(['type', 'agent', 'outcomes', 'outputs']),
  command: new Set(['type', 'command', 'outcomes']),
  review_gate: new Set(['type', 'kind', 'outcomes']),
  human_gate: new Set(['type', 'kind', 'outcomes', 'artifact']),
  terminal: new Set(['type', 'status']),
})

const SHORT_TEXT_MAX = 128
const EFFORT_MAX = 64
const MAX_LIMIT_HOPS = 500
const MAX_LIMIT_REVISITS = 50
const MAX_LIMIT_STAGNATION = 20

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = (reason) => ({ ok: false, value: null, warnings: [], reason })
const show = (value) => (typeof value === 'string' ? JSON.stringify(value) : String(value))

function hasControlChar(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isBoundedText(value, maxLen = SHORT_TEXT_MAX) {
  return typeof value === 'string' && value.trim().length >= 1 && value.length <= maxLen && !hasControlChar(value)
}

function findUnknownKey(obj, allowed) {
  return Object.keys(obj).find((key) => !allowed.has(key))
}

function validateUniqueStringList(list, label, { allowEmpty = false } = {}) {
  if (!Array.isArray(list)) return { ok: false, reason: `${label} must be an array of strings` }
  if (!allowEmpty && list.length === 0) return { ok: false, reason: `${label} must be a non-empty array` }
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (!isBoundedText(item)) return { ok: false, reason: `${label} contains an invalid entry ${show(item)}` }
    if (seen.has(item)) return { ok: false, reason: `${label} contains duplicate entry ${show(item)}` }
    seen.add(item)
    out.push(item)
  }
  return { ok: true, value: out }
}

function validateLimits(raw) {
  if (raw === undefined) return { ok: true, value: { ...DEFAULT_LIMITS } }
  if (!isObject(raw)) return { ok: false, reason: 'limits must be an object' }
  const unknown = findUnknownKey(raw, LIMITS_KEYS)
  if (unknown !== undefined) return { ok: false, reason: `limits declares unknown key ${show(unknown)}` }

  const checks = [
    ['max_hops', raw.max_hops ?? DEFAULT_LIMITS.max_hops, 1, MAX_LIMIT_HOPS],
    ['default_max_revisits', raw.default_max_revisits ?? DEFAULT_LIMITS.default_max_revisits, 1, MAX_LIMIT_REVISITS],
    ['stagnation_threshold', raw.stagnation_threshold ?? DEFAULT_LIMITS.stagnation_threshold, 1, MAX_LIMIT_STAGNATION],
  ]
  const out = {}
  for (const [key, val, min, max] of checks) {
    if (!Number.isInteger(val) || val < min || val > max) {
      return { ok: false, reason: `limits.${key} must be an integer between ${min} and ${max}` }
    }
    out[key] = val
  }
  return { ok: true, value: out }
}

function validateAgents(rawAgents) {
  if (!isObject(rawAgents) || Object.keys(rawAgents).length === 0) {
    return { ok: false, reason: 'agents must be a non-empty object' }
  }
  const agents = {}
  for (const agentId of Object.keys(rawAgents).sort()) {
    if (!AGENT_ID_RE.test(agentId)) return { ok: false, reason: `invalid agent id ${show(agentId)}` }
    const raw = rawAgents[agentId]
    if (!isObject(raw)) return { ok: false, reason: `agent ${agentId} must be an object` }
    const unknown = findUnknownKey(raw, AGENT_KEYS)
    if (unknown !== undefined) return { ok: false, reason: `agent ${agentId} declares unknown key ${show(unknown)}` }

    if (!isBoundedText(raw.role)) return { ok: false, reason: `agent ${agentId} has invalid role` }
    if (!AGENT_ADAPTERS.has(raw.adapter)) {
      return { ok: false, reason: `agent ${agentId} has unknown adapter ${show(raw.adapter)}` }
    }
    if (!isBoundedText(raw.model)) return { ok: false, reason: `agent ${agentId} has invalid model` }
    if (isProhibitedModel(raw.model)) {
      return { ok: false, reason: `agent ${agentId} declares prohibited model ${show(raw.model)}` }
    }
    if (!EXECUTION_MODES.has(raw.execution_mode)) {
      return { ok: false, reason: `agent ${agentId} has invalid execution_mode ${show(raw.execution_mode)}` }
    }

    const normalized = {
      role: raw.role,
      adapter: raw.adapter,
      model: raw.model,
      execution_mode: raw.execution_mode,
    }
    if (raw.reasoning_effort !== undefined) {
      if (raw.adapter === 'agy') {
        return { ok: false, reason: `agent ${agentId} sets reasoning_effort, which is unsupported on agy` }
      }
      if (!isBoundedText(raw.reasoning_effort, EFFORT_MAX)) {
        return { ok: false, reason: `agent ${agentId} has invalid reasoning_effort` }
      }
      normalized.reasoning_effort = raw.reasoning_effort
    }
    agents[agentId] = normalized
  }
  return { ok: true, value: agents }
}

function validateNode(nodeId, raw, agents) {
  if (!AGENT_ID_RE.test(nodeId)) return { ok: false, reason: `invalid node id ${show(nodeId)}` }
  if (!isObject(raw)) return { ok: false, reason: `node ${nodeId} must be an object` }
  if (!NODE_TYPES.has(raw.type)) return { ok: false, reason: `node ${nodeId} has unknown type ${show(raw.type)}` }

  const unknown = findUnknownKey(raw, NODE_ALLOWED_KEYS[raw.type])
  if (unknown !== undefined) return { ok: false, reason: `node ${nodeId} (${raw.type}) declares unknown key ${show(unknown)}` }

  if (raw.type === 'agent') {
    if (typeof raw.agent !== 'string' || !(raw.agent in agents)) {
      return { ok: false, reason: `node ${nodeId} references unknown agent ${show(raw.agent)}` }
    }
    const outcomes = validateUniqueStringList(raw.outcomes, `node ${nodeId}.outcomes`)
    if (!outcomes.ok) return outcomes
    const node = { type: 'agent', agent: raw.agent, outcomes: outcomes.value }
    if (raw.outputs !== undefined) {
      const outputs = validateUniqueStringList(raw.outputs, `node ${nodeId}.outputs`, { allowEmpty: true })
      if (!outputs.ok) return outputs
      node.outputs = outputs.value
    }
    return { ok: true, value: node }
  }

  if (raw.type === 'command') {
    if (!Array.isArray(raw.command) || raw.command.length === 0) {
      return { ok: false, reason: `node ${nodeId}.command must be a non-empty array` }
    }
    for (const arg of raw.command) {
      if (typeof arg !== 'string' || arg.length === 0 || hasControlChar(arg)) {
        return { ok: false, reason: `node ${nodeId}.command contains invalid argument ${show(arg)}` }
      }
    }
    const outcomes = validateUniqueStringList(raw.outcomes ?? ['pass', 'fail'], `node ${nodeId}.outcomes`)
    if (!outcomes.ok) return outcomes
    for (const outcome of outcomes.value) {
      if (!COMMAND_ALLOWED_OUTCOMES.has(outcome)) {
        return { ok: false, reason: `node ${nodeId} (command) outcome ${show(outcome)} must be one of pass, fail` }
      }
    }
    return { ok: true, value: { type: 'command', command: [...raw.command], outcomes: outcomes.value } }
  }

  if (raw.type === 'review_gate') {
    if (!REVIEW_GATE_KINDS.has(raw.kind)) {
      return { ok: false, reason: `node ${nodeId} (review_gate) has invalid kind ${show(raw.kind)}` }
    }
    const outcomes = validateUniqueStringList(
      raw.outcomes ?? [...REVIEW_GATE_REQUIRED_OUTCOMES],
      `node ${nodeId}.outcomes`,
    )
    if (!outcomes.ok) return outcomes
    for (const required of REVIEW_GATE_REQUIRED_OUTCOMES) {
      if (!outcomes.value.includes(required)) {
        return { ok: false, reason: `node ${nodeId} (review_gate) must declare outcome ${show(required)}` }
      }
    }
    return { ok: true, value: { type: 'review_gate', kind: raw.kind, outcomes: outcomes.value } }
  }

  if (raw.type === 'human_gate') {
    if (!HUMAN_GATE_KINDS.has(raw.kind)) {
      return { ok: false, reason: `node ${nodeId} (human_gate) has invalid kind ${show(raw.kind)}` }
    }
    const outcomes = validateUniqueStringList(raw.outcomes, `node ${nodeId}.outcomes`)
    if (!outcomes.ok) return outcomes
    const node = { type: 'human_gate', kind: raw.kind, outcomes: outcomes.value }
    if (raw.artifact !== undefined) {
      if (!isBoundedText(raw.artifact)) return { ok: false, reason: `node ${nodeId}.artifact is invalid` }
      node.artifact = raw.artifact
    }
    return { ok: true, value: node }
  }

  if (raw.type === 'gate') {
    if (!GATE_KINDS.has(raw.kind)) {
      return { ok: false, reason: `node ${nodeId} (gate) has invalid kind ${show(raw.kind)}` }
    }
    const outcomes = validateUniqueStringList(raw.outcomes, `node ${nodeId}.outcomes`)
    if (!outcomes.ok) return outcomes
    return { ok: true, value: { type: 'gate', kind: raw.kind, outcomes: outcomes.value } }
  }

  // terminal
  if (!TERMINAL_STATUSES.has(raw.status)) {
    return { ok: false, reason: `node ${nodeId} (terminal) has invalid status ${show(raw.status)}` }
  }
  return { ok: true, value: { type: 'terminal', status: raw.status } }
}

function findDagCycle(nodeIds, dagEdges) {
  const adj = new Map(nodeIds.map((id) => [id, []]))
  for (const edge of dagEdges) {
    adj.get(edge.from)?.push(edge.to)
  }
  const state = new Map() // 0/undefined=unvisited, 1=visiting, 2=done
  const stack = []
  function dfs(u) {
    state.set(u, 1)
    stack.push(u)
    for (const v of adj.get(u) ?? []) {
      const s = state.get(v)
      if (s === 1) {
        const idx = stack.indexOf(v)
        return [...stack.slice(idx), v]
      }
      if (!s) {
        const cycle = dfs(v)
        if (cycle) return cycle
      }
    }
    stack.pop()
    state.set(u, 2)
    return null
  }
  for (const id of nodeIds) {
    if (!state.get(id)) {
      const cycle = dfs(id)
      if (cycle) return cycle
    }
  }
  return null
}

function longestDagPath(reachableIds, dagEdges) {
  const adj = new Map([...reachableIds].map((id) => [id, []]))
  const indeg = new Map([...reachableIds].map((id) => [id, 0]))
  for (const edge of dagEdges) {
    if (reachableIds.has(edge.from) && reachableIds.has(edge.to)) {
      adj.get(edge.from).push(edge.to)
      indeg.set(edge.to, (indeg.get(edge.to) ?? 0) + 1)
    }
  }
  const dist = new Map([...reachableIds].map((id) => [id, 0]))
  const queue = [...reachableIds].filter((id) => indeg.get(id) === 0)
  let maxLen = 0
  while (queue.length > 0) {
    const u = queue.shift()
    const du = dist.get(u) ?? 0
    if (du > maxLen) maxLen = du
    for (const v of adj.get(u) ?? []) {
      if (du + 1 > (dist.get(v) ?? 0)) dist.set(v, du + 1)
      indeg.set(v, indeg.get(v) - 1)
      if (indeg.get(v) === 0) queue.push(v)
    }
  }
  return maxLen
}

function shortestPathDist(start, target, edges) {
  if (start === target) return 0
  const adj = new Map()
  for (const edge of edges) {
    if (!adj.has(edge.from)) adj.set(edge.from, [])
    adj.get(edge.from).push(edge.to)
  }
  const dist = new Map([[start, 0]])
  const queue = [start]
  while (queue.length > 0) {
    const u = queue.shift()
    const d = dist.get(u)
    for (const v of adj.get(u) ?? []) {
      if (v === target) return d + 1
      if (!dist.has(v)) {
        dist.set(v, d + 1)
        queue.push(v)
      }
    }
  }
  return null
}

function validateWorkflow(workflowId, raw, agents, limits) {
  if (!GRAPH_ID_RE.test(workflowId)) return { ok: false, reason: `invalid workflow id ${show(workflowId)}` }
  if (!isObject(raw)) return { ok: false, reason: `workflow ${workflowId} must be an object` }
  const unknown = findUnknownKey(raw, WORKFLOW_KEYS)
  if (unknown !== undefined) return { ok: false, reason: `workflow ${workflowId} declares unknown key ${show(unknown)}` }

  const worktreePolicy = raw.worktree_policy ?? 'token_isolated'
  if (!WORKTREE_POLICIES.has(worktreePolicy)) {
    return { ok: false, reason: `workflow ${workflowId} has invalid worktree_policy ${show(worktreePolicy)}` }
  }
  if (!isObject(raw.nodes) || Object.keys(raw.nodes).length === 0) {
    return { ok: false, reason: `workflow ${workflowId}.nodes must be a non-empty object` }
  }
  if (!Array.isArray(raw.edges)) {
    return { ok: false, reason: `workflow ${workflowId}.edges must be an array` }
  }

  const nodes = {}
  for (const nodeId of Object.keys(raw.nodes).sort()) {
    const res = validateNode(nodeId, raw.nodes[nodeId], agents)
    if (!res.ok) return { ok: false, reason: `workflow ${workflowId}: ${res.reason}` }
    nodes[nodeId] = res.value
  }

  if (typeof raw.entry !== 'string' || !(raw.entry in nodes)) {
    return { ok: false, reason: `workflow ${workflowId} entry ${show(raw.entry)} does not exist in nodes` }
  }
  if (nodes[raw.entry].type === 'terminal') {
    return { ok: false, reason: `workflow ${workflowId} entry ${raw.entry} cannot be a terminal node` }
  }

  const edges = []
  const seenFromWhen = new Set()
  const outgoingByNode = new Map(Object.keys(nodes).map((id) => [id, []]))
  const reverseAdj = new Map(Object.keys(nodes).map((id) => [id, []]))

  for (const rawEdge of raw.edges) {
    if (!isObject(rawEdge)) return { ok: false, reason: `workflow ${workflowId} edge must be an object` }
    const unknownEdge = findUnknownKey(rawEdge, EDGE_KEYS)
    if (unknownEdge !== undefined) {
      return { ok: false, reason: `workflow ${workflowId} edge declares unknown key ${show(unknownEdge)}` }
    }
    const { from, to, when } = rawEdge
    if (typeof from !== 'string' || !(from in nodes)) {
      return { ok: false, reason: `workflow ${workflowId} edge references unknown from node ${show(from)}` }
    }
    if (typeof to !== 'string' || !(to in nodes)) {
      return { ok: false, reason: `workflow ${workflowId} edge references unknown to node ${show(to)}` }
    }
    if (nodes[from].type === 'terminal') {
      return { ok: false, reason: `workflow ${workflowId} terminal node ${from} cannot have outgoing edges` }
    }
    if (typeof when !== 'string' || !nodes[from].outcomes.includes(when)) {
      return { ok: false, reason: `workflow ${workflowId} edge ${from} -> ${to} has undeclared outcome when=${show(when)}` }
    }
    const pairKey = `${from}\0${when}`
    if (seenFromWhen.has(pairKey)) {
      return { ok: false, reason: `workflow ${workflowId} declares duplicate outgoing edge for (${from}, ${when})` }
    }
    seenFromWhen.add(pairKey)

    // Evidence over Attestation: an agent node cannot unilaterally declare completion.
    if (nodes[from].type === 'agent' && nodes[to].type === 'terminal' && nodes[to].status === 'completed') {
      return {
        ok: false,
        reason: `workflow ${workflowId} violates evidence over attestation: agent node ${from} cannot transition directly to completed terminal ${to}`,
      }
    }

    const edge = { from, to, when }
    if (rawEdge.max_revisits !== undefined) {
      if (!Number.isInteger(rawEdge.max_revisits) || rawEdge.max_revisits < 1 || rawEdge.max_revisits > MAX_LIMIT_REVISITS) {
        return { ok: false, reason: `workflow ${workflowId} edge ${from} -> ${to} max_revisits must be an integer between 1 and ${MAX_LIMIT_REVISITS}` }
      }
      edge.max_revisits = rawEdge.max_revisits
    }
    edges.push(edge)
    outgoingByNode.get(from).push(edge)
    reverseAdj.get(to).push(from)
  }

  // Reachability from entry
  const reachable = new Set([raw.entry])
  const queue = [raw.entry]
  while (queue.length > 0) {
    const u = queue.shift()
    for (const edge of outgoingByNode.get(u) ?? []) {
      if (!reachable.has(edge.to)) {
        reachable.add(edge.to)
        queue.push(edge.to)
      }
    }
  }

  // Outcome coverage for all reachable non-terminal nodes
  for (const nodeId of [...reachable].sort()) {
    const node = nodes[nodeId]
    if (node.type === 'terminal') continue
    const covered = new Set((outgoingByNode.get(nodeId) ?? []).map((e) => e.when))
    for (const outcome of node.outcomes) {
      if (!covered.has(outcome)) {
        return {
          ok: false,
          reason: `workflow ${workflowId} node ${nodeId} is missing outgoing edge for outcome ${show(outcome)}`,
        }
      }
    }
  }

  // Feedback Arc Set: edges without max_revisits must form a DAG
  const reachableList = [...reachable].sort()
  const dagEdges = edges.filter((e) => e.max_revisits === undefined && reachable.has(e.from) && reachable.has(e.to))
  const cycle = findDagCycle(reachableList, dagEdges)
  if (cycle) {
    return {
      ok: false,
      reason: `workflow ${workflowId} contains an unbounded cycle (${cycle.join(' -> ')}) — add max_revisits to break it`,
    }
  }

  // All reachable nodes must have a path to at least one terminal node
  const canReachTerminal = new Set()
  const revQueue = []
  for (const [nodeId, node] of Object.entries(nodes)) {
    if (node.type === 'terminal') {
      canReachTerminal.add(nodeId)
      revQueue.push(nodeId)
    }
  }
  while (revQueue.length > 0) {
    const v = revQueue.shift()
    for (const u of reverseAdj.get(v) ?? []) {
      if (!canReachTerminal.has(u)) {
        canReachTerminal.add(u)
        revQueue.push(u)
      }
    }
  }
  for (const nodeId of reachableList) {
    if (!canReachTerminal.has(nodeId)) {
      return {
        ok: false,
        reason: `workflow ${workflowId} node ${nodeId} is a dead-end with no path to any terminal node`,
      }
    }
  }

  // Budget coherence warning (longest DAG path + bounded cycle worst-case)
  const warnings = []
  const basePath = longestDagPath(reachable, dagEdges)
  let revisitHops = 0
  for (const edge of edges) {
    if (edge.max_revisits === undefined || !reachable.has(edge.from) || !reachable.has(edge.to)) continue
    const forward = shortestPathDist(edge.to, edge.from, dagEdges) ?? shortestPathDist(edge.to, edge.from, edges) ?? 1
    revisitHops += edge.max_revisits * (forward + 1)
  }
  const worstCaseHops = basePath + revisitHops
  if (worstCaseHops > limits.max_hops) {
    warnings.push(
      `workflow ${workflowId} worst-case hops (${worstCaseHops}) exceed limits.max_hops (${limits.max_hops})`,
    )
  }

  return {
    ok: true,
    warnings,
    value: {
      entry: raw.entry,
      worktree_policy: worktreePolicy,
      nodes,
      edges,
    },
  }
}

export function validateAgentWorkflow(raw) {
  if (!isObject(raw)) return invalid('workflow declaration must be a JSON object')
  const unknown = findUnknownKey(raw, TOP_LEVEL_KEYS)
  if (unknown !== undefined) return invalid(`workflow declaration contains unknown key ${show(unknown)}`)

  if (raw.schema !== AGENT_WORKFLOW_SCHEMA) {
    return invalid(`schema must be ${show(AGENT_WORKFLOW_SCHEMA)}, got ${show(raw.schema)}`)
  }
  if (raw.version !== AGENT_WORKFLOW_VERSION) {
    return invalid(`version must be ${AGENT_WORKFLOW_VERSION}, got ${show(raw.version)}`)
  }
  if (raw.mode !== 'agent') {
    return invalid(`mode must be "agent", got ${show(raw.mode)}`)
  }
  if (typeof raw.project_id !== 'string' || !GRAPH_ID_RE.test(raw.project_id)) {
    return invalid(`project_id ${show(raw.project_id)} is invalid`)
  }

  const limitsRes = validateLimits(raw.limits)
  if (!limitsRes.ok) return invalid(limitsRes.reason)

  const agentsRes = validateAgents(raw.agents)
  if (!agentsRes.ok) return invalid(agentsRes.reason)

  if (!isObject(raw.workflows) || Object.keys(raw.workflows).length === 0) {
    return invalid('workflows must be a non-empty object')
  }

  const workflows = {}
  const warnings = []
  for (const workflowId of Object.keys(raw.workflows).sort()) {
    const wfRes = validateWorkflow(workflowId, raw.workflows[workflowId], agentsRes.value, limitsRes.value)
    if (!wfRes.ok) return invalid(wfRes.reason)
    workflows[workflowId] = wfRes.value
    warnings.push(...wfRes.warnings)
  }

  const normalized = {
    schema: AGENT_WORKFLOW_SCHEMA,
    version: AGENT_WORKFLOW_VERSION,
    mode: 'agent',
    project_id: raw.project_id,
    limits: limitsRes.value,
    agents: agentsRes.value,
    workflows,
  }
  return {
    ok: true,
    value: { ...normalized, source_digest: deriveWorkflowGraphDigest(normalized) },
    warnings,
    reason: null,
  }
}

export function buildDefaultAgentWorkflow({
  projectId = 'my-project',
  agents,
  verifyCommand = ['node', '--test'],
} = {}) {
  const resolvedAgents = agents ?? {
    analyst: {
      role: 'bmad-analyst',
      adapter: 'claude',
      model: 'claude-opus-5-5',
      execution_mode: 'read-only',
    },
    architect: {
      role: 'bmad-architect',
      adapter: 'claude',
      model: 'claude-opus-5-5',
      execution_mode: 'read-only',
    },
    dev: {
      role: 'bmad-dev',
      adapter: 'codex',
      model: 'gpt-6-luna',
      reasoning_effort: 'max',
      execution_mode: 'write',
    },
  }

  return {
    schema: AGENT_WORKFLOW_SCHEMA,
    version: AGENT_WORKFLOW_VERSION,
    mode: 'agent',
    project_id: projectId,
    limits: { ...DEFAULT_LIMITS },
    agents: resolvedAgents,
    workflows: {
      'party-auto': {
        entry: 'spec_check',
        worktree_policy: 'token_isolated',
        nodes: {
          spec_check: { type: 'gate', kind: 'spec_presence', outcomes: ['spec_exists', 'missing_spec'] },
          spec_author: {
            type: 'agent',
            agent: 'analyst',
            outputs: ['spec_draft'],
            outcomes: ['spec_ready', 'needs_input', 'blocked'],
          },
          grill_gate_spec: {
            type: 'human_gate',
            kind: 'grill',
            artifact: 'spec_draft',
            outcomes: ['approved', 'revise', 'rejected'],
          },
          plan: { type: 'agent', agent: 'architect', outcomes: ['plan_ready', 'blocked'] },
          plan_review: { type: 'review_gate', kind: 'plan_review', outcomes: ['pass', 'blocking', 'blocked'] },
          grill_gate_plan: { type: 'human_gate', kind: 'grill', outcomes: ['approved', 'revise_plan', 'rejected'] },
          implement: { type: 'agent', agent: 'dev', outcomes: ['done', 'blocked'] },
          verify: { type: 'command', command: [...verifyCommand], outcomes: ['pass', 'fail'] },
          completion_review: {
            type: 'review_gate',
            kind: 'completion_review',
            outcomes: ['pass', 'blocking', 'blocked'],
          },
          done: { type: 'terminal', status: 'completed' },
          halted: { type: 'terminal', status: 'blocked' },
        },
        edges: [
          { from: 'spec_check', to: 'plan', when: 'spec_exists' },
          { from: 'spec_check', to: 'spec_author', when: 'missing_spec' },

          { from: 'spec_author', to: 'grill_gate_spec', when: 'needs_input' },
          { from: 'spec_author', to: 'grill_gate_spec', when: 'spec_ready' },
          { from: 'spec_author', to: 'halted', when: 'blocked' },
          { from: 'grill_gate_spec', to: 'spec_author', when: 'revise', max_revisits: 3 },
          { from: 'grill_gate_spec', to: 'plan', when: 'approved' },
          { from: 'grill_gate_spec', to: 'halted', when: 'rejected' },

          { from: 'plan', to: 'plan_review', when: 'plan_ready' },
          { from: 'plan', to: 'halted', when: 'blocked' },

          { from: 'plan_review', to: 'grill_gate_plan', when: 'pass' },
          { from: 'plan_review', to: 'plan', when: 'blocking', max_revisits: 2 },
          { from: 'plan_review', to: 'halted', when: 'blocked' },

          { from: 'grill_gate_plan', to: 'implement', when: 'approved' },
          { from: 'grill_gate_plan', to: 'plan', when: 'revise_plan', max_revisits: 2 },
          { from: 'grill_gate_plan', to: 'halted', when: 'rejected' },

          { from: 'implement', to: 'verify', when: 'done' },
          { from: 'implement', to: 'halted', when: 'blocked' },

          { from: 'verify', to: 'completion_review', when: 'pass' },
          { from: 'verify', to: 'implement', when: 'fail', max_revisits: 3 },

          { from: 'completion_review', to: 'done', when: 'pass' },
          { from: 'completion_review', to: 'implement', when: 'blocking', max_revisits: 2 },
          { from: 'completion_review', to: 'halted', when: 'blocked' },
        ],
      },
      'quick-fix': {
        entry: 'implement',
        worktree_policy: 'token_isolated',
        nodes: {
          implement: { type: 'agent', agent: 'dev', outcomes: ['done', 'blocked'] },
          verify: { type: 'command', command: [...verifyCommand], outcomes: ['pass', 'fail'] },
          completion_review: {
            type: 'review_gate',
            kind: 'completion_review',
            outcomes: ['pass', 'blocking', 'blocked'],
          },
          done: { type: 'terminal', status: 'completed' },
          halted: { type: 'terminal', status: 'blocked' },
        },
        edges: [
          { from: 'implement', to: 'verify', when: 'done' },
          { from: 'implement', to: 'halted', when: 'blocked' },
          { from: 'verify', to: 'completion_review', when: 'pass' },
          { from: 'verify', to: 'implement', when: 'fail', max_revisits: 5 },
          { from: 'completion_review', to: 'done', when: 'pass' },
          { from: 'completion_review', to: 'implement', when: 'blocking', max_revisits: 3 },
          { from: 'completion_review', to: 'halted', when: 'blocked' },
        ],
      },
    },
  }
}

export function readAgentWorkflow(repo) {
  const filePath = join(repo, '.tmux-teams', AGENT_WORKFLOW_FILE)
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, absent: true, value: null, warnings: [], source: 'absent', reason: `${AGENT_WORKFLOW_FILE} is absent` }
    }
    return {
      ok: false,
      absent: false,
      value: null,
      warnings: [],
      source: AGENT_WORKFLOW_FILE,
      reason: `${AGENT_WORKFLOW_FILE} exists but could not be read: ${error?.code || error?.message || 'unknown error'}`,
    }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (cause) {
    return {
      ok: false,
      absent: false,
      value: null,
      warnings: [],
      source: AGENT_WORKFLOW_FILE,
      reason: `${AGENT_WORKFLOW_FILE} is not valid JSON: ${cause.message}`,
    }
  }
  return { ...validateAgentWorkflow(raw), absent: false, source: AGENT_WORKFLOW_FILE }
}

export function resolveProjectWorkflowMode(repo, { mode } = {}) {
  const dir = join(repo, '.tmux-teams')
  const hasAgent = existsSync(join(dir, AGENT_WORKFLOW_FILE))
  const hasTeamGraph = existsSync(join(dir, WORKFLOW_GRAPH_FILE))
  const hasLegacyTeamGraph = existsSync(join(dir, LEGACY_WORKFLOW_GRAPH_FILE))
  const hasTeam = hasTeamGraph || hasLegacyTeamGraph

  if (mode !== undefined && mode !== null) {
    if (mode !== 'agent' && mode !== 'team') {
      return {
        ok: false,
        mode: null,
        hasAgent,
        hasTeam,
        file: null,
        reason: `unknown mode ${show(mode)} — expected "agent" or "team"`,
      }
    }
    if (mode === 'agent') {
      if (!hasAgent) {
        return {
          ok: false,
          mode: 'agent',
          hasAgent,
          hasTeam,
          file: null,
          reason: `mode "agent" requested but .tmux-teams/${AGENT_WORKFLOW_FILE} is absent`,
        }
      }
      return { ok: true, mode: 'agent', hasAgent, hasTeam, file: AGENT_WORKFLOW_FILE, reason: null }
    }
    if (!hasTeam) {
      return {
        ok: false,
        mode: 'team',
        hasAgent,
        hasTeam,
        file: null,
        reason: `mode "team" requested but .tmux-teams/${WORKFLOW_GRAPH_FILE} is absent`,
      }
    }
    const teamFile = hasTeamGraph ? WORKFLOW_GRAPH_FILE : LEGACY_WORKFLOW_GRAPH_FILE
    return { ok: true, mode: 'team', hasAgent, hasTeam, file: teamFile, reason: null }
  }

  if (hasAgent) {
    return { ok: true, mode: 'agent', hasAgent, hasTeam, file: AGENT_WORKFLOW_FILE, reason: null }
  }
  if (hasTeam) {
    const teamFile = hasTeamGraph ? WORKFLOW_GRAPH_FILE : LEGACY_WORKFLOW_GRAPH_FILE
    return { ok: true, mode: 'team', hasAgent, hasTeam, file: teamFile, reason: null }
  }
  return { ok: true, mode: 'none', hasAgent: false, hasTeam: false, file: null, reason: null }
}

function parseCliArgs(argv) {
  const [command, repoArg, ...rest] = argv
  let json = false
  let mode
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i]
    if (flag === '--json') json = true
    else if (flag === '--mode') {
      mode = rest[i + 1]
      if (mode === undefined) return { error: 'missing value for --mode' }
      i += 1
    } else {
      return { error: `unknown argument ${show(flag)}` }
    }
  }
  return { command, repoArg, json, mode }
}

function runCli(argv) {
  const parsed = parseCliArgs(argv)
  if (parsed.error) {
    process.stderr.write(`usage: agent-workflow.mjs <check|mode> <repo> [--mode agent|team] [--json]\n${parsed.error}\n`)
    process.exit(2)
  }
  const { command, repoArg, json, mode } = parsed
  if (!command || !repoArg || (command !== 'check' && command !== 'mode')) {
    process.stderr.write('usage: agent-workflow.mjs <check|mode> <repo> [--mode agent|team] [--json]\n')
    process.exit(2)
  }
  const repo = resolve(repoArg)

  if (command === 'check') {
    const result = readAgentWorkflow(repo)
    if (json) {
      process.stdout.write(`${JSON.stringify(result)}\n`)
    } else if (!result.ok) {
      process.stderr.write(`error (${result.source}): ${result.reason}\n`)
    } else {
      const wfCount = Object.keys(result.value.workflows).length
      const agentCount = Object.keys(result.value.agents).length
      process.stdout.write(`ok (${result.source}): ${wfCount} workflows, ${agentCount} agents, digest ${result.value.source_digest}\n`)
      for (const warning of result.warnings) {
        process.stderr.write(`warning: ${warning}\n`)
      }
    }
    process.exit(result.ok ? 0 : 1)
  }

  const resolved = resolveProjectWorkflowMode(repo, { mode })
  if (json) {
    process.stdout.write(`${JSON.stringify(resolved)}\n`)
  } else if (!resolved.ok) {
    process.stderr.write(`error: ${resolved.reason}\n`)
  } else {
    process.stdout.write(`${resolved.mode}${resolved.file ? ` (${resolved.file})` : ''}\n`)
  }
  process.exit(resolved.ok ? 0 : 1)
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
