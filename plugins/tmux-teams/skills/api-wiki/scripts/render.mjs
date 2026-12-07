#!/usr/bin/env node
// render.mjs — entrypoint render ของ api-wiki
//
// ตามมติ api-contract-astra-02 (wiki behavior และ provenance) และแผน implement:
//  1. snapshot: อ่าน MD ทั้งหมด + endpoint-map.yml ครั้งเดียว จด sha256 ของ bytes ไว้
//  2. สร้าง output ทั้งชุดใน temp dir (index.html, endpoints/<app>/<name>.html, assets/, manifest.json)
//  3. ก่อนจบ: hash input ใหม่ — เปลี่ยนกลางงาน = fail (exit nonzero) โดยไม่แตะ output เดิม
//  4. สลับ output ทั้งชุดแบบ atomic (rename directory)
//
// ไม่มี backend/analytics/ปุ่มยิง API; HTML ทุกหน้าผูก provenance (md_sha256/blob_oid/revision/dirty)
// parser ของ MD มาจาก api-contract/lib (มาตรฐานเดียว) — render ไม่มี parser ของตัวเอง

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RENDERER_VERSION,
  BODY_HEADINGS,
  computeInventoryDigest,
  evaluateEvidenceStatus,
  evaluateMeaningStatus,
  renderIndexPage,
  renderEndpointPage,
} from '../lib/render-page.mjs';
import {
  extractMermaidSource,
  renderDiagram,
  scopeSvgIds,
  svgDigest,
  mermaidCliAvailable,
  ondineAvailable,
  checkStrictDiagrams,
  extractRequiredCaseIds,
  ENGINE_ONDINE,
  ENGINE_MERMAID,
  MERMAID_FALLBACK_ENV,
  mermaidFallbackEnabled,
  mermaidFallbackNetworkCaveat,
  toolsRoot as toolsRootFor,
  resolveToolsRoot,
  toolsInstallHint,
} from './diagrams.mjs';
import { assertContainedPath, escapesRelative, listContractFiles as listContainedContracts, realpathNearest as resolveRealNearest } from '../../api-contract/lib/repo-config.mjs';
import { computeInputFilesDigest, computeWorktreeDigest, verifyArtifact } from './validate.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.dirname(SCRIPT_DIR);
const DEFAULT_REPO_ROOT = process.cwd();

export const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
export const sha256Bytes = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---- dependency seam: โหลดจาก bundled sibling เท่านั้น (ไม่โหลดโค้ดจาก target repo) ----

// parseContractMd(text) → {
//   frontmatter: object, h1: string,
//   sections: {<heading>: rawMd} (ครบ 18 heading),
//   zone2Text: string,                      // H1 ถึงท้าย Test Cases (สำหรับ meaning digest)
//   certification: object|null,             // structured จากหัวข้อ Certification
//   evidenceRecords: object[],              // structured จากหัวข้อ Evidence
// }
// meaningDigest(zone2Text) → 'sha256:<hex>'
export async function loadDefaultDeps(_repoRoot) {
  const skillDir = path.resolve(SKILL_DIR, '..', 'api-contract');
  if (!fs.existsSync(path.join(skillDir, 'lib', 'contract-schema.mjs'))) {
    throw new Error(`ไม่พบ bundled api-contract skill (shared schema/canonical) ที่ ${skillDir}`);
  }
  const toUrl = (p) => new URL(`file://${p.split(path.sep).map(encodeURIComponent).join('/')}`).href;
  const schema = await import(toUrl(path.join(skillDir, 'lib', 'contract-schema.mjs')));
  const canonical = await import(toUrl(path.join(skillDir, 'lib', 'canonical.mjs')));
  return {
    skillSource: { verifier: 'bundled', extractor: 'bundled' },
    // parseContract คืน sections เป็น Map — normalize เป็น plain object + parse certification/evidence จริง
    parseContractMd: (text) => {
      const parsed = schema.parseContract(text);
      const certParsed = schema.parseCertification(parsed.certificationText);
      const certification = certParsed.state === 'present' ? certParsed.value : null;
      const evidenceRecords = schema.parseEvidence(parsed.sections.get('Evidence') ?? '');
      return {
        ...parsed,
        sections: Object.fromEntries(parsed.sections),
        certification,
        evidenceRecords,
      };
    },
    meaningDigest: canonical.meaningDigest,
    policyDigest: canonical.policyDigest,
    parseYaml: schema.parseYaml,
  };
}

// ---- git provenance ---------------------------------------------------------

function runGit(repoRoot, args) {
  const res = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  return res.stdout.trim();
}

export function defaultGitOps(repoRoot) {
  return {
    headRevision: () => runGit(repoRoot, ['rev-parse', 'HEAD']),
    isDirty: () => {
      const res = spawnSync('git', ['-C', repoRoot, 'status', '--porcelain=v1'], { encoding: 'utf8' });
      if (res.status !== 0) return null;
      return res.stdout.trim().length > 0;
    },
    worktreeDigest: (opts = {}) => computeWorktreeDigest(repoRoot, opts),
    blobOid: (relPath) => runGit(repoRoot, ['hash-object', relPath]),
  };
}

// ---- snapshot ---------------------------------------------------------------

function isSameOrParentPath(parentReal, childReal) {
  const rel = path.relative(parentReal, childReal);
  return rel === '' || !escapesRelative(rel);
}

function resolveContractsDir(repoRoot, contractsDirOpt) {
  const candidate = contractsDirOpt
    ? path.resolve(repoRoot, contractsDirOpt)
    : path.join(repoRoot, 'docs', 'api', 'contracts');
  return assertContainedPath(repoRoot, candidate, '--contracts-dir');
}

function assertSafeOutDir(repoRoot, outDir, contractsDirOpt = null) {
  const absTarget = assertContainedPath(repoRoot, outDir, '--out-dir');
  const realRepo = resolveRealNearest(repoRoot);
  const realTarget = resolveRealNearest(absTarget);
  const realGit = resolveRealNearest(path.join(repoRoot, '.git'));
  const realDocsApi = resolveRealNearest(path.join(repoRoot, 'docs', 'api'));
  const realContracts = resolveRealNearest(resolveContractsDir(repoRoot, contractsDirOpt));
  const rel = path.relative(realRepo, realTarget).split(path.sep).join('/');
  if (!rel || rel === '' || rel === '.') {
    throw new Error('--out-dir ต้องเป็น subdirectory ภายใน repo (ไม่สามารถใช้ repo root โดยตรงได้)');
  }
  if (isSameOrParentPath(realGit, realTarget)) {
    throw new Error('--out-dir ต้องไม่อยู่ภายใต้ .git');
  }
  if (
    isSameOrParentPath(realTarget, realDocsApi) ||
    isSameOrParentPath(realTarget, realContracts) ||
    isSameOrParentPath(realContracts, realTarget)
  ) {
    throw new Error('--out-dir ต้องไม่ซ้อนทับหรือเป็น parent ของ docs/api หรือ contracts dir');
  }
  if (fs.existsSync(absTarget)) {
    const st = fs.lstatSync(absTarget);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('--out-dir ต้องเป็นโฟลเดอร์จริง (ไม่ใช่ symlink หรือไฟล์)');
    }
    const entries = fs.readdirSync(absTarget);
    if (entries.length > 0) {
      const manifestPath = path.join(absTarget, 'manifest.json');
      let isWikiOut = false;
      if (fs.existsSync(manifestPath) && !fs.lstatSync(manifestPath).isSymbolicLink() && fs.lstatSync(manifestPath).isFile()) {
        try {
          const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          isWikiOut = typeof m?.renderer_version === 'string' && m.renderer_version.startsWith('api-wiki-render-');
        } catch {
          isWikiOut = false;
        }
      }
      if (!isWikiOut) {
        throw new Error('--out-dir มีไฟล์อื่นที่ไม่ใช่ผล build ของ api-wiki อยู่ — ปฏิเสธการเขียนทับเพื่อกันข้อมูลสูญหาย');
      }
    }
  }
  return absTarget;
}

function endpointKey(appId, domain, endpoint) {
  return JSON.stringify([appId ?? '', domain === undefined ? null : domain, endpoint ?? '']);
}

function readPolicySnapshot(repoRoot, deps) {
  const policyPath = assertContainedPath(repoRoot, path.join(repoRoot, 'docs', 'api', 'contract-policy.yml'), 'contract-policy.yml');
  let st;
  try {
    st = fs.lstatSync(policyPath);
  } catch {
    return { bytesSha: null, digest: null };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('contract-policy.yml ต้องเป็น regular file ภายใน repo (ไม่ใช่ symlink)');
  }
  const bytes = fs.readFileSync(policyPath);
  const bytesSha = sha256Bytes(bytes);
  let digest = null;
  if (typeof deps?.parseYaml === 'function' && typeof deps?.policyDigest === 'function') {
    const parsed = deps.parseYaml(bytes.toString('utf8')) || {};
    digest = deps.policyDigest(parsed);
  }
  return { bytesSha, digest };
}

function readSnapshot(repoRoot, contractsDirOpt) {
  resolveContractsDir(repoRoot, contractsDirOpt);
  const files = listContainedContracts(repoRoot, contractsDirOpt);
  const snapshot = files.map((f) => {
    const bytes = fs.readFileSync(f.abs);
    return { rel: f.rel, abs: f.abs, bytes, sha256: sha256Bytes(bytes) };
  });
  return snapshot;
}

function hashSnapshot(repoRoot, previous, contractsDirOpt) {
  // อ่านใหม่ตามรายการเดิม + ตรวจว่าไม่มีไฟล์เพิ่ม/หายระหว่างทำงาน
  resolveContractsDir(repoRoot, contractsDirOpt);
  const now = listContainedContracts(repoRoot, contractsDirOpt).map((f) => f.rel);
  const before = previous.map((s) => s.rel);
  if (JSON.stringify(now) !== JSON.stringify(before)) {
    return { unchanged: false, reason: 'ชุดไฟล์ contract เปลี่ยนระหว่าง render' };
  }
  for (const s of previous) {
    let bytes;
    try {
      bytes = fs.readFileSync(s.abs);
    } catch {
      return { unchanged: false, reason: `อ่านกลับ ${s.rel} ไม่ได้` };
    }
    if (sha256Bytes(bytes) !== s.sha256) {
      return { unchanged: false, reason: `input เปลี่ยนกลางงาน: ${s.rel}` };
    }
  }
  return { unchanged: true };
}

// ---- assets ------------------------------------------------------------------

export const STYLE_CSS = `
/* api-wiki static style — สีเป็นการแสดงผลตามตารางมติ ไม่ใช่ตรรกะ gate */
/* ธีมมืด: ต้องประกาศ color-scheme + พื้นหลังเอง ไม่งั้นเบราว์เซอร์จะเปลี่ยน canvas
   เป็นสีดำเองแต่ตัวหนัสยังเป็นสีเข้ม ทำให้อ่านไม่ออก (เจอจริง 2026-10-01 จากผู้ใช้) */
:root {
  color-scheme: light dark;
  --red: #b3261e; --red-bg: #fce8e6;
  --yellow: #8a6100; --yellow-bg: #fef7e0;
  --green: #146c2e; --green-bg: #e6f4ea;
  --gray: #5f6368; --gray-bg: #f1f3f4;
  --ink: #1f1f1f; --line: #dadce0;
  --bg: #ffffff; --bg-alt: #f8f9fa; --link: #0b57d0; --code-bg: #f1f3f4; --code-ink: #0b3d91;
  /* ธีมภาพ diagram (ondine) — SVG ของ ondine อ่านค่าชุดนี้ผ่าน var() ในตัวมันเอง
     (--_bg:var(--ondine-bg) --_fg:var(--ondine-fg) ...) ค่าทั้งหมดผูกกับพาเลตต์
     ของหน้าเว็บ เพื่อให้ภาพเปลี่ยนสีตามธีมได้โดยไม่ต้องมีกล่องขาวเจาะกลางหน้ามืด */
  --ondine-bg: var(--bg);
  --ondine-fg: var(--ink);
  --ondine-muted: var(--gray);
  --ondine-line: var(--gray);
  --ondine-surface: var(--gray-bg);
  --ondine-surface-alt: var(--bg-alt);
  --ondine-border: var(--line);
  --ondine-accent: var(--link);
  --ondine-stroke: 2px;
  --ondine-radius: 6px;
  --ondine-font: "Noto Sans Thai", "IBM Plex Sans Thai", "Sarabun", -apple-system, "Segoe UI", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --red: #f2b8b5; --red-bg: #3b1f1d;
    --yellow: #f5c97a; --yellow-bg: #3a2f14;
    --green: #8ddba4; --green-bg: #14301f;
    --gray: #a8b0b8; --gray-bg: #2a2d31;
    --ink: #e6e6e6; --line: #3c4043;
    --bg: #14161a; --bg-alt: #1b1e23; --link: #8ab4f8; --code-bg: #23272c; --code-ink: #a8c7fa;
    /* ธีมมืด — ประกาศชุดเดียวกับธีมสว่าง (ค่าผูกกับ --bg/--ink/... ของธีมมืดข้างบน)
       ภาพ ondine จึงพื้นเข้ากับหน้าเว็บโดยไม่ต้องบังคับพื้นขาว */
    --ondine-bg: var(--bg);
    --ondine-fg: var(--ink);
    --ondine-muted: var(--gray);
    --ondine-line: var(--gray);
    --ondine-surface: var(--gray-bg);
    --ondine-surface-alt: var(--bg-alt);
    --ondine-border: var(--line);
    --ondine-accent: var(--link);
    --ondine-stroke: 2px;
    --ondine-radius: 6px;
    --ondine-font: "Noto Sans Thai", "IBM Plex Sans Thai", "Sarabun", -apple-system, "Segoe UI", sans-serif;
  }
}
* { box-sizing: border-box; }
html { background: var(--bg); }
body { margin: 0; background: var(--bg); color: var(--ink);
  font-family: -apple-system, "Segoe UI", "Noto Sans Thai", sans-serif; line-height: 1.75; }
/* จำกัดความกว้างบรรทัดอ่าน: บรรทัด Thai/โค้ดที่ยาวมากทำให้สายตาไล่ยากและล้นจอแคบ */
.page-header, .contract-body, .provenance { max-width: 68rem; margin-inline: auto; }
.page-header { padding: 1rem 1.5rem; border-bottom: 1px solid var(--line); }
main { padding: 0 1.5rem 2rem; }
h1 { font-size: 1.4rem; margin: 0.4rem 0 0.8rem; overflow-wrap: anywhere; }
h2 { font-size: 1.1rem; margin-top: 1.6rem; }
a { color: var(--link); }
/* ลิงก์ endpoint ในตาราง: ข้อความยาวและเยอะ สีน้ำเงินบนพื้นเข้มอ่านยากมาก
   และการขีดเส้นใต้ทั้งหมดทำให้ตารางเต็มไปด้วยเส้น — ใช้สีเข้มและเอาเส้นออก */
.endpoint-table a, table a { color: var(--link); text-decoration: none; font-weight: 600; }
.endpoint-table a:hover, table a:hover { text-decoration: underline; }
.endpoint-table td:first-child, .endpoint-table td:nth-child(2) { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88rem; }
.endpoint-table { width: 100%; border-collapse: collapse; }
.endpoint-table th { background: var(--gray-bg); text-align: left; position: sticky; top: 0; }
.endpoint-table th, .endpoint-table td { border: 1px solid var(--line); padding: 0.4rem 0.6rem; }
/* นับแถวข้อมูลเท่านั้น: tbody tr ไม่รวมแถวหัวตาราง — ถ้าใช้ tr:nth-child ตัวนับจะรวม
   <thead> ทำให้แถวสลับสีเหมือนกันหมด (เคยเห็นจริง 2026-09-30) */
.endpoint-table tbody tr:nth-child(even) td { background: var(--bg-alt); }
.endpoint-table thead th { z-index: 1; }
.unresolved-table { width: 100%; border-collapse: collapse; }
.unresolved-table th, .unresolved-table td { border: 1px solid var(--line); padding: 0.4rem 0.6rem; text-align: left; }
.unresolved-table thead th { background: var(--gray-bg); position: sticky; top: 0; }
/* ตาราง DB: ชื่อไฟล์ยาวมาก (service/application/models/...) ต้องตัดบรรทัดให้อ่านได้
   ไม่ใช่ปล่อยให้ล้นคอลัมน์จนชนกัน — เคยเห็นจริง 2026-10-01 */
.db-table { width: 100%; border-collapse: collapse; margin: 0.6rem 0 1.2rem; }
.db-table caption { text-align: left; font-weight: 600; padding-bottom: 0.35rem; color: var(--gray); }
.db-table th, .db-table td { border: 1px solid var(--line); padding: 0.4rem 0.55rem; text-align: left; vertical-align: top; font-size: 0.9rem; }
.db-table thead th { background: var(--gray-bg); position: sticky; top: 0; z-index: 1; }
.db-table code { word-break: break-all; white-space: normal; }
.db-table td:first-child { white-space: nowrap; }
/* ตาราง DB 7 คอลัมน์และคอลัมน์ ID ห้ามตัดบรรทัด → ความกว้างขั้นต่ำของตารางสูงกว่าจอแคบ
   ที่ viewport 390px ตารางกว้างกว่าจอ ~156px แล้วดันล้นออกนอกกรอบหน้า (วัดจริง 2026-10-30)
   วิธีแก้เหมือน .diagram-figure: ห่อตารางด้วย div เลื่อนแนวนอน — ตารางคงขนาดจริง
   ผู้อ่านเลื่อนดูเอง ไม่ต้องบีบฟอนต์จนอ่านไม่ออก */
.db-table-wrap { overflow-x: auto; }
.db-resolution { display: inline-block; border-radius: 6px; padding: 0.1rem 0.45rem; font-weight: 600; font-size: 0.85rem; }
.db-scope { color: var(--gray); margin: 0.3rem 0; }
.db-unresolved { color: var(--yellow); font-weight: 600; }
.diagram { margin: 0.6rem 0 1.2rem; }
/* ภาพกว้างเกินกรอบ → ให้กรอบเลื่อนแนวนอนได้ (ดูรายละเอียดข้างล่างของกฎ svg) */
.diagram-figure { margin: 0 0 0.6rem; overflow-x: auto; }
/* mermaid ให้ width/height เป็นพิกเซลและ viewBox คนละเรื่องกัน — ต้องบังคับให้ย่อตาม
   container ไม่งั้นภาพ sequence (กว้าง ~2900px) จะล้นจอและเบราว์เซอร์ย่อจนอ่านไม่ออก
   (เกิดจริง 2026-10-01 — flowchart pilot ออกมาเป็นหมีดดำทับข้อความ)
   วิธีแก้ที่ถูกคือเปลี่ยน width/height เป็น 100% แล้วให้ viewBox คุมอัตราส่วน

   แต่ "ย่อให้พอดีกรอบ" ทำให้อ่านไม่ออกเมื่อกรอบแคบ (วัดจริง 2026-10-21 — T5):
   ที่ viewport 390px ภาพ sequence ถูกย่อจาก 1583px เหลือ 342px (สเกล 0.22) ทำให้
   ตัวอักษรเหลือ ~3px และภาพ flowchart เหลือ ~8px — อ่านไม่ออกจริง
   วิธีแก้: ให้ภาพมี "ความกว้างขั้นต่ำ" = ขนาดจริงของ SVG (min-content = intrinsic size)
   แล้วให้ .diagram-figure เลื่อนแนวนอนได้ — ภาพไม่เล็กกว่าของจริง (ข้อความอ่านออกทุกจอ)
   และไม่ถูกบังคับให้ใหญ่เกินจริง (กรอบกว้างกว่าภาพยังขยายเต็มกรอบเหมือนเดิม)
   min-width ชนะ max-width ตามสเปก CSS — วัดยืนยันแล้วในเบราว์เซอร์ */
.diagram-figure svg { display: block; width: 100% !important; height: auto !important;
  max-width: 100%; min-width: min-content;
  border: 1px solid var(--line); border-radius: 8px; padding: 0.5rem; }
/* คำบรรยายใต้ภาพต้องอยู่กับที่ ตอนเลื่อนภาพแนวนอน (sticky ภายในกรอบเลื่อน) */
.diagram-figure figcaption { position: sticky; left: 0; }
.diagram-figure svg text { font-family: inherit; }
/* ห้ามบังคับ fill ของ node/label ใน SVG — mermaid วาดพื้นกล่องเป็น path แยกจากข้อความ
   การใส่ .label { fill: ... } จะทับพื้นกล่องเป็นสีดำแล้วข้อความหาย (เกิดจริง 2026-10-01)
   ใช้ themeVariables ตอน build แทนการ override ที่ CSS */
/* ห้ามบังคับ fill ของ text ใน SVG — mermaid เลือกสีตามพื้น actor/node ของมันเอง
   การบังคับสีเข้มทำให้ข้อความบนพื้นอ่อนกลืนหาย (เกิดจริง 2026-10-01 ใน sequence diagram
   ของ api GET /certificates/{number} — actor มีพื้นอ่อนแต่ข้อความกลายเป็นสีเข้ม)
   ใช้สีของ mermaid เท่านั้น อย่า override */
.diagram-figure figcaption { font-size: 0.85rem; color: var(--gray); padding-top: 0.35rem; }
.diagram-missing { color: var(--yellow); font-weight: 600; }
.diagram-source summary { cursor: pointer; font-size: 0.88rem; color: var(--gray); }
.diagram-source pre { margin-top: 0.4rem; }
/* พื้นของภาพ — แยกตาม engine เพราะสองเครื่องมือวาดพื้นไม่เหมือนกัน
   1) mermaid วาดพื้นโปร่งใส (background: transparent) และข้อความเป็นสีเข้ม —
      ถ้าปล่อยให้พื้นหน้าเว็บโผล่ผ่านมา ข้อความสีเข้มจะกลืนกับธีมมืด (เกิดจริง 2026-10-01)
      ภาพ mermaid จึงต้องอยู่บนพื้นสีอ่อนคงที่เสมอ ไม่ว่าหน้าเว็บจะเป็นธีมไหน
   2) ondine ประกาศ CSS custom properties ไว้ในตัว SVG (--ondine-bg/--ondine-fg/...)
      → ใช้พื้นตามธีมของหน้าเว็บได้ ไม่ต้องมีกล่องขาวเจาะกลางหน้ามืด
   ตัวแยกคือ class ของ SVG — SVG ของ ondine มี class="ondine ondine-<kind>" อยู่แล้ว

   !important จำเป็น: mermaid เขียน style="background-color: transparent" ไว้ **ในตัว SVG**
   (inline style) ซึ่งชนะกฎใน stylesheet ปกติ → กฎนี้จึงไม่เคยมีผลจริง และภาพ sequence
   ของ mermaid กลืนหายบนธีมมืด (วัดจริง 2026-10-21 — T5: ข้อความใน sequence มองไม่เห็น
   บนพื้นเข้ม เหลือแต่กรอบของ actor) — !important ใน stylesheet ชนะ inline style ที่ไม่มี
   !important ตามข้อกำหนด CSS */
.diagram-figure { background: var(--bg); }
.diagram-figure svg:not(.ondine) { background: #ffffff !important; }
.diagram-figure svg.ondine { background: var(--ondine-bg); }
.crumb { font-size: 0.85rem; color: var(--gray); margin: 0; }
.app-id { font-family: ui-monospace, monospace; }
.status-boxes { display: flex; gap: 0.75rem; flex-wrap: wrap; margin: 0.6rem 0; }
.status-box { border: 1px solid var(--line); border-radius: 8px; padding: 0.45rem 0.8rem; min-width: 14rem; }
.status-box small { display: block; color: var(--gray); }
.status-label { display: block; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--gray); }
.status-value { font-weight: 600; }
.st-red { background: var(--red-bg); color: var(--red); border-color: var(--red); }
.st-yellow { background: var(--yellow-bg); color: var(--yellow); border-color: var(--yellow); }
.st-green { background: var(--green-bg); color: var(--green); border-color: var(--green); }
.st-gray { background: var(--gray-bg); color: var(--gray); border-color: var(--gray); }
.inventory-badge { display: inline-block; border-radius: 8px; padding: 0.4rem 0.8rem; font-weight: 600; }
.static-only-note { color: var(--red); font-weight: 600; }
.eli-selector { display: flex; gap: 0.4rem; margin: 0.8rem 0 0.3rem; }
.eli-btn { border: 1px solid var(--line); background: #fff; border-radius: 999px; padding: 0.25rem 0.9rem; cursor: pointer; }
.eli-btn[aria-pressed="true"] { background: var(--ink); color: #fff; }
.eli-cert-note { color: var(--green); font-weight: 600; margin: 0.3rem 0; }
.contract-section { border-top: 1px dashed var(--line); padding-top: 0.4rem; }
.contract-section pre { background: var(--gray-bg); padding: 0.6rem; border-radius: 6px; overflow-x: auto; }
.contract-section pre code { overflow-wrap: normal; }
/* claim ID เป็นสมอของความหมายที่รับรองแล้ว — ต้องมองเห็นได้ทันที ไม่ใช่ตัวเล็กจมหายไปกับเนื้อความ */
.contract-body code { color: var(--code-ink); background: var(--code-bg); border-color: var(--line); }
.contract-body code, .contract-body p, .contract-body li { overflow-wrap: anywhere; }
.contract-body h2 { scroll-margin-top: 1rem; }
.contract-body h2:first-of-type { border-top: none; }
.contract-section:first-of-type { border-top: none; padding-top: 0; }
table { border-collapse: collapse; width: 100%; margin: 0.6rem 0 1.2rem; }
th, td { border: 1px solid var(--line); padding: 0.35rem 0.6rem; text-align: left; font-size: 0.92rem; }
thead th { background: var(--gray-bg); }
.counts { list-style: none; padding-left: 0; display: flex; gap: 1.4rem; flex-wrap: wrap; }
.provenance { border-top: 2px solid var(--ink); margin-top: 2rem; padding: 0.8rem 1.5rem 2rem; font-size: 0.88rem; }
.provenance-list { display: grid; grid-template-columns: max-content 1fr; gap: 0.15rem 1rem; }
.provenance-list dt { color: var(--gray); font-family: ui-monospace, monospace; }
.provenance-list dd { margin: 0; font-family: ui-monospace, monospace; word-break: break-all; }
.snapshot-note { color: var(--gray); }
/* สี่ระดับ ELI: ซ่อนเฉพาะเมื่อ JS เปิด (ปิด JS อ่านครบทั้งสี่ตามมติ 25) */
.eli-js .eli-section { display: none; }
.eli-js .eli-section.eli-active { display: block; }
/* inline markdown: code/strong ไม่มีกฎเดิม ทำให้อ่านยากและ backtick โผล่เป็นตัวอักษร
   (renderer เริ่มแปลง ** และ backtick เมื่อ 2026-09-30 — ห้ามใส่ backtick ในคอมเมนต์บรรทัดนี้
   เพราะ STYLE_CSS เป็น template literal) */
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88em;
       background: var(--code-bg); color: var(--code-ink); border: 1px solid #e3e5e8; border-radius: 4px; padding: 0.1em 0.35em;
       word-break: break-word; }
pre code { background: none; border: none; padding: 0; }
pre { background: var(--bg-alt); border: 1px solid var(--line); }
strong { font-weight: 650; }
.contract-body h2 { display: flex; align-items: baseline; gap: 0.6rem; margin-top: 1.9rem; }
.contract-body h2::before { content: ""; width: 3px; align-self: stretch; background: var(--line); border-radius: 2px; }
.contract-section h2:first-child { margin-top: 0.4rem; }
ul, ol { margin: 0.4rem 0 0.8rem; padding-left: 1.4rem; }
li { margin: 0.25rem 0; }
.eli-cert-note { background: var(--green-bg); border-left: 3px solid var(--green); padding: 0.5rem 0.8rem; border-radius: 4px; }
.status-boxes { margin: 0.9rem 0; }
.status-box { min-width: 15rem; }
`;

export const WIKI_JS = `
// wiki.js ของ api-wiki — ทำหน้าที่เดียว: ELI selector สี่ระดับ (มติ 25)
// ห้ามขยายเป็น logic อื่น (ไม่มี fetch/probe/theme/สถานะจาก JS)
(function () {
  'use strict';
  document.documentElement.classList.add('eli-js');
  var buttons = Array.prototype.slice.call(document.querySelectorAll('.eli-btn'));
  var sections = Array.prototype.slice.call(document.querySelectorAll('.eli-section'));
  function select(level) {
    buttons.forEach(function (b) {
      b.setAttribute('aria-pressed', b.dataset.eli === level ? 'true' : 'false');
    });
    sections.forEach(function (s) {
      s.classList.toggle('eli-active', s.dataset.eliSection === level);
    });
  }
  buttons.forEach(function (b) {
    b.addEventListener('click', function () { select(b.dataset.eli); });
  });
  var group = document.querySelector('.eli-selector');
  if (group) {
    group.addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      var idx = 0;
      buttons.forEach(function (b, i) { if (b.getAttribute('aria-pressed') === 'true') idx = i; });
      var dir = ev.key === 'ArrowRight' ? 1 : -1;
      var next = buttons[(idx + dir + buttons.length) % buttons.length];
      select(next.dataset.eli);
      next.focus();
    });
  }
  var active = buttons.filter(function (b) { return b.getAttribute('aria-pressed') === 'true'; })[0];
  select(active ? active.dataset.eli : (buttons[0] ? buttons[0].dataset.eli : 'ELI10'));
})();
`;

// ---- endpoint-map.yml (อ่านเฉพาะ unresolved_candidates สำหรับ index) -----------

// dep.parseYaml มาจาก contract-schema ของ api-contract (มาตรฐานเดียว)
// คืน {entries, unresolved_candidates}
export function readEndpointMap(repoRoot, deps) {
  const mapPath = assertContainedPath(repoRoot, path.join(repoRoot, 'docs', 'api', 'endpoint-map.yml'), 'endpoint-map.yml');
  let st;
  try {
    st = fs.lstatSync(mapPath);
  } catch {
    return { entries: [], unresolved_candidates: [] };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('endpoint-map.yml ต้องเป็น regular file ภายใน repo (ไม่ใช่ symlink)');
  }
  if (typeof deps.parseYaml !== 'function') {
    throw new Error('ต้องมี deps.parseYaml (จาก contract-schema ของ api-contract)');
  }
  const parsed = deps.parseYaml(fs.readFileSync(mapPath, 'utf8')) || {};
  return {
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    unresolved_candidates: Array.isArray(parsed.unresolved_candidates) ? parsed.unresolved_candidates : [],
  };
}

// ---- สถานะที่ render คำนวณเองได้ (ไม่ใช่งานของ validate เท่านั้น) ---------------

// render แบบ standalone ไม่ยิง network: certification ที่ไม่ได้แนบผลตรวจล่าสุดมาด้วย
// จะแสดง UNVERIFIED — ห้ามแสดง CERTIFIED/PASS โดยไม่ตรวจ approval ใหม่ (มติ 14)
// approvalReport (ผลจาก validate.mjs): {
//   verified_at, byEndpoint: { "<app_id> <endpoint>": {
//     meaning: { state: 'valid'|'invalid_approval'|'approval_unverified', reason?, policyDigestMatch },
//     evidence: { <recordId>: { state, artifactVerified } } } } }
export function evaluateForRender(parsed, meaningDigestFn, approvalReport, opts = {}) {
  const fm = parsed.frontmatter || {};
  const cert = parsed.certification || null;
  const hasApprovalReport = approvalReport != null;
  const approvalReportInvalid = Boolean(hasApprovalReport && approvalReport.valid !== true);
  const approvalHeadMismatch = Boolean(opts.approvalHeadMismatch);
  const approvalWorktreeMismatch = Boolean(opts.approvalWorktreeMismatch);
  const byEndpoint = approvalReport?.approval?.byEndpoint ?? approvalReport?.byEndpoint ?? null;
  const key = endpointKey(fm.app_id, fm.domain ?? null, fm.endpoint);
  const approvalCheck = byEndpoint?.[key] ?? null;
  const currentMeaning = meaningDigestFn(parsed.zone2Text);
  const currentPolicyDigest = opts.currentPolicyDigest ?? null;
  const approvalPolicyMismatch = Boolean(opts.approvalPolicyMismatch);
  const mdSha256 = opts.mdSha256 ?? null;
  const reportMdSha256 = approvalCheck?.md_sha256 ?? null;
  const mdChangedAfterValidate = Boolean(mdSha256 != null && (reportMdSha256 == null || mdSha256 !== reportMdSha256));

  let certification = null;
  if (cert) {
    const digestMatch = {
      source: cert.certified_against ? cert.certified_against === fm.source_digest : null,
      meaning: cert.meaning_digest ? cert.meaning_digest === currentMeaning : null,
      policy:
        currentPolicyDigest != null && cert.policy_digest != null
          ? cert.policy_digest === currentPolicyDigest
          : (approvalPolicyMismatch ? false : (approvalCheck?.meaning?.policyDigestMatch ?? null)),
    };
    const meaningIsStale = digestMatch.source === false || digestMatch.meaning === false || digestMatch.policy === false;
    const reportPayloadDigest = approvalCheck?.meaning?.payload_digest;
    const payloadMismatch =
      reportPayloadDigest == null || (cert.approval_ref?.payload_digest ?? null) !== reportPayloadDigest;

    let approval;
    if (approvalCheck?.meaning?.state === 'valid') {
      if (approvalReportInvalid) {
        approval = {
          state: 'approval_unverified',
          reason: 'approvalReport.valid ไม่ใช่ true — validate ยังไม่ผ่าน จึงไม่ออกสถานะ CERTIFIED',
        };
      } else if (approvalHeadMismatch) {
        approval = {
          state: 'approval_unverified',
          reason: 'source_revision ของ approvalReport ไม่ตรง git HEAD ปัจจุบัน — ต้อง validate ใหม่',
        };
      } else if (approvalWorktreeMismatch) {
        approval = {
          state: 'approval_unverified',
          reason: 'worktree ของ repo เปลี่ยนหลังจาก validate — ต้อง validate ใหม่',
        };
      } else if (approvalPolicyMismatch) {
        approval = {
          state: 'approval_unverified',
          reason: 'approvalReport ไม่ตรงกับ contract-policy.yml ปัจจุบัน (หรือ policy file หายไป)',
        };
      } else if (payloadMismatch) {
        approval = {
          state: 'approval_unverified',
          reason: 'approval_ref.payload_digest ของ certification ขาดหรือไม่ตรงผล validate',
        };
      } else if (mdChangedAfterValidate && !meaningIsStale) {
        approval = {
          state: 'approval_unverified',
          reason: 'ไฟล์ contract เปลี่ยน (หรือขาด md_sha256) หลัง validate — ต้อง validate ใหม่ก่อนแสดง CERTIFIED',
        };
      } else {
        approval = { state: 'valid' };
      }
    } else {
      approval = {
        state: approvalCheck?.meaning?.state === 'invalid_approval' ? 'invalid_approval' : 'approval_unverified',
        reason:
          approvalCheck?.meaning?.reason ||
          'render แบบ standalone ไม่ได้ตรวจ approval จาก GitHub — รัน validate.mjs ก่อนแล้วส่ง --approval-report',
      };
    }

    certification = {
      approval,
      digestMatch,
    };
  }
  const meaning = evaluateMeaningStatus({
    schemaValid: true,
    extractionState: fm.extraction?.state,
    certification,
  });
  const requiredCaseIds = Array.isArray(parsed.requiredCaseIds)
    ? parsed.requiredCaseIds
    : extractRequiredCaseIds(parsed.sections?.['Test Cases']);
  const evidence = evaluateEvidenceStatus({
    records: (parsed.evidenceRecords || []).map((r) => {
      const check = approvalCheck?.evidence?.[r.id];
      const payloadMismatch =
        check?.payload_digest == null || (r.approval_ref?.payload_digest ?? null) !== check.payload_digest;
      const effectivePolicyDigest =
        r.policy_digest ?? check?.policy_digest ?? (check?.policyDigestMatch === false ? '__stale_mismatch__' : null);
      const evidencePolicyStale = check?.policyDigestMatch === false;
      const recordCurrent =
        (fm.source_digest == null || r.source_digest === fm.source_digest) &&
        (currentMeaning == null || r.meaning_digest === currentMeaning) &&
        (!evidencePolicyStale && (currentPolicyDigest == null || effectivePolicyDigest == null || effectivePolicyDigest === currentPolicyDigest)) &&
        (fm.test_digest == null || r.test_digest === fm.test_digest) &&
        (fm.bruno_digest == null || r.bruno_digest === fm.bruno_digest);
      let state =
        check?.state === 'valid'
          ? 'valid'
          : check?.state === 'invalid_approval'
            ? 'invalid_approval'
            : 'approval_unverified';
      if (
        state === 'valid' &&
        (approvalReportInvalid || approvalHeadMismatch || approvalWorktreeMismatch || approvalPolicyMismatch || payloadMismatch || (mdChangedAfterValidate && recordCurrent))
      ) {
        state = 'approval_unverified';
      }
      const artifactStillValid = opts.repoRoot ? verifyArtifact(r, opts.repoRoot) : true;
      return {
        id: r.id,
        case_ids: r.case_ids || [],
        scope: r.scope ?? null,
        environment: r.environment ?? null,
        verdict: r.verdict,
        supersedes: r.supersedes ?? null,
        approval: { state },
        artifactVerified: check?.artifactVerified === true && artifactStillValid,
        source_digest: r.source_digest,
        meaning_digest: r.meaning_digest,
        test_digest: r.test_digest,
        bruno_digest: r.bruno_digest,
        ...(effectivePolicyDigest ? { policy_digest: effectivePolicyDigest } : {}),
      };
    }),
    current: {
      source_digest: fm.source_digest,
      meaning_digest: currentMeaning,
      test_digest: fm.test_digest,
      bruno_digest: fm.bruno_digest,
      ...(currentPolicyDigest ? { policy_digest: currentPolicyDigest } : {}),
    },
    requiredCaseIds,
  });
  return { meaning, evidence };
}

// ---- main render ---------------------------------------------------------------

export async function runRender(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const deps = options.deps || (await loadDefaultDeps(repoRoot));
  const gitOps = options.gitOps || defaultGitOps(repoRoot);
  const rawOutDir = options.outDir ? path.resolve(repoRoot, options.outDir) : path.join(repoRoot, 'build', 'api-wiki');
  const outDir = assertSafeOutDir(repoRoot, rawOutDir, options.contractsDir || null);
  const strictDiagrams = Boolean(options.strictDiagrams);
  const builtAt = options.now ? new Date(options.now).toISOString() : new Date().toISOString();

  // 1) snapshot ครั้งเดียว
  const contractsDirResolved = resolveContractsDir(repoRoot, options.contractsDir);
  const relContractsBase = path.relative(path.resolve(repoRoot), contractsDirResolved).split(path.sep).join('/') || 'docs/api/contracts';
  const snapshot = readSnapshot(repoRoot, options.contractsDir);
  const endpointMap = readEndpointMap(repoRoot, deps);
  const mapSnapshotSha = endpointMapSha(repoRoot);
  const policySnap = readPolicySnapshot(repoRoot, deps);
  const headRevSnapshot = gitOps.headRevision?.() ?? null;
  const worktreeDigestPre = gitOps.worktreeDigest?.() ?? null;

  // 2) parse + ประเมินสถานะ
  const approvalReport = options.approvalReport || null;
  const hasApprovalReport = approvalReport != null;
  const currentPolicyDigest = policySnap.digest ?? null;
  const approvalPolicyDigest = approvalReport?.approval?.policy_digest ?? null;
  const approvalPolicyMismatch = Boolean(
    hasApprovalReport && (policySnap.digest == null || approvalPolicyDigest !== policySnap.digest),
  );
  const approvalSourceRevision = approvalReport?.approval?.source_revision ?? null;
  const approvalHeadMismatch = Boolean(
    hasApprovalReport && headRevSnapshot != null && (approvalSourceRevision == null || approvalSourceRevision !== headRevSnapshot),
  );
  const approvalWorktreeDigest = approvalReport?.approval?.worktree_digest ?? null;
  const worktreeMismatch =
    typeof approvalWorktreeDigest !== 'string' ||
    !approvalWorktreeDigest ||
    typeof worktreeDigestPre !== 'string' ||
    !worktreeDigestPre ||
    approvalWorktreeDigest !== worktreeDigestPre;
  const approvalSourceInputs = approvalReport?.approval?.source_inputs ?? null;
  const sourceInputsValidShape =
    Array.isArray(approvalSourceInputs?.paths) &&
    typeof approvalSourceInputs?.digest === 'string' &&
    approvalSourceInputs.digest.length > 0;
  const sourceInputsDigestPre = sourceInputsValidShape ? computeInputFilesDigest(repoRoot, approvalSourceInputs.paths) : null;
  const sourceInputsMismatch =
    !sourceInputsValidShape || sourceInputsDigestPre == null || sourceInputsDigestPre !== approvalSourceInputs.digest;
  const approvalWorktreeMismatch = Boolean(hasApprovalReport && (worktreeMismatch || sourceInputsMismatch));
  const endpoints = [];
  for (const s of snapshot) {
    const parsed = deps.parseContractMd(s.bytes.toString('utf8'));
    const fm = parsed.frontmatter || {};
    const { meaning, evidence } = evaluateForRender(parsed, deps.meaningDigest, approvalReport, {
      repoRoot,
      mdSha256: `sha256:${s.sha256}`,
      currentPolicyDigest,
      approvalPolicyMismatch,
      approvalHeadMismatch,
      approvalWorktreeMismatch,
    });
    const htmlName = s.rel.replace(/\.md$/, '.html');
    endpoints.push({
      app_id: fm.app_id,
      endpoint: fm.endpoint,
      endpoint_id: identityHash(fm),
      html_path: `endpoints/${htmlName}`,
      meaning,
      evidence,
      parsed,
      snap: s,
    });
  }
  endpoints.sort((a, b) => (a.endpoint_id < b.endpoint_id ? -1 : 1));

  // inventory badge: runtime_check ยัง not_run + มี unresolved ใดๆ = INVENTORY_UNRESOLVED (มติ 20)
  const runtimeCheck = extractRuntimeCheck(endpoints);
  const hasUnresolved =
    (endpointMap.unresolved_candidates || []).length > 0 ||
    endpoints.some((e) => e.parsed.frontmatter?.extraction?.state !== 'resolved_static');
  const badge = runtimeCheck === 'matched' && !hasUnresolved ? 'INVENTORY_COMPLETE' : 'INVENTORY_UNRESOLVED';

  const counts = {
    found: endpoints.length + (endpointMap.unresolved_candidates || []).length,
    has_contract: endpoints.length,
    meaning_certified: endpoints.filter((e) => e.meaning.status === 'CERTIFIED').length,
    evidence_pass: endpoints.filter((e) => e.evidence.status === 'PASS').length,
    unresolved_candidates: (endpointMap.unresolved_candidates || []).length,
  };

  const inventory = {
    badge,
    runtimeCheck,
    counts,
    endpoints: endpoints.map((e) => ({
      app_id: e.app_id,
      endpoint: e.endpoint,
      endpoint_id: e.endpoint_id,
      html_path: e.html_path,
      meaning: e.meaning,
      evidence: e.evidence,
    })),
    unresolvedCandidates: endpointMap.unresolved_candidates || [],
  };
  const inventoryDigest = computeInventoryDigest(inventory, (t) => `sha256:${sha256(t)}`);

  // 3) provenance
  const headRevision = gitOps.headRevision();
  const dirty = gitOps.isDirty();
  const approvalVerifiedAt = approvalReport?.approval?.verified_at ?? approvalReport?.verified_at ?? null;
  const provenanceCommon = {
    source_revision: headRevision || undefined,
    working_tree_dirty: dirty === true,
    approval_verified_at: approvalVerifiedAt,
    ...(approvalReport?.approval?.source === 'advisor-receipt' ? { approval_source: 'advisor-receipt' } : {}),
    built_at: builtAt,
    renderer_version: RENDERER_VERSION,
    inventory_digest: inventoryDigest,
  };

  // 4) สร้าง output ทั้งชุดใน temp dir
  const buildRoot = path.dirname(outDir);
  // ปัญหาที่พบระหว่าง build (เช่น mermaid เรนเดอร์ไม่ได้) — ต้องรายงาน ไม่ทิ้งเงียบ
  const problems = [];   // ล้ม build
  const warnings = [];   // บันทึกไว้ให้เห็น แต่ไม่ล้ม build (เช่น ใช้ engine สำรอง)
  // นับจำนวนภาพที่เรนเดอร์สำเร็จ แยกตาม engine ที่ใช้จริงในรอบนั้น (ไม่ใช่ตามที่ติดตั้งไว้)
  const engineCounts = { [ENGINE_ONDINE]: 0, [ENGINE_MERMAID]: 0 };
  // ไม่พบ engine เรนเดอร์เลย = ปัญหาเฉพาะเมื่อมีสัญญาที่ต้องวาดภาพจริงๆ ถ้าไม่มีเลย (เช่น
  // fixture ในเทส หรือ repo ที่ยังไม่ได้เขียน Flow/Sequence) ต้องยัง render ผ่าน
  // ไม่งั้นเทสจะล้มทั้งชุดเพราะขาดเครื่องมือ (เกิดจริง 2026-10-01: 7 เทสตกจากสาเหตุนี้)
  // dual engine: ondine = ตัวหลัก (ไม่ต้องมี Chromium) · mermaid-cli = ตัวสำรอง (ต้องมี Chromium)
  const enginesAvailable = {
    [ENGINE_ONDINE]: ondineAvailable(repoRoot),
    [ENGINE_MERMAID]: mermaidCliAvailable(repoRoot),
  };
  const mermaidBlocks = snapshot.reduce((n, s) => {
    const sec = s.bytes.toString('utf8');
    return n + (sec.match(/```mermaid/g) ?? []).length;
  }, 0);
  // ตำแหน่งเครื่องมือ build ที่เลือกใช้ในรอบนี้ — **เลือกที่เดียวต่อ engine** (T11)
  // engine หลักกับตัวสำรองอยู่คนละแพ็กเกจกันได้ (.agents/tools = ondine ·
  // .agents/tools-fallback = mermaid-cli) จึงต้องรายงานทั้งสองที่แยกกัน
  // บันทึกลง manifest เพื่อให้ตรวจย้อนได้ว่าเรนเดอร์ด้วยเครื่องมือชุดไหนจากที่ไหน
  const toolsResolved = resolveToolsRoot(repoRoot, ENGINE_ONDINE);
  const toolsResolvedRel = path.relative(repoRoot, toolsResolved.root).split(path.sep).join('/');
  const toolsResolvedFallback = resolveToolsRoot(repoRoot, ENGINE_MERMAID);
  const toolsResolvedFallbackRel =
    path.relative(repoRoot, toolsResolvedFallback.root).split(path.sep).join('/');
  if (!enginesAvailable[ENGINE_ONDINE] && !enginesAvailable[ENGINE_MERMAID] && mermaidBlocks > 0) {
    problems.push({
      code: 'diagram_tool_missing',
      location: path.join(toolsRootFor(repoRoot)),
      detail:
        `ไม่พบ engine เรนเดอร์ diagram เลย (${ENGINE_ONDINE} และ ${ENGINE_MERMAID}) แต่มี mermaid ${mermaidBlocks} block — ` +
        `ติดตั้ง engine หลักด้วย ${toolsInstallHint(repoRoot, ENGINE_ONDINE)} (ตำแหน่งที่เลือก: ${toolsResolvedRel} หรือกำหนด API_WIKI_TOOLS_DIR)` +
        (mermaidFallbackEnabled()
          ? ` · ติดตั้งตัวสำรองด้วย ${toolsInstallHint(repoRoot, ENGINE_MERMAID)} (ตำแหน่งที่เลือก: ${toolsResolvedFallbackRel})`
          : ''),
    });
  }
  fs.mkdirSync(buildRoot, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(buildRoot, `.api-wiki-render-`));
  const failures = [];
  try {
    fs.mkdirSync(path.join(tmpDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'assets', 'style.css'), STYLE_CSS);
    fs.writeFileSync(path.join(tmpDir, 'assets', 'wiki.js'), WIKI_JS);

    const manifestContracts = [];
    for (const e of endpoints) {
      try {
        const relContract = path.posix.join(relContractsBase, e.snap.rel);
        const blobOid = gitOps.blobOid(relContract);
        let strictDiagramsValid = true;
        if (strictDiagrams) {
          const diag = checkStrictDiagrams(e.parsed);
          if (!diag.ok) {
            strictDiagramsValid = false;
            for (const de of diag.errors) {
              problems.push({ code: 'strict_diagram_error', location: relContract, detail: de });
            }
          }
        }
        const provenance = {
          ...provenanceCommon,
          contract_path: relContract,
          md_sha256: `sha256:${e.snap.sha256}`,
          contract_git_blob_oid: blobOid || undefined,
        };
        // ไดอะแกรม: Sequence = sequenceDiagram, Flow = flowchart TD
        // เรนเดอร์เป็น SVG ตอน build แล้ว inline เข้า HTML — ผู้อ่านเห็นภาพแม้ปิด JS
        // ถ้าไม่มี mermaid source หรือเรนเดอร์ไม่สำเร็จ หน้าจะขึ้น "ยังไม่ได้สร้างภาพ" + โค้ดให้อ่าน
        const diagramKinds = { Sequence: 'sequence', Flow: 'flowchart' };
        const diagrams = {};
        // บันทึกว่าภาพไหนมาจาก engine ไหน (ตรวจย้อนได้จาก manifest.contracts[])
        const contractDiagrams = {};
        if (strictDiagramsValid) {
          for (const [heading, kind] of Object.entries(diagramKinds)) {
          const src = extractMermaidSource(e.parsed.sections[heading]);
          if (!src) continue;
          const rendered = await renderDiagram(repoRoot, src, {
            title: `${e.endpoint} — ${kind}`,
            descr: kind === 'sequence' ? 'แผนภาพลำดับการเรียกของ endpoint นี้' : 'ผังงานการทำงานของ endpoint นี้',
          });
          const id = `${kind}-${e.snap.sha256.slice(0, 16)}`;
          // digest ของ SVG ที่ engine คืนมา (ก่อน scope id) + digest ของ SVG ที่ฝังใน HTML
          // (หลัง scope id) — manifest ต้องผูกกับ output จริง จึงต้องมี digest ของฝั่งหลังด้วย
          const scopedSvg = rendered.ok ? scopeSvgIds(rendered.svg, id) : null;
          const scopedDigest = scopedSvg ? svgDigest(scopedSvg) : null;
          diagrams[heading] = rendered.ok
            ? {
                svg: scopedSvg,
                source: src,
                digest: rendered.digest,
                svg_digest: scopedDigest,
                engine: rendered.engine,
                engine_fallback: rendered.engine_fallback,
                error: null,
              }
            : { svg: null, source: src, digest: null, svg_digest: null, engine: null, engine_fallback: false, error: rendered.error };
          contractDiagrams[heading] = {
            kind,
            engine: rendered.engine,
            engine_fallback: rendered.engine_fallback,
            digest: rendered.digest,
            svg_digest: scopedDigest,
            ok: rendered.ok,
            error: rendered.error,
          };
          if (!rendered.ok) {
            // ทั้งสอง engine ล้ม = ภาพหาย → build ต้องล้ม (ไม่ใช่ข้ามเงียบๆ)
            problems.push({ code: 'diagram_render_failed', location: relContract, detail: `${heading}: ${rendered.error}` });
          } else {
            // นับตาม engine ที่ใช้จริงในรอบนั้น
            engineCounts[rendered.engine] = (engineCounts[rendered.engine] ?? 0) + 1;
            if (rendered.engine_fallback) {
              // ใช้ตัวสำรองเพราะตัวหลักเรนเดอร์ไม่ได้ — ต้องมองเห็น ไม่งั้นจะซ่อน syntax ที่ยังไม่รองรับ
              // แต่ไม่ล้ม build (warning) — เพราะภาพยังได้
              // **ต้องบอกเรื่องเน็ตด้วย** (T11): เส้นทางนี้เป็น process ลูก (mmdc → Chromium)
              // จึงยังไม่ได้พิสูจน์เรื่อง "ไม่ต่อเน็ต" — ถ้าไม่บอก ผู้อ่าน manifest
              // จะเข้าใจผิดว่าหลักฐานของ T3 ครอบคลุมทั้ง build
              warnings.push({
                code: 'diagram_engine_fallback',
                location: relContract,
                detail:
                  `${heading}: ${ENGINE_ONDINE} เรนเดอร์ไม่ได้ (${rendered.attempts?.[0]?.error ?? '-'}) — ใช้ ${ENGINE_MERMAID} แทน — ` +
                  `${mermaidFallbackNetworkCaveat()}`,
              });
            }
          }
          }
        }
        const html = renderEndpointPage({
          app_id: e.app_id,
          endpoint: e.endpoint,
          title: stripH1Marker(e.parsed.h1) || e.endpoint,
          sections: e.parsed.sections,
          diagrams,
          parseYamlFn: deps.parseYaml,
          meaning: e.meaning,
          evidence: e.evidence,
          inventoryBadge: badge,
          provenance,
        });
        const pagePath = path.join(tmpDir, 'endpoints', e.snap.rel.replace(/\.md$/, '.html'));
        fs.mkdirSync(path.dirname(pagePath), { recursive: true });
        fs.writeFileSync(pagePath, html);
        manifestContracts.push({
          contract_path: relContract,
          md_sha256: `sha256:${e.snap.sha256}`,
          contract_git_blob_oid: blobOid || null,
          endpoint_id: e.endpoint_id,
          app_id: e.app_id,
          endpoint: e.endpoint,
          meaning_status: e.meaning.status,
          evidence_status: e.evidence.status,
          // ภาพของสัญญานี้มาจาก engine ไหน — ตรวจย้อนได้ว่า engine หลัก/สำรองถูกใช้ตรงไหน
          diagrams: contractDiagrams,
        });
      } catch (err) {
        failures.push(`${e.snap.rel}: ${err.message}`);
      }
    }

    const manifest = {
      renderer_version: RENDERER_VERSION,
      skill_source: deps.skillSource ?? { verifier: 'injected', extractor: 'injected' },
      source_revision: headRevision || null,
      working_tree_dirty: dirty === true,
      built_at: builtAt,
      inventory_digest: inventoryDigest,
      approval_verified_at: approvalVerifiedAt,
      inventory: {
        badge,
        runtime_check: runtimeCheck,
        counts,
      },
      unresolved_candidates: endpointMap.unresolved_candidates || [],
      // ภาพที่เรนเดอร์สำเร็จในรอบนี้ แยกตาม engine ที่ใช้จริง
      diagram_engine_totals: {
        [ENGINE_ONDINE]: engineCounts[ENGINE_ONDINE] ?? 0,
        [ENGINE_MERMAID]: engineCounts[ENGINE_MERMAID] ?? 0,
        total: (engineCounts[ENGINE_ONDINE] ?? 0) + (engineCounts[ENGINE_MERMAID] ?? 0),
      },
      // engine ที่ติดตั้งไว้ในเครื่องนี้ (ต่างจากที่ใช้จริง — ใช้ได้แต่ไม่ได้ใช้ก็ต้องเห็น)
      diagram_engines_available: enginesAvailable,
      // สถานะตัวสำรองในรอบนั้น — บอกตรงๆ ว่าเปิดอยู่หรือปิด (T11)
      // enabled=false = เส้นทางปกติ (ไม่มี Chromium, พิสูจน์เรื่องเน็ตได้เต็มร้อย)
      // enabled=true  = เปิดตัวสำรอง (process ลูก mmdc → Chromium → ยังไม่ได้พิสูจน์เรื่องเน็ต)
      diagram_fallback: {
        enabled: mermaidFallbackEnabled(),
        env: MERMAID_FALLBACK_ENV,
      },
      // เครื่องมือ build ที่เลือกใช้ในรอบนี้ — **เลือกที่เดียวต่อ engine** (ไม่ผสมแพ็กเกจ)
      // location: 'agents' = .agents/tools (ondine) | 'agents-fallback' = .agents/tools-fallback
      //          (mermaid-cli) | 'cache' = .cache/api-contract/tools (เดิม)
      // source:   'installed' = พบ engine นั้นจริงที่ตำแหน่งนั้น | 'missing' = ไม่พบที่ไหนเลย
      diagram_tools: {
        location: toolsResolved.id,
        path: toolsResolvedRel,
        source: toolsResolved.source,
        candidates: toolsResolved.candidates.map((c) => c.label),
        // รายละเอียดราย engine — engine ทั้งสองอยู่คนละแพ็กเกจกันได้
        engines: {
          [ENGINE_ONDINE]: {
            location: toolsResolved.id,
            path: toolsResolvedRel,
            source: toolsResolved.source,
            install: toolsInstallHint(repoRoot, ENGINE_ONDINE),
          },
          [ENGINE_MERMAID]: {
            location: toolsResolvedFallback.id,
            path: toolsResolvedFallbackRel,
            source: toolsResolvedFallback.source,
            install: toolsInstallHint(repoRoot, ENGINE_MERMAID),
          },
        },
      },
      // คำเตือนที่บันทึกไว้แต่ไม่ล้ม build (เช่น ใช้ engine สำรอง)
      diagram_warnings: warnings,
      contracts: manifestContracts,
    };
    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    const indexHtml = renderIndexPage(inventory, {
      ...provenanceCommon,
      contract_path: '(index — ไม่ผูกกับ MD เดี่ยว)',
    });
    fs.writeFileSync(path.join(tmpDir, 'index.html'), indexHtml);

    // 5) hash input ก่อนจบ — เปลี่ยนกลางงาน = fail ไม่แตะ output เดิม
    const inputCheck = hashSnapshot(repoRoot, snapshot, options.contractsDir);
    const mapCheckSha = endpointMapSha(repoRoot);
    const policyCheckSha = readPolicySnapshot(repoRoot, null).bytesSha;
    if (!inputCheck.unchanged) {
      throw new Error(`input เปลี่ยนระหว่าง render: ${inputCheck.reason}`);
    }
    if (mapCheckSha !== mapSnapshotSha) {
      throw new Error('input เปลี่ยนระหว่าง render: docs/api/endpoint-map.yml เปลี่ยน');
    }
    if (policyCheckSha !== policySnap.bytesSha) {
      throw new Error('input เปลี่ยนระหว่าง render: docs/api/contract-policy.yml เปลี่ยน');
    }
    const worktreeDigestPost = gitOps.worktreeDigest?.({ ignoreAbsPaths: [tmpDir] }) ?? null;
    if (worktreeDigestPost !== worktreeDigestPre) {
      throw new Error('input เปลี่ยนระหว่าง render: working tree ของ git เปลี่ยน');
    }
    if (hasApprovalReport && sourceInputsValidShape) {
      const sourceInputsDigestPost = computeInputFilesDigest(repoRoot, approvalSourceInputs.paths);
      if (sourceInputsDigestPost !== sourceInputsDigestPre) {
        throw new Error('input เปลี่ยนระหว่าง render: ไฟล์ต้นทางที่ extractor อ่านเปลี่ยน');
      }
    }
    if (failures.length > 0) {
      throw new Error(`render หน้า endpoint ไม่สำเร็จ ${failures.length} หน้า: ${failures[0]}`);
    }

    // AC-06/AC-14: ถ้ามีสัญญาที่มี mermaid แต่ภาพไม่ได้ถูกสร้าง ต้อง FAIL ไม่ใช่รายงาน OK
    // เงียบๆ — เคยเกิดจริง 2026-10-01: Chrome ของ puppeteer หายจาก cache ทำให้ภาพหายทั้ง 5 หน้า
    // แต่ render ยังพิมพ์ "render: OK" (ข้อความหลอกคนอ่านให้เชื่อว่างานครบ)
    //
    // ตรวจนี้ต้องอยู่ก่อน atomic swap เสมอ — ถ้าอยู่หลัง swap แล้ว throw
    // output เดิมจะถูกแทนที่ไปแล้ว (ภาพหาย/ไม่ครบ) ทั้งที่รายงานว่าล้ม
    // = ข้อความ "ไม่ได้แตะ output เดิม" จะเป็นคำโกหก
    if (problems.length > 0) {
      const first = problems[0];
      const detail = problems
        .slice(0, 8)
        .map((pr) => `  - ${pr.code} @ ${pr.location}: ${pr.detail}`)
        .join('\n');
      throw new Error(
        `สร้าง output ไม่ครบ — พบ ${problems.length} ปัญหา (ปัญหาแรก: ${first.code} @ ${first.location})\n${detail}`,
      );
    }

    // 6) atomic swap ทั้งชุด
    const oldDir = path.join(buildRoot, `.api-wiki-previous-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.rmSync(oldDir, { recursive: true, force: true });
    let swapped = false;
    if (fs.existsSync(outDir)) {
      fs.renameSync(outDir, oldDir);
      swapped = true;
    }
    try {
      fs.renameSync(tmpDir, outDir);
    } catch (err) {
      if (swapped) fs.renameSync(oldDir, outDir);
      throw err;
    }
    if (swapped) fs.rmSync(oldDir, { recursive: true, force: true });

    return { ok: true, outDir, manifest, inventory };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return { ok: false, error: err.message };
  }
}

function endpointMapSha(repoRoot) {
  const p = path.join(repoRoot, 'docs', 'api', 'endpoint-map.yml');
  if (!fs.existsSync(p)) return null;
  return sha256Bytes(fs.readFileSync(p));
}

function identityHash(fm) {
  // ชื่อไฟล์คือ <method>--<endpoint_id>; ถ้า frontmatter ไม่มีให้ derive จาก app_id+domain+endpoint ตามมติ 9
  const endpoint = fm.endpoint || '';
  const m = String(endpoint).match(/^([A-Za-z]+)\s+(\/.*)$/);
  const method = m ? m[1].toUpperCase() : '';
  return sha256OfIdentity(fm.app_id, fm.domain ?? null, method ? `${method} ${m[2]}` : endpoint);
}

export function sha256OfIdentity(appId, domain, endpoint) {
  return sha256(JSON.stringify([appId, domain === undefined ? null : domain, endpoint]));
}

// h1 จาก parseContract เป็นบรรทัดเต็มรวม "# " นำหน้า — ตัดออกก่อนเป็น title
function stripH1Marker(h1) {
  return String(h1 ?? '').replace(/^#\s+/, '').trim();
}

function extractRuntimeCheck(endpoints) {  const states = new Set(
    endpoints.map((e) => e.parsed.frontmatter?.extraction?.runtime_check).filter((v) => v != null),
  );
  if (states.has('mismatch')) return 'mismatch';
  if (states.has('not_run')) return 'not_run';
  if (states.has('matched') && states.size === 1) return 'matched';
  return 'not_run';
}

// ---- CLI --------------------------------------------------------------------

function parseArgs(argv) {
  const args = { repoRoot: null, contractsDir: null, approvalReportPath: null, outDir: null, strictDiagrams: false, help: false };
  const takeVal = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`${flag} ต้องระบุพาธ`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    // --root เป็นชื่อแทนของ --repo (ผู้เรียกภายนอก เช่น gate ของ workflow ใช้ --root)
    if (argv[i] === '--repo' || argv[i] === '--root') {
      args.repoRoot = takeVal(i, argv[i]);
      i += 1;
    } else if (argv[i] === '--contracts-dir') {
      args.contractsDir = takeVal(i, '--contracts-dir');
      i += 1;
    } else if (argv[i] === '--approval-report') {
      args.approvalReportPath = takeVal(i, '--approval-report');
      i += 1;
    } else if (argv[i] === '--out-dir') {
      args.outDir = takeVal(i, '--out-dir');
      i += 1;
    } else if (argv[i] === '--strict-diagrams') args.strictDiagrams = true;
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
    process.stderr.write(`render: ${err.message}\nการใช้งาน: render.mjs [--repo <root> | --root <root>] [--contracts-dir <dir>] [--approval-report <json>] [--out-dir <dir>] [--strict-diagrams]\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write('การใช้งาน: render.mjs [--repo <root> | --root <root>] [--contracts-dir <dir>] [--approval-report <json>] [--out-dir <dir>] [--strict-diagrams]\n');
    process.exit(0);
  }
  let approvalReport = null;
  let result;
  try {
    if (args.approvalReportPath) {
      approvalReport = JSON.parse(fs.readFileSync(args.approvalReportPath, 'utf8'));
    }
    result = await runRender({
      repoRoot: args.repoRoot || undefined,
      contractsDir: args.contractsDir || undefined,
      outDir: args.outDir || undefined,
      approvalReport,
      strictDiagrams: args.strictDiagrams,
    });
  } catch (err) {
    process.stderr.write(`render: ${err.message}\n`);
    process.exit(2);
  }
  if (!result.ok) {
    process.stderr.write(`render: FAIL — ${result.error}\n(ไม่ได้แตะ output เดิม)\n`);
    process.exit(1);
  }
  process.stdout.write(
    `render: OK — ${result.inventory.counts.has_contract} contract, ${result.inventory.counts.unresolved_candidates} unresolved → ${result.outDir}\n`,
  );
  // คำเตือน (เช่น ใช้ engine สำรอง) ไม่ล้ม build แต่ต้องมองเห็น ไม่งั้นจะซ่อนว่าภาพไหนไม่ได้ใช้ engine หลัก
  const warnings = result.manifest?.diagram_warnings ?? [];
  if (warnings.length > 0) {
    process.stdout.write(`render: WARN — ${warnings.length} คำเตือน (ดู manifest.diagram_warnings)\n`);
    for (const w of warnings.slice(0, 8)) {
      process.stdout.write(`  - ${w.code} @ ${w.location}: ${w.detail}\n`);
    }
    if (warnings.length > 8) process.stdout.write(`  ... อีก ${warnings.length - 8} รายการ\n`);
  }
  process.exit(0);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
