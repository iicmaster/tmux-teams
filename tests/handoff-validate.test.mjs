// handoff-validate.test.mjs — skills/handoff/scripts/validate.mjs enforces the
// rules the handoff skill states in prose: the 48 KiB ceiling (32 KiB target),
// READ THIS FIRST limits, heading/pointer forms, and pointers that resolve.
// Each rule has a RED case (a bad file is refused) and a GREEN case.
// Run: node --test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync, symlinkSync } from 'node:fs'
import { spawnSync, execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(realpathSync(fileURLToPath(import.meta.url))), '..')
const SCRIPT = join(ROOT, 'plugins/tmux-teams/skills/handoff/scripts/validate.mjs')
const BLOCK = '### [PM] state 2026-12-08\n'
const HEAD = '## 1. READ THIS FIRST\nCurrent state.\n\n' + BLOCK

const sized = (n) => {
  const line = 'x'.repeat(99) + '\n'
  let s = HEAD
  while (Buffer.byteLength(s) + 100 <= n) s += line
  return s + 'y'.repeat(n - Buffer.byteLength(s) - 1) + '\n'
}

// Spawn from a directory with a space in its name, as the repo's boot-path rule asks.
const run = (content, extra = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff validate '))
  try {
    for (const [rel, body] of Object.entries(extra)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), body)
    }
    writeFileSync(join(dir, 'HANDOFF.md'), content)
    const r = spawnSync(process.execPath, [SCRIPT, join(dir, 'HANDOFF.md')], { encoding: 'utf8' })
    return { code: r.status, out: r.stdout + r.stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('RED: a 50 KB file is over the ceiling and refused', () => {
  const r = run(sized(51200))
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /FAIL size 51200 bytes is over the 49152-byte ceiling — rotate superseded blocks/)
})

test('GREEN: a 30 KB file passes; exactly 49,152 bytes passes with a target warning', () => {
  const small = run(sized(30720))
  assert.equal(small.code, 0, small.out)
  assert.doesNotMatch(small.out, /WARN/)
  const edge = run(sized(49152))
  assert.equal(edge.code, 0, edge.out)
  assert.match(edge.out, /WARN size 49152 bytes is over the 32768-byte target/)
})

test('RED/GREEN: READ THIS FIRST is ten lines, hard limit', () => {
  const body = (n) => BLOCK + '## 1. READ THIS FIRST\n' + 'line\n'.repeat(n) + '## 2. Next\n'
  const red = run(body(11))
  assert.equal(red.code, 1, red.out)
  assert.match(red.out, /READ THIS FIRST is 11 lines/)
  assert.equal(run(body(10)).code, 0)
})

test('RED/GREEN: READ THIS FIRST is 2 KiB, hard limit', () => {
  const red = run(BLOCK + '## 1. READ THIS FIRST\n' + 'z'.repeat(2100) + '\n## 2. Next\n')
  assert.equal(red.code, 1, red.out)
  assert.match(red.out, /READ THIS FIRST is 1 lines \/ 2100 bytes/)
})

test('RED/GREEN: a pointer resolves to a file that exists', () => {
  const pointer = '### [PR] attestation rules → archived 2026-10-30: docs/history/handoff-archive-20261030.md\n'
  const red = run(HEAD + pointer)
  assert.equal(red.code, 1, red.out)
  assert.match(red.out, /pointer resolves to nothing: docs\/history\/handoff-archive-20261030.md/)
  const green = run(HEAD + pointer, { 'docs/history/handoff-archive-20261030.md': 'archived\n' })
  assert.equal(green.code, 0, green.out)
})

test('RED: a malformed pointer or block heading is refused', () => {
  const r = run(HEAD + '## [PR] old → archived: docs/history/x.md\n### [PR]\n')
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /a pointer is `### \[<tag>\] <what> → archived YYYY-MM-DD: <path>`/)
  assert.match(r.out, /a block heading is `### \[<tag>\] <what>`/)
})

test('GREEN: a git-ignored sidecar that is absent here warns instead of failing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff validate git '))
  try {
    execFileSync('git', ['init', '-q', dir])
    writeFileSync(join(dir, '.gitignore'), '.local/\n')
    writeFileSync(join(dir, 'HANDOFF.md'), HEAD + '### [PM] state → sidecar: .local/pm.md\n')
    const r = spawnSync(process.execPath, [SCRIPT, join(dir, 'HANDOFF.md')], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout)
    assert.match(r.stdout, /WARN line 5: pointer .local\/pm\.md is machine-local/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RED: missing READ THIS FIRST section is refused', () => {
  const r = run(BLOCK + '## 2. STATE\nok\n')
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /FAIL missing required `READ THIS FIRST` section/)
})

test('RED: pointer escaping --root via traversal or absolute path is refused', () => {
  const parent = mkdtempSync(join(tmpdir(), 'handoff-escape-'))
  try {
    const outside = join(parent, 'outside.md')
    writeFileSync(outside, 'secret\n')
    const rootDir = join(parent, 'repo')
    mkdirSync(rootDir, { recursive: true })
    writeFileSync(
      join(rootDir, 'HANDOFF.md'),
      HEAD +
        '### [PR] escape rel → archived 2026-12-08: ../outside.md\n' +
        `### [PR] escape abs → archived 2026-12-08: ${outside}\n`
    )
    const r = spawnSync(process.execPath, [SCRIPT, join(rootDir, 'HANDOFF.md')], { encoding: 'utf8' })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /FAIL line 5: pointer escapes --root: \.\.\/outside\.md/)
    assert.match(r.stdout, /FAIL line 6: pointer escapes --root: /)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('RED: pointer escaping --root via symlink is refused', () => {
  const parent = mkdtempSync(join(tmpdir(), 'handoff symlink '))
  try {
    const outside = join(parent, 'outside.md')
    writeFileSync(outside, 'secret\n')
    const rootDir = join(parent, 'repo')
    mkdirSync(join(rootDir, 'docs/history'), { recursive: true })
    symlinkSync(outside, join(rootDir, 'docs/history/escape.md'))
    writeFileSync(
      join(rootDir, 'HANDOFF.md'),
      HEAD + '### [PR] escape sym → archived 2026-12-08: docs/history/escape.md\n'
    )
    const r = spawnSync(process.execPath, [SCRIPT, join(rootDir, 'HANDOFF.md')], { encoding: 'utf8' })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /FAIL line 5: pointer escapes --root via symlink: docs\/history\/escape\.md/)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('RED: missing git-ignored leaf behind an out-of-root symlinked parent is refused', () => {
  const parent = mkdtempSync(join(tmpdir(), 'handoff-symdir-'))
  try {
    const outsideDir = join(parent, 'outside')
    mkdirSync(outsideDir, { recursive: true })
    const rootDir = join(parent, 'repo')
    mkdirSync(rootDir, { recursive: true })
    execFileSync('git', ['init', '-q', rootDir])
    writeFileSync(join(rootDir, '.gitignore'), '.local/\n')
    symlinkSync(outsideDir, join(rootDir, '.local'))
    writeFileSync(
      join(rootDir, 'HANDOFF.md'),
      HEAD + '### [PM] escape symdir → sidecar: .local/missing.md\n'
    )
    const r = spawnSync(process.execPath, [SCRIPT, join(rootDir, 'HANDOFF.md')], { encoding: 'utf8' })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /FAIL line 5: pointer escapes --root via symlink: \.local\/missing\.md/)
    assert.doesNotMatch(r.stdout, /WARN/)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('RED: chained dangling symlinks fail closed on pointer containment', () => {
  const parent = mkdtempSync(join(tmpdir(), 'handoff-symchain-'))
  try {
    const rootDir = join(parent, 'repo')
    mkdirSync(rootDir, { recursive: true })
    execFileSync('git', ['init', '-q', rootDir])
    writeFileSync(join(rootDir, '.gitignore'), '.local/\n')
    symlinkSync('../outside/not-created', join(rootDir, '.hop'))
    symlinkSync('.hop', join(rootDir, '.local'))
    writeFileSync(
      join(rootDir, 'HANDOFF.md'),
      HEAD + '### [PM] escape symchain → sidecar: .local/missing.md\n'
    )
    const r = spawnSync(process.execPath, [SCRIPT, join(rootDir, 'HANDOFF.md')], { encoding: 'utf8' })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /FAIL line 5: pointer escapes --root via symlink: \.local\/missing\.md/)
    assert.doesNotMatch(r.stdout, /WARN/)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('GREEN: valid in-root names starting with two dots (..cache) are accepted, and check(buf) works without root option', async () => {
  const r = run(HEAD + '### [PR] cache → archived 2026-12-08: ..cache/item.md\n', { '..cache/item.md': 'ok\n' })
  assert.equal(r.code, 0, r.out)

  const { check } = await import(pathToFileURL(SCRIPT).href)
  const res = check(Buffer.from(HEAD + '### [PR] missing → archived 2026-12-08: no-such-dir/none.md\n'))
  assert.equal(res.errors.length, 1)
  assert.match(res.errors[0], /pointer resolves to nothing: no-such-dir\/none\.md/)
})

test('the skill tells the writer to run the validator before committing', () => {
  const skill = readFileSync(join(ROOT, 'plugins/tmux-teams/skills/handoff/SKILL.md'), 'utf8')
  const finish = skill.slice(skill.indexOf('## Before you finish'))
  assert.ok(finish.replace(/\s+/g, ' ').includes('node <plugin-root>/skills/handoff/scripts/validate.mjs HANDOFF.md'),
    'Before you finish no longer names the validator')
  assert.ok(finish.replace(/\s+/g, ' ').includes('do not commit on exit 1'),
    'the validator exit 1 no longer stops the commit')
})
