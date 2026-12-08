#!/usr/bin/env node
// diagrams.mjs — เรนเดอร์ Mermaid เป็น SVG ตอน build (api-wiki)
//
// เหตุผลที่มีไฟล์นี้: หน้าเว็บต้องเห็นภาพแม้ปิด JavaScript และต้องไม่มี CDN/script ภายนอก
// ทางเลือกที่ผ่านคือสร้าง SVG ตอน build แล้ว inline เข้า HTML — ต้องมี dependency ตอน build
// แต่ผลลัพธ์ในเบราว์เซอร์ไม่พึ่งอะไรภายนอก
//
// สอง engine (ตัดสินใจ 2026-10-01 โดย Master):
//   1. ondine (Rust/WASM) = ตัวหลัก — ไม่ต้องมี Chromium, เรนเดอร์ในโปรเซส 0.2ms,
//      SVG สะอาด (ไม่มี <style> ภายใน), ธีมตาม CSS variables ได้
//   2. mermaid-cli (Node + Chromium) = ตัวสำรอง — ครอบคลุม syntax กว้างกว่า แต่ต้องมี
//      Chromium (~1.3GB) และเคยทำให้ภาพหายเงียบๆ เมื่อ cache ถูกล้าง (2026-10-01)
//
// ตัวสำรองเป็น **opt-in** (T10 — ตัดสินใจโดย PM): เปิดด้วย env var `API_WIKI_MERMAID_FALLBACK=1`
//   เหตุผล: fallback เป็น process ลูก (mmdc → Chromium) จึงอยู่นอกขอบเขตของหลักฐาน
//   "ไม่ต่อเน็ต" ของ T3 (patch ระดับ Node ครอบแค่ process แม่) → เส้นทางปกติของ build
//   ต้องไม่มี Chromium และพิสูจน์เรื่องเน็ตได้เต็มร้อย (ดูเหตุผลใน mermaidFallbackEnabled)
//
// การติดตั้งก็ถูกแยกเป็นสองแพ็กเกจ (T11):
//   `.agents/tools`           → ondine เท่านั้น (เรนเดอร์ในโปรเซส ไม่ต้องมี Chromium ไม่ต่อเน็ต)
//   `.agents/tools-fallback`  → mermaid-cli เท่านั้น (ต้องมี Chromium) — ติดตั้งเมื่ออยากใช้ fallback
//   → เส้นทางปกติของ build และ CI จึงไม่มี Chromium อยู่เลย (ไม่มี puppeteer ใน dependency tree
//     ของแพ็กเกจหลัก → postinstall ของ puppeteer จึงไม่มีทางดาวน์โหลด Chromium)
//
// ข้อห้ามที่บังคับในไฟล์นี้:
//  - ห้ามปล่อย dependency นี้ไปกับ output ของเว็บ (assets/ ต้องมีแต่ style.css + wiki.js)
//  - ต้องตรวจ SVG ทุกใบ: script/foreignObject/remote reference = ไม่ผ่าน
//  - engine ที่ใช้เรนเดอร์แต่ละภาพต้องถูกบันทึกลง manifest (ตรวจย้อนได้)
//  - ถ้า engine หลักล้มและ fallback ไม่ได้เปิด = build ต้องล้ม ไม่ใช่ข้าม
//  - ห้ามเรียก mermaid-cli นอกเวลาที่เปิด fallback ด้วย env var (เส้นทางปกติต้องไม่แตะ Chromium)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ─── ตำแหน่งเครื่องมือ build (build tools) ─────────────────────────────────────

/** ชื่อ engine สองตัว (ประกาศที่นี่เพราะตารางตำแหน่งเครื่องมืออ้างถึงมัน) */
export const ENGINE_ONDINE = 'ondine';
export const ENGINE_MERMAID = 'mermaid-cli';

/**
 * ตำแหน่งที่วางเครื่องมือ build ได้ — **แยกตาม engine** (T11)
 *
 *   1. `.agents/tools`             ตำแหน่งหลัก — **ondine** (engine หลัก)
 *                                  package.json + package-lock.json อยู่ใน git
 *                                  → CI ติดตั้งเองได้ (`npm ci --prefix .agents/tools`)
 *                                  → ไม่มี Chromium เลย (mermaid-cli แยกออกไปแล้ว)
 *   2. `.agents/tools-fallback`    ตำแหน่งของ **mermaid-cli** (ตัวสำรอง — ต้องมี Chromium)
 *                                  ติดตั้งเมื่ออยากใช้ fallback เท่านั้น
 *                                  → `npm ci --prefix .agents/tools-fallback`
 *   3. `.cache/api-contract/tools` ตำแหน่งเดิม — ไม่ถูก commit (อยู่ใต้ .gitignore)
 *                                  → เก็บไว้เพื่อรองรับเครื่องที่ติดตั้งไว้แล้วแบบเก่า
 *                                    (ที่นั่นอาจมีทั้งสอง engine — ตัว resolver ตรวจจริงทุกครั้ง)
 *
 * กฎการเลือก (ห้ามเปลี่ยนเงียบๆ — ทุกจุดที่เรียกต้องรายงานได้ว่าเลือกอันไหน):
 *   - **เลือกที่เดียวต่อ engine** — engine หลักกับ engine สำรองอาศัยคนละตำแหน่งก็ได้
 *     แต่ห้ามผสมแพ็กเกจของคนละ engine ในโฟลเดอร์เดียวกัน (จะทำให้ "แพ็กเกจไหนถูกติดตั้ง"
 *     กลายเป็นคำถามที่ตอบยาก และทำให้เส้นทางปกติมี Chromium ปนมา)
 *   - เลือกตำแหน่งแรกที่ **มี engine นั้นอยู่จริง** (ตรวจจากไฟล์จริง ไม่เดา) → เลือกที่เดียว
 *   - ถ้าไม่มีที่ไหนเลย → ชี้ไปที่ตำแหน่งหลักของ engine นั้น เพื่อให้ข้อความวินิจฉัยชี้ไปที่
 *     ตำแหน่งที่ commit ได้ (แหล่งที่ CI ติดตั้งจริง) ไม่ใช่ที่ที่ลืมไป
 */
export const TOOLS_LOCATIONS = [
  {
    id: 'agents',
    label: '.agents/tools',
    parts: ['.agents', 'tools'],
    engines: [ENGINE_ONDINE],
    defaultFor: [ENGINE_ONDINE],
    order: { [ENGINE_ONDINE]: 1, [ENGINE_MERMAID]: 3 },
  },
  {
    id: 'agents-fallback',
    label: '.agents/tools-fallback',
    parts: ['.agents', 'tools-fallback'],
    engines: [ENGINE_MERMAID],
    defaultFor: [ENGINE_MERMAID],
    order: { [ENGINE_ONDINE]: 3, [ENGINE_MERMAID]: 1 },
  },
  {
    id: 'cache',
    label: '.cache/api-contract/tools',
    parts: ['.cache', 'api-contract', 'tools'],
    engines: [ENGINE_ONDINE, ENGINE_MERMAID],
    defaultFor: [],
    order: { [ENGINE_ONDINE]: 2, [ENGINE_MERMAID]: 2 },
  },
];

/** ตำแหน่งที่เป็นไปได้ทั้งหมด พร้อม path เต็ม (เรียงตามลำดับที่เลือก) */
export function toolsRootCandidates(repoRoot) {
  const envToolsDir = process.env.API_WIKI_TOOLS_DIR?.trim();
  if (envToolsDir) {
    return [{
      id: 'env',
      label: envToolsDir,
      root: resolve(envToolsDir),
      engines: [ENGINE_ONDINE, ENGINE_MERMAID],
      defaultFor: [],
      order: { [ENGINE_ONDINE]: 0, [ENGINE_MERMAID]: 0 },
    }];
  }
  // ปลอดภัยโดยค่าเริ่มต้น: ไม่อ่านโค้ดจาก .agents/tools* ของ target repo เอง ยกเว้น opt-in ชัดเจน
  if (process.env.API_WIKI_ALLOW_REPO_TOOLS === '1') {
    return TOOLS_LOCATIONS.map((loc) => ({
      id: loc.id,
      label: loc.label,
      root: join(repoRoot, ...loc.parts),
      engines: loc.engines,
      defaultFor: loc.defaultFor,
      order: loc.order,
    }));
  }
  const bundledToolsRoot = join(dirname(dirname(fileURLToPath(import.meta.url))), 'tools');
  return [{
    id: 'bundled',
    label: 'plugin bundled tools',
    root: bundledToolsRoot,
    engines: [ENGINE_ONDINE, ENGINE_MERMAID],
    defaultFor: [ENGINE_ONDINE, ENGINE_MERMAID],
    order: { [ENGINE_ONDINE]: 1, [ENGINE_MERMAID]: 1 },
  }];
}

/**
 * ตำแหน่งที่มี engine หนึ่ง ๆ อยู่จริงหรือไม่ — ตรวจจากไฟล์จริง ไม่เดา
 *
 *   ondine      → node_modules/ondine/dist/compiler/index.js (หรือ dist/index.js)
 *   mermaid-cli → node_modules/.bin/mmdc
 */
export function enginePresentAt(root, engine) {
  if (engine === ENGINE_ONDINE) {
    const base = join(root, 'node_modules', 'ondine', 'dist');
    // ต้องเช็คไฟล์ที่ loadOndine() import จริง — ไม่งั้นบางเครื่องจะผ่านการเช็ค
    // แต่พอเรียกแล้วพังตอน import
    return existsSync(join(base, 'compiler', 'index.js')) || existsSync(join(base, 'index.js'));
  }
  if (engine === ENGINE_MERMAID) {
    return existsSync(join(root, 'node_modules', '.bin', 'mmdc'));
  }
  return false;
}

/**
 * เลือกตำแหน่งเครื่องมือ build ที่จะใช้ **สำหรับ engine หนึ่ง ๆ** — เลือกที่เดียวเท่านั้น
 * (ไม่ fallback เงียบๆ) คืน { root, id, label, source, engine, candidates }
 *   source = 'installed' → พบ engine นั้นจริงที่ตำแหน่งนั้น
 *   source = 'missing'   → ไม่พบที่ไหนเลย → ชี้ไปที่ตำแหน่งหลักของ engine นั้น
 */
export function resolveToolsRoot(repoRoot, engine = ENGINE_ONDINE) {
  const candidates = toolsRootCandidates(repoRoot);
  const envCand = candidates.find((c) => c.id === 'env');
  // เมื่อผู้รันระบุ API_WIKI_TOOLS_DIR ชัดเจน ห้ามไหลทะลุลงไปรัน binary ใน .agents/tools* ของ target repo
  if (envCand) {
    return {
      root: envCand.root,
      id: envCand.id,
      label: envCand.label,
      source: enginePresentAt(envCand.root, engine) ? 'installed' : 'missing',
      engine,
      candidates: [envCand],
    };
  }
  // เรียงตามลำดับที่ออกแบบไว้ของแต่ละ engine (ไม่ใช่ลำดับใน TOOLS_LOCATIONS เสมอ)
  const ordered = [...candidates].sort((a, b) => (a.order[engine] ?? 99) - (b.order[engine] ?? 99));
  const installed = ordered.find((c) => enginePresentAt(c.root, engine));
  if (installed) {
    return {
      root: installed.root,
      id: installed.id,
      label: installed.label,
      source: 'installed',
      engine,
      candidates,
    };
  }
  const primary = ordered.find((c) => c.defaultFor.includes(engine)) ?? ordered[0];
  return {
    root: primary.root,
    id: primary.id,
    label: primary.label,
    source: 'missing',
    engine,
    candidates,
  };
}

/** โฟลเดอร์เครื่องมือ build ที่เลือกไว้ (เลือกที่เดียว) สำหรับ engine ที่ระบุ */
export function toolsRoot(repoRoot, engine = ENGINE_ONDINE) {
  return resolveToolsRoot(repoRoot, engine).root;
}

/** path ของตำแหน่งที่เลือก เทียบกับ repoRoot (ใช้ในข้อความวินิจฉัย) */
export function toolsRootRel(repoRoot, engine = ENGINE_ONDINE) {
  const rel = relative(repoRoot, toolsRoot(repoRoot, engine));
  return (rel || '.').split(/[\\/]/).join('/');
}

/**
 * คำสั่งติดตั้งเครื่องมือของ engine ที่ระบุ — **ต้องบอกคำสั่งที่ถูก** (T11)
 *   ondine      → npm ci --prefix .agents/tools
 *   mermaid-cli → npm ci --prefix .agents/tools-fallback
 *
 * หมายเหตุ: ใช้ตำแหน่งหลักของ engine (ที่ commit ได้) เสมอ ไม่ใช่ตำแหน่งที่เผลอ
 * เลือกได้ เพราะผู้ใช้ต้องการคำสั่งที่ "รันแล้วได้ผลที่ถูก" ไม่ใช่คำสั่งที่ชี้ไปหา
 * โฟลเดอร์ที่ไม่ได้ commit
 */
export function toolsInstallHint(repoRoot, engine = ENGINE_ONDINE) {
  if (process.env.API_WIKI_ALLOW_REPO_TOOLS === '1') {
    const primary = toolsRootCandidates(repoRoot).find((c) => c.defaultFor.includes(engine));
    const rel = primary
      ? relative(repoRoot, primary.root).split(/[\\/]/).join('/')
      : toolsRootRel(repoRoot, engine);
    return `npm ci --prefix ${rel}`;
  }
  const subDir = engine === ENGINE_MERMAID ? '.agents/tools-fallback' : '.agents/tools';
  return `API_WIKI_TOOLS_DIR=/path/to/trusted/tools (หรือ opt-in: API_WIKI_ALLOW_REPO_TOOLS=1 npm ci --prefix ${subDir})`;
}

export function mmdcBin(repoRoot) {
  return join(toolsRoot(repoRoot, ENGINE_MERMAID), 'node_modules', '.bin', 'mmdc');
}

export function mermaidCliAvailable(repoRoot) {
  return existsSync(mmdcBin(repoRoot));
}

/** แยก mermaid fences ออกจาก section — คืนโค้ดบล็อกแรกที่เป็น sequence หรือ flowchart */
export function extractMermaidSource(sectionText) {
  const text = String(sectionText ?? '');
  const re = /```\s*mermaid\s*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const body = m[1];
    if (/^\s*(sequenceDiagram|flowchart|graph)\b/m.test(body)) return body;
  }
  return null;
}

const FORBIDDEN = [
  [/<script/i, 'script tag'],
  [/\bon\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, 'inline event handler'],
  [/<foreignObject/i, 'foreignObject'],
  [/<(?:iframe|object|embed|set|animate)\b/i, 'active/embedded SVG element'],
  [/@import\b/i, 'CSS @import'],
  [/url\(\s*['"]?\s*(?:https?:|\/\/|data:|javascript:|vbscript:)/i, 'unsafe CSS url()'],
];

/**
 * ตรวจ SVG ที่ได้จาก engine ก่อนฝังเข้า HTML (บล็อก script, event handler, และ URI นอกเหนือจาก #fragment)
 * คืน {ok, reason} — ไม่ throw เพื่อให้ผู้เรียกรายงานต่อได้ทีละ endpoint
 */
export function inspectSvg(svg) {
  const scrubbed = String(svg).replace(/user:\/\/[^"')\s]*/g, '');
  for (const [re, label] of FORBIDDEN) {
    if (re.test(scrubbed)) return { ok: false, reason: `SVG มี${label} — ไม่ยอมรับ` };
  }
  const loadingAttrs = /\b(?:href|src|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = loadingAttrs.exec(scrubbed)) !== null) {
    const url = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (url === '' || url.startsWith('#')) continue;
    return { ok: false, reason: `SVG มีการอ้างอิงภายนอกหรือ URI ต้องห้าม: ${url.slice(0, 60)}` };
  }
  if (!/<svg[\s>]/i.test(scrubbed)) return { ok: false, reason: 'ผลลัพธ์ไม่ใช่ SVG' };
  return { ok: true, reason: null };
}

/**
 * ใส่ชื่อให้อ่านออก (accessible name) ให้ SVG — AC-10
 *
 * ทำไมต้องมี helper ร่วม: engine หลัก (ondine) คืน SVG ที่มี role="graphics-document document"
 * แต่ไม่มี <title> ส่วน engine สำรอง (mermaid-cli) ก็ไม่มี <title> เช่นกัน ถ้าใส่ชื่อเอง
 * ด้วยวิธีต่างกันสองทาง ผลลัพธ์จะไม่เหมือนกัน และเสี่ยงสร้าง attribute role ซ้ำสองตัว
 * (HTML parser เก็บตัวแรก ที่เหลือกลายเป็น attribute ที่ไม่มีความหมาย)
 *
 * ผลลัพธ์: role="img" + aria-label + <title>/<desc> เป็น element แรกใน <svg>
 * คืน svg เดิมถ้าไม่มี tag <svg> หรือมี <title> อยู่แล้ว (ไม่เขียนทับของ engine)
 */
export function addAccessibleName(svg, title, descr) {
  const text = String(svg ?? '');
  if (!title && !descr) return text;
  if (/<title[\s>]/i.test(text)) return text;
  const open = text.match(/<svg\b[^>]*>/i);
  if (!open) return text;
  const label = escapeXml(title || descr || '');
  let tag = open[0]
    // role เดิมของ engine (graphics-document document) ไม่ใช่ชื่อที่ screen reader อ่าน
    // ใช้ img ซึ่งเป็น pattern มาตรฐานของภาพนิ่ง และลบของเดิมเพื่อไม่ให้ attribute ซ้ำ
    .replace(/\srole\s*=\s*"[^"]*"/i, '')
    .replace(/\saria-label\s*=\s*"[^"]*"/i, '');
  tag = tag.replace(/^<svg\b/i, () => `<svg role="img" aria-label="${label}"`);
  const kids =
    `<title>${escapeXml(title || '')}</title>` + (descr ? `<desc>${escapeXml(descr)}</desc>` : '');
  // ใช้ฟังก์ชันแทนสตริงใน replacement — ชื่อ endpoint อาจมี $& หรือ $' ซึ่งถ้าใส่เป็นสตริง
  // Node จะตีความเป็น pattern ของ replace แล้ว SVG พังเงียบๆ
  return text.replace(open[0], () => `${tag}${kids}`);
}

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * ให้ id ใน SVG ไม่ซ้ำข้ามหน้า (AC-06: unique SVG IDs)
 *
 * ต้องแก้ทั้ง id ที่ประกาศและ reference ที่ชี้ไปหา (url(#...)) ด้วย
 * ถ้าแก้แค่ฝั่ง declaration เช่น <marker id="..."> แต่ไม่แก้ฝั่ง
 * marker-end="url(#...)" แล้วลูกศรหาย เส้นกลายเป็นหมีดหนาทับข้อความจนอ่านไม่ออก
 * (เกิดจริง 2026-10-01 — flowchart pilot อ่านไม่ออกเพราะเรื่องนี้)
 */
export function scopeSvgIds(svg, scope) {
  const map = new Map();
  let out = svg.replace(/\sid="([^"]+)"/g, (full, id) => {
    if (!map.has(id)) map.set(id, `${scope}-${id}`);
    return ` id="${map.get(id)}"`;
  });
  for (const [from, to] of map) {
    out = out.split(`url(#${from})`).join(`url(#${to})`);
    out = out.split(`href="#${from}"`).join(`href="#${to}"`);
    out = out.split(`xlink:href="#${from}"`).join(`xlink:href="#${to}"`);
  }
  // mermaid เขียน CSS ภายใน <style> เป็น "#<id> .xxx{...}" — ถ้าไม่แก้ฝั่งนี้ selector
  // จะไม่ match id ที่ถูก scope แล้ว และ path เส้นเชื่อมค้าง fill ค่าแรก (สีดำทึบ)
  // เส้นทับข้อความ — เกิดจริง 2026-10-01 กับ flowchart แรกที่ได้
  // mermaid เขียน selector ใน <style> หลายรูป: "#id .cls", "#id .cls1,.cls2{...}",
  // "#id >tspan" — ต้องแก้ทุกรูป ไม่งั้น CSS ไม่ match และ path/text ค้างค่า default
  // (เกิดจริง 2026-10-01: #my-svg ใน <style> แต่ id จริงคือ sequence-xxxx-my-svg)
  for (const [from, to] of map) {
    out = out.split(`#${from} .`).join(`#${to} .`);
    out = out.split(`#${from}>.`).join(`#${to}>.`);
    out = out.split(`#${from},`).join(`#${to},`);
    out = out.split(`#${from} `).join(`#${to} `);
    out = out.split(`#${from}{`).join(`#${to}{`);
    out = out.split(`#${from}`).join(`#${to}`);
  }
  return out;
}

/**
 * เรนเดอร์ mermaid → SVG (ตรงไปตรงมา ไม่มี cache ข้าม endpoint เพื่อให้ digest ผูกกับ input ได้)
 * คืน {ok, svg|null, source, error}
 */
export function renderMermaid(repoRoot, source, { title, descr } = {}) {
  const bin = mmdcBin(repoRoot);
  if (!existsSync(bin)) {
    return {
      ok: false,
      svg: null,
      source,
      error:
        `ไม่พบ mermaid-cli ที่ ${toolsRootRel(repoRoot, ENGINE_MERMAID)} — ` +
        `ติดตั้งด้วย ${toolsInstallHint(repoRoot, ENGINE_MERMAID)}`,
    };
  }
  const dir = mkdtempSync(join(tmpdir(), 'api-wiki-mmd-'));
  const inFile = join(dir, 'in.mmd');
  const outFile = join(dir, 'out.svg');
  try {
    writeFileSync(inFile, source, 'utf8');
    // mermaid 11 ไม่ยอมรับ width/height ใน config ของ sequence — ต้องส่งผ่าน CLI
    // ไม่งั้น viewBox จะกว้างตามจำนวน actor (5888px เมื่อมี 4 ผู้เรียก) แล้วถูก CSS
    // ของหน้าเว็บย่อจนตัวอักษรอ่านไม่ออก (เกิดจริง 2026-10-01)
    const args = [
      '-i', inFile, '-o', outFile,
      '-b', 'transparent',
      '-w', '1100', '-H', '760',
      '--configFile', join(dir, 'config.json'),
    ];
    // themeVariables ต้องกำหนดสีให้ครบ — ถ้าไม่กำหนด mermaid จะวาดพื้น node เป็นสีดำ
    // แล้วข้อความกลายเป็นหมีดดำอ่านไม่ออก (เกิดจริง 2026-10-01)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      theme: 'base',
      // 'strict' ตัด <style> ภายในของ mermaid ทิ้ง ทำให้ path เส้นเชื่อมไม่มี fill/stroke
      // และกลายเป็นหมีดดำทับข้อความ (เกิดจริง 2026-10-01) — ใช้ 'loose' แล้วคุ้มด้วย
      // inspectSvg() ที่บล็อก script/event handler/foreignObject/remote reference ทุกครั้ง
      securityLevel: 'loose',
      htmlLabels: false,
      flowchart: { htmlLabels: false, useMaxWidth: false, curve: 'basis', nodeSpacing: 40, rankSpacing: 55, width: 900, labelColor: '#1f1f1f', edgeColor: '#5f6368', nodeColor: '#eef3fb', nodeBorderColor: '#8aa6cc' },
      // sequence: ห้ามใช้ useMaxWidth:true และ wrap:true พร้อมกัน — มันขยาย viewBox
      // ตามความยาวข้อความจนกว้างหลายพันพิกเซล แล้ว CSS ของหน้าเว็บย่อจนตัวอักษร
      // เล็กจนอ่านไม่ออก (เกิดจริง 2026-10-01: viewBox 5888px ย่อเหลือ 1040px = 5.7 เท่า)
      // wrap:true ทำให้ mermaid ขยายตามความยาวข้อความแล้ว CSS ของหน้าเว็บย่อจนอ่านไม่ออก
      sequence: { useMaxWidth: false, wrap: false, actorMargin: 90, boxMargin: 14, messageMargin: 40, diagramMarginX: 20, diagramMarginY: 10 },
      // flowchart-v2 ใช้ชื่อสีเฉพาะของตัวเอง — ถ้าไม่กำหนด path จะไม่มี fill/stroke
      // แล้วกลายเป็นหมีดดำทับข้อความ (เกิดจริง 2026-10-01)
      themeVariables: {
        fontFamily: 'Noto Sans Thai, -apple-system, Segoe UI, sans-serif',
        fontSize: '15px',
        primaryColor: '#eef3fb',
        primaryTextColor: '#1f1f1f',
        primaryBorderColor: '#8aa6cc',
        lineColor: '#5f6368',
        secondaryColor: '#f1f3f4',
        tertiaryColor: '#ffffff',
        background: '#ffffff',
        mainBkg: '#eef3fb',
        nodeBorder: '#8aa6cc',
        clusterBkg: '#f7f9fc',
        clusterBorder: '#c9d6e8',
        edgeLabelBackground: '#ffffff',
        titleColor: '#1f1f1f',
        actorBkg: '#eef3fb',
        actorBorder: '#8aa6cc',
        actorTextColor: '#1f1f1f',
        actorLineColor: '#8aa6cc',
        signalColor: '#1f1f1f',
        signalTextColor: '#1f1f1f',
        labelTextColor: '#1f1f1f',
        signalTextColor: '#1f1f1f',
        labelBoxBkgColor: '#eef3fb',
        labelBoxBorderColor: '#8aa6cc',
        labelTextColor: '#1f1f1f',
        loopTextColor: '#1f1f1f',
        noteBkgColor: '#fef7e0',
        noteBorderColor: '#8a6100',
        noteTextColor: '#1f1f1f',
      },
    }), 'utf8');
    execFileSync(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    if (!existsSync(outFile)) return { ok: false, svg: null, source, error: 'mermaid-cli ไม่ได้สร้างไฟล์ SVG' };
    const raw = readFileSync(outFile, 'utf8');
    const check = inspectSvg(raw);
    if (!check.ok) return { ok: false, svg: null, source, error: check.reason };
    // ใส่ accessible name ให้ SVG (AC-10) — mermaid ไม่มี <title> ถ้าไม่มี accTitle ใน source
    const svg = addAccessibleName(raw, title, descr);
    return { ok: true, svg, source, error: null };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err).slice(0, 400);
    return { ok: false, svg: null, source, error: `mermaid-cli ล้มเหลว: ${msg}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function svgDigest(svg) {
  return `sha256:${createHash('sha256').update(svg).digest('hex')}`;
}

// ─── engine: ondine (Rust/WASM) ────────────────────────────────────────────────

export function ondineAvailable(repoRoot) {
  const base = join(toolsRoot(repoRoot, ENGINE_ONDINE), 'node_modules', 'ondine', 'dist');
  // ต้องเช็คไฟล์ที่ loadOndine() import จริง (dist/compiler/index.js) — ไม่งั้น
  // บางเครื่องจะผ่านการเช็คแต่พอเรียกแล้วพังตอน import
  return existsSync(join(base, 'compiler', 'index.js')) || existsSync(join(base, 'index.js'));
}

// cache ต่อ repoRoot — ไม่ใช่ตัวแปรเดียวทั้งโปรเซส เพราะแต่ละ repo มี tools คนละชุด
// (และในเทสแต่ละ fixture เป็นคนละ repo) การแคชข้าม repo ทำให้ผลไม่ซ้ำกับของจริง
const ondineModules = new Map();

/** โหลด ondine/compiler ครั้งเดียวแล้วใช้ซ้ำ (โหลด WASM ครั้งแรกช้าที่สุด) */
function loadOndine(repoRoot) {
  const root = toolsRoot(repoRoot, ENGINE_ONDINE);
  // key = ตำแหน่งเครื่องมือที่เลือกจริง (ไม่ใช่แค่ repoRoot) — เพราะเครื่องมืออาจถูก
  // ย้าย/ติดตั้งใหม่ระหว่างที่โปรเซสยังทำงานอยู่ (เช่น CI ที่ npm ci ก่อน render)
  const key = resolve(root);
  let pending = ondineModules.get(key);
  if (!pending) {
    // entry point ที่เป็นไปได้ (เรียงตามความน่าเชื่อถือ) — ถ้าไฟล์แรกโหลดไม่ได้
    // ให้ลองไฟล์ถัดไป แทนที่จะล้มทั้งที่ยังมีทางได้
    const entries = [
      join(root, 'node_modules', 'ondine', 'dist', 'compiler', 'index.js'),
      join(root, 'node_modules', 'ondine', 'dist', 'index.js'),
    ];
    pending = (async () => {
      let lastErr = null;
      for (const entry of entries) {
        if (!existsSync(entry)) continue;
        try {
          return await import(pathToFileURL(entry).href);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr ?? new Error(`ไม่พบ entry point ของ ondine ที่ ${root}`);
    })().catch((err) => {
      // โหลดไม่สำเร็จ = อย่าแคช promise ที่ reject ค้างไว้ ไม่งั้นทุกครั้งจะ fail
      // ด้วย error เดิมตลอดชีวิตของโปรเซส แม้แต่งแก้ tools ทีหลัง
      ondineModules.delete(key);
      throw err;
    });
    ondineModules.set(key, pending);
  }
  return pending;
}

/**
 * เรนเดอร์ด้วย ondine — ไม่ต้องมี Chromium เรนเดอร์ในโปรเซส SVG สะอาด (ไม่มี <style>)
 * คืน {ok, svg, error} — ไม่ throw เพื่อให้ผู้เรียกลอง engine ถัดไปได้
 */
export async function renderOndine(repoRoot, source, opts = {}) {
  if (!ondineAvailable(repoRoot)) {
    return {
      ok: false,
      svg: null,
      error:
        `ไม่พบแพ็กเกจ ondine ที่ ${toolsRootRel(repoRoot, ENGINE_ONDINE)} — ` +
        `ติดตั้งด้วย ${toolsInstallHint(repoRoot, ENGINE_ONDINE)}`,
    };
  }
  try {
    const mod = await loadOndine(repoRoot);
    const out = await mod.render(source);
    const svg = typeof out === 'string' ? out : out?.svg;
    if (!svg || typeof svg !== 'string') {
      return { ok: false, svg: null, error: 'ondine ไม่ได้คืน SVG' };
    }
    const check = inspectSvg(svg);
    if (!check.ok) return { ok: false, svg: null, error: check.reason };
    // engine หลักต้องมี accessible name เท่ากับตัวสำรอง (AC-10) — ondine ไม่มี <title>
    return { ok: true, svg: addAccessibleName(svg, opts.title, opts.descr), error: null };
  } catch (err) {
    return { ok: false, svg: null, error: `ondine ล้มเหลว: ${String(err?.message ?? err).slice(0, 300)}` };
  }
}

// ─── dual engine ───────────────────────────────────────────────────────────────
// (ชื่อ engine ประกาศไว้ด้านบนแล้ว — ตารางตำแหน่งเครื่องมืออ้างถึงมันก่อน)

// ─── fallback เป็น opt-in (T10) ──────────────────────────────────────────────────

/**
 * ชื่อ env var ที่เปิดตัวสำรอง — **คงที่** (เขียนไว้ใน SKILL.md แล้ว ห้ามเปลี่ยนชื่อ)
 * เปิดด้วย: API_WIKI_MERMAID_FALLBACK=1
 */
export const MERMAID_FALLBACK_ENV = 'API_WIKI_MERMAID_FALLBACK';

/** ค่าที่ถือว่า "เปิด" (ค่าอื่นทั้งหมด = ปิด) */
const FALLBACK_ON_VALUES = new Set(['1', 'true', 'on', 'yes']);

/**
 * ตัวสำรอง (mermaid-cli) เปิดอยู่หรือไม่ — เปิดเมื่อตั้ง env var เท่านั้น (T10)
 *
 * ทำไมต้องเป็น opt-in:
 *   1. fallback เป็น **process ลูก** (mmdc → Chromium) — patch ระดับ Node ที่พิสูจน์
 *      "ไม่ต่อเน็ต" ได้ (16 API + control probe + OS sandbox + mutation check) ครอบคลุม
 *      แค่ process แม่ → จึง **พิสูจน์ fallback ไม่ต่อเน็ตไม่ได้** (พิสูจน์ได้แค่ฝั่งเดียว)
 *   2. sandbox แบบ deny-all ทำให้ Chromium พัง (Chromium ต้อง bind local socket)
 *      → ไม่มีวิธีพิสูจน์ที่ "ทำงานจริง" กับ fallback ในทางปฏิบัติ
 *   3. fallback คือตัวที่ต้องมี Chromium (~1.3GB) ซึ่งเป็นต้นเหตุของภาพหายเงียบ
 *      เมื่อ cache ถูกล้าง (2026-10-01)
 *   → สรุป: เส้นทางปกติของ build ต้องไม่มี Chromium และพิสูจน์เรื่องเน็ตได้เต็มร้อย
 *
 * หมายเหตุ: ค่าที่ยอมรับมีแค่ 1/true/on/yes (ไม่นับ 0/false/off/ค่าว่าง) — เพื่อให้
 * "ไม่ได้ตั้ง" กับ "ตั้งผิด" แยกจากกันได้ชัด (ค่าผิด = ปิด = ปกติ = ปลอดภัย)
 */
export function mermaidFallbackEnabled(env = process.env) {
  const raw = String(env?.[MERMAID_FALLBACK_ENV] ?? '').trim().toLowerCase();
  return FALLBACK_ON_VALUES.has(raw);
}

/** ข้อความบอกวิธีเปิดตัวสำรอง (ใส่ใน error/warning ที่ผู้ใช้ต้องแก้เองได้) */
export function mermaidFallbackHint() {
  return `ถ้าต้องการใช้ตัวสำรอง (${ENGINE_MERMAID}) ให้ตั้ง ${MERMAID_FALLBACK_ENV}=1 ก่อนรัน`;
}

/**
 * ข้อความเตือนเรื่องเน็ตของเส้นทาง fallback — ใช้แจ้งว่าเส้นทางนี้ไม่ได้พิสูจน์เรื่องเน็ต
 *
 * ถ้อยคำนี้ถูกผูกไว้กับ warning `diagram_engine_fallback` ใน manifest และกับข้อความ
 * error ของ build — เทสต์ยืนยันว่ามีข้อความนี้อยู่จริง (ห้ามแก้จนความหมายเปลี่ยน)
 */
export function mermaidFallbackNetworkCaveat() {
  return (
    `เส้นทางนี้เป็น process ลูก (mmdc → Chromium) จึงยังไม่ได้พิสูจน์เรื่อง "ไม่ต่อเน็ต"` +
    ` — เส้นทาง ${ENGINE_MERMAID} อยู่นอกขอบเขตของหลักฐานของ T3 (patch ระดับ Node ครอบแค่ process แม่)`
  );
}

/**
 * เลือก engine แล้วเรนเดอร์: ondine ก่อน (เร็ว ไม่ต้องมี Chromium) → mermaid-cli สำรอง
 * (ครอบคลุม syntax กว้างกว่า) → ถ้าทั้งคู่ล้ม ต้องคืน ok:false ให้ build ล้ม
 *
 * **ตัวสำรองเป็น opt-in (T10)**: ถ้าไม่ได้ตั้ง `API_WIKI_MERMAID_FALLBACK=1` จะไม่มีการ
 * เรียก mermaid-cli เลย (ไม่แตะ Chromium) และจะคืน error ที่บอกวิธีเปิด fallback
 *
 * คืน {ok, svg, source, engine, engine_fallback, digest, error, attempts}
 */
export async function renderDiagram(repoRoot, source, opts = {}) {
  const attempts = [];
  const primary = await renderOndine(repoRoot, source, opts);
  if (primary.ok) {
    return {
      ok: true,
      svg: primary.svg,
      source,
      engine: ENGINE_ONDINE,
      engine_fallback: false,
      digest: svgDigest(primary.svg),
      error: null,
      attempts,
    };
  }
  attempts.push({ engine: ENGINE_ONDINE, error: primary.error });

  // ── gate: ตัวสำรองเปิดด้วย env var เท่านั้น (T10) ────────────────────────────
  // ถ้าเอา guard นี้ออก → เส้นทางปกติของ build จะเรียก mmdc → Chromium ทุกครั้งที่
  // engine หลักล้ม แล้วหลักฐาน "ไม่ต่อเน็ต" จะครอบคลุมแค่ฝั่งเดียว (process ลูกหลุดออกไป)
  if (!mermaidFallbackEnabled()) {
    return {
      ok: false,
      svg: null,
      source,
      engine: null,
      engine_fallback: false,
      digest: null,
      error:
        `engine หลัก (${ENGINE_ONDINE}) เรนเดอร์ไม่ได้: ${primary.error} — ` +
        `ตัวสำรอง (${ENGINE_MERMAID}) ไม่ได้ถูกใช้ เพราะเป็น opt-in ` +
        `(เหตุผล: ${mermaidFallbackNetworkCaveat()}) · ${mermaidFallbackHint()}`,
      attempts,
    };
  }

  const fallback = renderMermaid(repoRoot, source, opts);
  if (fallback.ok) {
    return {
      ok: true,
      svg: fallback.svg,
      source,
      engine: ENGINE_MERMAID,
      engine_fallback: true,
      digest: svgDigest(fallback.svg),
      error: null,
      attempts,
    };
  }
  attempts.push({ engine: ENGINE_MERMAID, error: fallback.error });
  return {
    ok: false,
    svg: null,
    source,
    engine: null,
    engine_fallback: false,
    digest: null,
    error:
      `ทั้งสอง engine ล้มเหลว — ${attempts.map((a) => `${a.engine}: ${a.error}`).join(' | ')}` +
      ` · (${mermaidFallbackNetworkCaveat()})`,
    attempts,
  };
}

/** สกัด Test Case IDs (เช่น TC-01, TC_LOGIN) จากหัวข้อ ## Test Cases — คืน null ถ้าไม่มีเคสจริง */
export function extractRequiredCaseIds(testCasesSection) {
  const text = String(testCasesSection ?? '');
  const matches = text.match(/\bTC[-_][A-Za-z0-9_-]+\b/g);
  if (!matches || matches.length === 0) return null;
  return [...new Set(matches)].sort();
}

function flowchartLabelsInLine(line) {
  const delims = [
    ['([', '])'], ['[(', ')]'], ['((', '))'], ['[[', ']]'], ['{{', '}}'],
    ['[', ']'], ['(', ')'], ['{', '}'],
  ];
  const labels = [];
  for (const g of line.match(/\|([^|]+)\|/g) || []) {
    const inner = g.slice(1, -1).trim().replace(/^"(.*)"$/, '$1');
    labels.push(inner);
  }
  let i = 0;
  while (i < line.length) {
    const pair = delims.find(([o]) => line.startsWith(o, i));
    if (!pair) { i += 1; continue; }
    const [open, close] = pair;
    const rest = line.slice(i + open.length);
    if (rest.startsWith('"')) {
      const q = rest.indexOf('"', 1);
      if (q < 0) { i += open.length; continue; }
      labels.push(rest.slice(1, q).trim());
      i += open.length + q + 1;
      continue;
    }
    const idx = rest.indexOf(close);
    if (idx < 0) { i += open.length; continue; }
    labels.push(rest.slice(0, idx).trim());
    i += open.length + idx + close.length;
  }
  return labels;
}

function stripFlowLabelsAndQuotes(line) {
  // ตัดข้อความภายใน quotes และ brackets ออก เพื่อไม่ให้โค้ด PHP อย่าง $request->input ใน label ทริกเกอร์ arrow regex
  return String(line)
    .replace(/"[^"]*"/g, '""')
    .replace(/\|[^|]*\|/g, '||')
    .replace(/\[[^\]]*\]/g, '[]')
    .replace(/\([^)]*\)/g, '()')
    .replace(/\{[^}]*\}/g, '{}');
}

function hasPrecedingTrace(lines, idx) {
  const cur = lines[idx].trim();
  if (/^\s*%%+\s*@trace\b/.test(cur) || cur.includes('%% @trace')) return true;
  for (let p = idx - 1; p >= 0; p -= 1) {
    const prev = lines[p].trim();
    if (prev === '') continue;
    if (prev.startsWith('%%')) {
      if (/^%%+\s*@trace\b/.test(prev)) return true;
      continue;
    }
    break;
  }
  return false;
}

/** ตรวจสอบ Mermaid diagram เชิงสากล (--strict-diagrams) สำหรับ Sequence / Flow */
export function checkStrictDiagrams(parsed) {
  const errors = [];
  const sections = parsed?.sections instanceof Map
    ? Object.fromEntries(parsed.sections)
    : (parsed?.sections || {});
  const seqArrowRe = /(?:-->>|->>|--x|-x|--\)|-\)|-->|->)/;
  const flowArrowRe = /(?:==>|-.->|-->|--x|--o|---|->)/;
  const externalUrlRe = /(?:https?:\/\/|(?<![:\w])\/\/|javascript:|data:)[A-Za-z0-9.:/+-]*/i;

  for (const heading of ['Sequence', 'Flow']) {
    const raw = String(sections[heading] ?? '');
    const fences = [...raw.matchAll(/```\s*mermaid\s*\n([\s\S]*?)```/gi)];
    if (fences.length === 0) continue;
    for (const m of fences) {
      const body = m[1];
      const lines = body.split(/\r?\n/);
      const firstMeaningful = lines.find((l) => l.trim() && !l.trim().startsWith('%%'))?.trim() ?? '';
      const expectedKind = heading === 'Sequence' ? /^sequenceDiagram\b/ : /^(?:flowchart|graph)\b/;
      if (!expectedKind.test(firstMeaningful)) {
        const expectedText = heading === 'Sequence' ? 'sequenceDiagram' : 'flowchart / graph';
        errors.push(`${heading}: บล็อก mermaid ต้องขึ้นต้นด้วย ${expectedText}`);
        continue;
      }
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        if (externalUrlRe.test(line)) {
          errors.push(`${heading}: บล็อก mermaid มี external URL หรือ URI ต้องห้ามที่บรรทัด ${idx + 1}`);
        }
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('%%')) continue;
        if (heading === 'Flow') {
          for (const lbl of flowchartLabelsInLine(trimmed)) {
            if (/[()]/.test(lbl)) {
              errors.push(`${heading}: label ใน flowchart มีวงเล็บ () ที่อาจทำให้ parser พังที่บรรทัด ${idx + 1}`);
            }
          }
          const structural = stripFlowLabelsAndQuotes(trimmed);
          if (flowArrowRe.test(structural) && !hasPrecedingTrace(lines, idx)) {
            errors.push(`${heading}: บรรทัดลูกศรใน mermaid ขาด %% @trace ที่บรรทัด ${idx + 1}`);
          }
        } else {
          if (seqArrowRe.test(trimmed) && !hasPrecedingTrace(lines, idx)) {
            errors.push(`${heading}: บรรทัดลูกศรใน mermaid ขาด %% @trace ที่บรรทัด ${idx + 1}`);
          }
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/** ตรวจว่าไม่มีไฟล์ใน skillsRoot ประกาศ BODY_HEADINGS ซ้ำกับ canonical */
export function findHeadingListDuplicates(skillsRoot, { canonical } = {}) {
  const offenders = [];
  const normCanonical = canonical ? resolve(canonical) : null;
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(full);
      } else if (entry.isFile() && ['.mjs', '.js'].includes(extname(entry.name))) {
        if (normCanonical && resolve(full) === normCanonical) continue;
        const src = readFileSync(full, 'utf8');
        if (/\bconst\s+BODY_HEADINGS\s*=\s*\[/.test(src) || src.includes(`'Preconditions and ${'Postconditions'}'`)) {
          offenders.push(full);
        }
      }
    }
  }
  walk(skillsRoot);
  return offenders.sort();
}
