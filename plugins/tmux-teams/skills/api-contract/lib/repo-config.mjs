// repo-config.mjs — ค้นหา/อ่านคอนฟิกโครงสร้างแอปของโปรเจกต์เป้าหมาย (Node stdlib ล้วน)
// รองรับทั้ง zero-config auto-detect (Laravel / CodeIgniter 3 / Go gin ผ่าน go.mod) และไฟล์กำหนดเอง:
//   1. <repoRoot>/docs/api/api-contract.config.json
//   2. <repoRoot>/.agents/api-contract.config.json
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

export const DEFAULT_EXTRACTOR_VERSION = 'api-contract-extract-v1';

const SKIP_DIRS = new Set([
  '.git', '.github', '.agents', '.claude', '.cache',
  'node_modules', 'vendor', 'build', 'docs', 'tests',
]);
const SAFE_APP_ID_RE = /^[A-Za-z0-9._-]+$/;

export function normalizeRelRoot(rel) {
  if (!rel || rel === '.' || rel === './') return '.';
  const cleaned = String(rel).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return cleaned || '.';
}

export function escapesRelative(rel) {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

export function realpathNearest(targetPath, depth = 0) {
  if (depth > 20) throw new Error(`symlink loop หรือลึกเกินไป: ${targetPath}`);
  let cur = resolve(targetPath);
  const tail = [];
  while (true) {
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) break;
      tail.unshift(cur.slice(parent.length).replace(/^\/+/, ''));
      cur = parent;
      continue;
    }
    if (st.isSymbolicLink()) {
      const linkTarget = resolve(dirname(cur), readlinkSync(cur));
      return realpathNearest(tail.length ? join(linkTarget, ...tail) : linkTarget, depth + 1);
    }
    const realBase = realpathSync(cur);
    return tail.length ? join(realBase, ...tail) : realBase;
  }
  return tail.length ? join(cur, ...tail) : cur;
}

export function assertContainedPath(repoRoot, targetPath, label = 'path') {
  const absRepo = resolve(repoRoot);
  const absTarget = resolve(absRepo, targetPath);
  const lexRel = relative(absRepo, absTarget);
  if (escapesRelative(lexRel)) {
    throw new Error(`${label} ออกนอก repo ไม่ได้: ${targetPath}`);
  }
  const realRepo = realpathNearest(absRepo);
  const realTarget = realpathNearest(absTarget);
  const realRel = relative(realRepo, realTarget);
  if (escapesRelative(realRel)) {
    throw new Error(`${label} (realpath/symlink) ออกนอก repo ไม่ได้: ${targetPath}`);
  }
  return absTarget;
}

/**
 * เดินหาไฟล์สัญญา .md ภายใน contracts dir (standard shared helper — ห้ามตาม symlink)
 * รูปแบบมาตรฐาน <contractsDir>/<app_id>/<file>.md เดียวกันทุกสคริปต์ (validate, render, coverage, verify-claim)
 */
export function listContractFiles(repoRoot, contractsDirOpt = null) {
  const absRoot = resolve(repoRoot);
  const candidate = contractsDirOpt
    ? resolve(absRoot, contractsDirOpt)
    : join(absRoot, 'docs', 'api', 'contracts');
  const dir = assertContainedPath(absRoot, candidate, '--contracts-dir');
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch {
    return [];
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`--contracts-dir ต้องเป็นโฟลเดอร์จริง (ไม่ใช่ symlink/ไฟล์): ${dir}`);
  }
  const out = [];
  for (const app of readdirSync(dir, { withFileTypes: true })) {
    if (app.isSymbolicLink() || !app.isDirectory()) continue;
    const appDir = assertContainedPath(absRoot, join(dir, app.name), 'contracts app dir');
    for (const f of readdirSync(appDir, { withFileTypes: true })) {
      if (f.isSymbolicLink() || !f.isFile() || !f.name.endsWith('.md')) continue;
      const abs = join(appDir, f.name);
      out.push({ app: app.name, file: f.name, rel: posix.join(app.name, f.name), abs });
    }
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

export function assertSafeRelRoot(repoRoot, rawRoot) {
  const norm = normalizeRelRoot(rawRoot);
  if (isAbsolute(String(rawRoot ?? ''))) {
    throw new Error(`config app root ต้องเป็น relative path ภายใน repo: ${rawRoot}`);
  }
  assertContainedPath(repoRoot, norm, 'config app root');
  return norm;
}

export function assertSafeAppId(appId) {
  const id = String(appId ?? '').trim();
  if (!id || id === '.' || id === '..' || !SAFE_APP_ID_RE.test(id)) {
    throw new Error(`app_id ไม่ถูกต้อง ("${appId}") — ต้องเป็น single path segment [A-Za-z0-9._-]+ และห้ามเป็น . หรือ ..`);
  }
  return id;
}

export function joinRepoRel(rootRel, subRel) {
  const normRoot = normalizeRelRoot(rootRel);
  const cleanSub = String(subRel).replace(/^\/+/, '');
  return normRoot === '.' ? cleanSub : `${normRoot}/${cleanSub}`;
}

function normalizeStack(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (s === 'laravel' || s === 'laravel6' || s.startsWith('laravel')) return 'laravel';
  if (s === 'ci3' || s === 'codeigniter3' || s.startsWith('codeigniter')) return 'ci3';
  if (s === 'go' || s === 'gin' || s === 'go-gin') return 'go';
  return s;
}

export function looksLikeLaravel(appDir) {
  const hasRoutes = existsSync(join(appDir, 'routes', 'api.php'))
    || existsSync(join(appDir, 'routes', 'web.php'));
  if (!hasRoutes) return false;
  return existsSync(join(appDir, 'artisan'))
    || existsSync(join(appDir, 'app', 'Http', 'Kernel.php'))
    || existsSync(join(appDir, 'composer.json'));
}

export function looksLikeCi3(appDir) {
  return existsSync(join(appDir, 'application', 'controllers'));
}

export function looksLikeGo(appDir) {
  return existsSync(join(appDir, 'go.mod'));
}

function sortApps(apps) {
  const priority = (id) => (id === 'api' ? 0 : id === 'service' ? 1 : 2);
  return [...apps].sort((a, b) => {
    const pa = priority(a.app_id);
    const pb = priority(b.app_id);
    if (pa !== pb) return pa - pb;
    return a.app_id < b.app_id ? -1 : a.app_id > b.app_id ? 1 : 0;
  });
}

export function detectApps(repoRoot) {
  const detected = [];
  const usedIds = new Set();
  const addApp = (preferredId, stack, root) => {
    let appId = preferredId;
    if (usedIds.has(appId)) {
      let suffix = 2;
      while (usedIds.has(`${preferredId}-${suffix}`)) suffix += 1;
      appId = `${preferredId}-${suffix}`;
    }
    usedIds.add(appId);
    detected.push({ app_id: appId, stack, root });
  };

  if (existsSync(repoRoot)) {
    if (looksLikeLaravel(repoRoot)) {
      addApp('api', 'laravel', '.');
    } else if (looksLikeCi3(repoRoot)) {
      addApp('service', 'ci3', '.');
    } else if (looksLikeGo(repoRoot)) {
      addApp('api', 'go', '.');
    }

    for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const subDir = join(repoRoot, entry.name);
      if (looksLikeLaravel(subDir)) {
        addApp(entry.name, 'laravel', entry.name);
      } else if (looksLikeCi3(subDir)) {
        addApp(entry.name, 'ci3', entry.name);
      } else if (looksLikeGo(subDir)) {
        addApp(entry.name, 'go', entry.name);
      }
    }
  }
  return sortApps(detected);
}

export function detectSpaRoots(repoRoot) {
  const defaults = [
    { spa: 'frontend', dir: 'frontend/app' },
    { spa: 'admin', dir: 'admin/app' },
  ];
  return defaults.filter((item) => existsSync(join(repoRoot, item.dir)));
}

export function loadRepoConfig(repoRoot) {
  const configCandidates = [
    join(repoRoot, 'docs', 'api', 'api-contract.config.json'),
    join(repoRoot, '.agents', 'api-contract.config.json'),
  ];
  const cfgPath = configCandidates.find((p) => existsSync(p));
  if (cfgPath) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    } catch (e) {
      throw new Error(`config JSON เสียหาย (${cfgPath}): ${e.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`config ต้องเป็น JSON object (${cfgPath})`);
    }
    let apps;
    if (Array.isArray(raw.apps)) {
      const seen = new Set();
      apps = raw.apps.map((a) => {
        const stack = normalizeStack(a.stack ?? a.stack_kind);
        const root = assertSafeRelRoot(repoRoot, a.root ?? a.app_id ?? '.');
        const inferredId = root === '.' ? (stack === 'ci3' ? 'service' : 'api') : root.split('/').pop();
        const appId = assertSafeAppId(a.app_id ?? inferredId);
        if (seen.has(appId)) {
          throw new Error(`config มี app_id ซ้ำกัน: ${appId}`);
        }
        seen.add(appId);
        return { app_id: appId, stack, root };
      });
    } else {
      apps = detectApps(repoRoot);
    }
    const spaRoots = Array.isArray(raw.spa_roots)
      ? raw.spa_roots.map((s) => ({ spa: String(s.spa), dir: assertSafeRelRoot(repoRoot, s.dir) }))
      : detectSpaRoots(repoRoot);
    return {
      source: cfgPath,
      extractor_version: raw.extractor_version || DEFAULT_EXTRACTOR_VERSION,
      apps,
      spa_roots: spaRoots,
    };
  }

  return {
    source: null,
    extractor_version: DEFAULT_EXTRACTOR_VERSION,
    apps: detectApps(repoRoot),
    spa_roots: detectSpaRoots(repoRoot),
  };
}
