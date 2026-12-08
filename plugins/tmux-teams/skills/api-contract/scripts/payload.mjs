#!/usr/bin/env node
// สร้าง canonical approval payload อย่างเดียวสำหรับมนุษย์ไปโพสต์ใน GitHub PR review (แผนข้อ 13)
// - deterministic จาก lib เท่านั้น — ห้าม agent แต่ง payload ad-hoc
// - identity ใช้ node_id ถาวรของ GitHub (repository) ไม่ใช่ login ปัจจุบันของเครื่อง
// - ไม่มี timestamp ใน payload เพื่อ deterministic
//   zone 2 digests = {source_digest, meaning_digest}
//   zone 3 digests = {source_digest, meaning_digest, evidence_digest}
//   + policy_digest (มติ 13 บังคับ) และ reviewed_commit (provenance ของ signed manifests)
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseContract, parseYaml, parseCertification, parseEvidence } from '../lib/contract-schema.mjs';
import { meaningDigest, policyDigest, evidenceDigest } from '../lib/canonical.mjs';
import { payloadDigest } from '../lib/approval-github.mjs';
import { assertContainedPath } from '../lib/repo-config.mjs';

export const PAYLOAD_SCHEMA_VERSION = 1;

function gitHead(repoRoot) {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch (e) {
    throw new Error(`อ่าน git HEAD ไม่ได้: ${e.message}`);
  }
}

function gitOrigin(repoRoot) {
  try {
    const url = execFileSync('git', ['-C', repoRoot, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
    const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url);
    if (!m) throw new Error(`origin ไม่ใช่ GitHub: ${url}`);
    return { owner: m[1], repo: m[2] };
  } catch (e) {
    throw new Error(`อ่าน git origin ไม่ได้: ${e.message}`);
  }
}

/** repository node_id ถาวรจาก gh api — fallback ค่าที่ผู้ใช้กำหนด */
export function resolveRepositoryNodeId(repoRoot, explicit) {
  if (explicit) return explicit;
  const { owner, repo } = gitOrigin(repoRoot);
  try {
    const out = execFileSync('gh', ['api', `repos/${owner}/${repo}`, '--jq', '.node_id'], { encoding: 'utf8' }).trim();
    if (!out.startsWith('R_')) throw new Error(`รูป node_id ผิด: ${out}`);
    return out;
  } catch (e) {
    throw new Error(`ดึง repository node_id จาก gh api ไม่ได้ (${e.message.split('\n')[0]}) — ระบุ --repository-node-id ที่ได้จาก: gh api repos/${owner}/${repo} --jq .node_id`);
  }
}

/**
 * สร้าง payload object (canonical) — ใช้ร่วมโดย CLI และ verifier/test
 */
export function buildPayload({
  contractPath, repoRoot, zone, policyPath = 'docs/api/contract-policy.yml', repositoryNodeId, reviewedCommit, evidenceId,
}) {
  const root = resolve(repoRoot);
  const absContract = assertContainedPath(root, resolve(root, contractPath), '--contract');
  const absPolicy = assertContainedPath(root, resolve(root, policyPath), '--policy');
  const text = readFileSync(absContract, 'utf8');
  const parsed = parseContract(text);
  const fm = parsed.frontmatter;

  const policyText = readFileSync(absPolicy, 'utf8');
  const policy = parseYaml(policyText);
  const pDigest = policyDigest(policy);

  const digests = {
    source_digest: fm.source_digest,
    meaning_digest: meaningDigest(parsed.zone2Text),
  };
  if (zone === 3) {
    const records = parseEvidence(parsed.sections.get('Evidence') ?? '');
    let record = null;
    if (evidenceId) record = records.find((r) => r.id === evidenceId) ?? null;
    else if (records.length === 1) [record] = records;
    if (!record) {
      throw new Error(`zone 3 ต้องมี evidence record (ระบุ --evidence-id จาก: ${records.map((r) => r.id).join(', ') || 'ไม่มี record'})`);
    }
    digests.evidence_digest = evidenceDigest(record);
  }

  return {
    schema_version: PAYLOAD_SCHEMA_VERSION,
    repository_node_id: repositoryNodeId,
    app_id: fm.app_id,
    endpoint: fm.endpoint,
    domain: fm.domain,
    zone,
    reviewed_commit: reviewedCommit ?? gitHead(repoRoot),
    policy_digest: pDigest,
    digests,
  };
}

// ─── CLI ────────────────────────────────────────────────────────────────────
const USAGE =
  'usage: node payload.mjs --contract <path.md> [--repo <root> | --root <root>] --zone 2|3 [--policy docs/api/contract-policy.yml] [--repository-node-id R_...] [--reviewed-commit <sha>] [--evidence-id <id>]';

function parseArgs(argv) {
  const out = {
    contract: null,
    repoRoot: null,
    zone: null,
    policy: 'docs/api/contract-policy.yml',
    repositoryNodeId: undefined,
    reviewedCommit: undefined,
    evidenceId: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} ต้องระบุค่า`);
      return argv[++i];
    };
    if (a === '--contract') out.contract = next();
    else if (a === '--repo' || a === '--root') out.repoRoot = next();
    else if (a === '--zone') out.zone = next();
    else if (a === '--policy') out.policy = next();
    else if (a === '--repository-node-id') out.repositoryNodeId = next();
    else if (a === '--reviewed-commit') out.reviewedCommit = next();
    else if (a === '--evidence-id') out.evidenceId = next();
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`อาร์กิวเมนต์ไม่รู้จัก: ${a}`);
  }
  return out;
}

function inferRepoFromContractPath(contractPath) {
  const norm = String(contractPath).replace(/\\/g, '/');
  const m = norm.match(/^(?:(.*)\/)?docs\/api\//);
  return m ? (m[1] || '.') : undefined;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`payload: ${err.message}\n${USAGE}\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  const contractPathRaw = args.contract;
  const inferredRoot = contractPathRaw ? inferRepoFromContractPath(contractPathRaw) : undefined;
  const repoRootRaw = args.repoRoot ?? inferredRoot;
  const zone = Number.parseInt(args.zone ?? '', 10);
  if (!contractPathRaw || !repoRootRaw || !(zone === 2 || zone === 3) || String(zone) !== String(args.zone).trim()) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  const repoRoot = resolve(repoRootRaw);
  const contractPath = isAbsolute(contractPathRaw)
    ? contractPathRaw
    : existsSync(resolve(repoRoot, contractPathRaw))
      ? resolve(repoRoot, contractPathRaw)
      : resolve(contractPathRaw);
  const policyPath = args.policy;
  try {
    const absPolicy = assertContainedPath(repoRoot, resolve(repoRoot, policyPath), '--policy');
    if (!existsSync(absPolicy)) {
      process.stderr.write(`ไม่พบ policy file: ${policyPath} — payload ห้ามสร้างโดยไม่ผูก policy_digest\n`);
      process.exit(2);
    }
    assertContainedPath(repoRoot, contractPath, '--contract');
  } catch (e) {
    process.stderr.write(`payload: ${e.message}\n`);
    process.exit(2);
  }
  try {
    let repositoryNodeId;
    try {
      repositoryNodeId = resolveRepositoryNodeId(repoRoot, args.repositoryNodeId);
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      process.exit(2);
    }
    const payload = buildPayload({
      contractPath,
      repoRoot,
      zone,
      policyPath,
      repositoryNodeId,
      reviewedCommit: args.reviewedCommit,
      evidenceId: args.evidenceId,
    });
    const canonical = JSON.stringify(payload);
    const digest = payloadDigest(payload);
    process.stdout.write('\nโพสต์ block นี้ใน GitHub PR review พร้อมกด Approve (ห้ามแก้ block):\n\n');
    process.stdout.write('```contract-payload\n');
    process.stdout.write(`${canonical}\n`);
    process.stdout.write('```\n\n');
    process.stdout.write(`payload_digest: ${digest}\n`);
  } catch (e) {
    process.stderr.write(`payload ล้มเหลว: ${e.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main();
}
