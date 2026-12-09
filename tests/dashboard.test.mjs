// dashboard.test.mjs — tests for live dashboard state collection, HTML rendering,
// HTTP server endpoints, and detached server lifecycle.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
  DASHBOARD_HTML_FILE,
  DASHBOARD_STATE_FILE,
  analyzeWorkflowGraph,
  collectDashboardState,
  computeProjectKey,
  ensureDashboard,
  openBrowserUrl,
  readDashboardRegistry,
  registerDashboardProject,
  renderDashboardHtml,
  renderWorkflowDiagramSvg,
  resolvePrimaryProjectRoot,
  startDashboardServer,
  stopDashboard,
  writeDashboardSnapshot,
} from '../plugins/tmux-teams/skills/tmux-teams/scripts/dashboard.mjs'
import { runAgentWorkflow } from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-loop-runner.mjs'
import { executeTaskRun } from '../plugins/tmux-teams/skills/tmux-teams/scripts/task-run.mjs'
import { generateDefaultWorkflow, generateSubagents } from '../plugins/tmux-teams/skills/tmux-teams-setup/scripts/subagent-generator.mjs'

async function withTempProject(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    stopDashboard(dir)
    rmSync(dir, { recursive: true, force: true })
  }
}

test('collectDashboardState counts workflows, unique subagents, files across harnesses, and live runs', async () => {
  await withTempProject('dash-state-', async (repo) => {
    generateSubagents({
      projectRoot: repo,
      scope: 'project',
      roster: 'core',
      harnesses: ['claude', 'codex', 'opencode'],
      dryRun: false,
    })
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    // Seed one unrelated AGY skill that must NOT be counted as a persona subagent
    const nonPersonaSkill = join(repo, '.agents', 'skills', 'custom-helper')
    mkdirSync(nonPersonaSkill, { recursive: true })
    writeFileSync(join(nonPersonaSkill, 'SKILL.md'), '---\nname: custom-helper\n---\nhelper\n', 'utf8')

    // Run quick-fix with deterministic mock executors so ledger contains 1 completed run
    const runRes = await runAgentWorkflow(repo, {
      tokenId: 'tok_dash_e2e',
      workflowId: 'quick-fix',
      prompt: 'Add hello()',
      executors: {
        execAgent: ({ nodeId, agentSpec }) => ({
          ok: true,
          outbox_text: `done ${nodeId}\nAGENT_VERDICT: done\n`,
          verdict: 'done',
          receipt_identity: `${agentSpec.model} (matched)`,
        }),
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(runRes.status, 'completed')

    const state = collectDashboardState(repo)
    assert.equal(state.schema, 'tmux-teams.dashboard')
    assert.equal(state.mode, 'agent')
    assert.equal(state.counts.workflows, 2)
    assert.equal(state.counts.unique_subagents, 7)
    assert.equal(state.counts.subagent_files, 21)
    assert.deepEqual(state.counts.harnesses, ['claude', 'codex', 'opencode'])
    assert.equal(state.counts.runs_total, 1)
    assert.equal(state.counts.runs_completed, 1)
    assert.equal(state.runs[0].token_id, 'tok_dash_e2e')
    assert.equal(state.runs[0].latest_receipt, 'claude-opus-5-5 (matched)')

    const devAgent = state.subagents.find((s) => s.id === 'bmad-dev')
    assert.ok(devAgent)
    assert.ok(devAgent.skills.includes('bmad-agent-dev'))
    assert.ok(devAgent.scripts.some((sc) => sc.id === 'task-run'))
  })
})

test('renderDashboardHtml and startDashboardServer serve live state and escape XSS payloads', async () => {
  await withTempProject('dash-srv-', async (repo) => {
    generateSubagents({
      projectRoot: repo,
      scope: 'project',
      roster: 'core',
      harnesses: ['claude'],
      dryRun: false,
    })
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    // HTML injection check in serialized state
    const state = collectDashboardState(repo)
    state.project_id = '</script><script>alert(1)</script>'
    const html = renderDashboardHtml(state)
    assert.doesNotMatch(html, /<\/script><script>alert\(1\)/)
    assert.match(html, /tmux-teams Live Dashboard/)
    assert.match(html, /bmad-dev/)
    assert.match(html, /id="diagram-modal"/)
    assert.match(html, /id="zoom-in-btn"/)
    assert.match(html, /id="zoom-out-btn"/)
    assert.match(html, /id="zoom-fit-btn"/)
    assert.match(html, /id="zoom-reset-btn"/)
    assert.match(html, /id="zoom-close-btn"/)
    assert.match(html, /data-zoom-wf/)

    const { htmlPath } = writeDashboardSnapshot(repo)
    assert.equal(existsSync(htmlPath), true)
    assert.equal(htmlPath, join(repo, '.tmux-teams', DASHBOARD_HTML_FILE))

    const srv = await startDashboardServer(repo)
    try {
      const healthRes = await fetch(`${srv.url}health`)
      assert.equal(healthRes.status, 200)
      const health = await healthRes.json()
      assert.equal(health.ok, true)

      const apiRes = await fetch(`${srv.url}api/state`)
      assert.equal(apiRes.status, 200)
      const apiJson = await apiRes.json()
      assert.equal(apiJson.counts.workflows, 2)
      assert.equal(apiJson.counts.unique_subagents, 7)

      const pageRes = await fetch(srv.url)
      assert.equal(pageRes.status, 200)
      const pageBody = await pageRes.text()
      assert.match(pageBody, /party-auto/)
    } finally {
      await srv.close()
    }
  })
})

test('ensureDashboard spawns once, reuses healthy server, respects TMUX_TEAMS_NO_OPEN, and stops cleanly', async () => {
  await withTempProject('dash-daemon-', async (repo) => {
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    const openedUrls = []
    const testEnv = {
      ...process.env,
      TMUX_TEAMS_ALLOW_TEST_DASHBOARD: '1',
      TMUX_TEAMS_ALLOW_TEST_OPEN: '1',
    }
    delete testEnv.CI
    delete testEnv.TMUX_TEAMS_NO_OPEN
    delete testEnv.TMUX_TEAMS_NO_DASHBOARD

    const first = await ensureDashboard(repo, {
      open: true,
      env: testEnv,
      opener: (url) => { openedUrls.push(url); return true },
    })
    assert.equal(first.ok, true)
    assert.equal(first.mode, 'live')
    assert.equal(first.opened, true)
    assert.equal(first.reused, false)
    assert.ok(first.url?.startsWith('http://127.0.0.1:'))
    assert.equal(openedUrls.length, 1)
    assert.equal(existsSync(join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)), true)

    // Verify HTTP response from spawned background server
    const liveRes = await fetch(`${first.url}api/state`)
    assert.equal(liveRes.status, 200)
    const liveData = await liveRes.json()
    assert.equal(liveData.counts.workflows, 2)

    // Second ensure with open=false reuses existing PID without launching another server
    const second = await ensureDashboard(repo, {
      open: false,
      env: testEnv,
      opener: (url) => { openedUrls.push(url); return true },
    })
    assert.equal(second.reused, true)
    assert.equal(second.pid, first.pid)
    assert.equal(second.opened, false)
    assert.equal(openedUrls.length, 1)

    const stopped = stopDashboard(repo)
    assert.equal(stopped.ok, true)
    assert.equal(stopped.stopped, true)
    assert.equal(existsSync(join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)), false)
  })
})

test('analyzeWorkflowGraph and renderWorkflowDiagramSvg distinguish loopable workflows from acyclic DAG workflows', async () => {
  await withTempProject('dash-diagram-', async (repo) => {
    // Generate default workflow.json (party-auto + quick-fix = 2 loopable workflows)
    // and add one acyclic agent workflow (linear-audit) + one classic team route
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })
    const wfPath = join(repo, '.tmux-teams', 'workflow.json')
    const wfJson = JSON.parse(readFileSync(wfPath, 'utf8'))
    wfJson.workflows['linear-audit'] = {
      entry: 'audit',
      worktree_policy: 'token_isolated',
      nodes: {
        audit: { type: 'agent', agent: 'analyst', outcomes: ['ready', 'blocked'] },
        verify: { type: 'command', command: ['npm', 'test'], outcomes: ['pass', 'fail'] },
        done: { type: 'terminal', status: 'completed' },
        halted: { type: 'terminal', status: 'blocked' },
      },
      edges: [
        { from: 'audit', to: 'verify', when: 'ready' },
        { from: 'audit', to: 'halted', when: 'blocked' },
        { from: 'verify', to: 'done', when: 'pass' },
        { from: 'verify', to: 'halted', when: 'fail' },
      ],
    }
    writeFileSync(wfPath, JSON.stringify(wfJson, null, 2), 'utf8')
    writeFileSync(join(repo, '.tmux-teams', 'graph.json'), JSON.stringify({
      routes: { release: ['team-build', 'team-qa'] },
    }, null, 2), 'utf8')

    const state = collectDashboardState(repo)
    assert.equal(state.counts.workflows, 4)
    assert.equal(state.counts.loopable_workflows, 2)
    assert.equal(state.counts.dag_workflows, 2)

    const partyWf = state.workflows.find((w) => w.id === 'party-auto')
    assert.equal(partyWf.has_loops, true)
    assert.equal(partyWf.topology, 'loopable')
    assert.equal(partyWf.loop_count, 5)
    const partySvg = renderWorkflowDiagramSvg(partyWf, { activeNodeId: 'implement' })
    assert.match(partySvg, /data-has-loops="true"/)
    assert.match(partySvg, /data-loop-count="5"/)
    assert.equal((partySvg.match(/data-edge-kind="loop"/g) ?? []).length, 5)
    assert.match(partySvg, /data-edge-kind="skip"/)

    const quickFixWf = state.workflows.find((w) => w.id === 'quick-fix')
    assert.equal(quickFixWf.has_loops, true)
    assert.equal(quickFixWf.loop_count, 2)
    const quickSvg = renderWorkflowDiagramSvg(quickFixWf)
    assert.equal((quickSvg.match(/data-edge-kind="loop"/g) ?? []).length, 2)

    const linearWf = state.workflows.find((w) => w.id === 'linear-audit')
    assert.equal(linearWf.has_loops, false)
    assert.equal(linearWf.topology, 'dag')
    assert.equal(linearWf.loop_count, 0)
    const linearSvg = renderWorkflowDiagramSvg(linearWf)
    assert.match(linearSvg, /data-has-loops="false"/)
    assert.match(linearSvg, /data-topology="dag"/)
    assert.equal((linearSvg.match(/data-edge-kind="loop"/g) ?? []).length, 0)
    assert.match(linearSvg, /Acyclic DAG \(no loops\)/)

    const teamWf = state.workflows.find((w) => w.id === 'team:release')
    assert.equal(teamWf.has_loops, false)
    assert.equal(teamWf.topology, 'dag')
    const teamSvg = renderWorkflowDiagramSvg(teamWf)
    assert.match(teamSvg, /data-has-loops="false"/)
    assert.equal((teamSvg.match(/data-edge-kind="loop"/g) ?? []).length, 0)

    // Direct analyzeWorkflowGraph check on cyclic vs non-cyclic graphs
    const cyclic = analyzeWorkflowGraph({
      entry: 'a',
      nodes: [{ id: 'a', type: 'agent' }, { id: 'b', type: 'command' }, { id: 'done', type: 'terminal', status: 'completed' }],
      edges: [
        { from: 'a', to: 'b', when: 'done' },
        { from: 'b', to: 'a', when: 'fail', max_revisits: 2 },
        { from: 'b', to: 'done', when: 'pass' },
      ],
    })
    assert.equal(cyclic.has_loops, true)
    assert.equal(cyclic.loop_count, 1)
    assert.equal(cyclic.topology, 'loopable')
  })
})

test('collectDashboardState builds 3-column Kanban (Todo specs, Doing live runs, Done) and deduplicates claimed specs', async () => {
  await withTempProject('dash-kanban-', async (repo) => {
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    // Seed 2 specs in docs/specs/: one waiting in Todo, one already claimed by a Done run
    mkdirSync(join(repo, 'docs', 'specs'), { recursive: true })
    const todoSpecRel = 'docs/specs/2026-12-09-todo-task.md'
    const doingSpecRel = 'docs/specs/other-in-progress.md'
    const doneSpecRel = 'docs/specs/2026-12-09-done-task.md'
    const doingBody = '# Spec: Active Feature\n\n- status: doing\n- workflow: party-auto\n'
    const doneBody = '# Spec: Completed Feature\n\n- status: todo\n- workflow: quick-fix\n'
    const doingHash = `sha256:${createHash('sha256').update(doingBody, 'utf8').digest('hex')}`
    const doneHash = `sha256:${createHash('sha256').update(doneBody, 'utf8').digest('hex')}`
    writeFileSync(join(repo, todoSpecRel), '# Spec: Build Export CSV\n\n- status: todo\n- workflow: quick-fix\n', 'utf8')
    writeFileSync(join(repo, doingSpecRel), doingBody, 'utf8')
    writeFileSync(join(repo, doneSpecRel), doneBody, 'utf8')

    // Run 1: completed task claiming doneSpecRel -> goes to Done (and removes doneSpecRel from Todo)
    const doneRes = await runAgentWorkflow(repo, {
      tokenId: 'tok_done_kanban',
      workflowId: 'quick-fix',
      specPath: doneSpecRel,
      specHash: doneHash,
      prompt: 'Ship completed feature',
      executors: {
        execAgent: ({ agentSpec }) => ({
          ok: true,
          outbox_text: 'done\nAGENT_VERDICT: done\n',
          verdict: 'done',
          receipt_identity: `${agentSpec.model} (matched)`,
        }),
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(doneRes.status, 'completed')

    // Run 2: paused at grill_gate_plan -> goes to Doing
    const doingRes = await runAgentWorkflow(repo, {
      tokenId: 'tok_doing_kanban',
      workflowId: 'party-auto',
      specPath: doingSpecRel,
      specHash: doingHash,
      prompt: 'Active feature in progress',
      executors: {
        execAgent: ({ agentSpec }) => ({
          ok: true,
          outbox_text: 'plan\nAGENT_VERDICT: plan_ready\n',
          verdict: 'plan_ready',
          receipt_identity: `${agentSpec.model} (matched)`,
        }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(doingRes.status, 'waiting_human')
    assert.equal(doingRes.node_id, 'grill_gate_plan')

    const state = collectDashboardState(repo)
    assert.equal(state.counts.tasks_todo, 1)
    assert.equal(state.counts.tasks_doing, 1)
    assert.equal(state.counts.tasks_done, 1)
    assert.equal(state.counts.tasks_total, 3)

    assert.equal(state.kanban.todo[0].spec_path, todoSpecRel)
    assert.equal(state.kanban.todo[0].title, 'Build Export CSV')
    assert.equal(state.kanban.todo[0].workflow_hint, 'quick-fix')
    assert.equal(state.kanban.doing[0].token_id, 'tok_doing_kanban')
    assert.equal(state.kanban.doing[0].current_node, 'grill_gate_plan')
    assert.equal(state.kanban.done[0].token_id, 'tok_done_kanban')
    assert.equal(state.kanban.done[0].spec_path, doneSpecRel)

    const html = renderDashboardHtml(state)
    assert.match(html, /Task Board \(Todo &rarr; Doing &rarr; Done\)/)
    assert.match(html, /id="kanban-todo"/)
    assert.match(html, /id="kanban-doing"/)
    assert.match(html, /id="kanban-done"/)
    assert.match(html, /--card-foreground/)
    assert.match(html, /--muted-foreground/)
    assert.match(html, /class="statistic"/)
    assert.match(html, /class="badge"/)
    assert.match(html, /class="btn"/)
    assert.match(html, /<details id="workflows-section" class="collapsible card">/)
    assert.match(html, /<details id="subagents-section" class="collapsible card">/)
    assert.match(html, /class="collapsible-trigger"/)
    assert.match(html, /<dialog id="diagram-modal" class="dialog" data-size="full"/)
    assert.match(html, /id="theme-toggle-btn"/)
  })
})

test('ensureDashboard rejects non-loopback SSRF URLs and stopDashboard refuses unverified PIDs', async () => {
  await withTempProject('dash-security-', async (repo) => {
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    // Fake state pointing to a dummy local server whose URL is non-loopback hostname OR wrong schema/project_root
    let hitCount = 0
    const dummySrv = createServer((_req, res) => {
      hitCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, pid: process.pid, project_root: repo }))
    })
    await new Promise((r) => dummySrv.listen(0, '127.0.0.1', r))
    const dummyPort = dummySrv.address().port
    try {
      const statePath = join(repo, '.tmux-teams', DASHBOARD_STATE_FILE)
      mkdirSync(join(repo, '.tmux-teams'), { recursive: true })

      // 1. Tampered URL using non-loopback host or credentials must NEVER be fetched and must NOT be reused
      writeFileSync(statePath, JSON.stringify({
        schema: 'tmux-teams.dashboard.server',
        pid: process.pid,
        port: dummyPort,
        url: `http://example.com:${dummyPort}/`,
        project_root: repo,
      }), 'utf8')
      const stopRes = stopDashboard(repo)
      assert.equal(stopRes.stopped, false)
      assert.equal(stopRes.reason, 'unverified_state')
      assert.equal(hitCount, 0, 'must not fetch or kill non-loopback URL')

      // 2. Even on loopback, mismatched health response / wrong schema fails closed without SIGTERM
      writeFileSync(statePath, JSON.stringify({
        schema: 'wrong.schema',
        pid: process.pid,
        port: dummyPort,
        url: `http://127.0.0.1:${dummyPort}/`,
        project_root: repo,
      }), 'utf8')
      const stopWrongSchema = stopDashboard(repo)
      assert.equal(stopWrongSchema.stopped, false)
      assert.equal(stopWrongSchema.reason, 'unverified_state')
      assert.equal(existsSync(statePath), true, 'live unverified PID state file must be preserved so server is not orphaned')

      // 3. ensureDashboard replaces invalid state cleanly without throwing or hitting non-loopback URL
      writeFileSync(statePath, JSON.stringify({
        schema: 'tmux-teams.dashboard.server',
        pid: process.pid,
        port: 9999,
        url: 'https://192.0.2.1:9999/',
        project_root: repo,
      }), 'utf8')
      const ensureRes = await ensureDashboard(repo, {
        open: false,
        env: { ...process.env, TMUX_TEAMS_ALLOW_TEST_DASHBOARD: '1', TMUX_TEAMS_NO_OPEN: '1' },
      })
      assert.equal(ensureRes.reused, false)
      assert.notEqual(ensureRes.pid, process.pid)

      // Host-header check: non-loopback Host header returns 403 Forbidden
      const badHostRes = await fetch(`${ensureRes.url}api/state`, { headers: { Host: 'evil.example.com' } }).catch(() => null)
      // fetch in undici forbids overriding Host directly cleanly via raw http; use node:http request below
      void badHostRes
      const http = await import('node:http')
      const portMatch = Number(new URL(ensureRes.url).port)
      const forbiddenStatus = await new Promise((resolveStatus) => {
        const req = http.request({ host: '127.0.0.1', port: portMatch, path: '/api/state', headers: { Host: 'evil.example.com' } }, (r) => {
          resolveStatus(r.statusCode)
        })
        req.on('error', () => resolveStatus(0))
        req.end()
      })
      assert.equal(forbiddenStatus, 403)
      stopDashboard(repo)

      // Live PID whose health probe fails preserves dashboard.json and refuses duplicate spawn
      writeFileSync(statePath, JSON.stringify({
        schema: 'tmux-teams.dashboard.server',
        pid: process.pid,
        port: 1,
        url: 'http://127.0.0.1:1/',
        project_root: repo,
      }), 'utf8')
      const unverifiedEnsure = await ensureDashboard(repo, {
        open: false,
        env: { ...process.env, TMUX_TEAMS_ALLOW_TEST_DASHBOARD: '1', TMUX_TEAMS_NO_OPEN: '1' },
      })
      assert.equal(unverifiedEnsure.ok, false)
      assert.equal(unverifiedEnsure.mode, 'unverified_existing')
      assert.equal(unverifiedEnsure.reason, 'existing_pid_unhealthy')
      assert.equal(existsSync(statePath), true, 'live PID state file must be preserved when health probe fails')
      rmSync(statePath, { force: true })

      // Symlink confinement on writeDashboardSnapshot & external stateFile confinement on startDashboardServer
      const outsideDir = mkdtempSync(join(tmpdir(), 'dash-sym-out-'))
      const outsideHtml = join(outsideDir, 'escape.html')
      const outsideState = join(outsideDir, 'nested', 'escape-state.json')
      try {
        rmSync(join(repo, '.tmux-teams', DASHBOARD_HTML_FILE), { force: true })
        symlinkSync(outsideHtml, join(repo, '.tmux-teams', DASHBOARD_HTML_FILE))
        assert.throws(() => writeDashboardSnapshot(repo), /symlink/)
        assert.equal(existsSync(outsideHtml), false)
        rmSync(join(repo, '.tmux-teams', DASHBOARD_HTML_FILE), { force: true })

        await assert.rejects(
          () => startDashboardServer(repo, { stateFile: outsideState }),
          /outside project root/,
        )
        assert.equal(existsSync(outsideState), false)
        assert.equal(existsSync(join(outsideDir, 'nested')), false)
      } finally {
        rmSync(outsideDir, { recursive: true, force: true })
      }
    } finally {
      await new Promise((r) => dummySrv.close(r))
    }
  })
})

test('collectDashboardState excludes unrun specs with declared_status doing/done from Kanban Todo', async () => {
  await withTempProject('dash-spec-status-', async (repo) => {
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', '-A'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })
    mkdirSync(join(repo, 'docs', 'specs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'specs', '01-todo.md'), '# Spec: Should Be Todo\n\n- status: todo\n', 'utf8')
    writeFileSync(join(repo, 'docs', 'specs', '02-doing.md'), '# Spec: Already Doing\n\n- status: doing\n', 'utf8')
    writeFileSync(join(repo, 'docs', 'specs', '03-done.md'), '# Spec: Already Done\n\n- status: done\n', 'utf8')

    const state = collectDashboardState(repo)
    assert.deepEqual(state.kanban.todo.map((t) => t.title), ['Should Be Todo'])
    assert.equal(state.counts.tasks_todo, 1)
  })
})

test('openBrowserUrl attaches child error listener so missing opener does not crash', async () => {
  const child = new EventEmitter()
  child.unref = () => {}
  const ok = openBrowserUrl('http://127.0.0.1:4567/', {
    platform: 'linux',
    run: () => child,
  })
  assert.equal(ok, true)
  child.emit('error', new Error('spawn xdg-open ENOENT'))
})

test('collectDashboardState aggregates runs and queued specs from sibling git worktrees while excluding internal token worktrees', async () => {
  await withTempProject('dash-wt-main-', async (mainRepo) => {
    generateDefaultWorkflow({
      projectRoot: mainRepo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: mainRepo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo, encoding: 'utf8' })
    writeFileSync(join(mainRepo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', 'README.md'], { cwd: mainRepo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, encoding: 'utf8' })

    const sibParent = mkdtempSync(join(tmpdir(), 'dash-wt-sib-'))
    const featureWt = join(sibParent, 'feat-wt')
    const internalWt = join(featureWt, '.tmux-teams', 'worktrees', 'tok_internal_skip')
    try {
      const wtAdd = spawnSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'feat/wt-test', featureWt], { encoding: 'utf8' })
      assert.equal(wtAdd.status, 0, wtAdd.stderr)

      generateDefaultWorkflow({
        projectRoot: featureWt,
        dryRun: false,
        probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      })

      const runRes = await runAgentWorkflow(featureWt, {
        tokenId: 'tok_sib_run',
        workflowId: 'quick-fix',
        prompt: 'Sibling worktree task',
        executors: {
          execAgent: ({ nodeId, agentSpec }) => ({
            ok: true,
            outbox_text: `done ${nodeId}\nAGENT_VERDICT: done\n`,
            verdict: 'done',
            receipt_identity: `${agentSpec.model} (matched)`,
          }),
          execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
          execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
        },
      })
      assert.equal(runRes.status, 'completed')

      const addRes = await executeTaskRun({
        projectRoot: featureWt,
        add: true,
        input: 'Sibling queued task',
        workflow: 'party-auto',
      })
      assert.equal(addRes.ok, true)

      mkdirSync(join(featureWt, '.tmux-teams', 'worktrees'), { recursive: true })
      const intAdd = spawnSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'tmux-teams/tok_internal_skip', internalWt], { encoding: 'utf8' })
      assert.equal(intAdd.status, 0, intAdd.stderr)
      mkdirSync(join(internalWt, 'docs', 'specs'), { recursive: true })
      writeFileSync(join(internalWt, 'docs', 'specs', '2026-12-10-internal-copy.md'), '# Spec: Internal Copy\n\n- status: todo\n', 'utf8')

      const state = collectDashboardState(mainRepo)
      assert.equal(state.counts.runs_total, 1)
      assert.equal(state.counts.tasks_todo, 1)
      assert.equal(state.counts.tasks_total, 2)
      assert.equal(state.runs[0].token_id, 'tok_sib_run')
      assert.equal(state.runs[0].worktree_name, basename(featureWt))
      assert.equal(state.runs[0].worktree_branch, 'feat/wt-test')
      assert.equal(state.kanban.todo[0].worktree_name, basename(featureWt))
      assert.equal(state.worktrees.some((w) => w.name === 'tok_internal_skip'), false)
      assert.equal(state.worktrees.some((w) => w.name === basename(featureWt)), true)
    } finally {
      spawnSync('git', ['-C', mainRepo, 'worktree', 'remove', '--force', internalWt], { encoding: 'utf8' })
      spawnSync('git', ['-C', mainRepo, 'worktree', 'remove', '--force', featureWt], { encoding: 'utf8' })
      rmSync(sibParent, { recursive: true, force: true })
    }
  })
})

test('executeTaskRun refreshes existing dashboard.html snapshot on task-add and task-run', async () => {
  await withTempProject('dash-snap-refresh-', async (repo) => {
    generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', 'README.md'], { cwd: repo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })

    const snap0 = writeDashboardSnapshot(repo)
    assert.equal(snap0.state.counts.tasks_total, 0)

    const addRes = await executeTaskRun({
      projectRoot: repo,
      add: true,
      input: 'Snapshot refresh task',
      workflow: 'party-auto',
    })
    assert.equal(addRes.ok, true)

    const parseSnapshotState = () => {
      const html = readFileSync(join(repo, '.tmux-teams', DASHBOARD_HTML_FILE), 'utf8')
      const m = html.match(/<script id="initial-state" type="application\/json">([\s\S]*?)<\/script>/)
      assert.ok(m, 'initial-state script must exist in dashboard.html')
      return JSON.parse(m[1])
    }

    const afterAdd = parseSnapshotState()
    assert.equal(afterAdd.counts.tasks_todo, 1)
    assert.equal(afterAdd.counts.tasks_total, 1)

    const runRes = await executeTaskRun({
      projectRoot: repo,
      prompt: 'Run prompt for snapshot refresh',
      workflow: 'quick-fix',
    }, {
      executors: {
        execAgent: ({ nodeId, agentSpec }) => ({
          ok: true,
          outbox_text: `done ${nodeId}\nAGENT_VERDICT: done\n`,
          verdict: 'done',
          receipt_identity: `${agentSpec.model} (matched)`,
        }),
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(runRes.ok, true)

    const afterRun = parseSnapshotState()
    assert.equal(afterRun.counts.tasks_todo, 1)
    assert.equal(afterRun.counts.tasks_done, 1)
    assert.equal(afterRun.counts.tasks_total, 2)
  })
})

test('multi-project registry isolates boards with unique keys, avoids port collisions, and switches projects via ?project= safely', async () => {
  const rootParent = mkdtempSync(join(tmpdir(), 'dash-multi-'))
  const projA = join(rootParent, 'dir-a', 'app')
  const projB = join(rootParent, 'dir-b', 'app')
  const registryPath = join(rootParent, 'registry.json')
  mkdirSync(projA, { recursive: true })
  mkdirSync(projB, { recursive: true })

  let srvA = null
  let srvB = null
  try {
    for (const repo of [projA, projB]) {
      generateDefaultWorkflow({
        projectRoot: repo,
        dryRun: false,
        probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      })
      spawnSync('git', ['init', '-b', 'main'], { cwd: repo, encoding: 'utf8' })
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, encoding: 'utf8' })
      spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, encoding: 'utf8' })
      writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
      spawnSync('git', ['add', 'README.md'], { cwd: repo, encoding: 'utf8' })
      spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, encoding: 'utf8' })
    }

    const runA = await runAgentWorkflow(projA, {
      tokenId: 'tok_multi_a',
      workflowId: 'quick-fix',
      prompt: 'Project A completed task',
      executors: {
        execAgent: ({ nodeId, agentSpec }) => ({
          ok: true,
          outbox_text: `done ${nodeId}\nAGENT_VERDICT: done\n`,
          verdict: 'done',
          receipt_identity: `${agentSpec.model} (matched)`,
        }),
        execCommand: () => ({ ok: true, exit_code: 0, stdout: 'ok', stderr: '' }),
        execReviewGate: () => ({ outcome: 'pass', report: { ok: true }, findings: [] }),
      },
    })
    assert.equal(runA.status, 'completed')

    const addB1 = await executeTaskRun({ projectRoot: projB, add: true, input: 'Project B task 1', workflow: 'party-auto' })
    const addB2 = await executeTaskRun({ projectRoot: projB, add: true, input: 'Project B task 2', workflow: 'party-auto' })
    assert.equal(addB1.ok, true)
    assert.equal(addB2.ok, true)

    const keyA = computeProjectKey(projA)
    const keyB = computeProjectKey(projB)
    assert.notEqual(keyA, keyB)

    srvA = await startDashboardServer(projA, { port: 0, registryPath })
    srvB = await startDashboardServer(projB, { port: 0, registryPath })
    assert.notEqual(srvA.port, srvB.port)

    const projListRes = await fetch(`${srvA.url}api/projects`)
    assert.equal(projListRes.status, 200)
    const projList = await projListRes.json()
    assert.equal(projList.ok, true)
    assert.equal(projList.projects.length, 2)
    assert.ok(projList.projects.every((p) => p.server_alive === true))
    assert.ok(projList.projects.some((p) => p.project_key === keyA))
    assert.ok(projList.projects.some((p) => p.project_key === keyB))

    const stateARes = await fetch(`${srvA.url}api/state`)
    assert.equal(stateARes.status, 200)
    const stateA = await stateARes.json()
    assert.equal(stateA.project_key, keyA)
    assert.equal(stateA.counts.tasks_done, 1)
    assert.equal(stateA.counts.tasks_total, 1)

    const switchRes = await fetch(`${srvA.url}api/state?project=${encodeURIComponent(keyB)}`)
    assert.equal(switchRes.status, 200)
    const switchedB = await switchRes.json()
    assert.equal(switchedB.project_key, keyB)
    assert.equal(switchedB.counts.tasks_todo, 2)
    assert.equal(switchedB.counts.tasks_total, 2)

    const badSwitchRes = await fetch(`${srvA.url}api/state?project=${encodeURIComponent('../../etc/passwd')}`)
    assert.equal(badSwitchRes.status, 404)
  } finally {
    if (srvB) await srvB.close()
    if (srvA) await srvA.close()
    rmSync(rootParent, { recursive: true, force: true })
  }
})

test('ensureDashboard on linked git worktree reuses main project board instead of spawning duplicate server', async () => {
  await withTempProject('dash-primary-wt-', async (mainRepo) => {
    generateDefaultWorkflow({
      projectRoot: mainRepo,
      dryRun: false,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    spawnSync('git', ['init', '-b', 'main'], { cwd: mainRepo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo, encoding: 'utf8' })
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo, encoding: 'utf8' })
    writeFileSync(join(mainRepo, 'README.md'), 'init\n', 'utf8')
    spawnSync('git', ['add', 'README.md'], { cwd: mainRepo, encoding: 'utf8' })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, encoding: 'utf8' })

    const sibParent = mkdtempSync(join(tmpdir(), 'dash-primary-sib-'))
    const wtDir = join(sibParent, 'linked-wt')
    try {
      const wtAdd = spawnSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'feat/primary-check', wtDir], { encoding: 'utf8' })
      assert.equal(wtAdd.status, 0, wtAdd.stderr)
      assert.equal(realpathSync(resolvePrimaryProjectRoot(wtDir)), realpathSync(mainRepo))

      // Refresh primary dashboard.html when executeTaskRun executes in the linked worktree
      generateDefaultWorkflow({
        projectRoot: wtDir,
        dryRun: false,
        probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      })
      const snap0 = writeDashboardSnapshot(mainRepo)
      assert.equal(snap0.state.counts.tasks_total, 0)
      const addWt = await executeTaskRun({
        projectRoot: wtDir,
        add: true,
        input: 'Linked worktree task refreshes primary snapshot',
        workflow: 'party-auto',
      })
      assert.equal(addWt.ok, true)
      const html = readFileSync(join(mainRepo, '.tmux-teams', DASHBOARD_HTML_FILE), 'utf8')
      const m = html.match(/<script id="initial-state" type="application\/json">([\s\S]*?)<\/script>/)
      assert.ok(m)
      const refreshed = JSON.parse(m[1])
      assert.equal(refreshed.counts.tasks_todo, 1)
      assert.equal(refreshed.counts.tasks_total, 1)
    } finally {
      spawnSync('git', ['-C', mainRepo, 'worktree', 'remove', '--force', wtDir], { encoding: 'utf8' })
      rmSync(sibParent, { recursive: true, force: true })
    }
  })
})

test('concurrent registerDashboardProject processes do not lose entries and client shellQuote isolates metacharacters', async () => {
  const rootParent = mkdtempSync(join(tmpdir(), 'dash-reg-conc-'))
  const registryPath = join(rootParent, '.tmux-teams', 'registry.json')
  const projRoots = [0, 1, 2, 3].map((i) => {
    const p = join(rootParent, `proj-${i}`)
    mkdirSync(p, { recursive: true })
    return p
  })
  try {
    const modUrl = new URL('../plugins/tmux-teams/skills/tmux-teams/scripts/dashboard.mjs', import.meta.url).href
    const procs = projRoots.map((p, idx) => new Promise((resolveExit) => {
      const code = `import(${JSON.stringify(modUrl)}).then(m => { const res = m.registerDashboardProject(${JSON.stringify(p)}, { project_id: 'proj-${idx}' }, { registryPath: ${JSON.stringify(registryPath)} }); process.exit(res ? 0 : 1); });`
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
      child.on('exit', (codeExit) => resolveExit(codeExit))
    }))
    const codes = await Promise.all(procs)
    assert.deepEqual(codes, [0, 0, 0, 0])

    const reg = readDashboardRegistry({ registryPath })
    for (const p of projRoots) {
      const key = computeProjectKey(p)
      assert.ok(reg.projects[key], `missing registered entry for ${p}`)
    }

    // Competing stale-lock reclaimers: seed dead PID lock and spawn 4 concurrent writers
    const staleRoots = [4, 5, 6, 7].map((i) => {
      const p = join(rootParent, `proj-${i}`)
      mkdirSync(p, { recursive: true })
      return p
    })
    writeFileSync(`${registryPath}.lock`, JSON.stringify({ pid: 99999999, at: Date.now() - 60000 }), 'utf8')
    const staleProcs = staleRoots.map((p, idx) => new Promise((resolveExit) => {
      const code = `import(${JSON.stringify(modUrl)}).then(m => { const res = m.registerDashboardProject(${JSON.stringify(p)}, { project_id: 'proj-stale-${idx}' }, { registryPath: ${JSON.stringify(registryPath)} }); process.exit(res ? 0 : 1); });`
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
      child.on('exit', (codeExit) => resolveExit(codeExit))
    }))
    const staleCodes = await Promise.all(staleProcs)
    assert.deepEqual(staleCodes, [0, 0, 0, 0])
    const regAfterStale = readDashboardRegistry({ registryPath })
    for (const p of [...projRoots, ...staleRoots]) {
      const key = computeProjectKey(p)
      assert.ok(regAfterStale.projects[key], `missing entry after stale-lock reclaim for ${p}`)
    }
    assert.equal(existsSync(`${registryPath}.lock`), false)
    assert.equal(readdirSync(dirname(registryPath)).some((f) => f.includes('.lock')), false)
    if (process.platform !== 'win32') {
      assert.equal(statSync(registryPath).mode & 0o777, 0o600)
      assert.equal(statSync(dirname(registryPath)).mode & 0o777, 0o700)

      // Existing non-.tmux-teams shared directory keeps its permissions while registry file remains 0600
      const sharedDir = join(rootParent, 'shared-dir')
      mkdirSync(sharedDir, { recursive: true })
      chmodSync(sharedDir, 0o755)
      const sharedReg = join(sharedDir, 'custom-reg.json')
      const sharedRes = registerDashboardProject(projRoots[0], { project_id: 'shared-check' }, { registryPath: sharedReg })
      assert.ok(sharedRes)
      assert.equal(statSync(sharedDir).mode & 0o777, 0o755)
      assert.equal(statSync(sharedReg).mode & 0o777, 0o600)
    }

    // Over-age lock owned by a LIVE PID must never be reclaimed
    writeFileSync(`${registryPath}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() - 60000 }), 'utf8')
    const liveLockRes = registerDashboardProject(projRoots[0], { project_id: 'blocked-by-live' }, { registryPath })
    assert.equal(liveLockRes, null)
    assert.equal(existsSync(`${registryPath}.lock`), true)
    rmSync(`${registryPath}.lock`, { force: true })

    // Verify rendered client script shell-quotes worktree paths cleanly without backticks
    const dummyHtml = renderDashboardHtml({
      schema: 'tmux-teams.dashboard',
      version: 1,
      project_key: 'k',
      project_id: 'p',
      project_root: rootParent,
      mode: 'agent',
      updated_at: new Date().toISOString(),
      counts: { workflows: 0, unique_subagents: 0, runs_total: 0, tasks_total: 0, configured_agents: 0 },
      workflows: [],
      configured_agents: {},
      subagents: [],
      projects: [],
      runs: [],
      kanban: { todo: [], doing: [], done: [] },
      sibling_pages: [],
    })
    assert.match(dummyHtml, /const shellQuote = \(v\) =>/)
    assert.doesNotMatch(dummyHtml, /esc\(JSON\.stringify\(r\.worktree_root\)\)/)
    assert.match(dummyHtml, /switcher\.disabled = !isHttpProto \|\| projects\.length <= 1;/)
    assert.match(dummyHtml, /switcherEl\.addEventListener\('change', \(\) => \{\s*if \(!isHttp\) return;/)
  } finally {
    rmSync(rootParent, { recursive: true, force: true })
  }
})
