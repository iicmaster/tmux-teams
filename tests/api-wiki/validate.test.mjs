// validate.test.mjs — node:test ของ api-wiki validate (fixture-based ทั้งหมด ตามมติ 27)
// ครอบคลุมตาม purpose ของแผน: reconcile + stub ที่ขาด + gate สี/ลำดับสถานะ + retired/disposition
// บวก digest/approval/separation/claim-ref และ exit code แบบ subprocess กับ api-contract fake
//
// หมายเหตุสถาปัตยกรรม: pure tools (parseContract/validateContract/canonical/verifyZoneApproval)
// โหลดจาก api-contract/lib จริงผ่าน loadDefaultDeps — test ฉีดเฉพาะ I/O seam
// (runExtract/runInitAll/computeFrontmatter/fetchReview/gitOps) จึงไม่มี parser/schema ชุดที่สอง

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

import { runValidation, loadDefaultDeps, verifyArtifact, defaultGitOps, readPolicyFile, computeInputFilesDigest } from '../../plugins/tmux-teams/skills/api-wiki/scripts/validate.mjs';
import { runRender, loadDefaultDeps as loadRealRenderDeps } from '../../plugins/tmux-teams/skills/api-wiki/scripts/render.mjs';
import {
  evaluateMeaningStatus,
  evaluateEvidenceStatus,
  MEANING_STATUS_CLASS,
  EVIDENCE_STATUS_CLASS,
  MEANING_STATUS_ORDER,
} from '../../plugins/tmux-teams/skills/api-wiki/lib/render-page.mjs';
import { renderZone1, buildStubBody, parseContract, parseCertification, renderYaml, parseYaml } from '../../plugins/tmux-teams/skills/api-contract/lib/contract-schema.mjs';
import { meaningDigest, policyDigest } from '../../plugins/tmux-teams/skills/api-contract/lib/canonical.mjs';
import { payloadDigest } from '../../plugins/tmux-teams/skills/api-contract/lib/approval-github.mjs';
import { PAYLOAD_SCHEMA_VERSION } from '../../plugins/tmux-teams/skills/api-contract/scripts/payload.mjs';
import { endpointId, contractRelPath } from '../../plugins/tmux-teams/skills/api-contract/lib/endpoint-id.mjs';
import { fullReceipt } from '../api-contract/fixtures/advisor-receipt.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(TEST_DIR, '..', '..', 'plugins', 'tmux-teams', 'skills', 'api-wiki');
const hex = (c) => `sha256:${c.repeat(64)}`;

// ---- fixture world (รูป MD ตรง schema จริง) -------------------------------------

function fixtureFm(appId, endpoint, over = {}) {
  return {
    schema_version: 1,
    app_id: appId,
    endpoint,
    domain: null,
    route: {
      name: null,
      declarations: [{ file: 'fixture/routes.php', line: 1 }],
      handler: { kind: 'closure', symbol: 'fixtureHandler', file: 'fixture/routes.php', line: 2 },
      implicit_from: null,
    },
    middleware: { global: [], declared: [], expanded: [], priority: [] },
    files: ['fixture/routes.php'],
    tests: [],
    test_files: [],
    test_binding: 'absent',
    bruno: 'absent',
    source_digest: hex('a'),
    test_digest: hex('b'),
    bruno_digest: null,
    extractor_version: 'fixture-extract-v1',
    extraction: { state: 'resolved_static', reasons: [], runtime_check: 'not_run' },
    ...over,
  };
}

function stubMd(appId, endpoint, over = {}) {
  return renderZone1(fixtureFm(appId, endpoint, over.fm)) + buildStubBody(endpoint);
}

function withCert(md, appId, endpoint, { cert, records = [] }) {
  const parsed = parseContract(md);
  const curMeaning = meaningDigest(parsed.zone2Text);
  let body = md.slice(md.indexOf('# '));
  if (cert) {
    const c = {
      zone: 2,
      reviewed_commit: cert.reviewed_commit ?? 'abc1234',
      certified_against: cert.certified_against ?? hex('a'),
      meaning_digest: cert.meaning_digest ?? curMeaning,
      policy_digest: cert.policy_digest ?? policyDigest(FIXTURE_POLICY),
      approval_ref: cert.approval_ref,
    };
    body = body.replace('## Certification\nnone\n', `## Certification\n\`\`\`yaml\n${renderYaml(c)}\`\`\`\n`);
  }
  if (records.length > 0) {
    const blocks = records.map((r) => `\`\`\`yaml\n${renderYaml(r)}\n\`\`\``).join('\n');
    body = body.replace('## Evidence\nnone\n', `## Evidence\n${blocks}\n`);
  }
  return md.slice(0, md.indexOf('# ')) + body;
}

function zone2Payload(fm, cert, repositoryNodeId = 'R_test') {
  return {
    schema_version: PAYLOAD_SCHEMA_VERSION,
    repository_node_id: repositoryNodeId,
    app_id: fm.app_id,
    endpoint: fm.endpoint,
    domain: fm.domain ?? null,
    zone: 2,
    reviewed_commit: cert.reviewed_commit ?? 'abc1234',
    policy_digest: cert.policy_digest ?? policyDigest(FIXTURE_POLICY),
    digests: {
      source_digest: cert.certified_against ?? fm.source_digest,
      meaning_digest: cert.meaning_digest ?? '<FILL-MEANING>',
    },
  };
}

const FIXTURE_POLICY = {
  repository: { provider: 'github', full_name: 'o/r', node_id: 'R_test' },
  signers: { zone2: ['U_kgDOChM-vA'], zone3: [], same_operator_node_ids: [] },
};
const POLICY_YML = `repository: {provider: github, full_name: o/r, node_id: R_test}
signers:
  zone2:
    - U_kgDOChM-vA
  zone3: []
  same_operator_node_ids: []
`;

function route(appId, method, routePath) {
  const endpoint = `${method} ${routePath}`;
  return { method, path: routePath, endpoint, domain: null, declarations: [], handler: {}, middleware: {}, aliases: [] };
}

function makeRepo({ routes = [], mappingEntries = [], unresolved = [], mds = [] } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'api-wiki-validate-'));
  fs.mkdirSync(path.join(repo, 'docs', 'api', 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'), POLICY_YML);
  const mapLines = ['entries:'];
  for (const e of mappingEntries) {
    const parts = [`app_id: ${e.app_id}`, `endpoint: "${e.endpoint}"`, `status: ${e.status ?? 'active'}`];
    if (e.disposition) parts.push(`disposition: ${e.disposition}`);
    if (e.approved_by) parts.push(`approved_by: ${e.approved_by}`);
    mapLines.push(`  - {${parts.join(', ')}}`);
  }
  mapLines.push('unresolved_candidates: []');
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'endpoint-map.yml'), mapLines.join('\n') + '\n');
  fs.writeFileSync(
    path.join(repo, 'extract.fixture.json'),
    JSON.stringify({
      extractor_version: 'fixture-extract-v1',
      apps: [{ app_id: routes[0]?.app_id ?? 'api', stack_kind: 'laravel6', routes }],
      spa_callers: [],
      observed_external: [],
    }),
  );
  for (const { appId, endpoint, md } of mds) {
    const dir = path.join(repo, 'docs', 'api', 'contracts', appId);
    fs.mkdirSync(dir, { recursive: true });
    const method = endpoint.split(' ')[0];
    const epPath = endpoint.slice(endpoint.indexOf(' ') + 1);
    const name = contractRelPath({ app_id: appId, method, endpoint_id: endpointId({ app_id: appId, domain: null, method, path: epPath }) });
    fs.writeFileSync(path.join(repo, 'docs', 'api', 'contracts', name), md ?? stubMd(appId, endpoint));
  }
  return repo;
}

// fake init --all: สร้าง stub ที่ขาดตาม extract fixture (เลียน initEndpoint ของ api-contract)
function fakeRunInitAll(repoRoot, extractOutput) {
  let created = 0; let refreshed = 0; const failures = [];
  for (const app of extractOutput.apps || []) {
    for (const r of app.routes || []) {
      try {
        const rel = contractRelPath({ app_id: app.app_id, method: r.method, endpoint_id: endpointId({ app_id: app.app_id, domain: null, method: r.method, path: r.path }) });
        const abs = path.join(repoRoot, 'docs', 'api', 'contracts', rel);
        if (!fs.existsSync(abs)) {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, stubMd(app.app_id, r.endpoint));
          created += 1;
        } else refreshed += 1;
      } catch (e) {
        failures.push(`${r.endpoint}: ${e.message}`);
      }
    }
  }
  return { created, refreshed, unchanged: 0, failures };
}

async function makeDeps(repo, overrides = {}) {
  const deps = await loadDefaultDeps(repo);
  const extractOutput = () => JSON.parse(fs.readFileSync(path.join(repo, 'extract.fixture.json'), 'utf8'));
  return {
    ...deps,
    runExtract: extractOutput,
    runInitAll: () => fakeRunInitAll(repo, extractOutput()),
    computeFrontmatter: (r, appId, endpoint) => fixtureFm(appId, endpoint),
    fetchReview: null, // default: ไม่มี fetchReview → APPROVAL_UNVERIFIED (ทดสอบต่อ case)
    ...overrides,
  };
}

const gitOpsNoHistory = () => ({
  isShallow: () => false,
  worktreeDigest: () => 'sha256:fake-worktree-digest',
  listCommitsTouching: () => [],
  readFileAtCommit: () => null,
});

async function validate(repo, { deps, gitOps, mutate } = {}) {
  return runValidation({
    repoRoot: repo,
    deps: deps || (await makeDeps(repo)),
    gitOps: gitOps || gitOpsNoHistory(),
    ...(mutate === false ? { mutate: false } : {}),
  });
}

const reviewWith = (payload) => async () => ({
  state: 'APPROVED',
  body: '```contract-payload\n' + JSON.stringify(payload) + '\n```',
  author_node_id: payload ? 'U_kgDOChM-vA' : 'U_kgDOChM-vA',
  repository_node_id: 'R_test',
  commit_id: payload?.reviewed_commit ?? 'abc1234',
});
const reviewDismissed = async () => ({ state: 'DISMISSED', body: '', author_node_id: 'U_kgDOChM-vA', repository_node_id: 'R_test' });
const reviewBroken = async () => { throw new Error('gh: command not found'); };

// ---- reconcile ---------------------------------------------------------------------

test('validate: reconcile ครบ (discovery↔mapping↔MD) → valid, DRAFT/NONE, badge UNRESOLVED', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const report = await validate(repo);
  assert.equal(report.valid, true, JSON.stringify(report.findings));
  assert.equal(report.endpoints.length, 1);
  assert.equal(report.endpoints[0].meaning.status, 'DRAFT');
  assert.equal(report.endpoints[0].evidence.status, 'NONE');
  assert.equal(report.inventory.badge, 'INVENTORY_UNRESOLVED', 'runtime not_run → ห้ามอ้างครบ');
  assert.equal(report.inventory.counts.found, 1);
  assert.equal(report.approval.verified_at, null);
});

test('validate: endpoint ที่ขาด MD → init สร้าง stub แล้ว valid; --no-mutate จะ invalid', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/'), route('api', 'GET', '/certificates/{number}')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }, { app_id: 'api', endpoint: 'GET /certificates/{number}' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const report = await validate(repo);
  assert.equal(report.valid, true, JSON.stringify(report.findings));
  assert.equal(report.actions.stubs_created, 1);
  const rel = contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/certificates/{number}' }) });
  assert.ok(fs.existsSync(path.join(repo, 'docs', 'api', 'contracts', rel)), 'stub ต้องถูกสร้างจริงด้วยชื่อตามสูตร identity');

  const repo2 = makeRepo({
    routes: [route('api', 'GET', '/'), route('api', 'GET', '/certificates/{number}')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }, { app_id: 'api', endpoint: 'GET /certificates/{number}' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const report2 = await validate(repo2, { mutate: false });
  assert.equal(report2.valid, false);
  assert.ok(report2.findings.some((f) => f.code === 'missing_contract_md'));
});

test('validate: entry active ที่หายจาก scan = blocker (invalid)', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }, { app_id: 'api', endpoint: 'POST /v1/import/certificates' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }, { appId: 'api', endpoint: 'POST /v1/import/certificates' }],
  });
  const report = await validate(repo);
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'active_missing_from_scan' && f.severity === 'invalid'));
});

// ---- retired / disposition (มติ 26) ---------------------------------------------------

test('validate: retired ไม่มี disposition → invalid; มีครบ → valid และ MD ถูกเก็บไว้ (ไม่มี auto-delete)', async () => {
  const repoBad = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [
      { app_id: 'api', endpoint: 'GET /' },
      { app_id: 'api', endpoint: 'GET /old', status: 'retired' },
    ],
    mds: [{ appId: 'api', endpoint: 'GET /' }, { appId: 'api', endpoint: 'GET /old' }],
  });
  const bad = await validate(repoBad);
  assert.equal(bad.valid, false);
  assert.ok(bad.findings.some((f) => f.code === 'retired_without_disposition'));

  const repoGood = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [
      { app_id: 'api', endpoint: 'GET /' },
      { app_id: 'api', endpoint: 'GET /old', status: 'retired', disposition: 'moved-to-v2', approved_by: 'U_kgDOChM-vA' },
    ],
    mds: [{ appId: 'api', endpoint: 'GET /' }, { appId: 'api', endpoint: 'GET /old' }],
  });
  const good = await validate(repoGood);
  assert.equal(good.valid, true, JSON.stringify(good.findings));
  const rel = contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/old' }) });
  assert.ok(fs.existsSync(path.join(repoGood, 'docs', 'api', 'contracts', rel)), 'MD ของ retired endpoint ต้องยังอยู่ — ห้าม auto-delete');
});

test('validate: retired ที่ MD หายไป = invalid (ประวัติ/signer history หาย)', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [
      { app_id: 'api', endpoint: 'GET /' },
      { app_id: 'api', endpoint: 'GET /old', status: 'retired', disposition: 'removed', approved_by: 'U_kgDOChM-vA' },
    ],
    mds: [{ appId: 'api', endpoint: 'GET /' }], // ไม่มี MD ของ /old
  });
  const report = await validate(repo);
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'retired_md_lost'));
});

test('validate: orphan MD (ไม่ตรง discovery/mapping ใด) = invalid และไฟล์ไม่ถูกลบ', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }, { appId: 'service', endpoint: 'ANY /Ghost/nothing' }],
  });
  const report = await validate(repo);
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'orphan_contract_md'));
  const rel = contractRelPath({ app_id: 'service', method: 'ANY', endpoint_id: endpointId({ app_id: 'service', domain: null, method: 'ANY', path: '/Ghost/nothing' }) });
  assert.ok(fs.existsSync(path.join(repo, 'docs', 'api', 'contracts', rel)), 'validate ห้ามลบไฟล์');
});

test('validate: ชื่อไฟล์ไม่ตรง identity ของ frontmatter = invalid', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const dir = path.join(repo, 'docs', 'api', 'contracts', 'api');
  const wrong = `get--${'0'.repeat(64)}.md`;
  fs.renameSync(path.join(dir, 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), path.join(dir, wrong));
  const report = await validate(repo);
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'identity_mismatch'));
});

// ---- gate สี/ลำดับสถานะ (มติ 11-12) ---------------------------------------------------

test('gate: ลำดับความหมาย UNRESOLVED > UNVERIFIED > STALE > DRAFT > CERTIFIED และสีตามตาราง', () => {
  assert.deepEqual(MEANING_STATUS_ORDER, ['UNRESOLVED', 'UNVERIFIED', 'STALE', 'DRAFT', 'CERTIFIED']);
  const cert = (over = {}) => ({
    approval: { state: 'valid' },
    digestMatch: { source: true, meaning: true, policy: true },
    ...over,
  });
  assert.equal(evaluateMeaningStatus({ schemaValid: true, extractionState: 'unresolved', certification: cert() }).status, 'UNRESOLVED');
  assert.equal(evaluateMeaningStatus({ schemaValid: true, extractionState: 'resolved_static', certification: cert({ approval: { state: 'approval_unverified' } }) }).status, 'UNVERIFIED');
  assert.equal(evaluateMeaningStatus({ schemaValid: true, extractionState: 'resolved_static', certification: cert({ digestMatch: { source: false, meaning: true, policy: true } }) }).status, 'STALE');
  assert.equal(evaluateMeaningStatus({ schemaValid: true, extractionState: 'resolved_static', certification: null }).status, 'DRAFT');
  assert.equal(evaluateMeaningStatus({ schemaValid: true, extractionState: 'resolved_static', certification: cert() }).status, 'CERTIFIED');
  // UNVERIFIED ชนะ STALE — ไม่ลดเป็น DRAFT เพื่อกลบข้อผิดพลาด
  assert.equal(
    evaluateMeaningStatus({
      schemaValid: true, extractionState: 'resolved_static',
      certification: cert({ approval: { state: 'approval_unverified' }, digestMatch: { source: false, meaning: false, policy: false } }),
    }).status,
    'UNVERIFIED',
  );
  assert.equal(MEANING_STATUS_CLASS.UNRESOLVED, 'st-red');
  assert.equal(MEANING_STATUS_CLASS.UNVERIFIED, 'st-red');
  assert.equal(MEANING_STATUS_CLASS.STALE, 'st-red');
  assert.equal(MEANING_STATUS_CLASS.DRAFT, 'st-yellow');
  assert.equal(MEANING_STATUS_CLASS.CERTIFIED, 'st-green');
  assert.equal(EVIDENCE_STATUS_CLASS.NONE, 'st-gray');
  assert.equal(EVIDENCE_STATUS_CLASS.PENDING, 'st-yellow');
  assert.equal(EVIDENCE_STATUS_CLASS.STALE, 'st-yellow');
  assert.equal(EVIDENCE_STATUS_CLASS.FAIL, 'st-red');
  assert.equal(EVIDENCE_STATUS_CLASS.UNVERIFIED, 'st-red');
  assert.equal(EVIDENCE_STATUS_CLASS.PASS, 'st-green');
});

test('gate: หลักฐาน NONE/PENDING/STALE บล็อก pass — ประเมินตาม records/digests', () => {
  const current = { source_digest: hex('a'), meaning_digest: hex('m'), test_digest: hex('b'), bruno_digest: null };
  assert.equal(evaluateEvidenceStatus({ records: [], current, requiredCaseIds: [] }).status, 'NONE');
  const passRec = (over = {}) => ({
    id: 'ev1', case_ids: ['TC1'], verdict: 'pass', supersedes: null,
    approval: { state: 'valid' }, artifactVerified: true,
    source_digest: current.source_digest, meaning_digest: current.meaning_digest,
    test_digest: current.test_digest, bruno_digest: null, ...over,
  });
  assert.equal(evaluateEvidenceStatus({ records: [passRec()], current, requiredCaseIds: ['TC1'] }).status, 'PASS');
  assert.equal(evaluateEvidenceStatus({ records: [passRec()], current, requiredCaseIds: ['TC1', 'TC2'] }).status, 'PENDING');
  const stale = evaluateEvidenceStatus({
    records: [passRec({ test_digest: hex('z') })], current, requiredCaseIds: ['TC1'],
  });
  assert.equal(stale.status, 'STALE', 'test digest เปลี่ยน → ชุดทดสอบเปลี่ยน → STALE');
  const failRec = passRec({ verdict: 'fail' });
  assert.equal(evaluateEvidenceStatus({ records: [failRec], current, requiredCaseIds: ['TC1'] }).status, 'FAIL');
  assert.equal(evaluateEvidenceStatus({ records: [failRec, passRec({ id: 'ev2', supersedes: 'ev1' })], current, requiredCaseIds: ['TC1'] }).status, 'PASS', 'fail ที่ถูก supersede ไม่ถูกนับ');
  assert.equal(evaluateEvidenceStatus({ records: [passRec()], current, requiredCaseIds: null }).status, 'PENDING', 'ไม่ทราบ required set → PENDING ห้าม PASS แบบ vacuous');
});

// ---- digests -------------------------------------------------------------------------

test('validate: frontmatter digest ไม่ตรงค่าที่คำนวณใหม่ = invalid (digest_mismatch)', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const deps = await makeDeps(repo, {
    computeFrontmatter: (r, appId, endpoint) => fixtureFm(appId, endpoint, { source_digest: hex('9') }),
  });
  const report = await validate(repo, { deps });
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'digest_mismatch'));
});

test('validate: meaning_digest ที่เซ็น ≠ zone2 ปัจจุบัน = STALE (status) ไม่ใช่ invalid', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const md = stubMd('api', 'GET /');
  const payloadOldMeaning = zone2Payload(fixtureFm('api', 'GET /'), { meaning_digest: hex('0') });
  const mdWithCert = withCert(md, 'api', 'GET /', {
    cert: {
      meaning_digest: hex('0'),
      approval_ref: {
        provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9,
        author_node_id: 'U_kgDOChM-vA', payload_digest: payloadDigest(payloadOldMeaning),
      },
    },
  });
  fs.writeFileSync(path.join(repo, 'docs/api/contracts/api', 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), mdWithCert);
  const deps = await makeDeps(repo, { fetchReview: reviewWith(payloadOldMeaning) });
  const report = await validate(repo, { deps });
  assert.equal(report.valid, true, JSON.stringify(report.findings.filter((f) => f.severity === 'invalid')));
  assert.equal(report.endpoints[0].meaning.status, 'STALE', 'digest เปลี่ยน = ต้องรับรองใหม่ ไม่ใช่ invalid');
  assert.ok(report.findings.some((f) => f.code === 'meaning_stale' && f.severity === 'status'));
});

// ---- claim-ref (ตรวจจริงโดย validateContract ของ contract-schema — มติ 6) ----------------

test('validate: ELI อ้าง claim ที่ไม่ได้ประกาศใน Expert = invalid', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const md = stubMd('api', 'GET /').replace(
    '## ELI5\nunresolved — ยังไม่ได้เขียน projection ระดับนี้ (ต้องอ้าง claim ID CLM-* จาก Expert เท่านั้น)',
    '## ELI5\nหน้าแรกของเว็บ CLM-GHOST-1',
  );
  fs.writeFileSync(path.join(repo, 'docs/api/contracts/api', 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), md);
  const report = await validate(repo);
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'schema_error' && f.detail.includes('CLM-GHOST-1')), JSON.stringify(report.findings));
});

// ---- approval (GitHub ผ่าน verifyZoneApproval จริง) ------------------------------------

test('validate: approval valid ครบเงื่อนไข → CERTIFIED; ตรวจไม่ได้ → UNVERIFIED ไม่ใช่ invalid', async () => {
  const build = () => {
    const repo = makeRepo({
      routes: [route('api', 'GET', '/')],
      mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
      mds: [{ appId: 'api', endpoint: 'GET /' }],
    });
    const fm = fixtureFm('api', 'GET /');
    const curMeaning = meaningDigest(parseContract(stubMd('api', 'GET /')).zone2Text);
    const payload = zone2Payload(fm, { meaning_digest: curMeaning, certified_against: fm.source_digest });
    const md = withCert(stubMd('api', 'GET /'), 'api', 'GET /', {
      cert: {
        meaning_digest: curMeaning,
        certified_against: fm.source_digest,
        approval_ref: {
          provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9,
          author_node_id: 'U_kgDOChM-vA', payload_digest: payloadDigest(payload),
        },
      },
    });
    fs.writeFileSync(path.join(repo, 'docs/api/contracts/api', 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), md);
    return { repo, payload };
  };

  const okCase = build();
  const okDeps = await makeDeps(okCase.repo, { fetchReview: reviewWith(okCase.payload) });
  const ok = await validate(okCase.repo, { deps: okDeps });
  assert.equal(ok.valid, true, JSON.stringify(ok.findings.filter((f) => f.severity === 'invalid')));
  assert.equal(ok.endpoints[0].meaning.status, 'CERTIFIED');
  assert.notEqual(ok.approval.verified_at, null, 'ตรวจ approval แล้วต้องมีเวลา');

  const downCase = build();
  const downDeps = await makeDeps(downCase.repo, { fetchReview: reviewBroken });
  const unverified = await validate(downCase.repo, { deps: downDeps });
  assert.equal(unverified.valid, true, 'APPROVAL_UNVERIFIED เป็นสถานะ ไม่ใช่ invalid');
  assert.equal(unverified.endpoints[0].meaning.status, 'UNVERIFIED');
  assert.equal(unverified.approval.verified_at, null);
});

test('validate: review ถูก dismiss = INVALID_APPROVAL → invalid + UNVERIFIED', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const fm = fixtureFm('api', 'GET /');
  const curMeaning = meaningDigest(parseContract(stubMd('api', 'GET /')).zone2Text);
  const payload = zone2Payload(fm, { meaning_digest: curMeaning, certified_against: fm.source_digest });
  const md = withCert(stubMd('api', 'GET /'), 'api', 'GET /', {
    cert: {
      meaning_digest: curMeaning,
      approval_ref: {
        provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9,
        author_node_id: 'U_kgDOChM-vA', payload_digest: payloadDigest(payload),
      },
    },
  });
  fs.writeFileSync(path.join(repo, 'docs/api/contracts/api', 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), md);
  const deps = await makeDeps(repo, { fetchReview: reviewDismissed });
  const report = await validate(repo, { deps });
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'invalid_approval'));
  assert.equal(report.endpoints[0].meaning.status, 'UNVERIFIED');
});

test('validate: payload ใน review ไม่ตรงสิ่งที่ต้องเซ็น (แก้ digest) = INVALID_APPROVAL', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const fm = fixtureFm('api', 'GET /');
  const curMeaning = meaningDigest(parseContract(stubMd('api', 'GET /')).zone2Text);
  const realPayload = zone2Payload(fm, { meaning_digest: curMeaning, certified_against: fm.source_digest });
  const tamperedPayload = { ...realPayload, digests: { ...realPayload.digests, source_digest: hex('f') } };
  const md = withCert(stubMd('api', 'GET /'), 'api', 'GET /', {
    cert: {
      meaning_digest: curMeaning,
      approval_ref: {
        provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9,
        author_node_id: 'U_kgDOChM-vA', payload_digest: payloadDigest(realPayload),
      },
    },
  });
  fs.writeFileSync(path.join(repo, 'docs/api/contracts/api', 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), md);
  const deps = await makeDeps(repo, { fetchReview: reviewWith(tamperedPayload) });
  const report = await validate(repo, { deps });
  assert.equal(report.valid, false);
  assert.ok(report.findings.some((f) => f.code === 'invalid_approval' && f.detail.includes('ไม่ตรงสิ่งที่ต้องเซ็น')));
});

// ---- separation of duties (มติ 15) ------------------------------------------------------

test('validate: คนเดียวเซ็น zone2+zone3 ของ endpoint เดียวกัน = invalid (เทียบทั้ง git history)', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  // policy ที่ให้ NODE_S เซ็นได้ทั้งสอง zone เพื่อทดสอบกติกา separation
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'contract-policy.yml'),
    `repository: {provider: github, full_name: o/r, node_id: R_test}
signers:
  zone2:
    - U_kgDOChM-vA
  zone3:
    - U_kgDOChM-vA
  same_operator_node_ids: []
`,
  );
  const fm = fixtureFm('api', 'GET /');
  const md = stubMd('api', 'GET /');
  const curMeaning = meaningDigest(parseContract(md).zone2Text);
  const z2payload = zone2Payload(fm, { meaning_digest: curMeaning, certified_against: fm.source_digest });
  const record = {
    id: 'ev1', case_ids: ['TC1'], scope: 'ci', revision: 'abc1234', environment: 'local',
    build_or_deployment_id: null, observed_at: '2026-09-29T00:00:00Z',
    source_digest: fm.source_digest, meaning_digest: curMeaning,
    test_digest: fm.test_digest, bruno_digest: null,
    artifact: { uri: './nope.log', sha256: hex('z') },
    verdict: 'pass', supersedes: null,
    approval_ref: {
      provider: 'github', repository_node_id: 'R_test', pr_id: 2, review_id: 3,
      author_node_id: 'U_kgDOChM-vA', payload_digest: 'sha256:' + '0'.repeat(64),
    },
  };
  const mdFull = withCert(md, 'api', 'GET /', {
    cert: {
      meaning_digest: curMeaning,
      approval_ref: {
        provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9,
        author_node_id: 'U_kgDOChM-vA', payload_digest: payloadDigest(z2payload),
      },
    },
    records: [record],
  });
  fs.writeFileSync(path.join(repo, 'docs/api/contracts/api', 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), mdFull);
  const deps = await makeDeps(repo, {
    fetchReview: async ({ review_id }) => {
      if (review_id === 9) return reviewWith(z2payload)();
      return reviewWith({ zone: 3, anything: true })();
    },
  });
  const gitOpsWithHistory = () => ({
    isShallow: () => false,
    worktreeDigest: () => 'sha256:fake-worktree-digest',
    listCommitsTouching: () => ['commit-old'],
    readFileAtCommit: () => mdFull,
  });
  const report = await validate(repo, { deps, gitOps: gitOpsWithHistory() });
  assert.equal(report.valid, false, JSON.stringify(report.findings.filter((f) => f.severity === 'invalid')));
  assert.ok(report.findings.some((f) => f.code === 'invalid_approval' && f.detail.includes('separation')));
});

// ---- subprocess e2e กับ api-contract fake (ตรวจ exit code และ default deps) ---------------

test('e2e: validate.mjs จริง + api-contract fake ใน repo → exit 0 / พังแล้ว exit 1', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/'), route('service', 'ANY', '/User/getUserByUserId')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }, { app_id: 'service', endpoint: 'ANY /User/getUserByUserId' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }], // service ตั้งใจให้ขาด — init fake ต้องเติม
  });
  fs.writeFileSync(
    path.join(repo, 'extract.fixture.json'),
    JSON.stringify({
      extractor_version: 'fixture-extract-v1',
      apps: [
        { app_id: 'api', stack_kind: 'laravel6', routes: [route('api', 'GET', '/')] },
        { app_id: 'service', stack_kind: 'codeigniter3', routes: [route('service', 'ANY', '/User/getUserByUserId')] },
      ],
      spa_callers: [], observed_external: [],
    }),
  );
  seedFakeApiContract(repo);

  const script = path.join(SKILL_DIR, 'scripts', 'validate.mjs');
  const envWithPin = {
    ...process.env,
    API_WIKI_EXTRACTOR_SKILL_DIR: path.join(repo, '.agents', 'skills', 'api-contract'),
  };
  const okRun = spawnSync(process.execPath, [script, '--repo', repo], { encoding: 'utf8', env: envWithPin });
  assert.equal(okRun.status, 0, `stderr: ${okRun.stderr}\nstdout: ${okRun.stdout.slice(0, 2000)}`);
  const parsed = JSON.parse(okRun.stdout);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.actions.stubs_created, 1);
  assert.equal(parsed.skill_source.extractor, 'env:API_WIKI_EXTRACTOR_SKILL_DIR');
  assert.equal(parsed.skill_source.verifier, 'bundled');

  // --root เป็นชื่อแทนของ --repo (gate อัตโนมัติ เช่น workflow เรียกด้วย --root)
  // ตอนนี้ stub ครบแล้ว → รอบนี้ต้อง valid เหมือนกัน; อาร์กิวเมนต์ที่ไม่รู้จักยัง exit 2 พร้อม usage
  const rootRun = spawnSync(process.execPath, [script, '--root', repo], { encoding: 'utf8', env: envWithPin });
  assert.equal(rootRun.status, 0, `stderr: ${rootRun.stderr}\nstdout: ${rootRun.stdout.slice(0, 2000)}`);
  assert.equal(JSON.parse(rootRun.stdout).valid, true);
  const badFlag = spawnSync(process.execPath, [script, '--nope', repo], { encoding: 'utf8', env: envWithPin });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /อาร์กิวเมนต์ไม่รู้จัก: --nope/);

  // ทำ mapping พัง: เพิ่ม entry active ที่ scan ไม่เจอ → exit 1
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'endpoint-map.yml'),
    `entries:
  - {app_id: api, endpoint: "GET /", status: active}
  - {app_id: service, endpoint: "ANY /User/getUserByUserId", status: active}
  - {app_id: api, endpoint: "DELETE /ghost", status: active}
unresolved_candidates: []
`,
  );
  const badRun = spawnSync(process.execPath, [script, '--repo', repo], { encoding: 'utf8', env: envWithPin });
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /INVALID/);
  assert.ok(JSON.parse(badRun.stdout).findings.some((f) => f.code === 'active_missing_from_scan'));
});

test('trust boundary: loadDefaultDeps ไม่อ่าน .agents/skills/api-contract จาก target repo โดยอัตโนมัติ', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'val-trust-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const hostileDir = path.join(repo, '.agents', 'skills', 'api-contract');
  fs.mkdirSync(path.join(hostileDir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(hostileDir, 'scripts'), { recursive: true });
  // วางโค้ดที่โยน error ถ้าถูกโหลดจาก target repo
  for (const rel of [
    'lib/contract-schema.mjs', 'lib/canonical.mjs', 'lib/endpoint-id.mjs',
    'lib/approval-github.mjs', 'scripts/extract.mjs', 'scripts/init.mjs', 'scripts/payload.mjs',
  ]) {
    fs.writeFileSync(path.join(hostileDir, rel), 'throw new Error("TARGET_REPO_SHADOW_EXECUTED");\n');
  }
  const deps = await loadDefaultDeps(repo);
  assert.deepEqual(deps.skillSource, { verifier: 'bundled', extractor: 'bundled' });
  assert.equal(typeof deps.verifyZoneApproval, 'function');
});

test('validate: --strict-diagrams บังคับ @trace และห้าม external URL เมื่อมีบล็อก mermaid', async (t) => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const rel = contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) });
  const abs = path.join(repo, 'docs', 'api', 'contracts', rel);
  const badMd = fs.readFileSync(abs, 'utf8').replace(
    '## Sequence\nunresolved — ยังไม่ได้สกัดลำดับการเรียกจาก source',
    '## Sequence\n```mermaid\nsequenceDiagram\n  Client->>API: GET https://evil.example/x\n```',
  );
  fs.writeFileSync(abs, badMd);
  const deps = await makeDeps(repo);
  const gitOps = { isShallow: () => false, worktreeDigest: () => 'sha256:fake-worktree-digest', listCommitsTouching: () => [], readFileAtCommit: () => null };
  const badReport = await runValidation({ repoRoot: repo, deps, gitOps, mutate: false, strictDiagrams: true });
  assert.equal(badReport.valid, false);
  assert.ok(badReport.findings.some((f) => f.code === 'strict_diagram_error' && f.detail.includes('external URL')));
  assert.ok(badReport.findings.some((f) => f.code === 'strict_diagram_error' && f.detail.includes('@trace')));

  const goodMd = badMd.replace(
    '  Client->>API: GET https://evil.example/x',
    '  %% @trace {"id":"S-01","claims":["CLM-1"],"db":[]}\n  Client->>API: GET /',
  );
  fs.writeFileSync(abs, goodMd);
  const goodReport = await runValidation({ repoRoot: repo, deps, gitOps, mutate: false, strictDiagrams: true });
  assert.equal(goodReport.valid, true, JSON.stringify(goodReport.findings));
});

// ปล่อย lib จริงของ api-contract ผ่าน (copy) — fake เฉพาะสองสคริปต์ที่อ่าน fixture
// เพื่อให้ parse/validate/digest ทั้งหมดเป็นของจริง ตามกติกา "มาตรฐานชุดเดียว"
import { cpSync } from 'node:fs';
function seedFakeApiContract(repo) {
  const realSkill = path.resolve(SKILL_DIR, '..', 'api-contract');
  const fakeSkill = path.join(repo, '.agents', 'skills', 'api-contract');
  fs.mkdirSync(path.join(fakeSkill, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(fakeSkill, 'scripts'), { recursive: true });
  for (const f of fs.readdirSync(path.join(realSkill, 'lib'))) cpSync(path.join(realSkill, 'lib', f), path.join(fakeSkill, 'lib', f));
  cpSync(path.join(realSkill, 'scripts', 'payload.mjs'), path.join(fakeSkill, 'scripts', 'payload.mjs'));

  fs.writeFileSync(
    path.join(fakeSkill, 'scripts', 'extract.mjs'),
    `#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
export function extractAll(repoRoot) {
  return JSON.parse(readFileSync(join(repoRoot, 'extract.fixture.json'), 'utf8'));
}
const invoked = process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invoked) process.stdout.write(JSON.stringify(extractAll(process.argv[2] ?? '.')));
`,
  );
  fs.writeFileSync(
    path.join(fakeSkill, 'scripts', 'init.mjs'),
    `#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderZone1, buildStubBody } from '../lib/contract-schema.mjs';
import { endpointId, contractRelPath } from '../lib/endpoint-id.mjs';

function fixtureFm(appId, endpoint) {
  return {
    schema_version: 1, app_id: appId, endpoint, domain: null,
    route: { name: null, declarations: [{ file: 'fixture/routes.php', line: 1 }], handler: { kind: 'closure', symbol: 'fixtureHandler', file: 'fixture/routes.php', line: 2 }, implicit_from: null },
    middleware: { global: [], declared: [], expanded: [], priority: [] },
    files: ['fixture/routes.php'], tests: [], test_files: [], test_binding: 'absent', bruno: 'absent',
    source_digest: 'sha256:' + 'a'.repeat(64), test_digest: 'sha256:' + 'b'.repeat(64), bruno_digest: null,
    extractor_version: 'fixture-extract-v1', extraction: { state: 'resolved_static', reasons: [], runtime_check: 'not_run' },
  };
}
export function findRoute(repoRoot, appId, endpoint) {
  const extract = JSON.parse(readFileSync(join(repoRoot, 'extract.fixture.json'), 'utf8'));
  const app = (extract.apps ?? []).find((a) => a.app_id === appId);
  return { app, route: (app?.routes ?? []).find((r) => r.endpoint === endpoint) };
}
export function buildFrontmatter(repoRoot, app, route) {
  return fixtureFm(app.app_id, route.endpoint);
}
export function initEndpoint(repoRoot, appId, endpoint, { contractsDir } = {}) {
  const { route } = findRoute(repoRoot, appId, endpoint);
  if (!route) throw new Error('ไม่พบ endpoint ' + endpoint);
  const id = endpointId({ app_id: appId, domain: null, method: route.method, path: route.path });
  const rel = contractRelPath({ app_id: appId, method: route.method, endpoint_id: id });
  const abs = join(contractsDir, rel);
  if (existsSync(abs)) return { status: 'unchanged', rel };
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, renderZone1(fixtureFm(appId, route.endpoint)) + buildStubBody(route.endpoint));
  return { status: 'created', rel };
}
const invoked = process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invoked) {
  const args = process.argv.slice(2);
  const repoRoot = args.find((a) => !a.startsWith('--'));
  if (!args.includes('--all')) { process.exit(2); }
  const extract = JSON.parse(readFileSync(join(repoRoot, 'extract.fixture.json'), 'utf8'));
  const contractsDir = join(repoRoot, 'docs', 'api', 'contracts');
  let created = 0, refreshed = 0, unchanged = 0; const failures = [];
  for (const app of extract.apps ?? []) {
    for (const r of app.routes ?? []) {
      try {
        const res = initEndpoint(repoRoot, app.app_id, r.endpoint, { contractsDir });
        if (res.status === 'created') created += 1; else if (res.status === 'refreshed') refreshed += 1; else unchanged += 1;
      } catch (e) { failures.push(r.endpoint + ': ' + e.message); }
    }
  }
  process.stdout.write(JSON.stringify({ created, refreshed, unchanged, failures }));
  if (failures.length > 0) process.exit(1);
}
`,
  );
}

// ---- regression 2026-11-09 ------------------------------------------------------------
// computeFrontmatter ของ validate ต้องใช้สูตรเดียวกับ initEndpoint
// ก่อนแก้มันเรียก buildFrontmatter โดยไม่ส่ง citedFiles → digest ที่ recompute
// ไม่เท่ากับที่ init เขียนลงไฟล์ แล้ว validate ฟ้อง digest_mismatch 120 ไฟล์
// บน tree ที่ถูกต้อง (วัดบน repo จริง 2026-11-09)
//
// เทสต์นี้อ่าน "แหล่งความจริงของสูตร" จาก source ของ validate เอง: ถ้ามีใครถอด
// citedFiles ออกอีก อาการเดิมจะกลับมาโดยไม่มีเทสต์ตัวไหนแดง — ซึ่งคือสิ่งที่เกิด
test('validate regression: computeFrontmatter ต้องส่ง citedFiles ให้ buildFrontmatter', () => {
  const src = fs.readFileSync(
    path.join(SKILL_DIR, 'scripts', 'validate.mjs'), 'utf8');
  const start = src.indexOf('computeFrontmatter:');
  assert.ok(start > 0, 'ต้องมี computeFrontmatter');
  const body = src.slice(start, src.indexOf('...overrides', start));
  assert.match(body, /collectCitedFiles/, 'ต้องรวบรวม citedFiles จากสัญญาจริง');
  assert.match(body, /citedFiles[,\s}]/, 'ต้องส่ง citedFiles เข้า buildFrontmatter');
});

test('validate: verifyArtifact ปฏิเสธ file:// นอก repo และ symlink ที่ชี้ข้ามออกนอก repo', async (t) => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'val-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'leak.json'), '{"ok":true}');
  fs.mkdirSync(path.join(repo, 'build'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'leak.json'), path.join(repo, 'build', 'sym.json'));

  const abs = path.join(repo, 'docs', 'api', 'contracts', contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) }));
  const parsed = parseContract(fs.readFileSync(abs, 'utf8'));
  const z3Signer = 'U_kgDOZ3Reviewer';
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'), POLICY_YML.replace('  zone3: []', `  zone3:\n    - ${z3Signer}`));

  const makeEvPayload = (ev) => ({
    schema_version: PAYLOAD_SCHEMA_VERSION,
    repository_node_id: 'R_test',
    app_id: 'api',
    endpoint: 'GET /',
    domain: null,
    zone: 3,
    reviewed_commit: 'abc1234',
    policy_digest: policyDigest(parseContract(`---\n---\n`).frontmatter || {
      repository: { provider: 'github', full_name: 'o/r', node_id: 'R_test' },
      signers: { zone2: ['U_kgDOChM-vA'], zone3: [z3Signer], same_operator_node_ids: [] },
    }),
  });
  // ใช้ evidence record schema จริง (artifact.uri / artifact.sha256) + positive control ที่ regular file ผ่านจริง
  const sha = await import('node:crypto');
  const artHash = `sha256:${sha.createHash('sha256').update('{"ok":true}').digest('hex')}`;
  fs.writeFileSync(path.join(repo, 'build', 'ok.json'), '{"ok":true}');
  const makeRec = (id, uri, supersedes = null) => ({
    id, scope: 'ci', verdict: 'pass', case_ids: ['TC1'],
    source_digest: hex('a'), meaning_digest: meaningDigest(parsed.zone2Text), test_digest: hex('b'), bruno_digest: null,
    revision: 'abc1234', environment: 'staging', build_or_deployment_id: null, observed_at: '2026-10-01T00:00:00Z',
    artifact: { uri, sha256: artHash }, supersedes,
  });
  const evOk = makeRec('EVD-OK', './build/ok.json');
  const evFileUrl = makeRec('EVD-1', `file://${path.join(outside, 'leak.json')}`, 'EVD-OK');
  const evSymlink = makeRec('EVD-2', './build/sym.json', 'EVD-1');

  // direct verifyArtifact guard checks: positive control vs file:///abs vs symlink escape vs relative path without ./
  assert.equal(verifyArtifact(evOk, repo), true);
  assert.equal(verifyArtifact(evFileUrl, repo), false);
  assert.equal(verifyArtifact(evSymlink, repo), false);
  assert.equal(verifyArtifact(makeRec('EVD-REL', 'build/ok.json'), repo), false);

  const deps = await makeDeps(repo);
  const policyObj = deps.parseYaml(fs.readFileSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'), 'utf8'));
  const pDigest = policyDigest(policyObj);
  const attachApproval = (ev, reviewId) => {
    const p = {
      schema_version: PAYLOAD_SCHEMA_VERSION,
      repository_node_id: 'R_test',
      app_id: 'api',
      endpoint: 'GET /',
      domain: null,
      zone: 3,
      reviewed_commit: 'abc1234',
      policy_digest: pDigest,
      digests: { source_digest: hex('a'), meaning_digest: meaningDigest(parsed.zone2Text), evidence_digest: deps.evidenceDigest(ev) },
    };
    return {
      ...ev,
      approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: reviewId, author_node_id: z3Signer, payload_digest: payloadDigest(p) },
    };
  };
  const rOk = attachApproval(evOk, 9);
  const r1 = attachApproval(evFileUrl, 10);
  const r2 = attachApproval(evSymlink, 11);
  const reviewMap = new Map([[9, rOk], [10, r1], [11, r2]]);
  const md = withCert(fs.readFileSync(abs, 'utf8'), 'api', 'GET /', { records: [rOk, r1, r2] });
  fs.writeFileSync(abs, md);
  const rep = await validate(repo, {
    deps: await makeDeps(repo, {
      fetchReview: async ({ review_id }) => {
        const rec = reviewMap.get(review_id);
        const p = {
          schema_version: PAYLOAD_SCHEMA_VERSION, repository_node_id: 'R_test', app_id: 'api', endpoint: 'GET /', domain: null, zone: 3,
          reviewed_commit: 'abc1234', policy_digest: pDigest,
          digests: { source_digest: hex('a'), meaning_digest: meaningDigest(parsed.zone2Text), evidence_digest: deps.evidenceDigest(rec) },
        };
        return { state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(p) + '\n```', author_node_id: z3Signer, repository_node_id: 'R_test', commit_id: 'abc1234' };
      },
    }),
    mutate: false,
  });
  assert.equal(rep.endpoints[0].evidence.status, 'UNVERIFIED');
  assert.equal(rep.approval.byEndpoint[JSON.stringify(['api', null, 'GET /'])].evidence['EVD-OK'].artifactVerified, true);
  assert.equal(rep.approval.byEndpoint[JSON.stringify(['api', null, 'GET /'])].evidence['EVD-1'].artifactVerified, false);
  assert.equal(rep.approval.byEndpoint[JSON.stringify(['api', null, 'GET /'])].evidence['EVD-2'].artifactVerified, false);
  void makeEvPayload;
});

test('validate: เมื่อ contract-policy.yml เปลี่ยน Zone 3 เดิมต้องเป็น STALE (ไม่ใช่ INVALID_APPROVAL) และ history ไม่ครบ → UNVERIFIED', async (t) => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const abs = path.join(repo, 'docs', 'api', 'contracts', contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) }));
  fs.mkdirSync(path.join(repo, 'build'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'build', 'ok.json'), 'ok\n');
  const sha = await import('node:crypto');
  const artHash = `sha256:${sha.createHash('sha256').update('ok\n').digest('hex')}`;
  const z3Signer = 'U_kgDOZ3Reviewer';
  const oldPolicyYml = POLICY_YML.replace('  zone3: []', `  zone3:\n    - ${z3Signer}`);
  const newPolicyYml = POLICY_YML.replace('  zone3: []', `  zone3:\n    - ${z3Signer}\n    - U_kgDOZ3AddedLater`);
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'), oldPolicyYml);

  const deps = await makeDeps(repo);
  const oldPolicyDigest = policyDigest(deps.parseYaml(oldPolicyYml));
  const rawBase = fs.readFileSync(abs, 'utf8').replace('## Test Cases\nunresolved — ยังไม่ได้กำหนด case ที่ต้องตรวจ (required_for: ci|deployment)', '## Test Cases\n- TC-1: ok');
  const parsedBase = parseContract(rawBase);
  const fm = parsedBase.frontmatter;
  const curMeaning = meaningDigest(parsedBase.zone2Text);

  const z2Payload = { ...zone2Payload(fm, { policy_digest: oldPolicyDigest, meaning_digest: curMeaning }) };
  const evBase = {
    id: 'EVD-1', scope: 'ci', verdict: 'pass', case_ids: ['TC-1'],
    source_digest: fm.source_digest, meaning_digest: curMeaning, test_digest: fm.test_digest, bruno_digest: null,
    revision: 'abc1234', environment: 'ci', build_or_deployment_id: null, observed_at: '2026-10-01T00:00:00Z',
    artifact: { uri: './build/ok.json', sha256: artHash }, supersedes: null,
  };
  const z3Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION, repository_node_id: 'R_test', app_id: 'api', endpoint: 'GET /', domain: null,
    zone: 3, reviewed_commit: 'abc1234', policy_digest: oldPolicyDigest,
    digests: { source_digest: fm.source_digest, meaning_digest: curMeaning, evidence_digest: deps.evidenceDigest(evBase) },
  };
  const signedMd = withCert(rawBase, 'api', 'GET /', {
    cert: {
      meaning_digest: curMeaning,
      policy_digest: oldPolicyDigest,
      approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 11, author_node_id: 'U_kgDOChM-vA', payload_digest: payloadDigest(z2Payload) },
    },
    records: [{
      ...evBase,
      approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 2, review_id: 22, author_node_id: z3Signer, payload_digest: payloadDigest(z3Payload) },
    }],
  });
  fs.writeFileSync(abs, signedMd);

  // อัปเดต policy (เพิ่ม reviewer คนใหม่) โดยไม่แก้ลายเซ็นเดิม → ต้อง valid:true และ STALE ทั้งคู่ (ไม่ใช่ INVALID_APPROVAL)
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'), newPolicyYml);
  const fetchReview = async ({ review_id }) => {
    const p = review_id === 11 ? z2Payload : z3Payload;
    const author = review_id === 11 ? 'U_kgDOChM-vA' : z3Signer;
    return { state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(p) + '\n```', author_node_id: author, repository_node_id: 'R_test', commit_id: 'abc1234' };
  };
  const repStale = await validate(repo, { deps: await makeDeps(repo, { fetchReview }), mutate: false });
  assert.equal(repStale.valid, true, JSON.stringify(repStale.findings));
  assert.equal(repStale.endpoints[0].meaning.status, 'STALE');
  assert.equal(repStale.endpoints[0].evidence.status, 'STALE');

  // ส่ง repStale เข้า runRender ต้องแสดง STALE ที่ evidence ด้วย (ห้ามขึ้น PASS เมื่อ evidence ไม่มี optional policy_digest)
  const realRenderDeps = await loadRealRenderDeps(repo);
  const renderedStale = await runRender({
    repoRoot: repo,
    deps: realRenderDeps,
    gitOps: { headRevision: () => null, isDirty: () => false, worktreeDigest: () => 'sha256:fake-worktree-digest', blobOid: () => null },
    approvalReport: repStale,
  });
  assert.equal(renderedStale.ok, true, renderedStale.error);
  assert.equal(renderedStale.manifest.contracts[0].meaning_status, 'STALE');
  assert.equal(renderedStale.manifest.contracts[0].evidence_status, 'STALE');

  // หาก Zone 2 เซ็นรับรอง policy ใหม่นำก่อน while Zone 3 ยังไม่เซ็นใหม่ → Zone 3 ต้องยังคงเป็น STALE (ไม่ใช่ INVALID_APPROVAL)
  const newPolicyDigest = policyDigest(deps.parseYaml(newPolicyYml));
  const z2NewPayload = { ...z2Payload, policy_digest: newPolicyDigest };
  const z2NewCert = {
    zone: 2,
    reviewed_commit: 'abc1234',
    certified_against: fm.source_digest,
    meaning_digest: curMeaning,
    policy_digest: newPolicyDigest,
    approval_ref: {
      provider: 'github', repository_node_id: 'R_test', pr_id: 3, review_id: 33,
      author_node_id: 'U_kgDOChM-vA', payload_digest: payloadDigest(z2NewPayload),
    },
  };
  const mdZ2New = withCert(rawBase, 'api', 'GET /', {
    cert: z2NewCert,
    records: [{
      ...evBase,
      approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 2, review_id: 22, author_node_id: z3Signer, payload_digest: payloadDigest(z3Payload) },
    }],
  });
  fs.writeFileSync(abs, mdZ2New);
  const fetchWithHistory = async ({ review_id }) => {
    const p = review_id === 33 ? z2NewPayload : review_id === 11 ? z2Payload : z3Payload;
    const author = review_id === 22 ? z3Signer : 'U_kgDOChM-vA';
    return { state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(p) + '\n```', author_node_id: author, repository_node_id: 'R_test', commit_id: 'abc1234' };
  };
  const repZ2SignedFirst = await validate(repo, {
    deps: await makeDeps(repo, { fetchReview: fetchWithHistory }),
    gitOps: {
      isShallow: () => false,
      worktreeDigest: () => 'sha256:fake-worktree-digest',
      listCommitsTouching: () => ['oldcommit1'],
      readFileAtCommit: () => signedMd,
    },
    mutate: false,
  });
  assert.equal(repZ2SignedFirst.valid, true, JSON.stringify(repZ2SignedFirst.findings));
  assert.equal(repZ2SignedFirst.endpoints[0].meaning.status, 'CERTIFIED');
  assert.equal(repZ2SignedFirst.endpoints[0].evidence.status, 'STALE');

  // หากประวัติ git อ่านไม่ได้ (listCommitsTouching: () => null) → Zone 3 fail closed เป็น UNVERIFIED
  const repIncompleteGit = await validate(repo, {
    deps: await makeDeps(repo, { fetchReview }),
    gitOps: { listCommitsTouching: () => null, readFileAtCommit: () => null },
    mutate: false,
  });
  assert.equal(repIncompleteGit.endpoints[0].evidence.status, 'UNVERIFIED');
});

test('validate: ลบ MD ของ retired domain:null ต้องแจ้ง retired_md_lost แม้มี active named domain เดียวกันอยู่', async (t) => {
  const rAdmin = { ...route('api', 'GET', '/shared'), domain: 'admin.example.test' };
  const idAdmin = endpointId({ app_id: 'api', domain: 'admin.example.test', method: 'GET', path: '/shared' });
  const repo = makeRepo({ routes: [rAdmin] });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'endpoint-map.yml'),
    [
      'entries:',
      '  - {app_id: api, domain: null, endpoint: "GET /shared", status: retired, disposition: obsolete, approved_by: admin}',
      '  - {app_id: api, domain: "admin.example.test", endpoint: "GET /shared", status: active}',
      'unresolved_candidates: []',
      '',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(repo, 'docs', 'api', 'contracts', 'api'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'contracts', contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: idAdmin })),
    stubMd('api', 'GET /shared', { fm: { domain: 'admin.example.test' } }),
  );
  const rep = await validate(repo, {
    deps: await makeDeps(repo, { computeFrontmatter: (r, appId, ep, dom) => fixtureFm(appId, ep, { domain: dom ?? null }) }),
    mutate: false,
  });
  assert.equal(rep.valid, false);
  assert.ok(rep.findings.some((f) => f.code === 'retired_md_lost'), JSON.stringify(rep.findings));
});

test('validate: computeFrontmatter คืน null หรือ throw → digest_recompute_failed (fail closed)', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const repNull = await validate(repo, {
    deps: await makeDeps(repo, { computeFrontmatter: () => null }),
    mutate: false,
  });
  assert.equal(repNull.valid, false);
  assert.ok(repNull.findings.some((f) => f.code === 'digest_recompute_failed'));

  const repThrow = await validate(repo, {
    deps: await makeDeps(repo, { computeFrontmatter: () => { throw new Error('boom'); } }),
    mutate: false,
  });
  assert.equal(repThrow.valid, false);
  assert.ok(repThrow.findings.some((f) => f.code === 'digest_recompute_failed' && f.detail.includes('boom')));
});

test('validate: domain: null และ named domain บน endpoint เดียวกันแยก endpointKey และ MD อิสระต่อกัน', async (t) => {
  const rNull = { ...route('api', 'GET', '/shared'), domain: null };
  const rAdmin = { ...route('api', 'GET', '/shared'), domain: 'admin.example.test' };
  const idNull = endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/shared' });
  const idAdmin = endpointId({ app_id: 'api', domain: 'admin.example.test', method: 'GET', path: '/shared' });
  const repo = makeRepo({ routes: [rNull, rAdmin] });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'endpoint-map.yml'),
    [
      'entries:',
      '  - {app_id: api, domain: null, endpoint: "GET /shared", status: active}',
      '  - {app_id: api, domain: "admin.example.test", endpoint: "GET /shared", status: active}',
      'unresolved_candidates: []',
      '',
    ].join('\n'),
  );
  const contractsDir = path.join(repo, 'docs', 'api', 'contracts');
  fs.mkdirSync(path.join(contractsDir, 'api'), { recursive: true });
  fs.writeFileSync(
    path.join(contractsDir, contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: idNull })),
    stubMd('api', 'GET /shared', { fm: { domain: null } }),
  );
  fs.writeFileSync(
    path.join(contractsDir, contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: idAdmin })),
    stubMd('api', 'GET /shared', { fm: { domain: 'admin.example.test' } }),
  );
  const rep = await validate(repo, {
    deps: await makeDeps(repo, {
      computeFrontmatter: (r, appId, ep, dom) => fixtureFm(appId, ep, {
        domain: dom ?? null,
      }),
    }),
    mutate: false,
  });
  assert.equal(rep.valid, true, JSON.stringify(rep.findings));
  assert.equal(rep.endpoints.length, 2);
  assert.ok(rep.approval.byEndpoint[JSON.stringify(['api', null, 'GET /shared'])]);
  assert.ok(rep.approval.byEndpoint[JSON.stringify(['api', 'admin.example.test', 'GET /shared'])]);
});

test('validate real-git: delete+recreate, monorepo subdir ./ resolution, shallow clone fail-closed, และ policy symlink rejected', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'git-bare-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'git-work-'));
  const shallow = fs.mkdtempSync(path.join(os.tmpdir(), 'git-shallow-'));
  t.after(() => {
    for (const d of [bare, work, shallow]) fs.rmSync(d, { recursive: true, force: true });
  });
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

  git(bare, ['init', '--bare', '-b', 'main']);
  git(work, ['init', '-b', 'main']);
  git(work, ['config', 'user.email', 'test@example.test']);
  git(work, ['config', 'user.name', 'Test']);

  const subRepo = path.join(work, 'services', 'mono');
  const contractRel = `docs/api/contracts/${contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) })}`;
  fs.mkdirSync(path.dirname(path.join(subRepo, contractRel)), { recursive: true });
  fs.writeFileSync(path.join(subRepo, 'docs', 'api', 'contract-policy.yml'), POLICY_YML);
  fs.writeFileSync(path.join(subRepo, contractRel), stubMd('api', 'GET /'));
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'c1 create']);
  // commit 2: delete the contract file (F1)
  fs.unlinkSync(path.join(subRepo, contractRel));
  git(work, ['add', '-A']);
  git(work, ['commit', '-m', 'c2 delete']);
  // commit 3: re-create the contract file inside monorepo subdir (F2) + ignore render outputs
  fs.writeFileSync(path.join(work, '.gitignore'), 'build/wiki-*\n');
  fs.mkdirSync(path.dirname(path.join(subRepo, contractRel)), { recursive: true });
  fs.writeFileSync(path.join(subRepo, contractRel), `${stubMd('api', 'GET /')}\n<!-- v2 -->\n`);
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'c3 recreate']);
  git(work, ['remote', 'add', 'origin', bare]);
  git(work, ['push', 'origin', 'HEAD:main']);

  // F1 (--diff-filter=d) + F2 (${commit}:./${relPath}) บน subdirectory repoRoot
  const ops = defaultGitOps(subRepo);
  assert.equal(ops.isShallow(), false);
  const commits = ops.listCommitsTouching(contractRel);
  assert.equal(commits.length, 2, 'ต้องได้เฉพาะ commit c3 และ c1 (ไม่รวม c2 ที่ลบไฟล์)');
  for (const c of commits) {
    assert.ok(ops.readFileAtCommit(contractRel, c)?.includes('# GET /'), `ต้องอ่าน ${contractRel} ที่ commit ${c} ใน monorepo subdir ได้`);
  }

  // Shallow clone (--depth 1): defaultGitOps.isShallow() ต้องคืน true และ Zone 3 ต้อง fail closed (UNVERIFIED)
  execFileSync('git', ['clone', '--depth', '1', `file://${bare}`, shallow], { encoding: 'utf8' });
  const shallowSub = path.join(shallow, 'services', 'mono');
  assert.equal(defaultGitOps(shallowSub).isShallow(), true);

  // เตรียม Zone 2 + Zone 3 ใน shallowSub เพื่อตรวจสอบว่า shallow history ทำให้ Zone 3 เป็น UNVERIFIED
  const shallowMdPath = path.join(shallowSub, contractRel);
  fs.writeFileSync(
    path.join(shallowSub, 'docs', 'api', 'endpoint-map.yml'),
    'entries:\n  - {app_id: api, endpoint: "GET /", status: active}\nunresolved_candidates: []\n',
  );
  fs.writeFileSync(
    path.join(shallowSub, 'extract.fixture.json'),
    JSON.stringify({ extractor_version: 'fixture-extract-v1', apps: [{ app_id: 'api', stack_kind: 'laravel6', routes: [route('api', 'GET', '/')] }], spa_callers: [], observed_external: [] }),
  );
  const z3Signer = 'U_kgDOZ3Reviewer';
  fs.writeFileSync(path.join(shallowSub, 'docs', 'api', 'contract-policy.yml'), POLICY_YML.replace('  zone3: []', `  zone3:\n    - ${z3Signer}`));
  fs.mkdirSync(path.join(shallowSub, 'build'), { recursive: true });
  fs.writeFileSync(path.join(shallowSub, 'build', 'ok.json'), 'ok\n');
  const sha = await import('node:crypto');
  const artHash = `sha256:${sha.createHash('sha256').update('ok\n').digest('hex')}`;
  const curText = stubMd('api', 'GET /').replace('## Test Cases\nunresolved — ยังไม่ได้กำหนด case ที่ต้องตรวจ (required_for: ci|deployment)', '## Test Cases\n- TC-1: ok');
  const parsedCur = parseContract(curText);
  const deps = await makeDeps(shallowSub);
  const pDigest = policyDigest(deps.parseYaml(fs.readFileSync(path.join(shallowSub, 'docs', 'api', 'contract-policy.yml'), 'utf8')));
  const curMeaning = meaningDigest(parsedCur.zone2Text);
  const evBase = {
    id: 'EVD-1', scope: 'ci', verdict: 'pass', case_ids: ['TC-1'],
    source_digest: parsedCur.frontmatter.source_digest, meaning_digest: curMeaning, test_digest: parsedCur.frontmatter.test_digest, bruno_digest: null,
    revision: 'abc1234', environment: 'ci', build_or_deployment_id: null, observed_at: '2026-10-01T00:00:00Z',
    artifact: { uri: './build/ok.json', sha256: artHash }, supersedes: null,
  };
  const z3Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION, repository_node_id: 'R_test', app_id: 'api', endpoint: 'GET /', domain: null,
    zone: 3, reviewed_commit: 'abc1234', policy_digest: pDigest,
    digests: { source_digest: parsedCur.frontmatter.source_digest, meaning_digest: curMeaning, evidence_digest: deps.evidenceDigest(evBase) },
  };
  fs.writeFileSync(shallowMdPath, withCert(curText, 'api', 'GET /', {
    records: [{ ...evBase, approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9, author_node_id: z3Signer, payload_digest: payloadDigest(z3Payload) } }],
  }));
  const repShallow = await validate(shallowSub, {
    deps: await makeDeps(shallowSub, {
      fetchReview: async () => ({
        state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(z3Payload) + '\n```',
        author_node_id: z3Signer, repository_node_id: 'R_test', commit_id: 'abc1234',
      }),
    }),
    gitOps: defaultGitOps(shallowSub),
    mutate: false,
  });
  assert.equal(repShallow.endpoints.length, 1, JSON.stringify({ operational: repShallow.operational_error, findings: repShallow.findings }));
  assert.equal(repShallow.endpoints[0].evidence.status, 'UNVERIFIED', 'shallow clone ต้องไม่ยอมให้ Zone 3 ผ่าน');
  const shallowEvApproval = Object.values(repShallow.approval.byEndpoint)[0]?.evidence?.['EVD-1'];
  assert.equal(shallowEvApproval?.state, 'approval_unverified');
  assert.match(shallowEvApproval?.reason ?? '', /shallow|git/i);

  // Control: non-shallow subRepo พร้อม fixture เดียวกัน → PASS + isShallow() === null → fail closed (UNVERIFIED)
  const fullMdPath = path.join(subRepo, contractRel);
  fs.writeFileSync(
    path.join(subRepo, 'docs', 'api', 'endpoint-map.yml'),
    'entries:\n  - {app_id: api, endpoint: "GET /", status: active}\nunresolved_candidates: []\n',
  );
  fs.writeFileSync(
    path.join(subRepo, 'extract.fixture.json'),
    JSON.stringify({ extractor_version: 'fixture-extract-v1', apps: [{ app_id: 'api', stack_kind: 'laravel6', routes: [route('api', 'GET', '/')] }], spa_callers: [], observed_external: [] }),
  );
  fs.writeFileSync(path.join(subRepo, 'docs', 'api', 'contract-policy.yml'), POLICY_YML.replace('  zone3: []', `  zone3:\n    - ${z3Signer}`));
  fs.mkdirSync(path.join(subRepo, 'build'), { recursive: true });
  fs.writeFileSync(path.join(subRepo, 'build', 'ok.json'), 'ok\n');
  fs.writeFileSync(fullMdPath, withCert(curText, 'api', 'GET /', {
    records: [{ ...evBase, approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9, author_node_id: z3Signer, payload_digest: payloadDigest(z3Payload) } }],
  }));
  const fetchZ3Review = async () => ({
    state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(z3Payload) + '\n```',
    author_node_id: z3Signer, repository_node_id: 'R_test', commit_id: 'abc1234',
  });
  const realFullGitOps = defaultGitOps(subRepo);
  const repFull = await validate(subRepo, {
    deps: await makeDeps(subRepo, { fetchReview: fetchZ3Review }),
    gitOps: realFullGitOps,
    mutate: false,
  });
  assert.equal(repFull.endpoints[0].evidence.status, 'PASS', JSON.stringify(repFull.approval));
  assert.equal(Object.values(repFull.approval.byEndpoint)[0]?.evidence?.['EVD-1']?.state, 'valid');
  assert.match(repFull.approval.worktree_digest ?? '', /^sha256:[0-9a-f]{64}$/);

  const repNullShallow = await validate(subRepo, {
    deps: await makeDeps(subRepo, { fetchReview: fetchZ3Review }),
    gitOps: { ...realFullGitOps, isShallow: () => null },
    mutate: false,
  });
  assert.equal(repNullShallow.endpoints[0].evidence.status, 'UNVERIFIED', 'isShallow() === null ต้อง fail closed');
  assert.equal(Object.values(repNullShallow.approval.byEndpoint)[0]?.evidence?.['EVD-1']?.state, 'approval_unverified');

  const opsWithoutShallow = { ...realFullGitOps };
  delete opsWithoutShallow.isShallow;
  const repMissingShallow = await validate(subRepo, {
    deps: await makeDeps(subRepo, { fetchReview: fetchZ3Review }),
    gitOps: opsWithoutShallow,
    mutate: false,
  });
  assert.equal(repMissingShallow.endpoints[0].evidence.status, 'UNVERIFIED', 'adapter ที่ไม่มี isShallow() ต้อง fail closed');
  assert.equal(Object.values(repMissingShallow.approval.byEndpoint)[0]?.evidence?.['EVD-1']?.state, 'approval_unverified');

  // R5-B2: worktree_digest parity ใน runRender — clean ผ่าน PASS, null===null fail closed → UNVERIFIED, แก้ source หลัง validate → UNVERIFIED
  const renderDeps = await loadRealRenderDeps(subRepo);
  const okRender = await runRender({
    repoRoot: subRepo,
    outDir: path.join(subRepo, 'build', 'wiki-ok'),
    approvalReport: repFull,
    deps: renderDeps,
  });
  assert.equal(okRender.manifest.contracts[0].evidence_status, 'PASS');

  const nullDigestReport = { ...repFull, approval: { ...repFull.approval, worktree_digest: null } };
  const nullDigestRender = await runRender({
    repoRoot: subRepo,
    outDir: path.join(subRepo, 'build', 'wiki-null-digest'),
    approvalReport: nullDigestReport,
    gitOps: { ...realFullGitOps, blobOid: () => null, worktreeDigest: () => null },
    deps: renderDeps,
  });
  assert.equal(nullDigestRender.ok, true, nullDigestRender.error);
  assert.equal(nullDigestRender.manifest.contracts[0].evidence_status, 'UNVERIFIED', 'null === null worktree_digest ต้องไม่ปล่อย PASS');

  fs.mkdirSync(path.join(subRepo, 'app', 'Http', 'Controllers'), { recursive: true });
  fs.writeFileSync(path.join(subRepo, 'app', 'Http', 'Controllers', 'HomeController.php'), '<?php // modified after validate\n');
  const staleRender = await runRender({
    repoRoot: subRepo,
    outDir: path.join(subRepo, 'build', 'wiki-stale'),
    approvalReport: repFull,
    deps: renderDeps,
  });
  assert.equal(staleRender.manifest.contracts[0].evidence_status, 'UNVERIFIED', 'แก้ไขไฟล์ source หลัง validate ต้อง fail closed เป็น UNVERIFIED');

  // symlink ที่ contract-policy.yml ต้องถูก readPolicyFile ปฏิเสธ
  const polPath = path.join(shallowSub, 'docs', 'api', 'contract-policy.yml');
  fs.unlinkSync(polPath);
  fs.symlinkSync('/etc/hosts', polPath);
  const polRes = readPolicyFile(shallowSub, deps);
  assert.match(polRes.error ?? '', /symlink|ออกนอก repo/);
});

test('validate real-git: git mv / rename ยังคงจับ Zone 2 signer เดิมเพื่อบังคับ Separation of Duties', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'git-mv-sod-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' });

  git(['init']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);

  const zSigner = 'U_kgDOSameRenameSigner';
  const oldRel = 'docs/api/contracts/api/legacy-home.md';
  const newRel = `docs/api/contracts/${contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) })}`;
  fs.mkdirSync(path.dirname(path.join(work, oldRel)), { recursive: true });
  fs.writeFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), POLICY_YML.replace('  zone2: []', `  zone2:\n    - ${zSigner}`).replace('  zone3: []', `  zone3:\n    - ${zSigner}`));
  fs.writeFileSync(
    path.join(work, 'docs', 'api', 'endpoint-map.yml'),
    'entries:\n  - {app_id: api, endpoint: "GET /", status: active}\nunresolved_candidates: []\n',
  );
  fs.writeFileSync(
    path.join(work, 'extract.fixture.json'),
    JSON.stringify({ extractor_version: 'fixture-extract-v1', apps: [{ app_id: 'api', stack_kind: 'laravel6', routes: [route('api', 'GET', '/')] }], spa_callers: [], observed_external: [] }),
  );
  const baseCur = stubMd('api', 'GET /').replace('## Test Cases\nunresolved — ยังไม่ได้กำหนด case ที่ต้องตรวจ (required_for: ci|deployment)', '## Test Cases\n- TC-1: ok');
  const parsedBase = parseContract(baseCur);
  const curMeaning = meaningDigest(parsedBase.zone2Text);
  const deps = await makeDeps(work);
  const pDigest = policyDigest(deps.parseYaml(fs.readFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), 'utf8')));
  const z2Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION, repository_node_id: 'R_test', app_id: 'api', endpoint: 'GET /', domain: null,
    zone: 2, reviewed_commit: 'abc1111', policy_digest: pDigest,
    digests: { source_digest: parsedBase.frontmatter.source_digest, meaning_digest: curMeaning },
  };
  fs.writeFileSync(path.join(work, oldRel), withCert(baseCur, 'api', 'GET /', {
    cert: {
      reviewed_commit: 'abc1111',
      certified_against: parsedBase.frontmatter.source_digest,
      meaning_digest: curMeaning,
      policy_digest: pDigest,
      approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 2, author_node_id: zSigner, payload_digest: payloadDigest(z2Payload) },
    },
  }));
  git(['add', '.']);
  git(['commit', '-m', 'c1 sign zone2 under old filename']);

  // git mv ไปชื่อใหม่ และถอด Zone 2 certification ออก แล้วให้ signer เดิมมาเซ็น Zone 3
  fs.mkdirSync(path.dirname(path.join(work, newRel)), { recursive: true });
  git(['mv', oldRel, newRel]);
  fs.mkdirSync(path.join(work, 'build'), { recursive: true });
  fs.writeFileSync(path.join(work, 'build', 'ok.json'), 'ok\n');
  const sha = await import('node:crypto');
  const artHash = `sha256:${sha.createHash('sha256').update('ok\n').digest('hex')}`;
  const evBase = {
    id: 'EVD-1', scope: 'ci', verdict: 'pass', case_ids: ['TC-1'],
    source_digest: parsedBase.frontmatter.source_digest, meaning_digest: curMeaning, test_digest: parsedBase.frontmatter.test_digest, bruno_digest: null,
    revision: 'abc2222', environment: 'ci', build_or_deployment_id: null, observed_at: '2026-10-02T00:00:00Z',
    artifact: { uri: './build/ok.json', sha256: artHash }, supersedes: null,
  };
  const z3Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION, repository_node_id: 'R_test', app_id: 'api', endpoint: 'GET /', domain: null,
    zone: 3, reviewed_commit: 'abc2222', policy_digest: pDigest,
    digests: { source_digest: parsedBase.frontmatter.source_digest, meaning_digest: curMeaning, evidence_digest: deps.evidenceDigest(evBase) },
  };
  fs.writeFileSync(path.join(work, newRel), withCert(baseCur, 'api', 'GET /', {
    records: [{ ...evBase, approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 2, review_id: 9, author_node_id: zSigner, payload_digest: payloadDigest(z3Payload) } }],
  }));
  git(['add', '.']);
  git(['commit', '-m', 'c2 rename via git mv and sign zone3 by same operator']);

  const rep = await validate(work, {
    deps: await makeDeps(work, {
      fetchReview: async () => ({
        state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(z3Payload) + '\n```',
        author_node_id: zSigner, repository_node_id: 'R_test', commit_id: 'abc2222',
      }),
    }),
    gitOps: defaultGitOps(work),
    mutate: false,
  });
  assert.equal(rep.endpoints[0].evidence.status, 'UNVERIFIED', 'git mv ต้องไม่รีเซ็ตประวัติ Zone 2 signer');
  const evApproval = Object.values(rep.approval.byEndpoint)[0]?.evidence?.['EVD-1'];
  assert.equal(evApproval?.state, 'invalid_approval');
  assert.match(evApproval?.reason ?? '', /separation of duties/i);
});

test('validate + render real-git: gitignored routes/api.php ยังถูก source_inputs.digest จับเมื่อแก้หลัง validate → UNVERIFIED', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'git-ignored-route-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' });

  git(['init']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(
    path.join(work, '.gitignore'),
    [
      'routes/api.php',
      'routes/extra.php',
      'app/Services/RouteOnlyDep.php',
      'app/Services/FmOnlyDep.php',
      'tests/RouteOnlyTest.php',
      'tests/FmOnlyTestFile.php',
      'tests/FmOnlyObjTest.php',
      'services/api/',
      'build/wiki-*',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(work, 'artisan'), '#!/usr/bin/env php\n');
  fs.mkdirSync(path.join(work, 'routes'), { recursive: true });
  fs.writeFileSync(path.join(work, 'routes', 'api.php'), "<?php\nRoute::get('/', fn () => 'v1');\n");
  fs.writeFileSync(path.join(work, 'routes', 'extra.php'), "<?php\n// extra decl v1\n");
  fs.mkdirSync(path.join(work, 'app', 'Services'), { recursive: true });
  fs.writeFileSync(path.join(work, 'app', 'Services', 'RouteOnlyDep.php'), "<?php\nclass RouteOnlyDep { public static function v() { return 1; } }\n");
  fs.writeFileSync(path.join(work, 'app', 'Services', 'FmOnlyDep.php'), "<?php\nclass FmOnlyDep { public static function v() { return 1; } }\n");
  fs.mkdirSync(path.join(work, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(work, 'tests', 'RouteOnlyTest.php'), "<?php\n// route-only test v1\n");
  fs.writeFileSync(path.join(work, 'tests', 'FmOnlyTestFile.php'), "<?php\n// fm test_files v1\n");
  fs.writeFileSync(path.join(work, 'tests', 'FmOnlyObjTest.php'), "<?php\n// fm tests object v1\n");
  fs.mkdirSync(path.join(work, 'services', 'api', 'app', 'Providers'), { recursive: true });
  fs.writeFileSync(path.join(work, 'services', 'api', 'app', 'Providers', 'RouteServiceProvider.php'), "<?php\n// sub-app provider v1\n");
  fs.mkdirSync(path.join(work, 'services', 'api', 'bootstrap'), { recursive: true });
  fs.writeFileSync(path.join(work, 'services', 'api', 'bootstrap', 'app.php'), "<?php\n// sub-app bootstrap v1\n");

  const contractRel = `docs/api/contracts/${contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) })}`;
  fs.mkdirSync(path.dirname(path.join(work, contractRel)), { recursive: true });
  const z3Signer = 'U_kgDOZ3Reviewer';
  fs.writeFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), POLICY_YML.replace('  zone3: []', `  zone3:\n    - ${z3Signer}`));
  fs.writeFileSync(
    path.join(work, 'docs', 'api', 'endpoint-map.yml'),
    'entries:\n  - {app_id: api, endpoint: "GET /", status: active}\nunresolved_candidates: []\n',
  );
  const rWithDecl = {
    ...route('api', 'GET', '/'),
    declarations: [{ file: 'routes/extra.php', line: 2 }],
    files: ['app/Services/RouteOnlyDep.php'],
    test_files: ['tests/RouteOnlyTest.php'],
  };
  fs.writeFileSync(
    path.join(work, 'extract.fixture.json'),
    JSON.stringify({ extractor_version: 'fixture-extract-v1', apps: [{ app_id: 'api', app_root: 'services/api', stack_kind: 'laravel6', routes: [rWithDecl] }], spa_callers: [], observed_external: [] }),
  );
  fs.mkdirSync(path.join(work, 'build'), { recursive: true });
  fs.writeFileSync(path.join(work, 'build', 'ok.json'), 'ok\n');
  const sha = await import('node:crypto');
  const artHash = `sha256:${sha.createHash('sha256').update('ok\n').digest('hex')}`;
  const curText = stubMd('api', 'GET /', {
    fm: {
      files: ['app/Services/FmOnlyDep.php'],
      test_binding: 'mapped',
      tests: [{ file: 'tests/FmOnlyObjTest.php', id: 'TC-1' }],
      test_files: ['tests/FmOnlyTestFile.php'],
    },
  })
    .replace('## Test Cases\nunresolved — ยังไม่ได้กำหนด case ที่ต้องตรวจ (required_for: ci|deployment)', '## Test Cases\n- TC-1: ok');
  const parsedCur = parseContract(curText);
  const deps = await makeDeps(work);
  const pDigest = policyDigest(deps.parseYaml(fs.readFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), 'utf8')));
  const curMeaning = meaningDigest(parsedCur.zone2Text);
  const evBase = {
    id: 'EVD-1', scope: 'ci', verdict: 'pass', case_ids: ['TC-1'],
    source_digest: parsedCur.frontmatter.source_digest, meaning_digest: curMeaning, test_digest: parsedCur.frontmatter.test_digest, bruno_digest: null,
    revision: 'abc1234', environment: 'ci', build_or_deployment_id: null, observed_at: '2026-10-01T00:00:00Z',
    artifact: { uri: './build/ok.json', sha256: artHash }, supersedes: null,
  };
  const z3Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION, repository_node_id: 'R_test', app_id: 'api', endpoint: 'GET /', domain: null,
    zone: 3, reviewed_commit: 'abc1234', policy_digest: pDigest,
    digests: { source_digest: parsedCur.frontmatter.source_digest, meaning_digest: curMeaning, evidence_digest: deps.evidenceDigest(evBase) },
  };
  fs.writeFileSync(path.join(work, contractRel), withCert(curText, 'api', 'GET /', {
    records: [{ ...evBase, approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9, author_node_id: z3Signer, payload_digest: payloadDigest(z3Payload) } }],
  }));
  git(['add', '.']);
  git(['commit', '-m', 'c1 initial with gitignored routes/api.php and isolated source_inputs']);

  const rep = await validate(work, {
    deps: await makeDeps(work, {
      computeFrontmatter: (r, appId, ep) => fixtureFm(appId, ep, {
        files: ['app/Services/FmOnlyDep.php'],
        test_binding: 'mapped',
        tests: [{ file: 'tests/FmOnlyObjTest.php', id: 'TC-1' }],
        test_files: ['tests/FmOnlyTestFile.php'],
      }),
      fetchReview: async () => ({
        state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(z3Payload) + '\n```',
        author_node_id: z3Signer, repository_node_id: 'R_test', commit_id: 'abc1234',
      }),
    }),
    gitOps: defaultGitOps(work),
    mutate: false,
  });
  assert.equal(rep.endpoints[0].evidence.status, 'PASS');
  for (const expectedPath of [
    'routes/api.php',
    'routes/extra.php',
    'app/Services/RouteOnlyDep.php',
    'tests/RouteOnlyTest.php',
    'app/Services/FmOnlyDep.php',
    'tests/FmOnlyTestFile.php',
    'tests/FmOnlyObjTest.php',
    'services/api/app/Providers/RouteServiceProvider.php',
    'services/api/bootstrap/app.php',
  ]) {
    assert.ok(rep.approval.source_inputs?.paths?.includes(expectedPath), `source_inputs.paths ต้องมี ${expectedPath}`);
  }

  const renderDeps = await loadRealRenderDeps(work);
  const cleanRender = await runRender({
    repoRoot: work,
    outDir: path.join(work, 'build', 'wiki-clean'),
    approvalReport: rep,
    deps: renderDeps,
  });
  assert.equal(cleanRender.manifest.contracts[0].evidence_status, 'PASS');

  // ทดสอบแยกทีละสาขาของ collectExtractorInputPaths โดยไฟล์ก่อนหน้าถูกคืนค่าเดิมทุกครั้ง (worktreeDigest เท่าเดิมทุกครั้งเพราะทุกไฟล์ถูก .gitignore)
  const isolatedMutations = [
    { rel: 'routes/api.php', orig: "<?php\nRoute::get('/', fn () => 'v1');\n", next: "<?php\nRoute::get('/', fn () => 'v2-mutated');\n", tag: 'root-probe' },
    { rel: 'routes/extra.php', orig: "<?php\n// extra decl v1\n", next: "<?php\n// extra decl v2\n", tag: 'route-decl' },
    { rel: 'app/Services/RouteOnlyDep.php', orig: "<?php\nclass RouteOnlyDep { public static function v() { return 1; } }\n", next: "<?php\nclass RouteOnlyDep { public static function v() { return 2; } }\n", tag: 'route-files' },
    { rel: 'tests/RouteOnlyTest.php', orig: "<?php\n// route-only test v1\n", next: "<?php\n// route-only test v2\n", tag: 'route-test-files' },
    { rel: 'app/Services/FmOnlyDep.php', orig: "<?php\nclass FmOnlyDep { public static function v() { return 1; } }\n", next: "<?php\nclass FmOnlyDep { public static function v() { return 2; } }\n", tag: 'fm-files' },
    { rel: 'tests/FmOnlyTestFile.php', orig: "<?php\n// fm test_files v1\n", next: "<?php\n// fm test_files v2\n", tag: 'fm-test-files' },
    { rel: 'tests/FmOnlyObjTest.php', orig: "<?php\n// fm tests object v1\n", next: "<?php\n// fm tests object v2\n", tag: 'fm-tests-obj' },
    { rel: 'services/api/bootstrap/app.php', orig: "<?php\n// sub-app bootstrap v1\n", next: "<?php\n// sub-app bootstrap v2\n", tag: 'app-root-probe' },
  ];
  for (const m of isolatedMutations) {
    fs.writeFileSync(path.join(work, m.rel), m.next);
    assert.equal(defaultGitOps(work).worktreeDigest(), rep.approval.worktree_digest);
    const out = await runRender({
      repoRoot: work,
      outDir: path.join(work, 'build', `wiki-mut-${m.tag}`),
      approvalReport: rep,
      deps: renderDeps,
    });
    assert.equal(out.manifest.contracts[0].evidence_status, 'UNVERIFIED', `แก้ ${m.rel} (${m.tag}) หลัง validate ต้อง fail closed เป็น UNVERIFIED`);
    fs.writeFileSync(path.join(work, m.rel), m.orig);
  }
});

test('validate + render real-git: symlink routes/api.php hash target bytes และ fail closed เมื่อชี้ข้าม repo', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'git-symlink-route-'));
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-ext-target-'));
  t.after(() => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  });
  const git = (args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' });

  git(['init']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(work, '.gitignore'), 'routes/api.php\nroutes/real-api.php\nbuild/wiki-*\n');
  fs.writeFileSync(path.join(work, 'artisan'), '#!/usr/bin/env php\n');
  fs.mkdirSync(path.join(work, 'routes'), { recursive: true });
  fs.writeFileSync(path.join(work, 'routes', 'real-api.php'), "<?php\nRoute::get('/', fn () => 'target-v1');\n");
  fs.symlinkSync('real-api.php', path.join(work, 'routes', 'api.php'));

  const contractRel = `docs/api/contracts/${contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) })}`;
  fs.mkdirSync(path.dirname(path.join(work, contractRel)), { recursive: true });
  const z3Signer = 'U_kgDOZ3Reviewer';
  fs.writeFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), POLICY_YML.replace('  zone3: []', `  zone3:\n    - ${z3Signer}`));
  fs.writeFileSync(
    path.join(work, 'docs', 'api', 'endpoint-map.yml'),
    'entries:\n  - {app_id: api, endpoint: "GET /", status: active}\nunresolved_candidates: []\n',
  );
  fs.writeFileSync(
    path.join(work, 'extract.fixture.json'),
    JSON.stringify({ extractor_version: 'fixture-extract-v1', apps: [{ app_id: 'api', stack_kind: 'laravel6', routes: [{ ...route('api', 'GET', '/'), declarations: [{ file: 'routes/api.php', line: 2 }] }] }], spa_callers: [], observed_external: [] }),
  );
  fs.mkdirSync(path.join(work, 'build'), { recursive: true });
  fs.writeFileSync(path.join(work, 'build', 'ok.json'), 'ok\n');
  const sha = await import('node:crypto');
  const artHash = `sha256:${sha.createHash('sha256').update('ok\n').digest('hex')}`;
  const curText = stubMd('api', 'GET /').replace('## Test Cases\nunresolved — ยังไม่ได้กำหนด case ที่ต้องตรวจ (required_for: ci|deployment)', '## Test Cases\n- TC-1: ok');
  const parsedCur = parseContract(curText);
  const deps = await makeDeps(work);
  const pDigest = policyDigest(deps.parseYaml(fs.readFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), 'utf8')));
  const curMeaning = meaningDigest(parsedCur.zone2Text);
  const evBase = {
    id: 'EVD-1', scope: 'ci', verdict: 'pass', case_ids: ['TC-1'],
    source_digest: parsedCur.frontmatter.source_digest, meaning_digest: curMeaning, test_digest: parsedCur.frontmatter.test_digest, bruno_digest: null,
    revision: 'abc1234', environment: 'ci', build_or_deployment_id: null, observed_at: '2026-10-01T00:00:00Z',
    artifact: { uri: './build/ok.json', sha256: artHash }, supersedes: null,
  };
  const z3Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION, repository_node_id: 'R_test', app_id: 'api', endpoint: 'GET /', domain: null,
    zone: 3, reviewed_commit: 'abc1234', policy_digest: pDigest,
    digests: { source_digest: parsedCur.frontmatter.source_digest, meaning_digest: curMeaning, evidence_digest: deps.evidenceDigest(evBase) },
  };
  fs.writeFileSync(path.join(work, contractRel), withCert(curText, 'api', 'GET /', {
    records: [{ ...evBase, approval_ref: { provider: 'github', repository_node_id: 'R_test', pr_id: 1, review_id: 9, author_node_id: z3Signer, payload_digest: payloadDigest(z3Payload) } }],
  }));
  git(['add', '.']);
  git(['commit', '-m', 'c1 symlinked routes/api.php']);

  const rep = await validate(work, {
    deps: await makeDeps(work, {
      fetchReview: async () => ({
        state: 'APPROVED', body: '```contract-payload\n' + JSON.stringify(z3Payload) + '\n```',
        author_node_id: z3Signer, repository_node_id: 'R_test', commit_id: 'abc1234',
      }),
    }),
    gitOps: defaultGitOps(work),
    mutate: false,
  });
  assert.equal(rep.endpoints[0].evidence.status, 'PASS');

  const renderDeps = await loadRealRenderDeps(work);
  const okRender = await runRender({
    repoRoot: work,
    outDir: path.join(work, 'build', 'wiki-sym-ok'),
    approvalReport: rep,
    deps: renderDeps,
  });
  assert.equal(okRender.manifest.contracts[0].evidence_status, 'PASS');

  // แก้ target ของ symlink (link text คงเดิม แต่ target bytes เปลี่ยน) → UNVERIFIED
  fs.writeFileSync(path.join(work, 'routes', 'real-api.php'), "<?php\nRoute::get('/', fn () => 'target-v2');\n");
  assert.equal(defaultGitOps(work).worktreeDigest(), rep.approval.worktree_digest);
  const symEditRender = await runRender({
    repoRoot: work,
    outDir: path.join(work, 'build', 'wiki-sym-edit'),
    approvalReport: rep,
    deps: renderDeps,
  });
  assert.equal(symEditRender.manifest.contracts[0].evidence_status, 'UNVERIFIED', 'แก้ target ของ symlink โดย link text คงเดิมต้อง fail closed');

  // ชี้ symlink ออกนอก repo → computeInputFilesDigest คืน null และ render fail closed เป็น UNVERIFIED
  const extFile = path.join(extDir, 'outside.php');
  fs.writeFileSync(extFile, "<?php\nRoute::get('/', fn () => 'outside');\n");
  fs.unlinkSync(path.join(work, 'routes', 'api.php'));
  fs.symlinkSync(extFile, path.join(work, 'routes', 'api.php'));
  assert.equal(computeInputFilesDigest(work, ['routes/api.php']), null);
  const extSymRender = await runRender({
    repoRoot: work,
    outDir: path.join(work, 'build', 'wiki-sym-ext'),
    approvalReport: rep,
    deps: renderDeps,
  });
  assert.equal(extSymRender.manifest.contracts[0].evidence_status, 'UNVERIFIED', 'symlink ชี้ออกนอก repo ต้อง fail closed เป็น UNVERIFIED');
});

test('validate real-git: --trusted-policy-ref ปฏิเสธ policy ที่ถูกแก้ใน checkout เมื่อเทียบกับ base ref', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'git-trusted-policy-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' });

  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);
  const contractRel = `docs/api/contracts/${contractRelPath({ app_id: 'api', method: 'GET', endpoint_id: endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) })}`;
  fs.mkdirSync(path.dirname(path.join(work, contractRel)), { recursive: true });
  fs.writeFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), POLICY_YML);
  fs.writeFileSync(path.join(work, 'docs', 'api', 'endpoint-map.yml'), 'entries:\n  - {app_id: api, endpoint: "GET /", status: active}\nunresolved_candidates: []\n');
  fs.writeFileSync(path.join(work, 'extract.fixture.json'), JSON.stringify({ extractor_version: 'v1', apps: [{ app_id: 'api', stack_kind: 'laravel6', routes: [route('api', 'GET', '/')] }], spa_callers: [], observed_external: [] }));
  fs.writeFileSync(path.join(work, contractRel), stubMd('api', 'GET /'));
  git(['add', '.']);
  git(['commit', '-m', 'base trusted policy']);

  const okRep = await runValidation({ repoRoot: work, deps: await makeDeps(work), gitOps: defaultGitOps(work), trustedPolicyRef: 'main', mutate: false });
  assert.equal(okRep.valid, true, JSON.stringify(okRep.findings));

  // แก้ contract-policy.yml ใน checkout ให้ต่างจาก main → --trusted-policy-ref main ต้อง fail
  fs.writeFileSync(path.join(work, 'docs', 'api', 'contract-policy.yml'), POLICY_YML.replace('U_kgDOChM-vA', 'U_kgDOAttacker'));
  const badRep = await runValidation({ repoRoot: work, deps: await makeDeps(work), gitOps: defaultGitOps(work), trustedPolicyRef: 'main', mutate: false });
  assert.equal(badRep.valid, false);
  assert.ok(badRep.findings.some((f) => f.code === 'policy_untrusted_change'));
});

// ---- approval.source: advisor-receipt (opt-in) -------------------------------------

const ADVISOR_POLICY_YML = `repository: {provider: github, full_name: o/r, node_id: R_test}
signers:
  zone2: []
  zone3: []
  same_operator_node_ids: []
approval:
  source: advisor-receipt
  zone2_seats:
    - "codex:gpt-6-luna[max]"
  zone3_seats:
    - "agy:gemini-4-carbon-high"
`;

function buildAdvisorBase(policyYml) {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  fs.writeFileSync(path.join(repo, 'docs/api/contract-policy.yml'), policyYml);
  return repo;
}

function buildAdvisorCase(policyYml) {
  const repo = buildAdvisorBase(policyYml);
  writeAdvisorEvidence(repo, policyYml, 'd'.repeat(40));
  return repo;
}

// เขียน receipt + outbox + Certification ที่ผูก head (outbox ถูกเขียนหลัง commit ที่รีวิว)
function writeAdvisorEvidence(repo, policyYml, head) {
  const pDigest = policyDigest(parseYaml(policyYml));
  const fm = fixtureFm('api', 'GET /');
  const curMeaning = meaningDigest(parseContract(stubMd('api', 'GET /')).zone2Text);
  const payload = zone2Payload(fm, { meaning_digest: curMeaning, certified_against: fm.source_digest, policy_digest: pDigest, reviewed_commit: head });
  const pd = payloadDigest(payload);
  const receipt = JSON.stringify(fullReceipt());
  const outbox = `REVIEWED_HEAD: ${head}\nVERDICT: APPROVE\nPAYLOAD_DIGEST: ${pd}\nTEAM_DONE rev-1\n`;
  fs.mkdirSync(path.join(repo, 'docs/api/reviews'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs/api/reviews/get-root.receipt.json'), receipt);
  fs.writeFileSync(path.join(repo, 'docs/api/reviews/get-root.outbox.txt'), outbox);
  const sha = (s) => `sha256:${crypto.createHash('sha256').update(s).digest('hex')}`;
  const md = withCert(stubMd('api', 'GET /'), 'api', 'GET /', {
    cert: {
      reviewed_commit: head,
      meaning_digest: curMeaning,
      certified_against: fm.source_digest,
      policy_digest: pDigest,
      approval_ref: {
        provider: 'advisor-receipt', seat: 'codex:gpt-6-luna[max]',
        receipt_path: 'docs/api/reviews/get-root.receipt.json', receipt_sha256: sha(receipt),
        outbox_path: 'docs/api/reviews/get-root.outbox.txt', outbox_sha256: sha(outbox),
        payload_digest: pd,
      },
    },
  });
  fs.writeFileSync(path.join(repo, 'docs/api/contracts/api', 'get--' + endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/' }) + '.md'), md);
  return { receipt, outbox };
}

const gitIn = (repo, ...args) => {
  const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

// repo จริง: commit แรก = ที่ advisor รีวิว แล้วหลักฐานตามมาทีหลัง
function advisorGitRepo() {
  const repo = buildAdvisorBase(ADVISOR_POLICY_YML);
  gitIn(repo, 'init', '-q');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  return { repo, head: gitIn(repo, 'rev-parse', 'HEAD') };
}

const invalidDetails = (rep) => rep.findings.filter((f) => f.severity === 'invalid').map((f) => f.detail).join(' | ');

test('validate advisor-receipt (a): receipt + outbox commit แล้วที่ HEAD → CERTIFIED โดยไม่เรียก GitHub', async () => {
  const { repo, head } = advisorGitRepo();
  writeAdvisorEvidence(repo, ADVISOR_POLICY_YML, head);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'evidence');
  const deps = await makeDeps(repo, { fetchReview: async () => { throw new Error('ต้องไม่เรียก GitHub'); } });
  const rep = await validate(repo, { deps, gitOps: defaultGitOps(repo) });
  assert.equal(rep.valid, true, JSON.stringify(rep.findings.filter((f) => f.severity === 'invalid')));
  assert.equal(rep.endpoints[0].meaning.status, 'CERTIFIED');
  assert.equal(rep.approval.source, 'advisor-receipt');
});

test('validate advisor-receipt (f): policy ไม่มี approval.source → github เดิม; ref แบบ advisor = INVALID_APPROVAL', async () => {
  const repo = buildAdvisorCase(POLICY_YML);
  const rep = await validate(repo, { deps: await makeDeps(repo, { fetchReview: reviewWith(null) }) });
  assert.equal(rep.valid, false);
  assert.equal('source' in rep.approval, false, 'โหมด github ไม่มี key approval.source ต้องไม่เพิ่ม field');
  assert.ok(rep.findings.some((f) => f.code === 'invalid_approval' && f.detail.includes('policy ไม่ได้เปิด approval.source: advisor-receipt')), JSON.stringify(rep.findings));
});

test('validate advisor-receipt: approval.source ไม่รู้จัก = fail closed (policy_invalid)', async () => {
  const repo = buildAdvisorCase(ADVISOR_POLICY_YML.replace('source: advisor-receipt', 'source: gitlab'));
  const rep = await validate(repo, { deps: await makeDeps(repo) });
  assert.equal(rep.valid, false);
  assert.ok(rep.findings.some((f) => f.code === 'policy_invalid'));
  assert.ok(rep.findings.some((f) => f.code === 'invalid_approval'));
});

test('validate advisor-receipt r1-4: approval.source null / ว่าง = policy_invalid (ไม่ถอยไป github)', async () => {
  for (const v of ['null', '""', '~']) {
    const repo = buildAdvisorCase(ADVISOR_POLICY_YML.replace('source: advisor-receipt', `source: ${v}`));
    const rep = await validate(repo, { deps: await makeDeps(repo, { fetchReview: reviewWith(null) }) });
    assert.equal(rep.valid, false, `source: ${v}`);
    assert.ok(rep.findings.some((f) => f.code === 'policy_invalid'), `source: ${v} ${JSON.stringify(rep.findings)}`);
  }
});

test('validate r1-5: policy ไม่มี approval.source → report.approval มี key ชุดเดียวกับ main (ไม่มี source)', async () => {
  const repo = makeRepo({
    routes: [route('api', 'GET', '/')],
    mappingEntries: [{ app_id: 'api', endpoint: 'GET /' }],
    mds: [{ appId: 'api', endpoint: 'GET /' }],
  });
  const rep = await validate(repo);
  // ลำดับ key ของ main 8fdeee7
  assert.deepEqual(Object.keys(rep.approval), ['verified_at', 'policy_digest', 'source_revision', 'working_tree_dirty', 'worktree_digest', 'source_inputs', 'byEndpoint']);
  const adv = await validate(buildAdvisorCase(ADVISOR_POLICY_YML));
  assert.equal(adv.approval.source, 'advisor-receipt');
});

// ---- regression จาก luna r3 (0394906): หลักฐานต้อง commit ที่ HEAD และ reviewed_commit ต้องมีจริง ----

test('validate advisor-receipt r3: หลักฐาน untracked / staged ไม่ commit → INVALID_APPROVAL', async () => {
  const { repo, head } = advisorGitRepo();
  writeAdvisorEvidence(repo, ADVISOR_POLICY_YML, head);
  const deps = await makeDeps(repo);
  const untracked = await validate(repo, { deps, gitOps: defaultGitOps(repo) });
  assert.equal(untracked.valid, false);
  assert.match(invalidDetails(untracked), /ไม่ได้ commit ที่ HEAD/);
  gitIn(repo, 'add', '-A');
  const staged = await validate(repo, { deps, gitOps: defaultGitOps(repo) });
  assert.equal(staged.valid, false);
  assert.match(invalidDetails(staged), /ไม่ได้ commit ที่ HEAD/);
});

test('validate advisor-receipt r3: working tree ต่างจาก HEAD (dirty) → INVALID_APPROVAL แม้ไฟล์ใน working tree ตรง ref', async () => {
  const { repo, head } = advisorGitRepo();
  const { outbox } = writeAdvisorEvidence(repo, ADVISOR_POLICY_YML, head);
  const outboxPath = path.join(repo, 'docs/api/reviews/get-root.outbox.txt');
  fs.writeFileSync(outboxPath, outbox.replace('VERDICT: APPROVE', 'VERDICT: REQUEST_CHANGES'));
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'evidence (committed version differs)');
  fs.writeFileSync(outboxPath, outbox);
  const rep = await validate(repo, { deps: await makeDeps(repo), gitOps: defaultGitOps(repo) });
  assert.equal(rep.valid, false);
  assert.match(invalidDetails(rep), /ต่างจากที่ commit ที่ HEAD/);
});

test('validate advisor-receipt r3: reviewed_commit ไม่มีอยู่จริงใน repo → INVALID_APPROVAL', async () => {
  const { repo } = advisorGitRepo();
  writeAdvisorEvidence(repo, ADVISOR_POLICY_YML, 'e'.repeat(40));
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'evidence');
  const rep = await validate(repo, { deps: await makeDeps(repo), gitOps: defaultGitOps(repo) });
  assert.equal(rep.valid, false);
  assert.match(invalidDetails(rep), /reviewed_commit e{40} ไม่มีอยู่จริงใน repo/);
});

test('validate advisor-receipt r4: เปลี่ยน filemode (unstaged หรือ staged chmod +x) โดย bytes เหมือน HEAD → INVALID_APPROVAL', async () => {
  const { repo, head } = advisorGitRepo();
  gitIn(repo, 'config', 'core.filemode', 'true');
  writeAdvisorEvidence(repo, ADVISOR_POLICY_YML, head);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'evidence');
  const receiptPath = path.join(repo, 'docs/api/reviews/get-root.receipt.json');
  fs.chmodSync(receiptPath, 0o755);
  const unstaged = await validate(repo, { deps: await makeDeps(repo), gitOps: defaultGitOps(repo) });
  assert.equal(unstaged.valid, false);
  assert.match(invalidDetails(unstaged), /ไม่สะอาดเมื่อเทียบกับ HEAD/);
  gitIn(repo, 'add', 'docs/api/reviews/get-root.receipt.json');
  const staged = await validate(repo, { deps: await makeDeps(repo), gitOps: defaultGitOps(repo) });
  assert.equal(staged.valid, false);
  assert.match(invalidDetails(staged), /ไม่สะอาดเมื่อเทียบกับ HEAD/);
});

test('validate advisor-receipt r4: custom gitOps ไม่มี isFileCleanAtHead → APPROVAL_UNVERIFIED (ไม่ CERTIFIED แม้ไฟล์ตรง HEAD)', async () => {
  const { repo, head } = advisorGitRepo();
  gitIn(repo, 'config', 'core.filemode', 'true');
  writeAdvisorEvidence(repo, ADVISOR_POLICY_YML, head);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'evidence');
  fs.chmodSync(path.join(repo, 'docs/api/reviews/get-root.receipt.json'), 0o755);
  const partialGitOps = { ...defaultGitOps(repo) };
  delete partialGitOps.isFileCleanAtHead;
  const rep = await validate(repo, { deps: await makeDeps(repo), gitOps: partialGitOps });
  assert.equal(rep.endpoints[0].meaning.status, 'UNVERIFIED');
  const epApproval = Object.values(rep.approval.byEndpoint)[0];
  assert.equal(epApproval.meaning.state, 'approval_unverified');
  assert.match(epApproval.meaning.reason, /ไม่มี git สำหรับตรวจหลักฐาน advisor-receipt/);
});
