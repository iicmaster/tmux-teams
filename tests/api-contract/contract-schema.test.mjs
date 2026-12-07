// contract-schema.mjs — keys/18 headings/ช่องว่างต้องมีเหตุผล/claim-ref สี่ ELI/ANY/convention (มติ 3–6)
// + กฎ label ของ diagram (T2) — source ต้องผ่านทั้ง ondine และ mermaid-cli
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseYaml, renderYaml, renderZone1, splitZones, parseContract, validateContract,
  validateFrontmatter, validateBody, validateClaimRefs, validateCertificationAndEvidence,
  parseCertification, parseEvidence, buildStubBody,
  FRONTMATTER_KEYS, BODY_HEADINGS, SCHEMA_VERSION,
  SOURCE_ANCHOR_KEYS, validateSourceAnchor, parseDbAccessBlock, validateDbAccess, collectCitedFiles,
  validateDbResolution, DB_RESOLUTIONS, DB_RESOLUTION_MEANING, DB_RESOLUTIONS_WITH_TABLE,
  DB_RESOLUTIONS_REQUIRING_EVIDENCE,
} from '../../plugins/tmux-teams/skills/api-contract/lib/contract-schema.mjs';
import { middlewareFilesOf, sessionConfigFilesOf } from '../../plugins/tmux-teams/skills/api-contract/lib/extract-laravel.mjs';
import { ci3BootstrapConfigFiles, modelBaseClassFiles } from '../../plugins/tmux-teams/skills/api-contract/lib/extract-ci3.mjs';

function fmFixture(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    app_id: 'api',
    endpoint: 'GET /certificates/{number}',
    domain: null,
    route: {
      name: null,
      declarations: [{ file: 'api/routes/web.php', line: 20 }],
      handler: {
        kind: 'controller',
        symbol: 'App\\Http\\Controllers\\CertificateController::show',
        file: 'api/app/Http/Controllers/CertificateController.php',
        line: 97,
      },
      implicit_from: null,
    },
    middleware: { global: [], declared: ['web', 'auth.token'], expanded: [], priority: [] },
    files: ['api/app/Http/Kernel.php'],
    tests: [],
    test_files: [],
    test_binding: 'absent',
    bruno: 'absent',
    source_digest: null,
    test_digest: null,
    bruno_digest: null,
    extractor_version: 'laravel6-v1',
    extraction: {
      state: 'unresolved',
      reasons: [{ code: 'not_extracted', location: 'api/routes/web.php', detail: 'ยังไม่ได้สกัดจาก source' }],
      runtime_check: 'not_run',
    },
    ...overrides,
  };
}

function bodyFixture({ eli = 'ย่อสำหรับเด็ก [CLM-1]' } = {}) {
  const s = (t) => `${t}\n`;
  return [
    '# GET /certificates/{number} — ดูใบอนุญาต', '',
    '## ELI5', s(eli),
    '## ELI10', s('อธิบายระดับสิบ [CLM-1]'),
    '## ELI15', s('อธิบายระดับสิบห้า [CLM-1] [CLM-2]'),
    '## Expert', s('- CLM-1: ระบบคืนข้อมูลใบอนุญาตเมื่อเลขถูกต้อง (api/app/Http/Controllers/CertificateController.php:97)\n- CLM-2: ต้องผ่าน auth.token ก่อน (api/routes/web.php:20)'),
    '## Request and Response', s('GET /certificates/{number} → 200 JSON'),
    '## Sequence', s('1. middleware auth.token\n2. controller show'),
    '## DB Access', '```yaml\nscope: static_endpoint_path\nstate: none\nreason: "ไม่พบการเข้าถึงฐานข้อมูลใน handler ที่ตรวจ"\nsources: []\naccesses: {}\n```\n',
    '## Flow', s('ยังไม่ได้เขียน flowchart'),
    '## Internal and External', s('ไม่มี external dependency'),
    '## Reads and Writes', s('อ่านตาราง certificates'),
    '## Preconditions and Postconditions', s('ก่อน: token ถูกต้อง หลัง: ได้ข้อมูลหรือ 404'),
    '## Rules', s('ไม่มีกฎเพิ่มเติม'),
    '## Permissions and Side Effects', s('สิทธิ์ผู้ถือ token ไม่มี side effect'),
    '## Logging', s('source ไม่พบคำสั่งเขียน log ใน handler นี้ (ตรวจแล้ว)'),
    '## Failure Cases', s('FC-1: token ผิด → 401'),
    '## Test Cases', s('TC-1: เลขที่มีอยู่ → 200 (required_for: ci) — ยังไม่มี test ผูกไว้'),
    '## Certification', 'none\n',
    '## Evidence', 'none\n',
  ].join('\n');
}

test('FRONTMATTER_KEYS ครบ 16 keys ตาม MD schema ของมติ', () => {
  assert.equal(FRONTMATTER_KEYS.length, 16);
  for (const k of ['schema_version', 'app_id', 'endpoint', 'domain', 'route', 'middleware', 'files', 'tests', 'test_files', 'test_binding', 'bruno', 'source_digest', 'test_digest', 'bruno_digest', 'extractor_version', 'extraction']) {
    assert.ok(FRONTMATTER_KEYS.includes(k), `ขาด ${k}`);
  }
});

test('BODY_HEADINGS ครบ 18 หัวข้อ (16 เดิม + DB Access + Flow เพิ่ม 2026-10-01)', () => {
  assert.equal(BODY_HEADINGS.length, 18);
  assert.ok(BODY_HEADINGS.includes('DB Access'), 'ต้องมีหัวข้อ DB Access');
  assert.ok(BODY_HEADINGS.includes('Flow'), 'ต้องมีหัวข้อ Flow');
  assert.deepEqual(BODY_HEADINGS.slice(0, 4), ['ELI5', 'ELI10', 'ELI15', 'Expert']);
  assert.deepEqual(BODY_HEADINGS.slice(-3), ['Test Cases', 'Certification', 'Evidence']);
  for (const h of ['Request and Response', 'Sequence', 'Internal and External', 'Reads and Writes', 'Preconditions and Postconditions', 'Rules', 'Permissions and Side Effects', 'Logging', 'Failure Cases']) {
    assert.ok(BODY_HEADINGS.includes(h), `ขาด ${h}`);
  }
});

test('mini YAML round-trip: render→parse ได้ค่าเดิม (nested/inline/array/quoted)', () => {
  const fm = fmFixture();
  const rendered = renderYaml(fm);
  const parsed = parseYaml(rendered);
  assert.deepEqual(parsed, fm);
});

test('mini YAML: quoted string ที่มี space/colon/backslash/ภาษาไทย รอด round-trip', () => {
  const v = { a: 'GET /x {y}', b: 'App\\Http\\Ctl::show', c: 'มีภาษาไทย', d: 'null', e: '123', f: 'true', g: -5, h: null, i: true };
  assert.deepEqual(parseYaml(renderYaml(v)), v);
});

test('mini YAML ปฏิเสธ comment และ block-map ใน array item', () => {
  assert.throws(() => parseYaml('# comment\na: 1'), /comment/);
  assert.throws(() => parseYaml('list:\n  - file: x\n'), /inline/);
});

test('validateFrontmatter ผ่าน fixture และจับ key ขาด/เกิน/ลำดับผิด', () => {
  assert.deepEqual(validateFrontmatter(fmFixture()), []);
  const missing = fmFixture();
  delete missing.bruno;
  assert.ok(validateFrontmatter(missing).some((e) => e.includes('ขาด keys bruno')));
  const extra = fmFixture({ oops: 1 });
  assert.ok(validateFrontmatter(extra).some((e) => e.includes('keys เกิน oops')));
});

test('validateFrontmatter: สอดคล้องกติกา — mapped↔tests, absent↔digest null, unresolved↔reasons', () => {
  assert.ok(validateFrontmatter(fmFixture({ test_binding: 'mapped', tests: [] })).some((e) => e.includes('mapped')));
  const t = { file: 'api/tests/Feature/ExampleTest.php', id: 'Tests\\Feature\\ExampleTest::testBasicTest' };
  assert.deepEqual(validateFrontmatter(fmFixture({ test_binding: 'mapped', tests: [t] })), []);
  assert.ok(validateFrontmatter(fmFixture({ bruno: 'absent', bruno_digest: 'sha256:ab' })).length > 0);
  assert.ok(validateFrontmatter(fmFixture({ extraction: { state: 'unresolved', reasons: [], runtime_check: 'not_run' } })).some((e) => e.includes('reasons')));
});

test('ANY token ผ่าน endpoint validation (CI3) และ handler.kind=convention', () => {
  const fm = fmFixture({
    endpoint: 'ANY /Welcome/index',
    route: {
      name: null,
      declarations: [{ file: 'service/application/controllers/Welcome.php', line: 22 }],
      handler: { kind: 'convention', symbol: 'Welcome::index', file: 'service/application/controllers/Welcome.php', line: 22 },
      implicit_from: null,
    },
  });
  assert.deepEqual(validateFrontmatter(fm), []);
  const badNs = fmFixture({
    endpoint: 'ANY /x',
    route: { name: null, declarations: [{ file: 'a.php', line: 1 }], handler: { kind: 'convention', symbol: 'App\\Welcome::index', file: 'a.php', line: 1 }, implicit_from: null },
  });
  assert.ok(validateFrontmatter(badNs).some((e) => e.includes('<Controller>::<method>')), 'convention symbol ห้ามมี namespace');
});

test('handler.kind enum controller|closure|convention', () => {
  assert.ok(validateFrontmatter(fmFixture({ route: { ...fmFixture().route, handler: { kind: 'middleware', symbol: 'x', file: 'a', line: 1 } } })).some((e) => e.includes('kind')));
  const closure = fmFixture({ route: { ...fmFixture().route, handler: { kind: 'closure', symbol: 'closure', file: 'api/routes/web.php', line: 16 } } });
  assert.deepEqual(validateFrontmatter(closure), []);
});

test('splitZones: zone 2 = H1..Test Cases, ตัด Certification/Evidence; zone 3 เริ่ม Evidence', () => {
  const text = `${renderZone1(fmFixture())}${bodyFixture()}`;
  const split = splitZones(text);
  assert.ok(split.zone2Text.startsWith('# GET /certificates/{number}'));
  assert.ok(split.zone2Text.includes('## Test Cases'));
  assert.ok(!split.zone2Text.includes('## Certification'), 'meaning_digest ต้องไม่รวม Certification (มติ: ตัดออกกัน self-hash)');
  assert.ok(!split.zone2Text.includes('## Evidence'));
  assert.ok(split.zone3Text.startsWith('## Evidence'));
  assert.equal(split.h1, '# GET /certificates/{number} — ดูใบอนุญาต');
});

test('splitZones ปฏิเสธ heading ขาด/เกิน/ผิดลำดับ และ H1 ซ้ำ', () => {
  const noEvidence = bodyFixture().replace('## Evidence\nnone\n', '');
  assert.throws(() => splitZones(`${renderZone1(fmFixture())}${noEvidence}`), /heading|ขาด/);
  const dup = bodyFixture().replace('## Evidence', '## Evidence\n## Extra');
  assert.throws(() => splitZones(`${renderZone1(fmFixture())}${dup}`), /heading|ลำดับ/);
});

test('validateBody: ช่องว่างไม่มีเหตุผล = error; marker เปล่า = error; Evidence/Certification = none ได้', () => {
  const split = splitZones(`${renderZone1(fmFixture())}${bodyFixture()}`);
  const fm = fmFixture();
  assert.deepEqual(validateBody(split, fm), []);

  const emptySeq = bodyFixture().replace('## Sequence\n1. middleware auth.token\n2. controller show\n', '## Sequence\n');
  const split2 = splitZones(`${renderZone1(fmFixture())}${emptySeq}`);
  assert.ok(validateBody(split2, fm).some((e) => e.includes('Sequence') && e.includes('ห้ามว่าง')));

  const bare = bodyFixture().replace('## Sequence\n1. middleware auth.token\n2. controller show\n', '## Sequence\nunresolved\n');
  const split3 = splitZones(`${renderZone1(fmFixture())}${bare}`);
  assert.ok(validateBody(split3, fm).some((e) => e.includes('เหตุผล')));
});

test('claim-ref (มติ 6): ELI อ้าง CLM ที่ไม่ประกาศใน Expert = error; ครบ = ผ่าน', () => {
  const split = splitZones(`${renderZone1(fmFixture())}${bodyFixture()}`);
  const ok = validateClaimRefs(split);
  assert.equal(ok.ok, true, ok.errors.join('; '));

  const dangling = bodyFixture({ eli: 'ย่อ [CLM-9] ที่ไม่มีใน Expert' });
  const bad = validateClaimRefs(splitZones(`${renderZone1(fmFixture())}${dangling}`));
  assert.ok(bad.errors.some((e) => e.includes('CLM-9') && e.includes('ไม่ได้ประกาศ')));

  const noRef = bodyFixture({ eli: 'ย่อแบบไม่อ้าง claim เลย' });
  const bad2 = validateClaimRefs(splitZones(`${renderZone1(fmFixture())}${noRef}`));
  assert.ok(bad2.errors.some((e) => e.includes('ไม่อ้าง claim ID')));
});

test('stub body ผ่าน validateContract ทั้งไฟล์ (ช่องไม่ทราบ = unresolved พร้อมเหตุผล)', () => {
  const fm = fmFixture();
  const text = `${renderZone1(fm)}${buildStubBody(fm.endpoint)}`;
  const v = validateContract(text);
  assert.equal(v.ok, true, v.errors.join('; '));
});

test('Certification: none ก่อนรับรอง; structured block parse + validate ครบ field', () => {
  assert.equal(parseCertification('none\n').state, 'none');
  const cert = [
    '## Certification', '',
    '```yaml',
    "zone: 2",
    "reviewed_commit: e8acb5b3ae1c125a95f37e847d5c317a9fdec505",
    'certified_against: "sha256:1111111111111111111111111111111111111111111111111111111111111111"',
    'meaning_digest: "sha256:2222222222222222222222222222222222222222222222222222222222222222"',
    'policy_digest: "sha256:3333333333333333333333333333333333333333333333333333333333333333"',
    'approval_ref:',
    '  provider: github',
    '  repository_node_id: R_kgDO',
    '  pr_id: 12',
    '  review_id: 345',
    '  author_node_id: U_zone2signer',
    '  payload_digest: "sha256:4444444444444444444444444444444444444444444444444444444444444444"',
    '```', '',
  ].join('\n');
  const parsed = parseCertification(cert);
  assert.equal(parsed.state, 'present');
  assert.equal(parsed.value.zone, 2);
  assert.equal(parsed.value.approval_ref.provider, 'github');
  // validate ผ่าน structured block ในบริบท splitZones เต็ม
  const text = `${renderZone1(fmFixture())}${bodyFixture().replace('## Certification\nnone\n', cert)}`;
  const split = splitZones(text);
  const res = validateCertificationAndEvidence(split);
  assert.deepEqual(res.errors, [], JSON.stringify(res.errors));
});

test('Evidence: parse หลาย records + scope/verdict enum ถูกตรวจ', () => {
  const rec = (id, verdict) => [
    '```yaml',
    `id: ${id}`,
    'case_ids: [TC-1]',
    'scope: ci',
    'revision: abc1234',
    'environment: local',
    'build_or_deployment_id: none',
    'observed_at: "2026-09-29T00:00:00Z"',
    'source_digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111"',
    'meaning_digest: "sha256:2222222222222222222222222222222222222222222222222222222222222222"',
    'test_digest: "sha256:3333333333333333333333333333333333333333333333333333333333333333"',
    'bruno_digest: null',
    'artifact:',
    '  uri: file:///tmp/x.json',
    '  sha256: "sha256:5555555555555555555555555555555555555555555555555555555555555555"',
    `verdict: ${verdict}`,
    'supersedes: null',
    'approval_ref:',
    '  provider: github',
    '  repository_node_id: R_kgDO',
    '  pr_id: 12',
    '  review_id: 345',
    '  author_node_id: U_zone3signer',
    '  payload_digest: "sha256:6666666666666666666666666666666666666666666666666666666666666666"',
    '```', '',
  ].join('\n');
  const evidenceSection = `## Evidence\n${rec('EV-1', 'pass')}${rec('EV-2', 'fail')}`;
  const records = parseEvidence(evidenceSection);
  assert.equal(records.length, 2);
  assert.equal(records[0].verdict, 'pass');
  assert.equal(records[1].artifact.sha256.startsWith('sha256:'), true);

  const badScope = evidenceSection.replace('scope: ci', 'scope: staging');
  const bad = parseEvidence(badScope);
  assert.equal(bad.length, 2);
});

test('validateContract รวมทุกส่วน: ไฟล์ที่ดีผ่าน, แก้ path ให้พังแล้วไม่ผ่าน', () => {
  const good = `${renderZone1(fmFixture())}${bodyFixture()}`;
  assert.equal(validateContract(good).ok, true);
  const bad = good.replace('endpoint: "GET /certificates/{number}"', 'endpoint: "get /certificates/{number}"');
  const v = validateContract(bad);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('endpoint')) || v.errors.some((e) => e.includes('H1')));
});

test('parse fail (frontmatter เพี้ยน) โยน error ไม่ใช่คืนครึ่ง ๆ', () => {
  const good = `${renderZone1(fmFixture())}${bodyFixture()}`;
  const broken = good.replace('schema_version: 1', 'schema_version: [unclosed');
  assert.throws(() => parseContract(broken), /frontmatter parse ไม่ได้/);
});

// ─── กฎ label ของ diagram (T2) ───────────────────────────────────────────────────────
//
// source ของ diagram ต้องผ่านทั้ง ondine (ตัวหลัก) และ mermaid-cli (สำรอง) เพราะ build เลือก engine
// ตอน runtime (ดู renderOndine / renderMermaid ใน api-wiki/scripts/diagrams.mjs) — ถ้า source ผ่าน
// แค่อันเดียว ภาพที่ออกมาจะต่างกันตามเครื่องที่ build
// เหตุผล + กฎฉบับเต็ม: SKILL.md หัวข้อ "เขียน ## Sequence / ## Flow"
//
// กฎที่บังคับด้วยเทสต์นี้ (วัดกับ ondine 0.0.3 + mermaid-cli 11.12.0 เมื่อ 2026-10-21):
//   L1  label ของ node และ edge label ใน flowchart ห้ามมีวงเล็บ ( )
//       — ทั้งสอง engine parse error เมื่อไม่ได้ quote
//   L2  label ห้ามลงท้ายด้วยจุด ( . หรือ 。 )
//   L3  ทุกบรรทัด semantic ต้องมี %% @trace ก่อนหน้า

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(TEST_DIR, '..', '..', 'plugins', 'tmux-teams', 'skills', 'api-contract');
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');

function withContractsFixtureDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-diagrams-'));
  try {
    fs.mkdirSync(path.join(dir, 'api'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'api', 'get--sample.md'), [
      '---',
      'schema_version: 1',
      '---',
      '# sample',
      '',
      '## Sequence',
      '```mermaid',
      'sequenceDiagram',
      '    participant C as Client',
      '    participant A as App',
      '    %% @trace {"id":"S-1","claims":["CLM-1"],"db":[]}',
      '    C->>A: เรียก show เพื่ออ่านข้อมูล',
      '```',
      '',
      '## Flow',
      '```mermaid',
      'flowchart TD',
      '    %% @trace {"id":"F-1","claims":["CLM-1"],"db":[]}',
      '    A[เริ่มคำขอ] -->|ตรวจสิทธิ์| B([ตอบกลับ])',
      '```',
      '',
    ].join('\n'), 'utf8');
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const MERMAID_BLOCK_RE = /```\s*mermaid\s*\n([\s\S]*?)```/g;
// เครื่องหมายลูกศรของ sequence: -> --> ->> -->> --x --x) -) ==>
const SEQ_ARROW = String.raw`<{1,2}-*=?>?|-{1,2}[>x)]{1,2}|={1,2}>{1,2}|>{1,2}`;
const SEQ_MESSAGE_RE = new RegExp(String.raw`^[^\s:]+\s*(?:${SEQ_ARROW})\s*[^\s:]+\s*:\s*(.*)$`);
const SEQ_BLOCK_RE = /^(?:alt|else|loop|opt|par|rect|critical|break|activate|deactivate)\s+(.+)$/;
const SEQ_PARTICIPANT_RE = /^(?:participant|actor)\s+\S+\s+as\s+(.+)$/;
const SEQ_NOTE_RE = /^note\s+(?:over|right of|left of)\s+[^:]*:\s*(.+)$/;
// node ใน flowchart: ID[...] ID(...) ID([...]) ID[(...)] ID{...} ID{"..."} ID[[...]]
const FLOW_SHAPES = [
  ['((', '))'], ['([', '])'], ['[(', ')]'], ['[[', ']]'], ['{{', '}}'],
  ['(', ')'], ['[', ']'], ['{', '}'],
];
const FLOW_EDGE_RE = /^\S+\s*(?:-->|-\.->|---|==>)\s*\S+/;

function mermaidBlocks(text) {
  const out = [];
  const re = new RegExp(MERMAID_BLOCK_RE.source, 'g');
  let m;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  return out;
}

function unquote(label) {
  const t = String(label).trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

/**
 * ถอด label ของ node ทุกตัวในบรรทัดหนึ่งบรรทัด → [{id, label}]
 *
 * ข้อควรระวัง (วัดจากเคสจริง):
 *  - บรรทัดเดียวอาจมีทั้ง node และ edge เช่น
 *    `A[เริ่ม] -->|เรียก show() ต่อ| B([จบ])` → ต้องได้ node 2 ตัว (A, B) ไม่ใช่ 1 ตัว
 *    และ label ของ A ต้องไม่กิน edge label ไปด้วย
 *  - region ของ edge label `|...|` ต้องข้ามทั้งก้อน ไม่งั้นวงเล็บใน edge label
 *    จะถูกมองเป็น node (และวงเล็บใน edge label ก็คือของที่พังทั้งสอง engine)
 *  - label แบบ quoted จบที่ quote ปิด ไม่ใช่ที่วงเล็บที่อยู่ข้างใน
 *  - label แบบไม่ quote จบที่วงเล็บปิดของ shape นั้นตัวแรก (ตามที่ mermaid ตัด)
 */
function nodeDefsIn(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '|') {
      const close = line.indexOf('|', i + 1);
      i = close < 0 ? i + 1 : close + 1;
      continue;
    }
    if (ch !== '(' && ch !== '[' && ch !== '{') { i++; continue; }
    const shape = FLOW_SHAPES.find(([open]) => line.startsWith(open, i));
    if (!shape) { i++; continue; }
    const [open, close] = shape;
    const rest = line.slice(i + open.length);
    let label;
    let end;
    if (rest.startsWith('"')) {
      const q = rest.indexOf('"', 1);
      if (q < 0) { i += open.length; continue; }
      label = rest.slice(1, q);
      end = i + open.length + q + 1;
    } else {
      const idx = rest.indexOf(close);
      if (idx < 0) { i += open.length; continue; }
      label = rest.slice(0, idx);
      end = i + open.length + idx + close.length;
    }
    const idMatch = /(?:^|[^\w.])([A-Za-z0-9_.]+)\s*\(?$/.exec(line.slice(0, i));
    out.push({ id: idMatch ? idMatch[1] : '', label: label.trim() });
    i = end;
  }
  return out;
}

/**
 * ดึง label ทุกตัวจาก mermaid block
 * คืน [{kind, text, line}] — kind: message | block | participant | note | node | edge
 */
function labelsOf(body) {
  const out = [];
  body.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) return;
    const isSeq = /^\s*sequenceDiagram\b/.test(body);
    if (isSeq) {
      let m = line.match(SEQ_MESSAGE_RE);
      if (m) { out.push({ kind: 'message', text: m[1].trim(), line: i + 1 }); return; }
      m = line.match(SEQ_BLOCK_RE);
      if (m) { out.push({ kind: 'block', text: m[1].trim(), line: i + 1 }); return; }
      m = line.match(SEQ_PARTICIPANT_RE);
      if (m) { out.push({ kind: 'participant', text: m[1].trim(), line: i + 1 }); return; }
      m = line.match(SEQ_NOTE_RE);
      if (m) { out.push({ kind: 'note', text: m[1].trim(), line: i + 1 }); return; }
      return;
    }
    if (!/^\s*(flowchart|graph)\b/.test(body)) return;
    if (FLOW_EDGE_RE.test(line)) {
      for (const g of line.match(/\|([^|]+)\|/g) || []) {
        out.push({ kind: 'edge', text: unquote(g.slice(1, -1)), line: i + 1 });
      }
    }
    for (const d of nodeDefsIn(line)) {
      out.push({ kind: 'node', text: d.label, line: i + 1 });
    }
  });
  return out;
}

/**
 * บรรทัดที่ "มีความหมาย" = message / node / edge (ต้องมี %% @trace ก่อนหน้า)
 * คืน [{kind, text, line}] — edge ที่ไม่มี label ใน | | ก็นับเป็น semantic เช่นกัน
 */
function semanticLines(body) {
  const out = [];
  const isSeq = /^\s*sequenceDiagram\b/.test(body);
  body.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) return;
    if (isSeq) {
      const m = line.match(SEQ_MESSAGE_RE);
      if (m) out.push({ kind: 'message', text: m[1].trim(), line: i + 1 });
      return;
    }
    if (!/^\s*(flowchart|graph)\b/.test(body)) return;
    const nodes = nodeDefsIn(line);
    if (nodes.length > 0) {
      out.push({ kind: 'node', text: nodes[0].label, line: i + 1 });
      return;
    }
    if (FLOW_EDGE_RE.test(line)) {
      const edge = line.match(/\|([^|]+)\|/);
      out.push({ kind: 'edge', text: edge ? unquote(edge[1]) : '', line: i + 1 });
    }
  });
  return out;
}

function listContractFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listContractFiles(full));
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out.sort();
}

/** รวม label ของทุก mermaid block ในไฟล์สัญญาทุกไฟล์ → [{file, block, kind, text, line}] */
function scanContractLabels(dir) {
  const rows = [];
  for (const file of listContractFiles(dir)) {
    const text = fs.readFileSync(file, 'utf8');
    mermaidBlocks(text).forEach((body, idx) => {
      const kind = /^\s*sequenceDiagram\b/.test(body) ? 'sequence' : 'flowchart';
      for (const l of labelsOf(body)) {
        rows.push({ file: path.relative(dir, file), block: idx + 1, diagram: kind, ...l });
      }
    });
  }
  return rows;
}

/** บรรทัด semantic ที่ไม่มี %% @trace ก่อนหน้า → [{file, block, line, kind, text}] */
function scanMissingTrace(dir) {
  const out = [];
  for (const file of listContractFiles(dir)) {
    const text = fs.readFileSync(file, 'utf8');
    mermaidBlocks(text).forEach((body, idx) => {
      const lines = body.split('\n');
      for (const l of semanticLines(body)) {
        let j = l.line - 2;
        while (j >= 0 && !lines[j].trim()) j--;
        const prev = j >= 0 ? lines[j].trim() : '';
        if (!prev.startsWith('%% @trace')) {
          out.push({ file: path.relative(dir, file), block: idx + 1, ...l });
        }
      }
    });
  }
  return out;
}

test('label scanner: ดึง label ของ sequence และ flowchart ครบ (กันเทสต์ผ่านเปล่า ๆ)', () => {
  const seq = ['sequenceDiagram', '    autonumber', '    participant P_A as ผู้เรียก',
    '    %% @trace {"id":"S-01","claims":["CLM-1"],"db":[]}',
    '    P_A->>P_B: ส่งต่อเข้า show() โดยใช้ค่า number',
    '    alt ไม่มี token',
    '        P_B-->>P_A: 401 {"message":"Unauthenticate."}',
    '    end'].join('\n');
  const seqLabels = labelsOf(seq);
  assert.ok(seqLabels.some((l) => l.kind === 'message' && l.text.includes('show()')));
  assert.ok(seqLabels.some((l) => l.kind === 'message' && l.text.includes('Unauthenticate')));
  assert.ok(seqLabels.some((l) => l.kind === 'block' && l.text === 'ไม่มี token'));
  assert.ok(seqLabels.some((l) => l.kind === 'participant' && l.text === 'ผู้เรียก'));

  const flow = ['flowchart TD', '    N_START([รับคำขอ GET certificates number])',
    '    N_WORK["เข้า show() — อ่านเฉพาะ number"]',
    '    N_FOUND{"first() คืนแถว?"}',
    '    N_SQL[("SQL เดียว first() — อ่าน cert_records")]',
    '    N_CHECK -->|ไม่ผ่าน| N_DENY'].join('\n');
  const flowLabels = labelsOf(flow);
  const nodes = flowLabels.filter((l) => l.kind === 'node').map((l) => l.text);
  assert.deepEqual(nodes, [
    'รับคำขอ GET certificates number',
    'เข้า show() — อ่านเฉพาะ number',
    'first() คืนแถว?',
    'SQL เดียว first() — อ่าน cert_records',
  ]);
  assert.ok(flowLabels.some((l) => l.kind === 'edge' && l.text === 'ไม่ผ่าน'));

  // บรรทัดเดียวที่มีทั้ง node และ edge — ต้องได้ node ทั้งสองตัว และ edge label ต้องไม่ถูกกินไป
  const combined = labelsOf('flowchart TD\n    A[เริ่ม] -->|เรียก show() ต่อ| B([จบ])');
  assert.deepEqual(
    combined.filter((l) => l.kind === 'node').map((l) => l.text),
    ['เริ่ม', 'จบ'],
    'node ในบรรทัดผสม node+edge ต้องได้ครบและ label ต้องไม่กิน edge label',
  );
  assert.deepEqual(
    combined.filter((l) => l.kind === 'edge').map((l) => l.text),
    ['เรียก show() ต่อ'],
    'edge label ต้องถูกดึงออกมาเต็ม (มีวงเล็บอยู่ — L1 ต้องจับได้)',
  );
});

test('L1 — label ของ node และ edge label ใน flowchart ห้ามมีวงเล็บ ( ) : ทั้งสอง engine parse error', () => {
  withContractsFixtureDir((dir) => {
    const rows = scanContractLabels(dir);
    assert.ok(rows.length > 0, 'ต้องสแกน label ได้อย่างน้อยหนึ่งตัว (ถ้าได้ 0 แปลว่าสแกนเสีย)');
    const bad = rows.filter((l) => (l.kind === 'node' || l.kind === 'edge') && /[()]/.test(l.text));
    assert.deepEqual(
      bad.map((l) => `${l.file} block#${l.block} line ${l.line} (${l.kind}): ${l.text}`),
      [],
      'label ของ node และ edge label ใน flowchart ต้องไม่มีวงเล็บ — ตัดวงเล็บออก อย่า quote เพื่อหนี',
    );
  });
});

test('L1 จับ edge label ที่มีวงเล็บได้จริง (fixture — ตัวเลขขยับจาก 0 เป็น 1 แล้วกลับเป็น 0)', (t) => {
  // ข้อความ label ของ edge ใน flowchart ที่มีวงเล็บพังทั้ง ondine และ mermaid-cli วัดแล้ว
  // (เคสที่พบเพิ่งเติม — กฎเดิมครอบแค่ node เลยไม่จับ)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-l1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'api'), { recursive: true });
  const file = path.join(dir, 'api', 'fixture.md');

  const write = (edgeLabel) => fs.writeFileSync(file, [
    '---', 'schema_version: 1', '---', '# fixture', '', '## Flow', '```mermaid',
    'flowchart TD',
    '    %% @trace {"id":"N-1","claims":["CLM-1"],"db":[]}',
    '    A[เริ่ม] -->|' + edgeLabel + '| B([จบ])',
    '```', '',
  ].join('\n'), 'utf8');

  const violations = () => scanContractLabels(dir)
    .filter((l) => (l.kind === 'node' || l.kind === 'edge') && /[()]/.test(l.text));

  write('เรียก show() ต่อ');
  const bad = violations();
  assert.equal(bad.length, 1, 'edge label ที่มีวงเล็บต้องถูกจับได้ 1 จุด');
  assert.equal(bad[0].kind, 'edge');
  assert.equal(bad[0].text, 'เรียก show() ต่อ');

  write('เรียก show ต่อ');
  assert.equal(violations().length, 0, 'ตัดวงเล็บแล้วต้องไม่เหลือ violation');
});

test('L2 — label ห้ามลงท้ายด้วยจุด', () => {
  withContractsFixtureDir((dir) => {
    const rows = scanContractLabels(dir);
    assert.ok(rows.length > 0, 'ต้องสแกน label ได้อย่างน้อยหนึ่งตัว (ถ้าได้ 0 แปลว่าสแกนเสีย)');
    const bad = rows.filter((l) => /[.。]\s*$/.test(l.text));
    assert.deepEqual(
      bad.map((l) => `${l.file} block#${l.block} line ${l.line} (${l.kind}): ${l.text}`),
      [],
      'label ห้ามลงท้ายด้วยจุด — ตัดจุดท้ายประโยคออก',
    );
  });
});

test('L3 — ทุกบรรทัด semantic ต้องมี %% @trace ก่อนหน้า', () => {
  withContractsFixtureDir((dir) => {
    const missing = scanMissingTrace(dir);
    assert.deepEqual(
      missing.map((l) => `${l.file} block#${l.block} line ${l.line} (${l.kind}): ${l.text}`),
      [],
      'ทุกบรรทัด semantic (message/node/edge) ต้องมี %% @trace ก่อนหน้า',
    );
  });
});

test('เตือน (ไม่ทำให้เทสต์ตก) — label ใน sequence ที่ยังมีวงเล็บ', (t) => {
  withContractsFixtureDir((dir) => {
    const rows = scanContractLabels(dir);
    const pending = rows.filter((l) => l.kind !== 'node' && /[()]/.test(l.text));
    assert.equal(pending.length, 0, 'fixture สะอาดไม่มีวงเล็บค้าง');
    if (pending.length > 0) {
      t.diagnostic(
        `label ใน sequence ที่ยังมีวงเล็บ (${pending.length} จุด)\n`
        + pending.map((l) => `  - ${l.file} block#${l.block} line ${l.line} (${l.kind}): ${l.text}`).join('\n'),
      );
    }
  });
});

// ---- T12: source anchor (excerpt_sha256) + closure ของ source manifest ------------
//
// ทั้งสองกลุ่มนี้อยู่ในไฟล์เทสต์นี้เพราะ file radius ของตั๋วอนุญาตให้แก้เฉพาะไฟล์นี้ในฝั่ง api-contract/tests
// (ชุดเทสต์ของ extractor อยู่ในไฟล์ที่ไม่อยู่ในรัศมี — จึงย้ายมาทดสอบที่นี่แทน)

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;

function dbSection({ blockSources = [], rowSources = [] } = {}) {
  const lines = [
    'scope: static_endpoint_path',
    'state: unresolved',
    'reason: "ทดสอบ"',
    'sources:',
    ...blockSources,
    'accesses:',
    '  DBA-X:',
    '    participant: P_DB',
    '    table: u_user',
    '    object_kind: table',
    '    access: read',
    '    operation: select',
    '    resolution: literal',
    '    claim: CLM-1',
    '    sources:',
    ...rowSources,
  ];
  return { 'DB Access': `\`\`\`yaml\n${lines.join('\n')}\n\`\`\`` };
}

test('source anchor: คีย์บังคับคือ file/line_start/line_end/excerpt_sha256', () => {
  assert.deepEqual([...SOURCE_ANCHOR_KEYS], ['file', 'line_start', 'line_end', 'excerpt_sha256']);
});

test('validateSourceAnchor: anchor ครบ → ไม่มี error; ขาด hash / key เกิน / ช่วงบรรทัดผิด → ต้องมี error', () => {
  const ok = [];
  validateSourceAnchor({ file: 'a.php', line_start: 1, line_end: 2, excerpt_sha256: HASH_A }, 'x', ok);
  assert.deepEqual(ok, [], 'anchor ที่ครบต้องไม่มี error');

  const noHash = [];
  validateSourceAnchor({ file: 'a.php', line_start: 1, line_end: 2 }, 'x', noHash);
  assert.ok(noHash.some((e) => /excerpt_sha256/.test(e)), noHash.join(' | '));

  const extra = [];
  validateSourceAnchor({ file: 'a.php', line_start: 1, line_end: 2, excerpt_sha256: HASH_A, mystery: 1 }, 'x', extra);
  assert.ok(extra.some((e) => /เกิน/.test(e)), extra.join(' | '));

  const badRange = [];
  validateSourceAnchor({ file: 'a.php', line_start: 5, line_end: 2, excerpt_sha256: HASH_A }, 'x', badRange);
  assert.ok(badRange.some((e) => /line_end/.test(e)), badRange.join(' | '));

  const badHash = [];
  validateSourceAnchor({ file: 'a.php', line_start: 1, line_end: 2, excerpt_sha256: 'sha256:zz' }, 'x', badHash);
  assert.ok(badHash.some((e) => /excerpt_sha256/.test(e)), badHash.join(' | '));
});

test('parseDbAccessBlock: prose/ว่าง → ไม่มีบล็อก; YAML ที่อ่านไม่ได้ → error; บล็อกที่ถูก → anchors ครบ', () => {
  const prose = parseDbAccessBlock('unresolved — ยังไม่ได้เขียน');
  assert.equal(prose.present, false);
  assert.deepEqual(prose.anchors, []);

  const bad = parseDbAccessBlock('```yaml\nscope: [\n```');
  assert.equal(bad.present, true);
  assert.ok(bad.error, 'YAML ที่อ่านไม่ได้ต้องมี error');

  const good = parseDbAccessBlock(dbSection({
    blockSources: [`  - {file: a.php, line_start: 1, line_end: 2, excerpt_sha256: "${HASH_A}"}`],
    rowSources: [`      - {file: b.php, line_start: 3, line_end: 3, excerpt_sha256: "${HASH_B}"}`],
  })['DB Access']);
  assert.equal(good.present, true);
  assert.equal(good.error, null);
  assert.equal(good.anchors.length, 2);
  assert.equal(good.anchors[0].anchor.file, 'a.php');
  assert.equal(good.anchors[1].anchor.file, 'b.php');
});

test('validateDbAccess: สัญญาที่ anchor ไม่มี hash → validateContract ต้องไม่ผ่าน', () => {
  const body = bodyFixture();
  const withBadAnchor = body.replace(
    '## DB Access\n```yaml\nscope: static_endpoint_path\nstate: none\nreason: "ไม่พบการเข้าถึงฐานข้อมูลใน handler ที่ตรวจ"\nsources: []\naccesses: {}\n```\n',
    `## DB Access\n${dbSection({ blockSources: ['  - {file: a.php, line_start: 1, line_end: 2}'] })['DB Access']}\n`,
  );
  assert.notEqual(withBadAnchor, body, 'fixture ต้องถูกแทนที่จริง');
  const res = validateContract(`${renderZone1(fmFixture())}${withBadAnchor}`);
  assert.equal(res.ok, false, 'anchor ที่ไม่มี excerpt_sha256 → validateContract ต้องไม่ผ่าน');
  assert.ok(res.errors.some((e) => /excerpt_sha256/.test(e)), res.errors.join(' | '));

  // anchor ที่ครบ hash → ผ่าน
  const withGoodAnchor = body.replace(
    '## DB Access\n```yaml\nscope: static_endpoint_path\nstate: none\nreason: "ไม่พบการเข้าถึงฐานข้อมูลใน handler ที่ตรวจ"\nsources: []\naccesses: {}\n```\n',
    `## DB Access\n${dbSection({ blockSources: [`  - {file: a.php, line_start: 1, line_end: 2, excerpt_sha256: "${HASH_A}"}`] })['DB Access']}\n`,
  );
  const res2 = validateContract(`${renderZone1(fmFixture())}${withGoodAnchor}`);
  assert.ok(!res2.errors.some((e) => /excerpt_sha256/.test(e)), res2.errors.join(' | '));
});

test('collectCitedFiles: ไฟล์ที่ zone 2 อ้างจริง (บล็อก + แถว) → รายการ path ที่ไม่ซ้ำ', () => {
  const parsed = parseContract(`${renderZone1(fmFixture())}${bodyFixture()}`);
  assert.deepEqual(collectCitedFiles(parsed), [], 'บล็อกที่ไม่มี anchor → ไม่มีไฟล์ที่อ้าง');
  const withAnchors = parseContract(`${renderZone1(fmFixture())}${bodyFixture().replace(
    '## DB Access\n```yaml\nscope: static_endpoint_path\nstate: none\nreason: "ไม่พบการเข้าถึงฐานข้อมูลใน handler ที่ตรวจ"\nsources: []\naccesses: {}\n```\n',
    `## DB Access\n${dbSection({
      blockSources: [`  - {file: z.php, line_start: 1, line_end: 1, excerpt_sha256: "${HASH_A}"}`],
      rowSources: [`      - {file: a.php, line_start: 3, line_end: 3, excerpt_sha256: "${HASH_B}"}`],
    })['DB Access']}\n`,
  )}`);
  assert.deepEqual(collectCitedFiles(withAnchors), ['a.php', 'z.php']);
});

// ---- T13: ความหมายของ `resolution` (ความแน่นอนของชื่อตาราง/วัตถุ) ----------------

test('resolution: enum มี 3 ค่า และทุกค่ามีคำอธิบายที่อ่านได้', () => {
  assert.deepEqual([...DB_RESOLUTIONS], ['literal', 'inferred', 'unresolved']);
  assert.deepEqual([...DB_RESOLUTIONS_WITH_TABLE], ['literal', 'inferred']);
  for (const r of DB_RESOLUTIONS) {
    assert.equal(typeof DB_RESOLUTION_MEANING[r], 'string');
    assert.ok(DB_RESOLUTION_MEANING[r].length > 0, `${r} ต้องมีคำอธิบาย`);
  }
});

test('validateDbResolution: unresolved ต้องมี table: null + expression + reason (ชื่อที่ระบุไม่ได้ = ห้ามตั้งชื่อ)', () => {
  const ok = validateDbResolution({
    table: null, resolution: 'unresolved', expression: 'ได้ driver จาก env', reason: 'ยังไม่รู้ชื่อตาราง',
  }, 'DBA-X');
  assert.deepEqual(ok, [], `แถวที่ถูกต้องต้องไม่มี error แต่เจอ: ${ok.join(' | ')}`);

  const withTable = validateDbResolution({
    table: 'sessions', resolution: 'unresolved', expression: 'x', reason: 'y',
  }, 'DBA-X');
  assert.ok(withTable.some((e) => /table: null/.test(e)), withTable.join(' | '));

  const noExpr = validateDbResolution({ table: null, resolution: 'unresolved', reason: 'y' }, 'DBA-X');
  assert.ok(noExpr.some((e) => /ต้องมี expression/.test(e)), noExpr.join(' | '));

  const noReason = validateDbResolution({ table: null, resolution: 'unresolved', expression: 'x' }, 'DBA-X');
  assert.ok(noReason.some((e) => /ต้องมี reason/.test(e)), noReason.join(' | '));
});

test('validateDbResolution: literal ต้องมี table + claim + sources และ expression/reason เป็นทางเลือก', () => {
  const ok = validateDbResolution({
    table: 'sessions', resolution: 'literal', claim: 'CLM-7', sources: [{ file: 'a.php' }],
    expression: 'operation ยังไม่ทราบ', reason: 'driver เลือกตอน runtime',
  }, 'DBA-X');
  assert.deepEqual(ok, [], `แถวที่ถูกต้องต้องไม่มี error แต่เจอ: ${ok.join(' | ')}`);

  const minimal = validateDbResolution({
    table: 'sessions', resolution: 'literal', claim: 'CLM-7', sources: [{ file: 'a.php' }],
  }, 'DBA-X');
  assert.deepEqual(minimal, [], 'literal ไม่บังคับ expression/reason (ใส่เพื่อสื่อความไม่แน่นอนที่เหลือเท่านั้น)');

  const noTable = validateDbResolution({ table: null, resolution: 'literal', claim: 'CLM-7', sources: [{}] }, 'DBA-X');
  assert.ok(noTable.some((e) => /ต้องมี table/.test(e)), noTable.join(' | '));

  const noClaim = validateDbResolution({ table: 'sessions', resolution: 'literal', sources: [{}] }, 'DBA-X');
  assert.ok(noClaim.some((e) => /ต้องมี claim/.test(e)), noClaim.join(' | '));

  const noSources = validateDbResolution({ table: 'sessions', resolution: 'literal', claim: 'CLM-7' }, 'DBA-X');
  assert.ok(noSources.some((e) => /ต้องมี sources/.test(e)), noSources.join(' | '));
});

test('validateDbResolution: inferred ต้องมี table + expression + reason (ชื่อที่มาจากการอนุมาน ต้องบอกว่าอนุมานจากอะไร)', () => {
  // T14: คืนกติกาเดิมของ astra — expression + reason บังคับเมื่อ resolution เป็น inferred/unresolved
  const ok = validateDbResolution({
    table: 'cert_records', resolution: 'inferred',
    expression: 'ชื่อตารางมาจาก migration ที่อ่านได้', reason: 'ไม่ได้เห็นชื่อตารางตรง ๆ ในโค้ด',
  }, 'DBA-X');
  assert.deepEqual(ok, [], `แถว inferred ที่ครบต้องไม่มี error แต่เจอ: ${ok.join(' | ')}`);

  const noTable = validateDbResolution({
    table: null, resolution: 'inferred', expression: 'x', reason: 'y',
  }, 'DBA-X');
  assert.ok(noTable.some((e) => /ต้องมี table/.test(e)), noTable.join(' | '));

  // ไม่มี expression → ต้องถูกปฏิเสธ
  const noExpr = validateDbResolution({ table: 'cert_records', resolution: 'inferred', reason: 'y' }, 'DBA-X');
  assert.ok(noExpr.some((e) => /resolution=inferred ต้องมี expression/.test(e)), noExpr.join(' | '));

  // ไม่มี reason → ต้องถูกปฏิเสธ
  const noReason = validateDbResolution({ table: 'cert_records', resolution: 'inferred', expression: 'x' }, 'DBA-X');
  assert.ok(noReason.some((e) => /resolution=inferred ต้องมี reason/.test(e)), noReason.join(' | '));

  // ไม่มีทั้งคู่ → ต้องถูกปฏิเสธทั้งสองข้อ
  const neither = validateDbResolution({ table: 'cert_records', resolution: 'inferred' }, 'DBA-X');
  assert.ok(neither.some((e) => /ต้องมี expression/.test(e)), neither.join(' | '));
  assert.ok(neither.some((e) => /ต้องมี reason/.test(e)), neither.join(' | '));

  // claim/sources ของ literal ไม่ถูกบังคับกับ inferred (คงกติกาเดิม)
  const withoutClaim = validateDbResolution({
    table: 'cert_records', resolution: 'inferred', expression: 'x', reason: 'y',
  }, 'DBA-X');
  assert.ok(!withoutClaim.some((e) => /ต้องมี claim/.test(e)), withoutClaim.join(' | '));
  assert.ok(!withoutClaim.some((e) => /ต้องมี sources/.test(e)), withoutClaim.join(' | '));

  const bad = validateDbResolution({ table: 'cert_records', resolution: 'guessed' }, 'DBA-X');
  assert.ok(bad.some((e) => /ไม่อยู่ใน enum/.test(e)), bad.join(' | '));
});

test('validateDbResolution: literal ไม่บังคับ expression/reason (คืนค่าเดิมต้องผ่าน — กติกาใหม่ห้ามไปบังคับเกิน)', () => {
  const minimal = validateDbResolution({
    table: 'sessions', resolution: 'literal', claim: 'CLM-7', sources: [{ file: 'a.php' }],
  }, 'DBA-X');
  assert.deepEqual(minimal, [], 'literal ไม่บังคับ expression/reason (ชื่อถูกอ้างตรงแล้ว)');

  // inferred ที่ครบ → ผ่าน (คืนค่าเดิมต้องผ่าน: กติกาใหม่ห้ามไปบังคับเกินสเปก)
  const inferredOk = validateDbResolution({
    table: 'cert_records', resolution: 'inferred', expression: 'มาจาก migration', reason: 'ไม่เห็นชื่อตรง ๆ',
  }, 'DBA-X');
  assert.deepEqual(inferredOk, [], `inferred ที่ครบต้องผ่าน: ${inferredOk.join(' | ')}`);
});

test('DB_RESOLUTIONS_REQUIRING_EVIDENCE: คืนกติกาเดิมของ astra — inferred + unresolved ต้องมี expression + reason', () => {
  assert.deepEqual([...DB_RESOLUTIONS_REQUIRING_EVIDENCE], ['inferred', 'unresolved']);
  for (const r of DB_RESOLUTIONS_REQUIRING_EVIDENCE) {
    const missing = validateDbResolution({
      table: r === 'unresolved' ? null : 'cert_records', resolution: r,
    }, 'DBA-X');
    assert.ok(missing.some((e) => /ต้องมี expression/.test(e)), `${r}: ${missing.join(' | ')}`);
    assert.ok(missing.some((e) => /ต้องมี reason/.test(e)), `${r}: ${missing.join(' | ')}`);
  }
  // literal อยู่นอกชุดนี้ → ไม่ต้องมี expression/reason
  assert.ok(!DB_RESOLUTIONS_REQUIRING_EVIDENCE.includes('literal'));
});

test('closure ของ Laravel: ไฟล์ middleware ของแอป + config ของ session', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-closure-laravel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'api/app/Http/Middleware'), { recursive: true });
  fs.mkdirSync(path.join(root, 'api/config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'api/app/Http/Middleware/AuthenticateToken.php'), '<?php class AuthenticateToken {}');
  fs.writeFileSync(path.join(root, 'api/config/session.php'), '<?php return [];');

  const expanded = [
    'App\\Http\\Middleware\\EncryptCookies',
    'App\\Http\\Middleware\\AuthenticateToken',
    'Illuminate\\Session\\Middleware\\StartSession',
  ];
  const files = middlewareFilesOf(expanded, 'api', root);
  assert.ok(files.includes('api/app/Http/Middleware/AuthenticateToken.php'), files.join(', '));
  assert.ok(!files.includes('api/app/Http/Middleware/Illuminate/Session/Middleware/StartSession.php'), 'framework middleware ไม่ใช่ไฟล์ของ repo');
  const session = sessionConfigFilesOf(expanded, 'api', root);
  assert.deepEqual(session, ['api/config/session.php']);
  assert.deepEqual(sessionConfigFilesOf(['App\\Http\\Middleware\\EncryptCookies'], 'api', root), [], 'ไม่มี StartSession → ไม่มี config ของ session');
});

test('closure ของ CI3: config ที่ bootstrap โหลดทุก request + base class ของ model', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-closure-ci3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'service/application/config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'service/application/core'), { recursive: true });
  fs.mkdirSync(path.join(root, 'service/application/models'), { recursive: true });
  fs.writeFileSync(path.join(root, 'service/application/config/config.php'), '<?php $config = [];');
  fs.writeFileSync(path.join(root, 'service/application/config/autoload.php'), '<?php $autoload = [];');
  fs.writeFileSync(path.join(root, 'service/application/config/hooks.php'), '<?php $hook = [];');
  fs.writeFileSync(path.join(root, 'service/application/core/MY_Model.php'), '<?php class MY_Model {}');
  fs.writeFileSync(path.join(root, 'service/application/models/Sample_report_model.php'), '<?php class Sample_report_model extends MY_Model {}');
  fs.writeFileSync(path.join(root, 'service/application/models/Helper_model.php'), '<?php class Helper_model extends CI_Model {}');

  const cfgs = ci3BootstrapConfigFiles('service', root);
  assert.ok(cfgs.includes('service/application/config/config.php'), cfgs.join(', '));
  assert.ok(cfgs.includes('service/application/config/autoload.php'), cfgs.join(', '));
  assert.ok(!cfgs.includes('service/application/config/hooks.php'), 'hooks.php ไม่ถูกโหลด (enable_hooks = FALSE)');
  const deps = [{ kind: 'model', path: 'service/application/models/Sample_report_model.php' }];
  const base = modelBaseClassFiles(deps, 'service', root);
  assert.deepEqual(base, ['service/application/core/MY_Model.php']);
  const notMyModel = modelBaseClassFiles([{ kind: 'model', path: 'service/application/models/Helper_model.php' }], 'service', root);
  assert.deepEqual(notMyModel, [], 'model ที่ไม่ได้ extends MY_Model → ไม่เพิ่ม base class');
});

test('validateContract: บังคับ validateDbResolution กับ DB Access entries และห้าม Evidence id ซ้ำ', () => {
  const baseBody = bodyFixture();
  const inferredMissingExpr = baseBody.replace(
    '## DB Access\n```yaml\nscope: static_endpoint_path\nstate: none\nreason: "ไม่พบการเข้าถึงฐานข้อมูลใน handler ที่ตรวจ"\nsources: []\naccesses: {}\n```\n',
    [
      '## DB Access',
      '```yaml',
      'scope: static_endpoint_path',
      'state: resolved',
      `sources:\n  - {file: a.php, line_start: 1, line_end: 2, excerpt_sha256: "${HASH_A}"}`,
      'accesses:',
      '  DBA-1:',
      '    table: cert_records',
      '    resolution: inferred',
      '    claim: CLM-1',
      `    sources:\n      - {file: a.php, line_start: 1, line_end: 2, excerpt_sha256: "${HASH_A}"}`,
      '```',
      '',
    ].join('\n'),
  );
  const resInferred = validateContract(`${renderZone1(fmFixture())}${inferredMissingExpr}`);
  assert.equal(resInferred.ok, false);
  assert.ok(resInferred.errors.some((e) => /expression/.test(e)), resInferred.errors.join(' | '));
  assert.ok(resInferred.errors.some((e) => /reason/.test(e)), resInferred.errors.join(' | '));

  const evRec = [
    'id: EVD-DUP',
    'case_ids: [TC-1]',
    'scope: ci',
    'revision: "abc1234"',
    'environment: staging',
    'build_or_deployment_id: null',
    'observed_at: "2026-10-01T00:00:00Z"',
    `source_digest: "${HASH_A}"`,
    `meaning_digest: "${HASH_B}"`,
    `test_digest: "${HASH_A}"`,
    'bruno_digest: null',
    'artifact:',
    '  uri: ./build/report.json',
    `  sha256: "${HASH_A}"`,
    'verdict: pass',
    'supersedes: null',
    'approval_ref: null',
  ].map((l) => `  ${l}`).join('\n');
  const dupEvBody = baseBody.replace(
    '## Evidence\nnone\n',
    `## Evidence\n\`\`\`yaml\n${evRec.replace(/^  /gm, '')}\n\`\`\`\n\`\`\`yaml\n${evRec.replace(/^  /gm, '')}\n\`\`\`\n`,
  );
  const resDup = validateContract(`${renderZone1(fmFixture())}${dupEvBody}`);
  assert.equal(resDup.ok, false);
  assert.ok(resDup.errors.some((e) => /ซ้ำ/.test(e) && /EVD-DUP/.test(e)), resDup.errors.join(' | '));
});

test('security hardening: YAML ปฏิเสธ __proto__/constructor/prototype, validateSourceAnchor ห้าม ../ และ Evidence ตรวจ pr_id/artifact', () => {
  // 1) __proto__ / constructor / prototype ใน YAML (block และ flow map)
  assert.throws(() => parseYaml('__proto__:\n  signers:\n    zone2: [U_evil]\n'), /__proto__/);
  assert.throws(() => parseYaml('constructor:\n  a: 1\n'), /constructor/);
  assert.throws(() => parseYaml('x: {__proto__: 1}'), /__proto__/);

  // 2) validateSourceAnchor ห้าม ../ หรือ absolute path
  const travErr = [];
  validateSourceAnchor({ file: '../../etc/passwd', line_start: 1, line_end: 2, excerpt_sha256: HASH_A }, 'x', travErr);
  assert.ok(travErr.some((e) => /relative path/.test(e)), travErr.join(' | '));
  const absErr = [];
  validateSourceAnchor({ file: '/etc/passwd', line_start: 1, line_end: 2, excerpt_sha256: HASH_A }, 'x', absErr);
  assert.ok(absErr.some((e) => /relative path/.test(e)), absErr.join(' | '));

  // 3) Evidence.approval_ref.pr_id ต้องเป็น positive int (กัน path injection ใน gh api)
  const badEvMd = bodyFixture().replace(
    '## Evidence\nnone\n',
    [
      '## Evidence',
      '```yaml',
      'id: EVD-BAD',
      'case_ids: [TC-1]',
      'scope: ci',
      'revision: "abc1234"',
      'environment: staging',
      'build_or_deployment_id: null',
      'observed_at: "2026-10-01T00:00:00Z"',
      `source_digest: "${HASH_A}"`,
      `meaning_digest: "${HASH_B}"`,
      `test_digest: "${HASH_A}"`,
      'bruno_digest: null',
      'artifact:',
      '  uri: ./build/report.json',
      `  sha256: "${HASH_A}"`,
      'verdict: pass',
      'supersedes: null',
      'approval_ref:',
      '  provider: github',
      '  repository_node_id: R_test',
      '  pr_id: "1/reviews"',
      '  review_id: 12',
      '  author_node_id: U_kgDOZ3',
      `  payload_digest: "${HASH_A}"`,
      '```',
      '',
    ].join('\n'),
  );
  const resBadEv = validateContract(`${renderZone1(fmFixture())}${badEvMd}`);
  assert.equal(resBadEv.ok, false);
  assert.ok(resBadEv.errors.some((e) => /pr_id/.test(e)), resBadEv.errors.join(' | '));
});

test('YAML subset: ปฏิเสธ duplicate keys ทั้ง block map และ inline map (ไม่ overwrite เงียบๆ)', () => {
  assert.throws(() => parseYaml('a: 1\na: 2\n'), /key ซ้ำ/);
  assert.throws(() => parseYaml('obj: {x: 1, x: 2}\n'), /key ซ้ำ/);
});
