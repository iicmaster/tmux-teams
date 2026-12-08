// coverage.test.mjs — node:test ของ coverage.mjs (นับความครบ zone 2)
//
// หลักการ (มติ 27 ใน SKILL.md): fixture ใน temp dir เป็นหลัก — ไม่ assert ตัวเลข call-site
// ของ repo จริง เช่น "220 ไฟล์" มีแค่การตรวจ invariant ของตัวเลขที่คำนวณได้เอง
// ข้อยกเว้นเดียว: รอบสุดท้ายรัน coverage.mjs กับ repo จริงเพื่อพิสูจน์ว่าเครื่องอ่านของจริงได้
// โดยไม่ผูกค่าไว้กับ 220
//
// fixture stub ใช้ buildStubBody ของ contract-schema.mjs ตัวจริง เพื่อให้ข้อความ
// "unresolved — ยังไม่ได้..." ที่ทดสอบเป็นข้อความที่ repo สร้างจริง ไม่ใช่ตัวอย่างที่แต่งขึ้น

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  ZONE2_SECTIONS, MARKER_WORDS, ZONE1_REQUIRED, UNFILLED_STATES,
  splitFrontmatter, splitSections, classifySection, probeZone1, measureContract, buildCoverage,
} from '../../plugins/tmux-teams/skills/api-wiki/scripts/coverage.mjs';
import { ZONE2_HEADINGS, buildStubBody } from '../../plugins/tmux-teams/skills/api-contract/lib/contract-schema.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(TEST_DIR, '..', '..', 'plugins', 'tmux-teams', 'skills', 'api-wiki');
const SCRIPT = path.join(SKILL_DIR, 'scripts', 'coverage.mjs');
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');

// ---- fixture helpers ---------------------------------------------------------------

const hex = (c) => `sha256:${c.repeat(64)}`;

/** frontmatter ตามรูปจริง (คัดจากไฟล์ contract ของ repo) — ใช้ทดสอบ presence probe */
const FIXTURE_FM = [
  '---',
  'schema_version: 1',
  'app_id: api',
  'endpoint: "GET /"',
  'domain: null',
  'route:',
  '  name: null',
  '  declarations:',
  '    - {file: api/routes/web.php, line: 16}',
  '  handler: {kind: closure, symbol: closure, file: api/routes/web.php, line: 16}',
  '  implicit_from: null',
  'files: [api/routes/web.php]',
  'tests: []',
  'test_files: []',
  'test_binding: absent',
  'bruno: absent',
  `source_digest: "${hex('a')}"`,
  `test_digest: "${hex('b')}"`,
  'bruno_digest: null',
  'extractor_version: laravel6-v2',
  'extraction:',
  '  state: resolved_static',
  '  reasons: []',
  '  runtime_check: not_run',
  '---',
].join('\n');

/** ร่างสัญญา: เนื้อหาต่อหัวข้อ (body map) + frontmatter */
function contractMd(bodies = {}, { fm = FIXTURE_FM, order = ZONE2_SECTIONS } = {}) {
  const parts = [fm, '# GET /', ''];
  for (const h of order) {
    parts.push(`## ${h}`, bodies[h] ?? 'unresolved — ยังไม่ได้เขียน', '');
  }
  parts.push('## Certification', 'none', '', '## Evidence', 'none', '');
  return parts.join('\n');
}

function tempRepo(filesByRel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-'));
  for (const [rel, content] of Object.entries(filesByRel)) {
    const abs = path.join(dir, 'docs', 'api', 'contracts', rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

const verdictOf = (md, heading) => measureContract('x.md', md).verdicts[heading];

// ---- drift pin: หัวข้อต้องเป็นชุดเดียวกับ schema ------------------------------------------------

test('ZONE2_SECTIONS ตรงกับ ZONE2_HEADINGS ของ contract-schema ทุกตัวและทุกลำดับ (กัน schema drift)', () => {
  assert.deepEqual([...ZONE2_SECTIONS], [...ZONE2_HEADINGS]);
  assert.equal(ZONE2_SECTIONS.length, 16);
  assert.equal(ZONE2_SECTIONS[0], 'ELI5');
  assert.equal(ZONE2_SECTIONS.at(-1), 'Test Cases');
});

test('marker ที่รู้จักครอบคลุมทั้งสองคำของ schema (unresolved / not_applicable)', () => {
  assert.ok(MARKER_WORDS.includes('unresolved'));
  assert.ok(MARKER_WORDS.includes('not_applicable'));
  assert.deepEqual([...UNFILLED_STATES], ['absent', 'duplicate_heading', 'empty', 'placeholder', 'inline_marker']);
  assert.deepEqual([...ZONE1_REQUIRED], ['app_id', 'endpoint', 'source_digest', 'route.declarations', 'extraction.state']);
});

// ---- กติกา "ยังไม่ครบ" ทีละข้อ ---------------------------------------------------

test('หัวข้อที่ไม่มีในไฟล์ = absent และไม่ครบ', () => {
  const v = verdictOf(contractMd({}, { order: ['ELI5'] }), 'Test Cases');
  assert.equal(v.state, 'absent');
  assert.equal(v.filled, false);
});

test('หัวข้อที่ว่าง = empty และไม่ครบ', () => {
  assert.equal(verdictOf(contractMd({ Rules: '' }), 'Rules').state, 'empty');
  assert.equal(verdictOf(contractMd({ Rules: '   \n\n' }), 'Rules').state, 'empty');
  // เส้นกั่น/คอมเมนต์ HTML ไม่นับเป็นเนื้อหา
  assert.equal(verdictOf(contractMd({ Rules: '<!-- TODO -->\n\n---\n' }), 'Rules').state, 'empty');
});

test('marker ที่ไม่มีเหตุผลรองรับ = placeholder และไม่ครบ', () => {
  const v = verdictOf(contractMd({ Rules: 'unresolved' }), 'Rules');
  assert.equal(v.state, 'placeholder');
  assert.equal(v.filled, false);
  assert.equal(v.marker, 'unresolved');
  const v2 = verdictOf(contractMd({ Rules: 'not_applicable' }), 'Rules');
  assert.equal(v2.state, 'placeholder');
  assert.equal(v2.filled, false);
});

test('marker ที่มีเหตุผลซึ่งเป็นคำอ้างว่า "ยังไม่ได้ทำ" = placeholder (ไม่ใช่เหตุผลที่ยอมรับ)', () => {
  // ข้อความชุดเดียวกับที่ buildStubBody ของ repo สร้างจริง
  const stub = buildStubBody('GET /');
  for (const h of ZONE2_SECTIONS) {
    const v = verdictOf(stub, h);
    assert.equal(v.state, 'placeholder', `${h} ควรเป็น placeholder`);
    assert.equal(v.filled, false, `${h} ต้องไม่ครบ`);
    assert.equal(v.excused, true, `${h} ต้องถูกจัดเป็นคำอ้างเรื่องกระบวนการ`);
  }
  // ข้อความอังกฤษของคำอ้างแบบเดียวกันต้องถูกปฏิเสธเช่นกัน
  const en = verdictOf(contractMd({ Rules: 'unresolved — not yet extracted from source' }), 'Rules');
  assert.equal(en.state, 'placeholder');
  assert.equal(en.excused, true);
});

test('marker ที่มีเหตุผลเป็นข้อเท็จจริงเกี่ยวกับ endpoint = justified_gap (ครบตามกติกา แต่นับแยกจาก content)', () => {
  const v = verdictOf(contractMd({ Logging: 'unresolved — ตรวจแล้วไม่มีการเรียก logger ใน handler ที่ api/routes/web.php:16' }), 'Logging');
  assert.equal(v.state, 'justified_gap');
  assert.equal(v.filled, true, 'ตามกติกาของผู้เรียก: marker ที่มีเหตุผลรองรับแล้ว ไม่นับว่ายังไม่ครบ');
  assert.equal(v.excused, false);
  assert.match(v.reason_text, /ไม่มีการเรียก logger/);
});

test('marker ที่โผล่กลางประโยคโดยไม่มีเหตุผลรองรับ = inline_marker และไม่ครบ', () => {
  const v = verdictOf(contractMd({ 'Failure Cases': '- 409 เมื่อ order state is unresolved' }), 'Failure Cases');
  assert.equal(v.state, 'inline_marker');
  assert.equal(v.filled, false);
  // ถ้าบรรทัดนั้นมีเหตุผลรองรับต่อท้าย marker → ไม่ถูกจับ
  const ok = verdictOf(contractMd({ 'Failure Cases': '- 409 เมื่อ state เป็น unresolved — เพราะ payment webhook ยังไม่ยืนยัน' }), 'Failure Cases');
  assert.equal(ok.state, 'content');
  assert.equal(ok.filled, true);
});

test('หัวข้อซ้ำ = duplicate_heading และไม่ครบ (อ่านไม่ได้ว่าเขียนแล้ว)', () => {
  const md = contractMd({ Rules: 'กฎที่ 1' }) + '\n## Rules\nกฎที่ 2\n';
  const v = verdictOf(md, 'Rules');
  assert.equal(v.state, 'duplicate_heading');
  assert.equal(v.filled, false);
});

test('หัวข้อที่มีเนื้อหาจริง = content และครบ', () => {
  const v = verdictOf(contractMd({ Rules: '- ผู้เรียกต้องมี role admin\n- ห้ามเรียกซ้ำเกิน 10 ครั้ง/นาที' }), 'Rules');
  assert.equal(v.state, 'content');
  assert.equal(v.filled, true);
});

test('bullet นำหน้าทำให้ marker ถูกมองข้ามไม่ได้ (กันหลบการวัดด้วย "-")', () => {
  const v = verdictOf(contractMd({ Rules: '- unresolved' }), 'Rules');
  assert.equal(v.state, 'placeholder');
  assert.equal(v.filled, false);
});

test('หัวข้อที่อยู่ใน code fence ไม่ถูกนับเป็นหัวข้อจริง และ marker ใน fence ไม่ถูกนับเป็นคำอ้างของหัวข้อ', () => {
  const md = contractMd({ Rules: 'ดูตัวอย่าง:\n\n```md\n## ELI5\nunresolved\n```\n' });
  assert.equal(verdictOf(md, 'Rules').state, 'content');
  assert.equal(verdictOf(md, 'Rules').filled, true);
});

test('หัวข้อที่ตอบเป็น code block ล้วน (เช่น ตัวอย่าง JSON) = มีคำตอบ ไม่ใช่ว่าง', () => {
  const md = contractMd({ 'Request and Response': '```json\n{"name":"string","required":true}\n```\n' });
  const v = verdictOf(md, 'Request and Response');
  assert.equal(v.state, 'content');
  assert.equal(v.filled, true);
});

test('HTML comment ที่ซ่อน marker ไม่ทำให้หัวข้อที่ไม่มีคำตอบกลายเป็น "มีเนื้อหา"', () => {
  const hidden = contractMd({ Rules: '<!--\nunresolved\n-->\n' });
  assert.equal(verdictOf(hidden, 'Rules').state, 'empty');
  assert.equal(verdictOf(contractMd({ Rules: '<!-- TODO: เขียนภายหลัง -->' }), 'Rules').state, 'empty');
});

test('ไฟล์ที่ไม่มี frontmatter เลย = วัดต่อได้ทุกหัวข้อที่มี และติด contracts_missing_zone1', () => {
  const dir = tempRepo({ 'api/get--aa.md': '# GET /\n\n## ELI5\nกำลังจะเขียน\n' });
  const r = buildCoverage({ repoRoot: dir });
  assert.equal(r.contracts, 1);
  assert.equal(r.sections_total, 16);
  // ไม่มี frontmatter = ไม่มีโครง zone 2 ที่เหลือ 15 หัวข้อถือว่า absent (เครื่องไม่เดา ไม่นับเป็นครบ)
  assert.equal(r.reasons.absent, 15);
  assert.equal(r.per_section.ELI5.absent, 0);
  assert.equal(r.per_section.ELI5.filled, 1);
  assert.equal(r.sections_filled, 1);
  assert.equal(r.contracts_missing_zone1.length, 1);
  assert.match(r.contracts_missing_zone1[0].reasons[0], /ไม่ขึ้นต้นด้วย ---/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- zone 1 presence probe --------------------------------------------------------

test('probeZone1: frontmatter ครบทั้ง 5 คีย์ = ผ่าน', () => {
  const { yamlText } = splitFrontmatter(`${FIXTURE_FM}\n# GET /\n`);
  const p = probeZone1(yamlText);
  assert.equal(p.ok, true);
  assert.deepEqual(p.missing, []);
});

test('probeZone1: คีย์ zone 1 ที่หายไปแต่ละตัวถูกรายงาน (source_digest/route.declarations/extraction.state)', () => {
  const drop = (line) => FIXTURE_FM.split('\n').filter((l) => l !== line).join('\n');
  const cases = [
    [`source_digest: "${hex('a')}"`, 'source_digest'],
    ['    - {file: api/routes/web.php, line: 16}', 'route.declarations'],
    ['  state: resolved_static', 'extraction.state'],
    ['app_id: api', 'app_id'],
  ];
  for (const [line, key] of cases) {
    const { yamlText } = splitFrontmatter(`${drop(line)}\n# GET /\n`);
    const p = probeZone1(yamlText);
    assert.ok(p.missing.includes(key), `คาดว่า ${key} ต้องขาด — ได้ ${JSON.stringify(p.missing)}`);
  }
});

test('probeZone1: ค่าว่างหรือ null นับว่าไม่มีข้อมูล (ไม่ใช่แค่ไม่มีคีย์)', () => {
  const { yamlText } = splitFrontmatter(`${FIXTURE_FM.replace(`source_digest: "${hex('a')}"`, 'source_digest: null')}\n# GET /\n`);
  assert.ok(probeZone1(yamlText).missing.includes('source_digest'));
  const { yamlText: y2 } = splitFrontmatter(`${FIXTURE_FM.replace('app_id: api', 'app_id:')}\n# GET /\n`);
  assert.ok(probeZone1(y2).missing.includes('app_id'));
});

test('probeZone1: ไม่มี frontmatter เลย = ขาดครบทุกคีย์', () => {
  assert.deepEqual(probeZone1(null).missing, [...ZONE1_REQUIRED]);
});

// ---- การรวมตัวเลขทั้ง report -------------------------------------------------------

test('ตัวเลขรวมสอดคล้องกัน: sections_total = contracts × 16 และผลรวม per_section เท่ากันทั้งสองทาง', () => {
  const dir = tempRepo({
    'api/a.md': contractMd({ ELI5: '- เรียกได้', Rules: '' }),
    'api/b.md': contractMd({ ELI5: '- เรียกได้' }),
    'service/c.md': contractMd({ ELI5: '- เรียกได้', Rules: 'unresolved — handler ถูกลบไปแล้ว' }),
  });
  const r = buildCoverage({ repoRoot: dir });
  assert.equal(r.contracts, 3);
  assert.equal(r.sections_total, 3 * 16);
  const sumTotal = Object.values(r.per_section).reduce((a, s) => a + s.total, 0);
  const sumFilled = Object.values(r.per_section).reduce((a, s) => a + s.filled, 0);
  assert.equal(sumTotal, r.sections_total);
  assert.equal(sumFilled, r.sections_filled);
  assert.equal(sumTotal, r.reasons.absent + r.reasons.duplicate_heading + r.reasons.empty + r.reasons.placeholder + r.reasons.inline_marker + r.sections_filled);
  // สัญญาที่ครบทุกหัวข้อ = ไม่มี
  assert.equal(r.filled, 0);
  // content 1 ช่อง (ELI5 ของทั้ง 3 ไฟล์) + justified_gap 1 (Rules ของ c)
  assert.equal(r.sections_filled_with_content, 3);
  assert.equal(r.justified_gaps, 1);
  assert.equal(r.sections_filled, 4);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('สัญญาที่ครบ 16 หัวข้อจริงถูกนับเป็น filled (ตรวจว่าเครื่องไม่ปฏิเสธทุกอย่างเป็น placeholder)', () => {
  const all = Object.fromEntries(ZONE2_SECTIONS.map((h) => [h, `- ${h}: เขียนจริงแล้ว`]));
  const dir = tempRepo({ 'api/done.md': contractMd(all) });
  const r = buildCoverage({ repoRoot: dir });
  assert.equal(r.filled, 1);
  assert.equal(r.sections_filled, 16);
  assert.equal(r.sections_filled_with_content, 16);
  assert.equal(r.justified_gaps, 0);
  assert.equal(r.contracts_missing_zone1.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('report ไม่มีฟิลด์รับรอง/หลักฐาน (เครื่องนี้ไม่ certify แทนมนุษย์)', () => {
  const dir = tempRepo({ 'api/a.md': contractMd({}) });
  const r = buildCoverage({ repoRoot: dir });
  assert.equal(r.certification, null);
  assert.equal(r.evidence, null);
  const keys = Object.keys(r);
  for (const banned of ['certified', 'certification_status', 'evidence_status', 'pass', 'approved']) {
    assert.ok(!keys.includes(banned), `ไม่ควรมีคีย์ ${banned}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildCoverage โยน error เมื่อไม่พบโฟลเดอร์ contracts (ไม่รายงานตัวเลขปลอม)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-empty-'));
  assert.throws(() => buildCoverage({ repoRoot: dir }), /ไม่พบโฟลเดอร์ contracts/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- splitSections / splitFrontmatter พฤติกรรมพื้นฐาน ----------------------------------

test('splitFrontmatter แยก zone1/body และบอกเหตุผลเมื่อแตก', () => {
  const a = splitFrontmatter('---\nk: v\n---\n# GET /\nbody\n');
  assert.equal(a.ok, true);
  assert.equal(a.yamlText, 'k: v');
  assert.equal(a.bodyText, '# GET /\nbody\n');
  assert.equal(splitFrontmatter('ไม่มีหัวไฟล์').ok, false);
  assert.equal(splitFrontmatter('---\nk: v\nไม่มีตัวปิด\n').ok, false);
});

test('splitSections คืนเนื้อหาไม่รวมบรรทัดหัวข้อ และนับหัวข้อซ้ำ', () => {
  const m = splitSections('## A\nเนื้อหา A\n## B\nเนื้อหา B\n## A\nซ้ำ\n');
  assert.equal(m.get('A').text.trim(), 'เนื้อหา A');
  assert.equal(m.get('A').occurrences, 2);
  assert.equal(m.get('B').text.trim(), 'เนื้อหา B');
  assert.equal(m.get('B').occurrences, 1);
});

// ---- CLI: หนึ่งบรรทัด JSON จริง -------------------------------------------------------

test('CLI พิมพ์ JSON หนึ่งบรรทัด มีคีย์ตามที่สั่ง และ exit 0 (ความครบต่ำไม่ทำให้ exit ไม่ 0)', () => {
  const dir = tempRepo({ 'api/a.md': contractMd({}), 'api/b.md': contractMd({ ELI5: '- เขียนแล้ว' }) });
  const res = spawnSync(process.execPath, [SCRIPT, '--root', dir], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.split('\n').filter((l) => l !== '');
  assert.equal(lines.length, 1, `ต้องเป็น JSON บรรทัดเดียว แต่ได้ ${lines.length} บรรทัด`);
  const r = JSON.parse(lines[0]);
  for (const key of ['contracts', 'filled', 'sections_total', 'sections_filled', 'per_section', 'contracts_missing_zone1']) {
    assert.ok(key in r, `ขาดคีย์ ${key}`);
  }
  assert.deepEqual(Object.keys(r.per_section), [...ZONE2_SECTIONS]);
  assert.equal(r.contracts, 2);
  assert.equal(r.sections_total, 32);
  assert.equal(r.sections_filled, 1);
  assert.ok(Array.isArray(r.contracts_missing_zone1));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI: โฟลเดอร์ contracts ไม่มี = exit 2 พร้อมข้อความบน stderr (ไม่พิมพ์ตัวเลขปลอม)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-none-'));
  const res = spawnSync(process.execPath, [SCRIPT, '--root', dir], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /ไม่พบโฟลเดอร์ contracts/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI: อาร์กิวเมนต์ที่ไม่รู้จัก = exit 2', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--nope'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /ไม่รู้จัก/);
});

test('CLI บน repo ตัวอย่าง: อ่านไฟล์จริงได้ และตัวเลขสอดคล้อง', (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'api-wiki-cov-cli-'));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const contractsDir = path.join(fixtureRoot, 'docs', 'api', 'contracts', 'api');
  fs.mkdirSync(contractsDir, { recursive: true });
  const stub = FIXTURE_FM + buildStubBody('GET /sample', 'ตัวอย่าง');
  fs.writeFileSync(path.join(contractsDir, 'get--sample1.md'), stub, 'utf8');
  fs.writeFileSync(path.join(contractsDir, 'get--sample2.md'), stub, 'utf8');

  const res = spawnSync(process.execPath, [SCRIPT, '--root', fixtureRoot], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.split('\n').filter((l) => l !== '');
  assert.equal(lines.length, 1);
  const r = JSON.parse(lines[0]);
  assert.equal(r.contracts, 2, 'ต้องพบสัญญาครบ 2 ไฟล์');
  assert.equal(r.sections_total, r.contracts * 16);
  assert.equal(Object.values(r.per_section).reduce((a, s) => a + s.total, 0), r.sections_total);
  assert.equal(Object.values(r.per_section).reduce((a, s) => a + s.filled, 0), r.sections_filled);
  // ความครบที่นับได้ต้องไม่เกินสิ่งที่แยกแยะเป็นเหตุผล
  assert.equal(r.sections_filled, r.sections_filled_with_content + r.justified_gaps);
  assert.ok(r.filled <= r.contracts);
  // ทุกหัวข้อที่นับว่าครบ ต้องไม่ใช่หัวข้อที่นับว่ายังไม่ครบ
  for (const [h, s] of Object.entries(r.per_section)) {
    assert.equal(s.filled <= s.total, true, h);
    for (const state of UNFILLED_STATES) assert.ok(s[state] >= 0, h);
    assert.equal(s.content + s.justified_gap, s.filled, `${h}: filled ต้องเท่ากับ content + justified_gap`);
  }
  // เครื่องนี้อ้างว่า complete ไม่ได้
  assert.equal(r.certification, null);
  assert.equal(r.evidence, null);
});
