// extractor Go (gin) — สกัด route แบบ static จาก <recv>.GET/POST/.../Any/Handle + Group/Use
// fail closed แบบ default-deny: ทุก identifier ที่ proof พึ่ง (receiver, ตัวแปร group, gin alias, ชื่อ factory,
// handler ident, range var) เชื่อได้ก็ต่อเมื่อ "ทุกการปรากฏ" ของ token ในฟังก์ชันที่ครอบ (รวม signature) อยู่ใน grammar ปิด:
//   binding (ต้องมีพอดี 1 ตัวสำหรับ local · 0 ตัวสำหรับชื่อระดับ package/file):
//     B1 parameter/receiver ใน signature · B2 `x := <RHS>` ต้นประโยค ที่ depth 1 · B3 `for _, x := range <literal>` ที่ depth 1
//   การอ่าน: R1 `x.Sel` · R2 `x(` · R3 argument `(x` / `, x` ตามด้วย `,` `)` · R4 element/value ใน composite `{x,` `K: x}` · R5 `return x` · R6 `x {` (ชื่อชนิดใน composite `T{`/`&T{` หรือค่าก่อน block เช่น `if x {`)
//   รูปอื่นใด (`x =`, `x, y :=`, `var`, func literal param, named result, `&x`, `x++`, `x == ...` ฯลฯ) = route ที่พึ่ง x เป็น unresolved
// RHS ที่อนุญาต: `<ginAlias>.New()`/`.Default()` · factory `F()`/`pkg.F()` ที่มี `return v` ตัวเดียว · `<p>.Group("lit", mw...)`
// parameter = engine เมื่อทุก call site resolve receiver type ได้ (`T{}`/`&T{}`/`F()`→*T/`x :=`/range literal) และส่ง engine เดียวกัน
// ไฟล์ใน proof chain (declaration, call site, factory, handler) มี build constraint หรือ `import "C"` = build_constrained
// engine/group ที่ proof พึ่งถูกส่งเป็น argument (R3) ก่อน route = receiver_escapes_to_call (ไม่ไล่ middleware ข้ามฟังก์ชัน)
//   ยกเว้น call ของ registration func/method ที่ parameter ปลายทางไม่ Use ไม่ส่งต่อ ไม่อยู่นอก grammar · composite (R4)/return (R5) ยังไม่นับเป็นการหลุด
// - path param gin ':id' → '{id}' ให้ตรงรูปที่ spa-callers.templateMatchesPath และ Laravel ใช้
// - catch-all '*name' → '{name}' + reason catch_all_param (template เทียบได้ทีละ segment เท่านั้น)
// - receiver ที่พิสูจน์ไม่ได้ → prefix ว่าง + receiver_origin_unproven (ไม่เดา prefix)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { assertContainedPath, joinRepoRel, normalizeRelRoot } from './repo-config.mjs';
import { METHODS } from './endpoint-id.mjs';

export const EXTRACTOR_VERSION = 'go-gin-v1';

const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const UNSUPPORTED = ['Match', 'Static', 'StaticFile', 'StaticFileFS', 'StaticFS', 'NoRoute', 'NoMethod'];
const SKIP_DIRS = new Set(['vendor', 'node_modules', 'testdata', '.git']);

/** แทน comment ด้วย space (รักษา offset/newline) · string/raw string/rune คงเดิม */
export function maskGoComments(code) {
  const c = code.split('');
  let state = 'code';
  for (let i = 0; i < c.length; i += 1) {
    const ch = c[i];
    const nx = c[i + 1] ?? '';
    if (state === 'code') {
      if (ch === '"') state = 'dq';
      else if (ch === '`') state = 'raw';
      else if (ch === "'") state = 'rune';
      else if (ch === '/' && nx === '/') { state = 'lc'; c[i] = ' '; c[i + 1] = ' '; i += 1; }
      else if (ch === '/' && nx === '*') { state = 'bc'; c[i] = ' '; c[i + 1] = ' '; i += 1; }
    } else if (state === 'dq' || state === 'rune') {
      if (ch === '\\') i += 1;
      else if ((state === 'dq' && ch === '"') || (state === 'rune' && ch === "'") || ch === '\n') state = 'code';
    } else if (state === 'raw') {
      if (ch === '`') state = 'code';
    } else if (state === 'lc') {
      if (ch === '\n') state = 'code'; else c[i] = ' ';
    } else if (state === 'bc') {
      if (ch === '*' && nx === '/') { c[i] = ' '; c[i + 1] = ' '; state = 'code'; i += 1; } else if (ch !== '\n') c[i] = ' ';
    }
  }
  return c.join('');
}

/** mask เนื้อใน string/rune ด้วย '_' (ใช้หา token/วงเล็บ ไม่ให้ '(' หรือ '.GET(' ใน string นับ) */
function maskGoStrings(code) {
  const c = code.split('');
  let state = 'code';
  for (let i = 0; i < c.length; i += 1) {
    const ch = c[i];
    if (state === 'code') {
      if (ch === '"') state = 'dq'; else if (ch === '`') state = 'raw'; else if (ch === "'") state = 'rune';
      continue;
    }
    if (state === 'raw') { if (ch === '`') state = 'code'; else if (ch !== '\n') c[i] = '_'; continue; }
    const close = state === 'dq' ? '"' : "'";
    if (ch === '\\') { c[i] = '_'; if (c[i + 1] !== undefined && c[i + 1] !== '\n') c[i + 1] = '_'; i += 1; continue; }
    if (ch === close || ch === '\n') { state = 'code'; continue; }
    c[i] = '_';
  }
  return c.join('');
}

function lineOf(code, pos) {
  let n = 1;
  for (let i = 0; i < pos && i < code.length; i += 1) if (code[i] === '\n') n += 1;
  return n;
}

/** หา ')' คู่ของ '(' ที่ openPos ใน masked code · คืน -1 ถ้าไม่ปิด */
function matchParen(masked, openPos) {
  let depth = 0;
  for (let i = openPos; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

/** แยกอาร์กิวเมนต์ระดับบนสุด คืน [{text, pos}] (text จาก code จริง ตำแหน่งจาก masked) */
function splitArgs(code, masked, start, end) {
  const out = [];
  let depth = 0;
  let from = start;
  const push = (to) => {
    const raw = code.slice(from, to);
    const text = raw.trim();
    if (text !== '') out.push({ text, pos: from + raw.indexOf(text) });
  };
  for (let i = start; i < end; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) { push(i); from = i + 1; }
  }
  push(end);
  return out;
}

/** string literal ล้วน ("..." ไม่มี escape ซับซ้อน หรือ `...`) → ค่า · อื่น = null */
function stringLiteral(text) {
  let m = /^"((?:[^"\\\n]|\\.)*)"$/.exec(text);
  if (m) {
    try { return JSON.parse(`"${m[1]}"`); } catch { return null; }
  }
  m = /^`([^`]*)`$/.exec(text);
  return m ? m[1] : null;
}

/** gin joinPaths: path.Join แล้วคงขีดท้ายถ้า relative ลงท้าย '/' */
export function ginJoinPaths(abs, rel) {
  if (rel === '') return abs;
  const joined = `${abs}/${rel}`.replace(/\/{2,}/g, '/');
  const segs = [];
  for (const s of joined.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') segs.pop(); else segs.push(s);
  }
  let out = `/${segs.join('/')}`;
  if (rel.endsWith('/') && !out.endsWith('/')) out += '/';
  return out;
}

/** ':id' → '{id}' · '*x' → '{x}' (+flag catchAll) */
export function ginPathToTemplate(p) {
  let catchAll = false;
  const out = p.split('/').map((s) => {
    if (s.startsWith(':') && s.length > 1) return `{${s.slice(1)}}`;
    if (s.startsWith('*') && s.length > 1) { catchAll = true; return `{${s.slice(1)}}`; }
    return s;
  }).join('/');
  return { path: out, catchAll };
}

/** เดินหาไฟล์ .go (ไม่รวม _test.go และชื่อขึ้นต้น _ หรือ . ที่ go tool ข้าม) · หยุดที่โฟลเดอร์ย่อยที่มี go.mod ของตัวเอง (module ซ้อน) */
function listGoFiles(dir, out = [], isRoot = true) {
  if (!isRoot && existsSync(join(dir, 'go.mod'))) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.') || e.name.startsWith('_')) continue;
      listGoFiles(join(dir, e.name), out, false);
    } else if (e.isFile() && e.name.endsWith('.go') && !e.name.endsWith('_test.go') && !e.name.startsWith('_') && !e.name.startsWith('.')) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}
const CALL_RE = new RegExp(`(?<![\\w.])([A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*)?(\\)?)\\s*\\.\\s*(${[...VERBS, 'Any', 'Handle', 'Group', 'Use', ...UNSUPPORTED].join('|')})\\s*\\(`, 'g');
const FUNC_RE = /^func\s*(?:\(\s*([A-Za-z_]\w*)?\s*\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?\(([^)]*)\)/gmd;
const MAX_ORIGIN_DEPTH = 4;
const GIN_IMPORT = 'github.com/gin-gonic/gin';
const GOOS = 'aix|android|darwin|dragonfly|freebsd|hurd|illumos|ios|js|linux|nacl|netbsd|openbsd|plan9|solaris|wasip1|windows|zos';
const GOARCH = '386|amd64|amd64p32|arm|armbe|arm64|arm64be|loong64|mips|mipsle|mips64|mips64le|mips64p32|mips64p32le|ppc|ppc64|ppc64le|riscv|riscv64|s390|s390x|sparc|sparc64|wasm';
const BUILD_NAME_RE = new RegExp(`_(?:(?:${GOOS})(?:_(?:${GOARCH}))?|${GOARCH})\\.go$`);
const IDENT = /^[A-Za-z_]\w*$/;
// หลัง token เป็น LHS ของ assignment (x =, x, y :=, x += , x++ ...) — รูปเขียน ไม่ใช่การอ่าน
const LHS_AFTER = /^\s*(?:,\s*[\w.*[\]]+\s*)*(?::=|<<=|>>=|&\^=|[-+*/%&|^]=|=(?!=)|\+\+|--)/;

function paramNames(text) {
  return text.split(',').map((x) => x.trim()).filter(Boolean).map((x) => /^([A-Za-z_]\w*)/.exec(x)?.[1] ?? '');
}

function indexFuncs(f) {
  const out = [];
  for (const m of f.masked.matchAll(FUNC_RE)) {
    const open = f.masked.indexOf('{', m.index + m[0].length);
    const end = open === -1 ? -1 : matchParen(f.masked, open);
    out.push({
      file: f, name: m[3], namePos: m.indices[3][0], recvName: m[1] ?? null, recvType: m[2] ?? null, params: paramNames(m[4]),
      ret: open === -1 ? '' : f.masked.slice(m.index + m[0].length, open).trim(),
      start: m.index, bodyOpen: open, end: end === -1 ? f.masked.length : end,
    });
  }
  return out;
}

function parseImports(commentMasked) {
  const map = new Map();
  const add = (alias, path) => map.set(alias ?? path.split('/').pop(), path);
  for (const b of commentMasked.matchAll(/^import\s*\(([\s\S]*?)\)/gm)) {
    for (const l of b[1].matchAll(/^\s*([A-Za-z_]\w*|\.|_)?\s*"([^"]+)"/gm)) add(l[1], l[2]);
  }
  for (const l of commentMasked.matchAll(/^import\s+([A-Za-z_]\w*|\.|_)?\s*"([^"]+)"/gm)) add(l[1], l[2]);
  return map;
}

/** ความลึก '{' ของ pos ภายในตัว func (1 = ตัวฟังก์ชันโดยตรง) · ไม่อยู่ใน func = 0 */
function braceDepth(fn, pos) {
  if (!fn || fn.bodyOpen === -1 || pos <= fn.bodyOpen) return 0;
  let d = 0;
  const s = fn.file.masked;
  for (let i = fn.bodyOpen; i < pos; i += 1) {
    if (s[i] === '{') d += 1; else if (s[i] === '}') d -= 1;
  }
  return d;
}

/** วงเล็บเปิดในสุดที่ครอบ pos (ค้นใน [lo, pos)) — index หรือ -1 */
function innerOpen(s, lo, pos) {
  let depth = 0;
  for (let i = pos - 1; i >= lo; i -= 1) {
    const ch = s[i];
    if (ch === ')' || ch === ']' || ch === '}') depth += 1;
    else if (ch === '(' || ch === '[' || ch === '{') { if (depth === 0) return i; depth -= 1; }
  }
  return -1;
}

const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * จัดทุกการปรากฏของ name ใน fn (signature + body) ตาม grammar ปิด (ดู header)
 * คืน { binds: [{kind: 'param'|'define'|'range', pos, rhs}], bad: [pos] }
 */
function classifyName(fn, name) {
  const s = fn.file.masked;
  const re = new RegExp(`(?<![\\w.])${escRe(name)}(?!\\w)`, 'g');
  const binds = [];
  const bad = [];
  const sigEnd = fn.bodyOpen === -1 ? fn.end : fn.bodyOpen;
  for (const m of s.slice(fn.start, sigEnd).matchAll(re)) {
    const p = fn.start + m.index;
    if (p === fn.namePos || /^\s*\.\s*[A-Za-z_]/.test(s.slice(p + name.length, p + name.length + 40))) continue; // ชื่อ func เอง · pkg.Type
    if (fn.recvName === name || fn.params.includes(name)) binds.push({ kind: 'param', pos: p }); else bad.push(p); // named result/type ชนชื่อ
  }
  const args = []; // ตำแหน่ง R3 — ใช้ตรวจ engine/group ที่หลุดเข้า call อื่น
  if (fn.bodyOpen === -1) return { binds, bad, args };
  for (const m of s.slice(fn.bodyOpen + 1, fn.end).matchAll(re)) {
    const p = fn.bodyOpen + 1 + m.index;
    const after = s.slice(p + name.length, p + name.length + 300);
    const before = s.slice(Math.max(fn.bodyOpen, p - 300), p);
    const prevT = before.replace(/[ \t]+$/, ''); // ตัดเฉพาะ space/tab — newline ยังนับเป็นต้นประโยค
    const pc = prevT.slice(-1);
    const prevNs = before.trimEnd();
    const pn = prevNs.slice(-1);
    const nc = after.trimStart()[0] ?? '';
    const depth1 = braceDepth(fn, p) === 1;
    const def = /^[ \t]*:=[ \t]*/.exec(after);
    if (def && (pc === '\n' || pc === '{' || pc === ';')) { // B2
      if (depth1) binds.push({ kind: 'define', pos: p, rhs: p + name.length + def[0].length }); else bad.push(p);
      continue;
    }
    const rg = /^\s*:=\s*range\b/.exec(after);
    if (rg && /\bfor\s+_\s*,\s*$/.test(before)) { // B3
      if (depth1) binds.push({ kind: 'range', pos: p, rhs: p + name.length + rg[0].length }); else bad.push(p);
      continue;
    }
    if (LHS_AFTER.test(after)) { bad.push(p); continue; }
    if (/^\s*\{/.test(after)) continue; // R6 `x {`: ชื่อชนิดใน composite T{ / &T{ หรือค่าก่อน block (ไม่ใช่ binding)
    if (pn === '&' && prevNs.slice(-2) !== '&&') { bad.push(p); continue; }
    if (/^\s*\.\s*[A-Za-z_]/.test(after) || /^\s*\(/.test(after)) continue; // R1 R2
    const io = innerOpen(s, fn.bodyOpen + 1, p);
    const opener = io === -1 ? '' : s[io];
    if (opener === '(' && (pn === '(' || pn === ',') && (nc === ',' || nc === ')')
      && !/(?:\b(?:func|var|const|type|import)|\))\s*$/.test(s.slice(Math.max(0, io - 40), io))) { args.push({ pos: p, open: io }); continue; } // R3 (ไม่ใช่ param list/var group)
    if (opener === '{' && (pn === '{' || pn === ',' || (pn === ':' && prevNs.slice(-2) !== '::')) && (nc === ',' || nc === '}')) continue; // R4
    if (/\breturn$/.test(prevT) && /^[ \t]*(?:[\n,;}]|$)/.test(after)) continue; // R5
    bad.push(p);
  }
  return { binds, bad, args };
}

/** expression ทั้งก้อนที่ start: `[&]X(...)` หรือ `[&]X{...}` (X = ident | pkg.ident) จบที่วงเล็บปิด — ไม่มี chain ต่อท้าย */
function exprAt(g, start, end = null) {
  const s = g.masked;
  const m = /^\s*(&?)\s*([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)?)\s*([({])/.exec(s.slice(start, start + 300));
  if (!m) return null;
  const open = start + m[0].length - 1;
  const close = matchParen(s, open);
  if (close === -1) return null;
  let stop = end;
  if (stop === null) { stop = s.indexOf('\n', close); if (stop === -1) stop = s.length; }
  if (!/^\s*;?\s*$/.test(s.slice(close + 1, stop))) return null;
  return { amp: m[1] === '&', callee: m[2].replace(/\s+/g, ''), kind: m[3] === '(' ? 'call' : 'composite', open, close };
}

export function extractGo(repoRoot, rootRel = '.', appId = null) {
  const relRoot = normalizeRelRoot(rootRel);
  const resolvedAppId = appId ?? (relRoot === '.' ? 'api' : relRoot.split('/').pop());
  const appDir = relRoot === '.' ? repoRoot : join(repoRoot, relRoot);
  const stats = { go_files: 0, routes: 0, callsite_scans: 0 };
  const result = (routes, problems) => ({
    app_id: resolvedAppId,
    app_root: relRoot,
    stack_kind: 'go-gin',
    extractor_version: EXTRACTOR_VERSION,
    routes,
    stats: { ...stats, routes: routes.length },
    problems,
    runtime_check: 'not_run',
  });

  const goModRel = joinRepoRel(relRoot, 'go.mod');
  // อ่าน go.mod/go.sum เฉพาะที่ realpath อยู่ใน repo — symlink ออกนอก = ไม่อ่าน
  const contained = (rel) => {
    try { assertContainedPath(repoRoot, rel, 'go module file'); return true; } catch { return false; }
  };
  if (!contained(relRoot) || (existsSync(join(repoRoot, goModRel)) && !contained(goModRel))) {
    return result([], [{ code: 'path_outside_repo', location: goModRel, detail: 'go.mod หรือ app root ชี้ออกนอก repo (symlink) — ไม่อ่าน' }]);
  }
  const goMod = existsSync(join(appDir, 'go.mod')) ? readFileSync(join(appDir, 'go.mod'), 'utf8') : null;
  if (goMod === null || !/^\s*(?:require\s+)?github\.com\/gin-gonic\/gin\s+v/m.test(goMod)) {
    return result([], [{ code: 'go_framework_unsupported', location: goModRel, detail: 'go.mod ไม่ require github.com/gin-gonic/gin — extractor go v1 รองรับ gin เท่านั้น' }]);
  }
  const modulePath = /^module\s+(\S+)/m.exec(goMod)?.[1] ?? null;
  const goSumRel = joinRepoRel(relRoot, 'go.sum');
  const moduleFiles = [goModRel, ...(existsSync(join(appDir, 'go.sum')) && contained(goSumRel) ? [goSumRel] : [])];

  const files = listGoFiles(appDir).sort().map((abs) => {
    const rel = joinRepoRel(relRoot, relative(appDir, abs).split(sep).join('/'));
    const code = readFileSync(abs, 'utf8');
    const cm = maskGoComments(code);
    const head = code.slice(0, Math.max(0, cm.search(/^package\s/m)));
    const imports = parseImports(cm);
    // import "C" = cgo → implicit build constraint (ต้องมี cgo)
    const constrained = /^\s*\/\/(?:go:build\s|\s*\+build\s)/m.test(head) || BUILD_NAME_RE.test(abs) || [...imports.values()].includes('C');
    return { abs, rel, code, masked: maskGoStrings(cm), imports, constrained, dir: rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.' };
  });
  stats.go_files = files.length;
  const byDir = new Map();
  const byRel = new Map();
  const funcs = [];
  for (const f of files) {
    byDir.set(f.dir, [...(byDir.get(f.dir) ?? []), f]);
    byRel.set(f.rel, f);
    f.funcs = indexFuncs(f);
    funcs.push(...f.funcs);
  }
  const fnAt = (f, pos) => f.funcs.find((fn) => fn.start <= pos && pos <= fn.end) ?? null;
  const pkgDirOf = (importPath) => {
    if (!modulePath || !importPath) return null;
    if (importPath === modulePath) return relRoot;
    if (!importPath.startsWith(`${modulePath}/`)) return null;
    return joinRepoRel(relRoot, importPath.slice(modulePath.length + 1));
  };
  const pkgFilesRel = (dir) => (byDir.get(dir) ?? []).map((x) => x.rel);
  const ginAliasOf = (f) => [...f.imports].find(([, p]) => p === GIN_IMPORT)?.[0] ?? null;

  const classMemo = new Map();
  function classify(fn, name) {
    const k = `${fn.file.rel}#${fn.start}#${name}`;
    if (!classMemo.has(k)) classMemo.set(k, classifyName(fn, name));
    return classMemo.get(k);
  }
  const where = (fn, pos) => `${fn.file.rel}:${lineOf(fn.file.code, pos)}`;
  /** local: binding เดียวพอดี + การปรากฏอื่นอยู่ใน grammar — คืน binding หรือ {err} */
  function bindingOf(fn, name) {
    const c = classify(fn, name);
    if (c.bad.length > 0) return { err: `${name} ปรากฏในรูปนอก grammar ที่ ${where(fn, c.bad[0])}` };
    if (c.binds.length !== 1) return { err: `${name} มี binding ${c.binds.length} ตัวใน ${fn.name} (ต้องพอดี 1)` };
    return c.binds[0];
  }
  /** ชื่อระดับ package/file (import alias, func ในแพ็กเกจ) — ต้องไม่มี local ชื่อชนเลยใน fn */
  function pkgNameErr(fn, name) {
    const c = classify(fn, name);
    if (c.bad.length > 0) return `${name} ปรากฏในรูปนอก grammar ที่ ${where(fn, c.bad[0])}`;
    if (c.binds.length > 0) return `${name} ถูกผูกเป็น local ใน ${fn.name} ที่ ${where(fn, c.binds[0].pos)} — ชนชื่อระดับ package`;
    return null;
  }

  /** func ระดับ package ที่ถูกเรียกแบบ alias.F หรือ F จากไฟล์ f — คืน func เดียวหรือ null */
  function resolveCallee(f, callee) {
    const parts = callee.split('.');
    let dir = f.dir;
    if (parts.length === 2) dir = pkgDirOf(f.imports.get(parts[0]));
    else if (parts.length !== 1) return null;
    if (dir === null) return null;
    const hits = funcs.filter((fn) => fn.file.dir === dir && fn.recvType === null && fn.name === parts[parts.length - 1]);
    return hits.length === 1 ? hits[0] : null;
  }

  // index call site ต่อชื่อ — สแกน module ครั้งเดียวต่อชื่อ (memo)
  const siteIndex = new Map();
  function sitesOf(name) {
    if (siteIndex.has(name)) return siteIndex.get(name);
    stats.callsite_scans += 1;
    const re = new RegExp(`(?<![\\w.])(?:([A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*)\\s*\\.\\s*)?${escRe(name)}\\s*\\(`, 'g');
    const out = [];
    let stray = null;
    const any = new RegExp(`(?<!\\w)${escRe(name)}(?!\\w)`, 'g');
    const tail = new RegExp(`${escRe(name)}\\s*\\($`);
    for (const g of files) {
      const known = new Set();
      for (const sm of g.masked.matchAll(re)) {
        known.add(sm.index + sm[0].search(tail));
        if (/func\s*(?:\([^)]*\)\s*)?$/.test(g.masked.slice(Math.max(0, sm.index - 120), sm.index))) continue; // บรรทัดประกาศ
        out.push({ g, pos: sm.index, recv: sm[1] ?? null, open: sm.index + sm[0].length - 1 });
      }
      // ทุกการปรากฏของชื่อใน module ต้องเป็น: ประกาศ · call ที่ receiver เป็น ident chain · ต้นบรรทัด `N(` (method spec ใน interface)
      // อื่นใด (method value, `x().N(`, `(*T).N(`) = call site ที่ไม่เห็น → พิสูจน์ "ทุก call site" ไม่ได้
      for (const am of g.masked.matchAll(any)) {
        if (stray || known.has(am.index)) continue;
        const lineStart = g.masked.lastIndexOf('\n', am.index - 1) + 1;
        if (/^\s*$/.test(g.masked.slice(lineStart, am.index)) && /^\s*\(/.test(g.masked.slice(am.index + name.length))) continue;
        stray = `${g.rel}:${lineOf(g.code, am.index)}`;
      }
    }
    const res = { sites: out, stray };
    siteIndex.set(name, res);
    return res;
  }

  /** ชนิดของ expression [start,end): T{}/&T{}/pkg.T{} · F()/pkg.F() ที่ return T/*T — qualifier ต้องไม่ชน local */
  function typesOfExpr(g, fn2, start, end, d) {
    if (!fn2 || d > 3) return null;
    const ex = exprAt(g, start, end);
    if (!ex) return null;
    const q = ex.callee.split('.');
    if (pkgNameErr(fn2, q[0])) return null;
    if (ex.kind === 'composite') {
      const dir = q.length === 2 ? pkgDirOf(g.imports.get(q[0])) : g.dir;
      return dir === null ? null : { types: [{ dir, type: q[q.length - 1] }], range: null };
    }
    if (ex.amp) return null;
    const callee = resolveCallee(g, ex.callee);
    const t = callee && /^\*?\s*([A-Za-z_]\w*)$/.exec(callee.ret);
    return t ? { types: [{ dir: callee.file.dir, type: t[1] }], range: null } : null;
  }

  /** ชนิดของ local ident ที่ pos: binding `x := <expr>` หรือ `for _, x := range []I{...}` (คืน range = ช่วง body ของ loop) */
  function typesOfIdent(g, fn2, e, pos, d) {
    if (!fn2 || d > 3) return null;
    const b = bindingOf(fn2, e);
    if (b.err || b.pos > pos) return null;
    if (b.kind === 'define') return typesOfExpr(g, fn2, b.rhs, null, d + 1);
    if (b.kind !== 'range') return null;
    const s = g.masked;
    let p = b.rhs;
    const lb = /^\s*\[\]\s*/.exec(s.slice(p));
    if (!lb) return null;
    p += lb[0].length;
    const it = /^interface\s*\{/.exec(s.slice(p));
    if (it) p = matchParen(s, p + it[0].length - 1) + 1;
    else { const tn = /^\*?[A-Za-z_][\w.]*/.exec(s.slice(p)); if (!tn) return null; p += tn[0].length; }
    p += /^\s*/.exec(s.slice(p))[0].length;
    if (p <= 0 || s[p] !== '{') return null;
    const close = matchParen(s, p);
    const bodyOpen = close === -1 ? -1 : close + 1 + /^\s*/.exec(s.slice(close + 1))[0].length;
    if (bodyOpen === -1 || s[bodyOpen] !== '{') return null;
    const types = [];
    for (const el of splitArgs(g.code, s, p + 1, close)) {
      const r = IDENT.test(el.text) ? typesOfIdent(g, fn2, el.text, el.pos, d + 1) : typesOfExpr(g, fn2, el.pos, el.pos + el.text.length, d + 1);
      if (!r || r.range) return null;
      types.push(...r.types);
    }
    return { types, range: { start: bodyOpen, end: matchParen(s, bodyOpen) } };
  }

  /** v.Use(...) ใน fn ช่วง [from, pos): depth 1 = ติดตั้งทุกทาง · ซ้อน = taint conditional_middleware */
  function usesOf(fn, v, from, pos) {
    const f = fn.file;
    const mw = [];
    let taint = null;
    for (const u of f.masked.slice(from, pos).matchAll(new RegExp(`(?<![\\w.])${escRe(v)}\\s*\\.\\s*Use\\s*\\(`, 'g'))) {
      const upos = from + u.index;
      const open = upos + u[0].length - 1;
      const close = matchParen(f.masked, open);
      if (close === -1) return { err: `${v}.Use( ไม่มีวงเล็บปิดที่ ${where(fn, upos)}` };
      if (braceDepth(fn, upos) !== 1) {
        taint = taint ?? { code: 'conditional_middleware', location: where(fn, upos), detail: `${v}.Use() อยู่ใน block ซ้อน/เงื่อนไข — ไม่รู้ว่าติดตั้งทุกทาง` };
        continue;
      }
      mw.push(...splitArgs(f.code, f.masked, open + 1, close).map((a) => a.text));
    }
    return { mw, taint };
  }

  /** engine จาก call ทั้ง RHS ไม่มี argument: ginAlias.New/Default หรือ factory ที่ return engine */
  function engineCall(fn, callee, depth) {
    const f = fn.file;
    const parts = callee.split('.');
    const clash = pkgNameErr(fn, parts[0]);
    if (clash) return { err: clash };
    const ga = ginAliasOf(f);
    if (ga && parts.length === 2 && parts[0] === ga && parts[1] === 'New') return { global: [], files: [f.rel], unresolved: null };
    if (ga && parts.length === 2 && parts[0] === ga && parts[1] === 'Default') return { global: ['gin.Logger()', 'gin.Recovery()'], files: [f.rel], unresolved: null };
    const fac = resolveCallee(f, callee);
    if (!fac) return { err: `${callee}() ไม่ใช่ gin.New/Default หรือ factory ใน module ที่ resolve ได้` };
    const body = fac.file.masked.slice(fac.bodyOpen, fac.end);
    const rets = [...body.matchAll(/\breturn\b/g)];
    const ret = rets.length === 1 ? /^return\s+([A-Za-z_]\w*)\s*$/m.exec(body.slice(rets[0].index)) : null;
    if (!ret || braceDepth(fac, fac.bodyOpen + rets[0].index) !== 1) return { err: `factory ${fac.name} ต้องมี return ตัวแปรเดียวที่ depth 1` };
    const o = scopeOf(fac, ret[1], fac.end, depth + 1);
    if (o.err) return o;
    if (o.kind !== 'engine') return { err: `factory ${fac.name} คืน group ไม่ใช่ engine` };
    return { global: o.global, files: [...o.files, f.rel], unresolved: o.unresolved };
  }

  /** parameter v ของ fn = engine เมื่อทุก call site resolve receiver ได้และส่ง engine ที่ global ตรงกัน */
  const originMemo = new Map();
  function paramEngine(fn, v, depth) {
    const key = `${fn.file.rel}#${fn.start}#${v}`;
    if (originMemo.has(key)) return originMemo.get(key) ?? { err: `${fn.name} วนเรียกตัวเอง` };
    originMemo.set(key, null); // กันวน
    const idx = fn.params.indexOf(v);
    let agreed = null;
    let err = null;
    const { sites, stray } = sitesOf(fn.name);
    if (stray) err = `${fn.name} ปรากฏที่ ${stray} ในรูปที่ไม่ใช่ call site ที่ตรวจได้ (method value/receiver เป็น expression)`;
    for (const s of err ? [] : sites) {
      const fn2 = fnAt(s.g, s.pos);
      const at = `${s.g.rel}:${lineOf(s.g.code, s.pos)}`;
      let range = null;
      if (fn.recvType && !s.recv) continue; // ไม่มี receiver = func คนละตัว/method spec ใน interface ไม่ใช่ call ของ method นี้
      if (!fn2) { err = `call site ${at} อยู่นอก func`; break; }
      if (fn.recvType) {
        const t = s.recv.includes('.') ? null : typesOfIdent(s.g, fn2, s.recv, s.pos, 0);
        if (!t) { err = `call site ${at}: ชนิดของ receiver ${s.recv} resolve ไม่ได้`; break; }
        // ชนิดอื่นข้ามได้เฉพาะเมื่อประกาศ method ชื่อนี้เอง (ไม่ใช่ embedding/interface ที่อาจ forward มาที่ method นี้)
        const mine = (x) => x.dir === fn.file.dir && x.type === fn.recvType;
        const owns = (x) => funcs.some((y) => y.file.dir === x.dir && y.recvType === x.type && y.name === fn.name);
        const foreign = t.types.find((x) => !mine(x) && !owns(x));
        if (foreign) { err = `call site ${at}: ชนิด ${foreign.type} ไม่ได้ประกาศ ${fn.name} เอง (embedding/interface) — พิสูจน์ไม่ได้ว่าเรียก method ไหน`; break; }
        if (!t.types.some(mine)) continue;
        range = t.range;
      } else {
        const head = s.recv ?? fn.name;
        if (pkgNameErr(fn2, head)) { err = `call site ${at}: ${pkgNameErr(fn2, head)}`; break; }
        const dot = !s.recv && [...s.g.imports].some(([a, p]) => a === '.' && pkgDirOf(p) === fn.file.dir);
        if (dot) { err = `call site ${at}: dot import ของแพ็กเกจ ${fn.file.dir}`; break; }
        const target = s.recv ? (s.recv.includes('.') ? null : pkgDirOf(s.g.imports.get(s.recv))) : s.g.dir;
        if (target !== fn.file.dir) continue;
      }
      const dep = braceDepth(fn2, s.pos);
      const ok = range ? (dep === 2 && s.pos > range.start && s.pos < range.end) : dep === 1;
      if (!ok) { err = `call site ${at} อยู่ใน block ซ้อน/เงื่อนไข`; break; }
      const close = matchParen(s.g.masked, s.open);
      const arg = close === -1 ? null : splitArgs(s.g.code, s.g.masked, s.open + 1, close)[idx];
      const o = arg ? scopeOf(fn2, arg.text, s.pos, depth + 1) : { err: `call site ${at} ไม่มี argument ตำแหน่ง ${idx}` };
      if (o.err) { err = `call site ${at}: ${o.err}`; break; }
      if (o.kind !== 'engine' || o.prefix) { err = `call site ${at} ส่ง group ไม่ใช่ engine`; break; }
      const k = JSON.stringify([o.global, o.unresolved?.code ?? null]);
      if (agreed && agreed.key !== k) { err = `call site ${at} ส่ง engine ที่ middleware ต่างกัน`; break; }
      agreed = { key: k, global: o.global, unresolved: o.unresolved, files: [...new Set([...(agreed?.files ?? []), ...o.files, s.g.rel])] };
    }
    const res = err ? { err } : agreed ? { global: agreed.global, files: agreed.files, unresolved: agreed.unresolved } : { err: `ไม่มี call site ของ ${fn.name} ที่ส่ง engine` };
    originMemo.set(key, res);
    return res;
  }

  /**
   * scope ของ identifier v ที่ pos ใน fn — {kind: 'engine'|'group', prefix, middleware, global, files, unresolved} หรือ {err}
   * v ต้องผ่าน bindingOf (grammar ปิด) · binding = param (engine ผ่าน call site) | define (gin.New/factory/Group)
   */
  function scopeOf(fn, v, pos, depth = 0) {
    if (!fn) return { err: `${v} อยู่นอก func` };
    if (depth > MAX_ORIGIN_DEPTH) return { err: `ไล่ที่มาลึกเกิน ${MAX_ORIGIN_DEPTH} ชั้น` };
    if (!IDENT.test(v)) return { err: `${v} ไม่ใช่ identifier` };
    const b = bindingOf(fn, v);
    if (b.err) return b;
    const f = fn.file;
    let base;
    let from;
    if (b.kind === 'param') {
      if (!fn.params.includes(v)) return { err: `${v} เป็น receiver ไม่ใช่ parameter` };
      const o = paramEngine(fn, v, depth);
      if (o.err) return o;
      base = { kind: 'engine', prefix: '', middleware: [], global: o.global, files: o.files, unresolved: o.unresolved };
      from = fn.bodyOpen;
    } else if (b.kind === 'define') {
      if (b.pos > pos) return { err: `${v} ถูกใช้ก่อน binding` };
      const ex = exprAt(f, b.rhs);
      if (!ex || ex.kind !== 'call' || ex.amp) return { err: `RHS ของ ${v} ที่ ${where(fn, b.pos)} ไม่อยู่ใน grammar` };
      const args = splitArgs(f.code, f.masked, ex.open + 1, ex.close);
      const gm = /^([A-Za-z_]\w*)\.Group$/.exec(ex.callee);
      if (gm) {
        const parent = scopeOf(fn, gm[1], b.pos, depth + 1);
        if (parent.err) return parent;
        const lit = args[0] ? stringLiteral(args[0].text) : null;
        base = {
          kind: 'group',
          prefix: lit === null ? parent.prefix : ginJoinPaths(parent.prefix || '/', lit),
          middleware: [...parent.middleware, ...args.slice(1).map((a) => a.text)],
          global: parent.global,
          files: parent.files,
          unresolved: parent.unresolved ?? (lit === null ? { code: 'group_prefix_not_literal', location: where(fn, b.pos), detail: `prefix ของ Group ไม่ใช่ string literal: ${args[0]?.text ?? '(ไม่มี)'}` } : null),
        };
      } else if (args.length === 0) {
        const o = engineCall(fn, ex.callee, depth);
        if (o.err) return o;
        base = { kind: 'engine', prefix: '', middleware: [], global: o.global, files: o.files, unresolved: o.unresolved };
      } else {
        return { err: `RHS ของ ${v} ที่ ${where(fn, b.pos)} ไม่อยู่ใน grammar` };
      }
      from = b.pos;
    } else {
      return { err: `${v} เป็น range var — ไม่ใช่ engine/group` };
    }
    const u = usesOf(fn, v, from, pos);
    if (u.err) return u;
    return {
      ...base,
      middleware: base.kind === 'group' ? [...base.middleware, ...u.mw] : base.middleware,
      global: base.kind === 'engine' ? [...base.global, ...u.mw] : base.global,
      unresolved: base.unresolved ?? u.taint ?? escapeOf(fn, v, from, pos),
    };
  }

  /**
   * v ถูกส่งเป็น argument (R3) ก่อน pos → func ปลายทางอาจ Use/แก้ engine/group ตัวนี้ — ไม่ไล่ middleware ข้ามฟังก์ชัน
   * ยกเว้นเดียว: call ของ registration func/method ที่ทุกตัวชื่อนั้นใน module ใช้ parameter นั้นแบบ ไม่ Use ไม่ส่งต่อ ไม่อยู่นอก grammar
   */
  function escapeOf(fn, v, from, pos) {
    const f = fn.file;
    for (const a of classify(fn, v).args) {
      if (a.pos <= from || a.pos >= pos) continue;
      const callee = /(?<![\w.])(?:([A-Za-z_]\w*)\s*\.\s*)?([A-Za-z_]\w*)\s*$/.exec(f.masked.slice(Math.max(0, a.open - 120), a.open));
      const close = matchParen(f.masked, a.open);
      const idx = close === -1 ? -1 : splitArgs(f.code, f.masked, a.open + 1, close).findIndex((x) => x.pos === a.pos);
      let cands = [];
      if (callee && idx !== -1) {
        const [, q, n] = callee;
        if (!q) {
          cands = pkgNameErr(fn, n) ? [] : funcs.filter((x) => x.file.dir === f.dir && !x.recvType && x.name === n);
        } else if (f.imports.has(q) && !pkgNameErr(fn, q)) {
          cands = funcs.filter((x) => x.file.dir === pkgDirOf(f.imports.get(q)) && !x.recvType && x.name === n);
        } else {
          let recvTypes = null;
          if (fn.recvName === q && fn.recvType) {
            const rc = classify(fn, q);
            if (rc.bad.length === 0 && rc.binds.length === 1) recvTypes = [{ dir: f.dir, type: fn.recvType }];
          } else {
            const rt = typesOfIdent(f, fn, q, a.pos, 0);
            if (rt && rt.types.length > 0 && (!rt.range || (a.pos >= rt.range.start && a.pos <= rt.range.end))) {
              recvTypes = rt.types;
            }
          }
          if (recvTypes) {
            for (const rt of recvTypes) {
              const hits = funcs.filter((x) => x.file.dir === rt.dir && x.recvType === rt.type && x.name === n);
              if (hits.length === 0) { cands = []; break; }
              cands.push(...hits);
            }
          }
        }
      }
      const safe = cands.length > 0 && cands.every((c) => {
        const pn = c.params[idx];
        if (!pn) return false;
        const cc = classify(c, pn);
        return cc.bad.length === 0 && cc.args.length === 0
          && !new RegExp(`(?<![\\w.])${escRe(pn)}\\s*\\.\\s*Use\\s*\\(`).test(c.file.masked.slice(c.bodyOpen, c.end));
      });
      if (!safe) {
        return { code: 'receiver_escapes_to_call', location: where(fn, a.pos), detail: `${v} ถูกส่งเป็น argument ให้ ${callee?.[0]?.trim() || 'call'}() ก่อนลงทะเบียน route — func ปลายทางอาจติด middleware/แก้ ${v} (ไม่ไล่ข้ามฟังก์ชัน)` };
      }
    }
    return null;
  }

  /** handler แบบ qualified: recv.Field.Method · pkg.Func · Func — ชื่อหัวต้องผ่าน grammar (recv = binding เดียว · อื่น = ไม่มี local) */
  function resolveHandler(f, fn, text) {
    const parts = text.split('.');
    if (fn) {
      const isRecv = fn.recvName === parts[0];
      const c = classify(fn, parts[0]);
      if (c.bad.length > 0 || c.binds.length !== (isRecv ? 1 : 0)) {
        return { reason: ['handler_binding_unproven', c.bad.length > 0 ? `${parts[0]} ปรากฏในรูปนอก grammar ที่ ${where(fn, c.bad[0])}` : `${parts[0]} มี binding local ${c.binds.length} ตัวใน ${fn.name}`] };
      }
    }
    const one = (hits, what) => (hits.length === 1
      ? { hit: hits[0] }
      : { reason: hits.length > 1 ? ['handler_ambiguous', `${what} มี ${hits.length} ตัว`] : ['handler_method_not_found', `ไม่พบ ${what}`] });
    if (parts.length === 1) {
      return one(funcs.filter((x) => x.file.dir === f.dir && !x.recvType && x.name === text), `func ${text} ในแพ็กเกจ ${f.dir}`);
    }
    if (parts.length === 2) {
      const ip = f.imports.get(parts[0]);
      if (fn && fn.recvName === parts[0]) {
        return one(funcs.filter((x) => x.file.dir === f.dir && x.recvType === fn.recvType && x.name === parts[1]), `method ${fn.recvType}.${parts[1]}`);
      }
      if (ip) {
        const dir = pkgDirOf(ip);
        if (dir === null) return { reason: ['handler_external_package', `${parts[0]} (${ip}) อยู่นอก module`] };
        return one(funcs.filter((x) => x.file.dir === dir && !x.recvType && x.name === parts[1]), `func ${parts[1]} ในแพ็กเกจ ${dir}`);
      }
      return { reason: ['handler_not_resolved', `ไม่รู้ชนิดของ ${parts[0]}`] };
    }
    if (parts.length === 3 && fn && fn.recvName === parts[0]) {
      const types = [];
      for (const pf of byDir.get(f.dir) ?? []) {
        for (const tm of pf.masked.matchAll(new RegExp(`^type\\s+${escRe(fn.recvType)}\\s+struct\\s*\\{`, 'gm'))) {
          const open = tm.index + tm[0].length - 1;
          const body = pf.masked.slice(open, matchParen(pf.masked, open));
          const fm = new RegExp(`^\\s*${escRe(parts[1])}\\s+\\*?([A-Za-z_][\\w.]*)`, 'm').exec(body);
          if (fm) types.push(fm[1]);
        }
      }
      if (types.length !== 1 || types[0].includes('.')) return { reason: ['handler_not_resolved', `field ${fn.recvType}.${parts[1]} หาชนิดในแพ็กเกจไม่ได้`] };
      return one(funcs.filter((x) => x.file.dir === f.dir && x.recvType === types[0] && x.name === parts[2]), `method ${types[0]}.${parts[2]}`);
    }
    return { reason: ['handler_not_resolved', `selector ${text} ไม่รองรับ`] };
  }

  const routes = [];
  const problems = [];
  for (const f of files) {
    if (!/\.\s*(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any|Handle|Group|Use|Match|Static\w*|NoRoute|NoMethod)\s*\(/.test(f.masked)) continue;
    const masked = f.masked;

    for (const m of masked.matchAll(CALL_RE)) {
      const recv = m[1] ?? null;
      const viaCall = m[2] === ')';
      const op = m[3];
      const open = m.index + m[0].length - 1;
      const close = matchParen(masked, open);
      const line = lineOf(f.code, m.index + m[0].indexOf(op));
      const loc = `${f.rel}:${line}`;
      const fn = fnAt(f, m.index);
      const direct = braceDepth(fn, m.index) === 1; // registration ต้องอยู่ในตัวฟังก์ชันระดับบนสุดโดยตรง
      if (close === -1) { problems.push({ code: 'registration_unparsed', location: loc, detail: `.${op}( ไม่มีวงเล็บปิด` }); continue; }
      const args = splitArgs(f.code, masked, open + 1, close);
      if (UNSUPPORTED.includes(op)) {
        problems.push({ code: 'unsupported_registration', location: loc, detail: `.${op}() ไม่รองรับใน extractor go v1` });
        continue;
      }
      if (op === 'Use') continue; // นับใน scopeOf ตอน resolve receiver ของ route
      if (op === 'Group') {
        // Group ที่ผูกตัวแปรถูกพิสูจน์ตอน route ใช้ (scopeOf) · ไม่ผูก = route ใต้ group ตามไม่ได้
        if (!/(?<![\w.])[A-Za-z_]\w*\s*:?=\s*$/.test(masked.slice(Math.max(0, m.index - 200), m.index))) {
          problems.push({ code: 'group_not_assigned', location: loc, detail: '.Group() ไม่ได้ผูกตัวแปร — route ใต้ group นี้ตามไม่ได้' });
        }
        continue;
      }

      let scope;
      if (viaCall || !recv) {
        scope = { prefix: '', middleware: [], global: [], files: [], unresolved: { code: 'receiver_not_resolved', location: loc, detail: `receiver ของ .${op}() เป็น call expression — ไม่ตาม chain` } };
      } else {
        const sc = scopeOf(fn, recv, m.index);
        scope = sc.err
          ? { prefix: '', middleware: [], global: [], files: [], unresolved: { code: 'receiver_origin_unproven', location: loc, detail: `พิสูจน์ไม่ได้ว่า ${recv} คือ gin engine หรือ group ที่รู้ prefix: ${sc.err}` } }
          : sc;
      }

      let method;
      let rest = args;
      if (op === 'Handle') {
        const lit = args[0] ? stringLiteral(args[0].text) : null;
        if (lit === null || !METHODS.includes(lit) || lit === 'ANY') {
          problems.push({ code: 'method_not_literal', location: loc, detail: `Handle() method ไม่ใช่ HTTP method literal ที่รองรับ: ${args[0]?.text ?? '(ไม่มี)'}` });
          continue;
        }
        method = lit;
        rest = args.slice(1);
      } else {
        method = op === 'Any' ? 'ANY' : op;
      }
      const pathArg = rest[0];
      const lit = pathArg ? stringLiteral(pathArg.text) : null;
      if (lit === null) {
        problems.push({ code: 'path_not_literal', location: loc, detail: `path ไม่ใช่ string literal: ${pathArg?.text ?? '(ไม่มี)'}` });
        continue;
      }
      if (rest.length < 2) {
        problems.push({ code: 'handler_missing', location: loc, detail: `.${op}() ไม่มี handler` });
        continue;
      }
      const reasons = [];
      if (scope.unresolved) reasons.push(scope.unresolved);
      if (!direct) reasons.push({ code: 'conditional_registration', location: loc, detail: 'registration อยู่ใน if/for/switch/select/func literal/block ซ้อน' });
      const { path, catchAll } = ginPathToTemplate(ginJoinPaths(scope.prefix || '/', lit));
      if (catchAll) reasons.push({ code: 'catch_all_param', location: loc, detail: `catch-all '*' ใน ${lit} จับหลาย segment — template เทียบได้ทีละ segment` });

      const h = rest[rest.length - 1].text;
      let handler;
      let handlerDir = f.dir;
      if (/^func\s*\(/.test(h)) {
        handler = { kind: 'closure', symbol: 'closure', file: f.rel, line };
      } else if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(h)) {
        const res = resolveHandler(f, fn, h);
        if (res.hit) {
          handler = { kind: 'controller', symbol: h, file: res.hit.file.rel, line: lineOf(res.hit.file.masked, res.hit.start) };
          handlerDir = res.hit.file.dir;
        } else {
          handler = { kind: 'controller', symbol: h, file: f.rel, line };
          reasons.push({ code: res.reason[0], location: loc, detail: res.reason[1] });
        }
      } else {
        handler = { kind: 'closure', symbol: 'unresolved', file: f.rel, line };
        reasons.push({ code: 'handler_not_resolved', location: loc, detail: `handler รูปไม่รู้จัก: ${h.slice(0, 80)}` });
      }
      // ทุกไฟล์ใน proof chain (declaration, call site/factory ที่พิสูจน์ engine, handler) ต้องไม่มี build constraint
      const constrained = [f.rel, ...scope.files, handler.file].find((rel) => byRel.get(rel)?.constrained);
      if (constrained) reasons.push({ code: 'build_constrained', location: constrained, detail: 'ไฟล์ใน proof chain มี build constraint (//go:build, // +build, _GOOS/_GOARCH หรือ import "C") — ไม่รู้ build target' });
      const declared = [...scope.middleware, ...rest.slice(1, -1).map((a) => a.text)];
      // closure ของไฟล์: ทั้งแพ็กเกจของ handler + go.mod/go.sum + ไฟล์ที่พิสูจน์ engine/global middleware
      // shortcut: ไม่ตาม import ข้ามแพ็กเกจ (service/repo แพ็กเกจอื่น) — บันทึกใน SKILL.md
      const pathFiles = [...new Set([...pkgFilesRel(handlerDir), ...moduleFiles, ...scope.files])].sort();
      routes.push({
        method,
        path,
        endpoint: `${method} ${path}`,
        domain: null,
        declarations: [{ file: f.rel, line }],
        handler,
        route_name: null,
        implicit_from: null,
        aliases: [],
        middleware: { global: scope.global, declared, expanded: [...scope.global, ...declared], priority: [] },
        files: pathFiles,
        tests: [],
        test_files: [],
        test_binding: 'unresolved',
        test_binding_reason: 'extractor go v1 ยังไม่ derive binding ของ _test.go — ต้อง derive ก่อนระบุ mapped/absent',
        bruno: 'absent',
        state: reasons.length === 0 ? 'resolved_static' : 'unresolved',
        reasons,
      });
    }
  }
  return result(routes, problems);
}
