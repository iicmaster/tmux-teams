#!/usr/bin/env node
/**
 * citation-report.mjs — สร้างรายงาน mismatch ของ citation
 * ใช้งาน: node citation-report.mjs --root .
 * สร้างไฟล์ docs/api/reports/citation-repair-<date>.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyAll } from '../../api-contract/scripts/verify-claim.mjs';
import { assertContainedPath } from '../../api-contract/lib/repo-config.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const invoked = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { root: process.cwd(), contractsDir: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root' || a === '--repo') {
      if (i + 1 >= argv.length) throw new Error(`${a} ต้องระบุพาธ`);
      out.root = path.resolve(argv[++i]);
    } else if (a === '--contracts-dir') {
      if (i + 1 >= argv.length) throw new Error('--contracts-dir ต้องระบุพาธ');
      out.contractsDir = argv[++i];
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else {
      throw new Error(`อาร์กิวเมนต์ไม่รู้จัก: ${a}`);
    }
  }
  return out;
}

export function generateCitationReport(root, { contractsDir = null } = {}) {
  const repoRoot = path.resolve(root);
  if (contractsDir) {
    assertContainedPath(repoRoot, path.resolve(repoRoot, contractsDir), '--contracts-dir');
  }
  const { counts, tiers, kinds, claims } = verifyAll(repoRoot, { contractsDir });

  const hard = claims.filter((c) => c.tier === 'hard');
  const mismatches = claims.filter((c) => c.verdict === 'mismatch');
  const unver = claims.filter((c) => c.verdict === 'unverifiable');

  const date = new Date().toISOString().slice(0, 10);
  const reportDir = assertContainedPath(repoRoot, path.join(repoRoot, 'docs', 'api', 'reports'), 'report dir');
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = assertContainedPath(repoRoot, path.join(reportDir, `citation-repair-${date}.md`), 'report file');

  const lines = [];
  lines.push(`# Citation Repair Report — ${date}`);
  lines.push('');
  lines.push('## สรุป');
  lines.push('');
  lines.push(`- จำนวน claim ทั้งหมดที่มี file:line: **${counts.total}**`);
  lines.push(`- match: ${counts.match}`);
  lines.push(`- mismatch: **${counts.mismatch}** (hard: **${tiers?.hard ?? 0}** · drift: ${tiers?.drift ?? 0})`);
  lines.push(`- unverifiable: **${counts.unverifiable}** (advisory: ${tiers?.advisory ?? 0})`);
  lines.push('');
  lines.push('### แยกตาม kind');
  lines.push('');
  for (const [k, v] of Object.entries(kinds || {}).sort((a, b) => b[1] - a[1])) {
    lines.push(`- \`${k}\`: ${v}`);
  }
  lines.push('');
  lines.push('## Hard defects');
  lines.push('');
  if (hard.length === 0) {
    lines.push('- ไม่มี (0)');
  } else {
    lines.push('| contract | claim_id | kind | file | lines | actual |');
    lines.push('|---|---|---|---|---|---|');
    for (const h of hard.slice(0, 200)) {
      lines.push(`| ${h.contract} | ${h.claim_id} | ${h.kind} | ${h.file} | ${h.lines} | ${h.actual} |`);
    }
  }
  lines.push('');
  lines.push('## Mismatch (ตัวอย่าง 200 แรก)');
  lines.push('');
  lines.push('| contract | claim_id | tier | file | lines | actual |');
  lines.push('|---|---|---|---|---|---|');
  for (const m of mismatches.slice(0, 200)) {
    lines.push(`| ${m.contract} | ${m.claim_id} | ${m.tier} | ${m.file} | ${m.lines} | ${m.actual} |`);
  }
  lines.push('');
  lines.push('## Unverifiable (ตัวอย่าง 50 แรก)');
  lines.push('');
  for (const u of unver.slice(0, 50)) {
    lines.push(`- ${u.contract} | ${u.claim_id} | ${u.file}:${u.lines} — ${u.actual}`);
  }
  lines.push('');

  fs.writeFileSync(reportPath, lines.join('\n'));
  return { reportPath, counts, tiers, kinds, claims };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`citation-report: ${err.message}\nusage: node citation-report.mjs [--repo <dir> | --root <dir>] [--contracts-dir <dir>]\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write('usage: node citation-report.mjs [--repo <dir> | --root <dir>] [--contracts-dir <dir>]\n');
    process.exit(0);
  }
  let generated;
  try {
    generated = generateCitationReport(args.root, { contractsDir: args.contractsDir });
  } catch (err) {
    process.stderr.write(`citation-report: ${err.message}\n`);
    process.exit(2);
  }
  const { reportPath, counts, tiers } = generated;
  console.log(`citation-report: written ${path.relative(args.root, reportPath)}`);
  console.log(JSON.stringify({ ...counts, tiers }));
}

if (invoked) {
  main();
}
