// md-io.mjs — atomic zone-1 regenerate: body bytes คงเดิม / hash clash / parse fail (มติ 3 / แผนข้อ 3)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { regenerateZone1, writeNewContract, readContract } from '../../plugins/tmux-teams/skills/api-contract/lib/md-io.mjs';
import {
  renderZone1, buildStubBody, parseContract, validateContract, validateClaimRefs, BODY_HEADINGS,
} from '../../plugins/tmux-teams/skills/api-contract/lib/contract-schema.mjs';

function fmFixture(overrides = {}) {
  return {
    schema_version: 1,
    app_id: 'api',
    endpoint: 'GET /certificates/{number}',
    domain: null,
    route: {
      name: null,
      declarations: [{ file: 'api/routes/web.php', line: 20 }],
      handler: { kind: 'controller', symbol: 'App\\Http\\Controllers\\CertificateController::show', file: 'api/app/Http/Controllers/CertificateController.php', line: 97 },
      implicit_from: null,
    },
    middleware: { global: [], declared: ['web', 'auth.token'], expanded: [], priority: [] },
    files: [],
    tests: [],
    test_files: [],
    test_binding: 'absent',
    bruno: 'absent',
    source_digest: null,
    test_digest: null,
    bruno_digest: null,
    extractor_version: 'laravel6-v1',
    extraction: { state: 'unresolved', reasons: [{ code: 'not_extracted', location: 'api/routes/web.php', detail: 'ยังไม่ได้สกัด' }], runtime_check: 'not_run' },
    ...overrides,
  };
}

function makeContractFile(dir, body, fm = fmFixture()) {
  const path = join(dir, `${fm.endpoint.split(' ')[0].toLowerCase()}--${fm.endpoint.replace(/[^a-z0-9]/gi, '').slice(0, 12)}.md`);
  writeFileSync(path, `${renderZone1(fm)}${body}`);
  return path;
}

/**
 * fixture body ของสัญญา 1 endpoint — ครบ 18 หัวข้อตาม BODY_HEADINGS ปัจจุบัน
 * (เดิมมีแค่ 16 หัวข้อ พลาด "DB Access" + "Flow" ที่ schema เพิ่มเมื่อ 2026-10-01
 *  → parseContract พัง และ regenerateZone1 ตายก่อนเขียนไฟล์)
 *
 * ผสม CRLF/LF ตั้งใจ (ครึ่งแรก CRLF ที่เหลือ LF) เพื่อพิสูจน์ว่า body bytes เดิมไม่ถูกแตะ
 * หัวข้อใหม่ใช้ marker "unresolved — เหตุผล" ตามรูปแบบเดียวกับ buildStubBody
 * (ห้ามปล่อยหัวข้อว่าง — validateBody บังคับให้มีเหตุผล)
 */
function bodyFixture() {
  return '# GET /certificates/{number} — ทดสอบ\r\n\r\n## ELI5\r\nย่อ [CLM-1]\r\n\r\n## ELI10\r\nx [CLM-1]\n\n'
    + '## ELI15\nx [CLM-1]\n\n## Expert\nCLM-1: จริง\n\n'
    + '## Request and Response\nx\n\n## Sequence\nx\n\n'
    + '## DB Access\nunresolved — ยังไม่ได้บันทึกการเข้าถึงฐานข้อมูลจาก source\n\n'
    + '## Flow\nunresolved — ยังไม่ได้เขียน flowchart จาก source\n\n'
    + '## Internal and External\nx\n\n## Reads and Writes\nx\n\n## Preconditions and Postconditions\nx\n\n'
    + '## Rules\nx\n\n## Permissions and Side Effects\nx\n\n## Logging\nx\n\n## Failure Cases\nx\n\n'
    + '## Test Cases\nx\n\n## Certification\nnone\n\n## Evidence\nnone\n';
}

test('fixture body: ครบ 18 หัวข้อตาม schema และผ่าน validateContract + validateClaimRefs', () => {
  const text = `${renderZone1(fmFixture())}${bodyFixture()}`;
  const parsed = parseContract(text);
  assert.deepEqual([...parsed.sections.keys()], BODY_HEADINGS, 'หัวข้อใน fixture ต้องตรงกับ BODY_HEADINGS ทุกตัวและตามลำดับ');
  const v = validateContract(text);
  assert.deepEqual(v.errors, [], `fixture ต้องผ่าน validateContract — ได้ ${JSON.stringify(v.errors)}`);
  const cr = validateClaimRefs(parsed);
  assert.deepEqual(cr.errors, [], `fixture ต้องผ่าน validateClaimRefs — ได้ ${JSON.stringify(cr.errors)}`);
  assert.deepEqual(cr.declared, ['CLM-1']);
});

test('regenerate: body ทุก byte คงเดิม (รวม CRLF, trailing newline, ข้อความไทย)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    const body = bodyFixture();
    const path = makeContractFile(dir, body);
    const before = readFileSync(path, 'utf8');
    const beforeBody = before.split('---\n').slice(2).join('---\n');

    regenerateZone1({ path, frontmatter: fmFixture({ extractor_version: 'laravel6-v2' }) });

    const after = readFileSync(path, 'utf8');
    const afterBody = after.split('---\n').slice(2).join('---\n');
    assert.equal(afterBody, beforeBody, 'body bytes ต้องเท่าเดิมทุก byte');
    assert.ok(after.includes('laravel6-v2'));
    assert.notEqual(after, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regenerate: hash เปลี่ยนระหว่างทาง (concurrent edit) → ยกเลิก คงไฟล์เดิม', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    const body = buildStubBody('GET /certificates/{number}');
    const path = makeContractFile(dir, body);
    const before = readFileSync(path, 'utf8');
    assert.throws(
      () => regenerateZone1({
        path,
        frontmatter: fmFixture(),
        beforeWrite: () => writeFileSync(path, `${renderZone1(fmFixture())}${body}\n<!-- concurrent edit -->`),
      }),
      /hash เปลี่ยน/,
    );
    const after = readFileSync(path, 'utf8');
    assert.ok(after.includes('<!-- concurrent edit -->'), 'ไฟล์คงเป็นฉบับ concurrent edit ไม่ถูกทับ');
    assert.notEqual(after, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regenerate: parse fail ของไฟล์เดิม → throw และไฟล์ไม่ถูกแตะ', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    // ไฟล์เดิมมีโครงถูกต้อง แต่ frontmatter yaml เพี้ยน (unclosed bracket)
    const path = makeContractFile(dir, buildStubBody('GET /certificates/{number}'));
    const good = readFileSync(path, 'utf8');
    const broken = good.replace('schema_version: 1', 'schema_version: [unclosed');
    writeFileSync(path, broken);
    assert.throws(() => regenerateZone1({ path, frontmatter: fmFixture() }), /parse/);
    assert.equal(readFileSync(path, 'utf8'), broken, 'ไฟล์เดิม (พัง) ต้องถูกคงไว้ทุก byte');
    assert.notEqual(readFileSync(path, 'utf8'), good);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regenerate: frontmatter ใหม่ไม่ผ่าน schema → ไม่เขียน', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    const path = makeContractFile(dir, buildStubBody('GET /certificates/{number}'));
    const before = readFileSync(path, 'utf8');
    const badFm = fmFixture();
    delete badFm.app_id;
    assert.throws(() => regenerateZone1({ path, frontmatter: badFm }), /schema/);
    assert.equal(readFileSync(path, 'utf8'), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regenerate: deterministic — เนื้อเดิมทุก byte ไม่เปลี่ยน (unchanged)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    const path = makeContractFile(dir, buildStubBody('GET /certificates/{number}'), fmFixture());
    const before = readFileSync(path, 'utf8');
    const res = regenerateZone1({ path, frontmatter: fmFixture() });
    assert.equal(res.unchanged, true);
    assert.equal(readFileSync(path, 'utf8'), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeNewContract: ปฏิเสธทับไฟล์ที่มีอยู่ (ไม่ทับข้อความคน)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    const path = join(dir, 'get--exists.md');
    writeFileSync(path, '---\nx\n---\nข้อความคนเขียน\n');
    assert.throws(() => writeNewContract({ path, frontmatter: fmFixture(), body: buildStubBody('GET /x') }), /มีไฟล์อยู่แล้ว/);
    assert.ok(readFileSync(path, 'utf8').includes('ข้อความคนเขียน'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeNewContract: สร้างไฟล์อ่านกลับได้ด้วย parseContract', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    const path = join(dir, 'get--new.md');
    writeNewContract({ path, frontmatter: fmFixture(), body: buildStubBody('GET /certificates/{number}') });
    assert.ok(existsSync(path));
    const parsed = readContract(path);
    assert.equal(parsed.frontmatter.endpoint, 'GET /certificates/{number}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ไม่เหลือ temp file หลังเขียนสำเร็จ', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdio-'));
  try {
    const path = join(dir, 'get--tmp.md');
    writeNewContract({ path, frontmatter: fmFixture(), body: buildStubBody('GET /certificates/{number}') });
    const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp-'));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
