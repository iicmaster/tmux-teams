import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_EXTRACTOR_VERSION,
  assertContainedPath,
  loadRepoConfig,
  detectApps,
  detectSpaRoots,
} from '../../plugins/tmux-teams/skills/api-contract/lib/repo-config.mjs';
import { extractAll } from '../../plugins/tmux-teams/skills/api-contract/scripts/extract.mjs';
import { findRoute, initEndpoint } from '../../plugins/tmux-teams/skills/api-contract/scripts/init.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const EXTRACT_SCRIPT = path.join(REPO_ROOT, 'plugins/tmux-teams/skills/api-contract/scripts/extract.mjs');
const INIT_SCRIPT = path.join(REPO_ROOT, 'plugins/tmux-teams/skills/api-contract/scripts/init.mjs');
const PAYLOAD_SCRIPT = path.join(REPO_ROOT, 'plugins/tmux-teams/skills/api-contract/scripts/payload.mjs');
const VALIDATE_SCRIPT = path.join(REPO_ROOT, 'plugins/tmux-teams/skills/api-wiki/scripts/validate.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(base, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(base, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

test('auto-detect: root Laravel project (.) works without api-contract.config.json', (t) => {
  const root = makeTempDir('repo-cfg-root-laravel-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFiles(root, {
    'artisan': '#!/usr/bin/env php\n',
    'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }),
    'routes/api.php': "<?php\nRoute::get('/ping', 'PingController@show');\n",
    'routes/web.php': "<?php\n",
    'app/Http/Controllers/PingController.php': "<?php\nnamespace App\\Http\\Controllers;\nclass PingController {\n  public function show() {}\n}\n",
  });

  const cfg = loadRepoConfig(root);
  assert.equal(cfg.source, null);
  assert.equal(cfg.extractor_version, DEFAULT_EXTRACTOR_VERSION);
  assert.deepEqual(cfg.apps, [{ app_id: 'api', stack: 'laravel', root: '.' }]);
  assert.deepEqual(cfg.spa_roots, []);

  const extracted = extractAll(root);
  assert.equal(extracted.apps.length, 1);
  assert.equal(extracted.apps[0].app_id, 'api');
  const endpoints = extracted.apps[0].routes.map((r) => r.endpoint).sort();
  assert.deepEqual(endpoints, ['GET /api/ping', 'HEAD /api/ping']);
  assert.equal(extracted.apps[0].routes[0].handler.file, 'app/Http/Controllers/PingController.php');
});

test('auto-detect: multi-app (api/ Laravel + service/ CI3 + frontend/app SPA)', (t) => {
  const root = makeTempDir('repo-cfg-multi-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFiles(root, {
    'api/artisan': '#!/usr/bin/env php\n',
    'api/composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }),
    'api/routes/api.php': "<?php\nRoute::get('/health', function () { return 'ok'; });\n",
    'api/routes/web.php': "<?php\n",
    'service/application/config/routes.php': "<?php\n$route['default_controller'] = 'Welcome';\n",
    'service/application/controllers/Welcome.php': "<?php\nclass Welcome extends CI_Controller {\n  public function index() {}\n}\n",
    'frontend/app/home.js': "backendAPI.get('/health');\n",
  });

  const apps = detectApps(root);
  assert.deepEqual(apps, [
    { app_id: 'api', stack: 'laravel', root: 'api' },
    { app_id: 'service', stack: 'ci3', root: 'service' },
  ]);
  assert.deepEqual(detectSpaRoots(root), [{ spa: 'frontend', dir: 'frontend/app' }]);

  const extracted = extractAll(root);
  assert.deepEqual(extracted.apps.map((a) => a.app_id), ['api', 'service']);
  assert.ok(extracted.apps[0].routes.some((r) => r.endpoint === 'GET /api/health'));
  assert.ok(extracted.apps[1].routes.some((r) => r.endpoint === 'ANY /Welcome/index'));
  assert.ok(extracted.spa_callers.some((c) => c.path_template === '/health'));
});

test('explicit docs/api/api-contract.config.json overrides app_id, root, and extractor_version', (t) => {
  const root = makeTempDir('repo-cfg-explicit-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFiles(root, {
    'docs/api/api-contract.config.json': JSON.stringify({
      extractor_version: 'custom-v9',
      apps: [{ app_id: 'core-backend', stack: 'laravel', root: 'backend' }],
      spa_roots: [],
    }),
    'backend/artisan': '#!/usr/bin/env php\n',
    'backend/routes/api.php': "<?php\nRoute::post('/orders', function () {});\n",
    'backend/routes/web.php': "<?php\n",
  });

  const cfg = loadRepoConfig(root);
  assert.ok(cfg.source.endsWith('docs/api/api-contract.config.json'));
  assert.equal(cfg.extractor_version, 'custom-v9');
  assert.deepEqual(cfg.apps, [{ app_id: 'core-backend', stack: 'laravel', root: 'backend' }]);

  const extracted = extractAll(root);
  assert.equal(extracted.extractor_version, 'custom-v9');
  assert.equal(extracted.apps.length, 1);
  assert.equal(extracted.apps[0].app_id, 'core-backend');
  assert.equal(extracted.apps[0].routes[0].endpoint, 'POST /api/orders');
});

test('CLI boot guards resolve cleanly via symlinked path containing spaces', (t) => {
  const work = makeTempDir('repo cfg space-');
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));

  const targetRepo = path.join(work, 'target repo');
  writeFiles(targetRepo, {
    'routes/api.php': "<?php\nRoute::get('/v1/ping', function () {});\n",
    'routes/web.php': "<?php\n",
    'artisan': '#!/usr/bin/env php\n',
  });

  const symlinkDir = path.join(work, 'linked dir');
  fs.mkdirSync(symlinkDir, { recursive: true });
  const linkedExtract = path.join(symlinkDir, 'extract copy.mjs');
  const linkedValidate = path.join(symlinkDir, 'validate copy.mjs');
  fs.symlinkSync(EXTRACT_SCRIPT, linkedExtract);
  fs.symlinkSync(VALIDATE_SCRIPT, linkedValidate);

  const out = execFileSync(process.execPath, [linkedExtract, targetRepo], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.apps.length, 1);
  assert.ok(parsed.apps[0].routes.some((r) => r.endpoint === 'GET /api/v1/ping'));

  // Validate exits 2 because docs/api/contract-policy.yml is missing (proving main() booted through symlink)
  const valRes = spawnSync(process.execPath, [linkedValidate], { cwd: targetRepo, encoding: 'utf8' });
  assert.equal(valRes.status, 2);
});

test('config hardening: root "." without app_id defaults cleanly, duplicate app_id and ../ traversal fail closed, spa_roots=[] stays empty', (t) => {
  const rootDot = makeTempDir('repo-cfg-dot-');
  const rootDup = makeTempDir('repo-cfg-dup-');
  const rootTrav = makeTempDir('repo-cfg-trav-');
  const rootUnknown = makeTempDir('repo-cfg-unk-');
  t.after(() => {
    for (const d of [rootDot, rootDup, rootTrav, rootUnknown]) fs.rmSync(d, { recursive: true, force: true });
  });

  // 1) root "." without app_id + spa_roots: [] even with frontend/app present
  writeFiles(rootDot, {
    'docs/api/api-contract.config.json': JSON.stringify({
      apps: [{ stack: 'laravel', root: '.' }],
      spa_roots: [],
    }),
    'artisan': '#!/usr/bin/env php\n',
    'routes/api.php': "<?php\nRoute::get('/ping', function () {});\n",
    'routes/web.php': "<?php\n",
    'frontend/app/home.js': "backendAPI.get('/ping');\n",
  });
  const cfgDot = loadRepoConfig(rootDot);
  assert.equal(cfgDot.apps[0].app_id, 'api');
  assert.deepEqual(cfgDot.spa_roots, []);
  const extDot = extractAll(rootDot);
  assert.equal(extDot.apps[0].app_id, 'api');
  assert.deepEqual(extDot.spa_callers, [], 'explicit spa_roots=[] must not fall back to default SPA_ROOTS');

  // 2) duplicate app_id throws
  writeFiles(rootDup, {
    'docs/api/api-contract.config.json': JSON.stringify({
      apps: [{ app_id: 'api', stack: 'laravel', root: 'a' }, { app_id: 'api', stack: 'ci3', root: 'b' }],
    }),
  });
  assert.throws(() => loadRepoConfig(rootDup), /app_id ซ้ำกัน/);

  // 3) ../ traversal throws
  writeFiles(rootTrav, {
    'docs/api/api-contract.config.json': JSON.stringify({
      apps: [{ app_id: 'escape', stack: 'laravel', root: '../outside' }],
    }),
  });
  assert.throws(() => loadRepoConfig(rootTrav), /ออกนอก repo ไม่ได้/);

  // 4) unknown stack fails closed in both extractAll and findRoute
  writeFiles(rootUnknown, {
    'docs/api/api-contract.config.json': JSON.stringify({
      apps: [{ app_id: 'nodeapp', stack: 'express', root: 'srv' }],
    }),
  });
  assert.throws(() => extractAll(rootUnknown), /ไม่รองรับ stack "express"/);
  assert.throws(() => findRoute(rootUnknown, 'nodeapp', 'GET /'), /ไม่รองรับ stack "express"/);
  assert.throws(() => findRoute(rootUnknown, 'nonexistent', 'GET /'), /ไม่พบ app_id "nonexistent"/);
});

test('init + payload CLI hardening: relative --contracts-dir across cwd, mixed domain:null vs named domain, payload --root & strict flags', (t) => {
  const repo = makeTempDir('repo-init-payload-');
  const outsideCwd = makeTempDir('outside-cwd-');
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideCwd, { recursive: true, force: true });
  });
  writeFiles(repo, {
    'docs/api/api-contract.config.json': JSON.stringify({
      apps: [{ app_id: 'api', stack: 'laravel', root: '.' }],
      spa_roots: [],
    }),
    'docs/api/contract-policy.yml': 'repository:\n  provider: github\n  full_name: o/r\n  node_id: R_test\nsigners:\n  zone2: [U_kgDOZ2]\n  zone3: []\n',
    'artisan': '#!/usr/bin/env php\n',
    'routes/api.php': [
      '<?php',
      "Route::post('/shared', 'SharedController@index');",
      "Route::domain('admin.example.test')->group(function () {",
      "  Route::post('/shared', 'AdminSharedController@index');",
      '});',
      '',
    ].join('\n'),
    'routes/web.php': '<?php\n',
    'app/Http/Controllers/SharedController.php': '<?php\nclass SharedController { public function index() { return []; } }\n',
    'app/Http/Controllers/AdminSharedController.php': '<?php\nclass AdminSharedController { public function index() { return []; } }\n',
  });

  // 1) mixed domain: null vs named domain on identical path → init --all creates two distinct files without ambiguity
  const initAllRes = spawnSync(
    process.execPath,
    [INIT_SCRIPT, '--all', '--root', repo, '--contracts-dir', 'docs/api/custom-contracts'],
    { cwd: outsideCwd, encoding: 'utf8' },
  );
  assert.equal(initAllRes.status, 0, initAllRes.stderr);
  const summary = JSON.parse(initAllRes.stdout);
  assert.equal(summary.created, 2);
  assert.deepEqual(summary.failures, []);

  // findRoute ambiguity without domain, exact separation when domain=null vs domain='admin.example.test'
  assert.throws(() => findRoute(repo, 'api', 'POST /api/shared'), /หลาย domain/);
  assert.equal(findRoute(repo, 'api', 'POST /api/shared', null).route.domain, null);
  assert.equal(findRoute(repo, 'api', 'POST /api/shared', 'admin.example.test').route.domain, 'admin.example.test');
  assert.throws(
    () => initEndpoint(repo, 'api', 'POST /api/shared', { domain: null, contractsDir: '../escape' }),
    /ออกนอก repo ไม่ได้/,
  );

  // 2) payload CLI supports --root, relative docs/api/... from repo cwd, and exits 2 on unknown flag
  const customFiles = fs.readdirSync(path.join(repo, 'docs', 'api', 'custom-contracts', 'api'));
  assert.equal(customFiles.length, 2);
  const relContract = `docs/api/custom-contracts/api/${customFiles[0]}`;
  const badFlag = spawnSync(
    process.execPath,
    [PAYLOAD_SCRIPT, '--bogus', '--contract', relContract, '--root', repo, '--zone', '2'],
    { cwd: outsideCwd, encoding: 'utf8' },
  );
  assert.equal(badFlag.status, 2);

  const okPayload = spawnSync(
    process.execPath,
    [PAYLOAD_SCRIPT, '--contract', relContract, '--zone', '2', '--repository-node-id', 'R_test', '--reviewed-commit', 'deadbeef'],
    { cwd: repo, encoding: 'utf8' },
  );
  assert.equal(okPayload.status, 0, okPayload.stderr);
  assert.match(okPayload.stdout, /payload_digest: sha256:/);
});

test('containment edge cases: dangling symlink blocked, ..cache dir allowed, hashDependencies blocks outside DB anchor', (t) => {
  const repo = makeTempDir('repo-dangle-');
  const outside = makeTempDir('outside-dangle-');
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(repo, '..cache'), { recursive: true });
  assert.ok(assertContainedPath(repo, '..cache/file.txt', 'dotdot-name'));
  fs.symlinkSync(path.join(outside, 'nonexistent-dir'), path.join(repo, 'dangling-contracts'));
  assert.throws(
    () => assertContainedPath(repo, path.join(repo, 'dangling-contracts', 'api', 'x.md'), '--contracts-dir'),
    /symlink.*ออกนอก repo/,
  );

  // initEndpoint กับ contract ที่มี DB Access anchor file นอก repo → hashDependencies ต้อง throw
  writeFiles(repo, {
    'docs/api/api-contract.config.json': JSON.stringify({
      apps: [{ app_id: 'api', stack: 'laravel', root: '.' }],
      spa_roots: [],
    }),
    'artisan': '#!/usr/bin/env php\n',
    'routes/api.php': "<?php\nRoute::post('/ping', 'PingController@index');\n",
    'routes/web.php': '<?php\n',
    'app/Http/Controllers/PingController.php': '<?php\nclass PingController { public function index() { return []; } }\n',
  });
  const init1 = initEndpoint(repo, 'api', 'POST /api/ping');
  assert.equal(init1.status, 'created');
  const origMd = fs.readFileSync(init1.path, 'utf8');
  const injectedMd = origMd.replace(
    '## DB Access\nunresolved — ยังไม่ได้บันทึกการเข้าถึงฐานข้อมูลจาก source',
    '## DB Access\n```yaml\nscope: static_endpoint_path\nstate: resolved\nsources:\n  - {file: "../../outside.txt", line_start: 1, line_end: 1, excerpt_sha256: "sha256:0000000000000000000000000000000000000000000000000000000000000000"}\naccesses: {}\n```',
  );
  assert.notEqual(injectedMd, origMd);
  fs.writeFileSync(init1.path, injectedMd);
  assert.throws(() => initEndpoint(repo, 'api', 'POST /api/ping'), /ออกนอก repo ไม่ได้/);

  // symlink directory ใน tests/ และ frontend/app/ ต้องไม่ถูก walkers (extract-laravel / spa-callers) ตามออกไปอ่านนอก repo
  fs.mkdirSync(path.join(repo, 'tests', 'Feature'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'frontend', 'app'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'LeakTest.php'), '<?php\nclass LeakTest { function test_leak() { $this->post("/api/ping"); } }\n');
  fs.writeFileSync(path.join(outside, 'leak.js'), 'backendAPI.post("/api/ping");\n');
  fs.symlinkSync(outside, path.join(repo, 'tests', 'Feature', 'linked-dir'));
  fs.symlinkSync(outside, path.join(repo, 'frontend', 'app', 'linked-js'));
  const extNoFollow = extractAll(repo);
  assert.ok(!extNoFollow.apps[0].routes[0].test_files.some((f) => f.includes('linked-dir')));
  assert.deepEqual(extNoFollow.spa_callers, []);
});
