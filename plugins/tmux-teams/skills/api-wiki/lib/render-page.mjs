// render-page.mjs — template หน้า wiki ของ api-wiki
//
// ขอบเขตตามมติ api-contract-astra-02 (ข้อ 10–12, 25) และแผน implement:
//  - สองช่องสถานะ (ความหมาย / หลักฐาน) + inventory badge ระดับโครงการ
//  - ลำดับความหมาย UNRESOLVED > UNVERIFIED > STALE > DRAFT > CERTIFIED (ไม่มี RELEASE READY)
//  - ELI10 เป็นค่าเริ่มต้น สี่ระดับอยู่ครบใน DOM ปิด JS อ่านได้ครบ
//  - escape HTML ทุกเนื้อหาที่มาจาก MD, อนุญาตเฉพาะ link relative/http/https
//
// ไฟล์นี้เป็น pure functions ไม่ทำ I/O และไม่พึ่งแพ็กเกจภายนอก — test ได้ด้วย fixture ล้วน
// (import ได้เฉพาะ shared schema ของ api-contract ซึ่งเป็นโมดูล pure ไม่มี dependency)
// การตีความสถานะ (semantics) ใช้ตารางในมติเป็นหลัก สีเป็นเพียงการแสดงผล ไม่ใช่ตรรกะ gate

import { BODY_HEADINGS as SCHEMA_BODY_HEADINGS } from '../../api-contract/lib/contract-schema.mjs';

export const RENDERER_VERSION = 'api-wiki-render-v1';

// ---- ค่าคงที่ตามมติ --------------------------------------------------------

export const MEANING_STATUS_ORDER = ['UNRESOLVED', 'UNVERIFIED', 'STALE', 'DRAFT', 'CERTIFIED'];
export const EVIDENCE_STATUS_ORDER = ['FAIL', 'UNVERIFIED', 'STALE', 'PENDING', 'NONE', 'PASS'];

// สีตามตารางมติ "Tests, evidence และสถานะที่แสดง" — สีไม่ใช่ตรรกะ gate
export const MEANING_STATUS_CLASS = {
  UNRESOLVED: 'st-red',
  UNVERIFIED: 'st-red',
  STALE: 'st-red',
  DRAFT: 'st-yellow',
  CERTIFIED: 'st-green',
};
export const EVIDENCE_STATUS_CLASS = {
  FAIL: 'st-red',
  UNVERIFIED: 'st-red',
  STALE: 'st-yellow',
  PENDING: 'st-yellow',
  NONE: 'st-gray',
  PASS: 'st-green',
};

export const MEANING_STATUS_TEXT = {
  UNRESOLVED: 'UNRESOLVED — สกัดข้อเท็จจริงไม่ครบ',
  UNVERIFIED: 'UNVERIFIED — ตรวจคำรับรองไม่ได้',
  STALE: 'STALE — ต้องรับรองความหมายใหม่',
  DRAFT: 'DRAFT — รอรับรองความหมาย',
  CERTIFIED: 'CERTIFIED — รับรองความหมายแล้ว',
};
export const EVIDENCE_STATUS_TEXT = {
  NONE: 'NONE — ยังไม่มีหลักฐาน',
  PENDING: 'PENDING — หลักฐานยังไม่ครบ',
  STALE: 'STALE — หลักฐานล้าสมัย',
  FAIL: 'FAIL — หลักฐานไม่ผ่าน',
  UNVERIFIED: 'UNVERIFIED — ตรวจหลักฐานหรือผู้ตรวจไม่ได้',
  PASS: 'PASS — หลักฐานผ่านสำหรับ scope/revision ที่ระบุ',
};

export const INVENTORY_BADGE_TEXT = {
  INVENTORY_UNRESOLVED: 'INVENTORY_UNRESOLVED — สำรวจ API ไม่ครบ',
  INVENTORY_COMPLETE: 'INVENTORY_COMPLETE — สำรวจ API ครบในขอบเขตที่ระบุ',
};

export const ELI_LEVELS = ['ELI5', 'ELI10', 'ELI15', 'Expert'];
export const ELI_DEFAULT = 'ELI10';

// รายการหัวข้อมาจาก shared schema (api-contract/lib/contract-schema.mjs) — จุดเดียวที่เป็นเจ้าของ
// เคยคลาดเพราะเพิ่มหัวข้อฝั่ง schema แล้ว renderer ยังวนรายการเก่า ทำให้ Flow / DB Access
// หายจาก HTML เงียบๆ (เกิดจริง 2026-10-01) — ตอนนี้คัดลอกรายการไม่ได้อีก เพราะไม่มีรายการในไฟล์นี้
// กัน drift: diagrams.mjs ตรวจว่าไม่มีไฟล์อื่นประกาศรายการหัวข้อชุดซ้ำ + tests/api-wiki/render.test.mjs
// pin ว่าหน้า HTML ต้องแสดงหัวข้อครบตามลำดับของ schema (AC-01)
export const BODY_HEADINGS = SCHEMA_BODY_HEADINGS;

export const DIAGRAM_HEADINGS = ['Sequence', 'Flow'];

// ---- escape / link safety -------------------------------------------------

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// มติ wiki behavior: "จำกัด links เป็น relative/http/https"
// relative = ไม่มี scheme (รวม / ./ ../ # และ bare-relative); ห้าม javascript:, data:, protocol-relative
export function isAllowedHref(href) {
  if (typeof href !== 'string' || href.length === 0) return false;
  if (href.trim() !== href) return false;
  if (/[\u0000-\u001f\u007f<>"\s]/.test(href)) return false;
  if (href.startsWith('//') || href.startsWith('/\\') || href.startsWith('\\')) return false; // protocol-relative / backslash ambiguity
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) {
    return href.startsWith('http://') || href.startsWith('https://');
  }
  return true; // relative (รวม bare-relative เช่น endpoints/service/x.html)
}

// ---- การประเมินสถานะ (semantics ตามมติ) -------------------------------------

// input: {
//   extractionState: 'resolved_static' | 'unresolved' | string,
//   certification: null | {
//     approval: { state: 'valid' | 'invalid_approval' | 'approval_unverified', reason?: string },
//     digestMatch: { source: boolean, meaning: boolean, policy: boolean },
//   },
//   schemaValid: boolean,   // false เฉพาะเมื่อ caller ยังอยากประเมิน ปกติ schema invalid จะ fail ที่ validate/render ก่อน
// }
// ลำดับ: UNRESOLVED > UNVERIFIED > STALE > DRAFT > CERTIFIED
export function evaluateMeaningStatus(input) {
  const reasons = [];
  if (!input || input.schemaValid === false) {
    reasons.push('schema อ่านไม่ได้ — ถือเป็น input invalid ที่ระดับ pipeline ไม่ใช่สถานะหน้า');
    return { status: 'UNRESOLVED', reasons };
  }
  if (input.extractionState !== 'resolved_static') {
    reasons.push('extraction.state ยังไม่ใช่ resolved_static');
    return { status: 'UNRESOLVED', reasons };
  }
  const cert = input.certification;
  if (!cert) return { status: 'DRAFT', reasons: ['ยังไม่มีใบรับรอง zone 2'] };
  const approval = cert.approval || { state: 'approval_unverified', reason: 'ไม่มีข้อมูลผลตรวจ approval' };
  if (approval.state === 'invalid_approval') {
    reasons.push(`INVALID_APPROVAL: ${approval.reason || 'หลักฐานการอนุมัติถูกแก้ ปลอม หรือผูกผิด'}`);
    return { status: 'UNVERIFIED', reasons };
  }
  if (approval.state === 'approval_unverified') {
    reasons.push(`APPROVAL_UNVERIFIED: ${approval.reason || 'ตรวจ approval จากแหล่งต้นทางไม่ได้'}`);
    return { status: 'UNVERIFIED', reasons };
  }
  const dm = cert.digestMatch || {};
  const stale = [];
  if (dm.source === false) stale.push('source_digest ต่างจากที่เซ็น');
  if (dm.meaning === false) stale.push('meaning_digest ต่างจากที่เซ็น');
  if (dm.policy === false) stale.push('policy_digest ต่างจากที่เซ็น');
  if (stale.length > 0) return { status: 'STALE', reasons: stale };
  return { status: 'CERTIFIED', reasons: [] };
}

// หลักฐาน: ประเมินต่อ scope/environment/revision และ required case set
// input: {
//   records: [{
//     id, case_ids: [], scope, revision, environment,
//     source_digest, meaning_digest, test_digest, bruno_digest,
//     verdict: 'pass' | 'fail',
//     supersedes: null | string,
//     approval: { state: 'valid' | 'invalid_approval' | 'approval_unverified' },
//     artifactVerified: boolean,
//   }],
//   current: { source_digest, meaning_digest, test_digest, bruno_digest },
//   requiredCaseIds: [],   // case ที่ zone 2 บังคับ (required_for ตรง scope)
// }
// ลำดับที่ใช้: FAIL > UNVERIFIED > STALE > PENDING > NONE > PASS
export function evaluateEvidenceStatus(input) {
  const records = (input && input.records) || [];
  const reasons = [];
  if (records.length === 0) return { status: 'NONE', reasons: ['ยังไม่มี evidence record'] };

  const current = input.current || {};
  const isCurrent = (r) =>
    (current.source_digest == null || r.source_digest === current.source_digest) &&
    (current.meaning_digest == null || r.meaning_digest === current.meaning_digest) &&
    (current.policy_digest == null || r.policy_digest == null || r.policy_digest === current.policy_digest);

  const currentTestBruno = (r) =>
    (current.test_digest == null || r.test_digest === current.test_digest) &&
    (current.bruno_digest == null || r.bruno_digest === current.bruno_digest);

  // superseded = มี record ใหม่กว่าที่ผ่าน approval + artifactVerified ชี้มา (ห้ามชี้ตัวเอง/วงจร/target ไม่มีจริง)
  const byId = new Map();
  for (const r of records) {
    if (r?.id != null && !byId.has(r.id)) byId.set(r.id, r);
  }
  const hasCycleFrom = (startRecord) => {
    const seen = new Set([startRecord.id]);
    let cur = startRecord;
    while (cur?.supersedes) {
      if (seen.has(cur.supersedes)) return true;
      seen.add(cur.supersedes);
      cur = byId.get(cur.supersedes);
    }
    return false;
  };
  const scopeEnvKey = (r) => JSON.stringify([r?.scope ?? null, r?.environment ?? null]);
  const supersededIds = new Set();
  for (const r of records) {
    if (!r.supersedes || r.supersedes === r.id) continue;
    if (r.approval?.state !== 'valid' || r.artifactVerified === false) continue;
    const target = byId.get(r.supersedes);
    if (!target) continue;
    if (scopeEnvKey(r) !== scopeEnvKey(target)) continue;
    const supersederFresh = isCurrent(r) && currentTestBruno(r);
    const targetFresh = isCurrent(target) && currentTestBruno(target);
    if (!supersederFresh && (targetFresh || target.verdict === 'fail')) continue;
    if (hasCycleFrom(r)) continue;
    supersededIds.add(r.supersedes);
  }

  const judgingFails = records.filter((r) => r.verdict === 'fail' && !supersededIds.has(r.id));
  const unverified = records.filter(
    (r) => !supersededIds.has(r.id) && (r.approval?.state !== 'valid' || r.artifactVerified === false),
  );
  const staleRecords = records.filter(
    (r) => !supersededIds.has(r.id) && (!isCurrent(r) || !currentTestBruno(r)),
  );
  const currentPasses = records.filter(
    (r) =>
      r.verdict === 'pass' &&
      r.approval?.state === 'valid' &&
      r.artifactVerified !== false &&
      !supersededIds.has(r.id) &&
      isCurrent(r) &&
      currentTestBruno(r),
  );

  if (judgingFails.length > 0) {
    reasons.push(`failure ที่ยังใช้ตัดสินอยู่: ${judgingFails.map((r) => r.id).join(', ')}`);
    return { status: 'FAIL', reasons };
  }
  if (unverified.length > 0) {
    reasons.push(`ตรวจ reviewer/artifact ไม่ได้: ${unverified.map((r) => r.id).join(', ')}`);
    return { status: 'UNVERIFIED', reasons };
  }
  if (currentPasses.length === 0 && staleRecords.length > 0) {
    reasons.push('มีแต่ records ของ digest/revision เก่า');
    if (staleRecords.some((r) => r.test_digest !== current.test_digest)) reasons.push('ชุดทดสอบเปลี่ยน');
    if (staleRecords.some((r) => r.bruno_digest !== current.bruno_digest)) reasons.push('Bruno เปลี่ยน');
    return { status: 'STALE', reasons };
  }

  // required case set ที่ไม่ทราบ = พิสูจน์ความครบไม่ได้ ห้ามสรุป PASS แบบ vacuous
  if (!Array.isArray(input.requiredCaseIds)) {
    reasons.push('ไม่ทราบ required case set ของ scope นี้ จึงพิสูจน์ความครบของหลักฐานไม่ได้');
    return { status: 'PENDING', reasons };
  }
  const hasTargetScope = input.targetScope != null;
  const hasTargetEnv = input.targetEnvironment != null;
  const scopedPasses = currentPasses.filter(
    (r) =>
      (!hasTargetScope || r.scope === input.targetScope) &&
      (!hasTargetEnv || r.environment === input.targetEnvironment),
  );
  if (scopedPasses.length === 0) {
    reasons.push(
      hasTargetScope || hasTargetEnv
        ? 'ยังไม่มี pass ปัจจุบันใน scope/environment เป้าหมาย'
        : 'ยังไม่มี pass ปัจจุบันของ digest ปัจจุบัน',
    );
    return { status: 'PENDING', reasons };
  }
  const required = new Set(input.requiredCaseIds);
  const byScopeEnv = new Map();
  for (const r of scopedPasses) {
    const scopeKey = scopeEnvKey(r);
    if (!byScopeEnv.has(scopeKey)) byScopeEnv.set(scopeKey, new Set());
    const covered = byScopeEnv.get(scopeKey);
    for (const c of r.case_ids || []) covered.add(c);
  }
  let allCoveredInSingleScope = false;
  let bestCovered = new Set();
  for (const covered of byScopeEnv.values()) {
    const missingInGroup = [...required].filter((c) => !covered.has(c));
    if (missingInGroup.length === 0) {
      allCoveredInSingleScope = true;
      break;
    }
    if (covered.size > bestCovered.size) bestCovered = covered;
  }
  if (!allCoveredInSingleScope) {
    const missing = [...required].filter((c) => !bestCovered.has(c));
    reasons.push(`case ที่ยังไม่มี pass ปัจจุบันใน scope/environment เดียวกัน: ${missing.join(', ')}`);
    return { status: 'PENDING', reasons };
  }
  return { status: 'PASS', reasons: [] };
}

// ---- canonical JSON + inventory digest ------------------------------------

// stable stringify: sort object keys, คงลำดับ array (ตามมติ canonicalization ข้อ 5:
// arrays ที่เป็น set ผู้เรียกต้อง sort เองก่อน, arrays ที่มีลำดับเชิงพฤติกรรมคงลำดับ)
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

// inventory_digest: hash ของ canonical JSON ของสิ่งที่ index แสดง
// (endpoints เรียงตาม endpoint_id + unresolved candidates + counts) — deterministic เมื่อ inputs เท่าเดิม
export function computeInventoryDigest(inventory, sha256) {
  const fn = sha256;
  if (typeof fn !== 'function') throw new Error('computeInventoryDigest ต้องได้รับ sha256 function');
  const projection = {
    badge: inventory.badge,
    runtime_check: inventory.runtimeCheck ?? null,
    counts: inventory.counts,
    endpoints: [...(inventory.endpoints || [])]
      .map((e) => ({
        endpoint_id: e.endpoint_id,
        app_id: e.app_id,
        endpoint: e.endpoint,
        meaning: e.meaning?.status ?? null,
        evidence: e.evidence?.status ?? null,
      }))
      .sort((a, b) => (a.endpoint_id < b.endpoint_id ? -1 : a.endpoint_id > b.endpoint_id ? 1 : 0)),
    unresolved_candidates: [...(inventory.unresolvedCandidates || [])].sort((a, b) =>
      String(a.candidate_id).localeCompare(String(b.candidate_id)),
    ),
  };
  return fn(stableStringify(projection));
}

// ---- markdown เนื้อเนียบ → HTML แบบ conservative ---------------------------

// แปลงเนื้อหา section ของ MD เป็น HTML โดย escape ทุกอย่างก่อน ไม่เปิด raw HTML
// รองรับ: fenced code block, bullet list, numbered list, [text](href) ที่ผ่าน isAllowedHref, ย่อหน้า
export function renderMarkdownToHtml(md) {
  const lines = String(md ?? '').split('\n');
  const out = [];
  let inCode = false;
  let listType = null; // 'ul' | 'ol'
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      out.push(`<p>${inlineMd(paragraph.join(' '))}</p>`);
      paragraph = [];
    }
  };
  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trimStart().startsWith('```')) {
      flushParagraph();
      closeList();
      if (!inCode) {
        out.push('<pre><code>');
        inCode = true;
      } else {
        out.push('</code></pre>');
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      out.push(escapeHtml(line));
      continue;
    }
    if (line.trim() === '') {
      flushParagraph();
      closeList();
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${inlineMd(bullet[1])}</li>`);
      continue;
    }
    if (numbered) {
      flushParagraph();
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${inlineMd(numbered[1])}</li>`);
      continue;
    }
    paragraph.push(line.trim());
  }
  flushParagraph();
  closeList();
  if (inCode) out.push('</code></pre>');
  return out.join('\n');
}

// inline: ทำ link ก่อน escape ส่วนที่ไม่ใช่ link ที่ได้รับอนุญาตเท่านั้น
function inlineMd(text) {
  // escape ทั้งหมดก่อน แล้วค่อยคืน markup ที่ปลอดภัย (code/strong/link) — ไม่เปิด raw HTML
  let html = escapeHtml(text);
  // กัน link/strong parser แตะเนื้อหาภายใน `code` (เช่น regex PHP `[A-Z]([A-Z](?![a-z]))*`)
  const codeSpans = [];
  html = html.replace(/`([^`\n]+)`/g, (_m, inner) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${inner}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  // [text](href) — href ผ่านการอนุญาตเท่านั้น (relative/http/https)
  const parts = [];
  const re = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m;
  while ((m = re.exec(html)) !== null) {
    parts.push(html.slice(last, m.index));
    const label = m[1];
    const href = m[2];
    const rawHref = href
      .replaceAll('&amp;', '&')
      .replaceAll('&#39;', "'")
      .replaceAll('&quot;', '"');
    if (isAllowedHref(rawHref)) {
      parts.push(`<a href="${href}">${label}</a>`);
    } else {
      parts.push(`${label} (${href})`);
    }
    last = m.index + m[0].length;
  }
  parts.push(html.slice(last));
  return parts.join('').replace(/\u0000CODE_(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] ?? '');
}

// ---- DB Access: YAML ที่เครื่องอ่านได้ → ตารางจริง ---------------------------
// ออกแบบตามมติ astra (2026-10-01): accesses เป็น map keyed ด้วย DBA-ID (ไม่ใช่ array ของ
// block map ซ้อน ซึ่ง parser เดิมปฏิเสธ) ทุกค่าต้องมี resolution กำกับเสมอ เพื่อให้ผู้อ่าน
// เห็นคำว่า inferred/unresolved จากข้อความ ไม่ใช่เดาจากสี
const DB_ACCESS_LABELS = {
  literal: 'ระบุตรงในโค้ด',
  inferred: 'อนุมาน',
  unresolved: 'ยังระบุไม่ได้',
};
const DB_OP_LABELS = {
  select: 'อ่าน (SELECT)',
  insert: 'เขียน (INSERT)',
  update: 'แก้ (UPDATE)',
  delete: 'ลบ (DELETE)',
  unknown: 'ไม่ระบุ',
};
const DB_RESOLUTION_CLASS = { literal: 'st-green', inferred: 'st-yellow', unresolved: 'st-red' };

/** ตัดข้อความหลัง marker เช่น 'unresolved — เหตุผล' ออกเหลือเหตุผล */
function markerReason(text, marker) {
  const t = String(text ?? '').trim();
  if (!t.startsWith(marker)) return null;
  const rest = t.slice(marker.length).replace(/^[\s—:-]+/, '').trim();
  return rest || '(ไม่มีเหตุผลระบุ)';
}

export function renderDbAccess(raw, parseYamlFn) {
  const parseYaml = parseYamlFn;
  if (typeof parseYaml !== 'function') {
    return '    <p class="db-unresolved">เครื่องอ่าน YAML ไม่พร้อมใช้งาน (ยังไม่ได้ส่ง parser เข้ามา)</p>';
  }
  const text = String(raw ?? '').trim();
  if (text === '') {
    return '    <p class="db-unresolved">ยังไม่ได้บันทึกข้อมูลการเข้าถึงฐานข้อมูล — unresolved (ยังไม่ได้กู้จาก source)</p>';
  }
  const unresolved = markerReason(text, 'unresolved');
  if (unresolved) {
    return `    <p class="db-unresolved">unresolved — ${escapeHtml(unresolved)}</p>`;
  }
  const na = markerReason(text, 'not_applicable');
  if (na) {
    return `    <p class="db-na">not_applicable — ${escapeHtml(na)}</p>`;
  }
  // หัวข้อนี้ต้องเป็น fenced YAML — ถ้าไม่ใช่ แสดงตามจริงแล้วบอกว่าเครื่องอ่านไม่ได้
  const fence = /^```ya?ml\s*\n([\s\S]*?)\n?```\s*$/m.exec(text);
  if (!fence) {
    return `    <p class="db-unresolved">อ่านโครงสร้าง DB Access ไม่ได้ — ต้องเป็น fenced YAML block (ข้อความดิบอยู่ด้านล่าง)</p>\n    <pre><code>${escapeHtml(text)}</code></pre>`;
  }
  const parsed = parseYaml(fence[1]);
  if (parsed === null || parsed === undefined || typeof parsed !== 'object') {
    return `    <p class="db-unresolved">อ่าน YAML ของ DB Access ไม่ได้ — แสดงต้นฉบับดิบ</p>\n    <pre><code>${escapeHtml(fence[1])}</code></pre>`;
  }
  const norm = normaliseDbBlock(parsed);
  if (norm === null) {
    return `    <p class="db-unresolved">โครงสร้าง DB Access ไม่ตรง schema (ต้องเป็น accesses แบบ map ที่ key เป็น DBA-ID) — แสดงต้นฉบับดิบ</p>\n    <pre><code>${escapeHtml(fence[1])}</code></pre>`;
  }
  const { scope, state, reason, accesses } = norm;
  const ids = Object.keys(accesses);
  const parts = [];
  parts.push(`    <p class="db-scope">ขอบเขต: <code>${escapeHtml(scope ?? 'unspecified')}</code> · สถานะ: <strong>${escapeHtml(state ?? 'unspecified')}</strong>${reason ? ` — ${escapeHtml(reason)}` : ''}</p>`);
  if (ids.length === 0) {
    parts.push('    <p class="db-unresolved">ไม่มีรายการเข้าถึงฐานข้อมูลในขอบเขตนี้ (accesses ว่าง)</p>');
    return parts.join('\n');
  }
  // div ห่อตาราง: ตาราง 7 คอลัมน์กว้างกว่าจอแคบ → ให้กรอบนี้เลื่อนแนวนอนแทนการล้นหน้า
  // (กฎ CSS .db-table-wrap { overflow-x: auto } อยู่ใน STYLE_CSS ของ render.mjs)
  parts.push(`    <div class="db-table-wrap">
    <table class="db-table">
      <caption>ตารางที่ endpoint นี้เข้าถึง (${ids.length} รายการ)</caption>
      <thead><tr><th scope="col">ID</th><th scope="col">ตาราง/วัตถุ</th><th scope="col">ชนิด</th><th scope="col">การเข้าถึง</th><th scope="col">คำสั่ง</th><th scope="col">ความน่าเชื่อถือ</th><th scope="col">อ้างอิง</th></tr></thead>
      <tbody>`);
  for (const id of ids) {
    const a = accesses[id];
    const res = DB_RESOLUTION_CLASS[a.resolution] ? a.resolution : 'unresolved';
    const tbl = a.table ? String(a.table) : '(ไม่ระบุ)';
    const srcList = Array.isArray(a.sources) ? a.sources : [];
    const srcCells = srcList.map((s) => {
      if (s && typeof s === 'object') {
        const loc = `${s.file ?? '?'}:${s.line_start ?? '?'}${s.line_end ? `-${s.line_end}` : ''}`;
        return `<code>${escapeHtml(loc)}</code>`;
      }
      return `<code>${escapeHtml(String(s))}</code>`;
    });
    parts.push(`        <tr><td><code>${escapeHtml(id)}</code></td><td><code>${escapeHtml(tbl)}</code></td><td>${escapeHtml(a.object_kind ?? 'unknown')}</td><td>${escapeHtml(a.access ?? 'unknown')}</td><td>${escapeHtml(DB_OP_LABELS[a.operation] ?? String(a.operation ?? 'unknown'))}</td><td><span class="db-resolution ${DB_RESOLUTION_CLASS[res]}">${escapeHtml(DB_ACCESS_LABELS[res] ?? res)}</span>${a.reason ? `<br><small>${escapeHtml(a.reason)}</small>` : ''}</td><td>${srcCells.length ? srcCells.join('<br>') : '—'}${a.claim ? `<br><code>${escapeHtml(a.claim)}</code>` : ''}</td></tr>`);
  }
  parts.push('      </tbody>\n    </table>\n    </div>');
  return parts.join('\n');
}

/**
 * ตรวจรูปแบบผลลัพธ์ parseYaml ให้ตรง schema: accesses ต้องเป็น object ที่ value เป็น object
 * คืน null เมื่อไม่ตรง — ผู้อ่านต้องเห็นว่าเครื่องอ่านไม่ได้ ไม่ใช่เห็นตารางที่ว่างเปล่า
 */
function normaliseDbBlock(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const acc = parsed.accesses;
  if (acc === undefined || acc === null) {
    return { scope: parsed.scope ?? null, state: parsed.state ?? null, reason: parsed.reason ?? null, accesses: {} };
  }
  if (Array.isArray(acc) || typeof acc !== 'object') return null;
  const clean = {};
  for (const [id, v] of Object.entries(acc)) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
    const src = v.sources ?? [];
    clean[id] = { ...v, sources: Array.isArray(src) ? src : src ? [src] : [] };
  }
  return { scope: parsed.scope ?? null, state: parsed.state ?? null, reason: parsed.reason ?? null, accesses: clean };
}

// ---- หน้า endpoint ----------------------------------------------------------

// contract: {
//   app_id, endpoint, endpoint_id, title (H1 ทึบทั้งบรรทัด), sections: {heading: rawMd},
//   meaning: {status, reasons}, evidence: {status, reasons},
//   inventoryBadge: 'INVENTORY_UNRESOLVED' | 'INVENTORY_COMPLETE',   // มติ: แถบ inventory ต้องอยู่ทุกหน้า
//   provenance: {contract_path, md_sha256, contract_git_blob_oid, source_revision,
//                working_tree_dirty, approval_verified_at, built_at, renderer_version}
// }
export function renderEndpointPage(contract) {
  // หน้า endpoint ถูกเขียนไว้ที่ build/api-wiki/endpoints/<app_id>/<file>.html (สองขั้นจากราก
  // output) ส่วน assets อยู่ที่ build/api-wiki/assets/ — '..' เดียวพาไปที่ endpoints/assets/
  // ซึ่งไม่มีอยู่ ทำให้ CSS/JS 404 ทุกหน้า (เคยเกิดจริง 2026-09-30)
  const relAssets = '../../assets/';
  const statusBoxes = renderStatusBoxes(contract.meaning, contract.evidence);
  const badge = contract.inventoryBadge || 'INVENTORY_UNRESOLVED';
  const badgeClass = badge === 'INVENTORY_COMPLETE' ? 'st-green' : 'st-red';
  const badgeHtml = `    <div class="inventory-badge ${badgeClass}" data-badge="${escapeHtml(badge)}">${escapeHtml(INVENTORY_BADGE_TEXT[badge] || badge)}</div>\n`;
  const certNote =
    contract.meaning.status === 'CERTIFIED'
      ? '<p class="eli-cert-note">การรับรองความหมายครอบคลุมทั้ง 4 ระดับ (ELI5 / ELI10 / ELI15 / Expert)</p>'
      : '';
  const eliButtons = ELI_LEVELS.map(
    (lvl) =>
      `<button type="button" class="eli-btn" data-eli="${lvl}" aria-pressed="${lvl === ELI_DEFAULT ? 'true' : 'false'}">${lvl}</button>`,
  ).join('\n      ');

  const sections = BODY_HEADINGS.map((h) => {
    const raw = contract.sections?.[h] ?? '';
    // หัวข้อไดอะแกรม (Sequence / Flow): วาด SVG ที่ build เตรียมให้ ถ้ามี — ไม่งั้น
    // แสดง source เป็นโค้ด (อ่านได้ตอนปิด JS เสมอ) ห้ามนับว่า "ส่งมอบภาพแล้ว"
    if (DIAGRAM_HEADINGS.includes(h)) {
      const svg = contract.diagrams?.[h]?.svg ?? '';
      const src = contract.diagrams?.[h]?.source ?? raw;
      const label = h === 'Sequence' ? 'Sequence diagram' : 'Flowchart';
      return `    <section class="contract-section diagram-section" data-section="${h}">
      <h2>${escapeHtml(h)}</h2>
      <div class="diagram" data-diagram-kind="${h === 'Sequence' ? 'sequence' : 'flowchart'}">
        ${
          svg
            ? `<figure class="diagram-figure">${svg}
          <figcaption>${label} — สร้างจาก Mermaid ตอน build (svg)</figcaption>
        </figure>`
            : '<p class="diagram-missing">ยังไม่ได้สร้างภาพสำหรับหัวข้อนี้ — ดู Mermaid source ด้านล่าง</p>'
        }
        <details class="diagram-source">
          <summary>Mermaid source (อ่านได้โดยไม่ต้องพึ่งภาพ)</summary>
          <pre><code>${escapeHtml(src)}</code></pre>
        </details>
      </div>
    </section>`;
    }
    // DB Access: YAML ที่เครื่องอ่านได้ → ตารางจริง (Sally: ผู้อ่านต้องไม่ต้องถอด YAML เอง)
    if (h === 'DB Access') {
      return `    <section class="contract-section db-section" data-section="DB Access">
      <h2>DB Access</h2>
      ${renderDbAccess(raw, contract.parseYamlFn)}
    </section>`;
    }
    if (ELI_LEVELS.includes(h)) {
      return `    <section class="contract-section eli-section${h === ELI_DEFAULT ? ' eli-active' : ''}" data-eli-section="${h}">
      <h2>${escapeHtml(h)}</h2>
      ${renderMarkdownToHtml(raw)}
    </section>`;
    }
    return `    <section class="contract-section" data-section="${h}">
      <h2>${escapeHtml(h)}</h2>
      ${renderMarkdownToHtml(raw)}
    </section>`;
  }).join('\n');

  return `<!doctype html>
<html lang="th">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:">
  <title>${escapeHtml(contract.endpoint)} — api-wiki</title>
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="${relAssets}style.css">
</head>
<body>
  <header class="page-header">
    <p class="crumb"><a href="../../index.html">← index ทั้งโครงการ</a> · <span class="app-id">${escapeHtml(contract.app_id)}</span></p>
    <h1>${escapeHtml(contract.title || contract.endpoint)}</h1>
${badgeHtml}${statusBoxes}
    <div class="eli-selector" role="group" aria-label="เลือกระดับคำอธิบาย (ELI)">
      ${eliButtons}
    </div>
    ${certNote}
  </header>
  <main class="contract-body">
${sections}
  </main>
  <footer class="provenance">
    ${renderProvenanceList(contract.provenance)}
  </footer>
  <script src="${relAssets}wiki.js" defer></script>
</body>
</html>
`;
}

export function renderStatusBoxes(meaning, evidence) {
  const m = meaning || { status: 'UNRESOLVED', reasons: [] };
  const e = evidence || { status: 'NONE', reasons: [] };
  const mClass = MEANING_STATUS_CLASS[m.status] || 'st-gray';
  const eClass = EVIDENCE_STATUS_CLASS[e.status] || 'st-gray';
  const mReasons = (m.reasons || []).length > 0 ? ` <small>${escapeHtml(m.reasons.join(' · '))}</small>` : '';
  const eReasons = (e.reasons || []).length > 0 ? ` <small>${escapeHtml(e.reasons.join(' · '))}</small>` : '';
  return `    <div class="status-boxes">
      <div class="status-box ${mClass}" data-status-kind="meaning" data-status="${m.status}">
        <span class="status-label">ความหมาย</span>
        <span class="status-value">${escapeHtml(MEANING_STATUS_TEXT[m.status] || m.status)}</span>${mReasons}
      </div>
      <div class="status-box ${eClass}" data-status-kind="evidence" data-status="${e.status}">
        <span class="status-label">หลักฐาน</span>
        <span class="status-value">${escapeHtml(EVIDENCE_STATUS_TEXT[e.status] || e.status)}</span>${eReasons}
      </div>
    </div>`;
}

export function renderProvenanceList(p) {
  const prov = p || {};
  const dirty = prov.working_tree_dirty ? 'ใช่ — หน้านี้เป็น working tree snapshot ไม่ใช่ผลของ revision เดียว' : 'ไม่';
  const rows = [
    ['contract_path', prov.contract_path],
    ['md_sha256', prov.md_sha256],
    ['contract_git_blob_oid', prov.contract_git_blob_oid ?? '—'],
    ['source_revision', prov.source_revision ?? '—'],
    ['working_tree_dirty', dirty],
    ['approval_verified_at', prov.approval_verified_at ?? 'never (ยังไม่เคยตรวจ approval)'],
    // แสดงเฉพาะโหมด opt-in — โหมด github คง HTML เดิมทุก byte
    ...(prov.approval_source === 'advisor-receipt' ? [['approval_source', 'advisor-receipt (ไฟล์ใน repo · ตรวจความสอดคล้องเท่านั้น อ่อนกว่า GitHub review)']] : []),
    ['built_at', prov.built_at ?? '—'],
    ['renderer_version', prov.renderer_version ?? RENDERER_VERSION],
    ['inventory_digest', prov.inventory_digest ?? '—'],
  ];
  return `    <h2>Provenance</h2>
    <dl class="provenance-list">
${rows.map(([k, v]) => `      <dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('\n')}
    </dl>
    <p class="snapshot-note">ข้อมูลบนหน้านี้เป็น snapshot ณ เวลา build — md_sha256 ผูกกับ bytes ของ MD ที่นำมา render หน้านี้เท่านั้น</p>`;
}

// ---- หน้า index -------------------------------------------------------------

// inventory: {
//   badge: 'INVENTORY_UNRESOLVED' | 'INVENTORY_COMPLETE',
//   staticOnly: boolean, runtimeCheck: 'not_run'|'matched'|'mismatch',
//   counts: { found, has_contract, meaning_certified, evidence_pass, unresolved_candidates },
//   endpoints: [{app_id, endpoint, endpoint_id, html_path, meaning:{status}, evidence:{status}}],
//   unresolvedCandidates: [{candidate_id, reason, source, callers}],
// }
export function renderIndexPage(inventory, provenance) {
  const badgeClass = inventory.badge === 'INVENTORY_COMPLETE' ? 'st-green' : 'st-red';
  const staticOnlyNote =
    inventory.runtimeCheck !== 'matched'
      ? `<p class="static-only-note">STATIC_ONLY — runtime_check: ${escapeHtml(inventory.runtimeCheck || 'not_run')} (ยังไม่ได้เทียบ php artisan route:list --json) จึงยังอ้างว่า inventory ครบไม่ได้</p>`
      : '';
  const c = inventory.counts || {};
  const rows = (inventory.endpoints || [])
    .map((ep) => {
      const m = ep.meaning || { status: 'UNRESOLVED' };
      const e = ep.evidence || { status: 'NONE' };
      return `      <tr>
        <td>${escapeHtml(ep.app_id)}</td>
        <td><a href="${escapeHtml(ep.html_path)}">${escapeHtml(ep.endpoint)}</a></td>
        <td class="${MEANING_STATUS_CLASS[m.status] || 'st-gray'}">${escapeHtml(m.status)}</td>
        <td class="${EVIDENCE_STATUS_CLASS[e.status] || 'st-gray'}">${escapeHtml(e.status)}</td>
      </tr>`;
    })
    .join('\n');

  const unresolvedRows = (inventory.unresolvedCandidates || [])
    .map((u) => {
      // callers เก็บเป็น array หรือ string คั่น ";;" ก็ได้ (ตามรูป endpoint-map.yml จริง)
      const callers = (Array.isArray(u.callers) ? u.callers : String(u.callers ?? '').split(';;'))
        .map((c) => String(c).trim())
        .filter(Boolean)
        .map(escapeHtml)
        .join(', ');
      return `      <tr>
        <td>${escapeHtml(u.candidate_id ?? u.path ?? '—')}</td>
        <td>${escapeHtml(u.source ?? u.path ?? '—')}</td>
        <td>${escapeHtml(u.reason ?? '—')}</td>
        <td>${callers}</td>
      </tr>`;
    })
    .join('\n');
  const unresolvedTable =
    (inventory.unresolvedCandidates || []).length > 0
      ? `    <h2>Unresolved candidates (ไม่ใช่ endpoint — ยังพิสูจน์ identity ไม่ได้)</h2>
    <table class="unresolved-table">
      <thead><tr><th>candidate_id</th><th>source</th><th>เหตุผล</th><th>ผู้เรียกที่สังเกต</th></tr></thead>
      <tbody>
${unresolvedRows}
      </tbody>
    </table>`
      : '';

  return `<!doctype html>
<html lang="th">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:">
  <title>api-wiki — API contract inventory</title>
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="assets/style.css">
</head>
<body>
  <header class="page-header">
    <h1>API contract inventory (api-wiki)</h1>
    <div class="inventory-badge ${badgeClass}" data-badge="${escapeHtml(inventory.badge)}">
      ${escapeHtml(INVENTORY_BADGE_TEXT[inventory.badge] || inventory.badge)}
    </div>
    ${staticOnlyNote}
  </header>
  <main>
    <h2>ภาพรวม (นับแยกสี่อย่าง + unresolved ต่างหาก)</h2>
    <ul class="counts">
      <li>endpoint ที่พบจาก scan: <strong>${c.found ?? 0}</strong></li>
      <li>มี contract MD: <strong>${c.has_contract ?? 0}</strong></li>
      <li>รับรองความหมายแล้ว (CERTIFIED): <strong>${c.meaning_certified ?? 0}</strong></li>
      <li>หลักฐานผ่าน (PASS): <strong>${c.evidence_pass ?? 0}</strong></li>
      <li>unresolved candidates: <strong>${c.unresolved_candidates ?? 0}</strong></li>
    </ul>
    <h2>Endpoints</h2>
    <table class="endpoint-table">
      <thead><tr><th>app</th><th>endpoint</th><th>ความหมาย</th><th>หลักฐาน</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>
${unresolvedTable}
  </main>
  <footer class="provenance">
    ${renderProvenanceList(provenance)}
  </footer>
  <script src="assets/wiki.js" defer></script>
</body>
</html>
`;
}
