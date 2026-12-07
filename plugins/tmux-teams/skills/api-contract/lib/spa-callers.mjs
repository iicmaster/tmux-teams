// สกัด SPA call sites (มติ 22 / แผนข้อ 22)
// - factory: backendAPI/laravelAPI หรือ AngularJS $http.<verb>(...) / Upload.upload({url: ...})
// - แยก internal/external ด้วย "การเทียบ path กับ route inventory ของ repo" ไม่ใช่ชื่อ factory
//   (PHP method names case-insensitive + CI3 ucfirst controller — จึงมี fallback เทียบตัวพิมพ์)
// - external: destination: unresolved เท่านั้น (เช่น api.example.com — ห้ามเดาปลายทาง repo ใด)
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const SPA_ROOTS = [
  { spa: 'frontend', dir: 'frontend/app' },
  { spa: 'admin', dir: 'admin/app' },
];

const FACTORY_RE = /\b(backendAPI|laravelAPI)\.(get|post|put|patch|delete)\s*\(/g;
const HTTP_RE = /\$http\.(get|post|put|patch|delete)\s*\(/g;
const UPLOAD_RE = /\bUpload\.upload\s*\(/g;
const METHOD_MAP = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE' };
const BASE_URL_RE = /(?:\$rootScope\.)?config(?:[A-Z0-9_]+)?\.BASE_(?:API|SERVICE)_URL/;
const PLACEHOLDER = '<id>';

/** mask JS comments ทั้งแบบ line comment และ block comment ด้วย space — รักษา length/newline/string */
function maskJsComments(code) {
  const chars = code.split('');
  let state = 'code';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const next = chars[i + 1] ?? '';
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; continue; }
      if (ch === '"') { state = 'dq'; continue; }
      if (ch === '`') { state = 'tpl'; continue; }
      if (ch === '/' && next === '/') { state = 'lc'; chars[i] = ' '; chars[i + 1] = ' '; i += 1; continue; }
      if (ch === '/' && next === '*') { state = 'bc'; chars[i] = ' '; chars[i + 1] = ' '; i += 1; continue; }
      continue;
    }
    if (state === 'sq' || state === 'dq') {
      if (ch === '\\') { i += 1; continue; }
      if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"')) state = 'code';
      continue;
    }
    if (state === 'tpl') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '`') state = 'code';
      continue;
    }
    if (state === 'lc') {
      if (ch === '\n') state = 'code';
      else chars[i] = ' ';
      continue;
    }
    if (state === 'bc') {
      if (ch === '*' && next === '/') { chars[i] = ' '; chars[i + 1] = ' '; state = 'code'; i += 1; continue; }
      if (ch !== '\n') chars[i] = ' ';
    }
  }
  return chars.join('');
}

/** อ่านข้อความในวงเล็บที่สมดุล (openIdx ชี้ '(') ข้าม string — รองรับ argument ข้ามหลายบรรทัด */
function readBalanced(code, openIdx, open = '(', close = ')') {
  let depth = 0;
  let state = 'code';
  for (let i = openIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; continue; }
      if (ch === '"') { state = 'dq'; continue; }
      if (ch === '`') { state = 'tpl'; continue; }
      if (ch === open) { depth += 1; continue; }
      if (ch === close) {
        depth -= 1;
        if (depth === 0) return code.slice(openIdx + 1, i);
      }
      continue;
    }
    if (state === 'sq') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === "'") state = 'code';
      continue;
    }
    if (state === 'dq') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') state = 'code';
      continue;
    }
    if (state === 'tpl') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '`') state = 'code';
      continue;
    }
  }
  return code.slice(openIdx + 1); // ไม่สมดุล — คืนที่เหลือทั้งหมด
}

/** แยก top-level ด้วย sep (นับ depth วงเล็บ/ปีกกา ข้าม string) */
function splitTop(expr, sep) {
  const parts = [];
  let depth = 0;
  let cur = '';
  let quote = null;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += expr[i + 1] ?? ''; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; cur += ch; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; cur += ch; continue; }
    if (ch === sep && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts.filter((p) => p !== '' || parts.length === 1);
}

function unquoteJs(s) {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1);
  }
  return null;
}

/** หา object literal ที่ประกาศด้วย var/let/const <id> = {...} ย้อนขึ้นจากบรรทัด lineIdx */
function findObjectLiteral(lines, lineIdx, id) {
  const declRe = new RegExp(`\\b(?:var|let|const)\\s+${id}\\s*=\\s*\\{`);
  for (let i = lineIdx; i >= 0 && i >= lineIdx - 120; i -= 1) {
    const m = declRe.exec(lines[i]);
    if (!m) continue;
    let depth = 0;
    const buf = [];
    for (let j = i; j < lines.length; j += 1) {
      buf.push(lines[j]);
      for (const ch of lines[j]) {
        if (ch === '{') depth += 1;
        if (ch === '}') depth -= 1;
      }
      if (depth <= 0) break;
    }
    return buf.join('\n');
  }
  return null;
}

function propertyOf(objText, key) {
  const re = new RegExp(`(?:^|[,\\n{])\\s*${key}\\s*:\\s*`);
  const m = re.exec(objText);
  if (!m) return null;
  const rest = objText.slice(m.index + m[0].length);
  let depth = 0;
  let quote = null;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return rest.slice(0, i).trim();
      depth -= 1;
      continue;
    }
    if (ch === ',' && depth === 0) return rest.slice(0, i).trim();
  }
  return rest.trim();
}

/** resolve path template จาก JS expression → {path, dynamic} | {path:null, reason} */
function pathFromExpr(expr, lines, lineIdx) {
  const e = expr.trim();
  if (e === '') return { path: null, reason: 'expression ว่าง' };
  const lit = unquoteJs(e);
  if (lit !== null) return { path: lit, dynamic: false };

  const parts = splitTop(e, '+');
  if (parts.length > 1) {
    let out = '';
    let dynamic = false;
    for (const p of parts) {
      const l = unquoteJs(p);
      if (l !== null) { out += l; continue; }
      if (BASE_URL_RE.test(p)) continue; // ตัด base URL prefix ออก
      out += PLACEHOLDER;
      dynamic = true;
    }
    if (out === '') return { path: null, reason: `resolve ไม่ได้: ${e}` };
    return { path: out, dynamic };
  }

  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(e)) {
    const rootId = e.split('.')[0];
    const obj = findObjectLiteral(lines, lineIdx, rootId);
    if (obj) {
      const prop = e.includes('.') ? e.split('.').slice(1).join('.') : 'url';
      const val = propertyOf(obj, prop.split('.').pop());
      if (val) return pathFromExpr(val, lines, lineIdx);
    }
    return { path: null, reason: `identifier '${e}' resolve ไม่ได้` };
  }

  return { path: null, reason: `expression ไม่รองรับ: ${e.slice(0, 60)}` };
}

/** template '/v1/bookings/<id>' vs route '/v1/bookings/{id}' — เทียบเป็น segments */
export function templateMatchesPath(template, routePath, { insensitive = false } = {}) {
  const norm = (s) => (insensitive ? s.toLowerCase() : s);
  const tSegs = template.split('/').filter((s) => s !== '');
  const rSegs = routePath.split('/').filter((s) => s !== '');
  if (tSegs.length !== rSegs.length) return false;
  for (let i = 0; i < tSegs.length; i += 1) {
    const t = tSegs[i];
    const r = rSegs[i];
    if (t === PLACEHOLDER || /^\{.*\}$/.test(r)) continue;
    if (norm(t) !== norm(r)) return false;
  }
  return true;
}

/**
 * จำแนก template เทียบ inventory ด้วย path (แผนข้อ 22: เทียบ path กับ inventory ไม่ใช่ factory/method)
 * exact ก่อน แล้ว case-insensitive (CI3 ucfirst + PHP method names case-insensitive)
 */
export function classify(template, inventory) {
  if (template === null) return { classification: 'unresolved', target_app_id: null };
  for (const inv of inventory) {
    if (templateMatchesPath(template, inv.path)) return { classification: 'internal', target_app_id: inv.app_id };
  }
  for (const inv of inventory) {
    if (templateMatchesPath(template, inv.path, { insensitive: true })) {
      return { classification: 'internal', target_app_id: inv.app_id, case_insensitive_match: true };
    }
  }
  return { classification: 'external', target_app_id: null };
}

/**
 * สกัด call sites ทั้งสอง SPA
 * @param {string} repoRoot
 * @param {Array<{app_id:string,method:string,path:string}>} routeInventory inventory ของ repo ตัวเอง
 */
export function extractSpaCallers(repoRoot, routeInventory = [], spaRoots = SPA_ROOTS) {
  const spaCallers = [];
  const observedExternal = [];

  const pushCaller = (c) => {
    const cls = classify(c.path_template, routeInventory);
    spaCallers.push({ ...c, ...cls });
    if (cls.classification === 'external') {
      let entry = observedExternal.find((x) => x.path === c.path_template);
      if (!entry) {
        entry = { path: c.path_template, callers: [], destination: 'unresolved' };
        observedExternal.push(entry);
      }
      entry.callers.push({ spa: c.spa, factory: c.factory, file: c.file, line: c.line, method: c.method });
    }
  };

  for (const root of (Array.isArray(spaRoots) ? spaRoots : SPA_ROOTS)) {
    const files = [];
    walkJs(join(repoRoot, root.dir), repoRoot, files);
    for (const f of files) {
      const code = readFileSync(f.abs, 'utf8');
      const masked = maskJsComments(code);
      const lines = code.split('\n');
      const lineStarts = [];
      {
        let off = 0;
        for (const l of lines) { lineStarts.push(off); off += l.length + 1; }
      }
      const lineIndexOf = (pos) => {
        let lo = 0; let hi = lineStarts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (lineStarts[mid] <= pos) lo = mid; else hi = mid - 1;
        }
        return lo;
      };

      for (const m of masked.matchAll(FACTORY_RE)) {
        const openIdx = m.index + m[0].length - 1;
        const argsText = readBalanced(masked, openIdx);
        const firstArg = splitTop(argsText, ',')[0] ?? '';
        const lineIdx = lineIndexOf(m.index);
        const resolved = pathFromExpr(firstArg, lines, lineIdx);
        pushCaller({
          spa: root.spa,
          kind: 'factory',
          factory: m[1],
          file: f.rel,
          line: lineIdx + 1,
          method: METHOD_MAP[m[2]],
          path_template: resolved.path,
          dynamic: resolved.dynamic === true,
          ...(resolved.path === null ? { unresolved_reason: resolved.reason } : {}),
        });
      }
      for (const m of masked.matchAll(HTTP_RE)) {
        const openIdx = m.index + m[0].length - 1;
        const argsText = readBalanced(masked, openIdx);
        const firstArg = splitTop(argsText, ',')[0] ?? '';
        const lineIdx = lineIndexOf(m.index);
        const resolved = pathFromExpr(firstArg, lines, lineIdx);
        pushCaller({
          spa: root.spa,
          kind: 'direct',
          factory: '$http',
          file: f.rel,
          line: lineIdx + 1,
          method: METHOD_MAP[m[1]],
          path_template: resolved.path,
          dynamic: resolved.dynamic === true,
          ...(resolved.path === null ? { unresolved_reason: resolved.reason } : {}),
        });
      }
      for (const m of masked.matchAll(UPLOAD_RE)) {
        const openIdx = m.index + m[0].length - 1;
        const argsText = readBalanced(masked, openIdx);
        const urlExpr = propertyOf(argsText, 'url');
        const lineIdx = lineIndexOf(m.index);
        const resolved = urlExpr ? pathFromExpr(urlExpr, lines, lineIdx) : { path: null, reason: 'ไม่พบ url property' };
        pushCaller({
          spa: root.spa,
          kind: 'direct',
          factory: 'Upload.upload',
          file: f.rel,
          line: lineIdx + 1,
          method: 'POST',
          path_template: resolved.path,
          dynamic: resolved.dynamic === true,
          ...(resolved.path === null ? { unresolved_reason: resolved.reason } : {}),
        });
      }
    }
  }

  spaCallers.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  observedExternal.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { spa_callers: spaCallers, observed_external: observedExternal };
}

function walkJs(dir, repoRoot, out) {
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return;
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (entry === 'node_modules' || entry === 'bower_components') continue;
      walkJs(abs, repoRoot, out);
    } else if (st.isFile() && entry.endsWith('.js')) {
      out.push({ abs, rel: relative(repoRoot, abs).split(sep).join('/') });
    }
  }
}
