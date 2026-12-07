// extractor Go (gin) — สกัด route แบบ static จาก <recv>.GET/POST/.../Any/Handle + Group/Use
// fail closed: path/group/receiver ที่ resolve ไม่ได้ = reason (ไม่เดา)
// - path param gin ':id' → '{id}' ให้ตรงรูปที่ spa-callers.templateMatchesPath และ Laravel ใช้
// - catch-all '*name' → '{name}' + reason catch_all_param (template เทียบได้ทีละ segment เท่านั้น)
// - receiver ที่ไม่ได้มาจาก .Group() ในไฟล์เดียวกัน = root (prefix ว่าง) — ไม่ตามข้ามฟังก์ชัน/ไฟล์
//   shortcut: ไม่ทำ interprocedural (เช่น RegisterRoutes(g) ที่ caller ส่ง group มา) — อัปเกรดเมื่อมี repo ที่ทำแบบนั้นจริง
// - Group var ผูกภายใน top-level func เดียว (ไม่แยก block ซ้อนใน func)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { joinRepoRel, normalizeRelRoot } from './repo-config.mjs';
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

function paramNames(text) {
  return text.split(',').map((x) => x.trim()).filter(Boolean).map((x) => /^([A-Za-z_]\w*)/.exec(x)?.[1] ?? '');
}

function indexFuncs(f) {
  const out = [];
  for (const m of f.masked.matchAll(FUNC_RE)) {
    const open = f.masked.indexOf('{', m.index + m[0].length);
    const end = open === -1 ? -1 : matchParen(f.masked, open);
    out.push({ file: f, name: m[3], recvName: m[1] ?? null, recvType: m[2] ?? null, params: paramNames(m[4]), start: m.index, end: end === -1 ? f.masked.length : end });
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

const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function extractGo(repoRoot, rootRel = '.', appId = null) {
  const relRoot = normalizeRelRoot(rootRel);
  const resolvedAppId = appId ?? (relRoot === '.' ? 'api' : relRoot.split('/').pop());
  const appDir = relRoot === '.' ? repoRoot : join(repoRoot, relRoot);
  const result = (routes, problems, stats) => ({
    app_id: resolvedAppId,
    app_root: relRoot,
    stack_kind: 'go-gin',
    extractor_version: EXTRACTOR_VERSION,
    routes,
    stats,
    problems,
    runtime_check: 'not_run',
  });

  const goModRel = joinRepoRel(relRoot, 'go.mod');
  const goMod = existsSync(join(appDir, 'go.mod')) ? readFileSync(join(appDir, 'go.mod'), 'utf8') : null;
  if (goMod === null || !/^\s*(?:require\s+)?github\.com\/gin-gonic\/gin\s+v/m.test(goMod)) {
    return result([], [{ code: 'go_framework_unsupported', location: goModRel, detail: 'go.mod ไม่ require github.com/gin-gonic/gin — extractor go v1 รองรับ gin เท่านั้น' }], { go_files: 0, routes: 0 });
  }
  const modulePath = /^module\s+(\S+)/m.exec(goMod)?.[1] ?? null;
  const goSumRel = joinRepoRel(relRoot, 'go.sum');
  const moduleFiles = [goModRel, ...(existsSync(join(appDir, 'go.sum')) ? [goSumRel] : [])];

  const files = listGoFiles(appDir).sort().map((abs) => {
    const rel = joinRepoRel(relRoot, relative(appDir, abs).split(sep).join('/'));
    const code = readFileSync(abs, 'utf8');
    const cm = maskGoComments(code);
    return { abs, rel, code, masked: maskGoStrings(cm), imports: parseImports(cm), dir: rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.' };
  });
  const byDir = new Map();
  const funcs = [];
  for (const f of files) {
    byDir.set(f.dir, [...(byDir.get(f.dir) ?? []), f]);
    f.funcs = indexFuncs(f);
    funcs.push(...f.funcs);
  }
  const fnAt = (f, pos) => f.funcs.find((fn) => fn.start <= pos && pos <= fn.end) ?? null;
  const pkgDirOf = (importPath) => {
    if (!modulePath) return null;
    if (importPath === modulePath) return relRoot;
    if (!importPath.startsWith(`${modulePath}/`)) return null;
    return joinRepoRel(relRoot, importPath.slice(modulePath.length + 1));
  };
  const pkgFilesRel = (dir) => (byDir.get(dir) ?? []).map((x) => x.rel);

  /** func ที่ถูกเรียกแบบ X.F() หรือ F() จากไฟล์ f — คืน func เดียวหรือ null */
  function resolveCallee(f, callee) {
    const parts = callee.split('.');
    let dir = f.dir;
    if (parts.length === 2) {
      const ip = f.imports.get(parts[0]);
      dir = ip ? pkgDirOf(ip) : null;
    } else if (parts.length !== 1) return null;
    if (dir === null) return null;
    const hits = funcs.filter((fn) => fn.file.dir === dir && fn.recvType === null && fn.name === parts[parts.length - 1]);
    return hits.length === 1 ? hits[0] : null;
  }

  /**
   * พิสูจน์ว่า v ที่ตำแหน่ง pos ใน fn คือ gin engine (root) — คืน {global, files, via} หรือ null
   * local: v := gin.New()/gin.Default()/factory() · param: ทุก call site ส่ง engine ตำแหน่งเดียวกัน
   */
  function engineOrigin(fn, v, pos, depth = 0) {
    if (!fn || depth > MAX_ORIGIN_DEPTH || !/^[A-Za-z_]\w*$/.test(v)) return null;
    const f = fn.file;
    const body = f.masked.slice(fn.start, pos);
    const asgs = [...body.matchAll(new RegExp(`(?<![\\w.])${escRe(v)}\\s*:?=\\s*([A-Za-z_][\\w.]*)\\s*\\(\\s*\\)`, 'g'))];
    const asgAny = [...body.matchAll(new RegExp(`(?<![\\w.])${escRe(v)}\\s*:?=(?!=)`, 'g'))];
    if (asgAny.length > 0) {
      const last = asgs[asgs.length - 1];
      if (!last || last.index !== asgAny[asgAny.length - 1].index) return null; // กำหนดค่าด้วยรูปที่ไม่รู้จัก
      const rhs = last[1];
      let base;
      if (rhs === 'gin.New') base = { global: [], files: [f.rel] };
      else if (rhs === 'gin.Default') base = { global: ['gin.Logger()', 'gin.Recovery()'], files: [f.rel] };
      else {
        const fac = resolveCallee(f, rhs);
        const ret = fac && [...fac.file.masked.slice(fac.start, fac.end).matchAll(/\breturn\s+([A-Za-z_]\w*)\s*$/gm)];
        if (!fac || !ret || ret.length !== 1) return null;
        const o = engineOrigin(fac, ret[0][1], fac.end, depth + 1);
        if (!o) return null;
        base = { global: o.global, files: [...o.files, f.rel] };
      }
      const after = f.masked.slice(fn.start + last.index, pos);
      const uses = [];
      for (const u of after.matchAll(new RegExp(`(?<![\\w.])${escRe(v)}\\s*\\.\\s*Use\\s*\\(`, 'g'))) {
        const open = fn.start + last.index + u.index + u[0].length - 1;
        const close = matchParen(f.masked, open);
        if (close === -1) return null;
        uses.push(...splitArgs(f.code, f.masked, open + 1, close).map((a) => a.text));
      }
      return { global: [...base.global, ...uses], files: base.files, via: 'local' };
    }
    const idx = fn.params.indexOf(v);
    if (idx === -1) return null;
    // call site: method ต้องเป็น x.Name( · func ต้องเป็น Name( หรือ pkg.Name( · ไม่นับบรรทัดประกาศ/interface spec
    const siteRe = fn.recvType
      ? new RegExp(`(?<![\\w])[A-Za-z_][\\w.]*\\s*\\.\\s*${escRe(fn.name)}\\s*\\(`, 'g')
      : new RegExp(`(?<![\\w.])(?:[A-Za-z_]\\w*\\s*\\.\\s*)?${escRe(fn.name)}\\s*\\(`, 'g');
    let agreed = null;
    let count = 0;
    for (const g of files) {
      for (const sm of g.masked.matchAll(siteRe)) {
        if (/func\s*(?:\([^)]*\)\s*)?$/.test(g.masked.slice(Math.max(0, sm.index - 120), sm.index))) continue;
        if (!fn.recvType) {
          const q = /^([A-Za-z_]\w*)\s*\./.exec(sm[0]);
          const target = q ? pkgDirOf(g.imports.get(q[1]) ?? '') : g.dir;
          if (target !== fn.file.dir) continue;
        }
        const open = sm.index + sm[0].length - 1;
        const close = matchParen(g.masked, open);
        if (close === -1) return null;
        const arg = splitArgs(g.code, g.masked, open + 1, close)[idx];
        const o = arg ? engineOrigin(fnAt(g, sm.index), arg.text, sm.index, depth + 1) : null;
        if (!o) return null;
        const key = JSON.stringify(o.global);
        if (agreed && agreed.key !== key) return null;
        agreed = { key, global: o.global, files: [...new Set([...(agreed?.files ?? []), ...o.files, g.rel])] };
        count += 1;
      }
    }
    return count > 0 ? { global: agreed.global, files: agreed.files, via: 'param' } : null;
  }

  /** handler แบบ qualified: recv.Field.Method · pkg.Func · Func — พิสูจน์ไม่ได้ = null+reason */
  function resolveHandler(f, fn, text) {
    const parts = text.split('.');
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
          : o ? { prefix: '', middleware: [], global: o.global, files: o.files, unresolved: null, via: o.via }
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
        if (scope.via === 'local') continue; // engine ตัวแปร local: Use ถูกนับใน global ของ engineOrigin แล้ว
        const prev = recv ? visible(recv, m.index) : null;
        versions.push({
          name: recv ?? '',
          pos: m.index,
          blockEnd: prev?.blockEnd ?? fn?.end ?? masked.length,
          scope: { ...scope, middleware: [...scope.middleware, ...args.map((a) => a.text)] },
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
  return result(routes, problems, { go_files: files.length, routes: routes.length });
}
