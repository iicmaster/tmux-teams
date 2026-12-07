#!/usr/bin/env node
// entrypoint extract — inventory ทั้ง repo ออก JSON รูปตายตัว (landing order ข้อแรกของ build)
// รูป output (ห้ามเปลี่ยนโดยไม่แจ้งเจ้าของ interface ทั้งสามคน):
// {
//   extractor_version: string,
//   apps: [{app_id, stack_kind, routes: [{method, path, endpoint, endpoint_id,
//             declarations, handler, middleware, aliases, implicit_from, ...}]}],
//   spa_callers: [{spa, kind, factory, file, line, method, path_template}],
//   observed_external: [{path, callers: [...], destination: 'unresolved'}]
// }
import { writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { endpointId } from '../lib/endpoint-id.mjs';
import { extractLaravel } from '../lib/extract-laravel.mjs';
import { extractCi3 } from '../lib/extract-ci3.mjs';
import { extractGo } from '../lib/extract-go.mjs';
import { extractSpaCallers } from '../lib/spa-callers.mjs';
import { loadRepoConfig } from '../lib/repo-config.mjs';

export const STACK_EXTRACTORS = Object.freeze({
  laravel: extractLaravel,
  ci3: extractCi3,
  go: extractGo,
});

export function extractApp(repoRoot, appCfg) {
  const fn = STACK_EXTRACTORS[appCfg.stack];
  if (!fn) {
    throw new Error(`ไม่รองรับ stack "${appCfg.stack}" ของ app "${appCfg.app_id}" (รองรับ: ${Object.keys(STACK_EXTRACTORS).join(', ')})`);
  }
  return fn(repoRoot, appCfg.root, appCfg.app_id);
}

export function extractAll(repoRoot) {
  const cfg = loadRepoConfig(repoRoot);
  const extractedApps = [];
  for (const appCfg of cfg.apps) {
    extractedApps.push(extractApp(repoRoot, appCfg));
  }

  const apps = [];
  for (const app of extractedApps) {
    const routes = app.routes.map((r) => ({
      method: r.method,
      path: r.path,
      endpoint: r.endpoint,
      endpoint_id: endpointId({ app_id: app.app_id, domain: r.domain, method: r.method, path: r.path }),
      domain: r.domain ?? null,
      declarations: r.declarations,
      handler: r.handler,
      middleware: r.middleware,
      aliases: r.aliases,
      implicit_from: r.implicit_from ?? null,
      route_name: r.route_name ?? null,
      state: r.state,
      reasons: r.reasons ?? [],
      tests: r.tests,
      test_files: r.test_files,
      test_binding: r.test_binding,
      bruno: r.bruno,
      files: r.files,
      runtime_check: app.runtime_check,
    }));
    const unresolvedRegistrations = [
      ...(Array.isArray(app.unresolved_registrations) ? app.unresolved_registrations : []),
      ...(Array.isArray(app.problems) ? app.problems : []),
    ];
    apps.push({
      app_id: app.app_id,
      stack_kind: app.stack_kind,
      extractor_version: app.extractor_version,
      routes,
      ...(unresolvedRegistrations.length > 0 ? { unresolved_registrations: unresolvedRegistrations } : {}),
      ...(Array.isArray(app.problems) && app.problems.length > 0 ? { problems: app.problems } : {}),
    });
  }

  const routeInventory = apps.flatMap((app) => app.routes.map((r) => ({ app_id: app.app_id, method: r.method, path: r.path })));
  const spa = extractSpaCallers(repoRoot, routeInventory, cfg.spa_roots);

  return {
    extractor_version: cfg.extractor_version,
    apps,
    spa_callers: spa.spa_callers,
    observed_external: spa.observed_external,
  };
}

function parseArgs(argv) {
  const out = { repoRoot: null, outFile: null, pretty: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo' || a === '--root') {
      if (i + 1 >= argv.length) throw new Error(`${a} ต้องระบุพาธ`);
      out.repoRoot = argv[++i];
    } else if (a === '--out') {
      if (i + 1 >= argv.length) throw new Error('--out ต้องระบุไฟล์ปลายทาง');
      out.outFile = argv[++i];
    } else if (a === '--pretty') {
      out.pretty = true;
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
    process.stderr.write(`extract: ${e.message}\nusage: node extract.mjs <repo-root> [--repo <root> | --root <root>] [--out <file>] [--pretty]\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write('usage: node extract.mjs <repo-root> [--repo <root> | --root <root>] [--out <file>] [--pretty]\n');
    process.exit(0);
  }
  const repoRoot = args.repoRoot;
  if (!repoRoot) {
    process.stderr.write('usage: node extract.mjs <repo-root> [--repo <root> | --root <root>] [--out <file>] [--pretty]\n');
    process.exit(2);
  }
  const outFile = args.outFile;
  const pretty = args.pretty;

  let result;
  try {
    result = extractAll(repoRoot);
  } catch (e) {
    process.stderr.write(`extract ล้มเหลว: ${e.message}\n`);
    process.exit(1);
  }
  const json = pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result);
  if (outFile) {
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, `${json}\n`);
    process.stdout.write(`${outFile}\n`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

const invoked = process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invoked) {
  main();
}
