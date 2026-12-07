// approval-advisor.test.mjs — verifier แบบ advisor receipt (opt-in) · fixture สร้างเองทั้งหมด ไม่มีค่าจากเครื่องจริง
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  verifyAdvisorApproval, readReviewFile, parseOutbox, seatModelKey,
} from '../../plugins/tmux-teams/skills/api-contract/lib/approval-advisor.mjs';
import { payloadDigest } from '../../plugins/tmux-teams/skills/api-contract/lib/approval-github.mjs';
import { validateCertificationAndEvidence } from '../../plugins/tmux-teams/skills/api-contract/lib/contract-schema.mjs';

const hex = (c) => `sha256:${c.repeat(64)}`;
const sha = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const HEAD = 'd'.repeat(40);
const SEAT = 'codex:gpt-6-luna[max]';
const SEAT3 = 'agy:gemini-4-carbon-high';

function expectedPayload(zone = 2, over = {}) {
  return {
    schema_version: 1,
    repository_node_id: 'R_test',
    app_id: 'api',
    endpoint: 'GET /',
    domain: null,
    zone,
    reviewed_commit: HEAD,
    policy_digest: hex('c'),
    digests: { source_digest: hex('a'), meaning_digest: hex('e') },
    ...over,
  };
}

function receiptJson({ worker = 'codex', identity = 'gpt-6-luna[max]', status = 'matched', taskId = 'rev-1', outcome = 'succeeded' } = {}) {
  return JSON.stringify({
    schema: 'acp-session-receipt',
    schema_version: 'acp-session-receipt.v1',
    task_id: taskId,
    dispatch_id: '00000000-0000-4000-8000-000000000001',
    worker,
    operation_outcome: outcome,
    requested_model: identity.replace(/\[.*$/, ''),
    effective_identity: identity,
    identity_status: status,
  }, null, 2) + '\n';
}

function outboxText({ head = HEAD, verdict = 'APPROVE', payload, taskId = 'rev-1' } = {}) {
  return `REVIEWED_HEAD: ${head}\nVERDICT: ${verdict}\nPAYLOAD_DIGEST: ${payload}\n\nไม่มีข้อค้าน\nTEAM_DONE ${taskId}\n`;
}

function world({ zone = 2, seat = SEAT, receipt = {}, outbox = {}, seats, history = [], tamper, refOver = {} } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'api-advisor-'));
  fs.mkdirSync(path.join(repo, 'docs/api/reviews'), { recursive: true });
  const expected = expectedPayload(zone);
  const pd = payloadDigest(expected);
  const rText = receiptJson(receipt);
  const oText = outboxText({ payload: pd, ...outbox });
  fs.writeFileSync(path.join(repo, 'docs/api/reviews/r.receipt.json'), rText);
  fs.writeFileSync(path.join(repo, 'docs/api/reviews/r.outbox.txt'), oText);
  if (tamper) fs.writeFileSync(path.join(repo, 'docs/api/reviews/r.receipt.json'), tamper(rText));
  return {
    repo,
    args: {
      zone,
      expected,
      currentDigests: { source_digest: hex('a'), meaning_digest: hex('e'), policy_digest: hex('c') },
      approvalRef: {
        provider: 'advisor-receipt', seat,
        receipt_path: 'docs/api/reviews/r.receipt.json', receipt_sha256: sha(rText),
        outbox_path: 'docs/api/reviews/r.outbox.txt', outbox_sha256: sha(oText),
        payload_digest: pd, ...refOver,
      },
      policy: { zones: { 2: { seats: seats ?? [SEAT] }, 3: { seats: seats ?? [SEAT3, SEAT] } } },
      zone2History: history,
      readFile: (rel) => readReviewFile(repo, rel),
    },
  };
}

const reasonsOf = (r) => r.reasons.join(' | ');

test('advisor (a): receipt + outbox ถูกต้อง → CERTIFIED', async () => {
  const { args } = world();
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'CERTIFIED', reasonsOf(r));
});

test('advisor (b1): receipt ถูกแก้หลังบันทึก sha → INVALID_APPROVAL', async () => {
  const { args } = world({ tamper: (t) => t.replace('"rev-1"', '"rev-1" ') });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /receipt_sha256 ไม่ตรงไฟล์/);
});

test('advisor (b2): identity_status ไม่ matched → INVALID_APPROVAL', async () => {
  const { args } = world({ receipt: { status: 'unverified' } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /identity_status = unverified ไม่ใช่ matched/);
});

test('advisor (b3): outbox ไม่ได้ปิดด้วย task_id ของ receipt → INVALID_APPROVAL', async () => {
  const { args } = world({ outbox: { taskId: 'other-task' } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /ไม่ผูกกับ receipt/);
});

test('advisor (b4): seat ใน ref ไม่ตรง receipt → INVALID_APPROVAL', async () => {
  const { args } = world({ receipt: { identity: 'gpt-6-luna[high]' } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /ไม่ตรง approval_ref\.seat/);
});

test('advisor (b5): VERDICT ไม่ใช่ approve/accept → INVALID_APPROVAL', async () => {
  const { args } = world({ outbox: { verdict: 'REQUEST_CHANGES' } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /VERDICT ของ outbox \(REQUEST_CHANGES\)/);
});

test('advisor (b6): PAYLOAD_DIGEST ไม่ตรง payload ที่ต้องเซ็น → INVALID_APPROVAL', async () => {
  const { args } = world({ outbox: { payload: hex('9') } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /PAYLOAD_DIGEST ของ outbox ไม่ตรง/);
});

test('advisor (b7): ไฟล์หลักฐานนอก docs/api/reviews/ หรือ symlink → INVALID_APPROVAL', async () => {
  const w = world({ refOver: { receipt_path: '.tmux-teams/receipts/r.json' } });
  const r = await verifyAdvisorApproval(w.args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /path ต้องอยู่ใต้ docs\/api\/reviews\//);
  const w2 = world();
  const link = path.join(w2.repo, 'docs/api/reviews/r.receipt.json');
  const real = path.join(w2.repo, 'real.json');
  fs.renameSync(link, real);
  fs.symlinkSync(real, link);
  const r2 = await verifyAdvisorApproval(w2.args);
  assert.equal(r2.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r2), /ไม่ใช่ symlink/);
});

test('advisor (c): REVIEWED_HEAD ไม่ตรง reviewed_commit → INVALID_APPROVAL', async () => {
  const { args } = world({ outbox: { head: 'e'.repeat(40) } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /REVIEWED_HEAD ของ outbox .* ไม่ตรง reviewed_commit/);
});

test('advisor (d): model เดียวกันเซ็น zone 2 และ 3 (ต่าง effort) → INVALID_APPROVAL; ต่าง model → CERTIFIED', async () => {
  const same = world({ zone: 3, history: [{ seat: 'codex:gpt-6-luna[high]' }] });
  const r = await verifyAdvisorApproval(same.args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /separation of duties/);
  const diff = world({ zone: 3, history: [{ seat: SEAT3 }] });
  const ok = await verifyAdvisorApproval(diff.args);
  assert.equal(ok.status, 'CERTIFIED', reasonsOf(ok));
  assert.equal(seatModelKey('codex:gpt-6-luna[max]'), 'codex:gpt-6-luna');
});

test('advisor (e): seat ไม่อยู่ใน policy ของ zone → INVALID_APPROVAL', async () => {
  const { args } = world({ seats: [SEAT3] });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /ไม่มีสิทธิ์เซ็น zone 2 ตาม policy/);
});

test('advisor: digest drift หลังรับรอง = STALE ไม่ใช่ INVALID', async () => {
  const { args } = world();
  args.currentDigests = { ...args.currentDigests, meaning_digest: hex('f') };
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'STALE', reasonsOf(r));
});

test('advisor: parseOutbox อ่าน header และ TEAM_DONE บรรทัดท้าย', () => {
  const o = parseOutbox(outboxText({ payload: hex('1') }));
  assert.deepEqual(o.reviewedHead, [HEAD]);
  assert.deepEqual(o.verdict, ['APPROVE']);
  assert.equal(o.teamDone, 'rev-1');
});

test('schema: approval_ref แบบ advisor-receipt ผ่าน; github เดิมยังบังคับ key ชุดเดิม', () => {
  const split = (ref) => ({
    certificationText: '```yaml\n' + [
      'zone: 2', `reviewed_commit: ${HEAD}`, `certified_against: ${hex('a')}`,
      `meaning_digest: ${hex('e')}`, `policy_digest: ${hex('c')}`, 'approval_ref:',
      ...Object.entries(ref).map(([k, v]) => `  ${k}: "${v}"`),
    ].join('\n') + '\n```\n',
    sections: new Map(),
  });
  const good = {
    provider: 'advisor-receipt', seat: SEAT,
    receipt_path: 'docs/api/reviews/r.receipt.json', receipt_sha256: hex('1'),
    outbox_path: 'docs/api/reviews/r.outbox.txt', outbox_sha256: hex('2'), payload_digest: hex('3'),
  };
  assert.deepEqual(validateCertificationAndEvidence(split(good)).errors, []);
  const bad = validateCertificationAndEvidence(split({ ...good, receipt_path: '../x.json' })).errors;
  assert.ok(bad.some((e) => e.includes('receipt_path ต้องอยู่ใต้ docs/api/reviews/')), bad.join('\n'));
});

test('render: Provenance แสดงแหล่งรับรองเมื่อ report มี approval.source', async () => {
  const { renderProvenanceList } = await import('../../plugins/tmux-teams/skills/api-wiki/lib/render-page.mjs');
  assert.match(renderProvenanceList({ approval_source: 'advisor-receipt' }), /<dt>approval_source<\/dt><dd>advisor-receipt \(ไฟล์ใน repo/);
  assert.match(renderProvenanceList({ approval_source: 'github' }), /<dt>approval_source<\/dt><dd>github<\/dd>/);
  assert.doesNotMatch(renderProvenanceList({}), /approval_source/);
});
