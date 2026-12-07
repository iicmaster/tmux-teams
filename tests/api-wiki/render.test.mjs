// render.test.mjs — node:test ของ api-wiki render (fixture-based ทั้งหมด ตามมติ 27)
// ครอบคลุมตาม purpose ของแผน: md_sha256 ผูกถูก / ไม่มี release-ready badge /
// input เปลี่ยนกลางงาน = fail ไม่ทับ output เดิม + สี่ระดับ ELI no-JS / escape / link policy

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runRender, evaluateForRender, loadDefaultDeps as loadRealRenderDeps } from '../../plugins/tmux-teams/skills/api-wiki/scripts/render.mjs';
import { runValidation, loadDefaultDeps as loadRealValidateDeps } from '../../plugins/tmux-teams/skills/api-wiki/scripts/validate.mjs';
import {
  renderZone1,
  buildStubBody,
  parseContract,
  renderYaml,
} from '../../plugins/tmux-teams/skills/api-contract/lib/contract-schema.mjs';
import { meaningDigest, policyDigest, evidenceDigest } from '../../plugins/tmux-teams/skills/api-contract/lib/canonical.mjs';
import { payloadDigest } from '../../plugins/tmux-teams/skills/api-contract/lib/approval-github.mjs';
import { PAYLOAD_SCHEMA_VERSION } from '../../plugins/tmux-teams/skills/api-contract/scripts/payload.mjs';
import { computeInventoryDigest, evaluateEvidenceStatus, stableStringify, renderMarkdownToHtml, BODY_HEADINGS as RENDERER_BODY_HEADINGS } from '../../plugins/tmux-teams/skills/api-wiki/lib/render-page.mjs';
import { BODY_HEADINGS as SCHEMA_BODY_HEADINGS } from '../../plugins/tmux-teams/skills/api-contract/lib/contract-schema.mjs';
import {
  findHeadingListDuplicates,
  resolveToolsRoot,
  toolsInstallHint,
  toolsRootRel,
  inspectSvg,
  checkStrictDiagrams,
  MERMAID_FALLBACK_ENV,
  mermaidFallbackEnabled,
} from '../../plugins/tmux-teams/skills/api-wiki/scripts/diagrams.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(TEST_DIR, '..', '..', 'plugins', 'tmux-teams', 'skills', 'api-wiki');
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const sha256 = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const identity = (appId, domain, endpoint) => sha256(JSON.stringify([appId, domain ?? null, endpoint]));

// ---- fake parser ของ fixture (ตัวจริงอยู่ api-contract/lib — api-wiki ไม่มี parser ที่สอง) ----

function fakeParseContractMd(text) {
  const m = String(text).match(/<!--META\n([\s\S]*?)\n-->/);
  const meta = m ? JSON.parse(m[1]) : {};
  const fm = meta.frontmatter || {};
  const h1Match = String(text).match(/^# (.+)$/m);
  const headingRe = /^## (.+)$/gm;
  const marks = [];
  let hm;
  while ((hm = headingRe.exec(String(text))) !== null) {
    marks.push({ title: hm[1], start: hm.index });
  }
  const sections = {};
  for (let i = 0; i < marks.length; i++) {
    const after = marks[i].start + `## ${marks[i].title}`.length;
    const end = i + 1 < marks.length ? marks[i + 1].start : text.length;
    sections[marks[i].title] = String(text).slice(after, end).trim();
  }
  const h1Index = String(text).indexOf('\n# ');
  const certMark = marks.find((x) => x.title === 'Certification');
  const zone2Text = String(text)
    .slice(h1Index + 1, certMark ? certMark.start : text.length)
    .trim();
  return {
    frontmatter: fm,
    h1: h1Match ? h1Match[1] : '',
    sections,
    zone2Text,
    certification: meta.certification ?? null,
    evidenceRecords: meta.evidenceRecords ?? [],
    requiredCaseIds: meta.requiredCaseIds ?? null,
  };
}

// รายการหัวข้อมาจาก shared schema (จุดเดียวที่เป็นเจ้าของ) — ไม่คัดลอกไว้ในไฟล์เทสต์อีกชุด
// (ชุดที่สองที่เคยอยู่ตรงนี้คือต้นเหตุที่ ac-gate จับได้ว่า "มี schema ชุดที่สอง")
const HEADINGS = SCHEMA_BODY_HEADINGS;

function contractMd({ appId, endpoint, extraFm = {}, sectionContent = {}, certification = null, evidenceRecords = [] }) {
  const fm = {
    schema_version: 1,
    app_id: appId,
    endpoint,
    domain: null,
    source_digest: 'sha256:src-1',
    test_digest: 'sha256:test-1',
    bruno_digest: null,
    extractor_version: 'fixture-v1',
    extraction: { state: extraFm.extraction_state ?? 'resolved_static', runtime_check: 'not_run' },
    ...Object.fromEntries(Object.entries(extraFm).filter(([k]) => k !== 'extraction_state')),
  };
  const meta = { frontmatter: fm, certification, evidenceRecords };
  const body = HEADINGS.map((h) => `## ${h}\n${sectionContent[h] ?? `เนื้อหา ${h}`}`).join('\n\n');
  return `<!--META\n${JSON.stringify(meta, null, 2)}\n-->\n# ${endpoint} — ทดสอบ\n\n${body}\n`;
}

function contractName(appId, endpoint) {
  const id = identity(appId, null, endpoint);
  return `${endpoint.split(' ')[0].toLowerCase()}--${id}.md`;
}

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'api-wiki-render-'));
  fs.mkdirSync(path.join(repo, 'docs', 'api', 'contracts', 'api'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'docs', 'api', 'contracts', 'service'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'docs', 'api'), { recursive: true });
  return repo;
}

function fakeDeps(overrides = {}) {
  return {
    parseContractMd: fakeParseContractMd,
    meaningDigest: (z2) => `sha256:${sha256('meaning|' + z2)}`,
    policyDigest: () => 'sha256:policy-1',
    parseYaml: (t) => JSON.parse(t),
    ...overrides,
  };
}

function fakeGitOps() {
  return {
    headRevision: () => 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    isDirty: () => true,
    isShallow: () => false,
    worktreeDigest: () => 'sha256:fake-worktree-digest',
    blobOid: () => 'cafebabecafebabecafebabecafebabecafebabe',
  };
}

function writeEndpoint(repo, appId, endpoint, mdText) {
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contracts', appId, contractName(appId, endpoint)), mdText);
}

async function renderRepo(repo, opts = {}) {
  return runRender({
    repoRoot: repo,
    deps: opts.deps || fakeDeps(opts.depsOverrides || {}),
    gitOps: opts.gitOps || fakeGitOps(),
    now: opts.now || '2026-09-29T10:00:00.000Z',
    ...opts,
  });
}

// ---- 0) drift guard: รายการหัวข้อมีเจ้าของเดียว (AC-01) ------------------------
//
// บั๊กที่เกิดจริง 2026-10-01: renderer ทิ้งหัวข้อใหม่เงียบๆ เพราะวน "รายการเก่า" ที่คัดลอกไว้
// เทสต์ชุดนี้จึงต้องพิสูจน์สองอย่าง: (ก) renderer ใช้รายการเดียวกับ shared schema จริง
// และ (ข) ไม่มีไฟล์ไหนใน api-wiki ประกาศรายการหัวข้อของตัวเองอีกชุด (ถ้ามี = drift ได้)

test('drift guard: renderer ใช้รายการหัวข้อชุดเดียวกับ shared schema (คัดลอกเองไม่ได้)', () => {
  assert.deepEqual([...RENDERER_BODY_HEADINGS], [...SCHEMA_BODY_HEADINGS], 'renderer ต้องใช้รายการหัวข้อจาก shared schema');
  assert.equal(SCHEMA_BODY_HEADINGS.length, 18);
  assert.equal(SCHEMA_BODY_HEADINGS[0], 'ELI5');
  assert.equal(SCHEMA_BODY_HEADINGS.at(-1), 'Evidence');
});

test('drift guard: ไม่มีไฟล์ใน skills ที่ประกาศรายการหัวข้อชุดที่สอง (กติกาเดียวกับ diagrams)', () => {
  // ใช้ฟังก์ชันจาก diagrams.mjs → กติกาเดียว ไม่มีชุดที่สอง
  const skillsRoot = path.join(REPO_ROOT, 'plugins', 'tmux-teams', 'skills');
  const offenders = findHeadingListDuplicates(skillsRoot, {
    canonical: path.join(skillsRoot, 'api-contract/lib/contract-schema.mjs'),
  }).map((f) => path.relative(REPO_ROOT, f));
  assert.deepEqual(offenders, [], `ไฟล์เหล่านี้ประกาศรายการหัวข้อเอง → drift ได้: ${offenders.join(', ')}`);
});

test('drift guard: หน้า HTML ที่ render ออกมาแสดงหัวข้อครบตามลำดับของ schema', async () => {
  const repo = makeRepo();
  writeEndpoint(repo, 'api', 'GET /drift-probe', contractMd({ appId: 'api', endpoint: 'GET /drift-probe' }));
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);
  const page = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', 'GET /drift-probe').replace(/\.md$/, '.html')),
    'utf8',
  );
  const found = [...page.matchAll(/<section class="contract-section[^"]*" data-(?:section|eli-section)="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(found, [...SCHEMA_BODY_HEADINGS], 'หัวข้อในหน้า HTML ต้องตรง schema ทุกตัวและทุกลำดับ');
});

// ---- 1) md_sha256 ผูกถูกกับ bytes จริง ------------------------------------------

test('render: manifest และหน้า HTML ผูก md_sha256 ถูกกับ bytes ของ MD จริง', async () => {
  const repo = makeRepo();
  const md1 = contractMd({ appId: 'api', endpoint: 'GET /certificates/{number}' });
  const md2 = contractMd({ appId: 'service', endpoint: 'ANY /User/getUserByUserId' });
  writeEndpoint(repo, 'api', 'GET /certificates/{number}', md1);
  writeEndpoint(repo, 'service', 'ANY /User/getUserByUserId', md2);

  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'manifest.json'), 'utf8'));
  assert.equal(manifest.contracts.length, 2);
  for (const c of manifest.contracts) {
    const abs = path.join(repo, c.contract_path);
    const expected = `sha256:${crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')}`;
    assert.equal(c.md_sha256, expected, `md_sha256 ผูกผิด: ${c.contract_path}`);
    const htmlPath = path.join(repo, 'build', 'api-wiki', 'endpoints', c.contract_path.replace(/^docs\/api\/contracts\//, '').replace(/\.md$/, '.html'));
    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.ok(html.includes(c.md_sha256), `หน้า HTML ต้องแสดง md_sha256 ของตัวเอง: ${htmlPath}`);
    assert.ok(html.includes('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), 'ต้องแสดง source_revision');
    assert.ok(html.includes('working tree snapshot'), 'dirty preview ต้องบอกว่าเป็น working tree snapshot');
    assert.ok(html.includes(c.contract_git_blob_oid), 'ต้องแสดง blob oid');
  }
  assert.equal(manifest.renderer_version, 'api-wiki-render-v1');
  assert.equal(manifest.working_tree_dirty, true);
  assert.equal(manifest.built_at, '2026-09-29T10:00:00.000Z');
  assert.ok(manifest.inventory_digest.startsWith('sha256:'));
  assert.equal(manifest.approval_verified_at, null, 'ยังไม่เคยตรวจ approval → null ไม่ใช่เวลาปลอม');
});

// ---- 2) ไม่มี release-ready badge / มีสองช่องสถานะ + inventory badge -------------

test('render: ไม่มี RELEASE READY ใน output ใด และมีสองช่องสถานะ + inventory badge', async () => {
  const repo = makeRepo();
  // endpoint-map.yml แบบ JSON (fake parseYaml อ่านได้) พร้อม unresolved candidate หนึ่งตัว
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'endpoint-map.yml'),
    JSON.stringify({
      entries: [],
      unresolved_candidates: [
        { candidate_id: 'cand-1', source: 'frontend/app/components/home/homeCtrl.js:67', reason: 'path /v1/news ไม่อยู่ใน route inventory ของ repo นี้', callers: ['frontend/homeCtrl.js:67'] },
      ],
    }),
  );
  writeEndpoint(repo, 'api', 'GET /', contractMd({ appId: 'api', endpoint: 'GET /' }));
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const outRoot = path.join(repo, 'build', 'api-wiki');
  const allFiles = listFilesRecursive(outRoot);
  const htmlFiles = allFiles.filter((f) => f.endsWith('.html'));
  assert.ok(htmlFiles.length >= 2, 'ต้องมี index + endpoint อย้างน้อย 2 หน้า');
  for (const f of allFiles) {
    const content = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(content, /release[\s_-]*ready/i, `ห้ามมี RELEASE READY ใน v1: ${f}`);
  }
  for (const f of htmlFiles) {
    const content = fs.readFileSync(f, 'utf8');
    assert.match(content, /INVENTORY_UNRESOLVED/, 'แถบ inventory ต้องอยู่ทุกหน้า HTML (มติ: แถบสำรวจไม่ครบบน index และทุกหน้า)');
  }

  const index = fs.readFileSync(path.join(outRoot, 'index.html'), 'utf8');
  assert.match(index, /inventory-badge/);
  assert.match(index, /STATIC_ONLY/);
  assert.match(index, /unresolved candidates:/);
  assert.match(index, /cand-1/, 'index ต้องแสดง unresolved candidates ตามมติ (ห้ามซ่อน denominator)');
  assert.match(index, /\/v1\/news/, 'เหตุผลของ candidate ต้องมองเห็น');

  const page = fs.readFileSync(path.join(outRoot, 'endpoints', 'api', contractName('api', 'GET /').replace(/\.md$/, '.html')), 'utf8');
  assert.match(page, /data-status-kind="meaning"/);
  assert.match(page, /data-status-kind="evidence"/);
  assert.match(page, /DRAFT — รอรับรองความหมาย/);
  assert.match(page, /NONE — ยังไม่มีหลักฐาน/);
  assert.doesNotMatch(page, /การรับรองความหมายครอบคลุมทั้ง 4 ระดับ/, 'ข้อความครอบคลุม 4 ระดับแสดงเฉพาะเมื่อ CERTIFIED จริง');
});

// ---- 3) input เปลี่ยนกลางงาน = fail และไม่ทับ output เดิม -----------------------

test('render: input เปลี่ยนกลางงาน → fail และ output เดิมอยู่ครบ', async () => {
  const repo = makeRepo();
  const epA = 'GET /api/user';
  const epB = 'GET /certificates/{number}';
  writeEndpoint(repo, 'api', epA, contractMd({ appId: 'api', endpoint: epA }));
  writeEndpoint(repo, 'api', epB, contractMd({ appId: 'api', endpoint: epB }));

  const first = await renderRepo(repo);
  assert.equal(first.ok, true, first.error);
  const outRoot = path.join(repo, 'build', 'api-wiki');
  fs.writeFileSync(path.join(outRoot, 'marker-from-previous-build.txt'), 'sentinel');

  // parse ครั้งที่ 2 (กลาง render) แอบแก้ MD ของ epB — จำลองคนแก้ไฟล์พร้อมกัน
  let calls = 0;
  const racingDeps = fakeDeps({
    parseContractMd: (text) => {
      calls += 1;
      if (calls === 2) {
        writeEndpoint(repo, 'api', epB, contractMd({ appId: 'api', endpoint: epB, extraFm: { source_digest: 'sha256:changed' } }));
      }
      return fakeParseContractMd(text);
    },
  });
  const second = await renderRepo(repo, { deps: racingDeps });
  assert.equal(second.ok, false, 'input เปลี่ยนกลางงานต้อง fail');
  assert.match(second.error, /input เปลี่ยนระหว่าง render/);

  assert.ok(fs.existsSync(path.join(outRoot, 'marker-from-previous-build.txt')), 'output เดิมต้องไม่ถูกทับ');
  const index = fs.readFileSync(path.join(outRoot, 'index.html'), 'utf8');
  assert.match(index, /inventory-badge/, 'index เดิมยังอยู่');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(outRoot, 'manifest.json'), 'utf8')).contracts.length,
    2,
    'manifest เดิมยังอยู่',
  );
  const leftovers = fs.readdirSync(path.join(repo, 'build')).filter((d) => d.startsWith('.api-wiki-render-'));
  assert.equal(leftovers.length, 0, 'temp dir ต้องถูกเก็บเมื่อ fail');
});

// ---- 4) สี่ระดับ ELI no-JS + ELI10 default + assets ----------------------------

test('render: สี่ระดับ ELI อยู่ครบใน DOM, ELI10 เป็น default, มี selector + assets', async () => {
  const repo = makeRepo();
  writeEndpoint(repo, 'api', 'POST /v1/import/certificates', contractMd({ appId: 'api', endpoint: 'POST /v1/import/certificates' }));
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const page = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', 'POST /v1/import/certificates').replace(/\.md$/, '.html')),
    'utf8',
  );
  for (const lvl of ['ELI5', 'ELI10', 'ELI15', 'Expert']) {
    assert.match(page, new RegExp(`<h2>${lvl}</h2>`), `ต้องมี section ${lvl} ใน DOM เสมอ (no-JS)`);
    assert.match(page, new RegExp(`data-eli-section="${lvl}"`));
  }
  assert.match(page, /class="contract-section eli-section eli-active" data-eli-section="ELI10"/, 'ELI10 เป็นค่าเริ่มต้น');
  const h1Text = (page.match(/<h1>([^<]+)<\/h1>/) || ['', ''])[1];
  assert.ok(!h1Text.startsWith('#'), 'H1 ต้องไม่มี markdown marker ติดมาจาก parsed.h1 ของ schema จริง');
  assert.equal((page.match(/aria-pressed="true"/g) || []).length, 1, 'ปุ่ม active มีเดียว');
  assert.match(page, /data-eli="ELI10" aria-pressed="true"/);
  for (const h of HEADINGS) assert.match(page, new RegExp(`<h2>${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</h2>`));

  const css = fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'assets', 'style.css'), 'utf8');
  assert.match(css, /\.eli-js \.eli-section \{ display: none; \}/, 'CSS ซ่อนเฉพาะเมื่อ JS เปิด');
  const js = fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'assets', 'wiki.js'), 'utf8');
  assert.match(js, /classList\.add\('eli-js'\)/);
  assert.match(js, /aria-pressed/);
  assert.match(js, /ArrowLeft/, 'selector ใช้ keyboard ได้');
  assert.doesNotMatch(js, /\bfetch\(|new XMLHttpRequest|localStorage\.|sessionStorage\./, 'wiki.js ห้ามมี logic อื่นนอกจาก selector');
});

// ---- 5) escape HTML + link policy ------------------------------------------------

test('render: escape HTML ทุกเนื้อหาจาก MD และอนุญาตเฉพาะ relative/http/https link', async () => {
  const repo = makeRepo();
  writeEndpoint(
    repo,
    'service',
    'ANY /Certificate/checkCert',
    contractMd({
      appId: 'service',
      endpoint: 'ANY /Certificate/checkCert',
      sectionContent: {
        ELI5: 'ระวัง <script>alert(1)</script> และ [ลิงก์อันตราย](javascript:alert(1))',
        Expert: 'ดู [เอกสารจริง](https://example.com/docs) และ [ภายใน](endpoints/service/index.html)',
      },
    }),
  );
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);
  const page = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'service', contractName('service', 'ANY /Certificate/checkCert').replace(/\.md$/, '.html')),
    'utf8',
  );
  assert.ok(page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'script tag ต้องถูก escape');
  assert.doesNotMatch(page, /<script>alert/, 'ห้ามมี raw script จากเนื้อหา MD');
  assert.doesNotMatch(page, /href="javascript:/i, 'javascript: link ต้องไม่ถูกสร้าง');
  assert.match(page, /href="https:\/\/example\.com\/docs"/);
  assert.match(page, /href="endpoints\/service\/index\.html"/);
  // script tag เดียวที่มีได้คือ asset ของเราเอง
  assert.equal((page.match(/<script/g) || []).length, 1, 'มี <script> เปิดเพียงตัวเดียว');
  // หน้า endpoint อยู่ที่ build/api-wiki/endpoints/<app_id>/ จึงต้องขึ้นสองขั้นถึงโฟลเดอร์
  // assets ที่ราก output — '..' เดียวทำให้ CSS/JS 404 ทุกหน้า (เกิดจริง 2026-09-30)
  assert.ok(page.includes('<script src="../../assets/wiki.js" defer></script>'));
  assert.ok(!page.includes('src="../assets/'), 'asset path หนึ่งขั้นพาไปที่ endpoints/assets/ ซึ่งไม่มีอยู่');
  assert.ok(page.includes('href="../../assets/style.css"'));
});

// ---- 6) inventory_digest deterministic -------------------------------------------

test('render: inventory_digest deterministic เมื่อ input เท่าเดิม และเปลี่ยนเมื่อสถานะเปลี่ยน', async () => {
  const repo = makeRepo();
  writeEndpoint(repo, 'api', 'GET /', contractMd({ appId: 'api', endpoint: 'GET /' }));
  const r1 = await renderRepo(repo);
  const r2 = await renderRepo(repo);
  assert.equal(r1.ok && r2.ok, true);
  assert.equal(r1.manifest.inventory_digest, r2.manifest.inventory_digest, 'input เท่าเดิม → digest เท่ากัน');

  // สถานะ DRAFT → จะไม่กลายเป็น CERTIFIED เพราะ render แบบ standalone ไม่ตรวจ approval ใหม่
  const certMd = contractMd({
    appId: 'api',
    endpoint: 'GET /',
    certification: {
      zone: 2,
      reviewed_commit: 'abc',
      certified_against: 'sha256:src-1',
      meaning_digest: `sha256:${sha256('meaning|' + fakeZone2Text())}`,
      policy_digest: 'sha256:policy-1',
      approval_ref: { provider: 'github', repository: 'o/r', pr_id: 1, review_id: 2, author_node_id: 'N1', payload_digest: 'sha256:whatever' },
    },
  });
  writeEndpoint(repo, 'api', 'GET /', certMd);
  const r3 = await renderRepo(repo);
  assert.equal(r3.ok, true, r3.error);
  const pageStatus = r3.inventory.endpoints.find((e) => e.endpoint === 'GET /');
  assert.equal(pageStatus.meaning.status, 'UNVERIFIED', 'มีใบรับรองแต่ไม่ได้ตรวจ approval ใหม่ = UNVERIFIED ไม่ใช่ CERTIFIED');
  assert.notEqual(r3.manifest.inventory_digest, r1.manifest.inventory_digest, 'สถานะเปลี่ยน → digest เปลี่ยน');
});

// ---- 7) ใช้ computeInventoryDigest ตรง spec canonical ------------------------------

test('render: computeInventoryDigest เรียง endpoint ตาม endpoint_id และ stable', () => {
  const inv = {
    badge: 'INVENTORY_UNRESOLVED',
    runtimeCheck: 'not_run',
    counts: { found: 2, has_contract: 2, meaning_certified: 0, evidence_pass: 0, unresolved_candidates: 0 },
    endpoints: [
      { endpoint_id: 'bbb', app_id: 'api', endpoint: 'GET /b', meaning: { status: 'DRAFT' }, evidence: { status: 'NONE' } },
      { endpoint_id: 'aaa', app_id: 'api', endpoint: 'GET /a', meaning: { status: 'DRAFT' }, evidence: { status: 'NONE' } },
    ],
    unresolvedCandidates: [],
  };
  const d1 = computeInventoryDigest(inv, (t) => `sha256:${sha256(t)}`);
  const d2 = computeInventoryDigest(structuredClone(inv), (t) => `sha256:${sha256(t)}`);
  assert.equal(d1, d2);
  const reordered = structuredClone(inv);
  reordered.endpoints.reverse();
  assert.equal(d1, computeInventoryDigest(reordered, (t) => `sha256:${sha256(t)}`), 'ลำดับ array ไม่มีผลเพราะ sort ตาม endpoint_id');
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}', 'stableStringify sort keys');
});

// ---- 8) CLI: --root ชื่อแทน --repo (ผู้เรียกอัตโนมัติ เช่น gate ของ workflow ใช้ --root) ----

import { spawnSync } from 'node:child_process';
import { endpointId, contractRelPath } from '../../plugins/tmux-teams/skills/api-contract/lib/endpoint-id.mjs';

test('render CLI: --root เป็นชื่อแทน --repo ได้ และแฟล็กที่ไม่รู้จักยัง exit 2 พร้อม usage', () => {
  // MD ตรง schema จริงผ่าน builder ของ api-contract (เหมือน validate.test.mjs) —
  // subprocess โหลด default deps = parser จริงจาก api-contract sibling ของสกิล ไม่ใช่ fake
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'api-wiki-render-cli-'));
  const appId = 'api';
  const fm = {
    schema_version: 1,
    app_id: appId,
    endpoint: 'GET /cli-root',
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
    source_digest: `sha256:${'a'.repeat(64)}`,
    test_digest: `sha256:${'b'.repeat(64)}`,
    bruno_digest: null,
    extractor_version: 'fixture-extract-v1',
    extraction: { state: 'resolved_static', reasons: [], runtime_check: 'not_run' },
  };
  const id = endpointId({ app_id: appId, domain: null, method: 'GET', path: '/cli-root' });
  const rel = contractRelPath({ app_id: appId, method: 'GET', endpoint_id: id });
  fs.mkdirSync(path.join(repo, 'docs', 'api', 'contracts', path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contracts', rel), renderZone1(fm) + buildStubBody(fm.endpoint));

  const script = path.join(SKILL_DIR, 'scripts', 'render.mjs');
  const okRun = spawnSync(process.execPath, [script, '--root', repo], { encoding: 'utf8' });
  assert.equal(okRun.status, 0, `stderr: ${okRun.stderr}\nstdout: ${okRun.stdout}`);
  assert.match(okRun.stdout, /render: OK/);
  assert.ok(fs.existsSync(path.join(repo, 'build', 'api-wiki', 'index.html')), 'index.html ถูกสร้าง');
  assert.ok(
    fs.existsSync(path.join(repo, 'build', 'api-wiki', 'endpoints', rel.replace(/\.md$/, '.html'))),
    'หน้า endpoint ถูกสร้างตามชื่อ contract',
  );

  const badFlag = spawnSync(process.execPath, [script, '--nope', repo], { encoding: 'utf8' });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /อาร์กิวเมนต์ไม่รู้จัก: --nope/);

  fs.rmSync(repo, { recursive: true, force: true });
});

// ---- 9) dual engine: ondine (หลัก) → mermaid-cli (สำรอง) ---------------------------

const REAL_REPO_ROOT = REPO_ROOT;
// tools จริงของเครื่องนี้ — ย้ายไปที่ .agents/tools (ตำแหน่งที่ commit ได้, T7) แต่ยังรองรับ
// ตำแหน่งเดิมใน .cache/ และให้ CI ชี้ตำแหน่งผ่าน API_WIKI_TOOLS_ROOT (ติดตั้งไว้ที่ root
// ของ tree ที่ตรวจ ไม่ใช่ของสำเนา trusted-main ที่รันเทสต์)
const REAL_TOOLS_CANDIDATES = [
  process.env.API_WIKI_TOOLS_DIR,
  path.join(REAL_REPO_ROOT, '.agents', 'tools'),
  path.join(REAL_REPO_ROOT, '.cache', 'api-contract', 'tools'),
].filter(Boolean);
const REAL_TOOLS =
  REAL_TOOLS_CANDIDATES.find((p) =>
    fs.existsSync(path.join(p, 'node_modules', 'ondine', 'dist', 'compiler', 'index.js')),
  ) || null;
const HAS_REAL_ONDINE = REAL_TOOLS !== null;

const FAKE_ONDINE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60" style="background:var(--ondine-bg,#fff);color:var(--ondine-fg,#111)"><text x="10" y="30">fake-ondine</text></svg>';
const FAKE_MERMAID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><text x="10" y="30">fake-mermaid</text></svg>';

/**
 * สร้างเครื่องมือปลอมเพื่อทดสอบการสลับ engine โดยไม่ต้องมี Chromium/WASM จริง
 *   ondine : 'ok' (เรนเดอร์ได้) | 'broken' (มีอยู่แต่พังตอนเรนเดอร์) | 'missing' (ไม่ได้ติดตั้ง)
 *   mermaid: 'ok' (mmdc ปลอมเขียน SVG) | 'fail' (mmdc ปลอม exit 1) | 'missing'
 *   location: 'agents' = .agents/tools (engine หลัก, T7) | 'fallback' = .agents/tools-fallback
 *              (engine สำรอง, T11) | 'cache' = .cache/api-contract/tools (เดิม)
 *
 * คืน path ของโฟลเดอร์ tools ที่สร้าง (ใช้หา sentinel ของ mermaid-cli)
 *
 * **sentinel**: mmdc ปลอมจะเขียนไฟล์ marker ทุกครั้งที่ถูกเรียกจริง (T10)
 *   เพราะการพิสูจน์ว่า "ไม่มีการเรียก mermaid-cli" ต้องมีหลักฐานว่าตัวบันทึกยังทำงาน
 *   ไม่ใช่แค่ดูว่า build ผ่าน (ถ้า engine หลักสำเร็จ โค้ดไม่ได้ไปถึงจุดที่ตัดสินใจ
 *   ใช้ fallback เลย = เทสต์ผ่านแบบว่างเปล่า)
 */
function installFakeTools(repo, { ondine = 'missing', mermaid = 'missing', location = 'cache' } = {}) {
  const tools = fakeToolsRoot(repo, location);
  const bin = path.join(tools, 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });

  if (ondine !== 'missing') {
    const pkg = path.join(tools, 'node_modules', 'ondine');
    fs.mkdirSync(path.join(pkg, 'dist', 'compiler'), { recursive: true });
    // ต้องมี "type": "module" ไม่งั้น .js จะถูกตีความเป็น CommonJS แล้ว import() ไม่ผ่าน
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({ name: 'ondine', version: '0.0.3', type: 'module' }),
    );
    fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), 'export {};\n');
    const body =
      ondine === 'ok'
        ? `export function render(source) {\n  const cls = /^\\s*sequenceDiagram\\b/m.test(String(source)) ? 'ondine ondine-sequence' : 'ondine ondine-flowchart';\n  return { type: 'sequence', width: 200, height: 60, svg: '<svg class="' + cls + '" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60" style="background:var(--ondine-bg,#fff);color:var(--ondine-fg,#111)"><text x="10" y="30">fake-ondine</text></svg>' };\n}\n`
        : `export function render(source) {\n  throw new Error('จำลอง: engine หลักล้มเหลว');\n}\n`;
    fs.writeFileSync(path.join(pkg, 'dist', 'compiler', 'index.js'), body);
  }

  if (mermaid !== 'missing') {
    // marker เขียนที่ <tools>/node_modules/mermaid-cli-invoked (dirname ของ bin = node_modules/.bin)
    const marker = ': > "$(dirname "$0")/../mermaid-cli-invoked"\n';
    const script =
      mermaid === 'ok'
        ? `#!/bin/sh\n${marker}out=""\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    -o) out="$2"; shift 2;;\n    *) shift;;\n  esac\ndone\n[ -n "$out" ] || { echo "no -o" >&2; exit 2; }\nprintf '%s' '${FAKE_MERMAID_SVG}' > "$out"\n`
        : `#!/bin/sh\n${marker}echo 'จำลอง: mermaid-cli ล้มเหลว' >&2\nexit 1\n`;
    const mmdc = path.join(bin, 'mmdc');
    fs.writeFileSync(mmdc, script);
    fs.chmodSync(mmdc, 0o755);
  }
  return { tools };
}

/** ตำแหน่งโฟลเดอร์ tools ของแต่ละแบบ (T11: แยกแพ็กเกจหลัก/สำรองแล้ว) */
function fakeToolsRoot(repo, location) {
  if (location === 'agents') return path.join(repo, '.agents', 'tools');
  if (location === 'fallback') return path.join(repo, '.agents', 'tools-fallback');
  return path.join(repo, '.cache', 'api-contract', 'tools');
}

/** path ของ sentinel ที่ fake mmdc เขียนตอนถูกเรียกจริง */
function mermaidInvokedMarker(repo, location = 'cache') {
  return path.join(fakeToolsRoot(repo, location), 'node_modules', 'mermaid-cli-invoked');
}

/** ตั้ง/ลบ env var แบบชั่วคราว (คืนค่าเดิมเสมอ) — ใช้กับ fallback opt-in */
async function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const repoToolsTest = (name, fn) =>
  test(name, (t) => withEnv({ API_WIKI_ALLOW_REPO_TOOLS: '1' }, () => fn(t)));

/** ผูก tools จริงของเครื่องนี้เข้า fixture (symlink — ไม่ copy 366MB) */
function linkRealTools(repo) {
  const target = path.join(repo, '.cache', 'api-contract');
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(REAL_TOOLS, path.join(target, 'tools'));
}

const MERMAID_SEQUENCE = '```mermaid\nsequenceDiagram\n    A->>B: GET /engine\n```';

function readManifest(repo) {
  return JSON.parse(fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'manifest.json'), 'utf8'));
}

/** ดึง SVG ชิ้นแรกที่ฝังใน HTML (SVG ทั้งหมดไม่มี <svg> ซ้อนกัน) */
function extractFirstSvg(html) {
  const start = html.indexOf('<svg ');
  if (start < 0) return null;
  const end = html.indexOf('</svg>', start);
  return end < 0 ? null : html.slice(start, end + '</svg>'.length);
}

/** ตัดเฉพาะ section หนึ่งของหน้า (data-section="<heading>") */
function sectionHtml(html, heading) {
  const marker = `data-section="${heading}"`;
  const start = html.indexOf(marker);
  if (start < 0) return '';
  const next = html.indexOf('data-section="', start + marker.length);
  return html.slice(start, next < 0 ? html.length : next);
}

repoToolsTest('render: engine ที่ใช้จริงถูกบันทึกลง manifest (ondine เป็นตัวหลัก)', async () => {
  const repo = makeRepo();
  if (HAS_REAL_ONDINE) linkRealTools(repo);
  else installFakeTools(repo, { ondine: 'ok', location: 'agents' });
  const endpoint = 'GET /engine';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const manifest = readManifest(repo);
  assert.deepEqual(
    manifest.diagram_engine_totals,
    { ondine: 1, 'mermaid-cli': 0, total: 1 },
    'engine ที่ใช้จริงต้องถูกนับแยกตาม engine',
  );
  assert.equal(manifest.diagram_engines_available.ondine, true);
  assert.deepEqual(manifest.diagram_warnings, [], 'ใช้ engine หลักได้ = ไม่มี warning');

  const contract = manifest.contracts[0];
  assert.equal(contract.diagrams.Sequence.engine, 'ondine', 'manifest.contracts ต้องบอก engine ของแต่ละภาพ');
  assert.equal(contract.diagrams.Sequence.engine_fallback, false);
  assert.ok(contract.diagrams.Sequence.svg_digest.startsWith('sha256:'));

  // digest ใน manifest ต้องตรงกับ SVG ที่ฝังใน HTML จริง (AC-06: manifest ตรงกับ output)
  const html = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', endpoint).replace(/\.md$/, '.html')),
    'utf8',
  );
  const svg = extractFirstSvg(html);
  assert.ok(svg, 'หน้า HTML ต้องมี SVG ฝังจริง');
  assert.equal(`sha256:${sha256(svg)}`, contract.diagrams.Sequence.svg_digest, 'digest ใน manifest ต้องตรงกับ bytes ของ SVG ใน HTML');
  assert.ok(svg.includes('<title>'), 'SVG ต้องมี accessible name (AC-10)');
  assert.ok(!/role="[^"]*"[^>]*role="/.test(svg), 'ห้ามมี attribute role ซ้ำสองตัว');
});

repoToolsTest('render: engine หลักล้มแต่ตัวสำรองสำเร็จ → มี warning และ build ไม่ล้ม (เปิด fallback ด้วย env var)', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'broken', mermaid: 'ok' });
  const endpoint = 'GET /fallback';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  // fallback เป็น opt-in (T10) → ต้องเปิดด้วย env var ถึงจะได้
  const result = await withEnv({ [MERMAID_FALLBACK_ENV]: '1' }, () => renderRepo(repo));
  assert.equal(result.ok, true, 'engine สำรองสำเร็จ = build ต้องไม่ล้ม');
  assert.ok(
    fs.existsSync(mermaidInvokedMarker(repo)),
    'หลักฐานว่าเรียก mmdc จริง (sentinel) — ไม่งั้น warning อาจมาจากที่อื่น',
  );

  const manifest = readManifest(repo);
  assert.equal(manifest.diagram_engine_totals.ondine, 0, 'engine หลักไม่ได้ผลิตภาพ');
  assert.equal(manifest.diagram_engine_totals['mermaid-cli'], 1, 'ภาพต้องถูกนับที่ engine สำรอง');
  assert.equal(manifest.diagram_engine_totals.total, 1);

  const contract = manifest.contracts[0];
  assert.equal(contract.diagrams.Sequence.engine, 'mermaid-cli');
  assert.equal(contract.diagrams.Sequence.engine_fallback, true, 'ต้องบันทึกว่าใช้ตัวสำรอง');

  assert.equal(manifest.diagram_warnings.length, 1, 'ต้องมี warning บอกว่าใช้ตัวสำรอง');
  assert.equal(manifest.diagram_warnings[0].code, 'diagram_engine_fallback');
  assert.ok(manifest.diagram_warnings[0].detail.includes('ondine'), 'warning ต้องบอกว่า engine หลักล้มเพราะอะไร');
  // T11: warning ต้องบอกความจริงเรื่องเน็ต — เส้นทาง fallback เป็น process ลูก (mmdc → Chromium)
  // จึงยังไม่ได้พิสูจน์เรื่อง "ไม่ต่อเน็ต" (ถ้าไม่บอก ผู้อ่าน manifest จะเข้าใจผิดว่า
  // หลักฐานของ T3 ครอบคลุมทั้ง build)
  assert.match(
    manifest.diagram_warnings[0].detail,
    /เส้นทางนี้เป็น process ลูก \(mmdc → Chromium\) จึงยังไม่ได้พิสูจน์เรื่อง "ไม่ต่อเน็ต"/,
    'warning ต้องระบุว่าเส้นทางนี้ยังไม่ได้พิสูจน์เรื่อง "ไม่ต่อเน็ต"',
  );
  // manifest ต้องบอกสถานะ fallback ของรอบนั้นด้วย
  assert.deepEqual(
    manifest.diagram_fallback,
    { enabled: true, env: 'API_WIKI_MERMAID_FALLBACK' },
    'manifest ต้องบอกว่าเปิด fallback อยู่หรือปิดในรอบนั้น',
  );

  // ภาพต้องยังอยู่ในหน้า — ห้ามกลายเป็น "ยังไม่ได้สร้างภาพ"
  const html = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', endpoint).replace(/\.md$/, '.html')),
    'utf8',
  );
  const seqSection = sectionHtml(html, 'Sequence');
  assert.ok(seqSection.includes('<svg '), 'ต้องมีภาพในหน้าแม้ใช้ตัวสำรอง');
  assert.ok(!seqSection.includes('diagram-missing'), 'ห้ามแสดงว่าไม่มีภาพ');
  assert.equal(`sha256:${sha256(extractFirstSvg(html))}`, contract.diagrams.Sequence.svg_digest);
});

repoToolsTest('render: ทั้งสอง engine ล้ม → build ล้ม และ output เดิมไม่ถูกแตะ', async () => {
  const repo = makeRepo();
  // รอบแรก: สร้าง output ที่มีอยู่แล้ว (ไม่มี diagram = ไม่ต้องมี engine)
  const firstEndpoint = 'GET /first';
  writeEndpoint(repo, 'api', firstEndpoint, contractMd({ appId: 'api', endpoint: firstEndpoint }));
  const first = await renderRepo(repo);
  assert.equal(first.ok, true, first.error);

  const outRoot = path.join(repo, 'build', 'api-wiki');
  fs.writeFileSync(path.join(outRoot, 'marker-from-previous-build.txt'), 'sentinel');
  const manifestBefore = fs.readFileSync(path.join(outRoot, 'manifest.json'), 'utf8');

  // รอบสอง: ทั้งสอง engine ล้ม (ondine พัง + mmdc exit 1) — ต้องเปิด fallback ก่อน
  // ไม่งั้นโค้ดจะไม่ไปถึง mmdc เลย (T10: fallback เป็น opt-in)
  installFakeTools(repo, { ondine: 'broken', mermaid: 'fail' });
  const secondEndpoint = 'GET /second';
  writeEndpoint(repo, 'api', secondEndpoint, contractMd({
    appId: 'api',
    endpoint: secondEndpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const second = await withEnv({ [MERMAID_FALLBACK_ENV]: '1' }, () => renderRepo(repo));
  assert.equal(second.ok, false, 'ทั้งสอง engine ล้ม = build ต้องล้ม');
  assert.match(second.error, /diagram_render_failed/, 'ต้องรายงานว่า diagram เรนเดอร์ไม่ได้');
  assert.match(second.error, /ทั้งสอง engine ล้มเหลว/);

  // output เดิมต้องอยู่ครบ — ไม่ถูกทับด้วย build ที่ล้ม
  assert.ok(fs.existsSync(path.join(outRoot, 'marker-from-previous-build.txt')), 'output เดิมต้องไม่ถูกแตะ');
  assert.equal(fs.readFileSync(path.join(outRoot, 'manifest.json'), 'utf8'), manifestBefore, 'manifest เดิมต้องไม่ถูกเขียนทับ');
  assert.ok(
    !fs.existsSync(path.join(outRoot, 'endpoints', 'api', contractName('api', secondEndpoint).replace(/\.md$/, '.html'))),
    'หน้าของสัญญาที่ล้มต้องไม่ถูกสร้างทับ output เดิม',
  );
  const leftovers = fs.readdirSync(path.join(repo, 'build')).filter((d) => d.startsWith('.api-wiki-render-'));
  assert.equal(leftovers.length, 0, 'temp dir ต้องถูกเก็บเมื่อ fail');
});

// ---- 10) ตำแหน่งเครื่องมือ build (T7): เลือกที่เดียว + รายงานว่าเลือกอันไหน -------------
//
// กติกา: ย้าย build tools ไป .agents/tools (package.json + package-lock.json อยู่ใน git
// → CI ติดตั้งเองได้) แต่ต้องรองรับตำแหน่งเดิม .cache/api-contract/tools ด้วย
// เลือกที่เดียวเท่านั้น (ไม่ผสมสองที่) และต้องรายงานได้ว่าเลือกอันไหน — ไม่ fallback เงียบๆ

repoToolsTest('tools root: มี .agents/tools → เลือก .agents/tools และรายงานลง manifest', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'ok', location: 'agents' });
  const endpoint = 'GET /tools-agents';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const manifest = readManifest(repo);
  assert.equal(manifest.diagram_tools.location, 'agents', 'ตำแหน่งที่เลือกต้องเป็น .agents/tools');
  assert.equal(manifest.diagram_tools.path, '.agents/tools');
  assert.equal(manifest.diagram_tools.source, 'installed');
  assert.deepEqual(
    manifest.diagram_tools.candidates,
    ['.agents/tools', '.agents/tools-fallback', '.cache/api-contract/tools'],
    'ต้องบันทึกว่าเลือกจากตำแหน่งที่ไหนได้บ้าง (T11: เพิ่ม .agents/tools-fallback)',
  );
  assert.equal(manifest.diagram_engines_available.ondine, true);
  assert.equal(manifest.contracts[0].diagrams.Sequence.engine, 'ondine', 'engine ต้องมาจากตำแหน่งที่เลือก');
});

repoToolsTest('tools root: ไม่มี .agents/tools → เลือก .cache/api-contract/tools (ตำแหน่งเดิม) และรายงานว่าเลือกอันไหน', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'ok', location: 'cache' });
  const endpoint = 'GET /tools-cache';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const manifest = readManifest(repo);
  assert.equal(manifest.diagram_tools.location, 'cache', 'ต้อง fallback ไปตำแหน่งเดิม');
  assert.equal(manifest.diagram_tools.path, '.cache/api-contract/tools');
  assert.equal(manifest.diagram_tools.source, 'installed');
  assert.equal(manifest.contracts[0].diagrams.Sequence.engine, 'ondine');
});

repoToolsTest('tools root: ไม่มีที่ไหนเลย → ชี้ไปที่ .agents/tools (ตำแหน่งที่ CI ติดตั้ง) พร้อมคำสั่งติดตั้ง', () => {
  const repo = makeRepo(); // ไม่มีเครื่องมือที่ไหนเลย
  const resolved = resolveToolsRoot(repo);
  assert.equal(resolved.id, 'agents', 'ตำแหน่งหลักคือ .agents/tools (ที่ commit ได้)');
  assert.equal(resolved.source, 'missing');
  assert.equal(toolsRootRel(repo), '.agents/tools');
  assert.equal(toolsInstallHint(repo), 'npm ci --prefix .agents/tools');
});

repoToolsTest('tools root: มีทั้งสองตำแหน่ง → เลือก .agents/tools เสมอ (ตำแหน่งที่ commit ได้มาก่อน)', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'ok', location: 'agents' });
  installFakeTools(repo, { ondine: 'ok', location: 'cache' });
  const resolved = resolveToolsRoot(repo);
  assert.equal(resolved.id, 'agents', 'ต้องเลือก .agents/tools ไม่ใช่ตำแหน่งเดิม');
  assert.equal(resolved.source, 'installed');
});

// ---- 11) ไม่มี engine เลย → build ต้องล้ม พร้อมข้อความวินิจฉัยว่าติดตั้งอะไรไม่ได้ -------
//
// เคสนี้คือช่องโหว่เดิมที่ทำให้ CI ล้มเสมอ (tools อยู่ใต้ .cache/ ที่ถูก gitignore
// → ใน CI ไม่มี engine) — ข้อความต้องบอกว่าติดตั้งอะไรไม่ได้ ไม่ใช่แค่ error กลไก

repoToolsTest('render: ไม่มี engine เลย → build ล้ม พร้อมข้อความวินิจฉัยว่าติดตั้งอะไรไม่ได้', async () => {
  const repo = makeRepo();
  // รอบแรก: สร้าง output ที่มีอยู่แล้ว (ไม่มี diagram = ไม่ต้องมี engine)
  const firstEndpoint = 'GET /no-engine-first';
  writeEndpoint(repo, 'api', firstEndpoint, contractMd({ appId: 'api', endpoint: firstEndpoint }));
  const first = await renderRepo(repo);
  assert.equal(first.ok, true, first.error);

  const outRoot = path.join(repo, 'build', 'api-wiki');
  fs.writeFileSync(path.join(outRoot, 'marker-from-previous-build.txt'), 'sentinel');
  const manifestBefore = fs.readFileSync(path.join(outRoot, 'manifest.json'), 'utf8');

  // รอบสอง: มี mermaid block แต่ไม่มี engine ติดตั้งไว้ที่ไหนเลย
  const endpoint = 'GET /no-engine';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await renderRepo(repo);
  assert.equal(result.ok, false, 'ไม่มี engine = build ต้องล้ม (ไม่ใช่รายงาน OK ทั้งที่ภาพหาย)');

  // ข้อความต้องบอก "ติดตั้งอะไรไม่ได้" พร้อมคำสั่งแก้ — ไม่ใช่แค่ error กลไก
  assert.match(result.error, /diagram_tool_missing/, 'ต้องรายงานว่าไม่พบ engine');
  assert.match(result.error, /ondine/, 'ต้องระบุว่า engine ตัวไหนไม่พบ');
  assert.match(result.error, /mermaid-cli/, 'ต้องระบุว่า engine ตัวไหนไม่พบ');
  assert.match(result.error, /npm ci --prefix \.agents\/tools/, 'ต้องบอกคำสั่งติดตั้งที่ถูก');
  assert.match(result.error, /\.agents\/tools/, 'ต้องบอกตำแหน่งที่เลือก');
  assert.match(result.error, /mermaid 1 block/, 'ต้องบอกว่ามีกี่ block ที่วาดไม่ได้');

  // output เดิมต้องไม่ถูกแตะ
  assert.ok(fs.existsSync(path.join(outRoot, 'marker-from-previous-build.txt')), 'output เดิมต้องไม่ถูกแตะ');
  assert.equal(fs.readFileSync(path.join(outRoot, 'manifest.json'), 'utf8'), manifestBefore, 'manifest เดิมต้องไม่ถูกเขียนทับ');
  const leftovers = fs.readdirSync(path.join(repo, 'build')).filter((d) => d.startsWith('.api-wiki-render-'));
  assert.equal(leftovers.length, 0, 'temp dir ต้องถูกเก็บเมื่อ fail');
});

// ---- 10) ธีมภาพ diagram: ondine ปรับตามธีมได้ · engine อื่นยังพึ่งพื้นขาว -------------
//
// ที่มา: ตั๋ว T4 — ภาพที่เรนเดอร์ด้วย ondine เดิมถูกบังคับพื้นขาว (กล่องขาวเจาะกลางหน้ามืด)
// ondine ประกาศ CSS custom properties ไว้ในตัว SVG จึงตั้งค่าจาก CSS ของหน้าเว็บได้

const ONDINE_VARS = [
  '--ondine-bg', '--ondine-fg', '--ondine-muted', '--ondine-line', '--ondine-surface',
  '--ondine-surface-alt', '--ondine-border', '--ondine-accent', '--ondine-stroke',
  '--ondine-radius', '--ondine-font',
];

/** ตัด comment ออกก่อน — comment ใน CSS ของเรามีวงเล็บ/คำไทย ทำให้ parser สับสน */
function stripCssComments(css) {
  return String(css).replace(/\/\*[\s\S]*?\*\//g, '');
}

/** แยก declarations "a: b; c: d" เป็น object (คีย์ตัวพิมพ์เล็ก) */
function parseDecls(body) {
  const decls = {};
  for (const part of String(body).split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const key = part.slice(0, i).trim().toLowerCase();
    if (key) decls[key] = part.slice(i + 1).trim();
  }
  return decls;
}

/** แยก CSS เป็น rule ระดับบน + บล็อก @media (พร้อมเงื่อนไข) — ไม่พึ่ง dependency */
function splitCss(css) {
  const clean = stripCssComments(css);
  const top = [];
  const medias = [];
  let i = 0;
  while (i < clean.length) {
    const braceStart = clean.indexOf('{', i);
    if (braceStart < 0) break;
    const prelude = clean.slice(i, braceStart).trim();
    let depth = 0;
    let j = braceStart;
    for (; j < clean.length; j++) {
      if (clean[j] === '{') depth++;
      else if (clean[j] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    const body = clean.slice(braceStart + 1, j);
    if (prelude.startsWith('@media')) medias.push({ condition: prelude, body });
    else top.push({ selector: prelude.replace(/\s+/g, ' '), body });
    i = j + 1;
  }
  return { top, medias };
}

/** รวมทุก rule (ระดับบน + ใน @media) เป็นรายการเดียว */
function allCssRules(css) {
  const { top, medias } = splitCss(css);
  const rules = top.map((r) => ({ selector: r.selector, decls: parseDecls(r.body) }));
  for (const m of medias) {
    const inner = splitCss(m.body);
    for (const r of inner.top) rules.push({ selector: r.selector, decls: parseDecls(r.body) });
  }
  return rules;
}

/** resolve var(--x) แบบตื้น — พอสำหรับค่าพาเลตต์ของหน้าเว็บ */
function resolveVar(value, lookup, depth = 0) {
  if (depth > 12) return String(value);
  const m = /^var\(\s*(--[\w-]+)\s*(?:,([\s\S]*))?\)$/i.exec(String(value).trim());
  if (!m) return String(value).trim();
  const name = m[1];
  const next = Object.prototype.hasOwnProperty.call(lookup, name) ? lookup[name] : m[2];
  if (next === undefined || next === null) return '';
  return resolveVar(next, lookup, depth + 1);
}

// ค่าสีขาวอาจมี !important ต่อท้าย (กฎ svg:not(.ondine) ต้อง !important เพื่อชนะ inline style ของ mermaid)
const isWhite = (v) => {
  const t = String(v).trim().replace(/\s*!important\s*$/i, '');
  return /^#(fff|ffffff)$/i.test(t) || /^white$/i.test(t);
};

test('render: CSS ประกาศ --ondine-* ครบทั้งสองธีม และไม่มีกฎบังคับพื้นขาวทับภาพ ondine', async () => {
  const repo = makeRepo();
  writeEndpoint(repo, 'api', 'GET /theme', contractMd({ appId: 'api', endpoint: 'GET /theme' }));
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const css = fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'assets', 'style.css'), 'utf8');
  const { top, medias } = splitCss(css);

  // ---- :root (ธีมสว่าง) ----
  const rootRule = top.find((r) => r.selector === ':root');
  assert.ok(rootRule, 'ต้องมี rule :root');
  const rootDecls = parseDecls(rootRule.body);

  // ---- @media (prefers-color-scheme: dark) (ธีมมืด) ----
  const darkMedia = medias.find((m) => /prefers-color-scheme:\s*dark/.test(m.condition));
  assert.ok(darkMedia, 'ต้องมี @media (prefers-color-scheme: dark)');
  const darkRoot = splitCss(darkMedia.body).top.find((r) => r.selector === ':root');
  assert.ok(darkRoot, 'ธีมมืดต้องประกาศค่าใน :root');
  const darkDecls = parseDecls(darkRoot.body);

  // (1) ตัวแปรธีมภาพต้องครบ และต้องมีค่า (ไม่ว่าง) ในทั้งสองธีม
  for (const name of ONDINE_VARS) {
    assert.ok(rootDecls[name] !== undefined, `ธีมสว่างต้องประกาศ ${name}`);
    assert.notEqual(rootDecls[name], '', `ธีมสว่าง ${name} ต้องมีค่า`);
    assert.ok(darkDecls[name] !== undefined, `ธีมมืดต้องประกาศ ${name}`);
    assert.notEqual(darkDecls[name], '', `ธีมมืด ${name} ต้องมีค่า`);
  }

  // (2) ค่าที่ resolve แล้วของสองธีมต้องต่างกันจริง — ประกาศชื่อเดียวกันสองครั้งไม่นับ
  const lightLookup = { ...rootDecls };
  const darkLookup = { ...rootDecls, ...darkDecls };
  const lightBg = resolveVar(lightLookup['--ondine-bg'], lightLookup);
  const darkBg = resolveVar(darkLookup['--ondine-bg'], darkLookup);
  assert.equal(lightBg, resolveVar(rootDecls['--bg'], rootDecls), 'ธีมสว่าง: พื้นภาพ = พื้นหน้าเว็บ');
  assert.equal(darkBg, resolveVar(darkDecls['--bg'], darkDecls), 'ธีมมืด: พื้นภาพ = พื้นหน้าเว็บ');
  assert.notEqual(lightBg, darkBg, 'สองธีมต้องให้พื้นภาพต่างกัน');
  assert.equal(resolveVar(lightLookup['--ondine-fg'], lightLookup), resolveVar(rootDecls['--ink'], rootDecls),
    'ธีมสว่าง: สีตัวหนัสของภาพ = สีตัวหนัสของหน้าเว็บ');
  assert.equal(resolveVar(darkLookup['--ondine-fg'], darkLookup), resolveVar(darkDecls['--ink'], darkDecls),
    'ธีมมืด: สีตัวหนัสของภาพ = สีตัวหนัสของหน้าเว็บ');

  // (3) ฟอนต์ต้องรองรับภาษาไทย (default เดิมของ ondine เป็น monospace ซึ่งอ่านไทยไม่สวย)
  assert.match(rootDecls['--ondine-font'], /thai/i, '--ondine-font ต้องมีฟอนต์ที่รองรับภาษาไทย');
  assert.doesNotMatch(rootDecls['--ondine-font'], /^\s*monospace/i, '--ondine-font ห้ามเป็น monospace ล้วน');

  // (4) ห้ามมีกฎที่บังคับพื้นขาวทับภาพ ondine
  const rules = allCssRules(css);
  for (const rule of rules) {
    for (const sel of rule.selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      const bg = rule.decls['background'] || rule.decls['background-color'];
      if (!bg || !isWhite(bg)) continue;
      const matchesOndineSvg = /svg/i.test(sel) && !/:not\(\s*\.ondine\s*\)/i.test(sel);
      assert.ok(!matchesOndineSvg, `กฎ "${sel}" ห้ามบังคับพื้นขาวทับภาพ ondine`);
    }
  }
  // ตัวห่อภาพ (.diagram-figure) ห้ามบังคับพื้นขาวเช่นกัน — พื้นโปร่งใสของ SVG จะโผล่กล่องขาวออกมา
  const figureRule = rules.find((r) => r.selector.trim() === '.diagram-figure');
  assert.ok(figureRule, 'ต้องมีกฎ .diagram-figure');
  const figureBg = figureRule.decls['background'] || figureRule.decls['background-color'];
  assert.ok(!figureBg || !isWhite(figureBg), 'ตัวห่อภาพ (.diagram-figure) ห้ามบังคับพื้นขาว');

  // (5) ต้องมีกฎแยกธีมตาม engine: ondine ใช้พื้นตามธีม · engine อื่นยังพึ่งพื้นขาว
  const ondineRule = rules.find((r) => /svg/i.test(r.selector) && /\.ondine\b/.test(r.selector)
    && !/:not\(\s*\.ondine\s*\)/i.test(r.selector));
  assert.ok(ondineRule, 'ต้องมีกฎเฉพาะภาพ ondine (svg.ondine)');
  const ondineBg = ondineRule.decls['background'] || ondineRule.decls['background-color'];
  assert.match(ondineBg, /var\(\s*--ondine-bg\s*\)/, 'พื้นภาพ ondine ต้องมาจาก --ondine-bg เพื่อเปลี่ยนตามธีมได้');

  const otherRule = rules.find((r) => /svg/i.test(r.selector) && /:not\(\s*\.ondine\s*\)/i.test(r.selector));
  assert.ok(otherRule, 'ต้องมีกฎที่พึ่งพื้นขาวสำหรับภาพที่ไม่ใช่ ondine');
  const otherBg = otherRule.decls['background'] || otherRule.decls['background-color'];
  assert.ok(isWhite(otherBg), 'ภาพที่ไม่ใช่ ondine (mermaid วาดพื้นโปร่งใส + ข้อความสีเข้ม) ต้องยังพึ่งพื้นขาว');
});

test('render: CSS ภาพต้องมี "ความกว้างขั้นต่ำ + กรอบเลื่อนแนวนอน" เพื่อให้อ่านออกที่จอแคบ (390px)', async () => {
  // วัดจริง 2026-10-21 (T5): ที่ viewport 390px ก่อนแก้ ภาพ sequence ถูกย่อจาก 1583px
  // เหลือ 342px (สเกล 0.22) → ตัวอักษรเหลือ ~3px อ่านไม่ออก
  // กฎที่ต้องมี: (1) .diagram-figure เลื่อนแนวนอนได้  (2) svg มีความกว้างขั้นต่ำ
  // (3) width ยังเป็น 100% เพื่อไม่ให้ภาพใหญ่เกินจริงเมื่อกรอบกว้าง
  const repo = makeRepo();
  writeEndpoint(repo, 'api', 'GET /narrow', contractMd({ appId: 'api', endpoint: 'GET /narrow' }));
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const css = fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'assets', 'style.css'), 'utf8');
  const rules = allCssRules(css);

  const figureRules = rules.filter((r) => r.selector.split(',').map((s) => s.trim()).includes('.diagram-figure'));
  assert.ok(figureRules.length > 0, 'ต้องมีกฎ .diagram-figure');
  const figureDecls = Object.assign({}, ...figureRules.map((r) => r.decls));
  assert.equal(figureDecls['overflow-x'], 'auto', 'กรอบภาพต้องเลื่อนแนวนอนได้ (overflow-x: auto)');

  const svgRule = rules.find((r) => r.selector.split(',').map((s) => s.trim()).includes('.diagram-figure svg'));
  assert.ok(svgRule, 'ต้องมีกฎ .diagram-figure svg');
  assert.equal(svgRule.decls['min-width'], 'min-content', 'ภาพต้องมีความกว้างขั้นต่ำเท่าขนาดจริง (min-width: min-content)');
  assert.match(svgRule.decls['width'], /100%/, 'width ต้องยังเป็น 100% เพื่อให้ภาพไม่ใหญ่เกินกรอบ');
  assert.match(svgRule.decls['height'], /^auto(\s*!important)?$/, 'height ต้องเป็น auto เพื่อให้อัตราส่วนตาม viewBox');

  const captionRule = rules.find((r) => r.selector.split(',').map((s) => s.trim()).includes('.diagram-figure figcaption'));
  assert.ok(captionRule, 'ต้องมีกฎ .diagram-figure figcaption');
  assert.equal(captionRule.decls['position'], 'sticky', 'คำบรรยายใต้ภาพต้อง sticky ไว้ตอนเลื่อนภาพแนวนอน');
});

// ---- 14) จอแคบ 390px: ตาราง DB Access ต้องเลื่อนในกรอบ ไม่ล้นหน้า ----------------------
//
// วัดจริง 2026-10-30: ตาราง DB 7 คอลัมน์ (คอลัมน์ ID nowrap บังคับความกว้างขั้นต่ำ)
// กว้างกว่า viewport 390px อยู่ ~156px แล้วดันล้นออกนอกกรอบหน้า — วิธีแก่เหมือนภาพ
// diagram: ห่อตารางด้วย div เลื่อนแนวนอน (ตารางคงขนาดจริง ผู้อ่านเลื่อนเอง)

// DB Access YAML แบบ JSON (fake parseYaml = JSON.parse) พร้อมรายการเข้าถึงหนึ่งรายการ
// — ต้องมี accesses ไม่ว่าง ไม่งั้น renderer ไม่สร้างตารางเลย (เทสต์จะผ่านแบบว่างเปล่า)
const DB_ACCESS_YAML = '```yaml\n' + JSON.stringify({
  scope: 'static_endpoint_path',
  state: 'resolved',
  reason: null,
  accesses: {
    'DBA-1': {
      table: 'certificates',
      object_kind: 'table',
      access: 'direct',
      operation: 'select',
      resolution: 'literal',
      claim: null,
      reason: null,
      sources: [{ file: 'api/application/models/CertificateModel.php', line_start: 42, line_end: 48 }],
    },
  },
}) + '\n```';

test('render: ตาราง DB Access ถูกห่อด้วยกรอบเลื่อนแนวนอน — ไม่ล้นจอ 390px', async () => {
  const repo = makeRepo();
  writeEndpoint(repo, 'api', 'GET /db-narrow', contractMd({
    appId: 'api',
    endpoint: 'GET /db-narrow',
    sectionContent: { 'DB Access': DB_ACCESS_YAML },
  }));
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const page = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', 'GET /db-narrow').replace(/\.md$/, '.html')),
    'utf8',
  );
  // (1) ตาราง DB ต้องถูกสร้างจริง (กันเทสต์ผ่านแบบว่างเปล่าเมื่อ accesses ว่าง)
  assert.match(page, /<table class="db-table">/, 'fixture ต้องผลิตตาราง DB จริง');
  // (2) ตารางต้องอยู่ใน div.db-table-wrap — ไม่ใช่ตารางเปล่าที่ล้นกรอบหน้า
  assert.match(
    page,
    /<div class="db-table-wrap">\s*<table class="db-table">/,
    'ตาราง DB ต้องอยู่ใน div.db-table-wrap',
  );

  // (3) กฎของตัวห่อต้องเปิดการเลื่อนแนวนอนจริง — มี div แต่ CSS ไม่มี overflow ก็ล้นอยู่ดี
  const css = fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'assets', 'style.css'), 'utf8');
  const wrapRule = allCssRules(css).find((r) => r.selector.split(',').map((s) => s.trim()).includes('.db-table-wrap'));
  assert.ok(wrapRule, 'ต้องมีกฎ .db-table-wrap ใน style.css');
  assert.equal(wrapRule.decls['overflow-x'], 'auto', 'กรอบตาราง DB ต้องเลื่อนแนวนอนได้ (overflow-x: auto)');
});

// ---- 15) favicon: head ทุกหน้าบอกเบราว์เซอร์ว่าไม่มี icon — ไม่ขอ /favicon.ico 404 -------

test('render: หน้าทุกหน้ามี <link rel="icon" href="data:,"> — เบราว์เซอร์ไม่ต้องขอ /favicon.ico (404)', async () => {
  const repo = makeRepo();
  writeEndpoint(repo, 'api', 'GET /favicon-probe', contractMd({ appId: 'api', endpoint: 'GET /favicon-probe' }));
  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const outRoot = path.join(repo, 'build', 'api-wiki');
  // ต้องอยู่ใน <head> จริง ไม่ใช่แค่โผล่ที่ไหนสักแห่งในหน้า — เบราว์เซอร์อ่านเฉพาะ head
  const index = fs.readFileSync(path.join(outRoot, 'index.html'), 'utf8');
  const indexHead = index.slice(0, index.indexOf('</head>'));
  assert.ok(
    indexHead.includes('<link rel="icon" href="data:,">'),
    'head ของ index ต้องประกาศ icon เป็น data: เปล่า (ไม่มี favicon = ไม่ต้องขอ /favicon.ico)',
  );

  const page = fs.readFileSync(
    path.join(outRoot, 'endpoints', 'api', contractName('api', 'GET /favicon-probe').replace(/\.md$/, '.html')),
    'utf8',
  );
  const pageHead = page.slice(0, page.indexOf('</head>'));
  assert.ok(
    pageHead.includes('<link rel="icon" href="data:,">'),
    'head ของหน้า endpoint ต้องประกาศ icon เป็น data: เปล่าเช่นกัน',
  );
});

repoToolsTest('render: SVG ของ ondine มี class ที่กฎ CSS ใช้แยกธีมจริง (svg.ondine)', async () => {
  const repo = makeRepo();
  if (HAS_REAL_ONDINE) linkRealTools(repo);
  else installFakeTools(repo, { ondine: 'ok', location: 'agents' });
  const endpoint = 'GET /ondine-class';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: {
      Sequence: MERMAID_SEQUENCE,
      Flow: '```mermaid\nflowchart TD\n    A["เริ่มต้น"] --> B["ตอบกลับ"]\n```',
    },
  }));

  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const html = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', endpoint).replace(/\.md$/, '.html')),
    'utf8',
  );
  assert.match(html, /class="ondine ondine-sequence"/, 'SVG ของ ondine ต้องมี class ที่ CSS selector (svg.ondine) จับได้');
  assert.match(html, /class="ondine ondine-flowchart"/, 'ภาพ flowchart ของ ondine ต้องมี class เดียวกัน');
  // SVG ของ ondine อ่านค่าธีมจาก CSS variables ของหน้าเว็บ (--ondine-bg/--ondine-fg)
  assert.match(html, /--ondine-bg/, 'SVG ของ ondine ต้องผูกกับ --ondine-bg');
  assert.match(html, /--ondine-fg/, 'SVG ของ ondine ต้องผูกกับ --ondine-fg');
});

// ---- 12) fallback mermaid-cli เป็น opt-in (T10) -----------------------------------
//
// เหตุผลที่ต้องเป็น opt-in: fallback เป็น process ลูก (mmdc → Chromium) จึงอยู่นอกขอบเขต
// ของหลักฐาน "ไม่ต่อเน็ต" ของ T3 (patch ระดับ Node ครอบแค่ process แม่) → เส้นทางปกติ
// ของ build ต้องไม่มี Chromium และพิสูจน์เรื่องเน็ตได้เต็มร้อย
//
// วิธีพิสูจน์ "ไม่มีการเรียก mermaid-cli" ในเทสต์นี้ = sentinel file ที่ fake mmdc เขียน
// ตอนถูกเรียกจริง (ไม่ใช่การดูว่า build ผ่าน — ถ้า engine หลักสำเร็จ โค้ดไม่ได้ไปถึง
// จุดที่ตัดสินใจใช้ fallback เลย = เทสต์ผ่านแบบว่างเปล่า)

test('fallback (T10): ชื่อ env var คงที่ และเปิดได้เฉพาะค่าที่ระบุ (ไม่ใช่ "ค่าอะไรก็ได้")', () => {
  assert.equal(MERMAID_FALLBACK_ENV, 'API_WIKI_MERMAID_FALLBACK', 'ชื่อ env var คงที่ (เขียนใน SKILL.md แล้ว)');

  const on = { [MERMAID_FALLBACK_ENV]: '1' };
  const off = {
    undefined: undefined,
    empty: '',
    zero: '0',
    false: 'false',
    off: 'off',
    no: 'no',
    garbage: 'yes-please',
  };
  assert.equal(mermaidFallbackEnabled(on), true, '1 = เปิด');
  assert.equal(mermaidFallbackEnabled({ [MERMAID_FALLBACK_ENV]: 'true' }), true);
  assert.equal(mermaidFallbackEnabled({ [MERMAID_FALLBACK_ENV]: 'ON' }), true, 'ไม่สนตัวพิมพ์');
  assert.equal(mermaidFallbackEnabled({ [MERMAID_FALLBACK_ENV]: ' 1 ' }), true, 'ตัดช่องว่าง');
  for (const [label, value] of Object.entries(off)) {
    assert.equal(mermaidFallbackEnabled({ [MERMAID_FALLBACK_ENV]: value }), false, `${label} ต้อง = ปิด (ค่าผิด = ปกติ = ปลอดภัย)`);
  }
  assert.equal(mermaidFallbackEnabled({}), false, 'ไม่ได้ตั้ง = ปิด');
});

repoToolsTest('fallback (T10): ปกติ (ไม่ตั้ง env) → ไม่เรียก mermaid-cli เลย และ build ล้มพร้อมบอกวิธีเปิด fallback', async () => {
  const repo = makeRepo();
  const { tools } = installFakeTools(repo, { ondine: 'broken', mermaid: 'ok' });
  const endpoint = 'GET /opt-in-off';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  // กันเทสต์นี้ผ่านแบบว่างเปล่า: ต้องมี fallback ติดตั้งไว้จริง + engine หลักพังจริง
  // (ถ้า engine หลักสำเร็จ โค้ดจะไม่ไปถึงจุดที่ตัดสินใจใช้ fallback เลย)
  assert.ok(
    fs.existsSync(path.join(tools, 'node_modules', '.bin', 'mmdc')),
    'ต้องมี mermaid-cli ติดตั้งไว้จริง ไม่งั้นเทสต์นี้พิสูจน์อะไรไม่ได้',
  );

  const result = await withEnv({ [MERMAID_FALLBACK_ENV]: undefined }, () => renderRepo(repo));

  // (1) build ต้องล้ม — ไม่ใช่สลับไปใช้ fallback เงียบๆ
  assert.equal(result.ok, false, 'engine หลักล้ม + fallback ปิด = build ต้องล้ม');
  assert.match(result.error, /diagram_render_failed/, 'ต้องรายงานว่า diagram เรนเดอร์ไม่ได้');

  // (2) หลักฐานว่าไม่มีการเรียก mermaid-cli เลย (ไม่ใช่แค่ "ไม่ได้ผลลัพธ์")
  assert.ok(
    !fs.existsSync(mermaidInvokedMarker(repo)),
    'ห้ามเรียก mermaid-cli เลย — sentinel ต้องไม่ถูกสร้าง',
  );

  // (3) ข้อความต้องบอก (ก) engine หลักล้มเพราะอะไร (ข) จะเปิด fallback ยังไง
  assert.match(result.error, /ondine/, 'ต้องบอกว่า engine หลักล้มเพราะอะไร');
  assert.match(result.error, /จำลอง: engine หลักล้มเหลว/, 'ต้องบอกเหตุผลจริงของ engine หลัก');
  assert.match(result.error, /API_WIKI_MERMAID_FALLBACK/, 'ต้องบอกว่าจะเปิด fallback ยังไง');
  assert.match(result.error, /=1/, 'ต้องบอกค่าที่ต้องตั้ง');
});

repoToolsTest('fallback (T10): ค่าผิดของ env var (0/false/ว่าง) = ปิดเหมือนไม่ได้ตั้ง → ไม่เรียก mermaid-cli', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'broken', mermaid: 'ok' });
  const endpoint = 'GET /opt-in-bad-value';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  for (const badValue of ['0', 'false', 'off', '']) {
    const result = await withEnv({ [MERMAID_FALLBACK_ENV]: badValue }, () => renderRepo(repo));
    assert.equal(result.ok, false, `ค่า "${badValue}" ต้อง = ปิด → build ต้องล้ม`);
    assert.ok(
      !fs.existsSync(mermaidInvokedMarker(repo)),
      `ค่า "${badValue}" ต้องไม่เรียก mermaid-cli (sentinel ต้องไม่ถูกสร้าง)`,
    );
    fs.rmSync(mermaidInvokedMarker(repo), { force: true });
  }
});

repoToolsTest('fallback (T10): เปิด fallback ไว้แล้ว engine หลักสำเร็จ → ใช้ engine หลักอย่างเดียว ไม่เรียก mermaid-cli', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'ok', mermaid: 'ok' });
  const endpoint = 'GET /opt-in-primary-ok';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await withEnv({ [MERMAID_FALLBACK_ENV]: '1' }, () => renderRepo(repo));
  assert.equal(result.ok, true, result.error);

  const manifest = readManifest(repo);
  assert.deepEqual(
    manifest.diagram_engine_totals,
    { ondine: 1, 'mermaid-cli': 0, total: 1 },
    'แม้เปิด fallback ไว้ ถ้า engine หลักสำเร็จก็ต้องใช้ engine หลักอย่างเดียว',
  );
  assert.deepEqual(manifest.diagram_warnings, [], 'ไม่มี warning เพราะไม่ได้ตกไปใช้ตัวสำรอง');
  assert.ok(
    !fs.existsSync(mermaidInvokedMarker(repo)),
    'ห้ามเรียก mermaid-cli เมื่อ engine หลักสำเร็จ (เส้นทางปกติต้องไม่แตะ Chromium)',
  );
});

repoToolsTest('fallback (T10): ไม่มี engine เลย + fallback ปิด → build ล้ม พร้อมบอกว่าจะเปิด fallback ยังไง', async () => {
  const repo = makeRepo(); // ไม่ติดตั้งเครื่องมือที่ไหนเลย
  const endpoint = 'GET /opt-in-no-engine';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await withEnv({ [MERMAID_FALLBACK_ENV]: undefined }, () => renderRepo(repo));
  assert.equal(result.ok, false, 'ไม่มี engine = build ต้องล้ม');

  // ต้องบอกทั้ง (ก) ติดตั้งอะไร (ข) ถ้าอยากใช้ fallback เปิดยังไง
  assert.match(result.error, /diagram_tool_missing/, 'ต้องรายงานว่าไม่พบ engine');
  assert.match(result.error, /npm ci --prefix \.agents\/tools/, 'ต้องบอกคำสั่งติดตั้งที่ถูก');
  assert.match(result.error, /API_WIKI_MERMAID_FALLBACK/, 'ต้องบอกว่าจะเปิด fallback ยังไง');
});

repoToolsTest('fallback (T10): เปิด fallback แล้วยังไม่มี engine → build ล้มพร้อมบอกว่าต้องติดตั้งอะไร', async () => {
  const repo = makeRepo(); // ไม่ติดตั้งเครื่องมือที่ไหนเลย
  const endpoint = 'GET /opt-in-no-engine-on';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await withEnv({ [MERMAID_FALLBACK_ENV]: '1' }, () => renderRepo(repo));
  assert.equal(result.ok, false, 'เปิด fallback แล้วแต่ไม่มี engine = build ต้องล้ม');
  assert.match(result.error, /diagram_tool_missing/, 'ต้องรายงานว่าไม่พบ engine');
  assert.match(result.error, /npm ci --prefix \.agents\/tools/, 'ต้องบอกคำสั่งติดตั้งที่ถูก');
  assert.match(result.error, /ondine/, 'ต้องระบุ engine หลัก');
  assert.match(result.error, /mermaid-cli/, 'ต้องระบุ engine สำรอง');
});

// ---- 13) T11: แยกแพ็กเกจติดตั้ง + manifest บอกความจริงเรื่องเน็ต/สถานะ fallback --------
//
// ข้อสรุปเดียวที่ต้องได้: เส้นทางปกติของ build และ CI ไม่มี Chromium อยู่เลย
//   - engine หลัก (ondine) อยู่ที่ .agents/tools (แพ็กเกจเดียว ไม่มี mermaid-cli)
//   - engine สำรอง (mermaid-cli) อยู่ที่ .agents/tools-fallback (แพ็กเกจแยก ติดตั้งเองเมื่อจำเป็น)
//   - เลือกตำแหน่ง "ที่เดียวต่อ engine" และรายงานว่าเลือกอันไหน (ไม่ fallback เงียบๆ)

repoToolsTest('T11: engine สองตัวอยู่คนละแพ็กเกจ → manifest รายงานตำแหน่งของแต่ละ engine + คำสั่งติดตั้งที่ถูก', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'ok', location: 'agents' });
  installFakeTools(repo, { mermaid: 'ok', location: 'fallback' });
  const endpoint = 'GET /split-packages';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await renderRepo(repo);
  assert.equal(result.ok, true, result.error);

  const manifest = readManifest(repo);
  const tools = manifest.diagram_tools;
  assert.equal(tools.engines.ondine.location, 'agents', 'engine หลักต้องมาจาก .agents/tools');
  assert.equal(tools.engines.ondine.path, '.agents/tools');
  assert.equal(tools.engines.ondine.source, 'installed');
  assert.equal(tools.engines.ondine.install, 'npm ci --prefix .agents/tools',
    'คำสั่งติดตั้ง engine หลักต้องชี้ไปที่แพ็กเกจที่มี ondine');
  assert.equal(tools.engines['mermaid-cli'].location, 'agents-fallback',
    'engine สำรองต้องมาจาก .agents/tools-fallback');
  assert.equal(tools.engines['mermaid-cli'].path, '.agents/tools-fallback');
  assert.equal(tools.engines['mermaid-cli'].install, 'npm ci --prefix .agents/tools-fallback',
    'คำสั่งติดตั้ง engine สำรองต้องชี้ไปที่แพ็กเกจที่มี mermaid-cli');
  assert.equal(manifest.diagram_engines_available.ondine, true);
  assert.equal(manifest.diagram_engines_available['mermaid-cli'], true);
  assert.equal(manifest.contracts[0].diagrams.Sequence.engine, 'ondine');
});

repoToolsTest('T11: ไม่มี engine เลย → ข้อความต้องแยกคำสั่งติดตั้งของแต่ละ engine (fallback ปิด = บอกแค่ของ engine หลัก)', async () => {
  const repo = makeRepo();
  const endpoint = 'GET /split-no-engine';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await withEnv({ [MERMAID_FALLBACK_ENV]: undefined }, () => renderRepo(repo));
  assert.equal(result.ok, false, 'ไม่มี engine = build ต้องล้ม');
  assert.match(result.error, /npm ci --prefix \.agents\/tools(?!-fallback)/,
    'fallback ปิด → ต้องบอกแค่คำสั่งติดตั้ง engine หลัก');
  assert.doesNotMatch(result.error, /\.agents\/tools-fallback/,
    'fallback ปิด → อย่าพูดถึงแพ็กเกจที่ผู้ใช้ยังไม่ได้เปิดใช้');
});

repoToolsTest('T11: เปิด fallback แต่ยังไม่ได้ติดตั้ง mermaid-cli → ต้องบอกคำสั่งติดตั้งของแพ็กเกจสำรอง', async () => {
  const repo = makeRepo();
  // engine หลักพังจริง + ไม่มี mermaid-cli ติดตั้งไว้ที่ไหนเลย
  installFakeTools(repo, { ondine: 'broken', mermaid: 'missing', location: 'agents' });
  const endpoint = 'GET /split-fallback-missing';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  const result = await withEnv({ [MERMAID_FALLBACK_ENV]: '1' }, () => renderRepo(repo));
  assert.equal(result.ok, false, 'ไม่มี engine เลย = build ต้องล้ม');
  assert.match(result.error, /ไม่พบ mermaid-cli/,
    'ต้องบอกว่าไม่พบ engine สำรอง');
  assert.match(result.error, /npm ci --prefix \.agents\/tools-fallback/,
    'ต้องบอกคำสั่งติดตั้งที่ถูกของ engine สำรอง (ไม่ใช่ของ engine หลัก)');
});

repoToolsTest('T11: manifest บอกสถานะ fallback ของรอบนั้น (ปิด/เปิด) + ชื่อ env var', async () => {
  const repo = makeRepo();
  installFakeTools(repo, { ondine: 'ok', location: 'agents' });
  const endpoint = 'GET /split-fallback-state';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: { Sequence: MERMAID_SEQUENCE },
  }));

  // (1) ปกติ = ปิด
  const off = await withEnv({ [MERMAID_FALLBACK_ENV]: undefined }, () => renderRepo(repo));
  assert.equal(off.ok, true, off.error);
  assert.deepEqual(
    readManifest(repo).diagram_fallback,
    { enabled: false, env: 'API_WIKI_MERMAID_FALLBACK' },
    'ค่าปกติ: fallback ปิด และ manifest ต้องบอกชื่อ env var ที่ใช้เปิด',
  );

  // (2) เปิด = เปิด
  const on = await withEnv({ [MERMAID_FALLBACK_ENV]: '1' }, () => renderRepo(repo));
  assert.equal(on.ok, true, on.error);
  assert.deepEqual(
    readManifest(repo).diagram_fallback,
    { enabled: true, env: 'API_WIKI_MERMAID_FALLBACK' },
    'เปิดด้วย env var → manifest ต้องบอกว่าเปิดอยู่',
  );
});

test('render: code span ไม่ถูก link parser แปลง regex เป็น <a href> และ style.css รองรับ overflow-wrap บน h1', async () => {
  const repo = makeRepo();
  const endpoint = 'POST /VeryLongCamelCaseEndpointNameForMobileViewportOverflowCheck';
  writeEndpoint(repo, 'api', endpoint, contractMd({
    appId: 'api',
    endpoint,
    sectionContent: {
      ELI10: "ใช้ `preg_replace('/[A-Z]([A-Z](?![a-z]))*/', '_$0', $template)` และ [ลิงก์จริง](../../index.html)",
    },
  }));
  const res = await renderRepo(repo);
  assert.equal(res.ok, true, res.error);
  const page = fs.readFileSync(
    path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', endpoint).replace(/\.md$/, '.html')),
    'utf8',
  );
  assert.match(page, /<code>preg_replace\(&#39;\/\[A-Z\]\(\[A-Z\]\(\?!\[a-z\]\)\)\*\/&#39;/);
  assert.doesNotMatch(page, /<a href="\[A-Z\]/);
  assert.match(page, /<a href="\.\.\/\.\.\/index\.html">ลิงก์จริง<\/a>/);
  const css = fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'assets', 'style.css'), 'utf8');
  assert.match(css, /h1\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test('integration (real loadDefaultDeps): validate → approvalReport → render ได้ CERTIFIED และ PASS จริง และจับ STALE เมื่อ zone 2 เปลี่ยน', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-e2e-real-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, 'docs', 'api', 'contracts', 'api'), { recursive: true });
  const artifactRel = 'docs/api/ev-tc1.log';
  fs.writeFileSync(path.join(repo, artifactRel), 'ok\n');
  const artifactSha = `sha256:${sha256('ok\n')}`;
  const policyObj = {
    repository: { provider: 'github', full_name: 'org/repo', node_id: 'R_real' },
    signers: { zone2: ['U_z2'], zone3: ['U_z3'], same_operator_node_ids: [] },
  };
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'), renderYaml(policyObj));
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'endpoint-map.yml'),
    'entries:\n  - {app_id: api, endpoint: "GET /", status: active}\nunresolved_candidates: []\n',
  );

  const srcDigest = `sha256:${'a'.repeat(64)}`;
  const tstDigest = `sha256:${'b'.repeat(64)}`;
  const fm = {
    schema_version: 1,
    app_id: 'api',
    endpoint: 'GET /',
    domain: null,
    route: { name: null, declarations: [{ file: 'routes/api.php', line: 1 }], handler: { kind: 'closure', symbol: 'root', file: 'routes/api.php', line: 1 }, implicit_from: null },
    middleware: { global: [], declared: [], expanded: [], priority: [] },
    files: ['routes/api.php'],
    tests: [],
    test_files: [],
    test_binding: 'absent',
    bruno: 'absent',
    source_digest: srcDigest,
    test_digest: tstDigest,
    bruno_digest: null,
    extractor_version: 'fixture-v1',
    extraction: { state: 'resolved_static', reasons: [], runtime_check: 'not_run' },
  };
  const body = buildStubBody('GET /')
    .replace('## Test Cases\nunresolved — ยังไม่ได้กำหนด case ที่ต้องตรวจ (required_for: ci|deployment)', '## Test Cases\n- TC-01: GET / returns 200');
  const baseMd = renderZone1(fm) + body;
  const parsedBase = parseContract(baseMd);
  const curMeaning = meaningDigest(parsedBase.zone2Text);
  const curPolicy = policyDigest(policyObj);

  const z2Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION,
    repository_node_id: 'R_real',
    app_id: 'api',
    endpoint: 'GET /',
    domain: null,
    zone: 2,
    reviewed_commit: 'abc1234',
    policy_digest: curPolicy,
    digests: { source_digest: srcDigest, meaning_digest: curMeaning },
  };
  const certObj = {
    zone: 2,
    reviewed_commit: 'abc1234',
    certified_against: srcDigest,
    meaning_digest: curMeaning,
    policy_digest: curPolicy,
    approval_ref: {
      provider: 'github',
      repository_node_id: 'R_real',
      pr_id: 1,
      review_id: 11,
      author_node_id: 'U_z2',
      payload_digest: payloadDigest(z2Payload),
    },
  };
  const evRecordBase = {
    id: 'ev-1',
    case_ids: ['TC-01'],
    scope: 'ci',
    revision: 'abc1234',
    environment: 'ci',
    build_or_deployment_id: null,
    observed_at: '2026-10-01T00:00:00Z',
    source_digest: srcDigest,
    meaning_digest: curMeaning,
    test_digest: tstDigest,
    bruno_digest: null,
    artifact: { uri: `./${artifactRel}`, sha256: artifactSha },
    verdict: 'pass',
    supersedes: null,
  };
  const evDigest = evidenceDigest(evRecordBase);
  const z3Payload = {
    schema_version: PAYLOAD_SCHEMA_VERSION,
    repository_node_id: 'R_real',
    app_id: 'api',
    endpoint: 'GET /',
    domain: null,
    zone: 3,
    reviewed_commit: 'abc1234',
    policy_digest: curPolicy,
    digests: { source_digest: srcDigest, meaning_digest: curMeaning, evidence_digest: evDigest },
  };
  const fullRecord = {
    ...evRecordBase,
    approval_ref: {
      provider: 'github',
      repository_node_id: 'R_real',
      pr_id: 2,
      review_id: 22,
      author_node_id: 'U_z3',
      payload_digest: payloadDigest(z3Payload),
    },
  };
  const signedMd = `${renderZone1(fm)}${body.slice(0, body.indexOf('## Certification'))}## Certification\n\`\`\`yaml\n${renderYaml(certObj)}\`\`\`\n\n## Evidence\n\`\`\`yaml\n${renderYaml(fullRecord)}\`\`\`\n`;
  const contractFile = path.join(repo, 'docs', 'api', 'contracts', 'api', contractName('api', 'GET /'));
  fs.writeFileSync(contractFile, signedMd);

  const realValDeps = await loadRealValidateDeps(repo, {
    runExtract: async () => ({
      extractor_version: 'fixture-v1',
      apps: [{ app_id: 'api', stack_kind: 'laravel6', routes: [{ method: 'GET', path: '/', endpoint: 'GET /', domain: null, endpoint_id: identity('api', null, 'GET /') }] }],
    }),
    computeFrontmatter: () => fm,
    fetchReview: async ({ review_id }) => {
      const payload = review_id === 11 ? z2Payload : z3Payload;
      const author = review_id === 11 ? 'U_z2' : 'U_z3';
      return {
        id: review_id,
        state: 'APPROVED',
        body: `\`\`\`contract-payload\n${JSON.stringify(payload)}\n\`\`\``,
        author_node_id: author,
        repository_node_id: 'R_real',
        commit_id: 'abc1234',
      };
    },
  });

  const valReport = await runValidation({
    repoRoot: repo,
    deps: realValDeps,
    gitOps: { ...fakeGitOps(), listCommitsTouching: () => [], readFileAtCommit: () => null },
    mutate: false,
  });
  assert.equal(valReport.valid, true, JSON.stringify(valReport.findings));

  // ส่งผล validate.mjs โดยตรง (shape `{ approval: { verified_at, byEndpoint } }`) เข้า runRender ด้วย real loadDefaultDeps
  const realRenderDeps = await loadRealRenderDeps(repo);
  const rendered = await runRender({
    repoRoot: repo,
    deps: realRenderDeps,
    gitOps: fakeGitOps(),
    approvalReport: valReport,
    now: '2026-10-01T00:00:00.000Z',
  });
  assert.equal(rendered.ok, true, rendered.error);
  assert.equal(rendered.manifest.contracts[0].meaning_status, 'CERTIFIED');
  assert.equal(rendered.manifest.contracts[0].evidence_status, 'PASS');
  assert.ok(rendered.manifest.approval_verified_at);

  // แก้ Zone 2 (ELI5) โดยไม่เซ็นใหม่ → ต้องกลายเป็น STALE ทั้ง meaning และ evidence (ไม่ใช่ CERTIFIED/PASS หรือ UNVERIFIED)
  const mutatedMd = signedMd.replace('unresolved — ยังไม่ได้เขียน projection ระดับนี้ (ต้องอ้าง claim ID CLM-* จาก Expert เท่านั้น)', 'เขียนข้อความใหม่แล้ว (อ้าง CLM-1)');
  fs.writeFileSync(contractFile, mutatedMd);
  const renderedStale = await runRender({
    repoRoot: repo,
    deps: realRenderDeps,
    gitOps: fakeGitOps(),
    approvalReport: valReport,
    now: '2026-10-01T00:00:00.000Z',
  });
  assert.equal(renderedStale.ok, true, renderedStale.error);
  assert.equal(renderedStale.manifest.contracts[0].meaning_status, 'STALE');
  assert.equal(renderedStale.manifest.contracts[0].evidence_status, 'STALE');

  // แก้ approval_ref.payload_digest → UNVERIFIED (ห้ามเชื่อ report เดิม)
  const forgedRef = signedMd.replace(certObj.approval_ref.payload_digest, `sha256:${'f'.repeat(64)}`);
  fs.writeFileSync(contractFile, forgedRef);
  const renderedForgedRef = await runRender({
    repoRoot: repo,
    deps: realRenderDeps,
    gitOps: fakeGitOps(),
    approvalReport: valReport,
    now: '2026-10-01T00:00:00.000Z',
  });
  assert.equal(renderedForgedRef.ok, true, renderedForgedRef.error);
  assert.equal(renderedForgedRef.manifest.contracts[0].meaning_status, 'UNVERIFIED');

  // คืนไฟล์ signed แต่แก้ md โดยปลอม digest ให้ยัง match กันเอง (เปลี่ยนท้ายไฟล์นอก Zone 2 → meaning_digest เท่าเดิม แต่ md_sha256 ต่าง → UNVERIFIED)
  const selfConsistentTamper = `${signedMd}\n<!-- tamper -->\n`;
  assert.notEqual(selfConsistentTamper, signedMd);
  fs.writeFileSync(contractFile, selfConsistentTamper);
  const renderedTamper = await runRender({
    repoRoot: repo,
    deps: realRenderDeps,
    gitOps: fakeGitOps(),
    approvalReport: valReport,
    now: '2026-10-01T00:00:00.000Z',
  });
  assert.equal(renderedTamper.ok, true, renderedTamper.error);
  assert.equal(renderedTamper.manifest.contracts[0].meaning_status, 'UNVERIFIED');

  // คืนไฟล์ signed แต่เปลี่ยน contract-policy.yml → approvalPolicyMismatch → UNVERIFIED (ไม่ใช่ CERTIFIED)
  fs.writeFileSync(contractFile, signedMd);
  fs.writeFileSync(
    path.join(repo, 'docs', 'api', 'contract-policy.yml'),
    renderYaml({ ...policyObj, signers: { ...policyObj.signers, zone2: ['U_evil'] } }),
  );
  const renderedPolicySwap = await runRender({
    repoRoot: repo,
    deps: realRenderDeps,
    gitOps: fakeGitOps(),
    approvalReport: valReport,
    now: '2026-10-01T00:00:00.000Z',
  });
  assert.equal(renderedPolicySwap.ok, true, renderedPolicySwap.error);
  assert.equal(renderedPolicySwap.manifest.contracts[0].meaning_status, 'UNVERIFIED');

  // cross-domain ห้าม fallback ข้าม domain: null → admin.example.test ต้องไม่ได้ approval ของ domain: null
  const parsedAdmin = realRenderDeps.parseContractMd(signedMd);
  parsedAdmin.frontmatter.domain = 'admin.example.test';
  const adminEval = evaluateForRender(parsedAdmin, realRenderDeps.meaningDigest, valReport);
  assert.equal(adminEval.meaning.status, 'UNVERIFIED');

  // --out-dir เท่ากับ repo root → ต้อง throw containment error ทันที (ห้าม rename/rm repo!)
  await assert.rejects(
    () => runRender({ repoRoot: repo, outDir: repo, deps: realRenderDeps, gitOps: fakeGitOps() }),
    /subdirectory ภายใน repo/,
  );

  // Round-3 P1 regressions:
  // 1) --out-dir ชี้ docs หรือ docs/api หรือ dir ที่มีไฟล์อื่น → ต้องปฏิเสธทันทีโดยไม่ลบข้อมูลผู้ใช้
  fs.writeFileSync(contractFile, signedMd);
  fs.writeFileSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'), renderYaml(policyObj));
  await assert.rejects(
    () => runRender({ repoRoot: repo, outDir: 'docs', deps: realRenderDeps, gitOps: fakeGitOps() }),
    /ซ้อนทับหรือเป็น parent ของ docs\/api/,
  );
  fs.mkdirSync(path.join(repo, 'user-notes'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'user-notes', 'keep.txt'), 'important');
  await assert.rejects(
    () => runRender({ repoRoot: repo, outDir: 'user-notes', deps: realRenderDeps, gitOps: fakeGitOps() }),
    /ไม่ใช่ผล build ของ api-wiki/,
  );
  assert.equal(fs.readFileSync(path.join(repo, 'user-notes', 'keep.txt'), 'utf8'), 'important');

  // 2) report.valid === false → ห้ามขึ้น CERTIFIED หรือ PASS
  const invalidFlagReport = { ...valReport, valid: false };
  const rInvalidReport = await runRender({ repoRoot: repo, deps: realRenderDeps, gitOps: fakeGitOps(), approvalReport: invalidFlagReport });
  assert.equal(rInvalidReport.manifest.contracts[0].meaning_status, 'UNVERIFIED');
  assert.equal(rInvalidReport.manifest.contracts[0].evidence_status, 'UNVERIFIED');

  // 3) HEAD mismatch (source_revision ใน report ต่างจาก git HEAD หรือขาด source_revision ใน git repo) → UNVERIFIED
  const headMismatchReport = { ...valReport, approval: { ...valReport.approval, source_revision: 'olddeadbeef' } };
  const rHeadMismatch = await runRender({ repoRoot: repo, deps: realRenderDeps, gitOps: fakeGitOps(), approvalReport: headMismatchReport });
  assert.equal(rHeadMismatch.manifest.contracts[0].meaning_status, 'UNVERIFIED');
  const missingHeadReport = { ...valReport, approval: { ...valReport.approval, source_revision: null } };
  const rMissingHead = await runRender({ repoRoot: repo, deps: realRenderDeps, gitOps: fakeGitOps(), approvalReport: missingHeadReport });
  assert.equal(rMissingHead.manifest.contracts[0].meaning_status, 'UNVERIFIED');

  // 4) incomplete report (ขาด md_sha256 / payload_digest) → UNVERIFIED (fail closed)
  const tupleKey = JSON.stringify(['api', null, 'GET /']);
  const incompleteReport = {
    ...valReport,
    approval: {
      ...valReport.approval,
      byEndpoint: {
        [tupleKey]: {
          meaning: { state: 'valid', policyDigestMatch: true },
          evidence: { 'ev-1': { state: 'valid', artifactVerified: true } },
        },
      },
    },
  };
  const rIncomplete = await runRender({ repoRoot: repo, deps: realRenderDeps, gitOps: fakeGitOps(), approvalReport: incompleteReport });
  assert.equal(rIncomplete.manifest.contracts[0].meaning_status, 'UNVERIFIED');
  assert.equal(rIncomplete.manifest.contracts[0].evidence_status, 'UNVERIFIED');

  // 5) ลบ artifact บนดิสก์หลัง validate → render ต้องตรวจซ้ำและได้ evidence UNVERIFIED (ห้าม PASS)
  fs.unlinkSync(path.join(repo, artifactRel));
  const rDeletedArt = await runRender({ repoRoot: repo, deps: realRenderDeps, gitOps: fakeGitOps(), approvalReport: valReport });
  assert.equal(rDeletedArt.manifest.contracts[0].evidence_status, 'UNVERIFIED');

  // 6) ลบ contract-policy.yml หลัง validate → policySnap.digest=null → UNVERIFIED (ไม่ fallback ไป report)
  fs.writeFileSync(path.join(repo, artifactRel), 'ok\n');
  fs.unlinkSync(path.join(repo, 'docs', 'api', 'contract-policy.yml'));
  const rMissingPol = await runRender({ repoRoot: repo, deps: realRenderDeps, gitOps: fakeGitOps(), approvalReport: valReport });
  assert.equal(rMissingPol.manifest.contracts[0].meaning_status, 'UNVERIFIED');

  // 7) CSP meta ใน HTML และ CLI exit 2 เมื่อ --approval-report JSON เสีย
  const pageHtml = fs.readFileSync(path.join(repo, 'build', 'api-wiki', 'endpoints', 'api', contractName('api', 'GET /').replace(/\.md$/, '.html')), 'utf8');
  assert.match(pageHtml, /http-equiv="Content-Security-Policy"/);
  const badJsonPath = path.join(repo, 'bad-report.json');
  fs.writeFileSync(badJsonPath, '{broken');
  const renderCli = path.join(SKILL_DIR, 'scripts', 'render.mjs');
  const badReportRun = spawnSync(process.execPath, [renderCli, '--repo', repo, '--approval-report', badJsonPath], { encoding: 'utf8' });
  assert.equal(badReportRun.status, 2);
});

test('Round-2 security/sanitizer regressions: API_WIKI_TOOLS_DIR lock, inspectSvg, inlineMd, strict-diagrams', (t) => {
  // 1) API_WIKI_TOOLS_DIR ต้องไม่ไหลลง .agents/tools-fallback
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-tools-lock-'));
  const customTools = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-tools-empty-'));
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(customTools, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(repo, '.agents', 'tools-fallback', 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'tools-fallback', 'node_modules', '.bin', 'mmdc'), '#!/bin/sh\nexit 0\n');
  const prevToolsEnv = process.env.API_WIKI_TOOLS_DIR;
  process.env.API_WIKI_TOOLS_DIR = customTools;
  try {
    const resolved = resolveToolsRoot(repo, 'mermaid-cli');
    assert.equal(resolved.id, 'env');
    assert.equal(resolved.source, 'missing');
    assert.equal(resolved.candidates.length, 1);
  } finally {
    if (prevToolsEnv === undefined) delete process.env.API_WIKI_TOOLS_DIR;
    else process.env.API_WIKI_TOOLS_DIR = prevToolsEnv;
  }

  // 2) inspectSvg ป้องกัน XSS vectors (quoted/unquoted on*, css url, external xlink:href, <animate>, <set>, @import) และยังอนุญาต #frag
  assert.ok(!inspectSvg('<svg onload=\'alert(1)\'></svg>').ok);
  assert.ok(!inspectSvg('<svg onload=alert(1)></svg>').ok);
  assert.ok(!inspectSvg('<svg><style>a{fill:url(https://evil.test/x)}</style></svg>').ok);
  assert.ok(!inspectSvg('<svg><style>@import "https://evil.test/x.css"</style></svg>').ok);
  assert.ok(!inspectSvg('<svg><a><animate attributeName="href" values="javascript:alert(1)"/></a></svg>').ok);
  assert.ok(!inspectSvg('<svg><a><set attributeName="href" to="javascript:alert(1)"/></a></svg>').ok);
  assert.ok(!inspectSvg('<svg><use xlink:href="http://evil.test/x.svg"/></svg>').ok);
  assert.ok(!inspectSvg('<svg><a href="data:text/html,hi">x</a></svg>').ok);
  assert.ok(inspectSvg('<svg><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/><use href="#g"/></svg>').ok);

  // 3) inlineMd ไม่ escape HTML ซ้ำในลิงก์และข้อความที่มี &
  const linkHtml = renderMarkdownToHtml('[A & B](https://example.test/p?a=1&b=2)');
  assert.match(linkHtml, /<a href="https:\/\/example\.test\/p\?a=1&amp;b=2">A &amp; B<\/a>/);
  assert.doesNotMatch(linkHtml, /&amp;amp;/);

  // 4) checkStrictDiagrams อนุญาต PHP -> และโหนดวงกลม ((...)) ใน label ของ flowchart แต่ห้าม () เปล่าในเนื้อหา
  const phpFlow = {
    sections: {
      Sequence: '```mermaid\nsequenceDiagram\n  %% @trace {"id":"S-01","claims":["CLM-1"],"db":[]}\n  Client->>API: POST\n```',
      Flow: '```mermaid\nflowchart TD\n  %% @trace {"id":"F-01","claims":["CLM-1"],"db":[]}\n  S((เริ่มงาน)) --> A["$request->input"] --> B[[Subroutine]] --> C{{Decision}}\n```',
    },
  };
  assert.deepEqual(checkStrictDiagrams(phpFlow), { ok: true, errors: [] });

  const parenFlow = {
    sections: {
      Flow: '```mermaid\nflowchart TD\n  %% @trace {"id":"F-01","claims":["CLM-1"],"db":[]}\n  A[Call (foo)] --> B[Done]\n```',
    },
  };
  const parenRes = checkStrictDiagrams(parenFlow);
  assert.equal(parenRes.ok, false);
  assert.ok(parenRes.errors.some((e) => /วงเล็บ/.test(e)), parenRes.errors.join(' | '));
});

test('PR #124 regressions: fail-closed repo tools default, cross-scope PASS blocked, และ supersedes integrity', async (t) => {
  // 1) ค่าเริ่มต้น (ไม่ตั้ง API_WIKI_ALLOW_REPO_TOOLS) ห้ามโหลด .agents/tools จาก repo เป้าหมาย
  const untrustedRepo = makeRepo();
  installFakeTools(untrustedRepo, { ondine: 'ok', location: 'agents' });
  const prevTools = process.env.API_WIKI_TOOLS_DIR;
  const prevAllow = process.env.API_WIKI_ALLOW_REPO_TOOLS;
  delete process.env.API_WIKI_TOOLS_DIR;
  delete process.env.API_WIKI_ALLOW_REPO_TOOLS;
  try {
    const resolved = resolveToolsRoot(untrustedRepo, 'ondine');
    assert.equal(resolved.id, 'bundled', 'default ต้องไม่อ่าน .agents/tools จาก target repo');
  } finally {
    if (prevTools !== undefined) process.env.API_WIKI_TOOLS_DIR = prevTools;
    if (prevAllow !== undefined) process.env.API_WIKI_ALLOW_REPO_TOOLS = prevAllow;
  }

  // 2) cross-scope/environment PASS merge ต้องไม่ผ่าน (ต้องครบใน scope/environment เดียวกัน)
  const cur = {
    source_digest: 'sha256:1',
    meaning_digest: 'sha256:2',
    test_digest: 'sha256:3',
    bruno_digest: null,
    policy_digest: 'sha256:4',
  };
  const mkRec = (id, over = {}) => ({
    id,
    scope: 'ci',
    environment: 'ci',
    case_ids: ['TC-1'],
    verdict: 'pass',
    supersedes: null,
    approval: { state: 'valid' },
    artifactVerified: true,
    ...cur,
    ...over,
  });
  const crossScope = evaluateEvidenceStatus({
    records: [
      mkRec('ev-ci', { scope: 'ci', environment: 'ci', case_ids: ['TC-1'] }),
      mkRec('ev-stg', { scope: 'deployment', environment: 'staging', case_ids: ['TC-2'] }),
    ],
    current: cur,
    requiredCaseIds: ['TC-1', 'TC-2'],
  });
  assert.equal(crossScope.status, 'PENDING');

  const sameScope = evaluateEvidenceStatus({
    records: [
      mkRec('ev-ci-1', { scope: 'ci', environment: 'ci', case_ids: ['TC-1'] }),
      mkRec('ev-ci-2', { scope: 'ci', environment: 'ci', case_ids: ['TC-2'] }),
    ],
    current: cur,
    requiredCaseIds: ['TC-1', 'TC-2'],
  });
  assert.equal(sameScope.status, 'PASS');

  // 3) self/cycle/unverified supersedes ห้ามกลบ FAIL; superseder ที่ผ่านและ valid ต้องล้าง old UNVERIFIED ด้วย
  assert.equal(
    evaluateEvidenceStatus({
      records: [
        mkRec('ev-fail', { verdict: 'fail', supersedes: 'ev-fail' }),
        mkRec('ev-pass', { case_ids: ['TC-1'] }),
      ],
      current: cur,
      requiredCaseIds: ['TC-1'],
    }).status,
    'FAIL',
  );
  assert.equal(
    evaluateEvidenceStatus({
      records: [
        mkRec('ev-1', { verdict: 'fail', supersedes: 'ev-2' }),
        mkRec('ev-2', { verdict: 'fail', supersedes: 'ev-1' }),
        mkRec('ev-3', { case_ids: ['TC-1'] }),
      ],
      current: cur,
      requiredCaseIds: ['TC-1'],
    }).status,
    'FAIL',
  );
  assert.equal(
    evaluateEvidenceStatus({
      records: [
        mkRec('ev-fail', { verdict: 'fail' }),
        mkRec('ev-bad-sup', { supersedes: 'ev-fail', approval: { state: 'approval_unverified' } }),
        mkRec('ev-pass', { case_ids: ['TC-1'] }),
      ],
      current: cur,
      requiredCaseIds: ['TC-1'],
    }).status,
    'FAIL',
  );
  assert.equal(
    evaluateEvidenceStatus({
      records: [
        mkRec('ev-old-unv', { approval: { state: 'approval_unverified' }, artifactVerified: false }),
        mkRec('ev-new', { supersedes: 'ev-old-unv', case_ids: ['TC-1'] }),
      ],
      current: cur,
      requiredCaseIds: ['TC-1'],
    }).status,
    'PASS',
  );

  // 4) cross-scope / cross-env / stale supersedes ต้องห้ามลบ FAIL ของ group อื่นหรือ FAIL ปัจจุบัน
  assert.equal(
    evaluateEvidenceStatus({
      records: [
        mkRec('ev-prod-fail', { scope: 'deployment', environment: 'production', verdict: 'fail' }),
        mkRec('ev-ci-pass', { scope: 'ci', environment: 'ci', supersedes: 'ev-prod-fail', case_ids: ['TC-1'] }),
      ],
      current: cur,
      requiredCaseIds: ['TC-1'],
    }).status,
    'FAIL',
  );
  assert.equal(
    evaluateEvidenceStatus({
      records: [
        mkRec('ev-prod-fail', { scope: 'deployment', environment: 'production', verdict: 'fail' }),
        mkRec('ev-stg-pass', { scope: 'deployment', environment: 'staging', supersedes: 'ev-prod-fail', case_ids: ['TC-1'] }),
      ],
      current: cur,
      requiredCaseIds: ['TC-1'],
    }).status,
    'FAIL',
  );
  assert.equal(
    evaluateEvidenceStatus({
      records: [
        mkRec('ev-cur-fail', { scope: 'ci', environment: 'ci', verdict: 'fail' }),
        mkRec('ev-stale-pass', {
          scope: 'ci',
          environment: 'ci',
          source_digest: 'sha256:old',
          supersedes: 'ev-cur-fail',
          case_ids: ['TC-1'],
        }),
      ],
      current: cur,
      requiredCaseIds: ['TC-1'],
    }).status,
    'FAIL',
  );
});

// ---- helper ------------------------------------------------------------------------

function listFilesRecursive(root) {
  const out = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) out.push(...listFilesRecursive(p));
    else out.push(p);
  }
  return out;
}

function fakeZone2Text() {
  // ต้องตรงกับที่ fakeParseContractMd ตัด zone2 ของ contractMd() — คือทั้ง H1 ถึงก่อน ## Certification
  const body = HEADINGS.slice(0, 16).map((h) => `## ${h}\nเนื้อหา ${h}`).join('\n\n');
  return `# GET / — ทดสอบ\n\n${body}`.trim();
}
