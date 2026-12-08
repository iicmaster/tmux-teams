// extractor Laravel 6 (มติ 18–19 / แผนข้อ 18–19, 23)
// - routes: web.php/api.php ผ่าน statement scanner (ข้าม string/comment, ตาม chain ของ Laravel)
// - providers: RouteServiceProvider (group prefix/middleware ของไฟล์ route)
// - kernel: global/groups/aliases/priority (รวม auth.token + legacy.admin ปัจจุบัน)
// - HEAD synthesis: Laravel Router เพิ่ม HEAD ให้ GET → MD แยก + implicit_from ชี้ GET
// - composer projections: runtime กับ test-runner แยก graph (มติ ข้อ 5 digest)
// - test binding derive จากไฟล์ test จริงตอนรัน (แผนข้อ 23 — ห้าม copy จากมติ)
// Node stdlib ล้วน ไม่ execute PHP
import { readFileSync, existsSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { joinRepoRel, normalizeRelRoot } from './repo-config.mjs';

export const EXTRACTOR_VERSION = 'laravel6-v2'; // v2: route.files เติม dependency chain จาก handler body (มติ 21 FINAL + มติ digest ข้อ 1)

const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'options'];
const CONTEXT_SEGMENTS = ['prefix', 'middleware', 'domain', 'namespace', 'name'];

// ─── code scanning helpers ──────────────────────────────────────────────────

/** หา positions ของ token ที่ไม่อยู่ใน single/double-quoted string หรือ comment */
function findOutsideStrings(code, token) {
  const hits = [];
  let i = 0;
  let state = 'code'; // code | sq | dq | lc | bc
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1] ?? '';
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; i += 1; continue; }
      if (ch === '"') { state = 'dq'; i += 1; continue; }
      if (ch === '/' && next === '/') { state = 'lc'; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'bc'; i += 2; continue; }
      if (code.startsWith(token, i)) { hits.push(i); i += token.length; continue; }
      i += 1; continue;
    }
    if (state === 'sq') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === "'") state = 'code';
      i += 1; continue;
    }
    if (state === 'dq') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') state = 'code';
      i += 1; continue;
    }
    if (state === 'lc') { if (ch === '\n') state = 'code'; i += 1; continue; }
    if (state === 'bc') { if (ch === '*' && next === '/') { state = 'code'; i += 2; continue; } i += 1; continue; }
  }
  return hits;
}

function lineOf(code, pos) {
  let n = 1;
  for (let i = 0; i < pos && i < code.length; i += 1) if (code[i] === '\n') n += 1;
  return n;
}

/** อ่าน argument ที่อยู่ในวงเล็บเปิดที่ openIdx (ชี้ที่ '(') → {text, closeIdx} โดยข้าม string/comment */
function readBalanced(code, openIdx, open = '(', close = ')') {
  let depth = 0;
  let state = 'code';
  const start = openIdx;
  for (let i = openIdx; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1] ?? '';
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; continue; }
      if (ch === '"') { state = 'dq'; continue; }
      if (ch === '/' && next === '/') { state = 'lc'; continue; }
      if (ch === '/' && next === '*') { state = 'bc'; continue; }
      if (ch === open) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth === 0) return { text: code.slice(start + 1, i), closeIdx: i };
      }
    } else if (state === 'sq') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === "'") state = 'code';
    } else if (state === 'dq') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') state = 'code';
    } else if (state === 'lc') {
      if (ch === '\n') state = 'code';
    } else if (state === 'bc') {
      if (ch === '*' && next === '/') { state = 'code'; i += 1; continue; }
    }
  }
  return null;
}

function splitTopArgs(argText) {
  const parts = [];
  let depth = 0;
  let cur = '';
  let state = 'code';
  for (let i = 0; i < argText.length; i += 1) {
    const ch = argText[i];
    const next = argText[i + 1] ?? '';
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; cur += ch; continue; }
      if (ch === '"') { state = 'dq'; cur += ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') { depth += 1; cur += ch; continue; }
      if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; cur += ch; continue; }
      if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
      cur += ch; continue;
    }
    if (state === 'sq') {
      cur += ch;
      if (ch === '\\') { cur += next ?? ''; i += 1; continue; }
      if (ch === "'") state = 'code';
      continue;
    }
    if (state === 'dq') {
      cur += ch;
      if (ch === '\\') { cur += next ?? ''; i += 1; continue; }
      if (ch === '"') state = 'code';
      continue;
    }
    cur += ch;
  }
  if (cur.trim() !== '' || parts.length > 0) parts.push(cur.trim());
  return parts.filter((p, idx, arr) => !(p === '' && idx === arr.length - 1));
}

function unquote(s) {
  const t = s.trim();
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return { value: t.slice(1, -1).replace(/\\'/g, "'"), literal: true };
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) return { value: JSON.parse(t), literal: true };
  return { value: t, literal: false };
}

// ─── route file parsing ─────────────────────────────────────────────────────

function parseRouteChain(code, pos) {
  // pos ชี้ที่ 'Route::' — คืน {segments, end} segments=[{name, argsText, args, pos}]
  const segments = [];
  let i = pos + 'Route::'.length;
  let end = i;
  while (true) {
    const m = /^([\w]+)\s*\(/.exec(code.slice(i));
    if (!m) break;
    const name = m[1];
    const openIdx = i + m[0].length - 1;
    const balanced = readBalanced(code, openIdx);
    if (!balanced) break;
    segments.push({ name, argsText: balanced.text, pos: i });
    end = balanced.closeIdx + 1;
    const arrow = /^\s*->/.exec(code.slice(end));
    if (!arrow) break;
    i = end + arrow[0].length;
  }
  return { segments, end };
}

function parseImports(code) {
  const map = new Map();
  for (const m of code.matchAll(/^\s*use\s+([\w\\]+)\s*(?:as\s+(\w+))?\s*;/gm)) {
    const fqcn = m[1].replace(/^\\/, '');
    const short = m[2] ?? fqcn.split('\\').pop();
    map.set(short, fqcn);
  }
  return map;
}

/** Laravel: prefix('v1') + get('/certificates') → /v1/certificates (trim แล้ว join ด้วย /) */
function joinUriPath(pieces) {
  const segs = pieces
    .filter((p) => typeof p === 'string')
    .flatMap((p) => p.split('/'))
    .filter((s) => s !== '');
  return `/${segs.join('/')}`;
}

function parseRouteFile(routeFilePath, relFile, groupFacts) {
  const code = readFileSync(routeFilePath, 'utf8');
  const imports = parseImports(code);
  const routes = [];
  const unresolved = [];

  function closureRange(argText, absOffsetOfArgText) {
    const fnIdx = argText.search(/\bfunction\b/);
    if (fnIdx === -1) return null;
    const braceRel = argText.indexOf('{', fnIdx);
    if (braceRel === -1) return null;
    const balanced = readBalanced(argText, braceRel, '{', '}');
    if (!balanced) return null;
    return {
      bodyStart: absOffsetOfArgText + balanced.closeIdx + 1, // หลังปิดของ closure — ไม่ใช้ body ภายใน
      open: absOffsetOfArgText + braceRel,
      close: absOffsetOfArgText + balanced.closeIdx,
      innerStart: absOffsetOfArgText + braceRel + 1,
      innerEnd: absOffsetOfArgText + balanced.closeIdx,
    };
  }

  function processScope(from, to, ctx) {
    const hits = findOutsideStrings(code, 'Route::').filter((p) => p >= from && p < to);
    let consumed = from;
    for (const hit of hits) {
      if (hit < consumed) continue;
      const { segments, end } = parseRouteChain(code, hit);
      if (segments.length === 0) continue;
      consumed = end;
      applyChain(segments, hit, ctx, end);
    }
  }

  function applyChain(segments, chainPos, ctx, chainEnd) {
    const acc = {
      prefix: [...(ctx.prefixPieces ?? [])],
      middleware: [...ctx.middleware],
      domain: ctx.domain,
      namespace: ctx.namespace,
      name: null,
    };
    let verbSeg = null;
    let groupSeg = null;
    for (const seg of segments) {
      if (CONTEXT_SEGMENTS.includes(seg.name)) {
        const args = splitTopArgs(seg.argsText).map(unquote);
        if (seg.name === 'prefix') for (const a of args) if (a.literal) acc.prefix.push(a.value);
        if (seg.name === 'middleware') {
          for (const a of args) {
            if (!a.literal) continue;
            for (const piece of a.value.split('|')) if (piece.trim() !== '') acc.middleware.push(piece.trim());
          }
        }
        if (seg.name === 'domain') acc.domain = args.find((a) => a.literal)?.value ?? acc.domain;
        if (seg.name === 'namespace') acc.namespace = args.find((a) => a.literal)?.value ?? acc.namespace;
        if (seg.name === 'name') acc.name = args.find((a) => a.literal)?.value ?? null;
        continue;
      }
      if (VERBS.includes(seg.name) || seg.name === 'any') { verbSeg = seg; continue; }
      if (seg.name === 'match') { verbSeg = seg; continue; }
      if (seg.name === 'group') { groupSeg = seg; continue; }
      // ไม่รู้จัก segment (redirect/view/fallback/macro...) → unresolved ไม่หาย
      unresolved.push({
        code: 'unsupported_registration',
        location: `${relFile}:${lineOf(code, seg.pos)}`,
        detail: `Route::${seg.name}() ไม่รองรับใน extractor v1`,
      });
    }

    if (groupSeg) {
      const args = splitTopArgs(groupSeg.argsText);
      for (const a of args) {
        const offsetInCode = code.indexOf(a, code.indexOf(groupSeg.argsText, groupSeg.pos));
        const range = closureRange(a, offsetInCode);
        if (range) {
          processScope(range.innerStart, range.innerEnd, {
            prefixPieces: acc.prefix,
            middleware: acc.middleware,
            domain: acc.domain,
            namespace: acc.namespace,
          });
        }
      }
      return;
    }

    if (verbSeg) {
      const args = splitTopArgs(verbSeg.argsText);
      let methods;
      let argIdx = 0;
      if (verbSeg.name === 'match') {
        const arr = args[0] ?? '';
        methods = [...arr.matchAll(/['"](\w+)['"]/g)].map((m) => m[1].toUpperCase());
        argIdx = 1;
      } else if (verbSeg.name === 'any') {
        methods = ['ANY'];
      } else {
        methods = [verbSeg.name.toUpperCase()];
      }
      const pathArg = unquote(args[argIdx] ?? '');
      const handlerArg = args[argIdx + 1] ?? '';
      const declLine = lineOf(code, chainPos);

      if (!pathArg.literal) {
        unresolved.push({
          code: 'path_not_literal',
          location: `${relFile}:${declLine}`,
          detail: `path ไม่ใช่ string literal: ${String(args[argIdx])}`,
        });
        return;
      }
      const route = {
        method: null, methods,
        path: joinUriPath([...acc.prefix, pathArg.value]),
        domain: acc.domain ?? null,
        declarations: [{ file: relFile, line: declLine }],
        route_name: acc.name,
        middleware: { declared: acc.middleware },
        handlerArg,
        imports,
        routeFileCode: code,
        handlerArgOffsetInChain: null,
      };
      routes.push(route);
    }
  }

  processScope(0, code.length, {
    prefixPieces: [groupFacts.prefix ?? ''],
    middleware: [...(groupFacts.middleware ?? [])],
    domain: null,
    namespace: groupFacts.namespace ?? null,
  });
  return { routes, unresolved, imports, code };
}

// ─── kernel / provider / composer ───────────────────────────────────────────

function parseKernel(kernelPath) {
  if (!existsSync(kernelPath)) {
    return { global: [], groups: {}, aliases: {}, priority: [] };
  }
  const code = readFileSync(kernelPath, 'utf8');
  // ตัด // comment ต่อบรรทัด (นอก string) — Kernel.php จริงมี AuthenticateSession ถูก comment ไว้
  const clean = (block) => block
    .split('\n')
    .map((l) => {
      let quote = null;
      for (let i = 0; i < l.length; i += 1) {
        const ch = l[i];
        if (quote) {
          if (ch === '\\') { i += 1; continue; }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        if (ch === '/' && l[i + 1] === '/') return l.slice(0, i);
      }
      return l;
    })
    .join('\n');

  const grab = (marker) => {
    const start = code.indexOf(marker);
    if (start === -1) return '';
    const open = code.indexOf('[', start);
    const balanced = readBalanced(code, open, '[', ']');
    return balanced ? balanced.text : '';
  };

  const parseList = (text) => {
    const out = [];
    for (const m of clean(text).matchAll(/([\w\\]+)::class/g)) out.push(m[1].replace(/^\\/, ''));
    for (const m of clean(text).matchAll(/^\s*'([^']+)'\s*,?\s*$/gm)) out.push(m[1]);
    return out;
  };

  const groups = {};
  const groupsText = grab('protected $middlewareGroups');
  for (const gm of groupsText.matchAll(/'([\w.-]+)'\s*=>\s*\[/g)) {
    const name = gm[1];
    const open = groupsText.indexOf('[', gm.index + gm[0].length - 1);
    const bal = readBalanced(groupsText, open, '[', ']');
    if (bal) groups[name] = parseList(bal.text);
  }

  const aliases = {};
  const aliasText = grab('protected $routeMiddleware');
  for (const m of clean(aliasText).matchAll(/'([\w.-]+)'\s*=>\s*([\w\\]+)::class/g)) {
    aliases[m[1]] = m[2].replace(/^\\/, '');
  }

  return {
    global: parseList(grab('protected $middleware =')),
    groups,
    aliases,
    priority: parseList(grab('protected $middlewarePriority')),
  };
}

function parseRouteServiceProvider(providerPath) {
  const facts = { web: null, api: null };
  if (!existsSync(providerPath)) return facts;
  const code = readFileSync(providerPath, 'utf8');
  for (const name of ['mapWebRoutes', 'mapApiRoutes']) {
    const start = code.indexOf(`function ${name}`);
    if (start === -1) continue;
    const brace = code.indexOf('{', start);
    const bal = readBalanced(code, brace, '{', '}');
    const body = bal ? bal.text : '';
    const fact = { prefix: '', middleware: [], files: [] };
    // segment แรกของ chain อาจเป็น Route::xxx('...') ไม่มี '->' นำหน้า — จับทั้งสองรูป
    for (const m of body.matchAll(/(?:Route::|->)prefix\(\s*'([^']*)'\s*\)/g)) fact.prefix = m[1];
    for (const m of body.matchAll(/(?:Route::|->)middleware\(\s*'([^']*)'\s*\)/g)) fact.middleware.push(m[1]);
    for (const m of body.matchAll(/group\(\s*(?:base_path\(\s*)?['"]([^'"]+)['"]/g)) fact.files.push(m[1]);
    facts[name === 'mapWebRoutes' ? 'web' : 'api'] = fact;
  }
  return facts;
}

function parseBootstrapRouting(bootstrapPath) {
  if (!existsSync(bootstrapPath)) return null;
  const code = readFileSync(bootstrapPath, 'utf8');
  const idx = code.indexOf('withRouting');
  if (idx === -1) return null;
  const open = code.indexOf('(', idx);
  if (open === -1) return { unresolved: 'bootstrap/app.php: withRouting() syntax ไม่ชัดเจน' };
  const bal = readBalanced(code, open, '(', ')');
  const inside = bal ? bal.text : '';
  const apiPrefixMatch = /apiPrefix\s*:\s*['"]([^'"]*)['"]/.exec(inside);
  const nonLiteralApiPrefix = /apiPrefix\s*:/.test(inside) && !apiPrefixMatch;
  return {
    apiPrefix: apiPrefixMatch ? apiPrefixMatch[1] : 'api',
    unresolved: nonLiteralApiPrefix ? 'bootstrap/app.php: apiPrefix ไม่ใช่ string literal' : null,
  };
}

function parseComposer(apiDir, relRoot = 'api') {
  const projections = [];
  const unresolved = [];
  const composerJsonRel = joinRepoRel(relRoot, 'composer.json');
  const composerJsonPath = join(apiDir, 'composer.json');
  if (existsSync(composerJsonPath)) {
    const pkg = JSON.parse(readFileSync(composerJsonPath, 'utf8'));
    projections.push({ kind: 'composer-json-runtime', require: pkg.require ?? {} });
    projections.push({ kind: 'composer-json-dev', require_dev: pkg['require-dev'] ?? {} });
    projections.push({ kind: 'composer-autoload', autoload: pkg.autoload ?? {}, autoload_dev: pkg['autoload-dev'] ?? {} });
  } else {
    unresolved.push({ code: 'composer_json_missing', location: composerJsonRel, detail: `ไม่พบ ${composerJsonRel}` });
  }
  const lockRel = joinRepoRel(relRoot, 'composer.lock');
  const lockPath = join(apiDir, 'composer.lock');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    const proj = (list) => (list ?? []).map((p) => ({ name: p.name, version: p.version })).sort((a, b) => (a.name < b.name ? -1 : 1));
    projections.push({ kind: 'composer-lock-runtime', packages: proj(lock.packages) });
    projections.push({ kind: 'composer-lock-dev', packages: proj(lock['packages-dev']) });
  } else {
    unresolved.push({ code: 'composer_lock_missing', location: lockRel, detail: `ไม่พบ ${lockRel} — runtime dependency graph ตามไม่ถึง` });
  }
  return { projections, unresolved };
}

// ─── middleware expansion ───────────────────────────────────────────────────

function expandMiddleware(declared, kernel) {
  const out = [];
  const seen = new Set();
  const push = (cls) => {
    if (!seen.has(cls)) { seen.add(cls); out.push(cls); }
  };
  const resolveName = (token) => {
    const base = token.split(':')[0].trim();
    if (kernel.groups[base]) {
      for (const member of kernel.groups[base]) resolveName(member);
      return;
    }
    if (kernel.aliases[base]) { push(kernel.aliases[base]); return; }
    if (/^[\w\\]+$/.test(base) && base.includes('\\')) { push(base.replace(/^\\/, '')); return; }
    push(base); // ไม่ resolve ได้ — คงชื่อ token ไว้ให้เห็น ไม่เดาเป็น class
  };
  for (const token of declared) resolveName(token);
  return out;
}

// ─── handler resolution ─────────────────────────────────────────────────────

function findControllerMethodLine(controllerPath, method) {
  if (!existsSync(controllerPath)) return null;
  const code = readFileSync(controllerPath, 'utf8');
  const re = new RegExp(`function\\s+${method}\\s*\\(`);
  const m = re.exec(code);
  if (!m) return null;
  return lineOf(code, m.index);
}

// ─── source dependency chain จาก body ของ handler (มติ 21 FINAL + มติ digest ข้อ 1) ──
// หลักการ: dependency ของ "endpoint นี้" = สิ่งที่ body ของ handler นั้นเรียกจริง
//  - class ของ app เอง (App\*) ที่ถูกอ้างใน body (model/service/command)
//  - Artisan::call/queue('name') → ไฟล์ command ใน app/Console/Commands (มติ 21 FINAL)
//  facade ของ framework (DB/Storage/Artisan/Request...) ไม่ใช่ไฟล์ของ repo — ไม่รวม
//  v1 สแกนหนึ่งระดับ: body ของ handler เท่านั้น ไม่ไล่ต่อเข้าไปใน dependency ที่พบ

/** ดัชนี artisan command name → ไฟล์ repo-relative (สแกน app/Console/Commands แบบ recursive) */
function indexArtisanCommands(apiDir, apiRel) {
  const commandsDir = join(apiDir, 'app', 'Console', 'Commands');
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return;
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { walk(abs); continue; }
      if (!st.isFile() || !entry.endsWith('.php')) continue;
      const code = readFileSync(abs, 'utf8');
      // signature อาจขึ้นบรรทัดใหม่ต่อจากชื่อ (เช่น Import.php) — เอาเฉพาะชื่อ command
      const sig = /protected\s+\$signature\s*=\s*['"]([\w:-]+)/.exec(code);
      const legacy = /protected\s+\$name\s*=\s*['"]([\w:-]+)/.exec(code);
      const name = sig?.[1] ?? legacy?.[1] ?? null;
      if (name) found.push({ name, rel: joinRepoRel(apiRel, relative(apiDir, abs).split(sep).join('/')) });
    }
  };
  walk(commandsDir);
  return found;
}

/** masked copy ของโค้ด PHP: เนื้อหา string และ comment ทั้งหมดกลายเป็นช่องว่าง (โครงสร้างคงเดิม) */
function maskPhpStringsAndComments(code) {
  let out = '';
  let state = 'code';
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1] ?? '';
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; out += ' '; continue; }
      if (ch === '"') { state = 'dq'; out += ' '; continue; }
      if (ch === '/' && next === '/') { state = 'lc'; out += '  '; i += 1; continue; }
      if (ch === '/' && next === '*') { state = 'bc'; out += '  '; i += 1; continue; }
      out += ch; continue;
    }
    if (state === 'sq') {
      if (ch === '\\') { out += '  '; i += 1; continue; }
      if (ch === "'") { state = 'code'; out += ' '; continue; }
      out += ' '; continue;
    }
    if (state === 'dq') {
      if (ch === '\\') { out += '  '; i += 1; continue; }
      if (ch === '"') { state = 'code'; out += ' '; continue; }
      out += ' '; continue;
    }
    if (state === 'lc') {
      if (ch === '\n') { state = 'code'; out += '\n'; continue; }
      out += ' '; continue;
    }
    if (state === 'bc') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 1; continue; }
      out += ch === '\n' ? '\n' : ' '; continue;
    }
  }
  return out;
}

/** ช่วง body ของ method ใน class — { ต้องอยู่ก่อน `function` ถัดไป (กันหลุกเข้า method อื่น) */
function methodBodyRange(code, method) {
  const re = new RegExp(`function\\s+${method}\\s*\\(`);
  const m = re.exec(code);
  if (!m) return null;
  const nextFn = code.indexOf('function', m.index + m[0].length);
  const bound = nextFn === -1 ? code.length : nextFn;
  const brace = code.indexOf('{', m.index);
  if (brace === -1 || brace > bound) return null;
  const bal = readBalanced(code, brace, '{', '}');
  return bal ? bal.text : null;
}

/** FQCN → path repo-relative ผ่าน psr-4 (เช็ค boundary ของ prefix — App\ ต้องไม่จับ AppOther\) */
function psr4RelPath(fqcn, psr4, apiRel) {
  for (const [prefix, dir] of Object.entries(psr4)) {
    const pref = prefix.replace(/\\+$/, '');
    if (!fqcn.startsWith(pref)) continue;
    const rest0 = fqcn.slice(pref.length);
    if (rest0 !== '' && !rest0.startsWith('\\')) continue;
    const clean = rest0.replace(/^\\+/, '').replace(/\\/g, '/');
    if (clean === '') continue;
    return joinRepoRel(apiRel, `${dir.replace(/\/+$/, '')}/${clean}.php`);
  }
  return null;
}

/**
 * สแกน dependency จาก source ของ handler body (PHP text)
 * @returns {{files: string[], reasons: object[]}} files = repo-relative paths (ไม่เช็ค exists — init เช็คให้เป็น dependency_missing)
 */
export function scanHandlerDependencies(bodyText, useMap, commandIndex, psr4, apiRel) {
  const files = [];
  const reasons = [];
  const masked = maskPhpStringsAndComments(bodyText);
  const addClass = (fqcn) => {
    if (!/^App\\/.test(fqcn)) return; // framework/vendor ไม่ใช่ไฟล์ของ repo
    const rel = psr4RelPath(fqcn, psr4, apiRel);
    if (rel && !files.includes(rel)) files.push(rel);
  };
  // FQCN เต็มที่อ้างตรงใน body เช่น \App\Models\X:: หรือ App\Models\X
  for (const m of masked.matchAll(/(?<![\w$\\])\\?(App\\[\w\\]+)/g)) addClass(m[1]);
  // ชื่อสั้นจาก use ...; ที่ถูกใช้เป็น class ใน body (X:: / new X / instanceof X / type-hint X $v)
  for (const [short, fqcn] of useMap) {
    const esc = short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const used = new RegExp(`(?<![\\w$])${esc}\\s*::`).test(masked)
      || new RegExp(`(?<![\\w$])new\\s+${esc}\\b`).test(masked)
      || new RegExp(`(?<![\\w$])instanceof\\s+${esc}\\b`).test(masked)
      || new RegExp(`(?<![\\w$])${esc}\\s+\\$`).test(masked);
    if (used) addClass(fqcn);
  }
  // Artisan::call/queue('name') — หาตำแหน่งบน masked (comment/string ถูกเบลอแล้ว) แล้วอ่าน argument จริงจาก original
  for (const m of masked.matchAll(/Artisan::(?:call|queue)\s*\(/g)) {
    const bal = readBalanced(bodyText, m.index + m[0].length - 1);
    if (!bal) continue;
    const first = unquote(splitTopArgs(bal.text)[0] ?? '');
    if (!first.literal) continue;
    const hit = commandIndex.find((c) => c.name === first.value);
    if (hit) {
      if (!files.includes(hit.rel)) files.push(hit.rel);
    } else {
      reasons.push({
        code: 'artisan_command_not_found',
        location: first.value,
        detail: `handler เรียก Artisan command "${first.value}" แต่ไม่พบใน ${joinRepoRel(apiRel, 'app/Console/Commands')}`,
      });
    }
  }
  return { files, reasons };
}

function resolveHandler(route, apiDir, repoRoot, psr4, apiRel) {
  const arg = route.handlerArg.trim();
  const relRouteFile = route.declarations[0].file;
  if (arg.startsWith('function')) {
    return {
      kind: 'closure', symbol: 'closure',
      file: relRouteFile, line: route.declarations[0].line,
    };
  }
  let fqcn = null;
  let method = null;
  let m = /^\[\s*([\w\\]+)::class\s*,\s*['"](\w+)['"]\s*\]$/.exec(arg);
  if (m) { fqcn = m[1]; method = m[2]; }
  else {
    m = /^['"]([\w\\]+)@(\w+)['"]$/.exec(arg);
    if (m) { fqcn = m[1]; method = m[2]; }
  }
  if (fqcn) {
    if (!fqcn.includes('\\')) {
      fqcn = route.imports.get(fqcn)
        ?? (route.namespace ? `${route.namespace}\\${fqcn}` : `App\\Http\\Controllers\\${fqcn}`);
    } else {
      fqcn = fqcn.replace(/^\\/, '');
    }
    // psr-4: App\ → app/ (จาก composer autoload)
    let relPath = null;
    for (const [prefix, dir] of Object.entries(psr4)) {
      const pref = prefix.replace(/\\$/, '');
      if (fqcn.startsWith(pref)) {
        const rest = fqcn.slice(pref.length).replace(/^\\+/, '').replace(/\\/g, '/');
        const cleanDir = dir.replace(/\/+$/, '');
        relPath = joinRepoRel(apiRel, `${cleanDir}/${rest}.php`);
        break;
      }
    }
    if (relPath === null) return { kind: null, unresolved: { code: 'handler_class_not_mapped', location: relRouteFile, detail: `ไม่ map FQCN ${fqcn} ผ่าน psr-4 ได้` } };
    const abs = join(repoRoot, relPath);
    const line = findControllerMethodLine(abs, method);
    if (line === null) {
      return {
        kind: 'controller', symbol: `${fqcn}::${method}`, file: relPath, line: null,
        unresolved: { code: 'handler_method_not_found', location: relPath, detail: `ไม่พบ method ${method} ใน controller` },
      };
    }
    return { kind: 'controller', symbol: `${fqcn}::${method}`, file: relPath, line };
  }
  return { kind: null, unresolved: { code: 'handler_not_resolved', location: relRouteFile, detail: `handler รูปไม่รู้จัก: ${arg.slice(0, 80)}` } };
}

// ─── source closure ของไฟล์ที่อยู่บนเส้นทางของ request (มติ 21 FINAL + AC-04) ────
//
// closure นี้คือ "ไฟล์ที่รันจริงบนเส้นทางนั้น" ไม่ใช่ "ไฟล์ที่สัญญาอ้างหลักฐาน"
//   (หลักฐานที่ zone 2 อ้าง เช่น DDL/view — เป็น closure อีกชั้นที่ init.mjs เติมจาก citation)
//
//   1) middleware ของแอปเอง: App\Http\Middleware\X → api/app/Http/Middleware/X.php
//   2) config ของ session: group ที่มี Illuminate\Session\Middleware\StartSession
//      อ่าน config('session.*') ทุก request → api/config/session.php อยู่บนเส้นทางเสมอ

/** ไฟล์ middleware ของแอปเอง (เฉพาะที่มีอยู่จริง) จากรายการ middleware ที่ expand แล้ว */
export function middlewareFilesOf(expanded, apiRel = 'api', repoRoot = '.', psr4 = { 'App\\': 'app/' }) {
  const out = [];
  for (const cls of expanded ?? []) {
    if (typeof cls !== 'string') continue;
    const byPsr4 = psr4RelPath(cls, psr4, apiRel);
    if (byPsr4 && existsSync(join(repoRoot, byPsr4))) {
      if (!out.includes(byPsr4)) out.push(byPsr4);
      continue;
    }
    if (cls.startsWith('App\\')) {
      const short = cls.split('\\').pop();
      if (!short) continue;
      const rel = joinRepoRel(apiRel, `app/Http/Middleware/${short}.php`);
      if (existsSync(join(repoRoot, rel)) && !out.includes(rel)) out.push(rel);
    }
  }
  return out;
}

/** config ของ session — อยู่บนเส้นทางเมื่อ middleware StartSession ทำงาน */
export function sessionConfigFilesOf(expanded, apiRel = 'api', repoRoot = '.') {
  const hasStartSession = (expanded ?? []).includes('Illuminate\\Session\\Middleware\\StartSession');
  if (!hasStartSession) return [];
  const rel = joinRepoRel(apiRel, 'config/session.php');
  return existsSync(join(repoRoot, rel)) ? [rel] : [];
}

// ─── test binding derivation (derive จาก HEAD ตอนรัน — แผนข้อ 23) ──────────

function walkPhpTests(testsDir, base, out) {
  if (!existsSync(testsDir) || lstatSync(testsDir).isSymbolicLink()) return;
  for (const entry of readdirSync(testsDir)) {
    const abs = join(testsDir, entry);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { walkPhpTests(abs, base, out); continue; }
    if (!st.isFile() || !entry.endsWith('.php')) continue;
    out.push({ abs, rel: relative(base, abs).split(sep).join('/') });
  }
}

/**
 * สกัด HTTP-test binding: {file, id} — id = FQCN::method
 * binding เฉพาะ test ที่ยิง path จริง ($this->get('/x')) — Unit assertion ไม่ผูก
 */
export function deriveTestBindings(apiDir, repoRoot, apiRel = 'api') {
  const bindings = []; // {method, path, file, id}
  const shared = []; // repo-relative shared test config
  const testsDir = join(apiDir, 'tests');
  const files = [];
  walkPhpTests(testsDir, repoRoot, files);
  for (const f of files) {
    const code = readFileSync(f.abs, 'utf8');
    const ns = /namespace\s+([\w\\]+)\s*;/.exec(code)?.[1] ?? null;
    const cls = /class\s+(\w+)/.exec(code)?.[1] ?? null;
    if (cls === null) continue;
    const fqcn = ns ? `${ns}\\${cls}` : cls;
    // แบ่ง method bodies
    const methodRe = /function\s+(\w+)\s*\([^)]*\)\s*\{/g;
    const matches = [...code.matchAll(methodRe)];
    for (let i = 0; i < matches.length; i += 1) {
      const mName = matches[i][1];
      if (mName.startsWith('__')) continue;
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : code.length;
      const body = code.slice(start, end);
      // จับทั้ง $this->post('...') และ chain เช่น $this->withHeader(...)->post('...')
      for (const call of body.matchAll(/->(get|post|put|patch|delete|head|options)\(\s*'([^']+)'/g)) {
        bindings.push({
          method: call[1].toUpperCase(),
          path: call[2],
          file: f.rel,
          id: `${fqcn}::${mName}`,
        });
      }
    }
  }
  // shared test support/config (มติ 23: รวม TestCase/CreatesApplication/phpunit.xml)
  for (const cand of ['tests/TestCase.php', 'tests/CreatesApplication.php', 'phpunit.xml']) {
    if (existsSync(join(apiDir, cand))) shared.push(joinRepoRel(apiRel, cand));
  }
  return { bindings, shared };
}

// ─── main ───────────────────────────────────────────────────────────────────

export function extractLaravel(repoRoot, apiRel = 'api', appId = null) {
  const relRoot = normalizeRelRoot(apiRel);
  const resolvedAppId = appId ?? (relRoot === '.' ? 'api' : relRoot);
  const apiDir = relRoot === '.' ? repoRoot : join(repoRoot, relRoot);
  const problems = [];
  if (!existsSync(apiDir)) throw new Error(`ไม่พบ app root: ${apiDir}`);

  const kernel = parseKernel(join(apiDir, 'app', 'Http', 'Kernel.php'));
  const provider = parseRouteServiceProvider(join(apiDir, 'app', 'Providers', 'RouteServiceProvider.php'));
  const bootstrapRouting = (!provider.api && !provider.web)
    ? parseBootstrapRouting(join(apiDir, 'bootstrap', 'app.php'))
    : null;
  if (bootstrapRouting?.unresolved) {
    problems.push({ code: 'bootstrap_routing_unparsed', location: joinRepoRel(relRoot, 'bootstrap/app.php'), detail: bootstrapRouting.unresolved });
  }
  const composer = parseComposer(apiDir, relRoot);
  problems.push(...composer.unresolved);

  // psr-4 จาก composer.json
  const psr4 = {};
  const cj = join(apiDir, 'composer.json');
  if (existsSync(cj)) {
    const pkg = JSON.parse(readFileSync(cj, 'utf8'));
    Object.assign(psr4, pkg.autoload?.['psr-4'] ?? {});
  }
  if (Object.keys(psr4).length === 0) psr4['App\\'] = 'app/';

  const groupFacts = {
    web: provider.web ?? { prefix: '', middleware: ['web'], files: ['routes/web.php'] },
    api: provider.api ?? { prefix: bootstrapRouting?.apiPrefix ?? 'api', middleware: ['api'], files: ['routes/api.php'] },
  };

  const collected = [];
  const routeFiles = [
    { rel: joinRepoRel(relRoot, 'routes/web.php'), facts: groupFacts.web },
    { rel: joinRepoRel(relRoot, 'routes/api.php'), facts: groupFacts.api },
  ];
  const unresolvedRegistrations = []; // registration ที่สกัดไม่ได้ — มองเห็นที่ระดับ app ไม่ทำ route อื่นพัง
  for (const rf of routeFiles) {
    const abs = join(repoRoot, rf.rel);
    if (!existsSync(abs)) {
      problems.push({ code: 'route_file_missing', location: rf.rel, detail: 'ไม่พบไฟล์ route' });
      continue;
    }
    const parsed = parseRouteFile(abs, rf.rel, {
      prefix: rf.facts.prefix ?? '',
      middleware: rf.facts.middleware ?? [],
      namespace: 'App\\Http\\Controllers',
    });
    unresolvedRegistrations.push(...parsed.unresolved);
    for (const r of parsed.routes) collected.push(r);
  }

  // test binding + shared files
  const { bindings, shared } = deriveTestBindings(apiDir, repoRoot, relRoot);

  const routes = [];
  const commandIndex = indexArtisanCommands(apiDir, relRoot);
  const controllerSrcCache = new Map();
  for (const r of collected) {
    for (const method of r.methods) {
      const reasons = [...problems]; // app-level เท่านั้น (เช่น composer missing กระทบทุก manifest)
      const handler = resolveHandler(r, apiDir, repoRoot, psr4, relRoot);
      if (handler.unresolved) {
        reasons.push(handler.unresolved);
        reasons.push({ code: 'handler_unresolved', location: r.declarations[0].file, detail: `handler ขอ ${method} ${r.path} ไม่ resolve ครบ` });
      }

      // source dependency chain จาก body ของ handler (มติ 21 FINAL + มติ digest ข้อ 1)
      let depFiles = [];
      if (handler.kind === 'controller' && handler.file && !handler.unresolved) {
        if (!controllerSrcCache.has(handler.file)) {
          const abs = join(repoRoot, handler.file);
          controllerSrcCache.set(handler.file, existsSync(abs) ? readFileSync(abs, 'utf8') : null);
        }
        const src = controllerSrcCache.get(handler.file);
        if (src !== null) {
          const body = methodBodyRange(src, handler.symbol.split('::').pop());
          if (body !== null) {
            const scanned = scanHandlerDependencies(body, parseImports(src), commandIndex, psr4, relRoot);
            depFiles = scanned.files;
            reasons.push(...scanned.reasons);
          }
        }
      } else if (r.handlerArg.trim().startsWith('function')) {
        const scanned = scanHandlerDependencies(r.handlerArg, r.imports, commandIndex, psr4, relRoot);
        depFiles = scanned.files;
        reasons.push(...scanned.reasons);
      }
      const declared = r.middleware.declared;
      const expanded = expandMiddleware(declared, kernel);
      // closure ของไฟล์บนเส้นทาง: dependency จาก handler + middleware ของแอป + config ของ session
      const pathFiles = [
        ...depFiles,
        ...middlewareFilesOf(expanded, relRoot, repoRoot, psr4),
        ...sessionConfigFilesOf(expanded, relRoot, repoRoot),
      ];
      const testBindMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
      const endpointBindings = testBindMethods.has(method)
        ? bindings.filter((b) => b.method === method && b.path === r.path)
        : []; // HEAD ไม่สืบทอด test จาก GET (มติ 19)
      const route = {
        method,
        path: r.path,
        endpoint: `${method} ${r.path}`,
        domain: r.domain,
        declarations: r.declarations,
        handler: handler.unresolved
          ? { kind: handler.kind ?? 'closure', symbol: handler.symbol ?? 'unresolved', file: handler.file ?? r.declarations[0].file, line: handler.line ?? r.declarations[0].line }
          : { kind: handler.kind, symbol: handler.symbol, file: handler.file, line: handler.line },
        route_name: r.route_name,
        implicit_from: null,
        aliases: [],
        middleware: {
          global: kernel.global,
          declared,
          expanded,
          priority: kernel.priority,
        },
        files: pathFiles, // dependency chain จาก body ของ handler — มติ 21 FINAL (console command) + มติ digest ข้อ 1 (model/service) + closure ของ middleware/config
        tests: endpointBindings.map((b) => ({ file: b.file, id: b.id })),
        test_files: endpointBindings.length > 0 ? [...new Set([...endpointBindings.map((b) => b.file), ...shared])] : [...shared],
        test_binding: endpointBindings.length > 0 ? 'mapped' : 'absent',
        bruno: 'absent',
        state: reasons.length === 0 ? 'resolved_static' : 'unresolved',
        reasons,
      };
      if (handler.unresolved) route.handler_unresolved = true;
      routes.push(route);
    }
  }

  // HEAD synthesis: Laravel Router เพิ่ม HEAD ให้ทุก GET (มติ 19)
  const headRoutes = [];
  for (const g of routes.filter((x) => x.method === 'GET')) {
    headRoutes.push({
      ...structuredClone(g),
      method: 'HEAD',
      endpoint: `HEAD ${g.path}`,
      implicit_from: g.endpoint,
      tests: [],
      test_files: [],
      test_binding: 'absent', // ห้ามสืบทอด test/approval จาก GET
      bruno: 'absent',
    });
  }

  return {
    app_id: resolvedAppId,
    app_root: relRoot,
    stack_kind: 'laravel6',
    extractor_version: EXTRACTOR_VERSION,
    routes: [...routes, ...headRoutes],
    unresolved_registrations: unresolvedRegistrations,
    composer_projections: composer.projections,
    kernel,
    route_service_provider: groupFacts,
    test_bindings: { bindings, shared },
    runtime_check: 'not_run', // มติ 20: ไม่รัน php artisan ใน v1 — STATIC_ONLY
  };
}
