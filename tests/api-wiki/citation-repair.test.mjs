import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyAll, tierOf } from '../../plugins/tmux-teams/skills/api-contract/scripts/verify-claim.mjs';
import { generateCitationReport } from '../../plugins/tmux-teams/skills/api-wiki/scripts/citation-report.mjs';

function makeFixture(root) {
  const contractsDir = path.join(root, 'docs', 'api', 'contracts', 'api');
  fs.mkdirSync(contractsDir, { recursive: true });
  const targetFile = path.join(root, 'src', 'Foo.php');
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, '<?php\nline2\nline3\nline4\n');
  const md = `---
schema_version: 1
app_id: x
endpoint: "GET /x"
domain: null
route:
  name: null
  declarations: []
  handler:
    kind: convention
    symbol: x
    file: src/Foo.php
    line: 1
  implicit_from: null
middleware:
  global: []
  declared: []
  expanded: []
  priority: []
files:
  - src/Foo.php
tests: []
test_files: []
test_binding: unresolved
bruno: absent
source_digest: "sha256:0000"
test_digest: "sha256:0000"
bruno_digest: null
extractor_version: v1
extraction:
  state: resolved_static
  reasons: []
  runtime_check: not_run
---
# GET /x

## ELI5
x

## ELI10
- x

## ELI15
x

## Expert
- CLM-1 — claim at src/Foo.php:2
- CLM-2 — out of range src/Foo.php:10-12
- CLM-3 — multi range src/Foo.php:1,3

## Request and Response
x

## Sequence
x

## DB Access
\`\`\`yaml
scope: static_endpoint_path
state: resolved
reason: null
sources: []
accesses: {}
\`\`\`

## Flow
x

## Internal and External
x

## Reads and Writes
x

## Preconditions and Postconditions
x

## Rules
x

## Permissions and Side Effects
x

## Logging
x

## Failure Cases
x

## Test Cases
x

## Certification
none

## Evidence
none
`;
  fs.writeFileSync(path.join(contractsDir, 'test.md'), md);
}

test('verify-claim extracts citations and detects mismatch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-'));
  makeFixture(root);
  const { counts, claims } = verifyAll(root);
  assert.equal(counts.total, 3, 'should extract 3 citations');
  const verdicts = claims.map((c) => c.verdict).sort();
  // src/Foo.php:2 valid -> match; :10-12 out of range -> mismatch; :1,3 valid -> match
  assert.equal(counts.mismatch, 1, 'one mismatch expected');
  assert.equal(counts.match, 2, 'two matches expected');
});

test('verify-claim CLI --enforce fails closed when mismatches remain', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-enforce-'));
  makeFixture(root);
  const { spawnSync } = await import('node:child_process');
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugins/tmux-teams/skills/api-contract/scripts/verify-claim.mjs');
  const reportOnly = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  const enforced = spawnSync(process.execPath, [script, '--root', root, '--enforce'], { encoding: 'utf8' });
  assert.equal(reportOnly.status, 0, 'report mode remains informational');
  assert.equal(enforced.status, 1, 'enforce mode must fail on a confirmed mismatch');
  assert.match(enforced.stderr, /mismatch 1 > 0/);
});

test('verify-claim CLI --enforce passes when all citations match', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-enforce-pass-'));
  makeFixture(root);
  const contract = path.join(root, 'docs', 'api', 'contracts', 'api', 'test.md');
  fs.writeFileSync(contract, fs.readFileSync(contract, 'utf8').replace('src/Foo.php:10-12', 'src/Foo.php:2-3'));
  const { spawnSync } = await import('node:child_process');
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugins/tmux-teams/skills/api-contract/scripts/verify-claim.mjs');
  const result = spawnSync(process.execPath, [script, '--root', root, '--enforce'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('verify-claim reports unverifiable for ambiguous basename', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit2-'));
  const contractsDir = path.join(root, 'docs', 'api', 'contracts', 'api');
  fs.mkdirSync(contractsDir, { recursive: true });
  const a = path.join(root, 'a', 'Foo.php');
  const b = path.join(root, 'b', 'Foo.php');
  fs.mkdirSync(path.dirname(a), { recursive: true });
  fs.mkdirSync(path.dirname(b), { recursive: true });
  fs.writeFileSync(a, 'x\n');
  fs.writeFileSync(b, 'x\n');
  const md = contractShell('- CLM-1 — ambiguous Foo.php:1')
    .replace('    file: src/Foo.php\n    line: 1', '    file: a/Foo.php\n    line: 1')
    .replace('files:\n  - src/Foo.php', 'files:\n  - a/Foo.php\n  - b/Foo.php');
  fs.writeFileSync(path.join(contractsDir, 't.md'), md);
  const { counts, claims } = verifyAll(root);
  assert.equal(counts.total, 1, 'should extract the single citation');
  assert.equal(counts.unverifiable, 1, 'ambiguous basename across two files must be unverifiable');
  assert.equal(claims[0].verdict, 'unverifiable');
});

// shell สัญญาครบ 18 หัวข้อ — ใช้ร่วมกับเทสพฤติกรรม content/negative check
function contractShell(expertBody) {
  return `---
schema_version: 1
app_id: x
endpoint: "GET /x"
domain: null
route:
  name: null
  declarations: []
  handler:
    kind: convention
    symbol: x
    file: src/Foo.php
    line: 1
  implicit_from: null
middleware:
  global: []
  declared: []
  expanded: []
  priority: []
files:
  - src/Foo.php
tests: []
test_files: []
test_binding: unresolved
bruno: absent
source_digest: "sha256:0000"
test_digest: "sha256:0000"
bruno_digest: null
extractor_version: v1
extraction:
  state: resolved_static
  reasons: []
  runtime_check: not_run
---
# GET /x

## ELI5
x

## ELI10
- x

## ELI15
x

## Expert
${expertBody}

## Request and Response
x

## Sequence
x

## DB Access
\`\`\`yaml
scope: static_endpoint_path
state: resolved
reason: null
sources: []
accesses: {}
\`\`\`

## Flow
x

## Internal and External
x

## Reads and Writes
x

## Preconditions and Postconditions
x

## Rules
x

## Permissions and Side Effects
x

## Logging
x

## Failure Cases
x

## Test Cases
x

## Certification
none

## Evidence
none
`;
}

function verdictFor(root, expertBody) {
  const contractsDir = path.join(root, 'docs', 'api', 'contracts', 'api');
  fs.mkdirSync(contractsDir, { recursive: true });
  fs.writeFileSync(path.join(contractsDir, 't.md'), contractShell(expertBody));
  const { claims } = verifyAll(root);
  return claims;
}

test('token อยู่คนละบรรทัดในไฟล์เดียวกัน = mismatch (แก้เลขบรรทัด)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit3-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Foo.php'), '<?php\n$hash = hash_equals($a, $b);\n$password = password_verify($p, $h);\n');
  const ok = verdictFor(root, '- CLM-1 — เทียบด้วย `hash_equals` ที่ src/Foo.php:2');
  assert.equal(ok[0].verdict, 'match');
  const bad = verdictFor(root, '- CLM-1 — เทียบด้วย `password_verify` ที่ src/Foo.php:2');
  assert.equal(bad[0].verdict, 'mismatch', 'token อยู่บรรทัด 3 แต่อ้างบรรทัด 2');
  assert.match(bad[0].actual, /password_verify/);
});

test('token ไม่มีในไฟล์เลย = unverifiable (type/prose หรือผิดไฟล์)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit6-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Foo.php'), '<?php\n$hash = hash_equals($a, $b);\n');
  const claims = verdictFor(root, '- CLM-1 — ต้องเป็น `DateTimeInterface` ที่ src/Foo.php:2');
  assert.equal(claims[0].verdict, 'unverifiable');
  assert.match(claims[0].actual, /ไม่พบในไฟล์เลย/);
});

test('negative claim with named token: absence verified, presence is mismatch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit4-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Foo.php'), '<?php\n$a = 1;\nlog_query($a);\n');
  const absent = verdictFor(root, '- CLM-1 — อ่าน src/Foo.php:2 แล้วไม่มี `this->db`');
  assert.equal(absent[0].verdict, 'match');
  const present = verdictFor(root, '- CLM-1 — อ่าน src/Foo.php:2-3 แล้วไม่มี `log_query`');
  assert.equal(present[0].verdict, 'mismatch');
  assert.match(present[0].actual, /ปฏิเสธ/);
});

test('grep/exit words no longer mark a positive claim unverifiable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit5-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Foo.php'), '<?php\nreturn 0;\n');
  const claims = verdictFor(root, '- CLM-1 — ตรวจด้วย grep exit 0 แล้ว ที่ src/Foo.php:2');
  assert.equal(claims[0].verdict, 'match', 'same-line grep/exit must not flip to negative');
});

// ── kind taxonomy (2026-11-17) ────────────────────────────────────────────────
// ตัวเลข mismatch ก้อนเดียวทำให้ตัดสินใจผิดทิศ: 7,621 ที่รายงานรวมของที่ต่างกัน 4 แบบ
//   - call-site (2,287): อ้าง "จุดที่เรียกใช้" ซึ่งเป็นวิธีอ้างที่ชอบ ไม่ใช่ความผิด
//   - line-drift (4,844): identifier อยู่ในไฟล์เดียวกัน แต่ไม่ใช่ช่วงบรรทัดที่อ้าง
//   - identifier absent (2,114): ชื่อไม่มีในไฟล์ที่อ้างเลย = ความเสี่ยงจริง
//   - negative/line-only: ประเภทของตัวเอง
// เทสต์นี้ล็อกว่าแต่ละ verdict พา kind ที่แยกได้จริง ไม่ยุบกลับเป็นก้อนเดียว
test('verify-claim: call-site citation is its own kind, not lumped into line drift', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-kind-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Foo.php'),
    '<?php\nfunction helperThing($x) {\n  return $x;\n}\n$y = helperThing(1);\n');
  const claims = verdictFor(root, '- CLM-1 — เรียก `helperThing` ที่ src/Foo.php:5');
  assert.equal(claims[0].verdict, 'match');
  assert.equal(claims[0].kind, 'verified in cited range');

  // อ้างบรรทัดที่ไม่มี helperThing แต่มีในไฟล์ → call-site/line-drift ไม่ใช่ "ผิดไฟล์"
  const off = verdictFor(root, '- CLM-1 — เรียก `helperThing` ที่ src/Foo.php:4');
  assert.equal(off[0].verdict, 'mismatch');
  assert.equal(off[0].kind, 'call-site (definition in the same file)');
});

test('verify-claim: an identifier absent from the cited file is flagged as such', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-kind2-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'Foo.php'), '<?php\nreturn 1;\n');
  const claims = verdictFor(root, '- CLM-1 — เรียก `totallyAbsentFn` ที่ src/Foo.php:2');
  assert.equal(claims[0].verdict, 'unverifiable');
  assert.equal(claims[0].kind, 'identifier absent from cited file');
});

test('verify-claim --report (without --enforce) runs as an informational reporter with exit 0 even when drift mismatches exist', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugins/tmux-teams/skills/api-contract/scripts/verify-claim.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-reporter-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'Foo.php'), '<?php\nfunction actualFn() {}\nreturn 1;\n');
    verdictFor(root, '- CLM-1 — เรียก `actualFn` ที่ src/Foo.php:1');
    const reportRun = spawnSync(process.execPath, [script, '--root', root, '--report'], { encoding: 'utf8' });
    assert.equal(reportRun.status, 0, `--report without --enforce must exit 0: ${reportRun.stderr}`);
    const enforceRun = spawnSync(process.execPath, [script, '--root', root, '--enforce'], { encoding: 'utf8' });
    assert.equal(enforceRun.status, 1, '--enforce must exit 1 when drift mismatch exists');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ─── Known negation limitation (documented in T18 + advisor report) ─────────
// writer batch 2/3 พบว่ากฎ "token หลังคำปฏิเสธตัวสุดท้าย" ฟ้องประโยคที่วาง
// หลักฐานท้าย (เช่น "77 ผ่าน `TransactionError`"). oc-advisor/Yui เตือนว่าแก้
// แบบผ่อนปรนโดยไม่ calibrate จะกลืน finding จริง — จึงไม่แก้ที่นี่ และไม่เขียน
// test ปลอมเพื่อให้ดูเหมือนมีหลักฐาน การแก้ต้องมาพร้อม calibration จริง

test('verify-claim adversarial: --enforce-hard fails on parse error, missing file, bad spec, neg out-of-bounds, and qualified neg contradiction', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugins/tmux-teams/skills/api-contract/scripts/verify-claim.mjs');

  // 1) splitZones parse error -> hard defect
  const rParse = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-hard-parse-'));
  fs.mkdirSync(path.join(rParse, 'docs', 'api', 'contracts', 'api'), { recursive: true });
  fs.writeFileSync(path.join(rParse, 'docs', 'api', 'contracts', 'api', 'broken.md'), '# Broken\nno frontmatter\n');
  const resParse = spawnSync(process.execPath, [script, '--root', rParse, '--enforce-hard'], { encoding: 'utf8' });
  assert.equal(resParse.status, 1, 'broken contract must fail --enforce-hard');

  // 2) file not found & negative out of bounds -> hard defects
  const rMissing = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-hard-miss-'));
  fs.mkdirSync(path.join(rMissing, 'src'), { recursive: true });
  fs.writeFileSync(path.join(rMissing, 'src', 'Foo.php'), '<?php\n$a = 1;\n');
  verdictFor(rMissing, '- CLM-1 — อ้าง src/Missing.php:1\n- CLM-2 — src/Foo.php:99 ไม่มี `bar`');
  const outMissing = verifyAll(rMissing);
  assert.equal(outMissing.tiers.hard, 2);
  const resMissing = spawnSync(process.execPath, [script, '--root', rMissing, '--enforce-hard'], { encoding: 'utf8' });
  assert.equal(resMissing.status, 1);

  // 3) qualified symbol in negative claim (`Class::method` / `$this->db`) -> hard contradicted mismatch
  const rQual = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-hard-qual-'));
  fs.mkdirSync(path.join(rQual, 'src'), { recursive: true });
  fs.writeFileSync(path.join(rQual, 'src', 'Foo.php'), '<?php\n$this->db->query("x");\nFoo::bar();\n');
  const qualClaims = verdictFor(rQual, '- CLM-1 — อ่าน src/Foo.php:2-3 แล้วไม่มี `$this->db` และไม่มี `Foo::bar`');
  assert.equal(qualClaims[0].verdict, 'mismatch');
  assert.equal(qualClaims[0].tier, 'hard');
  assert.equal(qualClaims[0].kind, 'negative claim contradicted by source');

  // 4) drift alone passes --enforce-hard while failing --enforce
  const rDrift = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-drift-'));
  fs.mkdirSync(path.join(rDrift, 'src'), { recursive: true });
  fs.writeFileSync(path.join(rDrift, 'src', 'Foo.php'), '<?php\n$alphaVar = 1;\n$betaVar = 2;\n');
  verdictFor(rDrift, '- CLM-1 — ใช้ `$betaVar` ที่ src/Foo.php:2');
  const resHardOk = spawnSync(process.execPath, [script, '--root', rDrift, '--enforce-hard'], { encoding: 'utf8' });
  const resStrictFail = spawnSync(process.execPath, [script, '--root', rDrift, '--enforce'], { encoding: 'utf8' });
  assert.equal(resHardOk.status, 0, resHardOk.stderr);
  assert.equal(resStrictFail.status, 1);

  // 5) cache isolation + vendor/build ignore in basename index
  const rCache = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-cache-'));
  fs.mkdirSync(path.join(rCache, 'src'), { recursive: true });
  fs.mkdirSync(path.join(rCache, 'build', 'dup'), { recursive: true });
  fs.mkdirSync(path.join(rCache, 'vendor', 'dup'), { recursive: true });
  fs.writeFileSync(path.join(rCache, 'src', 'OnlyReal.php'), '<?php\n$alpha = 1;\n');
  fs.writeFileSync(path.join(rCache, 'build', 'dup', 'OnlyReal.php'), '<?php\n');
  fs.writeFileSync(path.join(rCache, 'vendor', 'dup', 'OnlyReal.php'), '<?php\n');
  const c1 = verdictFor(rCache, '- CLM-1 — อ่าน `$alpha` ที่ OnlyReal.php:2');
  assert.equal(c1[0].verdict, 'match', 'vendor/build duplicates must not make basename ambiguous');
  fs.writeFileSync(path.join(rCache, 'src', 'OnlyReal.php'), '<?php\n$beta = 2;\n');
  const c2 = verifyAll(rCache).claims;
  assert.equal(c2[0].verdict, 'unverifiable', 'second verifyAll must not read stale file cache');

  for (const d of [rParse, rMissing, rQual, rDrift, rCache]) fs.rmSync(d, { recursive: true, force: true });
});

test('verify-claim และ citation-report: ป้องกัน ../../ traversal นอก repo และรองรับ --contracts-dir', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-contain-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cit-out-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(outsideDir, 'secret.php'), '<?php\n$TOP_SECRET_LINE = 1;\n');
  const relEscape = path.relative(root, path.join(outsideDir, 'secret.php')).split(path.sep).join('/');

  makeFixture(root);
  fs.symlinkSync(path.join(outsideDir, 'secret.php'), path.join(root, 'src', 'sym.php'));
  const srcContractsDir = path.join(root, 'docs', 'api', 'contracts', 'api');
  const firstMdName = fs.readdirSync(srcContractsDir).find((f) => f.endsWith('.md'));
  const contractFile = path.join(srcContractsDir, firstMdName);
  const customContractsDir = path.join(root, 'docs', 'api', 'alt-contracts', 'api');
  fs.mkdirSync(customContractsDir, { recursive: true });
  const customFile = path.join(customContractsDir, path.basename(contractFile));
  const rawMd = fs.readFileSync(contractFile, 'utf8').replace(
    '## Expert\n',
    `## Expert\n- CLM-99 — อ้าง \`TOP_SECRET_LINE\` ที่ ${relEscape}:2 และ symlink src/sym.php:2\n`,
  );
  fs.writeFileSync(customFile, rawMd);

  const out = verifyAll(root, { contractsDir: 'docs/api/alt-contracts' });
  const travClaims = out.claims.filter((c) => c.claim_id === 'CLM-99');
  assert.equal(travClaims.length, 2);
  for (const c of travClaims) {
    assert.equal(c.verdict, 'unverifiable');
    assert.equal(c.resolved_file, null);
    assert.equal(c.kind, 'cited file not found');
    assert.equal(c.tier, 'hard');
  }

  const rep = generateCitationReport(root, { contractsDir: 'docs/api/alt-contracts' });
  assert.equal(fs.existsSync(rep.reportPath), true);
  assert.ok(rep.counts.unverifiable >= 2);

  assert.throws(() => verifyAll(root, { contractsDir: '../outside' }), /ออกนอก repo ไม่ได้/);
  assert.throws(() => generateCitationReport(root, { contractsDir: '../outside' }), /ออกนอก repo ไม่ได้/);

  // symlink docs/api/reports → outsideDir ต้องถูกปฏิเสธก่อนเขียนรายงาน
  fs.rmSync(path.join(root, 'docs', 'api', 'reports'), { recursive: true, force: true });
  fs.symlinkSync(outsideDir, path.join(root, 'docs', 'api', 'reports'));
  assert.throws(() => generateCitationReport(root, { contractsDir: 'docs/api/alt-contracts' }), /ออกนอก repo ไม่ได้/);

  // verify-claim CLI exit 2 เมื่อ --contracts-dir ออกนอก repo
  const { spawnSync } = await import('node:child_process');
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugins/tmux-teams/skills/api-contract/scripts/verify-claim.mjs');
  const cliEsc = spawnSync(process.execPath, [script, '--root', root, '--contracts-dir', '../outside'], { encoding: 'utf8' });
  assert.equal(cliEsc.status, 2);
});

test('tierOf fails closed on unknown/typo kind strings while preserving explicit unknown=advisory', () => {
  assert.equal(tierOf('unknown'), 'advisory');
  assert.equal(tierOf('unmapped-typo-kind'), 'hard');
});
