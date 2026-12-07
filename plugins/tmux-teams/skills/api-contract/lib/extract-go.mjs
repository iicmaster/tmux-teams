// extractor Go (gin) — สกัด route แบบ static จาก <recv>.GET/POST/.../Any/Handle + Group/Use
// fail closed: path/group/receiver ที่ resolve ไม่ได้ = reason (ไม่เดา)
// - path param gin ':id' → '{id}' ให้ตรงรูปที่ spa-callers.templateMatchesPath และ Laravel ใช้
// - catch-all '*name' → '{name}' + reason catch_all_param (template เทียบได้ทีละ segment เท่านั้น)
// - receiver ที่ไม่ได้มาจาก .Group() ในไฟล์เดียวกัน = root (prefix ว่าง) — ไม่ตามข้ามฟังก์ชัน/ไฟล์
//   shortcut: ไม่ทำ interprocedural (เช่น RegisterRoutes(g) ที่ caller ส่ง group มา) — อัปเกรดเมื่อมี repo ที่ทำแบบนั้นจริง
// - Group var ผูกภายใน top-level func เดียว (ไม่แยก block ซ้อนใน func)
import { readFileSync, readdirSync } from 'node:fs';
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

function listGoFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.') || e.name.startsWith('_')) continue;
      listGoFiles(join(dir, e.name), out);
    } else if (e.isFile() && e.name.endsWith('.go') && !e.name.endsWith('_test.go')) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

const CALL_RE = new RegExp(`(?<![\\w.])([A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*)?(\\)?)\\s*\\.\\s*(${[...VERBS, 'Any', 'Handle', 'Group', 'Use', ...UNSUPPORTED].join('|')})\\s*\\(`, 'g');

/**
 * สกัด registration จากไฟล์ Go เดียว
 * คืน {regs: [{method, rawPath, path, catchAll, declLine, handler:{text,line,kind}, middleware, reasons}], problems}
 */
export function parseGoFile(code, relFile) {
  const masked = maskGoStrings(maskGoComments(code));
  const groups = new Map(); // var → {prefix, middleware, unresolved: reason|null}
  const regs = [];
  const problems = [];
  const scopeOf = (recv) => groups.get(recv) ?? { prefix: '', middleware: [], unresolved: null };
  // ตัวแปร group ผูกได้แค่ภายใน top-level func เดียว — ข้าม func = ล้าง ไม่ให้ชื่อซ้ำรั่วข้ามฟังก์ชัน
  const funcStarts = [...masked.matchAll(/^func\b/gm)].map((f) => f.index);
  let funcIdx = -1;

  for (const m of masked.matchAll(CALL_RE)) {
    let cur = funcIdx;
    while (cur + 1 < funcStarts.length && funcStarts[cur + 1] <= m.index) cur += 1;
    if (cur !== funcIdx) { groups.clear(); funcIdx = cur; }
    const recv = m[1] ?? null;
    const viaCall = m[2] === ')';
    const op = m[3];
    const open = m.index + m[0].length - 1;
    const close = matchParen(masked, open);
    const line = lineOf(code, m.index + m[0].indexOf(op));
    const loc = `${relFile}:${line}`;
    if (close === -1) { problems.push({ code: 'registration_unparsed', location: loc, detail: `.${op}( ไม่มีวงเล็บปิด` }); continue; }
    const args = splitArgs(code, masked, open + 1, close);

    if (UNSUPPORTED.includes(op)) {
      problems.push({ code: 'unsupported_registration', location: loc, detail: `.${op}() ไม่รองรับใน extractor go v1` });
      continue;
    }
    const recvReason = viaCall || !recv
      ? { code: 'receiver_not_resolved', location: loc, detail: `receiver ของ .${op}() เป็น call expression — ไม่ตาม chain` }
      : null;
    // receiver แบบ selector (เช่น m.router) ใช้ทั้งก้อนเป็นกุญแจ
    const scope = recvReason ? { prefix: '', middleware: [], unresolved: recvReason } : scopeOf(recv);

    if (op === 'Group') {
      // หา 'name :=' หรือ 'name =' ก่อน receiver
      const before = masked.slice(Math.max(0, m.index - 200), m.index);
      const asg = /(?<![\w.])([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*:?=\s*$/.exec(before);
      if (!asg) {
        problems.push({ code: 'group_not_assigned', location: loc, detail: '.Group() ไม่ได้ผูกตัวแปร — route ใต้ group นี้ตามไม่ได้' });
        continue;
      }
      const prefixLit = args[0] ? stringLiteral(args[0].text) : null;
      const unresolved = scope.unresolved
        ?? (prefixLit === null ? { code: 'group_prefix_not_literal', location: loc, detail: `prefix ของ Group ไม่ใช่ string literal: ${args[0]?.text ?? '(ไม่มี)'}` } : null);
      groups.set(asg[1], {
        prefix: prefixLit === null ? scope.prefix : ginJoinPaths(scope.prefix || '/', prefixLit),
        middleware: [...scope.middleware, ...args.slice(1).map((a) => a.text)],
        unresolved,
      });
      continue;
    }
    if (op === 'Use') {
      if (recvReason) { problems.push(recvReason); continue; }
      const cur = scopeOf(recv);
      groups.set(recv, { ...cur, middleware: [...cur.middleware, ...args.map((a) => a.text)] });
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
    const h = rest[rest.length - 1];
    const hKind = /^func\s*\(/.test(h.text) ? 'closure'
      : /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(h.text) ? 'controller' : 'expression';
    regs.push({
      method,
      path,
      declLine: line,
      handler: { text: h.text, kind: hKind },
      middleware: [...scope.middleware, ...rest.slice(1, -1).map((a) => a.text)],
      reasons,
    });
  }
  return { regs, problems };
}

/**
 * หา func X( หรือ func (recv) X( ในไฟล์ของแพ็กเกจเดียวกัน (โฟลเดอร์เดียวกัน)
 * หลายตัว (receiver ต่างกันชื่อซ้ำ) → เลือกเฉพาะที่รับ gin.Context · ยังไม่เหลือ 1 = ambiguous ไม่เดา
 */
function findFuncInPackage(pkgFiles, name) {
  const re = new RegExp(`^func\\s*(?:\\([^)]*\\)\\s*)?${name}\\s*(?:\\[[^\\]]*\\]\\s*)?\\(([^)]*)\\)`, 'gm');
  const hits = [];
  for (const f of pkgFiles) {
    for (const m of f.masked.matchAll(re)) hits.push({ rel: f.rel, line: lineOf(f.masked, m.index), gin: /gin\.Context/.test(m[1]) });
  }
  const ginHits = hits.filter((h) => h.gin);
  const pick = hits.length === 1 ? hits : ginHits;
  if (pick.length === 1) return { rel: pick[0].rel, line: pick[0].line };
  return { ambiguous: hits.length };
}

export function extractGo(repoRoot, rootRel = '.', appId = null) {
  const relRoot = normalizeRelRoot(rootRel);
  const resolvedAppId = appId ?? (relRoot === '.' ? 'api' : relRoot.split('/').pop());
  const appDir = relRoot === '.' ? repoRoot : join(repoRoot, relRoot);
  const files = listGoFiles(appDir).sort().map((abs) => {
    const rel = joinRepoRel(relRoot, relative(appDir, abs).split(sep).join('/'));
    const code = readFileSync(abs, 'utf8');
    return { abs, rel, code, masked: maskGoStrings(maskGoComments(code)), dir: rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.' };
  });
  const byDir = new Map();
  for (const f of files) byDir.set(f.dir, [...(byDir.get(f.dir) ?? []), f]);

  const routes = [];
  const problems = [];
  for (const f of files) {
    if (!/\.\s*(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any|Handle|Group|Use|Match|Static\w*|NoRoute|NoMethod)\s*\(/.test(f.masked)) continue;
    const { regs, problems: p } = parseGoFile(f.code, f.rel);
    problems.push(...p);
    for (const r of regs) {
      const reasons = [...r.reasons];
      const decl = { file: f.rel, line: r.declLine };
      let handler;
      if (r.handler.kind === 'closure') {
        handler = { kind: 'closure', symbol: 'closure', file: f.rel, line: r.declLine };
      } else if (r.handler.kind === 'controller') {
        const fn = r.handler.text.split('.').pop();
        const found = findFuncInPackage(byDir.get(f.dir) ?? [], fn);
        const hit = found.rel ? found : null;
        handler = hit
          ? { kind: 'controller', symbol: r.handler.text, file: hit.rel, line: hit.line }
          : { kind: 'controller', symbol: r.handler.text, file: f.rel, line: r.declLine };
        if (!hit && found.ambiguous > 0) reasons.push({ code: 'handler_ambiguous', location: `${f.rel}:${r.declLine}`, detail: `func ${fn} มี ${found.ambiguous} ตัวในแพ็กเกจ ${f.dir} — แยก receiver ไม่ได้` });
        else if (!hit) reasons.push({ code: 'handler_method_not_found', location: `${f.rel}:${r.declLine}`, detail: `ไม่พบ func ${fn} ในแพ็กเกจ ${f.dir}` });
      } else {
        handler = { kind: 'closure', symbol: 'unresolved', file: f.rel, line: r.declLine };
        reasons.push({ code: 'handler_not_resolved', location: `${f.rel}:${r.declLine}`, detail: `handler รูปไม่รู้จัก: ${r.handler.text.slice(0, 80)}` });
      }
      routes.push({
        method: r.method,
        path: r.path,
        endpoint: `${r.method} ${r.path}`,
        domain: null,
        declarations: [decl],
        handler,
        route_name: null,
        implicit_from: null,
        aliases: [],
        middleware: { global: [], declared: r.middleware, expanded: r.middleware, priority: [] },
        files: [],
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

  return {
    app_id: resolvedAppId,
    app_root: relRoot,
    stack_kind: 'go-gin',
    extractor_version: EXTRACTOR_VERSION,
    routes,
    stats: { go_files: files.length, routes: routes.length },
    problems,
    runtime_check: 'not_run',
  };
}
