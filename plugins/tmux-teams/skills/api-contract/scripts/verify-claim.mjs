#!/usr/bin/env node
/**
 * verify-claim.mjs — สกัด claim ที่มี file:line ใน zone 2 ของสัญญา แล้วรันคำสั่งจริงเพื่อยืนยัน
 *
 * ใช้งาน:
 *   node verify-claim.mjs --root <root> [--report] [--json <file>] [--contracts <glob>]
 *
 * ค่าเริ่มต้น root = cwd
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitZones, parseYaml } from '../lib/contract-schema.mjs';
import { assertContainedPath, escapesRelative, listContractFiles } from '../lib/repo-config.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { root: process.cwd(), contractsDir: null, report: false, json: null, enforce: false, enforceHard: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root' || a === '--repo') {
      if (i + 1 >= argv.length) throw new Error(`${a} ต้องระบุพาธ`);
      out.root = path.resolve(argv[++i]);
    } else if (a === '--contracts-dir') {
      if (i + 1 >= argv.length) throw new Error('--contracts-dir ต้องระบุพาธ');
      out.contractsDir = argv[++i];
    } else if (a === '--report') { out.report = true; }
    else if (a === '--json') {
      if (i + 1 >= argv.length) throw new Error('--json ต้องระบุไฟล์ปลายทาง');
      out.json = path.resolve(argv[++i]);
    } else if (a === '--enforce') { out.enforce = true; }
    else if (a === '--enforce-hard') { out.enforceHard = true; }
    else if (a === '--help' || a === '-h') { out.help = true; }
    else { throw new Error(`อาร์กิวเมนต์ไม่รู้จัก: ${a}`); }
  }
  return out;
}

function listContracts(root, contractsDirOpt = null) {
  return listContractFiles(root, contractsDirOpt).map((f) => f.abs);
}

const FILE_EXT_RE = '(?:php|mjs|js|sql|sh|yml|yaml|md|json|css|html|ts|tsx|jsx|vue|py|go|rb|java|kt|rs|blade\\.php)';
const CITATION_RE = new RegExp(
  '([A-Za-z0-9_./-]+\\.' + FILE_EXT_RE + '):(\\d+(?:-\\d+)?(?:\\s*,\\s*\\d+(?:-\\d+)?)*)',
  'g'
);

// คำปฏิเสธ — ใช้กับ "บรรทัดเดียวกัน" เท่านั้น (grep/exit เป็นคำอธิบายวิธีตรวจ ไม่ใช่คำปฏิเสธ)
// ภาษาไทยและอังกฤษวางคำปฏิเสธได้ทั้งก่อนและหลัง citation ("อ่าน X:2 แล้วไม่มี …" / "not found in X:2")
const NEGATIVE_PHRASES = [
  'ไม่พบ', 'ไม่มี', 'ไม่ได้', 'ไม่ถูกเรียก', 'ไม่แตะ',
  'not found', 'does not', "doesn't", 'never ', 'absent', 'missing', 'without calling', 'no call to',
];

function isNegativeContext(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  let lineEnd = text.indexOf('\n', index);
  if (lineEnd === -1) lineEnd = text.length;
  const line = text.slice(lineStart, lineEnd);
  if (line.length > 400) return false; // เช่น reason ยาวใน yaml — ตัดสินไม่ได้จากบรรทัดยาว
  return NEGATIVE_PHRASES.some((p) => line.includes(p));
}

// normalize: ASCII ติดกัน ยาว ≥3 ไม่ใช่ citation/line-ref/path — แยก member จาก :: หรือ ->
function normalizeToken(raw) {
  let tok = raw.trim();
  if (!/^[\x21-\x7E]{3,}$/.test(tok)) return null; // ASCII printable, no spaces
  if (/\.\w+:\d/.test(tok)) return null; // citation รูป file:line ที่ถูก backtick ครอบ
  if (/^[:+]?\d+([\-,:]\d+)*$/.test(tok)) return null; // :532 / +543 เปล่า
  if (tok.includes('/')) return null; // path — ไม่ต้องมีอยู่ในเนื้อไฟล์
  tok = tok.replace(/\(\)$/, '');
  if (tok.includes('::') || tok.includes('->')) {
    const member = tok.includes('::') ? tok.slice(tok.lastIndexOf('::') + 2) : tok.slice(tok.lastIndexOf('->') + 2);
    if (member.length >= 3) tok = member; // HelperLib::setResponseMsg → setResponseMsg · this->db คงเดิม
  }
  if (/^[^A-Za-z_$]+$/.test(tok)) return null; // ไม่มีตัวอักษรโค้ดเลย
  return tok.length >= 3 ? tok : null;
}

// token ใน backtick ของบรรทัด → ผูกกับ citation ที่ใกล้ที่สุดบนบรรทัดนั้น (เก็บทั้ง norm และตำแหน่งจริงบนบรรทัด)
function lineTokenMap(line) {
  const citRe = new RegExp(CITATION_RE.source, 'g'); // แยก instance — ห้ามแตะ lastIndex ของตัวหลัก
  const citIdx = [];
  let cm;
  while ((cm = citRe.exec(line)) !== null) citIdx.push(cm.index);
  const map = new Map(citIdx.map((i) => [i, []]));
  for (const tm of line.matchAll(/`([^`\n]+)`/g)) {
    const tok = normalizeToken(tm[1]);
    if (tok === null || citIdx.length === 0) continue;
    let best = citIdx[0];
    let bd = Infinity;
    for (const ci of citIdx) {
      const d = Math.abs(ci - tm.index);
      if (d < bd) { bd = d; best = ci; }
    }
    if (bd > 60) continue; // token ห่าง citation เกิน 60 ตัวอักษร = prose บริบท ไม่ใช่ assertion ของบรรทัดนั้น
    map.get(best).push({ norm: tok, index: tm.index });
  }
  return map;
}

const SKIP_INDEX_DIRS = new Set(['node_modules', '.git', 'build', '.cache', 'storage']);

function buildBasenameIndex(root) {
  const index = new Map();
  function walk(d, depth) {
    if (depth > 6) return;
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP_INDEX_DIRS.has(e.name)) continue;
      const p = path.join(d, e.name);
      const rel = path.relative(root, p).split(path.sep).join('/');
      if (e.name === 'vendor') continue;
      if (rel === '.agents/tools' || rel === '.agents/tools-fallback') continue;
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) {
        let arr = index.get(e.name);
        if (!arr) { arr = []; index.set(e.name, arr); }
        arr.push(p);
      }
    }
  }
  walk(root, 0);
  return index;
}

function getFileData(ctx, resolved) {
  let cached = ctx.fileCache.get(resolved);
  if (!cached) {
    const rawText = fs.readFileSync(resolved, 'utf8');
    const normalized = rawText.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const realCount = rawText.endsWith('\n') ? lines.length - 1 : lines.length;
    cached = { lines, realCount, raw: lines.join('\n'), wholeSquashed: normalized.replace(/\s+/g, '') };
    ctx.fileCache.set(resolved, cached);
  }
  return cached;
}

const KIND_TIER = Object.freeze({
  'verified in cited range': 'ok',
  'negative claim verified': 'ok',
  'line reference only (no token asserted)': 'ok',
  'contract parse error': 'hard',
  'cited file not found': 'hard',
  'bad lines spec': 'hard',
  'line range out of file bounds': 'hard',
  'negative claim contradicted by source': 'hard',
  'line-drift (identifier found elsewhere in the file)': 'drift',
  'call-site (definition in the same file)': 'drift',
  'call-site (no definition in this file)': 'drift',
  'identifier absent from cited file': 'advisory',
  'ambiguous file resolution': 'advisory',
  'negative claim without a named token': 'advisory',
  unknown: 'advisory',
});

function tierOf(kind) {
  return KIND_TIER[kind] ?? 'hard';
}

function parseLinesSpec(spec) {
  const ranges = [];
  for (const part of spec.split(',')) {
    const t = part.trim();
    if (!t) continue;
    const m = t.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return null;
    const s = parseInt(m[1], 10);
    const e = m[2] ? parseInt(m[2], 10) : s;
    ranges.push([s, e]);
  }
  return ranges;
}

function safeContainedFile(realRoot, candidate) {
  try {
    const resolved = fs.realpathSync(candidate);
    const rel = path.relative(realRoot, resolved);
    if (escapesRelative(rel)) return null;
    if (!fs.statSync(resolved).isFile()) return null;
    return resolved;
  } catch {
    return null;
  }
}

function resolveFile(root, contractPath, relPath, contractFiles, ctx) {
  const realRoot = ctx.realRoot ?? (ctx.realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root));
  if (path.isAbsolute(relPath)) return { resolved: null, ambiguous: false, candidates: [] };
  // relative to root (contained strictly inside repoRoot)
  const direct = safeContainedFile(realRoot, path.join(realRoot, relPath));
  if (direct) return { resolved: direct, ambiguous: false };
  // basename match against contract files list
  const base = path.basename(relPath);
  const candidates = (contractFiles || []).filter((f) => path.basename(f) === base);
  if (candidates.length === 1) {
    const full = safeContainedFile(realRoot, path.join(realRoot, candidates[0]));
    if (full) return { resolved: full, ambiguous: false };
  }
  if (candidates.length > 1) {
    // try exact suffix match
    const suffixMatches = candidates.filter((f) => f.endsWith(relPath));
    if (suffixMatches.length === 1) {
      const full = safeContainedFile(realRoot, path.join(realRoot, suffixMatches[0]));
      if (full) return { resolved: full, ambiguous: false };
    }
    return { resolved: null, ambiguous: true, candidates };
  }
  // search whole repo by basename (cached per verifyAll run)
  if (!ctx.basenameIndex) ctx.basenameIndex = buildBasenameIndex(root);
  const found = (ctx.basenameIndex.get(base) || [])
    .map((p) => safeContainedFile(realRoot, p))
    .filter(Boolean);
  if (found.length === 1) return { resolved: found[0], ambiguous: false };
  if (found.length > 1) {
    const suffixMatches = found.filter((p) => p.split(path.sep).join('/').endsWith(relPath));
    if (suffixMatches.length === 1) return { resolved: suffixMatches[0], ambiguous: false };
    return { resolved: null, ambiguous: true, candidates: found.map((p) => path.relative(realRoot, p)) };
  }
  return { resolved: null, ambiguous: false, candidates: [] };
}

function nearestClaimId(text, index) {
  const before = text.slice(Math.max(0, index - 300), index);
  const matches = before.match(/CLM-\d+/g);
  if (matches && matches.length) return matches[matches.length - 1];
  return null;
}

function verifyOne(root, contractPath, mdText, ctx) {
  const relContract = path.relative(root, contractPath).split(path.sep).join('/');
  let split;
  try { split = splitZones(mdText); } catch (e) {
    const kind = 'contract parse error';
    return {
      claims: [{
        contract: relContract,
        claim_id: 'parse-error',
        file: relContract,
        resolved_file: null,
        lines: '1',
        expected: null,
        actual: String(e),
        verdict: 'mismatch',
        kind,
        tier: tierOf(kind),
      }],
      error: String(e),
    };
  }
  const zone2 = split.zone2Text || '';
  // contract files list from frontmatter
  let contractFiles = [];
  try {
    const fm = parseYaml(split.yamlText);
    if (fm && Array.isArray(fm.files)) contractFiles = fm.files;
  } catch (e) { /* ignore */ }

  const claims = [];
  let match;
  CITATION_RE.lastIndex = 0;
  let idx = 0;
  while ((match = CITATION_RE.exec(zone2)) !== null) {
    idx += 1;
    const relPath = match[1];
    const spec = match[2];
    const ranges = parseLinesSpec(spec);
    const claimId = nearestClaimId(zone2, match.index);
    const neg = isNegativeContext(zone2, match.index);
    const { resolved, ambiguous, candidates } = resolveFile(root, contractPath, relPath, contractFiles, ctx);

    let verdict = 'unverifiable';
    let actual = '';
    let kind = 'unknown';
    if (ranges === null) {
      verdict = 'unverifiable';
      actual = 'bad lines spec';
      kind = 'bad lines spec';
    } else if (!resolved) {
      if (ambiguous) {
        verdict = 'unverifiable';
        actual = `ambiguous: ${(candidates || []).join(', ')}`;
        kind = 'ambiguous file resolution';
      } else {
        verdict = 'unverifiable';
        actual = 'file not found (cannot verify)';
        kind = 'cited file not found';
      }
    } else {
      const { lines, realCount, raw, wholeSquashed } = getFileData(ctx, resolved);
      let allValid = true;
      const problems = [];
      for (const [s, e] of ranges) {
        if (s < 1 || e < 1 || s > realCount || e > realCount || s > e) {
          allValid = false;
          problems.push(`${s}-${e} out of range (file has ${realCount} lines)`);
        }
      }
      if (!allValid) {
        verdict = 'mismatch';
        actual = neg ? `negative claim; ${problems.join('; ')}` : problems.join('; ');
        kind = 'line range out of file bounds';
      } else {
        // content check: token ใน backtick (ผูกกับ citation ที่ใกล้ที่สุดบนบรรทัด) ต้องพบในช่วงบรรทัดที่อ้าง
        const lineStart = zone2.lastIndexOf('\n', match.index - 1) + 1;
        const lineEnd = zone2.indexOf('\n', match.index);
        const line = zone2.slice(lineStart, lineEnd === -1 ? zone2.length : lineEnd);
        const relIdx = match.index - lineStart; // key ของ map อยู่ในพิกัดของบรรทัด
        const tokenEntries = (lineTokenMap(line).get(relIdx) || []).filter(Boolean);
        const byNorm = new Map();
        for (const te of tokenEntries) {
          if (!byNorm.has(te.norm)) byNorm.set(te.norm, te);
        }
        const uniqEntries = [...byNorm.values()];
        const uniqTokens = uniqEntries.map((e) => e.norm);
        const negPhraseIdx = neg
          ? Math.max(...NEGATIVE_PHRASES.map((p) => line.lastIndexOf(p)).filter((i) => i >= 0))
          : -1;
        if (uniqTokens.length) {
          const squash = (s) => s.replace(/\s+/g, '');
          const joined = squash(ranges.map(([s, e]) => lines.slice(s - 1, e).join('\n')).join('\n'));
          const missing = uniqTokens.filter((t) => !joined.includes(squash(t)));
          const afterNeg = negPhraseIdx >= 0
            ? uniqEntries.filter((e) => e.index > negPhraseIdx).map((e) => e.norm)
            : [];
          const present = afterNeg.filter((t) => joined.includes(squash(t)));
          if (missing.length && !(neg && missing.length === uniqTokens.length && afterNeg.length === uniqTokens.length)) {
            // แยก 2 กรณี: token อยู่ที่อื่นในไฟล์เดียวกัน = อ้างบรรทัดผิด (mismatch, แก้เลขบรรทัดได้)
            //               token ไม่มีในไฟล์เลย = ชื่อ type/prose หรืออ้างผิดไฟล์ (unverifiable — ต้องตรวจโดยผู้แก้)
            const elsewhere = missing.filter((t) => wholeSquashed.includes(squash(t)));
            const nowhere = missing.filter((t) => !wholeSquashed.includes(squash(t)));
            if (elsewhere.length) {
              verdict = 'mismatch';
              actual = `token อยู่คนละบรรทัดในไฟล์เดียวกัน (ไม่พบในช่วง ${spec}): ${elsewhere.join(', ')}`;
              // แยก "อ้างจุดที่เรียกใช้" ออกจาก "อ้างคำจำกัดความผิดบรรทัด": ทั้งคู่เป็น
              // mismatch แต่มีความหมายต่างกันคนละแบบ (meas. 2026-11-16 — 724/2,030 ของ
              // suspect เป็น call site ซึ่งเป็นวิธีอ้างที่ชอบด้วยเหตุผล ไม่ใช่ความผิด)
              const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              if (elsewhere.some((t) => new RegExp(`\\bfunction\\s+${esc(t)}\\s*\\(`).test(raw))) {
                kind = 'call-site (definition in the same file)';
              } else if (elsewhere.every((t) => new RegExp(`\\b${esc(t)}\\s*\\(`).test(raw))) {
                kind = 'call-site (no definition in this file)';
              } else {
                kind = 'line-drift (identifier found elsewhere in the file)';
              }
            } else {
              verdict = 'unverifiable';
              actual = `token ไม่พบในไฟล์เลย — เป็นชื่อ type/prose หรืออ้างผิดไฟล์ (ต้องตรวจโดยผู้แก้): ${nowhere.join(', ')}`;
              kind = 'identifier absent from cited file';
            }
          } else if (present.length) {
            verdict = 'mismatch';
            actual = `claim ปฏิเสธว่าไม่มี แต่พบในช่วงบรรทัดที่อ้าง: ${present.join(', ')}`;
            // negative claim ที่โค้ดจริงขัด — อันนี้คือความเสี่ยงสูงสุดในบรรดา mismatch
            // ทั้งหมด (ผู้อ่านถูกบอกว่า "ไม่มี" ในสิ่งที่ระบบทำจริง)
            kind = 'negative claim contradicted by source';
          } else {
            verdict = 'match';
            actual = neg && afterNeg.length
              ? `absence ยืนยันได้ (ไม่พบ ${afterNeg.join(', ')} ในช่วง)`
              : `token พบครบในช่วง (${uniqTokens.join(', ')})`;
            kind = neg ? 'negative claim verified' : 'verified in cited range';
          }
        } else if (neg) {
          verdict = 'unverifiable';
          actual = 'negative claim ไม่ระบุ token (cannot prove absence)';
          kind = 'negative claim without a named token';
        } else {
          verdict = 'match';
          actual = `ok (file has ${realCount} lines)`;
          kind = 'line reference only (no token asserted)';
        }
      }
    }

    claims.push({
      contract: relContract,
      claim_id: claimId || `claim-${idx}`,
      file: relPath,
      resolved_file: resolved ? path.relative(root, resolved).split(path.sep).join('/') : null,
      lines: spec,
      expected: null,
      actual,
      verdict,
      kind,
      tier: tierOf(kind),
    });
  }
  return { claims };
}

export function verifyAll(root, opts = {}) {
  const contracts = listContracts(root, opts?.contractsDir ?? null);
  const allClaims = [];
  const ctx = { fileCache: new Map(), basenameIndex: null };
  for (const c of contracts) {
    const md = fs.readFileSync(c, 'utf8');
    const { claims } = verifyOne(root, c, md, ctx);
    allClaims.push(...claims);
  }
  const counts = { total: allClaims.length, match: 0, mismatch: 0, unverifiable: 0 };
  const tiers = { ok: 0, hard: 0, drift: 0, advisory: 0 };
  // kind ถูกนับแยก เพื่อให้อ่านได้ว่า "mismatch" กี่ตัวเป็น call site (วิธีอ้างที่ชอบ)
  // กี่ตัวเป็น line drift (แก้เลขบรรทัดได้) กี่ตัวอ้างผิดไฟล์ (ต้องใช้คน) — ตัวเลข
  // เดียวรวม ๆ ทำให้ตัดสินใจผิดทิศ (party review 2026-11-09)
  const kinds = {};
  for (const c of allClaims) {
    if (c.verdict === 'match') counts.match += 1;
    else if (c.verdict === 'mismatch') counts.mismatch += 1;
    else counts.unverifiable += 1;
    kinds[c.kind] = (kinds[c.kind] ?? 0) + 1;
    const t = c.tier || tierOf(c.kind);
    tiers[t] = (tiers[t] ?? 0) + 1;
  }
  return { counts, kinds, tiers, claims: allClaims, contracts: contracts.length };
}

export { tierOf };
function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`verify-claim: ${err.message}\nusage: node verify-claim.mjs [--repo <root> | --root <root>] [--report] [--json <file>] [--enforce] [--enforce-hard]`);
    process.exit(2);
  }
  if (args.help) {
    console.log('usage: node verify-claim.mjs [--repo <root> | --root <root>] [--report] [--json <file>] [--enforce] [--enforce-hard]');
    process.exit(0);
  }
  const root = args.root;
  let result;
  try {
    result = verifyAll(root, { contractsDir: args.contractsDir });
    if (args.json) {
      fs.writeFileSync(args.json, JSON.stringify({ counts: result.counts, kinds: result.kinds, tiers: result.tiers, claims: result.claims }, null, 2));
    }
  } catch (err) {
    console.error(`verify-claim: ${err.message}`);
    process.exit(2);
  }
  const { counts, kinds, tiers, claims, contracts } = result;

  if (args.report) {
    console.log(`verify-claim: contracts=${contracts}`);
    console.log(`total claims with file:line = ${counts.total}`);
    console.log(`match = ${counts.match}`);
    console.log(`mismatch = ${counts.mismatch}`);
    console.log(`unverifiable = ${counts.unverifiable}`);
    console.log('tiers =', JSON.stringify(tiers));
    console.log('kinds =', JSON.stringify(kinds));
  }

  // always print concise summary to stdout
  console.log(JSON.stringify({ ...counts, tiers }));

  // --enforce ทำให้เครื่องมือนี้เป็น gate ไม่ใช่แค่รายงาน: mismatch > 0 → exit 1
  if (args.enforce && counts.mismatch > 0) {
    console.error(`verify-claim: enforce — mismatch ${counts.mismatch} > 0`);
    process.exit(1);
  }
  // --enforce-hard บล็อกเฉพาะ hard defects (parse error, file not found, bad spec, out of bounds, contradicted negative)
  if (args.enforceHard && (tiers.hard || 0) > 0) {
    console.error(`verify-claim: enforce-hard — hard defects ${tiers.hard} > 0`);
    process.exit(1);
  }
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
if (isMain) main();
