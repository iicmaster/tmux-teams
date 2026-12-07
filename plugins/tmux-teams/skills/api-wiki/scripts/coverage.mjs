#!/usr/bin/env node
// coverage.mjs — เครื่องนับความครบของ zone 2 ของสัญญา MD ทุกไฟล์ (Node stdlib ล้วน)
//
// หน้าที่: ไม่ใช่ validator และไม่ใช่ gate — เป็นมาตรวังที่ "ไม่เชื่อใคร"
//   นับหัวข้อ zone 2 ทั้ง 16 หัวข้อ (ELI5 .. Test Cases) ของทุกไฟล์ใน docs/api/contracts/
//   แล้วบอกว่าหัวข้อไหน "ยังไม่ครบ" โดยตัดสินจากข้อความในไฟล์เอง ไม่ใช่จากที่ใครอ้าง
//
// ── กติกาตัดสิน (ทั้งหมด implement อยู่ใน classifySection; ทุกข้อมี test ยืนยัน) ──
// หัวข้อ "ยังไม่ครบ" (filled=false) เมื่อเป็นอย่างใดอย่างหนึ่ง:
//   absent             — ไม่มีหัวข้อนั้นในไฟล์เลย
//   duplicate_heading  — มีหัวข้อซ้ำ (อ่านได้หลายความหมาย = ยังนับไม่ได้ว่าเขียนแล้ว)
//   empty              — มีหัวข้อแต่เนื้อหาว่าง (schema ก็ผิด: validateBody ที่ contract-schema.mjs:529)
//   placeholder        — เนื้อหาขึ้นต้นด้วย marker (unresolved / not_applicable) ที่ "ไม่มีเหตุผลรองรับ"
//   inline_marker      — มีคำว่า unresolved/not_applicable โผล่กลางประโยคโดยไม่มีเหตุผลรองรับของบรรทัดนั้น
// หัวข้อ "ครบ" (filled=true) เมื่อเป็นอย่างใดอย่างหนึ่ง:
//   content            — เนื้อหาจริง ไม่มี marker
//   justified_gap      — marker + เหตุผลที่ "เป็นข้อเท็จจริงเกี่ยวกับ endpoint" (ไม่ใช่คำอ้างว่ายังไม่ได้ทำ)
//                        ตามกติกาของผู้เรียก: marker ที่มีเหตุผลรองรับแล้ว = ไม่นับว่า "ยังไม่ครบ"
//                        แต่เครื่องจะไม่นับมันรวมกับ content ในตัวเลข content_filled และจะรายงานแยกเสมอ
//
// ── กรณีขอบของ "เนื้อหา" (scanSectionLines) ────────────────────────────────────────
//   code fence        — นับเป็นเนื้อหา (หัวข้อที่ตอบเป็น JSON/ตัวอย่าง ถือว่ามีคำตอบ) แต่ไม่สแกน marker
//                       ข้างใน เพราะ `## ` และ `unresolved` ใน fence คือการ "อ้างตัวอย่าง" ไม่ใช่คำอ้างของหัวข้อนั้น
//   HTML comment      — ไม่นับทั้งเป็นเนื้อหาและไม่ถูกสแกน (ไม่ได้อ้างอะไร) กันการซ่อน marker ไว้ในคอมเมนต์
//
// ── เหตุผลที่ "ไม่รองรับ" (EXCUSE_RE) ────────────────────────────────────────────
// เหตุผลที่บอกว่า "ยังไม่ได้เขียน/ยังไม่ได้สกัด/ยังไม่กำหนด" เป็นคำอ้างเรื่องกระบวนการ ไม่ใช่ข้อเท็จจริง
// เกี่ยวกับ endpoint จึงไม่ผ่าน — นี่คือเหตุผลที่ buildStubBody (contract-schema.mjs:647-660) เขียนกำกับ
// stub ทุกไฟล์: ถ้าเครื่องรับคำอ้างพวกนี้เป็น "เหตุผล" ตัวเลขความครบจะขึ้น 100% ทั้งที่ยังไม่มีอะไรถูกเขียน
//
// ── ขอบเขตการไม่ซ้ำกับ schema (SKILL.md:11 "ห้ามสร้าง parser/schema ชุดที่สอง") ──────
// ไฟล์นี้ import จาก api-contract ได้เฉพาะ "ค่าคงที่" รายการหัวข้อ (ZONE2_HEADINGS) เพื่อไม่ให้มี
// รายการหัวข้อสองชุดที่ drift เงียบๆ ได้ (เคยเกิดจริง 2026-10-01: renderer ทิ้งหัวข้อใหม่เงียบๆ เพราะวนรายการเก่า)
// ส่วนที่ import ไม่ได้คือ splitZones/parseContract ของ contract-schema.mjs:284 เพราะมันโยน error
// ทันทีเมื่อหัวข้อขาด ซึ่งทำให้วัด "หัวข้อที่ยังไม่ครบ" ของไฟล์ที่ยังไม่ครบไม่ได้
// tests/coverage.test.mjs ยืนยันด้วย deepEqual กับ ZONE2_HEADINGS ของ contract-schema.mjs เสมอ
// ส่วน probeZone1 เป็น "presence probe" แบบแคบ ไม่ validate YAML และไม่แทน validateFrontmatter
// (contract-schema.mjs:405) — ตอบแค่ว่าข้อมูล zone 1 อยู่ตรงนั้นจริงไหม
//
// ── ข้อห้าม ───────────────────────────────────────────────────────────────────
// เครื่องนี้ไม่ออก certification และไม่ออก evidence: ไม่มีฟิลด์สถานะการรับรองในผลลัพธ์เลย
// ตัวเลขที่พิมพ์คือ "เขียนไว้แล้ว/ยังไม่เขียน" เท่านั้น ไม่ใช่ "ถูกต้อง/ถูกรับรอง"
//
// exit: 0 = พิมพ์รายงานสำเร็จ (ความครบต่ำไม่ทำให้ exit ไม่ 0 — นี่คือมาตร ไม่ใช่ gate)
//       2 = operational error (ไม่พบโฟลเดอร์ contracts / อาร์กิวเมนต์ผิด / อ่านไฟล์ไม่ได้ทั้งหมด)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZONE2_HEADINGS } from '../../api-contract/lib/contract-schema.mjs';
import { assertContainedPath, listContractFiles as listContainedContracts } from '../../api-contract/lib/repo-config.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.dirname(SCRIPT_DIR);
const DEFAULT_REPO_ROOT = process.cwd();
const CONTRACTS_DIR_REL = ['docs', 'api', 'contracts'];

/**
 * หัวข้อ zone 2 มาจาก shared schema (ZONE2_HEADINGS ของ contract-schema.mjs — รวม DB Access
 * และ Flow ที่เพิ่ม 2026-10-01) จุดเดียวที่เป็นเจ้าของ → ไม่มีรายการชุดที่สองที่ drift เงียบๆ ได้
 * (tests/coverage.test.mjs ยัง pin ด้วย deepEqual กับ ZONE2_HEADINGS ตัวจริงอยู่)
 */
export const ZONE2_SECTIONS = Object.freeze([...ZONE2_HEADINGS]);

/** marker ตามไวยากรณ์เดียวกับ validateBody ของ contract-schema.mjs:530,533 */
export const MARKER_WORDS = Object.freeze(['unresolved', 'not_applicable', 'not applicable']);

/** เหตุผลที่เป็นคำอ้างเรื่องกระบวนการ ("ยังไม่ได้ทำ") = ไม่ใช่เหตุผลรองรับที่ยอมรับได้ */
export const EXCUSE_RE =
  /^\s*(?:ยัง\s*ไม่|ยังไม่|not\s+yet|not\s+(?:done|written|extracted|specified|determined|known)|todo|tbd|to\s+be\s+(?:written|determined|added|done)|pending|ไม่ทราบ|ไม่\s*รู้)/i;

/** ป้ายเหตุผลที่ทำให้หัวข้อนับว่า "ยังไม่ครบ" — ครบทุกตัวตามคอมเมนต์หัวไฟล์ */
export const UNFILLED_STATES = Object.freeze([
  'absent', 'duplicate_heading', 'empty', 'placeholder', 'inline_marker',
]);

/** คีย์ของ zone 1 ที่ต้องมีและห้ามว่าง (คัดจาก FRONTMATTER_KEYS ของ contract-schema.mjs:233
 *  เฉพาะตัวที่เป็นผลการสกัดจาก source และ validateFrontmatter บังคับอยู่แล้ว:
 *  app_id/endpoint = contract-schema.mjs:413,415 · route.declarations = :431 · source_digest · extraction.state) */
export const ZONE1_REQUIRED = Object.freeze([
  'app_id',
  'endpoint',
  'source_digest',
  'route.declarations',
  'extraction.state',
]);

// ---- การแยกส่วนไฟล์ MD (ทนทานต่อไฟล์เสีย — เครื่องนับต้องรายงาน ไม่ใช่ throw) ---------------

/** คืน {ok, yamlText, bodyText, reason} — frontmatter ต้องขึ้นบรรทัดแรกด้วย `---` */
export function splitFrontmatter(text) {
  const t = String(text);
  if (!t.startsWith('---\n')) return { ok: false, yamlText: null, bodyText: t, reason: 'ไม่ขึ้นต้นด้วย --- บรรทัดแรก' };
  const lines = t.split('\n');
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === '---') { close = i; break; }
  }
  if (close === -1) return { ok: false, yamlText: null, bodyText: '', reason: 'ไม่พบ --- ปิด frontmatter' };
  return {
    ok: true,
    yamlText: lines.slice(1, close).join('\n'),
    bodyText: lines.slice(close + 1).join('\n'),
    reason: null,
  };
}

/**
 * แยกหัวข้อ `## ` → เนื้อหา (ไม่รวมบรรทัดหัวข้อ) — ข้ามหัวข้อที่อยู่ใน code fence
 * คืน Map heading → {text, occurrences, lines} (lines = เลขบรรทัด 1-based ในไฟล์จริง เพื่อให้ชี้ได้)
 */
export function splitSections(bodyText, firstLineNo = 1) {
  const lines = String(bodyText).split('\n');
  const marks = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) { inFence = !inFence; continue; }
    if (!inFence && /^##\s+/.test(lines[i])) {
      marks.push({ idx: i, heading: lines[i].replace(/^##\s+/, '').trim() });
    }
  }
  const sections = new Map();
  for (let k = 0; k < marks.length; k += 1) {
    const start = marks[k].idx;
    const end = k + 1 < marks.length ? marks[k + 1].idx : lines.length;
    const existing = sections.get(marks[k].heading);
    const entry = {
      text: lines.slice(start + 1, end).join('\n'),
      occurrences: existing ? existing.occurrences + 1 : 1,
      lines: firstLineNo + 1 + start, // +1 = บรรทัด heading
    };
    if (existing) existing.occurrences += 1;
    else sections.set(marks[k].heading, entry);
  }
  return sections;
}

// ---- การตัดสินหัวข้อหนึ่งหัวข้อ --------------------------------------------------

const stripListBullet = (line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*)+/, '').trim();

/** ตัด comment ท้ายบรรทัดแบบเคารพคำพูด — ใช้กับค่า scalar ใน frontmatter */
const stripInlineComment = (v) => {
  const s = String(v ?? '').trim();
  if (s === '') return '';
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0];
    const end = s.indexOf(q, 1);
    return end > 0 ? s.slice(1, end) : s.slice(1);
  }
  return s.replace(/\s+#.*$/, '').trim();
};

const isMarkerWord = (word) => MARKER_WORDS.includes(word.toLowerCase());

/** ตัดคำที่อยู่กลางประโยค: ใช้ word boundary ทั้งสองข้าง + ตัวคั่นคำแบบ JS */
function findInlineMarkers(text) {
  const hits = [];
  for (const word of MARKER_WORDS) {
    const isPhrase = word.includes(' ');
    const re = isPhrase
      ? new RegExp(`(?<![\\p{L}\\p{N}_])${word.replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}_])`, 'giu')
      : new RegExp(`(?<![\\p{L}\\p{N}_])${word}(?![\\p{L}\\p{N}_])`, 'giu');
    for (const m of String(text).matchAll(re)) {
      hits.push({ word: m[0], at: m.index });
    }
  }
  return hits;
}

/**
 * แยกบรรทัดของ section เป็น 2 ชุด — เพราะ "มีเนื้อหา" กับ "เป็นข้อความที่อ้างสถานะ" ไม่ใช่เรื่องเดียวกัน
 *   content — บรรทัดที่นับว่าหัวข้อนี้มีคำตอบ (รวมบรรทัดใน code fence เช่นตัวอย่าง JSON ของ request/response)
 *   prose   — บรรทัดที่ไปหา marker ได้ (ไม่รวมบรรทัดใน fence เพราะเป็นการ "อ้าง" ตัวอย่าง ไม่ใช่คำอ้างของหัวข้อนี้)
 * HTML comment ไม่นับทั้งสองชุด (ไม่ได้อ้างอะไร) และเส้นกั่น/บรรทัดว่างไม่นับเช่นกัน
 */
export function scanSectionLines(text) {
  const content = [];
  const prose = [];
  let inFence = false;
  let inComment = false;
  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue;
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes('-->')) inComment = true;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) continue;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      content.push(line);
      continue;
    }
    content.push(line);
    if (!inFence) prose.push(line);
  }
  return { content, prose };
}

/**
 * ตัดสินหัวข้อเดียว → {state, filled, marker, reason_text, excused, evidence}
 * ดู contract ในคอมเมนต์หัวไฟล์
 */
export function classifySection(entry) {
  if (entry === null) {
    return { state: 'absent', filled: false, marker: null, reason_text: null, excused: false, evidence: null };
  }
  if (entry.occurrences > 1) {
    return {
      state: 'duplicate_heading', filled: false, marker: null, reason_text: null, excused: false,
      evidence: `พบหัวข้อซ้ำ ${entry.occurrences} ครั้ง (บรรทัด ${entry.lines})`,
    };
  }
  const { content, prose } = scanSectionLines(entry.text ?? '');

  if (content.length === 0) {
    return {
      state: 'empty', filled: false, marker: null, reason_text: null, excused: false,
      evidence: entry.lines ? `บรรทัด ${entry.lines}` : null,
    };
  }

  // 1) marker ที่ขึ้นต้น section / ขึ้นต้นบรรทัด (หลังถอด bullet)
  const leading = prose
    .map((l) => stripListBullet(l))
    .map((l) => {
      const head = (l.split(/[\s,;:()\[\]{}]/)[0] ?? '').toLowerCase();
      const word = MARKER_WORDS.find((w) => head === w || head === w.replace(/ /g, ''));
      if (!word) return null;
      const after = l.slice(l.toLowerCase().indexOf(word.split(' ')[0]) + word.length).replace(/^\s*[—–\-:|,(\[]\s*/, '').trim();
      return { line: l, word, after };
    })
    .filter(Boolean);

  if (leading.length > 0) {
    const first = leading[0];
    const excused = EXCUSE_RE.test(first.after);
    const hasReason = first.after !== '';
    if (hasReason && !excused) {
      return {
        state: 'justified_gap', filled: true, marker: first.word, reason_text: first.after,
        excused: false, evidence: entry.lines ? `บรรทัด ${entry.lines}` : null,
      };
    }
    return {
      state: 'placeholder', filled: false, marker: first.word,
      reason_text: hasReason ? first.after : null, excused,
      evidence: `บรรทัด ${entry.lines}: ${hasReason ? `"${first.after}" ${excused ? '(เป็นคำอ้างว่ายังไม่ได้ทำ)' : '(ไม่มีเหตุผลรองรับ)'}` : '(ไม่มีเหตุผลรองรับ)'}`,
    };
  }

  // 2) marker ที่โผล่กลางประโยค — ต้องมีเหตุผลรองรับของบรรทัดนั้นเอง
  for (const raw of prose) {
    const line = stripListBullet(raw);
    for (const hit of findInlineMarkers(line)) {
      const after = line.slice(hit.at + hit.word.length).replace(/^\s*[—–\-:|,(\[]\s*/, '').trim();
      if (after !== '' && !EXCUSE_RE.test(after)) continue; // มีเหตุผลรองรับแล้ว
      return {
        state: 'inline_marker', filled: false, marker: hit.word, reason_text: after || null,
        excused: after === '' || EXCUSE_RE.test(after),
        evidence: `"${line.slice(0, 90)}"`,
      };
    }
  }

  return {
    state: 'content', filled: true, marker: null, reason_text: null, excused: false,
    evidence: entry.lines ? `บรรทัด ${entry.lines}` : null,
  };
}

// ---- zone 1 presence probe -------------------------------------------------------

/**
 * ตรวจว่าข้อมูล zone 1 ที่จำเป็นอยู่จริงไหม — เป็น presence probe แบบแคบ ไม่ validate YAML
 * (ห้ามแทน validateFrontmatter ของ contract-schema.mjs:405) และไม่ parse ค่าแบบเต็ม
 * คืน {ok, missing: [...ZONE1_REQUIRED]} — ok=false เมื่อ yamlText เป็น null
 */
export function probeZone1(yamlText) {
  if (yamlText === null || yamlText === undefined) return { ok: false, missing: [...ZONE1_REQUIRED] };
  const top = new Map();
  const blocks = new Map();
  let curTop = null;
  let curChild = null;
  for (const raw of String(yamlText).split('\n')) {
    if (raw.trim() === '') continue;
    const indent = raw.length - raw.trimStart().length;
    const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(raw.trim());
    if (indent === 0 && m) {
      curTop = m[1];
      curChild = null;
      top.set(curTop, m[2]);
      if (!blocks.has(curTop)) blocks.set(curTop, new Map());
      continue;
    }
    if (curTop && indent > 0 && m) {
      curChild = m[1];
      if (!blocks.get(curTop).has(curChild)) blocks.get(curTop).set(curChild, []);
      blocks.get(curTop).get(curChild).push({ value: m[2], items: 0 });
      continue;
    }
    if (curTop && curChild && indent > 0 && /^\s*-\s/.test(raw)) {
      const arr = blocks.get(curTop).get(curChild);
      if (arr.length > 0) arr[arr.length - 1].items += 1;
    }
  }
  const hasScalar = (key) => {
    const v = stripInlineComment(top.get(key));
    return v !== '' && v !== 'null' && v !== '~';
  };
  const hasListItems = (parent, child) => {
    const arr = blocks.get(parent)?.get(child);
    return Array.isArray(arr) && arr.some((e) => e.items > 0 || stripInlineComment(e.value) !== '');
  };
  const present = {
    app_id: hasScalar('app_id'),
    endpoint: hasScalar('endpoint'),
    source_digest: hasScalar('source_digest'),
    'route.declarations': hasListItems('route', 'declarations'),
    'extraction.state': hasScalar2(blocks, 'extraction', 'state'),
  };
  return { ok: true, missing: ZONE1_REQUIRED.filter((k) => present[k] !== true) };
}

function hasScalar2(blocks, parent, child) {
  const arr = blocks.get(parent)?.get(child);
  if (!Array.isArray(arr) || arr.length === 0) return false;
  const v = stripInlineComment(arr[arr.length - 1].value);
  return v !== '' && v !== 'null' && v !== '~';
}

/** ตัดสินหัวข้อเดียว → {rel, sections: {heading: verdict}, filled, zone1} */
export function measureContract(rel, text) {
  const fm = splitFrontmatter(text);
  const zone1 = probeZone1(fm.yamlText ?? null);
  const sections = splitSections(fm.bodyText);
  const verdicts = {};
  for (const heading of ZONE2_SECTIONS) {
    verdicts[heading] = classifySection(sections.has(heading) ? sections.get(heading) : null);
  }
  const filledCount = ZONE2_SECTIONS.filter((h) => verdicts[h].filled).length;
  return {
    rel,
    frontmatter_error: fm.ok ? null : fm.reason,
    verdicts,
    filled: filledCount === ZONE2_SECTIONS.length,
    filled_count: filledCount,
    zone1,
  };
}

/**
 * นับทั้ง repo → รายงานหนึ่งบรรทัด
 * includePerContract=false ค่าเริ่ม (JSON บรรทัดเดียวตามที่ผู้เรียกขอ)
 */
export function buildCoverage({ repoRoot = DEFAULT_REPO_ROOT, contractsDir: contractsDirOpt = null, includePerContract = false } = {}) {
  const root = path.resolve(repoRoot);
  const candidate = contractsDirOpt
    ? path.resolve(root, contractsDirOpt)
    : path.join(root, ...CONTRACTS_DIR_REL);
  let contractsDir;
  let files;
  try {
    contractsDir = assertContainedPath(root, candidate, '--contracts-dir');
    if (!fs.existsSync(contractsDir) || !fs.statSync(contractsDir).isDirectory()) {
      throw new Error(`ไม่พบโฟลเดอร์ contracts: ${contractsDir}`);
    }
    files = listContainedContracts(root, contractsDirOpt);
  } catch (err) {
    err.operational = true;
    throw err;
  }

  const perSection = {};
  for (const h of ZONE2_SECTIONS) {
    perSection[h] = { total: 0, filled: 0, content: 0, justified_gap: 0, absent: 0, duplicate_heading: 0, empty: 0, placeholder: 0, inline_marker: 0 };
  }
  const contractsMissingZone1 = [];
  const unreadable = [];
  const perContract = {};
  let sectionsFilled = 0;
  let contentFilled = 0;
  let justifiedGaps = 0;
  let contractsFilled = 0;

  for (const f of files) {
    let text;
    try {
      text = fs.readFileSync(f.abs, 'utf8');
    } catch (err) {
      unreadable.push({ contract: f.rel, reason: err.message });
      for (const h of ZONE2_SECTIONS) perSection[h].absent += 1;
      contractsMissingZone1.push({ contract: f.rel, reasons: ['อ่านไฟล์ไม่ได้'] });
      continue;
    }
    const m = measureContract(f.rel, text);
    for (const h of ZONE2_SECTIONS) {
      const v = m.verdicts[h];
      perSection[h].total += 1;
      perSection[h][v.state] += 1;
      if (v.filled) {
        perSection[h].filled += 1;
        sectionsFilled += 1;
        if (v.state === 'content') contentFilled += 1;
        else justifiedGaps += 1;
      }
    }
    if (m.filled) contractsFilled += 1;
    const zone1Missing = m.frontmatter_error ? ['ไม่มี frontmatter'] : m.zone1.missing;
    if (zone1Missing.length > 0) {
      contractsMissingZone1.push({
        contract: f.rel,
        reasons: m.frontmatter_error ? [m.frontmatter_error] : zone1Missing,
      });
    }
    if (includePerContract) perContract[f.rel] = m.verdicts;
  }

  const report = {
    contracts: files.length,
    filled: contractsFilled,
    sections_total: files.length * ZONE2_SECTIONS.length,
    sections_filled: sectionsFilled,
    per_section: perSection,
    contracts_missing_zone1: contractsMissingZone1,
    // ── ต่อไปนี้คือการเปิดเผย ไม่ใช่ส่วนที่ผู้เรียกบังคับ: กันไม่ให้ตัวเลขถูกอ่านผิด ──
    sections_filled_with_content: contentFilled,
    justified_gaps: justifiedGaps,
    reasons: {
      absent: sum(perSection, 'absent'),
      duplicate_heading: sum(perSection, 'duplicate_heading'),
      empty: sum(perSection, 'empty'),
      placeholder: sum(perSection, 'placeholder'),
      inline_marker: sum(perSection, 'inline_marker'),
    },
    unreadable,
    certification: null,
    evidence: null,
  };
  if (includePerContract) report.per_contract = perContract;
  return report;
}

const sum = (perSection, key) => Object.values(perSection).reduce((a, s) => a + s[key], 0);

// ---- CLI --------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { repoRoot: null, contractsDir: null, verbose: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo' || argv[i] === '--root') {
      if (i + 1 >= argv.length) throw new Error(`${argv[i]} ต้องระบุพาธ`);
      args.repoRoot = argv[++i];
    } else if (argv[i] === '--contracts-dir') {
      if (i + 1 >= argv.length) throw new Error('--contracts-dir ต้องระบุพาธ');
      args.contractsDir = argv[++i];
    } else if (argv[i] === '--verbose') args.verbose = true;
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
    else throw new Error(`อาร์กิวเมนต์ไม่รู้จัก: ${argv[i]}`);
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`coverage: ${err.message}\nการใช้งาน: coverage.mjs [--repo <root> | --root <root>] [--contracts-dir <dir>] [--verbose]\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(
      'การใช้งาน: coverage.mjs [--repo <root> | --root <root>] [--contracts-dir <dir>] [--verbose]\n' +
        'นับความครบ zone 2 (16 หัวข้อ) ของ contract MD ทุกไฟล์ — พิมพ์ JSON หนึ่งบรรทัด\n' +
        'exit 0 = พิมพ์รายงานสำเร็จ, 2 = operational error (ไม่ใช่ gate ของความครบ)\n',
    );
    process.exit(0);
  }
  let report;
  try {
    report = buildCoverage({
      repoRoot: args.repoRoot || DEFAULT_REPO_ROOT,
      contractsDir: args.contractsDir || null,
      includePerContract: args.verbose,
    });
  } catch (err) {
    process.stderr.write(`coverage: ${err.message}\n`);
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exit(0);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
