// subagent-generator.test.mjs — tests for 5-harness BMAD subagent generation,
// idempotent self-upgrade hash checks, default workflow.json generation, and bootstrap CLI.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_TEMPLATE_VERSION,
  PLUGIN_ROOT,
  ROSTER_PATH,
  generateDefaultWorkflow,
  generateSubagents,
  inspectManagedFile,
  loadBmadRoster,
} from '../plugins/tmux-teams/skills/tmux-teams-setup/scripts/subagent-generator.mjs'
import { main as setupMain } from '../plugins/tmux-teams/skills/tmux-teams-setup/scripts/tmux-teams-setup.mjs'
import { validateAgentWorkflow } from '../plugins/tmux-teams/skills/tmux-teams/scripts/agent-workflow.mjs'

const SETUP_CLI = fileURLToPath(
  new URL('../plugins/tmux-teams/skills/tmux-teams-setup/scripts/tmux-teams-setup.mjs', import.meta.url),
)

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('generates valid files for all 5 harnesses with YAML line-1 ---, OpenCode boolean tools, Codex TOML, and AGY skill path', () => {
  withTempDir('subgen-5h-', (root) => {
    const repo = join(root, 'repo')
    const home = join(root, 'home')
    mkdirSync(repo, { recursive: true })
    mkdirSync(home, { recursive: true })

    // Pre-existing bmad-method skill on AGY should be skipped (not overwritten)
    const existingAgySkill = join(repo, '.agents', 'skills', 'bmad-agent-analyst', 'SKILL.md')
    mkdirSync(join(repo, '.agents', 'skills', 'bmad-agent-analyst'), { recursive: true })
    writeFileSync(existingAgySkill, '---\nname: bmad-agent-analyst\n---\nuser bmad-method skill\n', 'utf8')

    const res = generateSubagents({
      projectRoot: repo,
      scope: 'project',
      roster: 'core',
      harnesses: ['claude', 'zcode', 'codex', 'opencode', 'agy'],
      dryRun: false,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    })
    assert.equal(res.ok, true)
    assert.equal(res.actions.length, 35) // 7 core * 5 harnesses

    // Claude: line 1 MUST be --- and marker AFTER closing ---
    const claudeAnalyst = readFileSync(join(repo, '.claude', 'agents', 'bmad-analyst.md'), 'utf8')
    assert.ok(claudeAnalyst.startsWith('---\n'), 'Claude YAML frontmatter must start on line 1')
    assert.match(claudeAnalyst, new RegExp(`---\\n<!-- managed-by: tmux-teams-setup; template_version: ${DEFAULT_TEMPLATE_VERSION}; body_sha256: [a-f0-9]{64} -->`))
    assert.match(claudeAnalyst, /## Persona/)
    assert.match(claudeAnalyst, /## Tools \(Skills & Scripts\)/)
    assert.match(claudeAnalyst, /### Skills/)
    assert.match(claudeAnalyst, /### Scripts/)

    // ZCode: line 1 --- and YAML list tools
    const zcodeDev = readFileSync(join(repo, '.zcode', 'agents', 'bmad-dev.md'), 'utf8')
    assert.ok(zcodeDev.startsWith('---\n'))
    assert.match(zcodeDev, /tools:\n  - Skill\n  - Read\n  - Write/)
    assert.match(zcodeDev, /### Scripts[\s\S]*task-run/)

    // OpenCode: tools as boolean map (read-only vs write)
    const ocAnalyst = readFileSync(join(repo, '.opencode', 'agents', 'bmad-analyst.md'), 'utf8')
    assert.ok(ocAnalyst.startsWith('---\n'))
    assert.match(ocAnalyst, /tools:\n  write: false\n  edit: false\n  bash: true/)
    assert.match(ocAnalyst, /### Scripts[\s\S]*agent-loop-runner/)
    const ocDev = readFileSync(join(repo, '.opencode', 'agents', 'bmad-dev.md'), 'utf8')
    assert.match(ocDev, /tools:\n  write: true\n  edit: true\n  bash: true/)

    // Codex: TOML marker + required name + sandbox_mode + literal multiline string with tools
    const codexAnalyst = readFileSync(join(repo, '.codex', 'agents', 'bmad-analyst.toml'), 'utf8')
    assert.match(codexAnalyst, /name = "bmad-analyst"/)
    assert.match(codexAnalyst, /sandbox_mode = "read-only"/)
    assert.match(codexAnalyst, /## Tools \(Skills & Scripts\)/)
    assert.match(codexAnalyst, /### Scripts/)

    const codexDev = readFileSync(join(repo, '.codex', 'agents', 'bmad-dev.toml'), 'utf8')
    assert.ok(codexDev.startsWith('# managed-by: tmux-teams-setup;'))
    assert.match(codexDev, /name = "bmad-dev"/)
    assert.doesNotMatch(codexDev, /sandbox_mode = "read-only"/)
    assert.match(codexDev, /description = "/)
    assert.match(codexDev, /developer_instructions = '''\n/)
    assert.equal(inspectManagedFile(codexDev, 'toml').managed, true)

    // AGY: skill-based persona path & existing unmanaged skill preserved
    assert.equal(readFileSync(existingAgySkill, 'utf8'), '---\nname: bmad-agent-analyst\n---\nuser bmad-method skill\n')
    const agyDev = readFileSync(join(repo, '.agents', 'skills', 'bmad-agent-dev', 'SKILL.md'), 'utf8')
    assert.ok(agyDev.startsWith('---\nname: bmad-agent-dev\n'))
    assert.match(agyDev, /Skill-Based Persona/)
    assert.match(agyDev, /## Tools \(Skills & Scripts\)/)

    // Global scope writes AGY to ~/.agents/skills/ (not ~/.gemini/config/skills/)
    const globalRes = generateSubagents({
      projectRoot: repo,
      scope: 'global',
      roster: 'core',
      harnesses: ['agy'],
      dryRun: false,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    })
    assert.equal(globalRes.ok, true)
    assert.equal(existsSync(join(home, '.agents', 'skills', 'bmad-agent-dev', 'SKILL.md')), true)
  })
})

test('self-upgrade hash upgrades untouched v1 managed files to v2, preserves user edits, and overwrites on --force', () => {
  withTempDir('subgen-upgrade-', (root) => {
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })

    // Generate v1
    generateSubagents({
      projectRoot: repo,
      scope: 'project',
      roster: 'core',
      harnesses: ['claude'],
      dryRun: false,
      templateVersion: 1,
    })

    // User edits bmad-analyst.md
    const analystPath = join(repo, '.claude', 'agents', 'bmad-analyst.md')
    writeFileSync(analystPath, `${readFileSync(analystPath, 'utf8')}\nCustom user note.\n`, 'utf8')

    // Upgrade to v2 without --force: bmad-dev upgrades, bmad-analyst skipped
    const v2 = generateSubagents({
      projectRoot: repo,
      scope: 'project',
      roster: 'core',
      harnesses: ['claude'],
      dryRun: false,
      templateVersion: 2,
    })
    const analystAction = v2.actions.find((a) => a.agent === 'bmad-analyst')
    const devAction = v2.actions.find((a) => a.agent === 'bmad-dev')
    assert.equal(analystAction.action, 'skip_user_modified')
    assert.equal(devAction.action, 'upgrade')
    assert.match(readFileSync(analystPath, 'utf8'), /Custom user note/)
    assert.match(readFileSync(join(repo, '.claude', 'agents', 'bmad-dev.md'), 'utf8'), /template_version: 2/)

    // --force overwrites user edit
    const forced = generateSubagents({
      projectRoot: repo,
      scope: 'project',
      roster: 'core',
      harnesses: ['claude'],
      dryRun: false,
      force: true,
      templateVersion: 2,
    })
    assert.equal(forced.actions.find((a) => a.agent === 'bmad-analyst').action, 'overwrite_forced')
    assert.doesNotMatch(readFileSync(analystPath, 'utf8'), /Custom user note/)
  })
})

test('generateDefaultWorkflow writes valid workflow.json, probes lanes without silent downgrade, and never touches graph.json', () => {
  withTempDir('subgen-wf-', (root) => {
    const repo = join(root, 'my repo')
    mkdirSync(join(repo, '.tmux-teams'), { recursive: true })
    const legacyGraph = join(repo, '.tmux-teams', 'graph.json')
    writeFileSync(legacyGraph, '{"legacy":"team-mode"}\n', 'utf8')

    // Explicit strict mode with only opencode available -> sets needsConfig + reviewGateHint
    const strictRes = generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      reviewGateMode: 'strict',
      probeLanes: () => ({
        lanes: [
          { lane: 'agy', available: false },
          { lane: 'claude', available: false },
          { lane: 'codex', available: false },
          { lane: 'opencode', available: true },
        ],
      }),
    })
    assert.equal(strictRes.ok, true)
    assert.equal(strictRes.action, 'create')
    assert.equal(strictRes.hasTeamGraph, true)
    assert.equal(strictRes.needsConfig, true)
    assert.match(strictRes.reviewGateHint, /REVIEW_GATE_MODE=opencode-free/)
    assert.equal(readFileSync(legacyGraph, 'utf8'), '{"legacy":"team-mode"}\n')

    // Default tiered mode with opencode available + explicit verifyCommand -> ready without blocking needsConfig
    const tieredRes = generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: false,
      force: true,
      verifyCommand: ['npm', 'test'],
      probeLanes: () => ({
        lanes: [
          { lane: 'agy', available: false },
          { lane: 'claude', available: false },
          { lane: 'codex', available: false },
          { lane: 'opencode', available: true },
        ],
      }),
    })
    assert.equal(tieredRes.ok, true)
    assert.equal(tieredRes.needsConfig, false)
    assert.match(tieredRes.reviewGateHint, /Tiered default active/)

    // Unconfigured verify.command (no package.json test script and no --verify-command) sets needsConfig and fails closed (exit 2)
    const unconfRes = generateDefaultWorkflow({
      projectRoot: repo,
      dryRun: true,
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
    })
    assert.equal(unconfRes.needsConfig, true)
    const verifyCmd = unconfRes.workflow.workflows['party-auto'].nodes.verify.command
    const verifyExec = spawnSync(verifyCmd[0], verifyCmd.slice(1), { encoding: 'utf8' })
    assert.equal(verifyExec.status, 2)
    assert.match(verifyExec.stderr, /verify\.command is unconfigured/)

    const parsedWf = JSON.parse(readFileSync(join(repo, '.tmux-teams', 'workflow.json'), 'utf8'))
    assert.equal(validateAgentWorkflow(parsedWf).ok, true)

    // Re-run without --force skips existing workflow.json; --force writes .bak
    const skipRes = generateDefaultWorkflow({ projectRoot: repo, dryRun: false, probeLanes: () => ({ lanes: [] }) })
    assert.equal(skipRes.action, 'skip_existing')

    const forceRes = generateDefaultWorkflow({ projectRoot: repo, dryRun: false, force: true, probeLanes: () => ({ lanes: [] }) })
    assert.equal(forceRes.action, 'overwrite_forced')
    assert.equal(existsSync(join(repo, '.tmux-teams', 'workflow.json.bak')), true)
  })
})

test('tmux-teams-setup bootstrap CLI runs dry-run by default and applies on --yes', () => {
  withTempDir('subgen-cli-', (root) => {
    const repo = join(root, 'app space')
    const home = join(root, 'home')
    mkdirSync(repo, { recursive: true })
    mkdirSync(join(home, '.claude'), { recursive: true })

    // Dry-run via main()
    const logs = []
    const codeDry = setupMain(
      ['bootstrap', '--project-root', repo, '--harness', 'claude', '--json'],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        out: (line) => logs.push(line),
        err: () => {},
        probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      },
    )
    assert.equal(codeDry, 0)
    const dryPayload = JSON.parse(logs.join('\n'))
    assert.equal(dryPayload.dryRun, true)
    assert.equal(existsSync(join(repo, '.tmux-teams', 'workflow.json')), false)

    // Real CLI spawn with --yes
    const cliRes = spawnSync(
      process.execPath,
      [SETUP_CLI, 'bootstrap', '--yes', '--project-root', repo, '--harness', 'claude', '--json'],
      {
        cwd: repo,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: 'utf8',
      },
    )
    assert.equal(cliRes.status, 0, cliRes.stderr)
    assert.equal(existsSync(join(repo, '.claude', 'agents', 'bmad-dev.md')), true)
    assert.equal(existsSync(join(repo, '.tmux-teams', 'workflow.json')), true)
  })
})

test('contract: refuses dangling symlink targets, auto-detects package.json test script, and runs default readinessReport probe', () => {
  withTempDir('subgen-contract-', (root) => {
    const repo = join(root, 'node-app')
    const outsideVictim = join(root, 'victim.md')
    mkdirSync(join(repo, '.claude', 'agents'), { recursive: true })
    // Dangling symlink (target does not exist yet!)
    symlinkSync(outsideVictim, join(repo, '.claude', 'agents', 'bmad-dev.md'))

    const subRes = generateSubagents({
      projectRoot: repo,
      scope: 'project',
      roster: 'core',
      harnesses: ['claude'],
      dryRun: false,
    })
    assert.equal(subRes.actions.find((a) => a.agent === 'bmad-dev').action, 'skip_symlink')
    assert.equal(existsSync(outsideVictim), false)

    // package.json scripts.test auto-detection
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node test.js' } }), 'utf8')
    // Real readinessReport (probeLanes omitted)
    const wfRes = generateDefaultWorkflow({ projectRoot: repo, dryRun: true })
    assert.equal(wfRes.ok, true)
    assert.deepEqual(wfRes.workflow.workflows['party-auto'].nodes.verify.command, ['npm', 'test'])
  })
})

test('bmad-roster.json declares skills and existing relative script paths for all 10 agents', () => {
  const agents = loadBmadRoster(ROSTER_PATH)
  assert.equal(agents.length, 10)
  for (const agent of agents) {
    assert.ok(Array.isArray(agent.skills) && agent.skills.length > 0, `${agent.id} missing skills`)
    assert.ok(Array.isArray(agent.scripts) && agent.scripts.length > 0, `${agent.id} missing scripts`)
    for (const sc of agent.scripts) {
      assert.ok(sc.id && sc.path && sc.purpose, `${agent.id} malformed script entry`)
      assert.equal(sc.path.startsWith('/'), false, `${agent.id} script path must be relative: ${sc.path}`)
      assert.equal(existsSync(join(PLUGIN_ROOT, sc.path)), true, `${agent.id} missing target script: ${sc.path}`)
    }
  }
})

test('tmux-teams-setup auto-launches dashboard on apply and honors --no-open / --no-dashboard', () => {
  withTempDir('subgen-dash-hook-', (root) => {
    const repo = join(root, 'proj')
    mkdirSync(repo, { recursive: true })
    const calls = []
    const stubLaunch = (proj, { open }) => {
      calls.push({ proj, open })
      return { ok: true, mode: 'live', url: 'http://127.0.0.1:43210/', opened: open }
    }

    // dry-run never launches dashboard
    const dryLogs = []
    assert.equal(setupMain(['bootstrap', '--project-root', repo, '--harness', 'claude', '--json'], {
      out: (l) => dryLogs.push(l),
      err: () => {},
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      launchDashboard: stubLaunch,
    }), 0)
    assert.equal(calls.length, 0)

    // --yes launches and opens by default
    const yesLogs = []
    assert.equal(setupMain(['bootstrap', '--yes', '--project-root', repo, '--harness', 'claude', '--json'], {
      out: (l) => yesLogs.push(l),
      err: () => {},
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      launchDashboard: stubLaunch,
    }), 0)
    assert.deepEqual(calls, [{ proj: repo, open: true }])
    assert.equal(JSON.parse(yesLogs.join('\n')).dashboard.opened, true)

    // --yes --no-open launches without opening browser
    assert.equal(setupMain(['setup-workflow', '--yes', '--no-open', '--project-root', repo, '--json'], {
      out: () => {},
      err: () => {},
      probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      launchDashboard: stubLaunch,
    }), 0)
    assert.deepEqual(calls[1], { proj: repo, open: false })

    // --yes --no-dashboard skips dashboard altogether
    assert.equal(setupMain(['setup-agents', '--yes', '--no-dashboard', '--project-root', repo, '--harness', 'claude', '--json'], {
      out: () => {},
      err: () => {},
      launchDashboard: stubLaunch,
    }), 0)
    assert.equal(calls.length, 2)
  })
})

test('Round 5 safety: --force refuses symlinked workflow.json.bak and global scope walks ancestor symlinks', () => {
  withTempDir('subgen-r5-', (root) => {
    const repo = join(root, 'repo')
    mkdirSync(join(repo, '.tmux-teams'), { recursive: true })
    writeFileSync(join(repo, '.tmux-teams', 'workflow.json'), '{"old":true}\n', 'utf8')
    const outsideVictim = join(root, 'outside-victim.bak')
    symlinkSync(outsideVictim, join(repo, '.tmux-teams', 'workflow.json.bak'))

    assert.throws(
      () => generateDefaultWorkflow({
        projectRoot: repo,
        dryRun: false,
        force: true,
        verifyCommand: ['npm', 'test'],
        probeLanes: () => ({ lanes: [{ lane: 'claude', available: true }] }),
      }),
      /symlink/,
    )
    assert.equal(existsSync(outsideVictim), false)

    // Global scope detects symlink in earlier ancestor (e.g. ~/.claude)
    const fakeHome = join(root, 'home')
    const outsideGlobal = join(root, 'outside-global')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(outsideGlobal, { recursive: true })
    symlinkSync(outsideGlobal, join(fakeHome, '.claude'))
    const globalRes = generateSubagents({
      projectRoot: repo,
      scope: 'global',
      roster: 'core',
      harnesses: ['claude'],
      dryRun: false,
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
    })
    assert.equal(globalRes.actions.every((a) => a.action === 'skip_symlink'), true)
    assert.equal(existsSync(join(outsideGlobal, 'agents')), false)
  })
})
