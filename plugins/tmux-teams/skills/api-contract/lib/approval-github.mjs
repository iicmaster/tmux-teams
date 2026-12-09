// verifier ผู้รับรองผ่าน GitHub PR review (แผนข้อ 13–15, มติ 14–16 ปรับจาก Bitbucket เป็น GitHub)
// - approval = GitHub PR review แบบ APPROVE ที่ body มี structured payload block ผูก digest
// - identity ใช้ node_id ถาวรจาก API (repository + account) ไม่ใช่ login ปัจจุบันของเครื่อง
//   (การ pin node_id กันคนเดียวสลับบัญชี GitHub เซ็นสอง zone)
// - ตรวจใหม่จาก GitHub API ก่อนรายงาน certified/pass เสมอ ไม่รับจาก cache
// - edited/dismissed/mismatched/unauthorized = INVALID_APPROVAL
// - ตรวจไม่ได้ (gh ไม่มี/offline) = APPROVAL_UNVERIFIED — ทั้งคู่ไม่นับว่า certified
// - digest drift ตามธรรมชาติ = STALE ของโซนที่เกี่ยวข้อง ไม่ใช่ INVALID
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { digestOf, zone2Drift, evidenceDrift } from './canonical.mjs';

const execFileP = promisify(execFile);

export const PAYLOAD_BLOCK_FENCE = 'contract-payload';
export const APPROVAL_STATUS = ['NONE', 'CERTIFIED', 'STALE', 'INVALID_APPROVAL', 'APPROVAL_UNVERIFIED'];

/** payload_digest — digest ของ canonical payload (ใช้ตัวเดียวกับ payload.mjs) */
export function payloadDigest(payload) {
  return digestOf(payload);
}

/** ดึง structured payload block จาก review body ปัจจุบัน */
export function extractPayloadBlock(body) {
  const re = new RegExp(`\`\`\`${PAYLOAD_BLOCK_FENCE}\\n([\\s\\S]*?)\`\`\``, 'g');
  const blocks = [...String(body ?? '').matchAll(re)].map((m) => m[1].trim());
  if (blocks.length === 0) return { ok: false, reason: 'ไม่พบ payload block ใน review body' };
  if (blocks.length > 1) return { ok: false, reason: 'payload block มากกว่าหนึ่ง' };
  try {
    return { ok: true, payload: JSON.parse(blocks[0]) };
  } catch (e) {
    return { ok: false, reason: `payload block parse ไม่ได้: ${e.message}` };
  }
}

/**
 * verify approval ของหนึ่ง zone
 * @param {object} p
 * @param {2|3} p.zone
 * @param {object} p.expected payload object ที่ควรถูกเซ็น (สร้างด้วย scripts/payload.mjs เท่านั้น)
 * @param {object} p.currentDigests digests ที่คำนวณใหม่จากสถานะปัจจุบัน
 * @param {object|null} p.approvalRef receipt ที่บันทึกใน MD (Certification/Evidence)
 * @param {object} p.policy {zones: {'2': {signers: string[]}, '3': {signers: string[]}}}
 * @param {Array<{author_node_id:string}>} p.zone2History ประวัติ zone2 approvals ของ endpoint นี้ (จาก git ทั้งประวัติ)
 * @param {Function} p.fetchReview async ({pr_id, review_id}) → {state, body, author_node_id, repository_node_id}
 */
export async function verifyZoneApproval({
  zone, expected, currentDigests, approvalRef, policy, zone2History = [], fetchReview,
}) {
  const reasons = [];
  if (!approvalRef || typeof approvalRef !== 'object') {
    return { status: 'NONE', reasons: ['ไม่มี approval_ref'], verified: false };
  }
  if (typeof fetchReview !== 'function') {
    return { status: 'APPROVAL_UNVERIFIED', reasons: ['ไม่มี fetchReview (offline)'], verified: false };
  }

  let review;
  try {
    review = await fetchReview({ pr_id: approvalRef.pr_id, review_id: approvalRef.review_id });
  } catch (e) {
    return { status: 'APPROVAL_UNVERIFIED', reasons: [`ตรวจ approval จาก GitHub API ไม่ได้: ${e.message}`], verified: false };
  }

  // authenticity — หลักฐานการอนุมัติต้องเป็นจริง
  if (review.state === 'DISMISSED') {
    reasons.push('review ถูก dismiss');
  } else if (review.state !== 'APPROVED') {
    reasons.push(`review state = ${review.state} ไม่ใช่ APPROVED`);
  }
  if (review.repository_node_id !== expected.repository_node_id) {
    reasons.push('repository_node_id ไม่ตรง payload');
  }
  if (review.author_node_id !== approvalRef.author_node_id) {
    reasons.push('author_node_id ของ review ไม่ตรง receipt');
  }
  if (expected.reviewed_commit) {
    if (!review.commit_id) {
      reasons.push(`review ไม่มี commit_id — ยืนยัน reviewed_commit (${expected.reviewed_commit}) ไม่ได้`);
    } else if (review.commit_id !== expected.reviewed_commit) {
      reasons.push(`commit_id ของ review (${review.commit_id}) ไม่ตรง reviewed_commit (${expected.reviewed_commit})`);
    }
  }

  const block = extractPayloadBlock(review.body);
  if (!block.ok) {
    reasons.push(`payload block: ${block.reason}`);
  } else {
    const recomputed = payloadDigest(block.payload);
    if (recomputed !== approvalRef.payload_digest) {
      reasons.push('payload_digest ที่คำนวณจาก body ปัจจุบันไม่ตรง receipt — review ถูกแก้หรือ receipt ปลอม');
    }
    const expectedDigest = payloadDigest(expected);
    if (recomputed !== expectedDigest) {
      reasons.push('payload ใน review ไม่ตรงสิ่งที่ต้องเซ็น (endpoint/zone/digests/reviewed_commit/policy)');
    }
  }

  // policy — ผู้เซ็นต้องมีสิทธิ์ราย zone (pin node_id ถาวร)
  const signers = policy?.zones?.[String(zone)]?.signers;
  if (!Array.isArray(signers) || signers.length === 0) {
    reasons.push(`policy ไม่ได้กำหนด signers ของ zone ${zone}`);
  } else if (!signers.includes(review.author_node_id)) {
    reasons.push(`author ${review.author_node_id} ไม่มีสิทธิ์เซ็น zone ${zone} ตาม policy`);
  }

  // separation of duties — มติ 15 / แผนข้อ 15
  if (zone === 3) {
    if (zone2History.some((h) => h?.author_node_id === review.author_node_id)) {
      reasons.push('ผู้เคยเซ็น zone 2 ของ endpoint เดียวกันเซ็น zone 3 ไม่ได้ (separation of duties)');
    }
  }

  if (reasons.length > 0) return { status: 'INVALID_APPROVAL', reasons, verified: false };
  return signedFreshness(zone, expected, currentDigests);
}

/** freshness หลังผ่าน authenticity — ใช้ร่วมกับ approval-advisor.mjs */
export function signedFreshness(zone, expected, currentDigests) {
  // freshness — digest เปลี่ยนตามธรรมชาติ = STALE ของโซน ไม่ใช่ INVALID (มติ verifier สองขั้น)
  const hasCurrentPolicy = currentDigests != null && Object.prototype.hasOwnProperty.call(currentDigests, 'policy_digest');
  const signedDigests = {
    ...(expected.digests ?? {}),
    ...(hasCurrentPolicy && expected?.policy_digest !== undefined ? { policy_digest: expected.policy_digest } : {}),
  };
  const drift = zone === 2
    ? zone2Drift(signedDigests, currentDigests ?? {})
    : evidenceDrift(signedDigests, currentDigests ?? {});
  if (drift.status === 'stale') {
    return { status: 'STALE', reasons: [`digest เปลี่ยน: ${drift.relevantChanged.join(', ')}`], verified: true, drift };
  }
  return { status: 'CERTIFIED', reasons: [], verified: true, drift };
}

// ─── gh api adapters (ใช้จริงเมื่อ online) ─────────────────────────────────

async function ghApi(endpoint) {
  const { stdout } = await execFileP('gh', ['api', endpoint], { maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(stdout);
}

const GH_NAME_RE = /^[\w.-]+$/;

function assertValidRepoSlug(owner, repo) {
  if (typeof owner !== 'string' || !GH_NAME_RE.test(owner) || owner === '.' || owner === '..') {
    throw new Error(`owner ไม่ถูกต้องสำหรับ GitHub API: ${owner}`);
  }
  if (typeof repo !== 'string' || !GH_NAME_RE.test(repo) || repo === '.' || repo === '..') {
    throw new Error(`repo ไม่ถูกต้องสำหรับ GitHub API: ${repo}`);
  }
}

/** repository node_id ถาวร เช่น gh api repos/<owner>/<repo> → .node_id */
export async function fetchRepositoryNodeId({ owner, repo, ghApiFn = ghApi }) {
  assertValidRepoSlug(owner, repo);
  const data = await ghApiFn(`repos/${owner}/${repo}`);
  if (typeof data.node_id !== 'string' || data.node_id.length === 0) {
    throw new Error('GitHub API ไม่คืน repository node_id');
  }
  return data.node_id;
}

/** fetch PR review ปัจจุบัน — อ่านใหม่ทุกครั้ง ไม่ใช้ cache (แบ่งหน้า per_page=100) */
export async function githubFetchReview({ owner, repo, pr_id, review_id, ghApiFn = ghApi }) {
  assertValidRepoSlug(owner, repo);
  if (!Number.isInteger(pr_id) || pr_id < 1) throw new Error(`pr_id ไม่ถูกต้อง: ${pr_id}`);
  if (!Number.isInteger(review_id) || review_id < 1) throw new Error(`review_id ไม่ถูกต้อง: ${review_id}`);
  let found = null;
  for (let page = 1; page <= 50; page += 1) {
    const reviews = await ghApiFn(`repos/${owner}/${repo}/pulls/${pr_id}/reviews?per_page=100&page=${page}`);
    const list = Array.isArray(reviews) ? reviews : [];
    found = list.find((r) => r.id === review_id) ?? null;
    if (found || list.length < 100) break;
  }
  if (!found) throw new Error(`ไม่พบ review ${review_id} ใน PR ${pr_id}`);
  return {
    id: found.id,
    state: found.state,
    body: found.body ?? '',
    author_node_id: found.user?.node_id ?? null,
    author_login: found.user?.login ?? null,
    submitted_at: found.submitted_at ?? null,
    commit_id: found.commit_id ?? null,
    repository_node_id: await fetchRepositoryNodeId({ owner, repo, ghApiFn }),
  };
}
