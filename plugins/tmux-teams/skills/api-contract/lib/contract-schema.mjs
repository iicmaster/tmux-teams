// MD contract schema v1 (มติ 3–6 + แผนข้อ 4–6)
//   zone 1 = บล็อก YAML frontmatter (เครื่อง regenerate ได้)
//   zone 2 = H1 .. Test Cases (Certification เป็นซองใบรับรองของ zone 2 — เครื่องห้ามแก้)
//   zone 3 = Evidence เป็นต้นไป
// Node stdlib ล้วน — YAML ที่นี่คือ subset แคบที่ renderer ของเราเองผลิต (deterministic)
// รองรับ: nested map (indent 2), block array ของ scalar/inline-map, inline array, inline map,
//         scalar null/true/false/int, quoted '...'/"...", bare string

// ─── mini YAML subset ───────────────────────────────────────────────────────

class YamlSyntaxError extends Error {}

const FORBIDDEN_YAML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setSafeMapKey(obj, key, value) {
  if (FORBIDDEN_YAML_KEYS.has(key)) {
    throw new YamlSyntaxError(`key ต้องห้ามไม่อนุญาตใน YAML: ${key}`);
  }
  if (Object.prototype.hasOwnProperty.call(obj, key)) {
    throw new YamlSyntaxError(`key ซ้ำไม่อนุญาตใน YAML: ${key}`);
  }
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function scalarFromToken(tok) {
  const t = tok.trim();
  if (t === '') throw new YamlSyntaxError('ค่าว่างไม่อนุญาต');
  if (t === 'null' || t === '~') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t);
    } catch {
      throw new YamlSyntaxError(`double-quoted ไม่ valid: ${t}`);
    }
  }
  // plain scalar: ปฏิเสธตัวคั่นโครงสร้าง และ ':' ที่ตามด้วย space (จะชน key syntax) — 'file:///x' ผ่านได้
  if (/[,{}\[\]]/.test(t) || /:(\s|$)/.test(t)) throw new YamlSyntaxError(`bare scalar มีอักขระพิเศษ: ${t}`);
  return t;
}

function splitTopLevel(s, sep) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (const ch of s) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    if (ch === ']' || ch === '}') depth -= 1;
    if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function parseFlow(tok) {
  const t = tok.trim();
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim();
    if (inner === '') return [];
    return splitTopLevel(inner, ',').map((p) => scalarFromToken(p));
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim();
    if (inner === '') return {};
    const out = {};
    for (const pair of splitTopLevel(inner, ',')) {
      const m = /^([\w.-]+)\s*:\s*(.*)$/s.exec(pair.trim());
      if (!m) throw new YamlSyntaxError(`inline map pair ไม่ valid: ${pair}`);
      setSafeMapKey(out, m[1], scalarFromToken(m[2]));
    }
    return out;
  }
  return scalarFromToken(t);
}

function tokenizeLines(text) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    if (raw.trim() === '') continue;
    if (raw.trim().startsWith('#')) throw new YamlSyntaxError('comment ไม่รองรับใน frontmatter ของเรา');
    const indent = raw.length - raw.replace(/^ */, '').length;
    out.push({ indent, text: raw.trim() });
  }
  return out;
}

const KEY_RE = /^(?:'([^']+)'|"([^"]+)"|([\w.-]+))\s*:\s*(.*)$/s;

function keyOf(text) {
  const m = KEY_RE.exec(text);
  if (!m) return null;
  return { key: m[1] ?? m[2] ?? m[3], rest: m[4] ?? '' };
}

function isKeyLine(text) {
  return KEY_RE.test(text) && !text.startsWith('- ');
}

function parseYamlBlock(lines, i, minIndent) {
  // คืน [value, nextIndex] — indent จริง = ของบรรทัดแรกที่เจอ (renderer ใช้ +2)
  while (i < lines.length && lines[i].indent < minIndent) i += 1;
  if (i >= lines.length) return [null, i];
  const indent = lines[i].indent;
  if (lines[i].text.startsWith('- ') || lines[i].text === '-') {
    const arr = [];
    while (i < lines.length && lines[i].indent === indent && (lines[i].text.startsWith('- ') || lines[i].text === '-')) {
      const rest = lines[i].text === '-' ? '' : lines[i].text.slice(2).trim();
      if (rest === '') {
        const [v, ni] = parseYamlBlock(lines, i + 1, indent + 1);
        arr.push(v);
        i = ni;
      } else if (/^[\w.-]+:/.test(rest)) {
        throw new YamlSyntaxError(`block map ใน array item ไม่รองรับ (ใช้ - {inline}): ${rest}`);
      } else {
        arr.push(parseFlow(rest));
        i += 1;
      }
    }
    return [arr, i];
  }
  if (isKeyLine(lines[i].text)) {
    const map = {};
    while (i < lines.length && lines[i].indent === indent && isKeyLine(lines[i].text)) {
      const { key, rest } = keyOf(lines[i].text);
      if (rest === '') {
        const [v, ni] = parseYamlBlock(lines, i + 1, indent + 1);
        setSafeMapKey(map, key, v);
        i = ni;
      } else {
        setSafeMapKey(map, key, parseFlow(rest));
        i += 1;
      }
    }
    return [map, i];
  }
  throw new YamlSyntaxError(`ไม่เข้าใจบรรทัด: ${lines[i].text}`);
}

export function parseYaml(text) {
  const lines = tokenizeLines(text);
  if (lines.length === 0) return {};
  const base = lines[0].indent;
  if (lines.some((l) => l.indent < base)) throw new YamlSyntaxError('indent ไม่สม่ำเสมอ');
  const [value, next] = parseYamlBlock(lines, 0, base);
  if (next !== lines.length) throw new YamlSyntaxError('มีบรรทัดเกินหลัง parse');
  return value;
}

export { YamlSyntaxError };

const BARE_SCALAR_RE = /^[A-Za-z0-9_.\/@-]+$/;

function renderScalar(v) {
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  if (typeof v === 'string') {
    if (
      BARE_SCALAR_RE.test(v)
      && !/^(null|true|false|~)$/.test(v)
      && !/^-?\d+$/.test(v)
    ) return v;
    return JSON.stringify(v); // double-quote + escape — deterministic
  }
  throw new Error(`renderScalar: ชนิดไม่รองรับ: ${typeof v}`);
}

function renderInlineMap(obj) {
  const parts = Object.keys(obj).map((k) => `${k}: ${renderScalar(obj[k])}`);
  return `{${parts.join(', ')}}`;
}

function renderValue(v, indent) {
  const pad = ' '.repeat(indent);
  const lines = [];
  if (Array.isArray(v)) {
    for (const item of v) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        lines.push(`${pad}- ${renderInlineMap(item)}`);
      } else {
        lines.push(`${pad}- ${renderScalar(item)}`);
      }
    }
    return lines;
  }
  if (v !== null && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) {
      if (val === null || typeof val !== 'object') {
        lines.push(`${pad}${k}: ${renderScalar(val)}`);
      } else if (Array.isArray(val)) {
        if (val.length === 0) {
          lines.push(`${pad}${k}: []`);
        } else if (val.every((x) => x === null || typeof x !== 'object')) {
          const inline = val.map((x) => renderScalar(x)).join(', ');
          if (`${k}: [${inline}]`.length + indent <= 72) {
            lines.push(`${pad}${k}: [${inline}]`);
          } else {
            lines.push(`${pad}${k}:`);
            lines.push(...renderValue(val, indent + 2));
          }
        } else {
          lines.push(`${pad}${k}:`);
          lines.push(...renderValue(val, indent + 2));
        }
      } else {
        lines.push(`${pad}${k}:`);
        lines.push(...renderValue(val, indent + 2));
      }
    }
    return lines;
  }
  throw new Error(`renderValue: ชนิดไม่รองรับ: ${typeof v}`);
}

export function renderYaml(value) {
  return `${renderValue(value, 0).join('\n')}\n`;
}

// ─── schema v1 ──────────────────────────────────────────────────────────────

export const SCHEMA_VERSION = 1;

export const FRONTMATTER_KEYS = [
  'schema_version', 'app_id', 'endpoint', 'domain', 'route', 'middleware',
  'files', 'tests', 'test_files', 'test_binding', 'bruno',
  'source_digest', 'test_digest', 'bruno_digest',
  'extractor_version', 'extraction',
];

export const ROUTE_KEYS = ['name', 'declarations', 'handler', 'implicit_from'];
export const HANDLER_KEYS = ['kind', 'symbol', 'file', 'line'];
export const MIDDLEWARE_KEYS = ['global', 'declared', 'expanded', 'priority'];
export const EXTRACTION_KEYS = ['state', 'reasons', 'runtime_check'];

export const HANDLER_KINDS = ['controller', 'closure', 'convention'];
export const TEST_BINDING_STATES = ['mapped', 'absent', 'unresolved'];
export const BRUNO_STATES = ['absent', 'unresolved'];
export const EXTRACTION_STATES = ['resolved_static', 'unresolved'];
export const RUNTIME_CHECK_STATES = ['matched', 'mismatch', 'not_run'];

/** 18 body headings ตามลำดับ (มติ 5 — นับจริงจาก MD schema ของมติ) */
export const BODY_HEADINGS = [
  'ELI5', 'ELI10', 'ELI15', 'Expert',
  'Request and Response',
  'Sequence',
  'DB Access',
  'Flow',
  'Internal and External',
  'Reads and Writes',
  'Preconditions and Postconditions',
  'Rules',
  'Permissions and Side Effects',
  'Logging',
  'Failure Cases',
  'Test Cases',
  'Certification',
  'Evidence',
];

export const CERTIFICATION_HEADING = 'Certification';
export const EVIDENCE_HEADING = 'Evidence';

// zone 2 = ทุกอย่างก่อน Certification/Evidence — รวมหัวข้อ Flow และ DB Access ที่เพิ่ม 2026-10-01
// ต้องประกาศหลัง CERTIFICATION_HEADING/EVIDENCE_HEADING เพราะ const ที่อ้างถึงกัน
// ใช้กันข้างต้นใน module เดียวจะเจอ TDZ (ReferenceError) — เคยเกิดจริง 2026-10-01
export const ZONE2_HEADINGS = BODY_HEADINGS.filter(
  (h) => h !== CERTIFICATION_HEADING && h !== EVIDENCE_HEADING,
);

export const METHODS = ['ANY', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

export const CLAIM_ID_RE = /\bCLM-[A-Za-z0-9][A-Za-z0-9-]*\b/g;

// ─── DB Access (ข้อเท็จจริงการเข้าถึงฐานข้อมูล) ───────────────────────────────
//
// เจ้าของ "รูปแบบ" ของบล็อกนี้คือไฟล์นี้ (schema) — ไม่ใช่ gate และไม่ใช่ renderer
//   กติกาเชิงความหมาย (enum ของ resolution/operation, ความสัมพันธ์ expression↔reason)
//   อยู่ที่นี่ที่เดียวแล้ว — gate เรียก `validateDbResolution()` ของไฟล์นี้
//   ส่วน "รูปแบบ" ของ source anchor (คีย์ที่ต้องมี) อยู่ที่นี่ที่เดียว

export const DB_ACCESS_HEADING = 'DB Access';

// ─── ความหมายของ `resolution` (ความแน่นอนของชื่อตาราง/วัตถุ) ───────────────────
//
// `resolution` ตอบคำถามว่า "ชื่อที่ระบุไว้น่าเชื่อถือแค่ไหน" — ไม่ใช่ว่า operation เป็นอะไร
//   literal    = มีการอ้างอิงชื่อนั้นตรง ๆ ในโค้ดที่อ่านได้
//   inferred   = อนุมานชื่อนั้นจากหลักฐานที่อ่านได้ (ยังระบุชื่อได้ แต่ไม่ได้เห็นชื่อตรง ๆ)
//   unresolved = ยังระบุชื่อไม่ได้ → ห้ามตั้งชื่อไว้ใน field `table` (ต้องเป็น null)
//
// ความไม่แน่นอนที่เหลืออยู่ (เช่น operation/object_kind ที่ session driver เลือกตอน runtime)
// สื่อด้วย `expression` + `reason` ที่ระดับแถว
//   - `unresolved` → บังคับให้มีทั้งสองอย่าง (เพราะยังบอกไม่ได้ว่าเป็นชื่ออะไร)
//   - `inferred`   → บังคับให้มีทั้งสองอย่าง (ชื่อมาจากการอนุมาน → ต้องบอกว่าอนุมานจากอะไร
//     ไม่งั้นค่า "inferred" ก็ไม่ต่างจากการเดาที่ติดป้ายว่า "อนุมาน" และตรวจย้อนหลังไม่ได้)
//   - `literal`    → ไม่บังคับ (อ้างชื่อตรงแล้ว) แต่ถ้าใส่ต้องเป็นข้อความที่อธิบาย
//     ความไม่แน่นอนที่เหลือจริง ๆ ไม่ใช่ข้อความลอย ๆ
//
// (T14: กติกาเดิมของ astra คือ expression/reason บังคับเมื่อ resolution เป็น inferred/unresolved
//  ตั๋ว T13 ผ่อนกติกานี้ทั้งที่สเปกบอกมาอยู่แล้ว — รอบนี้คืนกลับให้ตรงสเปก)

export const DB_RESOLUTIONS = Object.freeze(['literal', 'inferred', 'unresolved']);

/** resolution ที่ยังระบุชื่อได้ → ต้องมี table */
export const DB_RESOLUTIONS_WITH_TABLE = Object.freeze(['literal', 'inferred']);

/**
 * resolution ที่ "ยังไม่แน่นอน" → ต้องมี `expression` + `reason` (บังคับ)
 *   inferred   = อนุมานชื่อมา → ต้องบอกว่าอนุมานจากอะไร
 *   unresolved = ยังระบุชื่อไม่ได้ → ต้องบอกว่ายังไม่รู้อะไร
 *   literal    = อ้างตรงแล้ว → ไม่อยู่ในชุดนี้ (ถ้ายังไม่รู้ operation/object_kind ค่อยใส่)
 */
export const DB_RESOLUTIONS_REQUIRING_EVIDENCE = Object.freeze(['inferred', 'unresolved']);

/** ความหมายของแต่ละค่า (เขียนไว้ให้คนอ่านแล้วเข้าใจ ไม่ต้องเดา) */
export const DB_RESOLUTION_MEANING = Object.freeze({
  literal: 'มีการอ้างอิงชื่อตาราง/วัตถุตรง ๆ ในโค้ดที่อ่านได้',
  inferred: 'อนุมานชื่อตาราง/วัตถุจากหลักฐานที่อ่านได้ (ยังระบุชื่อได้ แต่ไม่ได้เห็นชื่อตรง ๆ — ต้องมี expression + reason ระบุว่าอนุมานจากอะไร)',
  unresolved: 'ยังระบุชื่อตาราง/วัตถุไม่ได้ — ต้องใช้ table: null + expression + reason',
});

/**
 * ตรวจกติกาของ `resolution` ของแถว access หนึ่งแถว (เจ้าของกติกา = ไฟล์นี้)
 * @param {object} access แถวใน accesses
 * @param {string} id     DBA-ID ของแถวนั้น (ใช้ในข้อความ error)
 * @returns {string[]} ข้อความ error (ว่าง = ผ่าน)
 */
export function validateDbResolution(access, id) {
  const errors = [];
  if (!access || typeof access !== 'object' || Array.isArray(access)) return errors;
  const res = access.resolution;
  if (!DB_RESOLUTIONS.includes(res)) {
    errors.push(`${id}: resolution="${res}" ไม่อยู่ใน enum {literal, inferred, unresolved}`);
    return errors;
  }
  const hasTable = access.table !== null && access.table !== undefined && access.table !== '';
  if (res === 'unresolved') {
    if (hasTable) {
      errors.push(`${id}: resolution=unresolved แต่ยังตั้งชื่อตารางไว้ (table="${access.table}") — ยังระบุชื่อไม่ได้ต้องเป็น table: null`);
    }
  }
  // ความไม่แน่นอนที่เหลือต้องมีหลักฐานรองรับเสมอ (inferred + unresolved) — literal ไม่บังคับ
  if (DB_RESOLUTIONS_REQUIRING_EVIDENCE.includes(res)) {
    if (!access.expression) errors.push(`${id}: resolution=${res} ต้องมี expression`);
    if (!access.reason) errors.push(`${id}: resolution=${res} ต้องมี reason`);
  }
  if (DB_RESOLUTIONS_WITH_TABLE.includes(res) && !hasTable) {
    const shown = access.table === undefined || access.table === '' ? 'ไม่ได้ใส่' : 'null';
    const extra = res === 'literal' ? ' (ห้ามเดาชื่อแล้วนับว่า resolved)' : ` (${DB_RESOLUTION_MEANING[res]})`;
    errors.push(`${id}: resolution=${res} ต้องมี table — table=${shown} แต่ resolution=${res}${extra}`);
  }
  if (res === 'literal') {
    if (!access.claim) errors.push(`${id}: resolution=literal ต้องมี claim`);
    const src = access.sources ?? [];
    if (!Array.isArray(src) || src.length === 0) errors.push(`${id}: resolution=literal ต้องมี sources`);
  }
  return errors;
}

/**
 * source anchor = จุดอ้างอิงโค้ดจริงของสัญญา
 *   file            = path ที่ repo-relative
 *   line_start      = เลขบรรทัด 1-based inclusive
 *   line_end        = เลขบรรทัด 1-based inclusive
 *   excerpt_sha256  = sha256 ของ UTF-8 ช่วงบรรทัดหลัง normalize CRLF→LF และเติม LF ท้ายหนึ่งตัว
 * ทุกไฟล์ที่ anchor อ้างต้องอยู่ใน source manifest (frontmatter.files) ที่ hash จริง
 * (สเปก astra 2026-10-01 ข้อ 3 — "source anchor")
 */
export const SOURCE_ANCHOR_KEYS = ['file', 'line_start', 'line_end', 'excerpt_sha256'];

/** ตรวจ source anchor หนึ่งตัว → ต่อ error ลง errors[] */
export function validateSourceAnchor(anchor, label, errors) {
  if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor)) {
    errors.push(`${label}: source anchor ต้องเป็น map`);
    return;
  }
  const got = Object.keys(anchor);
  const missing = SOURCE_ANCHOR_KEYS.filter((k) => !got.includes(k));
  const extra = got.filter((k) => !SOURCE_ANCHOR_KEYS.includes(k));
  if (missing.length) errors.push(`${label}: source anchor ขาด keys ${missing.join(', ')}`);
  if (extra.length) errors.push(`${label}: source anchor มี keys เกิน ${extra.join(', ')}`);
  if (typeof anchor.file !== 'string' || anchor.file.length === 0) {
    errors.push(`${label}.file ต้องเป็น path ไม่ว่าง`);
  } else {
    const f = anchor.file;
    if (f.includes('\0') || f.startsWith('/') || f.startsWith('\\') || /^[A-Za-z]:/.test(f) || f.replace(/\\/g, '/').split('/').includes('..')) {
      errors.push(`${label}.file ต้องเป็น relative path ภายใน repo (ห้าม absolute หรือ ..): ${f}`);
    }
  }
  if (!Number.isInteger(anchor.line_start) || anchor.line_start < 1) {
    errors.push(`${label}.line_start ต้องเป็น int >= 1`);
  }
  if (!Number.isInteger(anchor.line_end) || anchor.line_end < (anchor.line_start ?? 1)) {
    errors.push(`${label}.line_end ต้องเป็น int >= line_start`);
  }
  if (!isSha256Digest(anchor.excerpt_sha256) || anchor.excerpt_sha256 === null) {
    errors.push(`${label}.excerpt_sha256 ต้องเป็น sha256:<hex64> (hash ของช่วงบรรทัดในไฟล์จริง)`);
  }
}

/**
 * อ่านบล็อก DB Access ของสัญญา
 * คืน {present, raw, fence, parsed, error, anchors:[{anchor, label}]}
 *   present=false → หัวข้อนี้เป็น prose/placeholder (ยังไม่ได้บันทึก DB facts) → ไม่ตรวจ
 */
export function parseDbAccessBlock(sectionText, parseYamlFn = parseYaml) {
  const raw = String(sectionText ?? '').trim();
  const empty = { present: false, raw, fence: null, parsed: null, error: null, anchors: [] };
  if (raw === '') return empty;
  const fence = /```ya?ml\s*\n([\s\S]*?)```/.exec(raw);
  if (!fence) return empty; // prose ไม่ใช่ structured block
  let parsed = null;
  try {
    parsed = parseYamlFn(fence[1]);
  } catch (e) {
    return { present: true, raw, fence: fence[1], parsed: null, error: e.message, anchors: [] };
  }
  const anchors = [];
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (Array.isArray(parsed.sources)) {
      parsed.sources.forEach((a, i) => anchors.push({ anchor: a, label: `DB Access.sources[${i}]` }));
    }
    const acc = parsed.accesses;
    if (acc && typeof acc === 'object' && !Array.isArray(acc)) {
      for (const [id, a] of Object.entries(acc)) {
        if (!a || typeof a !== 'object' || !Array.isArray(a.sources)) continue;
        a.sources.forEach((s, i) => anchors.push({ anchor: s, label: `DB Access.accesses.${id}.sources[${i}]` }));
      }
    }
  }
  return { present: true, raw, fence: fence[1], parsed, error: null, anchors };
}

/** ตรวจบล็อก DB Access ตาม schema → {errors, block, anchors} */
export function validateDbAccess(split) {
  const errors = [];
  const block = parseDbAccessBlock(split.sections?.get?.(DB_ACCESS_HEADING) ?? '');
  if (!block.present) return { errors, block, anchors: [] };
  if (block.error) {
    errors.push(`DB Access: YAML อ่านไม่ได้ — ${block.error}`);
    return { errors, block, anchors: [] };
  }
  for (const { anchor, label } of block.anchors) validateSourceAnchor(anchor, label, errors);
  const accesses = block.parsed?.accesses;
  if (accesses && typeof accesses === 'object' && !Array.isArray(accesses)) {
    for (const [id, access] of Object.entries(accesses)) {
      errors.push(...validateDbResolution(access, id));
    }
  }
  return { errors, block, anchors: block.anchors };
}

/**
 * ไฟล์ที่ zone 2 อ้างจริง (source anchor) — ใช้เป็น closure ของ source manifest
 * (Winston: "ขยายการรวบรวม dependency ของ extractor เดิมให้เก็บไฟล์ที่ cite และ hash จริง")
 * คืนรายการ path ที่ไม่ซ้ำ เรียงตามตัวอักษร
 */
export function collectCitedFiles(split) {
  const block = parseDbAccessBlock(split.sections?.get?.(DB_ACCESS_HEADING) ?? '');
  const files = new Set();
  for (const { anchor } of block.anchors) {
    if (anchor && typeof anchor === 'object' && typeof anchor.file === 'string' && anchor.file.length > 0) {
      files.add(anchor.file);
    }
  }
  return [...files].sort();
}

// ─── split zones ────────────────────────────────────────────────────────────

/**
 * แยก zone จาก MD ทั้งไฟล์ (รักษา byte ต้นฉบับใน slice)
 * คืน {zone1Text, yamlText, bodyText, h1, sections, zone2Text, certificationText, zone3Text}
 * sections: Map heading → text ของ section (รวมบรรทัด heading)
 * โยน error เมื่อโครงไม่ valid
 */
export function splitZones(mdText) {
  const text = String(mdText);
  if (!text.startsWith('---\n')) throw new Error('ไฟล์ต้องเริ่มด้วย "---" บรรทัดแรก');
  const lines = text.split('\n');
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === '---') { closeIdx = i; break; }
    if (lines[i].trim() === '') throw new Error('บรรทัดว่างในหมวด frontmatter ไม่อนุญาต');
  }
  if (closeIdx === -1) throw new Error('ไม่พบ "---" ปิด frontmatter');
  const zone1Text = `${lines.slice(0, closeIdx + 1).join('\n')}\n`;
  const yamlText = lines.slice(1, closeIdx).join('\n');
  const bodyText = lines.slice(closeIdx + 1).join('\n'); // คง bytes หลัง closing (รวม \n ท้าย)

  const bodyLines = bodyText.split('\n');
  const headingIdx = [];
  let h1 = null;
  for (let i = 0; i < bodyLines.length; i += 1) {
    const l = bodyLines[i];
    if (/^# /.test(l)) {
      if (h1 !== null) throw new Error('มี H1 มากกว่าหนึ่งใน body');
      h1 = { line: i, text: l };
    } else if (/^## /.test(l)) {
      headingIdx.push({ line: i, heading: l.slice(3).trim() });
    } else if (/^#{1,6} /.test(l)) {
      throw new Error(`heading level อื่นนอกจาก #/## ไม่อนุญาต: ${l}`);
    }
  }
  if (h1 === null) throw new Error('ไม่พบ H1 ใน body');

  const sections = new Map();
  for (let k = 0; k < headingIdx.length; k += 1) {
    // เนื้อของ section = หลังบรรทัด heading ไปจนถึง heading ถัดไป — template วาด <h2> เอง
    // ถ้า slice จาก start ที่เป็นบรรทัด heading ด้วย หัวข้อจะโผล่สองครั้งในหน้าเว็บ
    // (เคยเกิดจริง 2026-09-30: <h2>ELI10</h2> ตามด้วย <p>## ELI10</p>)
    const start = headingIdx[k].line + 1;
    const end = k + 1 < headingIdx.length ? headingIdx[k + 1].line : bodyLines.length;
    sections.set(headingIdx[k].heading, bodyLines.slice(start, end).join('\n'));
  }

  const hasAll = BODY_HEADINGS.every((h) => sections.has(h));
  if (!hasAll || headingIdx.length !== BODY_HEADINGS.length) {
    const missing = BODY_HEADINGS.filter((h) => !sections.has(h));
    const extra = [...sections.keys()].filter((h) => !BODY_HEADINGS.includes(h));
    throw new Error(`body heading ขาด/เกิน: missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)} found=${JSON.stringify([...sections.keys()])}`);
  }
  const orderOk = BODY_HEADINGS.every((h, idx) => headingIdx[idx].heading === h);
  if (!orderOk) throw new Error('body headings ไม่ตรงลำดับ schema');

  const certLine = headingIdx.find((x) => x.heading === CERTIFICATION_HEADING).line;
  const evidenceLine = headingIdx.find((x) => x.heading === EVIDENCE_HEADING).line;
  const zone2Text = bodyLines.slice(h1.line, certLine).join('\n');
  const zone3Text = bodyLines.slice(evidenceLine).join('\n');

  return {
    zone1Text, yamlText, bodyText, h1: h1.text,
    sections, zone2Text, zone3Text,
    certificationText: sections.get(CERTIFICATION_HEADING),
  };
}

// ─── Certification / Evidence structured blocks ─────────────────────────────

const FENCE_RE = /```yaml\n([\s\S]*?)```/g;

export function parseCertification(certificationSectionText) {
  const text = String(certificationSectionText ?? '');
  const blocks = [...text.matchAll(FENCE_RE)].map((m) => m[1]);
  if (blocks.length === 0) {
    return { state: 'none' };
  }
  if (blocks.length > 1) throw new Error('Certification อนุญาต structured block เดียวต่อ endpoint');
  const parsed = parseYaml(blocks[0]);
  return { state: 'present', value: parsed };
}

export function parseEvidence(evidenceSectionText) {
  const text = String(evidenceSectionText ?? '');
  const blocks = [...text.matchAll(FENCE_RE)].map((m) => m[1]);
  return blocks.map((b) => parseYaml(b));
}

export const CERTIFICATION_KEYS = [
  'zone', 'reviewed_commit', 'certified_against', 'meaning_digest', 'policy_digest', 'approval_ref',
];
export const APPROVAL_REF_KEYS = [
  'provider', 'repository_node_id', 'pr_id', 'review_id', 'author_node_id', 'payload_digest',
];
// approval.source: advisor-receipt (opt-in) — หลักฐานเป็นไฟล์ใน repo ใต้ docs/api/reviews/
export const ADVISOR_APPROVAL_REF_KEYS = [
  'provider', 'seat', 'receipt_path', 'receipt_sha256', 'outbox_path', 'outbox_sha256', 'payload_digest',
];
export const EVIDENCE_RECORD_KEYS = [
  'id', 'case_ids', 'scope', 'revision', 'environment', 'build_or_deployment_id', 'observed_at',
  'source_digest', 'meaning_digest', 'test_digest', 'bruno_digest', 'artifact', 'verdict', 'supersedes', 'approval_ref',
];
export const EVIDENCE_SCOPES = ['ci', 'deployment'];
export const EVIDENCE_VERDICTS = ['pass', 'fail'];

// ─── validation ─────────────────────────────────────────────────────────────

function isSha256Digest(v) {
  return v === null || (typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v));
}

function checkExactKeys(obj, keys, label, errors) {
  const got = Object.keys(obj ?? {});
  const want = keys;
  const missing = want.filter((k) => !got.includes(k));
  const extra = got.filter((k) => !want.includes(k));
  if (missing.length) errors.push(`${label}: ขาด keys ${missing.join(', ')}`);
  if (extra.length) errors.push(`${label}: มี keys เกิน ${extra.join(', ')}`);
  if (JSON.stringify(got.filter((k) => want.includes(k))) !== JSON.stringify(want.filter((k) => got.includes(k)))) {
    errors.push(`${label}: ลำดับ keys ไม่ตรง schema (deterministic regenerate บังคับลำดับ)`);
  }
}

function validateDeclaration(d, label, errors) {
  if (d === null || typeof d !== 'object' || Array.isArray(d)) {
    errors.push(`${label}: declaration ต้องเป็น {file, line}`);
    return;
  }
  if (typeof d.file !== 'string' || d.file.length === 0) errors.push(`${label}: declaration.file ต้องเป็น path ไม่ว่าง`);
  if (!Number.isInteger(d.line) || d.line < 1) errors.push(`${label}: declaration.line ต้องเป็น int >= 1`);
  const extra = Object.keys(d).filter((k) => !['file', 'line'].includes(k));
  if (extra.length) errors.push(`${label}: declaration มี keys เกิน ${extra.join(', ')}`);
}

export function validateFrontmatter(fm) {
  const errors = [];
  if (fm === null || typeof fm !== 'object' || Array.isArray(fm)) {
    return ['frontmatter ต้องเป็น map'];
  }
  checkExactKeys(fm, FRONTMATTER_KEYS, 'frontmatter', errors);

  if (fm.schema_version !== SCHEMA_VERSION) errors.push(`schema_version ต้องเป็น ${SCHEMA_VERSION}`);
  if (typeof fm.app_id !== 'string' || fm.app_id.length === 0) errors.push('app_id ต้องเป็น string ไม่ว่าง');

  if (typeof fm.endpoint !== 'string') {
    errors.push('endpoint ต้องเป็น string');
  } else {
    const m = /^([A-Z]+) (\/.*)$/s.exec(fm.endpoint);
    if (!m) errors.push(`endpoint รูปไม่ถูก (METHOD /path): ${fm.endpoint}`);
    else if (!METHODS.includes(m[1])) errors.push(`endpoint method ไม่อยู่ใน enum: ${m[1]}`);
  }

  if (fm.domain !== null && typeof fm.domain !== 'string') errors.push('domain ต้องเป็น string หรือ null');

  const route = fm.route;
  if (route === null || typeof route !== 'object' || Array.isArray(route)) {
    errors.push('route ต้องเป็น map');
  } else {
    checkExactKeys(route, ROUTE_KEYS, 'route', errors);
    if (route.name !== null && typeof route.name !== 'string') errors.push('route.name ต้องเป็น string หรือ null');
    if (!Array.isArray(route.declarations) || route.declarations.length === 0) {
      errors.push('route.declarations ต้องเป็น array ไม่ว่าง (มติ: source location ทุกข้อที่สกัดได้)');
    } else {
      route.declarations.forEach((d, i) => validateDeclaration(d, `route.declarations[${i}]`, errors));
    }
    const h = route.handler;
    if (h === null || typeof h !== 'object' || Array.isArray(h)) {
      errors.push('route.handler ต้องเป็น map');
    } else {
      checkExactKeys(h, HANDLER_KEYS, 'route.handler', errors);
      if (!HANDLER_KINDS.includes(h.kind)) errors.push(`route.handler.kind ต้องอยู่ ${HANDLER_KINDS.join('|')}`);
      if (typeof h.symbol !== 'string' || h.symbol.length === 0) errors.push('route.handler.symbol ต้องเป็น string ไม่ว่าง');
      if (typeof h.file !== 'string' || h.file.length === 0) errors.push('route.handler.file ต้องเป็น path');
      if (!Number.isInteger(h.line) || h.line < 1) errors.push('route.handler.line ต้องเป็น int >= 1');
      if (h.kind === 'convention') {
        // มติ 19 (แผน): convention = declarations อ้าง controller file:line
        const declFilesOk = route.declarations.every((d) => d && typeof d === 'object' && d.file && d.line);
        if (!declFilesOk) errors.push('route.handler.kind=convention ต้องมี declarations อ้าง controller file:line');
        if (!/^[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*$/.test(h.symbol)) {
          errors.push(`route.handler.symbol ของ convention ต้องเป็น <Controller>::<method>: ${h.symbol}`);
        }
      }
    }
    if (route.implicit_from !== null) {
      if (typeof route.implicit_from !== 'string' || !/^([A-Z]+) (\/.*)$/s.test(route.implicit_from)) {
        errors.push(`route.implicit_from ต้องเป็น endpoint string หรือ null: ${String(route.implicit_from)}`);
      }
    }
  }

  const mw = fm.middleware;
  if (mw === null || typeof mw !== 'object' || Array.isArray(mw)) {
    errors.push('middleware ต้องเป็น map');
  } else {
    checkExactKeys(mw, MIDDLEWARE_KEYS, 'middleware', errors);
    for (const k of MIDDLEWARE_KEYS) {
      if (!Array.isArray(mw[k])) errors.push(`middleware.${k} ต้องเป็น array`);
      else if (mw[k].some((x) => typeof x !== 'string')) errors.push(`middleware.${k} ต้องเป็น array ของ string`);
    }
  }

  if (!Array.isArray(fm.files) || fm.files.some((x) => typeof x !== 'string')) errors.push('files ต้องเป็น array ของ string');
  if (!Array.isArray(fm.tests) || fm.tests.some((x) => x === null || typeof x !== 'object' || typeof x.file !== 'string' || typeof x.id !== 'string')) {
    errors.push('tests ต้องเป็น array ของ {file, id}');
  }
  if (!Array.isArray(fm.test_files) || fm.test_files.some((x) => typeof x !== 'string')) errors.push('test_files ต้องเป็น array ของ string');

  if (!TEST_BINDING_STATES.includes(fm.test_binding)) errors.push(`test_binding ต้องอยู่ ${TEST_BINDING_STATES.join('|')}`);
  if (fm.test_binding === 'mapped' && (!Array.isArray(fm.tests) || fm.tests.length === 0)) {
    errors.push('test_binding=mapped แต่ tests ว่าง');
  }
  if (fm.test_binding === 'absent' && Array.isArray(fm.tests) && fm.tests.length > 0) {
    errors.push('test_binding=absent แต่ tests ไม่ว่าง');
  }
  if (typeof fm.bruno === 'string' && BRUNO_STATES.includes(fm.bruno)) {
    if (fm.bruno_digest !== null) errors.push(`bruno=${fm.bruno} ต้องมี bruno_digest: null`);
  } else if (typeof fm.bruno !== 'string' || fm.bruno.length === 0 || /['\"\\\s]/.test(fm.bruno)) {
    errors.push('bruno ต้องเป็น collection path หรือ absent|unresolved');
  }

  if (!isSha256Digest(fm.source_digest)) errors.push('source_digest ต้องเป็น sha256:<hex64> หรือ null');
  if (!isSha256Digest(fm.test_digest)) errors.push('test_digest ต้องเป็น sha256:<hex64> หรือ null');
  if (!isSha256Digest(fm.bruno_digest)) errors.push('bruno_digest ต้องเป็น sha256:<hex64> หรือ null');

  if (typeof fm.extractor_version !== 'string' || fm.extractor_version.length === 0) errors.push('extractor_version ต้องเป็น string ไม่ว่าง');

  const ex = fm.extraction;
  if (ex === null || typeof ex !== 'object' || Array.isArray(ex)) {
    errors.push('extraction ต้องเป็น map');
  } else {
    checkExactKeys(ex, EXTRACTION_KEYS, 'extraction', errors);
    if (!EXTRACTION_STATES.includes(ex.state)) errors.push(`extraction.state ต้องอยู่ ${EXTRACTION_STATES.join('|')}`);
    if (!RUNTIME_CHECK_STATES.includes(ex.runtime_check)) errors.push(`extraction.runtime_check ต้องอยู่ ${RUNTIME_CHECK_STATES.join('|')}`);
    if (!Array.isArray(ex.reasons)) errors.push('extraction.reasons ต้องเป็น array');
    else {
      if (ex.state === 'unresolved' && ex.reasons.length === 0) errors.push('extraction.state=unresolved ต้องมี reasons');
      if (ex.state === 'resolved_static' && ex.reasons.length > 0) errors.push('extraction.state=resolved_static ต้องไม่มี reasons');
      ex.reasons.forEach((r, i) => {
        if (r === null || typeof r !== 'object' || typeof r.code !== 'string' || typeof r.location !== 'string' || typeof r.detail !== 'string') {
          errors.push(`extraction.reasons[${i}] ต้องเป็น {code, location, detail}`);
        }
      });
    }
  }

  return errors;
}

/** ตรวจ body: H1 นำด้วย endpoint, 18 headings ครบ/ตามลำดับ (ผ่าน splitZones), ช่องว่างต้องมีเหตุผล */
export function validateBody(split, fm) {
  const errors = [];
  if (!split.h1.startsWith(`# ${fm.endpoint} `) && split.h1 !== `# ${fm.endpoint}`) {
    errors.push(`H1 ต้องขึ้นต้วด้วย "# ${fm.endpoint}"`);
  }
  for (const heading of BODY_HEADINGS) {
    if (heading === EVIDENCE_HEADING || heading === CERTIFICATION_HEADING) continue; // 'none'/ว่างแจ้งชัดได้
    const section = split.sections.get(heading) ?? '';
    // splitZones เก็บเนื้อ section โดยไม่รวมบรรทัดหัวข้อแล้ว จึงต้องตรวจทั้งก้อน
    // (เคย slice(1) ทิ้งบรรทัดแรกไว้ แต่บรรทัดแรกคือเนื้อจริงของหัวข้อแรกไปแล้ว)
    const content = section.trim();
    if (content === '') {
      errors.push(`## ${heading}: ห้ามว่าง (ใช้ "unresolved — เหตุผล" หรือ "not_applicable — เหตุผล")`);
      continue;
    }
    if (content === 'unresolved' || content === 'not_applicable') {
      errors.push(`## ${heading}: marker ต้องมีเหตุผลตามหลัง`);
    }
  }
  return errors;
}

/**
 * มติ 6: ทุก claim ที่ ELI5/10/15 อ้างต้องประกาศใน Expert (claim-ref ตรวจโดยเครื่องได้)
 * คืน {ok, errors, declared, refsByLevel}
 */
export function validateClaimRefs(split) {
  const errors = [];
  const declared = new Set();
  const expertText = split.sections.get('Expert') ?? '';
  for (const m of expertText.matchAll(CLAIM_ID_RE)) declared.add(m[0]);

  const refsByLevel = {};
  for (const level of ['ELI5', 'ELI10', 'ELI15']) {
    const section = split.sections.get(level) ?? '';
    // เช่นเดียวกับ validateBody: section ไม่รวมบรรทัดหัวข้อแล้ว ต้องนับ claim ทั้งก้อน
    const content = section.trim();
    const refs = [...content.matchAll(CLAIM_ID_RE)].map((m) => m[0]);
    refsByLevel[level] = refs;
    if (content.startsWith('unresolved')) continue; // stub ยังไม่เขียน
    for (const r of refs) {
      if (!declared.has(r)) errors.push(`${level}: อ้าง ${r} ที่ไม่ได้ประกาศใน Expert`);
    }
    if (refs.length === 0) {
      errors.push(`${level}: มีเนื้อหาแล้วแต่ไม่อ้าง claim ID (CLM-*) ของ Expert เลย`);
    }
  }
  return { ok: errors.length === 0, errors, declared: [...declared].sort(), refsByLevel };
}

function validateApprovalRef(ar, label, errors) {
  if (ar === null || typeof ar !== 'object' || Array.isArray(ar)) {
    errors.push(`${label} ต้องเป็น map`);
    return;
  }
  if (ar.provider === 'advisor-receipt') {
    checkExactKeys(ar, ADVISOR_APPROVAL_REF_KEYS, label, errors);
    if (typeof ar.seat !== 'string' || !/^[a-z0-9-]+:\S+$/.test(ar.seat)) errors.push(`${label}.seat ต้องเป็น <lane>:<effective_identity>`);
    for (const k of ['receipt_path', 'outbox_path']) {
      if (typeof ar[k] !== 'string' || !ar[k].startsWith('docs/api/reviews/') || ar[k].split('/').includes('..')) errors.push(`${label}.${k} ต้องอยู่ใต้ docs/api/reviews/`);
    }
    for (const k of ['receipt_sha256', 'outbox_sha256', 'payload_digest']) {
      if (!isSha256Digest(ar[k]) || ar[k] === null) errors.push(`${label}.${k} ต้องเป็น sha256 digest`);
    }
    return;
  }
  checkExactKeys(ar, APPROVAL_REF_KEYS, label, errors);
  if (ar.provider !== 'github') errors.push(`${label}.provider ต้องเป็น github (แผนข้อ 13)`);
  if (typeof ar.repository_node_id !== 'string' || ar.repository_node_id.length === 0) errors.push(`${label}.repository_node_id ต้องเป็น node_id ถาวร`);
  if (!Number.isInteger(ar.pr_id) || ar.pr_id < 1) errors.push(`${label}.pr_id ต้องเป็น int >= 1`);
  if (!Number.isInteger(ar.review_id) || ar.review_id < 1) errors.push(`${label}.review_id ต้องเป็น int >= 1`);
  if (typeof ar.author_node_id !== 'string' || !ar.author_node_id.startsWith('U_')) errors.push(`${label}.author_node_id ต้องเป็น GitHub user node_id (U_...)`);
  if (!isSha256Digest(ar.payload_digest) || ar.payload_digest === null) errors.push(`${label}.payload_digest ต้องเป็น sha256 digest`);
}

/** ตรวจโครง Certification/Evidence structured blocks */
export function validateCertificationAndEvidence(split) {
  const errors = [];
  let cert = { state: 'none' };
  try {
    cert = parseCertification(split.certificationText);
  } catch (e) {
    errors.push(`Certification parse ไม่ได้: ${e.message}`);
  }
  if (cert.state === 'present') {
    const v = cert.value;
    checkExactKeys(v, CERTIFICATION_KEYS, 'Certification', errors);
    if (v.zone !== 2) errors.push('Certification.zone ต้องเป็น 2 (ซองของ zone 2 เท่านั้น)');
    if (typeof v.reviewed_commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(v.reviewed_commit)) errors.push('Certification.reviewed_commit ต้องเป็น git sha');
    if (!isSha256Digest(v.certified_against) || v.certified_against === null) errors.push('Certification.certified_against ต้องเป็น sha256 digest');
    if (!isSha256Digest(v.meaning_digest) || v.meaning_digest === null) errors.push('Certification.meaning_digest ต้องเป็น sha256 digest');
    if (!isSha256Digest(v.policy_digest) || v.policy_digest === null) errors.push('Certification.policy_digest ต้องเป็น sha256 digest');
    validateApprovalRef(v.approval_ref, 'Certification.approval_ref', errors);
  }
  let records = [];
  try {
    records = parseEvidence(split.sections.get(EVIDENCE_HEADING) ?? '');
  } catch (e) {
    errors.push(`Evidence parse ไม่ได้: ${e.message}`);
  }
  const seenIds = new Set();
  records.forEach((r, i) => {
    const label = `Evidence[${i}]`;
    const missing = EVIDENCE_RECORD_KEYS.filter((k) => !(k in r));
    if (missing.length) errors.push(`${label}: ขาด keys ${missing.join(', ')}`);
    if (r.scope !== undefined && !EVIDENCE_SCOPES.includes(r.scope)) errors.push(`${label}.scope ต้องอยู่ ${EVIDENCE_SCOPES.join('|')}`);
    if (r.verdict !== undefined && !EVIDENCE_VERDICTS.includes(r.verdict)) errors.push(`${label}.verdict ต้องอยู่ ${EVIDENCE_VERDICTS.join('|')}`);
    if (r.id !== undefined) {
      if (!/^[A-Za-z0-9_-]+$/.test(r.id)) errors.push(`${label}.id รูปไม่ถูก`);
      else if (seenIds.has(r.id)) errors.push(`${label}.id ซ้ำ (${r.id})`);
      seenIds.add(r.id);
    }
    if (r.policy_digest !== undefined && (!isSha256Digest(r.policy_digest) || r.policy_digest === null)) errors.push(`${label}.policy_digest ต้องเป็น sha256 digest`);
    if (r.artifact !== undefined && r.artifact !== null) {
      if (typeof r.artifact !== 'object' || Array.isArray(r.artifact) || typeof r.artifact.uri !== 'string' || r.artifact.uri.length === 0 || typeof r.artifact.sha256 !== 'string' || !r.artifact.sha256.startsWith('sha256:')) {
        errors.push(`${label}.artifact ต้องเป็น map ที่มี uri และ sha256`);
      }
    }
    if (r.approval_ref !== undefined && r.approval_ref !== null) {
      validateApprovalRef(r.approval_ref, `${label}.approval_ref`, errors);
    }
  });
  return { errors, cert, evidence: records };
}

// ─── parse + render ทั้งไฟล์ ────────────────────────────────────────────────

export function parseContract(text) {
  const split = splitZones(text);
  let frontmatter;
  try {
    frontmatter = parseYaml(split.yamlText);
  } catch (e) {
    throw new Error(`frontmatter parse ไม่ได้: ${e.message}`);
  }
  return { ...split, frontmatter };
}

export function validateContract(text) {
  const errors = [];
  let parsed = null;
  try {
    parsed = parseContract(text);
  } catch (e) {
    return { ok: false, errors: [e.message], parsed: null };
  }
  errors.push(...validateFrontmatter(parsed.frontmatter));
  if (errors.length === 0) errors.push(...validateBody(parsed, parsed.frontmatter));
  errors.push(...validateClaimRefs(parsed).errors);
  errors.push(...validateCertificationAndEvidence(parsed).errors);
  errors.push(...validateDbAccess(parsed).errors);
  return { ok: errors.length === 0, errors, parsed };
}

/** render zone 1 จาก frontmatter object → "---\n<yaml>---\n" (deterministic) */
export function renderZone1(frontmatter) {
  const errs = [];
  // ไม่ตรวจเต็มที่นี่ — ให้ caller เรียก validateFrontmatter ก่อน; แต่กัน schema_version ผิดเสมอ
  if (frontmatter.schema_version !== SCHEMA_VERSION) errs.push('schema_version');
  if (errs.length) throw new Error(`renderZone1: frontmatter ไม่ valid: ${errs.join(', ')}`);
  return `---\n${renderYaml(frontmatter)}---\n`;
}

/** stub body สำหรับ endpoint ใหม่ — ทุกช่องระบุเหตุผล, Certification/Evidence = none */
export function buildStubBody(endpoint, shortName = '') {
  const title = `# ${endpoint}${shortName ? ` — ${shortName}` : ''}`;
  const s = (reason) => `unresolved — ${reason}\n`;
  const parts = [
    title, '',
    '## ELI5', s('ยังไม่ได้เขียน projection ระดับนี้ (ต้องอ้าง claim ID CLM-* จาก Expert เท่านั้น)'),
    '## ELI10', s('ยังไม่ได้เขียน projection ระดับนี้ (ต้องอ้าง claim ID CLM-* จาก Expert เท่านั้น)'),
    '## ELI15', s('ยังไม่ได้เขียน projection ระดับนี้ (ต้องอ้าง claim ID CLM-* จาก Expert เท่านั้น)'),
    '## Expert', s('ยังไม่ได้ประกาศ authoritative claims (CLM-*) พร้อม source references'),
    '## Request and Response', s('ยังไม่ได้สกัดรูป request/response จาก source'),
    '## Sequence', s('ยังไม่ได้สกัดลำดับการเรียกจาก source'),
    '## DB Access', s('ยังไม่ได้บันทึกการเข้าถึงฐานข้อมูลจาก source'),
    '## Flow', s('ยังไม่ได้เขียน flowchart จาก source'),
    '## Internal and External', s('ยังไม่ได้สกัด dependency ภายใน/ภายนอกจาก source'),
    '## Reads and Writes', s('ยังไม่ได้สกัดการอ่าน/เขียนข้อมูลจาก source'),
    '## Preconditions and Postconditions', s('ยังไม่ได้สกัดเงื่อนไขก่อน/หลังจาก source'),
    '## Rules', s('ยังไม่ได้สกัดกฎทางธุรกิจจาก source'),
    '## Permissions and Side Effects', s('ยังไม่ได้สกัดสิทธิ์/ผลข้างเคียงจาก source'),
    '## Logging', s('ยังไม่ได้ตรวจว่า source บันทึกอะไรจริง (ไม่รู้ ≠ ไม่บันทึก)'),
    '## Failure Cases', s('ยังไม่ได้สกัดกรณีล้มเหลวจาก source'),
    '## Test Cases', s('ยังไม่ได้กำหนด case ที่ต้องตรวจ (required_for: ci|deployment)'),
    '## Certification', 'none\n',
    '## Evidence', 'none\n',
  ];
  return parts.join('\n');
}
