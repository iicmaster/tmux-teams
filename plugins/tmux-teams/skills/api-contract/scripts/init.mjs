#!/usr/bin/env node
// entrypoint init — สร้าง/refresh stub contract หนึ่ง endpoint (มติ 3 / แผนข้อ 3, 23)
//   - ไฟล์มีอยู่ → regenerate zone 1 แบบ atomic ผ่าน lib/md-io.mjs (รักษา body bytes)
//   - ไฟล์ไม่มี → สร้าง stub: zone 1 จาก extractor + body stub ทุก heading พร้อมเหตุผล
// digest ทั้งหมดคำนวณผ่าน lib/canonical.mjs เท่านั้น (เจ้าของเดียวตามมติ 7)
// ไม่แตะ composer/vendor ของแอป ไม่แก้โค้ดระบบเดิม
import { readFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { endpointId, contractRelPath } from '../lib/endpoint-id.mjs';
import {
  sourceDigest, testDigest, brunoDigest, sha256Hex,
} from '../lib/canonical.mjs';
import { extractApp } from './extract.mjs';
import { assertContainedPath, loadRepoConfig, joinRepoRel } from '../lib/repo-config.mjs';
import { regenerateZone1, writeNewContract } from '../lib/md-io.mjs';
import { buildStubBody, SCHEMA_VERSION, collectCitedFiles, parseContract } from '../lib/contract-schema.mjs';

/** ไฟล์ dependency ที่ hash ลง source manifest — missing ต้องเป็น unresolved ไม่ใช่หายเงียบ */
function hashDependencies(repoRoot, paths) {
  const deps = [];
  const missing = [];
  for (const p of [...new Set(paths)].sort()) {
    const abs = assertContainedPath(repoRoot, p, 'dependency file');
    if (existsSync(abs)) {
      if (!statSync(abs).isFile()) {
        throw new Error(`dependency file ต้องเป็น regular file: ${p}`);
      }
      deps.push({ path: p, type: 'source', sha256: sha256Hex(readFileSync(abs)) });
    } else missing.push(p);
  }
  deps.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { deps, missing };
}

/**
 * ไฟล์หลักฐานที่ zone 2 ของสัญญา (ถ้ามี) อ้างจริง — เป็น closure อีกชั้นของ source manifest
 * (Winston: "ขยายการรวบรวม dependency ของ extractor เดิมให้เก็บไฟล์ที่ cite และ hash จริง"
 *  — DDL/view เป็นหลักฐานที่คนเลือกอ้าง เครื่องมือไม่รู้ว่าตารางไหนอยู่ในไฟล์ไหน)
 * อ่านจากไฟล์จริงเท่านั้น — frontmatter เป็นของ machine-owned ห้ามแก้ด้วยมือ
 */
function collectCitedFilesOf(contractAbs) {
  if (!existsSync(contractAbs)) return [];
  try {
    return collectCitedFiles(parseContract(readFileSync(contractAbs, 'utf8')));
  } catch {
    return []; // ไฟล์ยัง parse ไม่ได้ → validate จะรายงานแยก (ไม่เดา)
  }
}

/**
 * สร้าง frontmatter object ของหนึ่ง route จากผล extractor
 */
export function buildFrontmatter(repoRoot, app, route, { composerProjections = [], citedFiles = [] } = {}) {
  const relHandler = route.handler?.file ?? null;
  const appRoot = app.app_root ?? app.app_id;
  const isLaravel = (app.stack_kind ?? '').startsWith('laravel');
  const laravelShared = isLaravel
    ? [joinRepoRel(appRoot, 'app/Http/Kernel.php'), joinRepoRel(appRoot, 'app/Providers/RouteServiceProvider.php')]
      .filter((p) => existsSync(join(repoRoot, p)))
    : [];
  const depPaths = [
    ...route.declarations.map((d) => d.file),
    ...(relHandler && relHandler !== route.declarations[0].file ? [relHandler] : []),
    ...laravelShared,
    ...route.files,
    ...citedFiles,
  ];
  const { deps, missing } = hashDependencies(repoRoot, depPaths);

  const composerFiles = isLaravel ? [joinRepoRel(appRoot, 'composer.json'), joinRepoRel(appRoot, 'composer.lock')] : [];
  const composerDeps = composerFiles
    .map((p) => ({ p, abs: assertContainedPath(repoRoot, join(repoRoot, p), 'composer file') }))
    .filter(({ abs }) => existsSync(abs) && statSync(abs).isFile())
    .map(({ p, abs }) => ({ path: p, type: 'composer', sha256: sha256Hex(readFileSync(abs)) }));

  const reasons = [...(route.reasons ?? [])];
  for (const p of missing) {
    reasons.push({ code: 'dependency_missing', location: p, detail: 'ไฟล์ dependency ที่ extractor ชี้ ไม่พบใน working tree — hash ไม่ครบ' });
  }

  const identity = {
    app_id: app.app_id,
    domain: route.domain ?? null,
    method: route.method,
    path: route.path,
  };
  const endpoint = route.endpoint;

  const sourceManifest = {
    identity: { app_id: identity.app_id, domain: identity.domain, endpoint },
    route_facts: {
      method: route.method,
      path: route.path,
      declarations: route.declarations,
      handler: route.handler,
      middleware: route.middleware,
      implicit_from: route.implicit_from ?? null,
      aliases: route.aliases,
    },
    extractor_version: app.extractor_version,
    dependencies: [...deps, ...composerDeps],
    composer_projections: composerProjections,
    unresolved: reasons.map((r) => ({ code: r.code, location: r.location, detail: r.detail })),
  };

  const testFilesAbs = route.test_files ?? [];
  const testHashed = [];
  for (const p of testFilesAbs) {
    const abs = assertContainedPath(repoRoot, p, 'test file');
    if (existsSync(abs)) {
      if (!statSync(abs).isFile()) throw new Error(`test file ต้องเป็น regular file: ${p}`);
      testHashed.push({ path: p, type: 'test_support', sha256: sha256Hex(readFileSync(abs)) });
    }
  }
  const runnerDeps = isLaravel
    ? (composerProjections.find((x) => x.kind === 'composer-json-dev')?.require_dev ?? {})
    : {};
  const testManifest = {
    binding: route.test_binding,
    tests: (route.tests ?? []).slice().sort((a, b) => (a.id < b.id ? -1 : 1)),
    test_files: testHashed,
    runner: { kind: 'phpunit', dependencies: runnerDeps },
    ...(route.test_binding === 'unresolved' && route.test_binding_reason
      ? { note: route.test_binding_reason }
      : {}),
  };

  return {
    schema_version: SCHEMA_VERSION,
    app_id: identity.app_id,
    endpoint,
    domain: identity.domain,
    route: {
      name: route.route_name ?? null,
      declarations: route.declarations,
      handler: route.handler,
      implicit_from: route.implicit_from ?? null,
    },
    middleware: {
      global: route.middleware?.global ?? [],
      declared: route.middleware?.declared ?? [],
      expanded: route.middleware?.expanded ?? [],
      priority: route.middleware?.priority ?? [],
    },
    files: [...new Set([...depPaths, ...composerFiles])].filter((p) => existsSync(join(repoRoot, p))).sort(),
    tests: route.tests ?? [],
    test_files: testFilesAbs,
    test_binding: route.test_binding,
    bruno: route.bruno ?? 'absent', // ตรวจจริงทั้ง repo แล้วไม่มี *.bru (ReconFacts)
    source_digest: sourceDigest(sourceManifest),
    test_digest: testDigest(testManifest),
    bruno_digest: brunoDigest(route.bruno ?? 'absent', null),
    extractor_version: app.extractor_version,
    extraction: {
      state: reasons.length === 0 ? 'resolved_static' : 'unresolved',
      reasons,
      runtime_check: route.runtime_check ?? 'not_run',
    },
  };
}

/** รัน extractor ของ app ที่ระบุ แล้วคืน route ที่ตรง endpoint (+ domain ถ้าระบุ; undefined = ยังไม่ระบุ) */
export function findRoute(repoRoot, appId, endpoint, domain = undefined) {
  const cfg = loadRepoConfig(repoRoot);
  const matched = cfg.apps.find((a) => a.app_id === appId);
  if (!matched) {
    throw new Error(`ไม่พบ app_id "${appId}" ในการกำหนดค่า/auto-detect ของ repo`);
  }
  const app = extractApp(repoRoot, matched);
  if (domain !== undefined) {
    const route = app.routes.find((r) => r.endpoint === endpoint && (r.domain ?? null) === domain);
    return { app, route };
  }
  const matches = app.routes.filter((r) => r.endpoint === endpoint);
  if (matches.length > 1) {
    const domains = matches.map((r) => (r.domain === null || r.domain === undefined ? '(null)' : r.domain)).join(', ');
    throw new Error(`พบ endpoint "${endpoint}" ของ "${appId}" หลาย domain (${domains}) — กรุณาระบุ --domain`);
  }
  return { app, route: matches[0] };
}

/**
 * init หนึ่ง endpoint
 * @returns {{status: 'created'|'refreshed'|'unchanged', path: string}}
 */
export function initEndpoint(repoRoot, appId, endpoint, { contractsDir, shortName, domain = undefined } = {}) {
  const resolvedContractsDir = assertContainedPath(repoRoot, contractsDir ?? join('docs', 'api', 'contracts'), '--contracts-dir');
  const { app, route } = findRoute(repoRoot, appId, endpoint, domain);
  if (!route) {
    throw new Error(`ไม่พบ endpoint "${endpoint}" ใน inventory ของ app "${appId}" — ห้ามสร้าง endpoint ที่ extractor ไม่รู้จัก`);
  }
  const id = endpointId({ app_id: appId, domain: route.domain, method: route.method, path: route.path });
  const rel = contractRelPath({ app_id: appId, method: route.method, endpoint_id: id });
  const abs = assertContainedPath(repoRoot, join(resolvedContractsDir, rel), 'contract file');

  const composerProjections = (app.stack_kind ?? '').startsWith('laravel') ? app.composer_projections : [];
  const citedFiles = collectCitedFilesOf(abs);
  const frontmatter = buildFrontmatter(repoRoot, app, route, { composerProjections, citedFiles });

  if (existsSync(abs)) {
    const res = regenerateZone1({ path: abs, frontmatter });
    return { status: res.unchanged ? 'unchanged' : 'refreshed', path: abs, rel };
  }
  writeNewContract({ path: abs, frontmatter, body: buildStubBody(endpoint, shortName ?? '') });
  return { status: 'created', path: abs, rel };
}

// ─── CLI ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { repoRoot: null, all: false, app: undefined, endpoint: undefined, domain: undefined, contractsDir: undefined, shortName: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo' || a === '--root') {
      if (i + 1 >= argv.length) throw new Error(`${a} ต้องระบุพาธ`);
      out.repoRoot = argv[++i];
    } else if (a === '--all') {
      out.all = true;
    } else if (a === '--app') {
      if (i + 1 >= argv.length) throw new Error('--app ต้องระบุ app_id');
      out.app = argv[++i];
    } else if (a === '--endpoint') {
      if (i + 1 >= argv.length) throw new Error('--endpoint ต้องระบุ endpoint');
      out.endpoint = argv[++i];
    } else if (a === '--domain') {
      if (i + 1 >= argv.length) throw new Error('--domain ต้องระบุ domain');
      const d = argv[++i];
      out.domain = d === 'null' ? null : d;
    } else if (a === '--contracts-dir') {
      if (i + 1 >= argv.length) throw new Error('--contracts-dir ต้องระบุพาธ');
      out.contractsDir = argv[++i];
    } else if (a === '--short-name') {
      if (i + 1 >= argv.length) throw new Error('--short-name ต้องระบุชื่อ');
      out.shortName = argv[++i];
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else if (!a.startsWith('--') && !out.repoRoot) {
      out.repoRoot = a;
    } else {
      throw new Error(`อาร์กิวเมนต์ไม่รู้จัก: ${a}`);
    }
  }
  return out;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`init: ${e.message}\nusage: node init.mjs <repo-root> --app <app_id> --endpoint "<METHOD /path>" [--domain <host>] [--contracts-dir docs/api/contracts] [--all]\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write('usage: node init.mjs <repo-root> --app <app_id> --endpoint "<METHOD /path>" [--domain <host>] [--contracts-dir docs/api/contracts] [--all]\n');
    process.exit(0);
  }
  const repoRoot = args.repoRoot;
  if (!repoRoot) {
    process.stderr.write('usage: node init.mjs <repo-root> --app <app_id> --endpoint "<METHOD /path>" [--domain <host>] [--contracts-dir docs/api/contracts] [--all]\n');
    process.exit(2);
  }

  try {
    const contractsDir = assertContainedPath(repoRoot, args.contractsDir ?? join('docs', 'api', 'contracts'), '--contracts-dir');
    if (args.all) {
      const cfg = loadRepoConfig(repoRoot);
      const apps = cfg.apps.map((appCfg) => extractApp(repoRoot, appCfg));
      let created = 0; let refreshed = 0; let unchanged = 0;
      const failures = [];
      for (const app of apps) {
        for (const route of app.routes) {
          try {
            const r = initEndpoint(repoRoot, app.app_id, route.endpoint, { contractsDir, domain: route.domain ?? null });
            if (r.status === 'created') created += 1;
            else if (r.status === 'refreshed') refreshed += 1;
            else unchanged += 1;
          } catch (e) {
            failures.push(`${route.endpoint}: ${e.message}`);
          }
        }
      }
      process.stdout.write(JSON.stringify({ created, refreshed, unchanged, failures }, null, 2) + '\n');
      if (failures.length > 0) process.exit(1);
      return;
    }
    if (!args.app || !args.endpoint) {
      process.stderr.write('ต้องระบุ --app และ --endpoint (หรือ --all)\n');
      process.exit(2);
    }
    const r = initEndpoint(repoRoot, args.app, args.endpoint, { contractsDir, shortName: args.shortName, domain: args.domain });
    process.stdout.write(`${r.status}: ${r.rel}\n`);
  } catch (e) {
    process.stderr.write(`init ล้มเหลว: ${e.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main();
}
