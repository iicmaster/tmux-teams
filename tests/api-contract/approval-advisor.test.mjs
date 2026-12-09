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
import { fullReceipt } from './fixtures/advisor-receipt.mjs';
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

function receiptJson(opts = {}, mutate = (r) => r) {
  return JSON.stringify(mutate(fullReceipt(opts)), null, 2) + '\n';
}

function outboxText({ head = HEAD, verdict = 'APPROVE', payload, taskId = 'rev-1', teamDone = true } = {}) {
  return `REVIEWED_HEAD: ${head}\nVERDICT: ${verdict}\nPAYLOAD_DIGEST: ${payload}\n\nไม่มีข้อค้าน\n${teamDone ? `TEAM_DONE ${taskId}\n` : ''}`;
}

function world({ zone = 2, seat = SEAT, receipt = {}, receiptMutate, outbox = {}, seats, history = [], tamper, refOver = {}, expectedOver = {} } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'api-advisor-'));
  fs.mkdirSync(path.join(repo, 'docs/api/reviews'), { recursive: true });
  const expected = expectedPayload(zone, expectedOver);
  const pd = payloadDigest(expected);
  const rText = receiptJson(receipt, receiptMutate);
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
      commitExists: () => true,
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
  assert.doesNotMatch(renderProvenanceList({ approval_source: 'github' }), /approval_source/);
  assert.doesNotMatch(renderProvenanceList({}), /approval_source/);
});

// ---- regression จาก luna r1 (b33f525) ----------------------------------------------

test('advisor r1-1: receipt.task_id null + outbox ไม่มี TEAM_DONE → INVALID_APPROVAL', async () => {
  const { args } = world({ receipt: { taskId: null }, outbox: { teamDone: false } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /receipt task_id ต้องเป็น string ที่ไม่ว่าง/);
});

test('advisor r1-1b: task_id ถูกต้องแต่ outbox ไม่มี TEAM_DONE → INVALID_APPROVAL', async () => {
  const { args } = world({ outbox: { teamDone: false } });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /ไม่ได้ปิดด้วย TEAM_DONE rev-1/);
});

test('advisor r1-2: reviewed_commit / REVIEWED_HEAD แบบสั้น 7 ตัวหรือพิมพ์ใหญ่ → INVALID_APPROVAL', async () => {
  const short = world({ expectedOver: { reviewed_commit: 'ddddddd' }, outbox: { head: 'ddddddd' } });
  const r = await verifyAdvisorApproval(short.args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /reviewed_commit ต้องเป็น SHA 40 หลักตัวพิมพ์เล็ก/);
  const upper = world({ expectedOver: { reviewed_commit: 'D'.repeat(40) }, outbox: { head: 'D'.repeat(40) } });
  const r2 = await verifyAdvisorApproval(upper.args);
  assert.equal(r2.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r2), /reviewed_commit ต้องเป็น SHA 40 หลักตัวพิมพ์เล็ก/);
});

test('advisor r1-3: symlink ที่ ancestor ใต้ docs/api/reviews ชี้ไปที่อื่นใน repo → INVALID_APPROVAL', async () => {
  const w = world();
  const other = path.join(w.repo, 'elsewhere');
  fs.mkdirSync(other);
  fs.renameSync(path.join(w.repo, 'docs/api/reviews/r.receipt.json'), path.join(other, 'r.receipt.json'));
  fs.symlinkSync(other, path.join(w.repo, 'docs/api/reviews/sub'));
  w.args.approvalRef.receipt_path = 'docs/api/reviews/sub/r.receipt.json';
  const r = await verifyAdvisorApproval(w.args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /symlink/);
});

test('advisor r1-3b: docs/api/reviews เองเป็น symlink → INVALID_APPROVAL', async () => {
  const w = world();
  const real = path.join(w.repo, 'realreviews');
  fs.renameSync(path.join(w.repo, 'docs/api/reviews'), real);
  fs.symlinkSync(real, path.join(w.repo, 'docs/api/reviews'));
  const r = await verifyAdvisorApproval(w.args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /symlink/);
});

test('render r1-5: Provenance ไม่มี approval_source = HTML เหมือน main ทุก byte; แถวแสดงเฉพาะ advisor-receipt', async () => {
  const { renderProvenanceList } = await import('../../plugins/tmux-teams/skills/api-wiki/lib/render-page.mjs');
  const prov = { contract_path: 'docs/api/contracts/api/get--x.md', md_sha256: 'sha256:' + 'a'.repeat(64), source_revision: 'd'.repeat(40), working_tree_dirty: false, approval_verified_at: '2026-12-08T00:00:00.000Z', built_at: '2026-12-08T00:00:00.000Z', renderer_version: 'rv', inventory_digest: 'sha256:' + 'b'.repeat(64) };
  // snapshot จาก main 8fdeee7 (renderProvenanceList ของ main ด้วย input เดียวกัน)
  const MAIN = "    <h2>Provenance</h2>\n    <dl class=\"provenance-list\">\n      <dt>contract_path</dt><dd>docs/api/contracts/api/get--x.md</dd>\n      <dt>md_sha256</dt><dd>sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</dd>\n      <dt>contract_git_blob_oid</dt><dd>—</dd>\n      <dt>source_revision</dt><dd>dddddddddddddddddddddddddddddddddddddddd</dd>\n      <dt>working_tree_dirty</dt><dd>ไม่</dd>\n      <dt>approval_verified_at</dt><dd>2026-12-08T00:00:00.000Z</dd>\n      <dt>built_at</dt><dd>2026-12-08T00:00:00.000Z</dd>\n      <dt>renderer_version</dt><dd>rv</dd>\n      <dt>inventory_digest</dt><dd>sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</dd>\n    </dl>\n    <p class=\"snapshot-note\">ข้อมูลบนหน้านี้เป็น snapshot ณ เวลา build — md_sha256 ผูกกับ bytes ของ MD ที่นำมา render หน้านี้เท่านั้น</p>";
  assert.equal(renderProvenanceList(prov), MAIN);
  assert.equal(renderProvenanceList({ ...prov, approval_source: 'github' }), MAIN);
  assert.match(renderProvenanceList({ ...prov, approval_source: 'advisor-receipt' }), /<dt>approval_source<\/dt>/);
});

// ---- regression จาก luna r2 (2fad4c1) ----------------------------------------------

test('advisor r2: receipt probe ของ luna (มีแค่ 7 key) → INVALID_APPROVAL', async () => {
  const probe = (r) => Object.fromEntries(['schema', 'schema_version', 'task_id', 'worker', 'operation_outcome', 'effective_identity', 'identity_status'].map((k) => [k, r[k]]));
  const { args } = world({ receiptMutate: probe });
  const r = await verifyAdvisorApproval(args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /receipt ไม่ผ่าน schema acp-session-receipt\.v1 ของ acp-companion: receipt has an unexpected field set/);
});

test('advisor r2: receipt key เกิน / ขาดหนึ่ง key / ชนิดผิด / invariant success ผิด → INVALID_APPROVAL', async () => {
  const cases = [
    [(r) => ({ ...r, extra: 1 }), /unexpected field set/],
    [(r) => { const { transport, ...rest } = r; return rest; }, /unexpected field set/],
    [(r) => ({ ...r, operation_rpc_id: '2' }), /JSON-RPC id is invalid/],
    [(r) => ({ ...r, initialize_agent_info: null }), /successful receipt lacks its operation witness/],
  ];
  for (const [mutate, re] of cases) {
    const { args } = world({ receiptMutate: mutate });
    const r = await verifyAdvisorApproval(args);
    assert.equal(r.status, 'INVALID_APPROVAL');
    assert.match(reasonsOf(r), re);
  }
});

// ---- regression จาก luna r3 (0394906) ----------------------------------------------

test('advisor r3: reviewed_commit ไม่มีใน repo → INVALID_APPROVAL; ไม่มี git ให้ตรวจ → APPROVAL_UNVERIFIED', async () => {
  const missing = world();
  missing.args.commitExists = () => false;
  const r = await verifyAdvisorApproval(missing.args);
  assert.equal(r.status, 'INVALID_APPROVAL');
  assert.match(reasonsOf(r), /ไม่มีอยู่จริงใน repo/);
  const noGit = world();
  delete noGit.args.commitExists;
  const u = await verifyAdvisorApproval(noGit.args);
  assert.equal(u.status, 'APPROVAL_UNVERIFIED');
});

test('acp-receipt-schema: ค่าคงที่ที่ใช้ตรวจ receipt ไม่ drift จาก acp-companion.mjs', () => {
  const dir = new URL('../../plugins/tmux-teams/skills/tmux-teams/scripts/', import.meta.url);
  const companion = fs.readFileSync(new URL('acp-companion.mjs', dir), 'utf8');
  const schema = fs.readFileSync(new URL('acp-receipt-schema.mjs', dir), 'utf8');
  for (const name of ['ID_RE', 'SESSION_ID_RE', 'DIGEST_RE', 'INHERIT_ACCOUNT_DEFAULT', 'MAX_WORKER', 'MAX_SESSION_ID', 'MAX_RECEIPT_TEXT']) {
    const theirs = companion.match(new RegExp(`^const ${name} = (.+)$`, 'm'));
    const ours = schema.match(new RegExp(`^export const ${name} = (.+)$`, 'm'));
    assert.ok(theirs && ours, `${name} ต้องประกาศทั้งสองไฟล์`);
    assert.equal(ours[1], theirs[1], `${name} drift`);
  }
  assert.doesNotMatch(companion, /^function validateReceiptValue/m, 'validator ต้องมีชุดเดียวใน acp-receipt-schema.mjs');
});
