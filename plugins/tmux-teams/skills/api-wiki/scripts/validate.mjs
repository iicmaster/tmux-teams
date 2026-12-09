#!/usr/bin/env node
// validate.mjs — entrypoint validate ของ api-wiki (inventory ทั้ง repo)
//
// หน้าที่ตามมติ api-contract-astra-02 และแผน implement:
//  1. เรียก extract ของ api-contract ใหม่ทุกครั้ง (มติ 14: ไม่รับผลจาก cache)
//  2. reconcile discovery ↔ mapping(endpoint-map.yml) ↔ MD contracts
//  3. endpoint ที่รู้ identity แต่ยังไม่มี MD → เรียก init --all ของ api-contract
//     สร้าง stub + refresh zone1 (มติ 2 — initializer ชุดเดียว ไม่มี template ที่สอง)
//  4. ตรวจ digests (source/test/bruno ผ่าน buildFrontmatter ของ init; meaning/policy/evidence
//     ผ่าน canonical.mjs — เจ้าของเดียวตามมติ 7)
//  5. ตรวจ approval ผ่าน verifyZoneApproval ของ api-contract (GitHub PR review, มติ 13-14)
//     + separation of duties รวมประวัติ git ของไฟล์ (มติ 15) + same-operator accounts
//  6. claim-ref สี่ ELI ตรวจโดย validateContract ของ contract-schema (มติ 6)
//  7. entry ที่หายจาก scan ห้าม auto-delete: active หาย = blocker, retired ต้องมี disposition
//     ที่รับรอง (มติ 26) — validate ไม่ลบไฟล์ใดๆ ของ docs/api/contracts
//
// exit: 0 = valid (DRAFT/UNRESOLVED/NONE อนุญาต — local draft ตามมติ 12)
//       1 = invalid (schema/identity/digest integrity/approval ปลอม/reconcile blocker)
//       2 = operational error (extract/init พัง, ไฟล์ policy/map ขาด)

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluateEvidenceStatus, evaluateMeaningStatus } from '../lib/render-page.mjs';
import { checkStrictDiagrams, extractRequiredCaseIds } from './diagrams.mjs';
import { assertContainedPath, escapesRelative, joinRepoRel, listContractFiles as listContainedContracts, loadRepoConfig } from '../../api-contract/lib/repo-config.mjs';

const cryptoSha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.dirname(SCRIPT_DIR);
const DEFAULT_REPO_ROOT = process.cwd();
export const EXTRACTOR_PIN_ENV = 'API_WIKI_EXTRACTOR_SKILL_DIR';

function endpointKey(appId, domain, endpoint) {
  return JSON.stringify([appId, domain ?? null, endpoint]);
}

function normalizePolicySigners(policy) {
  return {
    zone2: policy?.signers?.zone2 ?? policy?.zones?.['2']?.signers ?? [],
    zone3: policy?.signers?.zone3 ?? policy?.zones?.['3']?.signers ?? [],
    sameOperatorNodeIds: policy?.signers?.same_operator_node_ids ?? policy?.same_operator_node_ids ?? [],
  };
}

// ---- dependency seam ------------------------------------------------------------
// trust model: verifier/schema/canonical/endpoint-id โหลดจาก sibling ในปลั๊กอินเสมอ
// (ห้าม auto-load JS จาก target repo); pin เฉพาะ extractor/init ผ่าน env var เมื่อผู้ใช้ระบุชัด

export async function loadDefaultDeps(repoRoot, overrides = {}) {
  const _root = path.resolve(repoRoot || DEFAULT_REPO_ROOT);
  const bundledDir = path.resolve(SKILL_DIR, '..', 'api-contract');
  if (!fs.existsSync(path.join(bundledDir, 'lib', 'contract-schema.mjs'))) {
    throw new Error(`ไม่พบ bundled api-contract skill ที่ ${bundledDir}`);
  }
  const envExtractorDir = process.env[EXTRACTOR_PIN_ENV]?.trim();
  const extractorDir = envExtractorDir ? path.resolve(envExtractorDir) : bundledDir;
  if (envExtractorDir && !fs.existsSync(path.join(extractorDir, 'scripts', 'extract.mjs'))) {
    throw new Error(`${EXTRACTOR_PIN_ENV}="${envExtractorDir}" ไม่มี scripts/extract.mjs`);
  }
  const extractorSource = envExtractorDir ? `env:${EXTRACTOR_PIN_ENV}` : 'bundled';

  const toUrl = (p) => new URL(`file://${p.split(path.sep).map(encodeURIComponent).join('/')}`).href;
  const schema = await import(toUrl(path.join(bundledDir, 'lib', 'contract-schema.mjs')));
  const canonical = await import(toUrl(path.join(bundledDir, 'lib', 'canonical.mjs')));
  const endpointIdLib = await import(toUrl(path.join(bundledDir, 'lib', 'endpoint-id.mjs')));
  const approval = await import(toUrl(path.join(bundledDir, 'lib', 'approval-github.mjs')));
  const approvalAdvisor = await import(toUrl(path.join(bundledDir, 'lib', 'approval-advisor.mjs')));
  const payloadScript = await import(toUrl(path.join(bundledDir, 'scripts', 'payload.mjs')));
  const extractScript = await import(toUrl(path.join(extractorDir, 'scripts', 'extract.mjs')));
  const initScript = await import(toUrl(path.join(extractorDir, 'scripts', 'init.mjs')));

  return {
    skillSource: { verifier: 'bundled', extractor: extractorSource },
    parseContract: schema.parseContract,
    validateContract: schema.validateContract,
    parseCertification: schema.parseCertification,
    parseEvidence: schema.parseEvidence,
    parseYaml: schema.parseYaml,
    renderYaml: schema.renderYaml,
    meaningDigest: canonical.meaningDigest,
    policyDigest: canonical.policyDigest,
    evidenceDigest: canonical.evidenceDigest,
    payloadDigest: approval.payloadDigest,
    verifyZoneApproval: approval.verifyZoneApproval,
    githubFetchReview: approval.githubFetchReview,
    verifyAdvisorApproval: approvalAdvisor.verifyAdvisorApproval,
    readReviewFile: approvalAdvisor.readReviewFile,
    endpointId: endpointIdLib.endpointId,
    parseEndpoint: endpointIdLib.parseEndpoint,
    contractRelPath: endpointIdLib.contractRelPath,
    PAYLOAD_SCHEMA_VERSION: payloadScript.PAYLOAD_SCHEMA_VERSION,
    runExtract: (r) => extractScript.extractAll(r),
    runInitAll: (r, opts = {}) => runInitAllCli(path.join(extractorDir, 'scripts', 'init.mjs'), r, opts.contractsDir),
    // ต้องส่ง citedFiles ให้ครบเหมือน initEndpoint ทำ ไม่อย่างนั้น digest ที่
    // recompute จะไม่เท่ากับที่ init เขียนลงไฟล์
    computeFrontmatter: (r, appId, endpoint, domain = null, opts = {}) => {
      const { app, route } = initScript.findRoute(r, appId, endpoint, domain);
      if (!route) return null;
      const rel = endpointIdLib.contractRelPath({
        app_id: appId,
        method: route.method,
        endpoint_id: endpointIdLib.endpointId({
          app_id: appId, domain: route.domain ?? null, method: route.method, path: route.path,
        }),
      });
      const baseContractsDir = opts.contractsDir ? path.resolve(r, opts.contractsDir) : path.join(r, 'docs', 'api', 'contracts');
      const abs = path.join(baseContractsDir, rel);
      let citedFiles = [];
      if (fs.existsSync(abs)) {
        try {
          citedFiles = schema.collectCitedFiles(schema.parseContract(fs.readFileSync(abs, 'utf8')));
        } catch {
          citedFiles = []; // parse ไม่ได้ → validate รายงานเป็น schema finding แยกอยู่แล้ว
        }
      }
      return initScript.buildFrontmatter(r, app, route, {
        composerProjections: app.composer_projections ?? [],
        citedFiles,
      });
    },
    ...overrides,
  };
}

// init --all: stdout = {created, refreshed, unchanged, failures} — exit 1 เมื่อมี failures
// (ไฟล์ที่ fail ยังอยู่ ไม่ถูกลบ — validate รายงานเป็น invalid ต่อ endpoint นั้น)
function runInitAllCli(initScriptPath, repoRoot, contractsDir) {
  const cliArgs = [initScriptPath, repoRoot, '--all'];
  if (contractsDir) cliArgs.push('--contracts-dir', contractsDir);
  const res = spawnSync(process.execPath, cliArgs, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  let out;
  try {
    out = JSON.parse(res.stdout);
  } catch {
    throw new Error(`init --all พิมพ์ผลที่อ่านไม่ได้ (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(0, 300)}`);
  }
  return { created: out.created ?? 0, refreshed: out.refreshed ?? 0, unchanged: out.unchanged ?? 0, failures: out.failures ?? [] };
}

// ---- git helpers (DI ได้สำหรับ test) ----------------------------------------------

export function computeInputFilesDigest(repoRoot, inputPaths = []) {
  let realRepo;
  try {
    realRepo = fs.realpathSync(path.resolve(repoRoot));
  } catch {
    return null;
  }
  const uniquePaths = [...new Set(
    (Array.isArray(inputPaths) ? inputPaths : [])
      .filter((p) => typeof p === 'string' && p.trim().length > 0)
      .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')),
  )].sort();
  const entries = [];
  for (const normRel of uniquePaths) {
    if (path.isAbsolute(normRel) || escapesRelative(normRel)) {
      return null;
    }
    const absPath = path.resolve(realRepo, normRel);
    try {
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(absPath);
        let realTarget;
        try {
          realTarget = fs.realpathSync(absPath);
        } catch {
          entries.push([normRel, `symlink:${linkTarget}:missing`]);
          continue;
        }
        if (escapesRelative(path.relative(realRepo, realTarget))) {
          return null;
        }
        const targetStat = fs.statSync(realTarget);
        if (!targetStat.isFile()) {
          entries.push([normRel, `symlink:${linkTarget}:nonfile`]);
          continue;
        }
        const targetHex = crypto.createHash('sha256').update(fs.readFileSync(realTarget)).digest('hex');
        entries.push([normRel, `symlink:${linkTarget}:sha256:${targetHex}`]);
        continue;
      }
      if (!st.isFile()) {
        entries.push([normRel, 'nonfile']);
        continue;
      }
      const realFile = fs.realpathSync(absPath);
      if (escapesRelative(path.relative(realRepo, realFile))) {
        return null;
      }
      entries.push([normRel, crypto.createHash('sha256').update(fs.readFileSync(realFile)).digest('hex')]);
    } catch (err) {
      entries.push([normRel, err?.code === 'ENOENT' ? 'missing' : 'unreadable']);
    }
  }
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex')}`;
}

function collectExtractorInputPaths(repoRoot, extractOutput, endpointRecords) {
  const probeFiles = [
    'routes/api.php',
    'routes/web.php',
    'app/Http/Kernel.php',
    'app/Providers/RouteServiceProvider.php',
    'bootstrap/app.php',
    'composer.json',
    'composer.lock',
    'application/config/routes.php',
  ];
  const paths = new Set([
    'docs/api/endpoint-map.yml',
    'docs/api/contract-policy.yml',
    'docs/api/api-contract.config.json',
    '.agents/api-contract.config.json',
    ...probeFiles,
  ]);
  const add = (p) => {
    if (typeof p !== 'string') return;
    const norm = p.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || path.isAbsolute(norm) || escapesRelative(norm)) return;
    paths.add(norm);
  };
  const addAny = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) addAny(item);
      return;
    }
    if (typeof val === 'string') {
      add(val);
      return;
    }
    if (typeof val === 'object') {
      add(val.file);
      add(val.path);
    }
  };
  for (const app of extractOutput?.apps || []) {
    const appRoot = app?.app_root || app?.root;
    if (typeof appRoot === 'string' && appRoot.trim()) {
      for (const probe of probeFiles) add(joinRepoRel(appRoot, probe));
    }
    for (const r of app?.routes || []) {
      for (const decl of r?.declarations || []) add(decl?.file);
      add(r?.handler?.file);
      addAny(r?.files);
      addAny(r?.test_files);
    }
  }
  for (const caller of extractOutput?.spa_callers || []) add(caller?.file);
  for (const er of endpointRecords || []) {
    addAny(er?.fm?.files);
    addAny(er?.fm?.test_files);
    addAny(er?.fm?.tests);
    addAny(er?.fm?.bruno);
  }
  try {
    const cfg = loadRepoConfig(repoRoot);
    for (const app of cfg?.apps || []) {
      const root = app?.root || '.';
      for (const probe of probeFiles) {
        add(joinRepoRel(root, probe));
      }
    }
  } catch { /* broken config already surfaces elsewhere */ }
  return [...paths].sort();
}

export function computeWorktreeDigest(repoRoot, options = {}) {
  const gitBuf = (args) => {
    const res = spawnSync('git', ['-C', repoRoot, ...args], { maxBuffer: 32 * 1024 * 1024 });
    if (res.status !== 0) return null;
    return res.stdout;
  };
  const topOut = gitBuf(['rev-parse', '--show-toplevel']);
  const headOut = gitBuf(['rev-parse', 'HEAD']);
  const statusOut = gitBuf(['status', '--porcelain=v1', '-z', '-uall']);
  if (topOut == null || headOut == null || statusOut == null) return null;

  let gitTopReal;
  try {
    gitTopReal = fs.realpathSync(topOut.toString('utf8').trim());
  } catch {
    return null;
  }
  const head = headOut.toString('utf8').trim();
  const ignorePrefixes = [];
  for (const abs of options.ignoreAbsPaths || []) {
    try {
      const realAbs = fs.realpathSync(path.resolve(abs));
      const rel = path.relative(gitTopReal, realAbs).replace(/\\/g, '/').replace(/\/+$/, '');
      if (rel && rel !== '.' && !escapesRelative(rel)) ignorePrefixes.push(rel);
    } catch { /* ignore nonexistent filter path */ }
  }

  // Parse porcelain v1 -z records (`XY path\0` or `XY newPath\0origPath\0` for R/C)
  const records = [];
  const fileHashes = [];
  let i = 0;
  while (i < statusOut.length) {
    const nul = statusOut.indexOf(0, i);
    if (nul === -1) break;
    const rec = statusOut.subarray(i, nul).toString('utf8');
    i = nul + 1;
    if (rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const relPath = rec.slice(3);
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const nul2 = statusOut.indexOf(0, i);
      if (nul2 !== -1) {
        origPath = statusOut.subarray(i, nul2).toString('utf8');
        i = nul2 + 1;
      }
    }
    const normRel = relPath.replace(/\\/g, '/');
    if (ignorePrefixes.some((pfx) => normRel === pfx || normRel.startsWith(`${pfx}/`))) continue;
    records.push(origPath ? `${x}${y} ${normRel}\0${origPath}` : `${x}${y} ${normRel}`);
    if (x === 'D' || y === 'D') continue;
    const absPath = path.resolve(gitTopReal, relPath);
    try {
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink()) {
        fileHashes.push([normRel, `symlink:${fs.readlinkSync(absPath)}`]);
        continue;
      }
      if (!st.isFile()) continue;
      const realFile = fs.realpathSync(absPath);
      if (escapesRelative(path.relative(gitTopReal, realFile))) {
        fileHashes.push([normRel, 'escaped']);
        continue;
      }
      const bytes = fs.readFileSync(realFile);
      fileHashes.push([normRel, crypto.createHash('sha256').update(bytes).digest('hex')]);
    } catch {
      fileHashes.push([normRel, 'unreadable']);
    }
  }
  records.sort();
  fileHashes.sort((a, b) => a[0].localeCompare(b[0]));
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify([head, records, fileHashes])).digest('hex')}`;
}

export function defaultGitOps(repoRoot) {
  const git = (args) => {
    const res = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (res.status !== 0) return null;
    return res.stdout;
  };
  return {
    headRevision: () => {
      const out = git(['rev-parse', 'HEAD']);
      return out ? out.trim() : null;
    },
    isDirty: () => {
      const out = git(['status', '--porcelain=v1']);
      return out === null ? null : out.trim().length > 0;
    },
    worktreeDigest: (opts = {}) => computeWorktreeDigest(repoRoot, opts),
    isShallow: () => {
      const out = git(['rev-parse', '--is-shallow-repository']);
      return out == null ? null : out.trim() === 'true';
    },
    listCommitsTouching: (relPath, limit = null) => {
      const args = ['log', '--all', '--diff-filter=d', '--format=%H'];
      if (limit != null) args.push('-n', String(limit));
      args.push('--', relPath);
      const out = git(args);
      if (out == null) return null;
      return out.trim().split('\n').filter(Boolean);
    },
    listFileHistory: (relPath, limit = null) => {
      const followArgs = ['log', '--follow', '-M20%', '--diff-filter=d', '--name-only', '--format=COMMIT:%H'];
      if (limit != null) followArgs.push('-n', String(limit));
      followArgs.push('--', relPath);
      const followOut = git(followArgs);

      const allArgs = ['log', '--all', '--diff-filter=d', '--format=%H'];
      if (limit != null) allArgs.push('-n', String(limit));
      allArgs.push('--', relPath);
      const allOut = git(allArgs);

      if (followOut == null && allOut == null) return null;
      const entries = [];
      const seen = new Set();
      if (allOut != null) {
        for (const c of allOut.trim().split('\n').filter(Boolean)) {
          const key = `rel:${c}:${relPath}`;
          if (!seen.has(key)) {
            seen.add(key);
            entries.push({ commit: c, filePath: relPath, isTopLevel: false });
          }
        }
      }
      if (followOut != null) {
        let curCommit = null;
        for (const rawLine of followOut.split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line.startsWith('COMMIT:')) {
            curCommit = line.slice('COMMIT:'.length).trim();
            continue;
          }
          if (!curCommit) continue;
          const key = `top:${curCommit}:${line}`;
          if (!seen.has(key)) {
            seen.add(key);
            entries.push({ commit: curCommit, filePath: line, isTopLevel: true });
          }
        }
      }
      return entries;
    },
    readFileAtCommit: (relPath, commit) => git(['show', `${commit}:./${relPath.replace(/\\/g, '/')}`]),
    // ไบต์ดิบของ blob (advisor-receipt ผูก sha256 ของไบต์) — null = ไม่มีที่ commit นั้น
    readFileBytesAtCommit: (relPath, commit) => {
      const res = spawnSync('git', ['-C', repoRoot, 'show', `${commit}:./${relPath.replace(/\\/g, '/')}`], { maxBuffer: 32 * 1024 * 1024 });
      return res.status === 0 ? res.stdout : null;
    },
    commitExists: (sha) => git(['cat-file', '-e', `${sha}^{commit}`]) !== null,
    isFileCleanAtHead: (relPath) => {
      const norm = relPath.replace(/\\/g, '/');
      const statusOut = git(['status', '--porcelain=v1', '--', norm]);
      if (statusOut === null || statusOut.trim() !== '') return false;
      const diffRes = spawnSync('git', ['-C', repoRoot, 'diff', '--quiet', 'HEAD', '--', norm]);
      return diffRes.status === 0;
    },
    readFileAtCommitTop: (topRelPath, commit) => git(['show', `${commit}:${topRelPath.replace(/\\/g, '/')}`]),
  };
}

// ---- artifact ของ evidence ---------------------------------------------------------

// ยืนยัน hash ได้เฉพาะ artifact ที่เป็น regular file ภายใน repoRoot จริงเท่านั้น (กัน file:///etc/passwd และ symlink escape)
export function verifyArtifact(record, repoRoot) {
  const uri = record?.artifact?.uri;
  if (typeof uri !== 'string') return false;
  let relPart;
  if (uri.startsWith('file://')) {
    relPart = uri.slice('file://'.length);
    if (path.isAbsolute(relPart)) return false;
  } else if (uri.startsWith('./')) {
    relPart = uri.slice(2);
  } else {
    return false;
  }
  if (!relPart || path.isAbsolute(relPart)) return false;
  try {
    const realRoot = fs.realpathSync(repoRoot);
    const abs = path.resolve(realRoot, relPart);
    const lexRel = path.relative(realRoot, abs);
    if (!lexRel || escapesRelative(lexRel)) return false;
    const realTarget = fs.realpathSync(abs);
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || escapesRelative(realRel)) return false;
    if (!fs.statSync(realTarget).isFile()) return false;
    const bytes = fs.readFileSync(realTarget);
    return `sha256:${cryptoSha256(bytes)}` === record.artifact.sha256;
  } catch {
    return false;
  }
}

// ---- อ่าน policy / endpoint-map ------------------------------------------------------

function readSafeRepoYamlFile(repoRoot, relPath, label, deps) {
  let abs;
  try {
    abs = assertContainedPath(repoRoot, path.join(repoRoot, relPath), label);
  } catch (err) {
    return { error: err.message };
  }
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return { error: `ไม่พบ ${abs}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { error: `${label} ต้องเป็น regular file ภายใน repo (ไม่ใช่ symlink): ${abs}` };
  }
  return { parsed: deps.parseYaml(fs.readFileSync(abs, 'utf8')) };
}

// policy ใช้ parseYaml ของ contract-schema (มาตรฐานเดียว) — รูปทรงตาม docs/api/contract-policy.yml จริง
export function readPolicyFile(repoRoot, deps) {
  const res = readSafeRepoYamlFile(repoRoot, path.join('docs', 'api', 'contract-policy.yml'), 'contract-policy.yml', deps);
  if (res.error) return { error: res.error };
  return { policy: res.parsed };
}

// endpoint-map.yml: entries[] + unresolved_candidates[]
// รูป retired info ที่รับได้ (parseYaml ของ schema ชุดนี้ไม่รองรับ nested map ใน array item):
//   1) entry.retired เป็น object
//   2) ฟิลด์ flat บน entry: disposition/approved_by/superseded_by
//   3) ฟิลด์ flat อีกชื่อ: retired_disposition/retired_approved_by/retired_superseded_by
export function retiredInfoOf(entry) {
  if (!entry || typeof entry !== 'object') return {};
  if (entry.retired && typeof entry.retired === 'object' && !Array.isArray(entry.retired)) return entry.retired;
  if (entry.disposition != null || entry.approved_by != null) return entry;
  if (entry.retired_disposition != null || entry.retired_approved_by != null) {
    return {
      disposition: entry.retired_disposition,
      approved_by: entry.retired_approved_by,
      superseded_by: entry.retired_superseded_by,
    };
  }
  return {};
}

export function readEndpointMapFile(repoRoot, deps) {
  const res = readSafeRepoYamlFile(repoRoot, path.join('docs', 'api', 'endpoint-map.yml'), 'endpoint-map.yml', deps);
  if (res.error) return { error: res.error };
  const parsed = res.parsed || {};
  return {
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    unresolved_candidates: Array.isArray(parsed.unresolved_candidates) ? parsed.unresolved_candidates : [],
  };
}

// ---- core validation ----------------------------------------------------------------

export async function runValidation(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const deps = options.deps || (await loadDefaultDeps(repoRoot));
  const gitOps = options.gitOps || defaultGitOps(repoRoot);
  const mutate = options.mutate !== false;
  const strictDiagrams = Boolean(options.strictDiagrams);
  const contractsDir = options.contractsDir
    ? assertContainedPath(repoRoot, options.contractsDir, '--contracts-dir')
    : assertContainedPath(repoRoot, path.join('docs', 'api', 'contracts'), 'contracts dir');
  const relContractsBase = path.relative(repoRoot, contractsDir).split(path.sep).join('/') || 'docs/api/contracts';
  const findings = [];
  const actions = { stubs_created: 0, zone1_refreshed: 0 };

  const invalid = (code, detail, extra = {}) => findings.push({ code, severity: 'invalid', detail, ...extra });
  const statusFinding = (code, detail, extra = {}) => findings.push({ code, severity: 'status', detail, ...extra });
  const operational = (message) => ({
    valid: false, operational_error: message, findings: [], endpoints: [], inventory: null, approval: null,
  });

  // 1) policy + mapping
  const { policy, error: policyError } = readPolicyFile(repoRoot, deps);
  if (policyError) return operational(policyError);
  const trustedPolicyRef = options.trustedPolicyRef ?? process.env.API_WIKI_TRUSTED_POLICY_REF?.trim() ?? null;
  if (trustedPolicyRef) {
    const trustedRaw = gitOps.readFileAtCommit?.('docs/api/contract-policy.yml', trustedPolicyRef);
    if (trustedRaw == null) {
      invalid('policy_untrusted_change', `ไม่อาจอ่าน docs/api/contract-policy.yml ที่ trusted ref ${trustedPolicyRef}`);
    } else {
      try {
        const trustedPolicy = deps.parseYaml(trustedRaw);
        if (deps.policyDigest(trustedPolicy) !== deps.policyDigest(policy)) {
          invalid('policy_untrusted_change', `docs/api/contract-policy.yml ใน checkout ไม่ตรงกับ trusted ref ${trustedPolicyRef}`);
        }
      } catch (err) {
        invalid('policy_untrusted_change', `docs/api/contract-policy.yml ที่ ${trustedPolicyRef} เสียหาย: ${err.message}`);
      }
    }
  }
  const { entries: mapEntries, unresolved_candidates: unresolvedCandidates, error: mapError } = readEndpointMapFile(repoRoot, deps);
  if (mapError) return operational(mapError);

  // 2) extract ใหม่ทุกครั้ง — ไม่ใช้ cache
  let extractOutput;
  try {
    extractOutput = await deps.runExtract(repoRoot);
  } catch (err) {
    return operational(`extract ล้มเหลว: ${err.message}`);
  }

  // 3) index ทั้งสามฝั่ง (รวม domain เพื่อให้ multi-host GET / ไม่ชนกัน)
  const discovery = new Map();
  for (const app of extractOutput.apps || []) {
    for (const route of app.routes || []) {
      const endpoint = route.endpoint ?? `${route.method} ${route.path}`;
      const domain = route.domain ?? null;
      const endpoint_id = deps.endpointId({ app_id: app.app_id, domain, method: route.method, path: route.path });
      if (route.endpoint_id && route.endpoint_id !== endpoint_id) {
        invalid('extractor_identity_mismatch', `endpoint_id จาก extractor ไม่ตรงสูตร identity ของ ${app.app_id} ${endpoint}`);
      }
      const key = endpointKey(app.app_id, domain, endpoint);
      discovery.set(key, {
        app_id: app.app_id, domain, method: route.method, path: route.path,
        endpoint, endpoint_id, route,
      });
    }
  }

  const mappingByKey = new Map();
  for (const entry of mapEntries) {
    if (entry && typeof entry.app_id === 'string' && typeof entry.endpoint === 'string') {
      mappingByKey.set(endpointKey(entry.app_id, entry.domain ?? null, entry.endpoint), entry);
    }
  }

  const listContractFiles = () => listContainedContracts(repoRoot, options.contractsDir);

  // 4) เติม stub ที่ขาด + refresh zone1 ผ่าน init ของ api-contract (มติ 2)
  if (mutate) {
    let initResult;
    try {
      initResult = await deps.runInitAll(repoRoot, { contractsDir });
    } catch (err) {
      return operational(`init ล้มเหลว: ${err.message}`);
    }
    actions.stubs_created = initResult.created ?? 0;
    actions.zone1_refreshed = initResult.refreshed ?? 0;
    for (const f of initResult.failures || []) {
      invalid('stub_creation_failed', `init --all ล้มเหลวกับ: ${f}`);
    }
  }

  // 5) อ่าน MD หลัง init + validate schema (รวม claim-ref สี่ ELI ผ่าน validateContract)
  const mdFiles = listContractFiles();
  const endpointRecords = [];
  const parseFailures = [];
  for (const f of mdFiles) {
    const relContract = `${relContractsBase}/${f.rel}`;
    const text = fs.readFileSync(path.join(contractsDir, f.rel), 'utf8');
    const mdSha256 = `sha256:${cryptoSha256(Buffer.from(text, 'utf8'))}`;
    const result = deps.validateContract(text);
    const certSchemaInvalid = (result.errors || []).some((e) => e.startsWith('Certification'));
    if (!result.ok) {
      for (const e of result.errors || []) invalid('schema_error', `${f.rel}: ${e}`, { contract_path: relContract });
    }
    const parsed = result.parsed ?? (() => { try { return deps.parseContract(text); } catch (err) { parseFailures.push(`${f.rel}: ${err.message}`); return null; } })();
    if (!parsed) continue;
    if (strictDiagrams) {
      const diag = checkStrictDiagrams(parsed);
      if (!diag.ok) {
        for (const de of diag.errors) {
          invalid('strict_diagram_error', `${f.rel}: ${de}`, { contract_path: relContract });
        }
      }
    }
    const fm = parsed.frontmatter;

    // identity: ชื่อไฟล์ต้องตรง endpoint_id ที่ derive จาก frontmatter (มติ 9)
    const ep = deps.parseEndpoint(fm.endpoint);
    const endpointId = deps.endpointId({ app_id: fm.app_id, domain: fm.domain ?? null, method: ep.method, path: ep.path });
    const expectedRel = deps.contractRelPath({ app_id: fm.app_id, method: ep.method, endpoint_id: endpointId });
    if (expectedRel !== f.rel) {
      invalid('identity_mismatch', `ชื่อไฟล์ ${f.rel} ไม่ตรง identity จาก frontmatter (ควรเป็น ${expectedRel})`, { contract_path: relContract });
      continue;
    }

    const key = endpointKey(fm.app_id, fm.domain ?? null, fm.endpoint);
    const inDiscovery = discovery.get(key);
    const mapEntry = mappingByKey.get(key);
    if (!inDiscovery && !mapEntry) {
      invalid('orphan_contract_md', `MD ${f.rel} ไม่ตรงกับ discovery หรือ mapping ใด (ห้าม auto-delete — ต้องจัด disposition หรือแก้ mapping)`, { contract_path: relContract });
      continue;
    }
    if (mapEntry && mapEntry.status === 'retired') {
      const retired = retiredInfoOf(mapEntry);
      if (!retired.disposition || !retired.approved_by) {
        invalid('retired_without_disposition', `entry ${key} เป็น retired แต่ไม่มี disposition/approved_by ที่รับรอง`, { contract_path: relContract });
      }
    }
    endpointRecords.push({
      rel: f.rel, relContract, key, fm, parsed, mdSha256, inDiscovery, mapEntry,
      endpoint_id: endpointId, schemaErrors: result.errors || [], certSchemaInvalid,
    });
  }
  for (const msg of parseFailures) invalid('md_parse_error', msg);

  // 6) mapping side: active หายจาก scan = blocker; retired ต้องเก็บ MD ไว้ (มติ 26)
  const mdRels = new Set(mdFiles.map((f) => f.rel));
  for (const [key, entry] of mappingByKey) {
    const appId = entry.app_id;
    const endpointStr = entry.endpoint;
    let hasMd = endpointRecords.some((r) => r.key === key);
    let expectedRel = null;
    try {
      const ep = deps.parseEndpoint(endpointStr);
      const id = deps.endpointId({ app_id: appId, domain: entry.domain ?? null, method: ep.method, path: ep.path });
      expectedRel = deps.contractRelPath({ app_id: appId, method: ep.method, endpoint_id: id });
      hasMd = hasMd || mdRels.has(expectedRel);
    } catch (err) {
      invalid('malformed_mapping_entry', `entry ${key}: endpoint รูปไม่ถูกต้อง (${err.message})`);
    }
    if (entry.status === 'retired') {
      if (!hasMd) invalid('retired_md_lost', `entry ${key} เป็น retired แต่ MD หายไป — ต้องเก็บประวัติ/signer history ไว้ (ห้าม auto-delete)`);
      const retired = retiredInfoOf(entry);
      if (!retired.disposition || !retired.approved_by) {
        invalid('retired_without_disposition', `entry ${key} เป็น retired แต่ไม่มี disposition/approved_by ที่รับรอง`);
      }
      continue;
    }
    const foundInDiscovery = discovery.has(key);
    if (!foundInDiscovery) {
      invalid('active_missing_from_scan', `entry ${key} เป็น active แต่ scan ล่าสุดไม่พบ — blocker (ห้ามลบ entry โดยเด็ดขาด)`);
    }
    if (!hasMd) {
      invalid(mutate ? 'stub_creation_failed' : 'missing_contract_md', `endpoint ${key} รู้ identity แต่ไม่มี MD${mutate ? ' แม้ผ่าน init --all แล้ว' : ' (--no-mutate จึงไม่สร้าง stub)'}`);
    }
  }
  if (!mutate) {
    for (const [key, d] of discovery) {
      const rel = deps.contractRelPath({ app_id: d.app_id, method: d.method, endpoint_id: d.endpoint_id });
      if (!mdFiles.some((f) => f.rel === rel)) {
        invalid('missing_contract_md', `endpoint ${key} รู้ identity แต่ไม่มี MD (--no-mutate จึงไม่สร้าง stub)`, { contract_path: `${relContractsBase}/${rel}` });
      }
    }
  }

  // 7) digests + approval + separation ต่อ endpoint
  const signers = normalizePolicySigners(policy);
  const policyForVerifier = {
    zones: {
      2: { signers: signers.zone2 },
      3: { signers: signers.zone3 },
    },
  };
  const repositoryNodeId = policy?.repository?.node_id ?? null;
  const sameOperatorNodeIds = signers.sameOperatorNodeIds;
  // fetchReview default: ผูกกับ repository ของ policy — gh ใช้ไม่ได้ → throw → verifyZoneApproval
  // คืน APPROVAL_UNVERIFIED (มติ 14: ตรวจไม่ได้ไม่ใช่ invalid)
  const fetchReview =
    deps.fetchReview ||
    (({ pr_id, review_id }) => {
      const [owner, repo] = String(policy?.repository?.full_name ?? '/').split('/');
      return deps.githubFetchReview({ owner, repo, pr_id, review_id });
    });
  // แหล่งรับรอง: ไม่มี key = github ตามเดิม · advisor-receipt = opt-in · ค่าอื่น fail closed
  // ไม่มี key = github (output เดิมทุก byte) · มี key แล้วค่าเป็น null/ว่าง/ไม่รู้จัก = fail closed
  const hasApprovalSource = policy?.approval != null && typeof policy.approval === 'object'
    && Object.prototype.hasOwnProperty.call(policy.approval, 'source');
  const approvalSource = hasApprovalSource ? policy.approval.source : 'github';
  if (!['github', 'advisor-receipt'].includes(approvalSource)) {
    invalid('policy_invalid', `contract-policy.yml approval.source=${approvalSource} ไม่รู้จัก (github | advisor-receipt)`);
  }
  const advisorPolicy = {
    zones: {
      2: { seats: policy?.approval?.zone2_seats ?? [] },
      3: { seats: policy?.approval?.zone3_seats ?? [] },
    },
  };
  const verifyApproval = async (args) => {
    if (approvalSource === 'advisor-receipt') {
      // หลักฐานต้อง commit ที่ HEAD และ working tree ต้องไม่ต่าง — ไม่อ่านที่ reviewed_commit
      // เพราะ outbox ถูกเขียนหลัง commit ที่รีวิว · gitOps ไม่รองรับ = ตรวจไม่ได้ (UNVERIFIED)
      const canGit = typeof gitOps.readFileBytesAtCommit === 'function'
        && typeof gitOps.commitExists === 'function'
        && typeof gitOps.isFileCleanAtHead === 'function';
      return deps.verifyAdvisorApproval({
        ...args,
        policy: advisorPolicy,
        readFile: canGit ? (rel) => {
          const worktree = deps.readReviewFile(repoRoot, rel);
          const committed = gitOps.readFileBytesAtCommit(rel, 'HEAD');
          if (committed == null) throw new Error(`${rel} ไม่ได้ commit ที่ HEAD`);
          if (!Buffer.from(committed).equals(worktree)) throw new Error(`${rel} ใน working tree ต่างจากที่ commit ที่ HEAD`);
          if (!gitOps.isFileCleanAtHead(rel)) {
            throw new Error(`${rel} ไม่สะอาดเมื่อเทียบกับ HEAD (staged หรือเปลี่ยน filemode)`);
          }
          return Buffer.from(committed);
        } : null,
        commitExists: canGit ? (sha) => gitOps.commitExists(sha) : null,
      });
    }
    if (approvalSource !== 'github') {
      return { status: 'INVALID_APPROVAL', reasons: [`approval.source=${approvalSource} ไม่รู้จัก`], verified: false };
    }
    if (args.approvalRef?.provider === 'advisor-receipt') {
      return { status: 'INVALID_APPROVAL', reasons: ['approval_ref เป็น advisor-receipt แต่ policy ไม่ได้เปิด approval.source: advisor-receipt'], verified: false };
    }
    return deps.verifyZoneApproval({ ...args, fetchReview });
  };
  const approvalByEndpoint = {};
  let anyApprovalChecked = false;

  for (const er of endpointRecords) {
    const { fm, parsed, relContract, key } = er;

    // digests: source/test/bruno recompute ผ่าน buildFrontmatter ของ init (canonical เจ้าของเดียว — ล้มเหลวต้อง fail closed)
    if (er.inDiscovery) {
      let computed = null;
      try {
        computed = await deps.computeFrontmatter(repoRoot, fm.app_id, fm.endpoint, fm.domain ?? null, { contractsDir: options.contractsDir });
      } catch (err) {
        invalid('digest_recompute_failed', `${er.rel}: คำนวณ digest ใหม่ล้มเหลว — ${err.message}`, { contract_path: relContract });
      }
      if (!computed) {
        invalid('digest_recompute_failed', `${er.rel}: คำนวณ frontmatter digest ใหม่ไม่สำเร็จ (computeFrontmatter คืนค่า null)`, { contract_path: relContract });
      } else {
        for (const kind of ['source_digest', 'test_digest', 'bruno_digest']) {
          if (computed[kind] !== fm[kind]) {
            invalid('digest_mismatch', `${er.rel}: frontmatter ${kind}=${fm[kind]} แต่คำนวณใหม่ได้ ${computed[kind]} (init ควร refresh zone1 แล้ว)`, { contract_path: relContract });
          }
        }
      }
    }

    // certification (zone 2) — ผ่าน verifyZoneApproval ของ api-contract (verifier ชุดเดียว)
    const cert = deps.parseCertification(parsed.certificationText);
    const certValue = cert.state === 'present' ? cert.value : null;
    const currentMeaning = deps.meaningDigest(parsed.zone2Text);
    const currentPolicy = deps.policyDigest(policy);
    const currentZone2 = { source_digest: fm.source_digest, meaning_digest: currentMeaning, policy_digest: currentPolicy };
    if (!approvalByEndpoint[key]) approvalByEndpoint[key] = { md_sha256: er.mdSha256, meaning: null, evidence: {} };

    let certificationInput = null;
    let verifyZone2 = { status: 'NONE', reasons: [] };
    if (certValue && !er.certSchemaInvalid) {
      const expected = {
        schema_version: deps.PAYLOAD_SCHEMA_VERSION,
        repository_node_id: repositoryNodeId,
        app_id: fm.app_id,
        endpoint: fm.endpoint,
        domain: fm.domain ?? null,
        zone: 2,
        reviewed_commit: certValue.reviewed_commit,
        policy_digest: certValue.policy_digest,
        digests: { source_digest: certValue.certified_against, meaning_digest: certValue.meaning_digest },
      };
      verifyZone2 = await verifyApproval({
        zone: 2,
        expected,
        currentDigests: currentZone2,
        approvalRef: certValue.approval_ref,
        policy: policyForVerifier,
        zone2History: [],
      });
      anyApprovalChecked = anyApprovalChecked || ['CERTIFIED', 'STALE', 'INVALID_APPROVAL'].includes(verifyZone2.status);
      if (verifyZone2.status === 'INVALID_APPROVAL') {
        invalid('invalid_approval', `${er.rel}: ${verifyZone2.reasons.join('; ')} (zone 2)`, { contract_path: relContract });
      }
      if (certValue.certified_against !== fm.source_digest) {
        statusFinding('meaning_stale', `${er.rel}: certified_against ≠ source_digest ปัจจุบัน`, { contract_path: relContract });
      }
      if (certValue.meaning_digest !== currentMeaning) {
        statusFinding('meaning_stale', `${er.rel}: meaning_digest ที่เซ็น ≠ zone 2 ปัจจุบัน`, { contract_path: relContract });
      }
      if (certValue.policy_digest !== currentPolicy) {
        statusFinding('meaning_stale', `${er.rel}: policy_digest ที่เซ็น ≠ contract-policy.yml ปัจจุบัน`, { contract_path: relContract });
      }
      // STALE จาก verify = approval จริงแต่ digest ที่เซ็นเปลี่ยน — authenticity ยัง valid
      const z2State = verifyZone2.status === 'CERTIFIED' || verifyZone2.status === 'STALE'
        ? 'valid'
        : verifyZone2.status === 'INVALID_APPROVAL' ? 'invalid_approval' : 'approval_unverified';
      certificationInput = {
        approval: { state: z2State, reason: verifyZone2.reasons.join('; ') || undefined },
        digestMatch: {
          source: certValue.certified_against === fm.source_digest,
          meaning: certValue.meaning_digest === currentMeaning,
          policy: certValue.policy_digest === currentPolicy,
        },
      };
      approvalByEndpoint[key].meaning = {
        state: z2State,
        reason: verifyZone2.reasons.join('; ') || undefined,
        policyDigestMatch: certificationInput.digestMatch.policy,
        payload_digest: certValue.approval_ref?.payload_digest ?? null,
      };
    }

    // evidence records (zone 3) + separation of duties (มติ 15: เทียบประวัติ zone2 ทั้ง git history)
    const { signers: zone2History, complete: historyComplete, policyDigests: historicalPolicyDigests } =
      collectZone2SignerHistory(er.relContract, parsed, gitOps, deps);
    const records = deps.parseEvidence(parsed.sections.get('Evidence') ?? '');
    const evidenceRecords = [];
    for (let idx = 0; idx < records.length; idx += 1) {
      const r = records[idx];
      const evLabel = `Evidence[${idx}]`;
      const evSchemaInvalid = (er.schemaErrors || []).some((e) => e.startsWith(evLabel));
      let evPolicyDigest = r.policy_digest ?? certValue?.policy_digest ?? currentPolicy;
      let approval = { state: 'approval_unverified', reason: 'ไม่มี approval_ref หรือ author_node_id' };
      if (evSchemaInvalid) {
        approval = { state: 'invalid_approval', reason: 'schema ของ evidence approval_ref ไม่ถูกต้อง' };
      } else if (r.approval_ref && (r.approval_ref.author_node_id || r.approval_ref.seat)) {
        const runEvVerify = async (pDigest) => verifyApproval({
          zone: 3,
          expected: {
            schema_version: deps.PAYLOAD_SCHEMA_VERSION,
            repository_node_id: repositoryNodeId,
            app_id: fm.app_id,
            endpoint: fm.endpoint,
            domain: fm.domain ?? null,
            zone: 3,
            reviewed_commit: r.revision,
            policy_digest: pDigest,
            digests: {
              source_digest: r.source_digest,
              meaning_digest: r.meaning_digest,
              evidence_digest: deps.evidenceDigest(r),
            },
          },
          // คีย์ชุดเดียวกับ expected.digests ของ payload — freshness ของ test/bruno
          // ผมตรวจเองใน evaluateEvidenceStatus (เทียบ record กับ fm digests ปัจจุบัน)
          currentDigests: {
            source_digest: fm.source_digest,
            meaning_digest: currentMeaning,
            evidence_digest: deps.evidenceDigest(r),
            policy_digest: currentPolicy,
          },
          approvalRef: r.approval_ref,
          policy: policyForVerifier,
          zone2History,
        });
        let verify = await runEvVerify(evPolicyDigest);
        if (r.policy_digest == null && verify.status === 'INVALID_APPROVAL') {
          for (const oldP of historicalPolicyDigests) {
            if (oldP === evPolicyDigest) continue;
            const retryVerify = await runEvVerify(oldP);
            if (retryVerify.status === 'CERTIFIED' || retryVerify.status === 'STALE') {
              verify = retryVerify;
              evPolicyDigest = oldP;
              break;
            }
          }
        }
        anyApprovalChecked = anyApprovalChecked || ['CERTIFIED', 'STALE', 'INVALID_APPROVAL'].includes(verify.status);
        // same-operator accounts (แผนข้อ 13): บัญชีบนเครื่องเดียวกับ zone2 signer
        // เซ็น zone 3 ไม่ได้แม้ node_id ต่างกัน — กันสลับบัญชีเซ็นสอง zone
        const sameOperatorViolation =
          sameOperatorNodeIds.includes(r.approval_ref.author_node_id) && zone2History.length > 0;
        if (sameOperatorViolation && (verify.status === 'CERTIFIED' || verify.status === 'STALE')) {
          verify.status = 'INVALID_APPROVAL';
          verify.reasons = [...verify.reasons, 'ผู้เซ็นอยู่ใน same_operator_node_ids ของ policy — ไม่เป็น reviewer อิสระ'];
        }
        if (verify.status === 'INVALID_APPROVAL') {
          invalid('invalid_approval', `${er.rel}: ${verify.reasons.join('; ')} (zone 3 record ${r.id})`, { contract_path: relContract });
        }
        if (!historyComplete && (verify.status === 'CERTIFIED' || verify.status === 'STALE')) {
          approval = {
            state: 'approval_unverified',
            reason: 'ประวัติ git ของสัญญาไม่ครบ (อ่านประวัติผู้เซ็น zone 2 ได้ไม่สมบูรณ์ หรือเป็น shallow clone — fail closed)',
          };
        } else {
          approval = {
            state: verify.status === 'CERTIFIED' || verify.status === 'STALE' ? 'valid' : verify.status === 'INVALID_APPROVAL' ? 'invalid_approval' : 'approval_unverified',
            reason: verify.reasons.join('; ') || undefined,
          };
        }
      }
      const artifactVerified = verifyArtifact(r, repoRoot);
      if (evPolicyDigest !== currentPolicy) {
        statusFinding('evidence_policy_stale', `${er.rel}: evidence ${r.id} policy_digest ที่เซ็น ≠ contract-policy.yml ปัจจุบัน`, { contract_path: relContract });
      }
      approvalByEndpoint[key].evidence[r.id] = {
        state: approval.state,
        ...(approval.reason ? { reason: approval.reason } : {}),
        artifactVerified,
        payload_digest: r.approval_ref?.payload_digest ?? null,
        policy_digest: evPolicyDigest,
        policyDigestMatch: evPolicyDigest === currentPolicy,
        artifact: r.artifact ?? null,
      };
      evidenceRecords.push({
        id: r.id,
        case_ids: r.case_ids ?? [],
        scope: r.scope ?? null,
        environment: r.environment ?? null,
        verdict: r.verdict,
        supersedes: r.supersedes ?? null,
        approval,
        artifactVerified,
        source_digest: r.source_digest,
        meaning_digest: r.meaning_digest,
        test_digest: r.test_digest,
        bruno_digest: r.bruno_digest,
        policy_digest: evPolicyDigest,
      });
    }

    er.meaning = evaluateMeaningStatus({
      schemaValid: true, // schema fail ไปแล้วเป็น invalid findings; สถานะหน้ายังประเมินได้
      extractionState: fm.extraction?.state,
      certification: certificationInput,
    });
    er.evidence = evaluateEvidenceStatus({
      records: evidenceRecords,
      current: {
        source_digest: fm.source_digest,
        meaning_digest: currentMeaning,
        test_digest: fm.test_digest,
        bruno_digest: fm.bruno_digest,
        policy_digest: currentPolicy,
      },
      requiredCaseIds: extractRequiredCaseIds(parsed.sections.get('Test Cases') ?? ''),
    });
  }

  // 8) สรุป + inventory
  const runtimeChecks = new Set(
    endpointRecords.map((r) => r.fm.extraction?.runtime_check).filter((v) => v != null),
  );
  const runtimeCheck = runtimeChecks.has('mismatch')
    ? 'mismatch'
    : runtimeChecks.has('not_run') || runtimeChecks.size === 0 ? 'not_run' : 'matched';
  const hasUnresolvedEndpoints = endpointRecords.some((r) => r.fm.extraction?.state !== 'resolved_static');
  const badge =
    runtimeCheck === 'matched' && unresolvedCandidates.length === 0 && !hasUnresolvedEndpoints
      ? 'INVENTORY_COMPLETE'
      : 'INVENTORY_UNRESOLVED';
  const sourceInputPaths = collectExtractorInputPaths(repoRoot, extractOutput, endpointRecords);

  return {
    valid: !findings.some((f) => f.severity === 'invalid'),
    generated_at: new Date().toISOString(),
    extractor_version: extractOutput.extractor_version ?? null,
    skill_source: deps.skillSource ?? { verifier: 'injected', extractor: 'injected' },
    actions,
    findings,
    endpoints: endpointRecords.map((r) => ({
      contract_path: r.relContract,
      endpoint_id: r.endpoint_id,
      app_id: r.fm.app_id,
      endpoint: r.fm.endpoint,
      meaning: r.meaning,
      evidence: r.evidence,
    })),
    inventory: {
      badge,
      runtime_check: runtimeCheck,
      counts: {
        found: discovery.size + unresolvedCandidates.length,
        has_contract: endpointRecords.length,
        meaning_certified: endpointRecords.filter((r) => r.meaning?.status === 'CERTIFIED').length,
        evidence_pass: endpointRecords.filter((r) => r.evidence?.status === 'PASS').length,
        unresolved_candidates: unresolvedCandidates.length,
      },
      unresolved_candidates: unresolvedCandidates,
    },
    approval: {
      // มติ 14: ไม่รับจาก cache — เวลานี้คือเวลาที่ตรวจจริงรอบนี้ (null = ยังไม่มี approval ให้ตรวด/ตรวจไม่ได้ทั้งหมด)
      verified_at: anyApprovalChecked ? new Date().toISOString() : null,
      ...(hasApprovalSource ? { source: approvalSource } : {}),
      policy_digest: deps.policyDigest(policy),
      source_revision: gitOps.headRevision?.() ?? null,
      working_tree_dirty: gitOps.isDirty?.() ?? null,
      worktree_digest: gitOps.worktreeDigest?.() ?? null,
      source_inputs: {
        paths: sourceInputPaths,
        digest: computeInputFilesDigest(repoRoot, sourceInputPaths),
      },
      byEndpoint: approvalByEndpoint,
    },
  };
}

// ประวัติ zone-2 signer ของ endpoint จาก MD ปัจจุบัน + git history ทั้งหมดที่แตะไฟล์นี้ (มติ 15)
function collectZone2SignerHistory(relContract, currentParsed, gitOps, deps) {
  const signers = [];
  const policyDigests = new Set();
  let complete = true;
  const collect = (parsed) => {
    const cert = deps.parseCertification(parsed.certificationText);
    if (cert.state === 'present') {
      if (cert.value?.policy_digest) policyDigests.add(cert.value.policy_digest);
      if (cert.value?.approval_ref?.author_node_id) {
        signers.push({ author_node_id: cert.value.approval_ref.author_node_id });
      } else if (cert.value?.approval_ref?.seat) {
        signers.push({ seat: cert.value.approval_ref.seat });
      }
    }
  };
  try {
    collect(currentParsed);
  } catch { /* cert block เสีย — จับเป็น schema error ที่อื่น */ }
  if (typeof gitOps.isShallow !== 'function' || gitOps.isShallow() !== false) {
    complete = false;
  }
  const historyEntries =
    typeof gitOps.listFileHistory === 'function'
      ? gitOps.listFileHistory(relContract)
      : gitOps.listCommitsTouching(relContract)?.map((commit) => ({ commit, filePath: relContract, isTopLevel: false }));
  if (historyEntries == null) {
    complete = false;
    return { signers, complete, policyDigests };
  }
  for (const entry of historyEntries) {
    const text = entry.isTopLevel && typeof gitOps.readFileAtCommitTop === 'function'
      ? gitOps.readFileAtCommitTop(entry.filePath, entry.commit)
      : gitOps.readFileAtCommit(entry.filePath, entry.commit);
    if (text == null) {
      complete = false;
      continue;
    }
    try {
      collect(deps.parseContract(text));
    } catch {
      complete = false;
    }
  }
  return { signers, complete, policyDigests };
}

// ---- CLI --------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { repoRoot: null, contractsDir: null, trustedPolicyRef: null, noMutate: false, strictDiagrams: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    // --root เป็นชื่อแทนของ --repo (ผู้เรียกภายนอก เช่น gate ของ workflow ใช้ --root)
    if (argv[i] === '--repo' || argv[i] === '--root') {
      if (i + 1 >= argv.length) throw new Error(`${argv[i]} ต้องระบุพาธ`);
      args.repoRoot = argv[++i];
    } else if (argv[i] === '--contracts-dir') {
      if (i + 1 >= argv.length) throw new Error('--contracts-dir ต้องระบุพาธ');
      args.contractsDir = argv[++i];
    } else if (argv[i] === '--trusted-policy-ref') {
      if (i + 1 >= argv.length) throw new Error('--trusted-policy-ref ต้องระบุ git ref');
      args.trustedPolicyRef = argv[++i];
    } else if (argv[i] === '--no-mutate') args.noMutate = true;
    else if (argv[i] === '--strict-diagrams') args.strictDiagrams = true;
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
    process.stderr.write(`validate: ${err.message}\nการใช้งาน: validate.mjs [--repo <root> | --root <root>] [--contracts-dir <dir>] [--trusted-policy-ref <ref>] [--no-mutate] [--strict-diagrams]\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(
      'การใช้งาน: validate.mjs [--repo <root> | --root <root>] [--contracts-dir <dir>] [--trusted-policy-ref <ref>] [--no-mutate] [--strict-diagrams]\n' +
        '  --repo, --root         รากของ repo (default: working directory ปัจจุบัน / process.cwd())\n' +
        '  --contracts-dir        โฟลเดอร์เก็บสัญญา (default: docs/api/contracts)\n' +
        '  --trusted-policy-ref   git ref ของ base branch สำหรับตรวจเทียบ docs/api/contract-policy.yml\n' +
        '  --no-mutate            ไม่สร้าง stub/ไม่ refresh zone1 (โหมดตรวจอย่างเดียว — endpoint ที่ขาด MD จะเป็น invalid)\n' +
        '  --strict-diagrams      ตรวจ syntax, @trace และห้าม external URL ในบล็อก mermaid ของ Sequence/Flow\n' +
        'รายงาน JSON ออกที่ stdout; exit 0=valid, 1=invalid, 2=operational error\n',
    );
    process.exit(0);
  }
  let report;
  try {
    report = await runValidation({
      repoRoot: args.repoRoot || undefined,
      contractsDir: args.contractsDir || undefined,
      trustedPolicyRef: args.trustedPolicyRef || undefined,
      mutate: !args.noMutate,
      strictDiagrams: args.strictDiagrams,
    });
  } catch (err) {
    process.stderr.write(`validate: operational error — ${err.message}\n`);
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.operational_error) {
    process.stderr.write(`validate: ${report.operational_error}\n`);
    process.exit(2);
  }
  const invalidCount = report.findings.filter((f) => f.severity === 'invalid').length;
  if (!report.valid) {
    process.stderr.write(`validate: INVALID — ${invalidCount} invalid findings (ดูรายการใน JSON บน stdout)\n`);
    process.exit(1);
  }
  process.stderr.write(
    `validate: OK — ${report.inventory.counts.has_contract} contracts, ` +
      `${report.inventory.counts.unresolved_candidates} unresolved, badge ${report.inventory.badge}\n`,
  );
  process.exit(0);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
