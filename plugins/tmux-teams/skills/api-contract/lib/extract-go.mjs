// extractor Go (gin) — สกัด route แบบ static จาก <recv>.GET/POST/.../Any/Handle + Group/Use
// fail closed: path/group/receiver ที่ resolve ไม่ได้ = reason (ไม่เดา)
// - path param gin ':id' → '{id}' ให้ตรงรูปที่ spa-callers.templateMatchesPath และ Laravel ใช้
// - catch-all '*name' → '{name}' + reason catch_all_param (template เทียบได้ทีละ segment เท่านั้น)
// - receiver ที่ไม่ได้มาจาก .Group() ในไฟล์เดียวกัน = root (prefix ว่าง) — ไม่ตามข้ามฟังก์ชัน/ไฟล์
//   shortcut: ไม่ทำ interprocedural (เช่น RegisterRoutes(g) ที่ caller ส่ง group มา) — อัปเกรดเมื่อมี repo ที่ทำแบบนั้นจริง
// - Group var ผูกภายใน top-level func เดียว (ไม่แยก block ซ้อนใน func)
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

/** เดินหาไฟล์ .go (ไม่รวม _test.go) · หยุดที่โฟลเดอร์ย่อยที่มี go.mod ของตัวเอง (module ซ้อน) */
function listGoFiles(dir, out = [], isRoot = true) {
  if (!isRoot && existsSync(join(dir, 'go.mod'))) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.') || e.name.startsWith('_')) continue;
      listGoFiles(join(dir, e.name), out, false);
    } else if (e.isFile() && e.name.endsWith('.go') && !e.name.endsWith('_test.go')) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

const CALL_RE = new RegExp(`(?<![\\w.])([A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*)?(\\)?)\\s*\\.\\s*(${[...VERBS, 'Any', 'Handle', 'Group', 'Use', ...UNSUPPORTED].join('|')})\\s*\\(`, 'g');
const FUNC_RE = /^func\s*(?:\(\s*([A-Za-z_]\w*)?\s*\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?\(([^)]*)\)/gm;
const MAX_ORIGIN_DEPTH = 4;
const GIN_IMPORT = 'github.com/gin-gonic/gin';
const GOOS = 'aix|android|darwin|dragonfly|freebsd|hurd|illumos|ios|js|linux|nacl|netbsd|openbsd|plan9|solaris|wasip1|windows|zos';
const GOARCH = '386|amd64|amd64p32|arm|armbe|arm64|arm64be|loong64|mips|mipsle|mips64|mips64le|mips64p32|mips64p32le|ppc|ppc64|ppc64le|riscv|riscv64|s390|s390x|sparc|sparc64|wasm';
const BUILD_NAME_RE = new RegExp(`_(?:(?:${GOOS})(?:_(?:${GOARCH}))?|${GOARCH})\\.go$`);

function paramNames(text) {
  return text.split(',').map((x) => x.trim()).filter(Boolean).map((x) => /^([A-Za-z_]\w*)/.exec(x)?.[1] ?? '');
}

function indexFuncs(f) {
  const out = [];
  for (const m of f.masked.matchAll(FUNC_RE)) {
    const open = f.masked.indexOf('{', m.index + m[0].length);
    const end = open === -1 ? -1 : matchParen(f.masked, open);
    out.push({
      file: f, name: m[3], recvName: m[1] ?? null, recvType: m[2] ?? null, params: paramNames(m[4]),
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

/** ปลาย block '{' ที่ครอบ pos ในสุด (ข้าม ( [ ที่ครอบอยู่) */
function blockEndAt(masked, pos) {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i -= 1) {
    const ch = masked[i];
    if (ch === '}' || ch === ')' || ch === ']') depth += 1;
    else if (ch === '{' || ch === '(' || ch === '[') {
      if (depth > 0) depth -= 1;
      else if (ch === '{') { const e = matchParen(masked, i); return e === -1 ? masked.length : e; }
    }
  }
  return masked.length;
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

const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** ชื่อ n ถูกผูกใหม่ใน fn ก่อน pos (parameter, :=, var, parameter ของ func literal) */
function shadowedIn(fn, n, pos) {
  if (!fn) return false;
  if (fn.params.includes(n) || fn.recvName === n) return true;
  const body = fn.file.masked.slice(fn.bodyOpen, pos);
  const e = escRe(n);
  return new RegExp(`(?<![\\w.])${e}\\s*(?:,\\s*[A-Za-z_]\\w*\\s*)*:=`).test(body)
    || new RegExp(`,\\s*${e}\\s*(?:,\\s*[A-Za-z_]\\w*\\s*)*:=`).test(body)
    || new RegExp(`\\bvar\\s+${e}\\b`).test(body)
    || new RegExp(`func\\s*\\([^)]*(?<![\\w.])${e}\\s`).test(body);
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
    const constrained = /^\s*\/\/(?:go:build\s|\s*\+build\s)/m.test(head) || BUILD_NAME_RE.test(abs);
    return { abs, rel, code, masked: maskGoStrings(cm), imports: parseImports(cm), constrained, dir: rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.' };
  });
  stats.go_files = files.length;
  const byDir = new Map();
  const funcs = [];
  for (const f of files) {
    byDir.set(f.dir, [...(byDir.get(f.dir) ?? []), f]);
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
    for (const g of files) {
      for (const sm of g.masked.matchAll(re)) {
        if (/func\s*(?:\([^)]*\)\s*)?$/.test(g.masked.slice(Math.max(0, sm.index - 120), sm.index))) continue; // บรรทัดประกาศ
        out.push({ g, pos: sm.index, recv: sm[1] ?? null, open: sm.index + sm[0].length - 1 });
      }
    }
    siteIndex.set(name, out);
    return out;
  }

  /** ชนิดของ expression แบบ whitelist: T{}/&T{}/pkg.T{} · F()/pkg.F() ที่ return *T · ident := ... · range []iface{...} */
  function typesOf(g, fn2, expr, pos, d = 0) {
    const e = expr.trim();
    let m = /^&?\s*(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*\{/.exec(e);
    if (m) {
      const dir = m[1] ? pkgDirOf(g.imports.get(m[1])) : g.dir;
      return dir === null ? null : { types: [{ dir, type: m[2] }], range: false };
    }
    m = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\(/.exec(e);
    if (m) {
      const callee = resolveCallee(g, m[1]);
      const t = callee && /^\*?\s*([A-Za-z_]\w*)$/.exec(callee.ret);
      return t ? { types: [{ dir: callee.file.dir, type: t[1] }], range: false } : null;
    }
    if (!/^[A-Za-z_]\w*$/.test(e) || !fn2 || d > 3) return null;
    const body = g.masked.slice(fn2.bodyOpen, pos);
    const rg = [...body.matchAll(new RegExp(`\\bfor\\s+_\\s*,\\s*${escRe(e)}\\s*:=\\s*range\\s+\\[\\]`, 'g'))].pop();
    const as = [...body.matchAll(new RegExp(`(?<![\\w.])${escRe(e)}\\s*:=(?!\\s*range\\b)\\s*`, 'g'))].pop();
    if (rg && (!as || rg.index > as.index)) {
      let p = fn2.bodyOpen + rg.index + rg[0].length;
      const it = /^\s*interface\s*\{/.exec(g.masked.slice(p));
      if (it) p = matchParen(g.masked, p + it[0].length - 1) + 1;
      else { const tn = /^\s*[A-Za-z_][\w.]*\s*/.exec(g.masked.slice(p)); if (!tn) return null; p += tn[0].length; }
      if (g.masked[p] !== '{') return null;
      const close = matchParen(g.masked, p);
      const types = [];
      for (const el of splitArgs(g.code, g.masked, p + 1, close)) {
        const r = typesOf(g, fn2, el.text, el.pos, d + 1);
        if (!r) return null;
        types.push(...r.types);
      }
      return { types, range: true };
    }
    if (!as) return null;
    const rhsStart = fn2.bodyOpen + as.index + as[0].length;
    const nl = g.masked.indexOf('\n', rhsStart);
    return typesOf(g, fn2, g.code.slice(rhsStart, nl === -1 ? undefined : nl), rhsStart, d + 1);
  }

  const methodOwners = (name) => new Set(funcs.filter((x) => x.recvType && x.name === name).map((x) => `${x.file.dir}|${x.recvType}`));

  /**
   * พิสูจน์ว่า v ที่ pos ใน fn คือ gin engine — {global, files, via, taint} หรือ null
   * local: v := <gin>.New()/Default()/factory() ที่ depth 1 · param: ทุก call site ที่จับคู่ receiver ได้ส่ง engine
   */
  const originMemo = new Map();
  function engineOrigin(fn, v, pos, depth = 0) {
    if (!fn || depth > MAX_ORIGIN_DEPTH || !/^[A-Za-z_]\w*$/.test(v)) return null;
    const f = fn.file;
    const body = f.masked.slice(fn.bodyOpen, pos);
    const asgAny = [...body.matchAll(new RegExp(`(?<![\\w.])${escRe(v)}\\s*:?=(?!=)`, 'g'))];
    if (asgAny.length > 0) {
      const lastAny = asgAny[asgAny.length - 1];
      const last = new RegExp(`^${escRe(v)}\\s*:?=\\s*([A-Za-z_][\\w.]*)\\s*\\(\\s*\\)`).exec(body.slice(lastAny.index));
      const at = fn.bodyOpen + lastAny.index;
      if (!last || asgAny.some((a) => braceDepth(fn, fn.bodyOpen + a.index) !== 1)) return null;
      const rhs = last[1];
      const ga = ginAliasOf(f);
      let base;
      if (ga && !shadowedIn(fn, ga, at) && rhs === `${ga}.New`) base = { global: [], files: [f.rel], taint: null };
      else if (ga && !shadowedIn(fn, ga, at) && rhs === `${ga}.Default`) base = { global: ['gin.Logger()', 'gin.Recovery()'], files: [f.rel], taint: null };
      else {
        const fac = rhs.includes('.') && shadowedIn(fn, rhs.split('.')[0], at) ? null : resolveCallee(f, rhs);
        const ret = fac && [...fac.file.masked.slice(fac.start, fac.end).matchAll(/\breturn\s+([A-Za-z_]\w*)\s*$/gm)];
        if (!fac || !ret || ret.length !== 1 || braceDepth(fac, fac.start + ret[0].index) !== 1) return null;
        const o = engineOrigin(fac, ret[0][1], fac.end, depth + 1);
        if (!o) return null;
        base = { global: o.global, files: [...o.files, f.rel], taint: o.taint };
      }
      const uses = [];
      let taint = base.taint;
      for (const u of f.masked.slice(at, pos).matchAll(new RegExp(`(?<![\\w.])${escRe(v)}\\s*\\.\\s*Use\\s*\\(`, 'g'))) {
        const upos = at + u.index;
        const open = upos + u[0].length - 1;
        const close = matchParen(f.masked, open);
        if (close === -1) return null;
        if (braceDepth(fn, upos) !== 1) {
          taint = taint ?? { code: 'conditional_middleware', location: `${f.rel}:${lineOf(f.code, upos)}`, detail: `${v}.Use() อยู่ใน block ซ้อน/เงื่อนไข — ไม่รู้ว่าติดตั้งทุกทาง` };
          continue;
        }
        uses.push(...splitArgs(f.code, f.masked, open + 1, close).map((a) => a.text));
      }
      return { global: [...base.global, ...uses], files: base.files, via: 'local', taint };
    }
    const idx = fn.params.indexOf(v);
    if (idx === -1) return null;
    const key = `${f.rel}#${fn.start}#${v}`;
    if (originMemo.has(key)) return originMemo.get(key);
    originMemo.set(key, null); // กันวน
    let agreed = null;
    let ok = true;
    const owners = fn.recvType ? methodOwners(fn.name) : null;
    for (const s of sitesOf(fn.name)) {
      const fn2 = fnAt(s.g, s.pos);
      let viaRange = false;
      if (fn.recvType) {
        if (!s.recv) continue;
        const t = s.recv.includes('.') ? null : typesOf(s.g, fn2, s.recv, s.pos);
        if (t) {
          if (!t.types.some((x) => x.dir === fn.file.dir && x.type === fn.recvType)) continue;
          viaRange = t.range;
        } else if (owners.size > 1) { ok = false; break; } // แยก receiver ไม่ได้และมีหลาย type ชื่อ method นี้
      } else {
        const target = s.recv ? (s.recv.includes('.') ? null : pkgDirOf(s.g.imports.get(s.recv))) : s.g.dir;
        if (target !== fn.file.dir) continue;
      }
      const dep = braceDepth(fn2, s.pos);
      if (!(dep === 1 || (viaRange && dep === 2))) { ok = false; break; }
      const close = matchParen(s.g.masked, s.open);
      const arg = close === -1 ? null : splitArgs(s.g.code, s.g.masked, s.open + 1, close)[idx];
      const o = arg ? engineOrigin(fn2, arg.text, s.pos, depth + 1) : null;
      if (!o) { ok = false; break; }
      const k = JSON.stringify([o.global, o.taint?.code ?? null]);
      if (agreed && agreed.key !== k) { ok = false; break; }
      agreed = { key: k, global: o.global, taint: o.taint, files: [...new Set([...(agreed?.files ?? []), ...o.files, s.g.rel])] };
    }
    const res = ok && agreed ? { global: agreed.global, files: agreed.files, via: 'param', taint: agreed.taint } : null;
    originMemo.set(key, res);
    return res;
  }

  /** handler แบบ qualified: recv.Field.Method · pkg.Func · Func — ชื่อถูก shadow/พิสูจน์ไม่ได้ = reason */
  function resolveHandler(f, fn, text, pos) {
    const parts = text.split('.');
    if (fn && parts[0] !== fn.recvName && shadowedIn(fn, parts[0], pos)) {
      return { reason: ['handler_shadowed', `${parts[0]} ถูกผูกเป็นตัวแปร local ใน ${fn.name} — ไม่ใช่ func ระดับ package`] };
    }
    const one = (hits, what) => (hits.length === 1
      ? { hit: hits[0] }
      : { reason: hits.length > 1 ? ['handler_ambiguous', `${what} มี ${hits.length} ตัว`] : ['handler_method_not_found', `ไม่พบ ${what}`] });
    if (parts.length === 1) {
      return one(funcs.filter((x) => x.file.dir === f.dir && !x.recvType && x.name === text), `func ${text} ในแพ็กเกจ ${f.dir}`);
    }
    if (parts.length === 2) {
      const ip = f.imports.get(parts[0]);
      if (ip) {
        const dir = pkgDirOf(ip);
        if (dir === null) return { reason: ['handler_external_package', `${parts[0]} (${ip}) อยู่นอก module`] };
        return one(funcs.filter((x) => x.file.dir === dir && !x.recvType && x.name === parts[1]), `func ${parts[1]} ในแพ็กเกจ ${dir}`);
      }
      if (fn && fn.recvName === parts[0]) {
        return one(funcs.filter((x) => x.file.dir === f.dir && x.recvType === fn.recvType && x.name === parts[1]), `method ${fn.recvType}.${parts[1]}`);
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
    const versions = []; // binding ของตัวแปร group ตาม lexical block: {name, pos, blockEnd, scope}
    const visible = (name, pos) => versions.filter((b) => b.name === name && b.pos < pos && b.blockEnd > pos).sort((a, b) => b.pos - a.pos)[0] ?? null;

    for (const m of masked.matchAll(CALL_RE)) {
      const recv = m[1] ?? null;
      const viaCall = m[2] === ')';
      const op = m[3];
      const open = m.index + m[0].length - 1;
      const close = matchParen(masked, open);
      const line = lineOf(f.code, m.index + m[0].indexOf(op));
      const loc = `${f.rel}:${line}`;
      const fn = fnAt(f, m.index);
      const direct = braceDepth(fn, m.index) === 1; // whitelist: อยู่ในตัวฟังก์ชันระดับบนสุดโดยตรง
      if (close === -1) { problems.push({ code: 'registration_unparsed', location: loc, detail: `.${op}( ไม่มีวงเล็บปิด` }); continue; }
      const args = splitArgs(f.code, masked, open + 1, close);
      if (UNSUPPORTED.includes(op)) {
        problems.push({ code: 'unsupported_registration', location: loc, detail: `.${op}() ไม่รองรับใน extractor go v1` });
        continue;
      }

      let scope;
      if (viaCall || !recv) {
        scope = { prefix: '', middleware: [], global: [], files: [], unresolved: { code: 'receiver_not_resolved', location: loc, detail: `receiver ของ .${op}() เป็น call expression — ไม่ตาม chain` } };
      } else {
        const b = visible(recv, m.index);
        const o = b ? null : engineOrigin(fn, recv, m.index);
        scope = b ? b.scope
          : o ? { prefix: '', middleware: [], global: o.global, files: o.files, unresolved: o.taint, via: o.via }
            : { prefix: '', middleware: [], global: [], files: [], unresolved: { code: 'receiver_origin_unproven', location: loc, detail: `พิสูจน์ไม่ได้ว่า ${recv} คือ gin engine หรือ group ที่รู้ prefix` } };
      }

      if (op === 'Group') {
        const before = masked.slice(Math.max(0, m.index - 200), m.index);
        const asg = /(?<![\w.])([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*(:?)=\s*$/.exec(before);
        if (!asg) {
          problems.push({ code: 'group_not_assigned', location: loc, detail: '.Group() ไม่ได้ผูกตัวแปร — route ใต้ group นี้ตามไม่ได้' });
          continue;
        }
        const prefixLit = args[0] ? stringLiteral(args[0].text) : null;
        const unresolved = scope.unresolved
          ?? (!direct ? { code: 'conditional_group_binding', location: loc, detail: `${asg[1]} ผูก Group ใน block ซ้อน/เงื่อนไข` } : null)
          ?? (prefixLit === null ? { code: 'group_prefix_not_literal', location: loc, detail: `prefix ของ Group ไม่ใช่ string literal: ${args[0]?.text ?? '(ไม่มี)'}` } : null);
        const asgPos = m.index - (before.length - asg.index);
        const prev = visible(asg[1], asgPos);
        const blockEnd = asg[2] === ':' ? blockEndAt(masked, asgPos) : (prev?.blockEnd ?? fn?.end ?? masked.length);
        versions.push({
          name: asg[1],
          pos: asgPos,
          blockEnd,
          scope: {
            prefix: prefixLit === null ? scope.prefix : ginJoinPaths(scope.prefix || '/', prefixLit),
            middleware: [...scope.middleware, ...args.slice(1).map((a) => a.text)],
            global: scope.global,
            files: scope.files,
            unresolved,
          },
        });
        continue;
      }
      if (op === 'Use') {
        if (scope.via === 'local') continue; // engine ตัวแปร local: Use นับใน engineOrigin แล้ว (รวม conditional taint)
        const prev = recv ? visible(recv, m.index) : null;
        const mw = args.map((a) => a.text);
        const isEngine = !prev && scope.via === 'param';
        versions.push({
          name: recv ?? '',
          pos: m.index,
          blockEnd: prev?.blockEnd ?? fn?.end ?? masked.length,
          scope: {
            ...scope,
            middleware: isEngine ? scope.middleware : [...scope.middleware, ...mw],
            global: isEngine ? [...scope.global, ...mw] : scope.global,
            unresolved: scope.unresolved ?? (!direct ? { code: 'conditional_middleware', location: loc, detail: `${recv}.Use() อยู่ใน block ซ้อน/เงื่อนไข` } : null),
          },
        });
        continue;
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
      if (f.constrained) reasons.push({ code: 'build_constrained', location: f.rel, detail: 'ไฟล์มี build constraint (//go:build, // +build หรือ _GOOS/_GOARCH) — ไม่รู้ build target' });
      const { path, catchAll } = ginPathToTemplate(ginJoinPaths(scope.prefix || '/', lit));
      if (catchAll) reasons.push({ code: 'catch_all_param', location: loc, detail: `catch-all '*' ใน ${lit} จับหลาย segment — template เทียบได้ทีละ segment` });

      const h = rest[rest.length - 1].text;
      let handler;
      let handlerDir = f.dir;
      if (/^func\s*\(/.test(h)) {
        handler = { kind: 'closure', symbol: 'closure', file: f.rel, line };
      } else if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(h)) {
        const res = resolveHandler(f, fn, h, m.index);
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
