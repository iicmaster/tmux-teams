// verifier ผู้รับรองแบบ advisor receipt (opt-in ผ่าน contract-policy.yml approval.source: advisor-receipt)
// - หลักฐาน = receipt (acp-session-receipt.v1 ของ acp-companion) + outbox ของ advisor ที่ commit อยู่ใน repo
//   ใต้ docs/api/reviews/ — ไม่อ่าน .tmux-teams/ หรือ .mailbox-out/ ของเครื่อง
// - ตรวจได้เพียงความสอดคล้อง: digest ไฟล์ตรง · identity_status matched · seat อยู่ใน policy ·
//   outbox ผูก task_id ของ receipt · REVIEWED_HEAD = reviewed_commit · PAYLOAD_DIGEST = payload ที่ต้องเซ็น ·
//   VERDICT approve/accept · SoD ด้วย seat (ตัด [effort] ออก) แทน node_id
// - trust boundary อ่อนกว่า GitHub review: คนที่ push ได้ปลอมไฟล์ทั้งคู่ได้ (ดู SKILL.md)
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { payloadDigest, signedFreshness } from './approval-github.mjs';
import { assertContainedPath } from './repo-config.mjs';
// schema ของ receipt ใช้ตัวเดียวกับที่ acp-companion ใช้เขียน (ไม่มี schema ชุดที่สอง)
import { validateReceiptValue } from '../../tmux-teams/scripts/acp-receipt-schema.mjs';

export const ADVISOR_PROVIDER = 'advisor-receipt';
export const ADVISOR_REVIEWS_DIR = 'docs/api/reviews/';
export const ADVISOR_APPROVE_VERDICTS = ['APPROVE', 'ACCEPT'];
const MAX_BYTES = 1024 * 1024;

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const sha256Bytes = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

/** seat ของ receipt = `<worker>:<effective_identity>` */
export function seatOf(receipt) {
  return `${receipt?.worker}:${receipt?.effective_identity}`;
}

/** ตัวตนสำหรับ SoD — ตัด [effort] ท้ายออก (gpt-6-luna[max] กับ gpt-6-luna[high] = คนเดียวกัน) */
export function seatModelKey(seat) {
  return String(seat ?? '').replace(/\[[^\]]*\]$/, '');
}

/** อ่านไฟล์หลักฐานใต้ docs/api/reviews/ แบบ fail closed (ไม่ตามมา symlink ไม่ออกนอก repo) */
export function readReviewFile(repoRoot, relPath) {
  if (typeof relPath !== 'string' || !relPath.startsWith(ADVISOR_REVIEWS_DIR) || relPath.split('/').includes('..')) {
    throw new Error(`path ต้องอยู่ใต้ ${ADVISOR_REVIEWS_DIR}: ${relPath}`);
  }
  const abs = assertContainedPath(repoRoot, path.join(repoRoot, relPath), relPath);
  // ทุก component ตั้งแต่ docs/ ถึงไฟล์ต้องไม่ใช่ symlink (กัน ancestor ชี้ออกนอก reviews)
  const parts = relPath.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    const st = fs.lstatSync(path.join(repoRoot, ...parts.slice(0, i)));
    if (st.isSymbolicLink()) throw new Error(`${parts.slice(0, i).join('/')} เป็น symlink — path หลักฐานทุก component ต้องไม่ใช่ symlink`);
  }
  const st = fs.lstatSync(abs);
  if (!st.isFile() || st.size > MAX_BYTES) throw new Error(`${relPath} ต้องเป็น regular file (ไม่ใช่ symlink) ขนาดไม่เกิน 1MB`);
  const reviewsReal = fs.realpathSync(path.join(repoRoot, ADVISOR_REVIEWS_DIR));
  if (!fs.realpathSync(abs).startsWith(reviewsReal + path.sep)) throw new Error(`${relPath} realpath อยู่นอก ${ADVISOR_REVIEWS_DIR}`);
  return fs.readFileSync(abs);
}

/** แยก header ของ outbox: KEY: value บรรทัดบน + บรรทัดปิด TEAM_DONE <task-id> */
export function parseOutbox(text) {
  const lines = String(text).split('\n');
  const header = (key) => lines.filter((l) => l.startsWith(`${key}:`)).map((l) => l.slice(key.length + 1).trim());
  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  const last = nonEmpty[nonEmpty.length - 1] ?? '';
  return {
    reviewedHead: header('REVIEWED_HEAD'),
    verdict: header('VERDICT'),
    payloadDigest: header('PAYLOAD_DIGEST'),
    teamDone: last.startsWith('TEAM_DONE ') ? last.slice('TEAM_DONE '.length).trim() : null,
  };
}

/**
 * verify approval ของหนึ่ง zone จาก advisor receipt — คืนรูปเดียวกับ verifyZoneApproval
 * @param {object} p
 * @param {2|3} p.zone
 * @param {object} p.expected payload ที่ต้องเซ็น (รูปเดียวกับ scripts/payload.mjs)
 * @param {object} p.currentDigests
 * @param {object|null} p.approvalRef {provider, seat, receipt_path, receipt_sha256, outbox_path, outbox_sha256, payload_digest}
 * @param {{zones: {'2': {seats: string[]}, '3': {seats: string[]}}}} p.policy
 * @param {Array<{seat?: string}>} p.zone2History
 * @param {Function} p.readFile (relPath) → Buffer ของไฟล์ที่ commit ที่ HEAD (throw = ไม่ได้ commit/dirty/ไม่ปลอดภัย)
 * @param {Function} p.commitExists (sha) → boolean ว่า reviewed_commit มีใน repo (ไม่ตรวจ ancestry — squash merge)
 */
export async function verifyAdvisorApproval({
  zone, expected, currentDigests, approvalRef, policy, zone2History = [], readFile, commitExists,
}) {
  if (!approvalRef || typeof approvalRef !== 'object') {
    return { status: 'NONE', reasons: ['ไม่มี approval_ref'], verified: false };
  }
  if (typeof readFile !== 'function' || typeof commitExists !== 'function') {
    return { status: 'APPROVAL_UNVERIFIED', reasons: ['ไม่มี git สำหรับตรวจหลักฐาน advisor-receipt (readFile/commitExists)'], verified: false };
  }
  if (approvalRef.provider !== ADVISOR_PROVIDER) {
    return { status: 'INVALID_APPROVAL', reasons: [`approval_ref.provider=${approvalRef.provider} แต่ policy กำหนด approval.source: ${ADVISOR_PROVIDER}`], verified: false };
  }
  const reasons = [];
  const load = (key, digestKey) => {
    try {
      const bytes = readFile(approvalRef[key]);
      if (sha256Bytes(bytes) !== approvalRef[digestKey]) {
        reasons.push(`${digestKey} ไม่ตรงไฟล์ ${approvalRef[key]} — ไฟล์ถูกแก้หรือ ref ปลอม`);
      }
      return bytes.toString('utf8');
    } catch (e) {
      reasons.push(`อ่าน ${key} ไม่ได้: ${e.message}`);
      return null;
    }
  };
  const receiptText = load('receipt_path', 'receipt_sha256');
  const outboxText = load('outbox_path', 'outbox_sha256');

  let receipt = null;
  if (receiptText != null) {
    try {
      receipt = JSON.parse(receiptText);
    } catch (e) {
      reasons.push(`receipt parse ไม่ได้: ${e.message}`);
    }
  }
  if (receipt) {
    try {
      validateReceiptValue(receipt);
    } catch (e) {
      reasons.push(`receipt ไม่ผ่าน schema acp-session-receipt.v1 ของ acp-companion: ${e.message}`);
    }
    if (receipt.identity_status !== 'matched') {
      reasons.push(`receipt identity_status = ${receipt.identity_status} ไม่ใช่ matched`);
    }
    if (receipt.operation_outcome !== 'succeeded') {
      reasons.push(`receipt operation_outcome = ${receipt.operation_outcome} ไม่ใช่ succeeded`);
    }
    if (typeof receipt.task_id !== 'string' || receipt.task_id.trim() === '') {
      reasons.push('receipt task_id ต้องเป็น string ที่ไม่ว่าง');
    }
    if (seatOf(receipt) !== approvalRef.seat) {
      reasons.push(`seat ของ receipt (${seatOf(receipt)}) ไม่ตรง approval_ref.seat (${approvalRef.seat})`);
    }
  }

  // policy — seat ต้องอยู่ในรายชื่อของ zone
  const seats = policy?.zones?.[String(zone)]?.seats;
  if (!Array.isArray(seats) || seats.length === 0) {
    reasons.push(`policy ไม่ได้กำหนด approval.zone${zone}_seats`);
  } else if (!seats.includes(approvalRef.seat)) {
    reasons.push(`seat ${approvalRef.seat} ไม่มีสิทธิ์เซ็น zone ${zone} ตาม policy`);
  }

  if (outboxText != null) {
    const ob = parseOutbox(outboxText);
    if (!receipt || ob.teamDone == null || ob.teamDone === '' || ob.teamDone !== receipt.task_id) {
      reasons.push(`outbox ไม่ได้ปิดด้วย TEAM_DONE ${receipt?.task_id} — ไม่ผูกกับ receipt`);
    }
    if (!FULL_SHA_RE.test(String(expected.reviewed_commit))) {
      reasons.push(`reviewed_commit ต้องเป็น SHA 40 หลักตัวพิมพ์เล็กในโหมด advisor-receipt (${expected.reviewed_commit})`);
    } else if (!commitExists(expected.reviewed_commit)) {
      reasons.push(`reviewed_commit ${expected.reviewed_commit} ไม่มีอยู่จริงใน repo`);
    }
    if (ob.reviewedHead.length !== 1 || !FULL_SHA_RE.test(ob.reviewedHead[0]) || ob.reviewedHead[0] !== expected.reviewed_commit) {
      reasons.push(`REVIEWED_HEAD ของ outbox (${ob.reviewedHead.join(',') || 'ไม่มี'}) ไม่ตรง reviewed_commit (${expected.reviewed_commit})`);
    }
    if (ob.verdict.length !== 1 || !ADVISOR_APPROVE_VERDICTS.includes(ob.verdict[0].toUpperCase())) {
      reasons.push(`VERDICT ของ outbox (${ob.verdict.join(',') || 'ไม่มี'}) ไม่ใช่ ${ADVISOR_APPROVE_VERDICTS.join('/')}`);
    }
    const expectedDigest = payloadDigest(expected);
    if (ob.payloadDigest.length !== 1 || ob.payloadDigest[0] !== expectedDigest) {
      reasons.push('PAYLOAD_DIGEST ของ outbox ไม่ตรง payload ที่ต้องเซ็น (endpoint/zone/digests/reviewed_commit/policy)');
    }
    if (approvalRef.payload_digest !== expectedDigest) {
      reasons.push('approval_ref.payload_digest ไม่ตรง payload ที่ต้องเซ็น');
    }
  }

  // separation of duties — seat (ตัด effort) ของ zone 3 ต้องไม่เคยเซ็น zone 2
  if (zone === 3 && zone2History.some((h) => h?.seat && seatModelKey(h.seat) === seatModelKey(approvalRef.seat))) {
    reasons.push('seat เดียวกับผู้เซ็น zone 2 ของ endpoint เดียวกันเซ็น zone 3 ไม่ได้ (separation of duties)');
  }

  if (reasons.length > 0) return { status: 'INVALID_APPROVAL', reasons, verified: false };
  return signedFreshness(zone, expected, currentDigests);
}
