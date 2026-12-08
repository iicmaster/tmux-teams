#!/usr/bin/env node
// validate.mjs — mechanical checks the handoff skill asks for after every write.
//
//   node <plugin-root>/skills/handoff/scripts/validate.mjs [HANDOFF.md] [--root <dir>]
//
// Checks, each one a rule already stated in ../SKILL.md:
//   1. size: over 49,152 bytes (48 KiB ceiling) fails; over 32,768 (target) warns
//   2. READ THIS FIRST: ten lines and 2 KiB, hard limits
//   3. headings: a `### [` heading is `### [<tag>] <what>`; a pointer heading
//      (carrying `→ archived` / `→ sidecar`) is
//      `### [<tag>] <what> → archived YYYY-MM-DD: <path>` or `→ sidecar: <path>`
//   4. every pointer path exists under --root (default: the file's directory);
//      a missing path that git ignores is a machine-local sidecar: warned, not failed
//
// exit 0 = valid (warnings allowed) · 1 = invalid · 2 = operational (unreadable file)
import { readFileSync, existsSync, realpathSync, lstatSync, readlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, resolve, join, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CEILING = 49152
export const TARGET = 32768
export const RTF_LINES = 10
export const RTF_BYTES = 2048

const HEADING = /^#{1,6} /
const TAG_HEADING = /^### \[[^\]\s]+\] \S/
const POINTER = /^### \[[^\]\s]+\] .+ → (?:archived \d{4}-\d{2}-\d{2}|sidecar): (\S+)\s*$/

const isInsideOrEqual = (base, target) => {
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

const isInsideRoot = (base, target) => {
  const rel = relative(base, target)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

const escapesViaSymlink = (absRoot, realRoot, target) => {
  let cur = target
  while (true) {
    let st = null
    try {
      st = lstatSync(cur)
    } catch {}
    if (st) {
      let realCur = null
      try {
        realCur = realpathSync(cur)
      } catch {
        if (st.isSymbolicLink()) {
          try {
            realCur = resolve(dirname(cur), readlinkSync(cur))
          } catch {}
        }
      }
      const inside = cur === target ? isInsideRoot : isInsideOrEqual
      return Boolean(realCur && !inside(realRoot, realCur))
    }
    if (cur === absRoot || dirname(cur) === cur) return false
    cur = dirname(cur)
  }
}

const gitIgnored = (root, rel) => {
  try {
    execFileSync('git', ['-C', root, 'check-ignore', '-q', '--', rel], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// Pure check: returns { errors, warnings } for the given bytes.
export function check (buf, { root = '.', exists, ignored } = {}) {
  const errors = []
  const warnings = []
  const absRoot = resolve(root)
  const checkExists = exists ?? ((rel) => existsSync(join(absRoot, rel)))
  const checkIgnored = ignored ?? ((rel) => gitIgnored(absRoot, rel))
  let realRoot = absRoot
  try {
    realRoot = realpathSync(absRoot)
  } catch {}
  if (buf.length > CEILING) {
    errors.push(`size ${buf.length} bytes is over the ${CEILING}-byte ceiling — rotate superseded blocks to docs/history/handoff-archive-YYYYMMDD.md, then write smaller`)
  } else if (buf.length > TARGET) {
    warnings.push(`size ${buf.length} bytes is over the ${TARGET}-byte target — rotate before the next write`)
  }
  const lines = buf.toString('utf8').split('\n')
  let hasReadThisFirst = false
  lines.forEach((line, i) => {
    const n = i + 1
    if (HEADING.test(line) && /READ THIS FIRST/i.test(line)) {
      hasReadThisFirst = true
      const body = []
      for (const next of lines.slice(i + 1)) {
        if (HEADING.test(next)) break
        body.push(next)
      }
      while (body.length && !body[body.length - 1].trim()) body.pop()
      const bytes = Buffer.byteLength(body.join('\n'))
      if (body.length > RTF_LINES || bytes > RTF_BYTES) {
        errors.push(`line ${n}: READ THIS FIRST is ${body.length} lines / ${bytes} bytes — limit ${RTF_LINES} lines / ${RTF_BYTES} bytes`)
      }
    }
    if (line.startsWith('### [') && !TAG_HEADING.test(line)) {
      errors.push(`line ${n}: a block heading is \`### [<tag>] <what>\``)
    }
    if (HEADING.test(line) && /→ (archived|sidecar)/.test(line)) {
      const m = POINTER.exec(line)
      if (!m) {
        errors.push(`line ${n}: a pointer is \`### [<tag>] <what> → archived YYYY-MM-DD: <path>\` or \`→ sidecar: <path>\``)
      } else {
        const target = resolve(absRoot, m[1])
        if (isAbsolute(m[1]) || !isInsideRoot(absRoot, target)) {
          errors.push(`line ${n}: pointer escapes --root: ${m[1]}`)
        } else if (escapesViaSymlink(absRoot, realRoot, target)) {
          errors.push(`line ${n}: pointer escapes --root via symlink: ${m[1]}`)
        } else if (!checkExists(m[1])) {
          if (checkIgnored(m[1])) warnings.push(`line ${n}: pointer ${m[1]} is machine-local (git-ignored) and absent here`)
          else errors.push(`line ${n}: pointer resolves to nothing: ${m[1]}`)
        }
      }
    }
  })
  if (!hasReadThisFirst) {
    errors.push('missing required `READ THIS FIRST` section')
  }
  return { errors, warnings }
}

function main (argv) {
  const args = [...argv]
  const at = args.indexOf('--root')
  const rootArg = at === -1 ? null : args.splice(at, 2)[1]
  const file = resolve(args[0] ?? 'HANDOFF.md')
  let buf
  try {
    buf = readFileSync(file)
  } catch (err) {
    console.error(`cannot read ${file}: ${err.code ?? err.message}`)
    return 2
  }
  const root = resolve(rootArg ?? dirname(file))
  const { errors, warnings } = check(buf, { root })
  for (const w of warnings) console.log(`WARN ${w}`)
  for (const e of errors) console.log(`FAIL ${e}`)
  console.log(errors.length ? `invalid: ${errors.length} problem(s)` : `valid: ${buf.length} bytes`)
  return errors.length ? 1 : 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
