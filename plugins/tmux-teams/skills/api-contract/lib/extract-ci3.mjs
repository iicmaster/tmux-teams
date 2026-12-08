// extractor CodeIgniter 3 convention-routing (มติ 18 / แผนข้อ 9, 18, 19)
// - หลักของ repo: service/ = contracts ธุรกิจหลัก
// - visibility-aware: นับเฉพาะ public + no-modifier; private/protected ตัดออก
//   (กับดักจริง: 8 controller ประกาศ method ไม่มี 'public' — grep 'public function' ตก 63 เมธอด)
// - method ที่มี '_' นำหน้า (รวม __construct/_remap/_output) ไม่ใช่ route
// - alias 3 รูป: ANY / (default_controller), remap entry, ANY /<Controller> (index elision)
// - โทเคน METHOD = ANY เพราะ CI3 routing ไม่จำกัด HTTP method (แผนข้อ 9)
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { joinRepoRel, normalizeRelRoot } from './repo-config.mjs';

export const EXTRACTOR_VERSION = 'codeigniter3-v1';

/** แทน comment ด้วย space รักษา length/newline + string content คงเดิม */
function maskComments(code) {
  const chars = code.split('');
  let state = 'code';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const next = chars[i + 1] ?? '';
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; continue; }
      if (ch === '"') { state = 'dq'; continue; }
      if (ch === '/' && next === '/') { state = 'lc'; chars[i] = ' '; chars[i + 1] = ' '; i += 1; continue; }
      if (ch === '#') { state = 'lc'; chars[i] = ' '; continue; }
      if (ch === '/' && next === '*') { state = 'bc'; chars[i] = ' '; chars[i + 1] = ' '; i += 1; continue; }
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

/** สำหรับการ scan ชื่อ method: mask string content ด้วย เพื่อไม่ให้ 'function x(' ใน string กลายเป็น route ปลอม */
function maskStringsAlso(code) {
  const chars = code.split('');
  let state = 'code';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (state === 'code') {
      if (ch === "'") { state = 'sq'; chars[i] = ' '; continue; }
      if (ch === '"') { state = 'dq'; chars[i] = ' '; continue; }
      continue;
    }
    if (state === 'sq' || state === 'dq') {
      const close = state === 'sq' ? "'" : '"';
      if (ch === '\\') { chars[i] = ' '; chars[i + 1] = ' '; i += 1; continue; }
      if (ch === close) { state = 'code'; chars[i] = ' '; continue; }
      if (ch !== '\n') chars[i] = ' ';
      continue;
    }
  }
  return chars.join('');
}

function lineOf(code, pos) {
  let n = 1;
  for (let i = 0; i < pos && i < code.length; i += 1) if (code[i] === '\n') n += 1;
  return n;
}

// ─── routes.php ─────────────────────────────────────────────────────────────

export function parseRoutesConfig(routesPhpPath, relFile) {
  const code = maskComments(readFileSync(routesPhpPath, 'utf8'));
  const entries = [];
  for (const m of code.matchAll(/\$route\['([^']+)'\]\s*=\s*'([^']*)'\s*;/g)) {
    entries.push({ key: m[1], value: m[2], line: lineOf(code, m.index) });
  }
  const reserved = new Set(['default_controller', '404_override', 'scaffold_override', 'translate_uri_dashes']);
  const facts = {
    file: relFile,
    default_controller: null,
    default_controller_line: null,
    translate_uri_dashes: null,
    override_404: null,
    remaps: [],
    unsupported: [],
  };
  for (const e of entries) {
    if (e.key === 'default_controller') {
      facts.default_controller = e.value;
      facts.default_controller_line = e.line;
    } else if (e.key === 'translate_uri_dashes') {
      facts.translate_uri_dashes = e.value === 'TRUE';
    } else if (e.key === '404_override') {
      facts.override_404 = e.value;
    } else if (reserved.has(e.key)) {
      // reserved อื่น ๆ ไม่สร้าง route
    } else if (/[()]/.test(e.key) || /[()]/.test(e.value)) {
      facts.unsupported.push({
        code: 'wildcard_route_unsupported',
        location: `${relFile}:${e.line}`,
        detail: `route มี regex/wildcard: $route['${e.key}'] = '${e.value}'`,
      });
    } else {
      facts.remaps.push(e);
    }
  }
  return facts;
}

// ─── controllers ────────────────────────────────────────────────────────────

const METHOD_RE = /(?:public|private|protected)?\s*function\s+(\w+)\s*\(/g;

/**
 * สกัด methods ของ controller แบบ visibility-aware
 * คืน {class_name, methods: [{name, line, visibility, bodyStart, bodyEnd}], hasRemap, stats}
 */
export function parseController(phpPath) {
  const raw = readFileSync(phpPath, 'utf8');
  const code = maskComments(raw); // string content อยู่ครบ — ใช้กับ extractLoads
  const scanCode = maskStringsAlso(code); // ใช้กับการ scan ชื่อ method กัน route ปลอมจาก string
  const classMatch = /class\s+(\w+)[^{]*\{/.exec(scanCode);
  if (!classMatch) return null;
  const className = classMatch[1];
  const classOpen = scanCode.indexOf('{', classMatch.index);
  // หา class close คร่าว ๆ: บรรทัดสุดท้ายทั้งตัวที่เป็น '}' ที่ column 0
  const classClose = (() => {
    const tail = scanCode.lastIndexOf('\n}');
    return tail === -1 ? scanCode.length : tail;
  })();

  const methods = [];
  const stats = { public: 0, nomod: 0, private: 0, protected: 0, constructors: 0 };
  const re = new RegExp(MODIFIER_METHOD_RE_SOURCE, 'g');
  let m;
  while ((m = re.exec(scanCode)) !== null) {
    if (m.index < classOpen || m.index > classClose) continue;
    const visibility = (m[1] ?? m[3]) ?? 'nomod';
    const isStatic = Boolean(m[2]);
    const name = m[4];
    // m.index คือจุดเริ่มของ match ทั้งก้อน ซึ่ง \s* กิน newline ข้างหน้าไปด้วย (ช่องว่างก่อน
    // function, บรรทัดว่าง, และคอมเมนต์ที่ถูก mask เป็น space) — ถ้าใช้ m.index ตรงๆ บรรทัดจะคลาด
    // เท่าจำนวน newline ที่ถูกกิน จึงต้องนับจากตำแหน่งของชื่อ method จริง
    const nameOffset = m[0].lastIndexOf(name);
    const line = lineOf(scanCode, nameOffset === -1 ? m.index : m.index + nameOffset);
    const bodyOpen = scanCode.indexOf('{', m.index);
    // boundary: method ถัดไปที่อยู่หลังอันนี้
    const nextM = new RegExp(MODIFIER_METHOD_RE_SOURCE, 'g');
    nextM.lastIndex = m.index + m[0].length;
    const nm = nextM.exec(scanCode);
    const bodyEnd = nm && nm.index <= classClose ? nm.index : classClose;
    if (name === '__construct') {
      stats.constructors += 1;
      methods.push({ name, line, visibility: 'constructor', isStatic, bodyStart: bodyOpen, bodyEnd });
      continue;
    }
    stats[visibility === 'nomod' ? 'nomod' : visibility] += 1;
    methods.push({ name, line, visibility, isStatic, bodyStart: bodyOpen, bodyEnd });
  }
  const hasRemap = methods.some((x) => x.name === '_remap');
  return {
    class_name: className,
    methods,
    hasRemap,
    stats,
    code,
    raw,
  };
}

const MODIFIER_METHOD_RE_SOURCE = '(?:(?:final|abstract)\\s+)?(?:(public|private|protected)\\s+)?(?:(static)\\s+)?(?:(public|private|protected)\\s+)?function\\s+(\\w+)\\s*\\(';

const REQUIRE_KIND_MAP = {
  models: 'model',
  libraries: 'library',
  config: 'config',
  helpers: 'helper',
  views: 'view',
};

/** สกัด $this->load->X('name') และ require_once APPPATH.'...' ในช่วงบรรทัดของ method (รวม constructor + helper 1 hop) */
function extractLoads(controller, serviceRoot, repoRoot, methodNames, relController, serviceRel = 'service') {
  const deps = [];
  const unresolved = [];
  const initialTargets = controller.methods.filter(
    (x) => methodNames.includes(x.name) || x.name === '__construct',
  );
  // ติดตาม helper methods ใน controller เดียวกันแบบ transitive (เช่น mediaUploadBases → uploadAccess)
  const targetSet = new Set(initialTargets);
  const queue = [...initialTargets];
  while (queue.length > 0) {
    const t = queue.shift();
    const body = controller.code.slice(t.bodyStart, t.bodyEnd);
    for (const cm of body.matchAll(/\$this->(\w+)\s*\(/g)) {
      const callee = controller.methods.find((x) => x.name === cm[1]);
      if (callee && !targetSet.has(callee)) {
        targetSet.add(callee);
        queue.push(callee);
      }
    }
  }
  const targets = [...targetSet];

  function resolveDiskCase(relCandidate) {
    const abs = join(repoRoot, relCandidate);
    if (existsSync(abs)) {
      const dir = dirname(abs);
      const base = basename(abs);
      try {
        const entries = readdirSync(dir);
        if (entries.includes(base)) return relCandidate;
        const ci = entries.find((e) => e.toLowerCase() === base.toLowerCase());
        if (ci) return `${dirname(relCandidate)}/${ci}`;
      } catch { /* fallback */ }
      return relCandidate;
    }
    const dir = dirname(abs);
    if (!existsSync(dir)) return null;
    const base = basename(abs).toLowerCase();
    try {
      const ci = readdirSync(dir).find((e) => e.toLowerCase() === base);
      if (ci) return `${dirname(relCandidate)}/${ci}`;
    } catch { /* ignore */ }
    return null;
  }

  function addDep(kind, name, candidates, line) {
    let rel = null;
    for (const c of candidates) {
      const matched = resolveDiskCase(c);
      if (matched) { rel = matched; break; }
    }
    const exists = rel !== null;
    if (!rel) rel = candidates[0];
    const entry = { kind, name, path: rel, exists };
    if (!deps.some((d) => d.path === rel)) deps.push(entry);
    if (!exists) {
      unresolved.push({ code: 'dependency_missing', location: `${relController}:${line}`, detail: `${kind} '${name}' map ไป ${rel} แต่ไม่พบไฟล์` });
    }
  }

  for (const t of targets) {
    const body = controller.code.slice(t.bodyStart, t.bodyEnd);
    for (const m of body.matchAll(/\$this->load->(model|library|config|helper|view)\(\s*'([^']+)'/g)) {
      const kind = m[1];
      const name = m[2];
      const candidates = mapLoadTarget(kind, name, serviceRel);
      if (candidates === null) continue;
      addDep(kind, name, candidates, t.line);
    }
    for (const rm of body.matchAll(/\b(?:require_once|require|include_once|include)\s*\(?\s*(?:APPPATH\s*\.\s*['"]|__DIR__\s*\.\s*['"]\/\.\.\/)(models|libraries|config|helpers|views)\/([^'"]+?\.php)['"]/g)) {
      const folder = rm[1];
      const fileRel = rm[2];
      const kind = REQUIRE_KIND_MAP[folder] ?? 'library';
      addDep(kind, fileRel.replace(/\.php$/, ''), [joinRepoRel(serviceRel, `application/${folder}/${fileRel}`)], t.line);
    }
  }
  deps.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { deps, unresolved };
}

function mapLoadTarget(kind, name, serviceRel = 'service') {
  switch (kind) {
    case 'model': return [joinRepoRel(serviceRel, `application/models/${name}.php`)];
    case 'library': return [joinRepoRel(serviceRel, `application/libraries/${name}.php`)];
    case 'config': return [joinRepoRel(serviceRel, `application/config/${name}.php`)];
    // CI3 helper อยู่ได้ทั้ง application/helpers (override) และ system/helpers (core เช่น url)
    case 'helper': return [joinRepoRel(serviceRel, `application/helpers/${name}_helper.php`), joinRepoRel(serviceRel, `system/helpers/${name}_helper.php`)];
    case 'view': return [joinRepoRel(serviceRel, `application/views/${name}.php`)];
    default: return null;
  }
}

// ─── source closure ของไฟล์ที่อยู่บนเส้นทางของ request (AC-04) ───────────────
//
// closure นี้คือ "ไฟล์ที่รันจริงบนเส้นทางนั้น" ไม่ใช่ "ไฟล์ที่สัญญาอ้างหลักฐาน"
//   (หลักฐานที่ zone 2 อ้าง เช่น DDL/view — เป็น closure อีกชั้นที่ init.mjs เติมจาก citation)
//
//   1) config ที่ CI3 โหลดทุก request — ตรวจจาก source ของ framework ใน repo นี้เอง
//        config.php    → service/system/core/Common.php: get_config() require APPPATH.'config/config.php'
//        autoload.php  → service/system/core/Loader.php: _ci_autoloader() include APPPATH.'config/autoload.php'
//        (hooks.php ไม่อยู่ใน closure นี้ เพราะ config.php:103 ตั้ง enable_hooks = FALSE → Hook::enable_hooks()
//         ไม่ include ไฟล์ hooks.php)
//   2) base class ของ model ที่โหลด — MY_Model อยู่ที่ service/application/core/MY_Model.php

const CI3_BOOTSTRAP_CONFIGS = ['config.php', 'autoload.php'];

/** config ที่ CI3 โหลดทุก request (เฉพาะที่มีอยู่จริง) */
export function ci3BootstrapConfigFiles(serviceRel = 'service', repoRoot = '.') {
  const out = [];
  for (const name of CI3_BOOTSTRAP_CONFIGS) {
    const rel = joinRepoRel(serviceRel, `application/config/${name}`);
    if (existsSync(join(repoRoot, rel))) out.push(rel);
  }
  return out;
}

/** base class ของ model ที่ route โหลด (MY_Model → application/core/MY_Model.php) */
export function modelBaseClassFiles(deps, serviceRel = 'service', repoRoot = '.') {
  const out = [];
  for (const d of deps ?? []) {
    if (!d || d.kind !== 'model') continue;
    const abs = join(repoRoot, d.path);
    if (!existsSync(abs)) continue;
    const code = readFileSync(abs, 'utf8');
    const m = /class\s+\w+\s+extends\s+([A-Za-z_]\w*)/.exec(code);
    if (!m || m[1] !== 'MY_Model') continue;
    const rel = joinRepoRel(serviceRel, 'application/core/MY_Model.php');
    if (existsSync(join(repoRoot, rel)) && !out.includes(rel)) out.push(rel);
  }
  return out;
}

// ─── main ───────────────────────────────────────────────────────────────────

export function extractCi3(repoRoot, serviceRel = 'service', appId = null) {
  const relRoot = normalizeRelRoot(serviceRel);
  const resolvedAppId = appId ?? (relRoot === '.' ? 'service' : relRoot);
  const appDir = relRoot === '.' ? repoRoot : join(repoRoot, relRoot);
  const controllersDir = join(appDir, 'application', 'controllers');
  const routesConfigRel = joinRepoRel(relRoot, 'application/config/routes.php');
  const routesFacts = parseRoutesConfig(join(repoRoot, routesConfigRel), routesConfigRel);

  const routes = [];
  const problems = [...routesFacts.unsupported];
  const stats = { controllers: 0, routable: 0, excluded_private: 0, excluded_underscore: 0, constructors: 0 };
  const controllerIndex = new Map(); // class name → {rel, parsed}

  const files = readdirSync(controllersDir).filter((f) => f.endsWith('.php'));
  for (const f of files) {
    const rel = joinRepoRel(relRoot, `application/controllers/${f}`);
    const parsed = parseController(join(controllersDir, f));
    if (!parsed) {
      problems.push({ code: 'controller_parse_failed', location: rel, detail: 'หา class ไม่เจอ' });
      continue;
    }
    stats.controllers += 1;
    stats.constructors += parsed.stats.constructors;
    controllerIndex.set(parsed.class_name, { rel, parsed });
  }

  // CI3 ทำ ucfirst กับ controller segment และ PHP method names case-insensitive —
  // lookup ต้องทนตัวพิมพ์ต่างกัน (เช่น default_controller 'welcome' → class Welcome;
  // SPA เรียก /user/checkLogInAdmin กับ /User/checkLogInUser คือ controller เดียวกัน)
  function lookupController(name) {
    if (controllerIndex.has(name)) return controllerIndex.get(name);
    const lower = name.toLowerCase();
    for (const [k, v] of controllerIndex) if (k.toLowerCase() === lower) return v;
    return undefined;
  }

  function findMethod(parsed, name) {
    const exact = parsed.methods.find((x) => x.name === name);
    if (exact) return exact;
    const lower = name.toLowerCase();
    return parsed.methods.find((x) => x.name.toLowerCase() === lower);
  }

  function makeConventionRoute(className, methodName, rel, methodLine) {
    const ctrl = lookupController(className);
    const { deps, unresolved } = ctrl
      ? extractLoads(ctrl.parsed, appDir, repoRoot, [methodName], rel, relRoot)
      : { deps: [], unresolved: [] };
    const reasons = [...unresolved];
    if (ctrl?.parsed.hasRemap) {
      reasons.push({ code: 'controller_remapped', location: rel, detail: `controller ${className} มี _remap — convention routing ถูก override` });
    }
    // closure ของไฟล์บนเส้นทาง: dependency ที่ controller โหลด + config ที่ CI3 โหลดทุก request + base class ของ model
    const pathFiles = [...new Set([
      ...deps.filter((d) => d.exists).map((d) => d.path),
      ...ci3BootstrapConfigFiles(relRoot, repoRoot),
      ...modelBaseClassFiles(deps, relRoot, repoRoot),
    ])].sort();
    return {
      method: 'ANY',
      path: `/${className}/${methodName}`,
      endpoint: `ANY /${className}/${methodName}`,
      domain: null,
      declarations: [{ file: rel, line: methodLine }],
      handler: { kind: 'convention', symbol: `${className}::${methodName}`, file: rel, line: methodLine },
      route_name: null,
      implicit_from: null,
      aliases: [],
      middleware: { global: [], declared: [], expanded: [], priority: [] },
      files: pathFiles,
      tests: [],
      test_files: [],
      test_binding: 'unresolved', // v1 ยังไม่ derive binding ของ tests ในแอป CI3 — ไม่กล่าวว่า absent ลอย ๆ
      test_binding_reason: `${joinRepoRel(relRoot, 'tests')} ยังไม่ถูก derive ใน extractor v1 — ต้อง derive จาก HEAD ก่อนระบุ mapped/absent`,
      bruno: 'absent',
      state: reasons.length === 0 ? 'resolved_static' : 'unresolved',
      reasons,
    };
  }

  for (const [className, { rel, parsed }] of controllerIndex) {
    for (const meth of parsed.methods) {
      if (meth.name === '__construct') continue;
      if (meth.name.startsWith('_')) {
        if (meth.name === '_remap') continue;
        stats.excluded_underscore += 1;
        continue;
      }
      if (meth.visibility === 'private' || meth.visibility === 'protected') {
        stats.excluded_private += 1;
        continue;
      }
      // public, public static, หรือ nomod (ไม่ขึ้นต้นด้วย _) → routable ใน CI3 (CodeIgniter.php:422-444)
      const route = makeConventionRoute(className, meth.name, rel, meth.line);
      routes.push(route);
      stats.routable += 1;

      if (meth.name === 'index') {
        // CI3 ตัด segment 'index' เมื่อถูกละ — alias /<Controller> ชี้กลับด้วย implicit_from
        const alias = structuredClone(route);
        alias.path = `/${className}`;
        alias.endpoint = `ANY /${className}`;
        alias.implicit_from = route.endpoint;
        alias.declarations = [{ file: rel, line: meth.line }];
        routes.push(alias);
        route.aliases = [{ method: 'ANY', path: `/${className}`, kind: 'index_elision' }];
      }
    }
  }

  // default_controller → ANY / (routes.php:52 ของ repo จริง)
  if (routesFacts.default_controller) {
    const [ctrlName, methodName = 'index'] = routesFacts.default_controller.split('/');
    const ctrl = lookupController(ctrlName);
    const declLine = routesFacts.default_controller_line;
    if (!ctrl) {
      problems.push({ code: 'default_controller_missing', location: routesConfigRel, detail: `default_controller '${ctrlName}' ไม่มีไฟล์ controller` });
    } else {
      const realClass = ctrl.parsed.class_name;
      const target = findMethod(ctrl.parsed, methodName);
      if (!target) {
        problems.push({ code: 'default_controller_method_missing', location: routesConfigRel, detail: `default_controller method '${methodName}' ไม่มีใน ${realClass}` });
      }
      const handlerLine = target?.line ?? declLine;
      const route = makeConventionRoute(realClass, methodName, ctrl.rel, handlerLine);
      route.method = 'ANY';
      route.path = '/';
      route.endpoint = 'ANY /';
      route.implicit_from = `ANY /${realClass}/${methodName}`;
      route.declarations = [{ file: routesConfigRel, line: declLine }];
      route.aliases = [{ method: 'ANY', path: `/${realClass}`, kind: 'default_controller_alias' }];
      routes.push(route);
    }
  }

  // remap entries (เช่น internal/api/member/authenticate → InternalMemberAuth/authenticate)
  for (const rm of routesFacts.remaps) {
    const [ctrlName, methodName = 'index'] = rm.value.split('/');
    const ctrl = lookupController(ctrlName);
    if (!ctrl) {
      problems.push({ code: 'remap_controller_missing', location: `${routesConfigRel}:${rm.line}`, detail: `remap ชี้ '${rm.value}' แต่ไม่มี controller` });
      continue;
    }
    const target = findMethod(ctrl.parsed, methodName);
    if (!target || target.visibility === 'private' || target.visibility === 'protected') {
      problems.push({ code: 'remap_method_missing', location: `${routesConfigRel}:${rm.line}`, detail: `remap ชี้ method '${methodName}' ที่ไม่ routable/ไม่มี` });
      continue;
    }
    const route = makeConventionRoute(ctrl.parsed.class_name, methodName, ctrl.rel, target.line);
    route.path = `/${rm.key}`;
    route.endpoint = `ANY /${rm.key}`;
    route.declarations = [{ file: routesConfigRel, line: rm.line }];
    routes.push(route);
  }

  return {
    app_id: resolvedAppId,
    app_root: relRoot,
    stack_kind: 'codeigniter3',
    extractor_version: EXTRACTOR_VERSION,
    routes,
    routes_config: routesFacts,
    stats,
    problems,
    runtime_check: 'not_run',
  };
}
