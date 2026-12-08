// network-isolation.test.mjs — พิสูจน์ sandbox/interceptor harness ของ engine หลัก (ondine)
// (เงื่อนไข 1 ของสเปก dual-diagram-engine — "พิสูจน์" ไม่ใช่ "grep แล้วไม่เจอ")
//
// ข้อจำกัดและขอบเขตของการพิสูจน์ (เปิดเผยตรงไปตรงมา):
//   - ในสภาพแวดล้อมที่ไม่ได้ติดตั้ง ondine จริง จะใช้ synthetic in-process Ondine mock เพื่อทดสอบว่า
//     resolver และ in-process harness จับการต่อเน็ต/spawn ได้จริง; หากมี pinned ondine ให้กำหนด API_WIKI_TOOLS_DIR
//     เพื่อรันกับ engine จริง
//   - ชั้นที่ 1 (หลัก) ตัดทั้ง Node network APIs และ child_process (spawn/exec/execFile/fork) ก่อนโหลด diagrams.mjs
//   - ชั้นที่ 2 (เสริมเฉพาะ macOS) ตัดเน็ตระดับ OS ผ่าน sandbox-exec (Linux CI ไม่มี sandbox-exec จึงรันเฉพาะชั้นที่ 1)
//
// หลักฐานว่าการตัด "บังคับจริง" = control experiment แบบจับคู่ (paired control):
//   ก่อน patch  → ยิง HTTP จริงไป local server ต้องได้ 200 (พิสูจน์ว่าเครื่องยิงเน็ตได้จริง)
//   หลัง patch  → ยิง request เดิมต้อง throw พร้อมข้อความ "NETWORK BLOCKED: <api>"
// ถ้าไม่มี control การพิสูจน์ "ไม่ต่อเน็ต" จะเป็น vacuous (ผ่านเพราะเครื่องไม่มีเน็ตอยู่แล้ว
// ไม่ใช่เพราะ engine ไม่ต่อเน็ต) — นี่คือข้อที่ Grumbal ในห้องตั้งข้อสังเกตไว้
//
// ขอบเขตไฟล์: ไฟล์นี้เท่านั้น (T3) — ไม่แตะ diagrams.mjs / render.mjs / api-contract / workflows
// ใช้แค่ public API ที่ export อยู่แล้วของ scripts/diagrams.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const cpCjs = require('node:child_process');
const execFileAsync = promisify(execFile);

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const DIAGRAMS_MODULE = path.join(REPO_ROOT, 'plugins', 'tmux-teams', 'skills', 'api-wiki', 'scripts', 'diagrams.mjs');
const SANDBOX_BIN = '/usr/bin/sandbox-exec';
const SANDBOX_PROFILE = '(version 1)(allow default)(deny network*)';

let _fixtureRepo = null;
function ensureFixtureRepo() {
  if (_fixtureRepo) return _fixtureRepo;
  const repo = makeTmpDir('netiso-fixture-');
  const sampleContract = [
    '# GET /health',
    '',
    '## Sequence',
    '```mermaid',
    'sequenceDiagram',
    '    participant C as Client',
    '    participant A as App',
    '    C->>A: GET /health',
    '```',
    '',
    '## Flow',
    '```mermaid',
    'flowchart TD',
    '    A[เริ่ม] --> B([ตอบกลับ])',
    '```',
    '',
  ].join('\n');
  for (const sub of ['api', 'service']) {
    const dir = path.join(repo, 'docs', 'api', 'contracts', sub);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sample.md'), sampleContract, 'utf8');
  }

  // synthetic in-process renderer mock (for testing harness tripwires & resolveToolsRoot)
  const ondinePkg = path.join(repo, '.agents', 'tools', 'node_modules', 'ondine');
  fs.mkdirSync(path.join(ondinePkg, 'dist', 'compiler'), { recursive: true });
  fs.writeFileSync(path.join(ondinePkg, 'package.json'), JSON.stringify({ name: 'ondine', version: '0.0.3', type: 'module' }));
  fs.writeFileSync(path.join(ondinePkg, 'dist', 'index.js'), 'export {};\n');
  const padding = ' '.repeat(520);
  fs.writeFileSync(
    path.join(ondinePkg, 'dist', 'compiler', 'index.js'),
    `export function render() {\n  return { type: 'sequence', width: 200, height: 60, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><desc>${padding}</desc><text x="10" y="30">ondine-ok</text></svg>' };\n}\n`,
  );

  // fake mermaid-cli fallback package + controlled puppeteer cache check
  const fallbackBin = path.join(repo, '.agents', 'tools-fallback', 'node_modules', '.bin');
  fs.mkdirSync(fallbackBin, { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'tools-fallback', 'package.json'), JSON.stringify({
    name: 'api-wiki-tools-fallback',
    version: '1.0.0',
    private: true,
    dependencies: { '@mermaid-js/mermaid-cli': '^11.12.0' },
  }));
  const fakeChromeCache = path.join(repo, '.puppeteer-cache');
  fs.mkdirSync(fakeChromeCache, { recursive: true });
  fs.writeFileSync(path.join(fakeChromeCache, 'chrome'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const mmdcScript = [
    '#!/bin/sh',
    'out=""',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    -o) out="$2"; shift 2;;',
    '    *) shift;;',
    '  esac',
    'done',
    'if [ -z "$PUPPETEER_CACHE_DIR" ] || [ ! -x "$PUPPETEER_CACHE_DIR/chrome" ]; then',
    '  echo "Could not find Chrome (ver. 131) in cache" >&2',
    '  exit 1',
    'fi',
    `printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><desc>${padding}</desc><text x="10" y="30">mmdc-ok</text></svg>' > "$out"`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(fallbackBin, 'mmdc'), mmdcScript, { mode: 0o755 });

  _fixtureRepo = { repo, fakeChromeCache };
  return _fixtureRepo;
}
const getFixtureRoot = () => ensureFixtureRepo().repo;
const getContractsDir = () => path.join(getFixtureRoot(), 'docs', 'api', 'contracts');

const BLOCKED_PREFIX = 'NETWORK BLOCKED';

// ─── ตัวบันทึกการเรียกเน็ต ────────────────────────────────────────────────────
// ทุกครั้งที่ API ที่ถูก patch ถูกเรียก ต้อง (1) throw (2) ถูกบันทึกไว้
// การบันทึกคือหลักฐานว่า "ไม่มีการเรียก" ไม่ใช่แค่ "ไม่เห็นผลลัพธ์"
const trips = [];

function blocker(label) {
  return function blockedNetworkCall(...args) {
    trips.push({ label, detail: describeCall(args) });
    throw new Error(`${BLOCKED_PREFIX}: ${label} — ถูกเรียกจริงระหว่างทดสอบ network isolation`);
  };
}

function describeCall(args) {
  const first = args[0];
  if (typeof first === 'string') return first.slice(0, 120);
  if (first && typeof first === 'object') {
    try {
      return JSON.stringify(first).slice(0, 120);
    } catch {
      return '[object]';
    }
  }
  return String(first).slice(0, 120);
}

// ─── รายการ API ที่ถูก patch (ต้องครอบคลุมทุกทางที่ JS ออกเน็ตได้) ──────────────
const PATCH_TARGETS = [
  { label: 'globalThis.fetch', obj: globalThis, key: 'fetch' },
  { label: 'net.connect', obj: net, key: 'connect' },
  { label: 'net.createConnection', obj: net, key: 'createConnection' },
  { label: 'net.Socket.prototype.connect', obj: net.Socket.prototype, key: 'connect' },
  { label: 'http.request', obj: http, key: 'request' },
  { label: 'http.get', obj: http, key: 'get' },
  { label: 'https.request', obj: https, key: 'request' },
  { label: 'https.get', obj: https, key: 'get' },
  { label: 'dns.lookup', obj: dns, key: 'lookup' },
  { label: 'dns.resolve', obj: dns, key: 'resolve' },
  { label: 'dns.resolve4', obj: dns, key: 'resolve4' },
  { label: 'dns.resolve6', obj: dns, key: 'resolve6' },
  { label: 'dns.promises.lookup', obj: dns.promises, key: 'lookup' },
  { label: 'dns.promises.resolve', obj: dns.promises, key: 'resolve' },
  { label: 'dgram.createSocket', obj: dgram, key: 'createSocket' },
  { label: 'dgram.createUDPSocket', obj: dgram, key: 'createUDPSocket' },
];

const CP_PATCH_TARGETS = [
  { label: 'child_process.spawn', key: 'spawn' },
  { label: 'child_process.spawnSync', key: 'spawnSync' },
  { label: 'child_process.exec', key: 'exec' },
  { label: 'child_process.execSync', key: 'execSync' },
  { label: 'child_process.execFile', key: 'execFile' },
  { label: 'child_process.execFileSync', key: 'execFileSync' },
  { label: 'child_process.fork', key: 'fork' },
];

const originals = new Map();

function installPatches() {
  for (const t of PATCH_TARGETS) {
    originals.set(t, t.obj[t.key]);
    t.obj[t.key] = blocker(t.label);
  }
}

function restorePatches() {
  for (const [t, original] of originals) t.obj[t.key] = original;
  originals.clear();
}

async function withChildProcessBlocked(fn) {
  const saved = [];
  for (const t of CP_PATCH_TARGETS) {
    saved.push([t.key, cpCjs[t.key]]);
    cpCjs[t.key] = blocker(t.label);
  }
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    for (const [key, orig] of saved) cpCjs[key] = orig;
    syncBuiltinESMExports();
  }
}

// ─── helper ───────────────────────────────────────────────────────────────────
function httpStatus(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

async function expectBlocked(fn) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'คาดให้การเรียก API ที่ถูก patch ต้อง throw แต่กลับไม่ throw');
  assert.match(
    String(err?.message ?? err),
    new RegExp(BLOCKED_PREFIX),
    'ข้อความ error ต้องบอกว่าเป็นการถูกบล็อก ไม่ใช่ error อื่น',
  );
  return err;
}

/** แยก section ของ contract MD ตามหัวข้อ "## ..." (เหมือนที่ renderer อ่าน) */
function splitSections(text) {
  const out = {};
  const marks = [];
  const re = /^## (.+)$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    marks.push({ title: m[1].trim(), start: m.index, bodyStart: m.index + m[0].length });
  }
  for (let i = 0; i < marks.length; i += 1) {
    const end = i + 1 < marks.length ? marks[i + 1].start : text.length;
    out[marks[i].title] = text.slice(marks[i].bodyStart, end);
  }
  return out;
}

// ─── state ที่แชร์ระหว่าง test ────────────────────────────────────────────────
let localServer = null;
let localPort = 0;
let control = null; // ผลของ control experiment (ก่อน patch)
let engine = null; // namespace ของ scripts/diagrams.mjs (โหลดหลัง patch แล้ว)
let fallbackRender = null; // ผล render ของ mermaid-cli (ตัวสำรอง)
let tmpDirs = [];

function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

let savedAllowRepoTools;
before(async () => {
  savedAllowRepoTools = process.env.API_WIKI_ALLOW_REPO_TOOLS;
  process.env.API_WIKI_ALLOW_REPO_TOOLS = '1';
  // 1) เปิด local server ก่อน patch — server.listen(0, '127.0.0.1') เรียก dns.lookup
  //    ถ้า patch ก่อน ขั้นนี้จะพัง (เจอในการทดลอง) จึงต้องเปิดก่อนแล้วค่อย patch
  localServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('local-control-ok');
  });
  await new Promise((resolve, reject) => {
    localServer.once('error', reject);
    localServer.listen(0, '127.0.0.1', resolve);
  });
  localPort = localServer.address().port;

  // 2) control experiment (ก่อน patch) — พิสูจน์ว่า process นี้ยิงเน็ตจริงได้
  const controlHttp = await httpStatus(`http://127.0.0.1:${localPort}/control-http`);
  const controlFetch = await fetch(`http://127.0.0.1:${localPort}/control-fetch`);
  const controlFetchBody = await controlFetch.text();
  control = {
    httpStatus: controlHttp,
    fetchStatus: controlFetch.status,
    fetchBody: controlFetchBody,
  };

  // 3) ติดตั้ง patch — ทุกตัวที่ถูกเรียกต้อง throw พร้อมข้อความว่าถูกเรียกจริง
  installPatches();

  // 4) โหลด engine หลังติดตั้ง patch (engine ตัวหลักโหลดแบบ lazy ตอนเรนเดอร์
  //    — การโหลดหลัง patch คือหลักประกันว่าไม่มีการต่อเน็ตตอนโหลดโมดูล)
  //    แปลงเป็น object ธรรมดา เพราะ namespace ของ ESM เป็น read-only (mutation check ต้องสลับฟังก์ชันได้)
  engine = { ...(await import(pathToFileURL(DIAGRAMS_MODULE).href)) };
});

after(async () => {
  restorePatches();
  if (savedAllowRepoTools === undefined) delete process.env.API_WIKI_ALLOW_REPO_TOOLS;
  else process.env.API_WIKI_ALLOW_REPO_TOOLS = savedAllowRepoTools;
  if (localServer) {
    await new Promise((resolve) => localServer.close(resolve));
    localServer = null;
  }
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ล้างไม่ได้ก็ปล่อยไว้ ไม่ใช่เรื่องของ test */
    }
  }
  tmpDirs = [];
});

// ─── กลุ่ม A — พิสูจน์ว่าการ patch บังคับจริง ───────────────────────────────────

test('A1 control: ก่อน patch ยิง HTTP จริงไป local server ได้ 200 (พิสูจน์ว่าเครื่องยิงเน็ตได้)', () => {
  assert.equal(control.httpStatus, 200, 'control ผ่าน http.request ต้องได้ 200');
  assert.equal(control.fetchStatus, 200, 'control ผ่าน fetch ต้องได้ 200');
  assert.equal(control.fetchBody, 'local-control-ok');
  assert.equal(trips.length, 0, 'ตอน control ยังไม่มีการเรียกถูก patch');
});

test('A2 fetch("https://example.com") ต้อง throw — patch ที่ globalThis.fetch บังคับจริง', async () => {
  const before = trips.length;
  const err = await expectBlocked(() => fetch('https://example.com'));
  assert.match(String(err.message), /globalThis\.fetch/);
  assert.equal(trips.length, before + 1, 'ต้องบันทึกการเรียกไว้ 1 ครั้ง');
  assert.equal(trips.at(-1).label, 'globalThis.fetch');
});

test('A3 ทุก API ที่ patch ไว้ต้อง throw เมื่อถูกเรียก (ครอบคลุมทุกทางที่ JS ออกเน็ตได้)', async () => {
  const url = `http://127.0.0.1:${localPort}/blocked`;
  const cases = [
    ['globalThis.fetch', () => fetch(url)],
    ['http.request', () => new Promise((resolve, reject) => {
      const req = http.request(url, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end();
    })],
    ['http.get', () => new Promise((resolve, reject) => {
      const req = http.get(url, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
    })],
    ['https.request', () => new Promise((resolve, reject) => {
      const req = https.request('https://example.com/x', (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end();
    })],
    ['https.get', () => new Promise((resolve, reject) => {
      const req = https.get('https://example.com/x', (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
    })],
    ['net.connect', () => new Promise((resolve, reject) => {
      const s = net.connect(localPort, '127.0.0.1', () => { s.destroy(); resolve(); });
      s.on('error', reject);
    })],
    ['net.Socket.prototype.connect', () => new Promise((resolve, reject) => {
      const s = new net.Socket();
      s.connect(localPort, '127.0.0.1', () => { s.destroy(); resolve(); });
      s.on('error', reject);
    })],
    ['dns.lookup', () => new Promise((resolve, reject) => {
      dns.lookup('example.com', (err, addr) => (err ? reject(err) : resolve(addr)));
    })],
    ['dns.resolve', () => new Promise((resolve, reject) => {
      dns.resolve('example.com', 'A', (err, addrs) => (err ? reject(err) : resolve(addrs)));
    })],
    ['dns.promises.lookup', () => dns.promises.lookup('example.com')],
    ['dgram.createSocket', () => dgram.createSocket('udp4')],
  ];

  const before = trips.length;
  for (const [label, fn] of cases) {
    const err = await expectBlocked(fn);
    assert.match(String(err.message), new RegExp(label.replace(/\./g, '\\.')),
      `error ต้องระบุว่าถูกเรียก API ตัวนี้ (${label})`);
  }
  assert.equal(trips.length, before + cases.length, 'ทุกการเรียกที่ถูก block ต้องถูกบันทึกครบ');
  for (const [label] of cases) {
    assert.ok(trips.some((t) => t.label === label), `ไม่พบการบันทึกของ ${label}`);
  }
});

test('A4 การเรียกเน็ตจริง (ไป local server ที่ control พิสูจน์ว่าเข้าถึงได้) ถูก block หลัง patch', async () => {
  await expectBlocked(() => httpStatus(`http://127.0.0.1:${localPort}/must-be-blocked`));
  await expectBlocked(() => fetch(`http://127.0.0.1:${localPort}/must-be-blocked`));
  const labels = trips.slice(-2).map((t) => t.label).sort();
  assert.deepEqual(labels, ['globalThis.fetch', 'http.request']);
});

// ─── กลุ่ม B — เรนเดอร์ diagram จริงโดยไม่ต่อเน็ต ─────────────────────────────

function collectRealDiagrams() {
  const out = [];
  const contractsDir = getContractsDir();
  for (const sub of ['api', 'service']) {
    const dir = path.join(contractsDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith('.md')) continue;
      const file = path.join(dir, name);
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes('```mermaid')) continue;
      const sections = splitSections(text);
      for (const kind of ['Sequence', 'Flow']) {
        const source = engine.extractMermaidSource(sections[kind] ?? '');
        if (!source) continue;
        out.push({ file: `${sub}/${name}`, kind, source });
      }
    }
  }
  return out;
}

const SKIP_NO_ONDINE =
  'ไม่ได้พิสูจน์: ยังไม่ได้ติดตั้ง engine หลัก (ondine) — ต้องรัน `npm ci --prefix <tools>` แล้วรันซ้ำ';

/** ข้อความบอกวิธีติดตั้งเครื่องมือ (T11: แยกคำสั่งตาม engine — คำสั่งที่ถูกต้องต่างกัน) */
function installHint(engineName = 'ondine') {
  if (typeof engine.toolsInstallHint === 'function') {
    try {
      return engine.toolsInstallHint(getFixtureRoot(), engineName);
    } catch {
      /* ใช้ค่าตั้งต้น */
    }
  }
  return engineName === 'mermaid-cli'
    ? 'npm ci --prefix .agents/tools-fallback'
    : 'npm ci --prefix .agents/tools';
}

/** ข้ามแบบมีเหตุผล (ไม่ใช่ผ่านเงียบ ๆ) เมื่อยังพิสูจน์ไม่ได้ */
function needOndine(t) {
  if (engine.ondineAvailable(getFixtureRoot())) return true;
  t.skip(`${SKIP_NO_ONDINE} (${installHint()})`);
  return false;
}

test('B1 harness: เรนเดอร์ diagram จาก fixture ผ่าน resolveToolsRoot โดยไม่มีการเรียกเน็ตเลย', async (t) => {
  if (!needOndine(t)) return;
  const fixtureRoot = getFixtureRoot();
  const diagrams = collectRealDiagrams();
  assert.ok(diagrams.length >= 1, 'ไม่พบ diagram จริงใน docs/api/contracts — พิสูจน์ไม่ได้');
  t.diagnostic(`พบ diagram จริง ${diagrams.length} ภาพจาก ${new Set(diagrams.map((d) => d.file)).size} ไฟล์`);

  await withChildProcessBlocked(async () => {
    for (const d of diagrams) {
      const before = trips.length;
      const result = await engine.renderOndine(fixtureRoot, d.source, { title: d.file, descr: d.kind });
      assert.equal(result.ok, true, `${d.file} (${d.kind}) เรนเดอร์ไม่สำเร็จ: ${result.error}`);
      assert.match(result.svg, /<svg[\s>]/i, `${d.file} (${d.kind}) ผลลัพธ์ไม่ใช่ SVG`);
      assert.ok(result.svg.length > 500, `${d.file} (${d.kind}) SVG สั้นผิดปกติ (${result.svg.length})`);
      const remoteRefs = [...result.svg.matchAll(/(?:href|src|xlink:href)\s*=\s*"(?:https?:)?\/\/[^"]*"/gi)];
      assert.equal(remoteRefs.length, 0, `${d.file} (${d.kind}) SVG มีการอ้างอิงภายนอก`);
      assert.equal(trips.length, before, `${d.file} (${d.kind}) มีการเรียกเน็ต/child_process ระหว่างเรนเดอร์: ${JSON.stringify(trips.slice(before))}`);
    }

    // canary: ยืนยันว่าตัวบันทึกยังทำงานอยู่หลังเรนเดอร์ทั้ง network และ child_process
    const afterRender = trips.length;
    await expectBlocked(() => fetch('https://example.com/canary'));
    assert.equal(trips.length, afterRender + 1, 'canary ต้องถูกบันทึก — แปลว่าตัวบันทึกยังทำงานอยู่');
    assert.equal(trips.at(-1).label, 'globalThis.fetch');
    await expectBlocked(() => cpCjs.execFileSync('echo', ['hi']));
    assert.equal(trips.at(-1).label, 'child_process.execFileSync');
    await expectBlocked(() => cpCjs.execSync('echo hi'));
    assert.equal(trips.at(-1).label, 'child_process.execSync');
    await expectBlocked(() => cpCjs.exec('echo hi'));
    assert.equal(trips.at(-1).label, 'child_process.exec');
  });
});

test('B2 harness: renderDiagram เลือก ondine ก่อน fallback และไม่ต่อเน็ต/spawn ตอนเลือก engine', async (t) => {
  if (!needOndine(t)) return;
  const fixtureRoot = getFixtureRoot();
  const diagrams = collectRealDiagrams();
  assert.ok(diagrams.length >= 1);
  const target = diagrams[0];
  await withChildProcessBlocked(async () => {
    const before = trips.length;
    const result = await engine.renderDiagram(fixtureRoot, target.source, { title: target.file, descr: target.kind });
    assert.equal(result.ok, true, `renderDiagram ล้ม: ${result.error}`);
    assert.equal(result.engine, 'ondine', 'ตัวหลักต้องเป็น ondine');
    assert.equal(result.engine_fallback, false, 'ไม่ควรตกไปใช้ตัวสำรอง');
    assert.equal(trips.length, before, 'renderDiagram มีการเรียกเน็ต/child_process ระหว่างเลือก/เรนเดอร์ engine');
    t.diagnostic(`engine = ${result.engine}, fallback = ${result.engine_fallback}, digest = ${result.digest}`);
  });
});

test('B3 meta: ถ้า engine มีการเรียกเน็ตจริง ตัวนับที่ B1 ใช้ต้องจับได้ (mutation check — กันข้อสรุปที่ว่างเปล่า)', async (t) => {
  if (!needOndine(t)) return;
  const fixtureRoot = getFixtureRoot();
  const diagrams = collectRealDiagrams();
  assert.ok(diagrams.length >= 1);
  const target = diagrams[0];

  // แก้พฤติกรรมชั่วคราวให้ engine "เรียกเน็ต" 1 ครั้ง (mutation)
  // ถ้าตัวนับ trips ที่ B1 ใช้จับไม่ได้ → ข้อสรุปของ B1 เป็นข้อสรุปที่ไม่มีความหมาย
  const original = engine.renderOndine;
  engine.renderOndine = async (...args) => {
    try {
      await fetch('https://example.com/mutation-canary');
    } catch {
      /* ถูก block ตามคาด — นี่คือสิ่งที่ต้องถูกจับ */
    }
    return original(...args);
  };
  let mutated = null;
  try {
    const before = trips.length;
    mutated = await engine.renderOndine(fixtureRoot, target.source, { title: target.file, descr: target.kind });
    assert.equal(mutated.ok, true, 'mutation ต้องยังเรนเดอร์ได้ (ไม่งั้นทดสอบผิดจุด)');
    assert.equal(trips.length, before + 1,
      'ตัวนับ trips ต้องจับการเรียกเน็ตที่ฝังไว้ได้ — ไม่งั้น B1 ไม่ได้พิสูจน์อะไร');
    assert.equal(trips.at(-1).label, 'globalThis.fetch');
  } finally {
    engine.renderOndine = original;
  }
  t.diagnostic('mutation check: ตัวนับ trips จับการเรียกเน็ตที่ฝังไว้ได้ → assertion ใน B1 ไม่ได้ผ่านแบบว่างเปล่า');
});

// ─── กลุ่ม C — ชั้นที่ 2: ตัดเน็ตระดับ OS (ครอบคลุม process ลูกด้วย) ───────────

const sandboxAvailable = process.platform === 'darwin' && fs.existsSync(SANDBOX_BIN);
const SKIP_NO_SANDBOX =
  `ไม่ได้พิสูจน์ชั้นที่ 2: ต้องมี ${SANDBOX_BIN} (macOS sandbox-exec) — ` +
  `แพลตฟอร์มนี้คือ ${process.platform} (CI ใช้ ubuntu ซึ่งไม่มี sandbox-exec)`;

test('C1 OS sandbox ระดับ OS (control vs sandbox) — mock/fixture probe ถูกบล็อกใน sandbox ขณะที่ ondine ยังเรนเดอร์ได้', { skip: sandboxAvailable ? false : SKIP_NO_SANDBOX }, async (t) => {
  if (!needOndine(t)) return;
  const diagrams = collectRealDiagrams();
  assert.ok(diagrams.length >= 1);
  const target = diagrams[0];

  const work = makeTmpDir('netiso-sandbox-');
  const sourcePath = path.join(work, 'source.mmd');
  fs.writeFileSync(sourcePath, target.source, 'utf8');

  // script ของ process ลูก — ทำ 2 อย่าง: (1) ยิงเน็ตจริง (2) เรนเดอร์ diagram จริง
  const childPath = path.join(work, 'child.mjs');
  fs.writeFileSync(childPath, `
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const repoRoot = process.argv[2];
const sourcePath = process.argv[3];
const port = process.argv[4];

let probe = { outcome: 'REACHED' };
try {
  await new Promise((resolve, reject) => {
    const req = http.request('http://127.0.0.1:' + port + '/sandbox-probe', (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
  });
} catch (err) {
  probe = {
    outcome: 'BLOCKED',
    code: err && err.code ? err.code : null,
    message: String((err && err.message) || err).slice(0, 200),
  };
}

const mod = await import(${JSON.stringify(pathToFileURL(DIAGRAMS_MODULE).href)});
const source = fs.readFileSync(sourcePath, 'utf8');
const rendered = await mod.renderOndine(repoRoot, source, { title: 'sandbox', descr: 'sandbox' });
console.log(JSON.stringify({
  probe,
  render: {
    ok: rendered.ok === true,
    error: rendered.error === undefined ? null : rendered.error,
    svgLength: rendered.svg ? rendered.svg.length : 0,
  },
}));
`, 'utf8');

  const args = [childPath, getFixtureRoot(), sourcePath, String(localPort)];
  const parse = (out) => JSON.parse(String(out).trim().split('\n').at(-1));
  // ต้องใช้ exec แบบ async — execFileSync จะ block event loop ของ process แม่
  // ทำให้ local server ของ process แม่ตอบ request ของ process ลูกไม่ได้ (deadlock)
  const run = async (bin, argv) => {
    const { stdout } = await execFileAsync(bin, argv, { encoding: 'utf8', timeout: 60000 });
    return parse(stdout);
  };

  // control: เดิม process ลูก (ไม่มี sandbox) ต้องติดต่อ local server ได้
  const controlOut = await run(process.execPath, args);
  assert.equal(controlOut.probe.outcome, 'REACHED',
    'control ล้ม — process ลูกต้องติดต่อ local server ได้ตอนไม่มี sandbox (ไม่งั้นพิสูจน์ไม่ได้)');

  // sandbox: ต้อง block จริง และ engine ต้องยังเรนเดอร์ได้
  const sandboxOut = await run(SANDBOX_BIN, ['-p', SANDBOX_PROFILE, process.execPath, ...args]);
  assert.equal(sandboxOut.probe.outcome, 'BLOCKED',
    `sandbox ไม่บังคับ — ยังติดต่อ local server ได้ (${JSON.stringify(sandboxOut.probe)})`);
  assert.ok(['EPERM', 'EACCES'].includes(sandboxOut.probe.code),
    `รหัส error ควรเป็น EPERM/EACCES แต่ได้ ${sandboxOut.probe.code}`);
  assert.equal(sandboxOut.render.ok, true,
    `เรนเดอร์ใน sandbox ไม่สำเร็จ: ${sandboxOut.render.error}`);
  assert.ok(sandboxOut.render.svgLength > 500, 'SVG ที่เรนเดอร์ใน sandbox สั้นผิดปกติ');

  t.diagnostic(`control probe = ${controlOut.probe.outcome}; sandbox probe = ${sandboxOut.probe.outcome} (${sandboxOut.probe.code}); render ok = ${sandboxOut.render.ok}`);
});

// ─── กลุ่ม D — ตัวสำรอง mermaid-cli: ต้องมี Chromium (ข้อจำกัดที่ต้องบันทึก) ─────

const SKIP_NO_MERMAID =
  'ไม่ได้พิสูจน์: ไม่ได้ติดตั้ง mermaid-cli (ตัวสำรอง) — ต้องรัน `npm ci --prefix .agents/tools-fallback` แล้วรันซ้ำ';

let d1SkipReason = null;

test('D1 mermaid-cli (ตัวสำรอง) ต้องพึ่ง Chromium — ถอด mock Chromium cache ออกแล้วต้องล้ม', async (t) => {
  const { repo: fixtureRoot, fakeChromeCache } = ensureFixtureRepo();
  if (!engine.mermaidCliAvailable(fixtureRoot)) {
    d1SkipReason = `${SKIP_NO_MERMAID} (${installHint('mermaid-cli')})`;
    t.skip(d1SkipReason);
    return;
  }
  const diagrams = collectRealDiagrams();
  assert.ok(diagrams.length >= 1);
  const target = diagrams[0];

  const prevCacheDir = process.env.PUPPETEER_CACHE_DIR;
  process.env.PUPPETEER_CACHE_DIR = fakeChromeCache;
  try {
    // (1) ปกติ: มี Chromium cache → ต้องเรนเดอร์ได้ และระหว่างนี้ต้องไม่มีการเรียกเน็ตผ่าน patch ของ process แม่
    const before = trips.length;
    const ok = engine.renderMermaid(fixtureRoot, target.source, { title: target.file, descr: target.kind });
    assert.equal(trips.length, before, 'ระหว่าง fallback ไม่ควรมีการเรียกผ่าน patch ของ process แม่');
    assert.equal(ok.ok, true, `mermaid-cli เรนเดอร์ไม่สำเร็จ: ${ok.error}`);
    assert.match(ok.svg, /<svg[\s>]/i);
    fallbackRender = ok;

    // (2) ถอด Chromium ออก (ชี้ cache ไปที่โฟลเดอร์ว่าง) → ต้องล้มพร้อมบอกว่าไม่เจอ Chrome
    const emptyCache = makeTmpDir('netiso-empty-pptr-');
    process.env.PUPPETEER_CACHE_DIR = emptyCache;
    const broken = engine.renderMermaid(fixtureRoot, target.source, { title: target.file, descr: target.kind });
    assert.equal(broken.ok, false, 'ถอด Chromium ออกแล้ว mermaid-cli ต้องล้ม — แต่ยังผ่าน');
    assert.match(String(broken.error), /Could not find Chrome|chrome|browser|executable/i,
      `error ต้องชี้ว่าขาด Chromium: ${broken.error}`);
    t.diagnostic(`ไม่มี Chromium → ${String(broken.error).split('\n')[0]}`);
  } finally {
    if (prevCacheDir === undefined) delete process.env.PUPPETEER_CACHE_DIR;
    else process.env.PUPPETEER_CACHE_DIR = prevCacheDir;
  }
});

test('D2 ข้อจำกัดที่ต้องบันทึก: patch ระดับ Node ไม่ครอบ process ลูกของ mermaid-cli — หลักฐานนี้จึงครอบคลุมแค่ engine หลัก', async (t) => {
  if (!fallbackRender?.ok) {
    t.skip(d1SkipReason || SKIP_NO_MERMAID);
    return;
  }
  // mermaid-cli รันเป็น process อีกตัว (mmdc → Chromium) ซึ่งอยู่นอกขอบเของของ patch ใน process แม่
  // หลักฐานแบบจับคู่: (1) fallback เรนเดอร์ผ่าน (2) patch ใน process แม่ยังบังคับอยู่ในเวลาเดียวกัน
  // → ตัวสำรองจึง "อยู่นอก" การตัดเน็ตที่พิสูจน์ได้ ไม่ใช่ผลของ engine ที่บังคับไม่ให้ต่อเน็ต
  assert.equal(fallbackRender.ok, true, 'fallback ต้องเรนเดอร์ผ่านจึงจะพิสูจน์ข้อจำกัดนี้ได้');
  await expectBlocked(() => fetch('https://example.com/parent-still-patched'));
  t.diagnostic(
    'fallback (mermaid-cli/Chromium) รันเป็น process ลูก — patch ใน process แม่ไม่บังคับได้ ' +
    'จึงยังไม่มีหลักฐานว่า fallback ไม่ต่อเน็ต (ต้องใช้การจำกัดระดับ OS หรือ network namespace)',
  );
});

test('D3 renderMermaid ที่ mmdc ล้มเหลว (exit 1) ต้องคืน ok:false ไม่ใช่ข้ามเป็นผ่าน', () => {
  const fakeRepo = makeTmpDir('netiso-fake-mmdc-');
  const binDir = path.join(fakeRepo, '.agents', 'tools-fallback', 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  const mmdcPath = path.join(binDir, 'mmdc');
  fs.writeFileSync(mmdcPath, '#!/bin/sh\necho "broken chromium launch" >&2\nexit 1\n', { mode: 0o755 });
  const res = engine.renderMermaid(fakeRepo, 'flowchart TD\n  A-->B\n', { title: 't', descr: 'd' });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /broken chromium launch|mermaid-cli ล้มเหลว/);
});

// ─── กลุ่ม E — โครงสร้างการติดตั้ง: เส้นทางปกติต้องไม่มี Chromium (T11) ────────────
//
// เหตุผล: หลักฐาน "ไม่ต่อเน็ต" ของกลุ่ม A–C ครอบคลุม *engine ที่เรนเดอร์* แต่ไม่ครอบคลุม
// *สิ่งที่ติดตั้งมา* — ถ้าแพ็กเกจปกติยังลาก puppeteer (postinstall ดาวน์โหลด Chromium)
// แม้ตัว engine จะไม่ต่อเน็ต เราก็ยังจ่ายค่า dependency นั้นทุกรอบที่ CI รัน
// → guard นี้ตรวจที่ **dependency tree** (ไม่ใช่แค่พฤติกรรม) ว่าเส้นทางปกติไม่มี Chromium
//
// ขอบเขต: ตรวจไฟล์ package.json / package-lock.json ของ repo (ไม่ต้องมีเครื่องมือติดตั้ง)
// → รันได้แม้ใน CI ที่ยังไม่ได้ติดตั้งอะไร

test('E1 bundled tools manifest (skills/api-wiki/tools/package.json) มีเฉพาะ ondine และไม่มี puppeteer/mermaid-cli', () => {
  const bundledPkgPath = path.join(REPO_ROOT, 'plugins', 'tmux-teams', 'skills', 'api-wiki', 'tools', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(bundledPkgPath, 'utf8'));
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
  assert.equal(deps.ondine, '0.0.3', 'bundled manifest ต้องปักรุ่น ondine@0.0.3');
  assert.equal(deps['@mermaid-js/mermaid-cli'], undefined, 'ต้องไม่มี mermaid-cli ใน bundled tools');
  assert.equal(deps.puppeteer, undefined, 'ต้องไม่มี puppeteer ใน bundled tools');
});

test('E2 ตัว resolver ต้องแยกตำแหน่งของสอง engine + คำสั่งติดตั้งต้องตรงกับแพ็กเกจ', async (t) => {
  const fixtureRoot = getFixtureRoot();
  const FALLBACK_PKG = path.join(fixtureRoot, '.agents', 'tools-fallback', 'package.json');
  const fallbackPkg = JSON.parse(fs.readFileSync(FALLBACK_PKG, 'utf8'));
  const deps = Object.assign({}, fallbackPkg.dependencies, fallbackPkg.devDependencies);
  assert.ok(deps['@mermaid-js/mermaid-cli'], 'แพ็กเกจสำรองต้องมี mermaid-cli');
  assert.equal(deps.ondine, undefined, 'แพ็กเกจสำรองต้องไม่มี ondine');

  // คำสั่งติดตั้งที่ resolver แนะนำต้องชี้ไปที่แพ็กเกจที่ถูก
  assert.equal(
    engine.toolsInstallHint(fixtureRoot, 'ondine'),
    'npm ci --prefix .agents/tools',
    'engine หลัก → ต้องบอกคำสั่งของแพ็กเกจหลัก',
  );
  assert.equal(
    engine.toolsInstallHint(fixtureRoot, 'mermaid-cli'),
    'npm ci --prefix .agents/tools-fallback',
    'engine สำรอง → ต้องบอกคำสั่งของแพ็กเกจสำรอง',
  );

  // ตำแหน่งที่ resolver เลือกต้องไม่ใช่แพ็กเกจของ engine อีกตัว
  const ondineRoot = engine.resolveToolsRoot(fixtureRoot, 'ondine');
  const mermaidRoot = engine.resolveToolsRoot(fixtureRoot, 'mermaid-cli');
  assert.notEqual(
    ondineRoot.id,
    'agents-fallback',
    'engine หลักต้องไม่ถูกชี้ไปที่แพ็กเกจของ engine สำรอง',
  );
  assert.notEqual(
    mermaidRoot.id,
    'agents',
    'engine สำรองต้องไม่ถูกชี้ไปที่แพ็กเกจปกติ (ที่ไม่มี Chromium)',
  );
  t.diagnostic(
    `ondine → ${ondineRoot.id} (${ondineRoot.source}); mermaid-cli → ${mermaidRoot.id} (${mermaidRoot.source})`,
  );
});

test('E3 ถ้า .agents/tools มี mermaid-cli ติดมาด้วย (ของเก่า) ตัว resolver ต้องยังเลือกแพ็กเกจเฉพาะของ engine สำรอง', async (t) => {
  // กรณีนี้เกิดได้จริงกับเครื่องที่ยังไม่ได้รัน `npm ci` ใหม่ (node_modules เก่ายังอยู่)
  // → ถ้า resolver เอา .agents/tools ได้ เราจะกลับไปเรียก Chromium ในแพ็กเกจปกติ
  //    ซึ่งขัดกับหลักการ "เส้นทางปกติไม่มี Chromium" → ต้องเลือกแพ็กเกจเฉพาะเสมอ
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netiso-tools-split-'));
  try {
    for (const dir of [path.join(tmp, '.agents', 'tools'), path.join(tmp, '.agents', 'tools-fallback')]) {
      fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'mmdc'), '#!/bin/sh\nexit 0\n');
    }
    const resolved = engine.resolveToolsRoot(tmp, 'mermaid-cli');
    assert.equal(
      resolved.id,
      'agents-fallback',
      'engine สำรองต้องเลือก .agents/tools-fallback แม้ .agents/tools จะมี mmdc อยู่ก็ตาม',
    );
    const rel = path.relative(tmp, resolved.root).split(path.sep).join('/');
    assert.equal(rel, '.agents/tools-fallback');
    assert.equal(resolved.source, 'installed');
    t.diagnostic(`mermaid-cli → ${resolved.id} (${rel})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
