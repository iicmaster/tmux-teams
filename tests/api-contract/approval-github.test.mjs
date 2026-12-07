// approval-github.mjs — ผูก digest + node_id, edited/dismissed review, บัญชีต่างกันสอง zone, offline=UNVERIFIED
// (แผนข้อ 13–16: identity ผูก node_id ถาวรจาก API, freshness แยกจาก authenticity)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyZoneApproval, payloadDigest, extractPayloadBlock, PAYLOAD_BLOCK_FENCE,
  githubFetchReview, fetchRepositoryNodeId,
} from '../../plugins/tmux-teams/skills/api-contract/lib/approval-github.mjs';
import { digestOf } from '../../plugins/tmux-teams/skills/api-contract/lib/canonical.mjs';

const REPO_NODE = 'R_kgDTEST';
const ZONE2_SIGNER = 'U_zone2signer';
const ZONE3_SIGNER = 'U_zone3signer';

const POLICY = {
  zones: {
    '2': { signers: [ZONE2_SIGNER] },
    '3': { signers: [ZONE3_SIGNER] },
  },
};

function expectedFixture(zone = 2, digests) {
  return {
    schema_version: 1,
    repository_node_id: REPO_NODE,
    app_id: 'api',
    endpoint: 'POST /v1/import/certificates',
    domain: null,
    zone,
    reviewed_commit: 'e8acb5b3ae1c125a95f37e847d5c317a9fdec505',
    policy_digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    digests: digests ?? {
      source_digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      meaning_digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
    },
  };
}

function approvalRefFor(expected, authorNodeId, reviewId = 345) {
  return {
    provider: 'github',
    repository_node_id: REPO_NODE,
    pr_id: 12,
    review_id: reviewId,
    author_node_id: authorNodeId,
    payload_digest: payloadDigest(expected),
  };
}

function reviewFrom(expected, { authorNodeId, state = 'APPROVED', bodyOverride, commitId = expected?.reviewed_commit } = {}) {
  const canonical = JSON.stringify(expected);
  return {
    state,
    body: bodyOverride ?? `\`\`\`${PAYLOAD_BLOCK_FENCE}\n${canonical}\n\`\`\``,
    author_node_id: authorNodeId,
    repository_node_id: REPO_NODE,
    ...(commitId !== undefined ? { commit_id: commitId } : {}),
  };
}

function currentDigests(d) {
  return d ?? {
    source_digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
    meaning_digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
  };
}

test('ผ่านครบ: APPROVED + payload digest ตรง + signer อยู่ policy → CERTIFIED', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    zone2History: [],
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(res.status, 'CERTIFIED');
  assert.equal(res.verified, true);
});

test('edited review: body ถูกแก้หลังบันทึก receipt → digest ไม่ตรง → INVALID_APPROVAL', async () => {
  const expected = expectedFixture(2);
  const tampered = { ...expected, reviewed_commit: '0000000000000000000000000000000000000000' };
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => reviewFrom(tampered, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
  assert.ok(res.reasons.some((r) => r.includes('ไม่ตรง receipt')), res.reasons.join('; '));
});

test('dismissed review → INVALID_APPROVAL', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER, state: 'DISMISSED' }),
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
  assert.ok(res.reasons.some((r) => r.includes('dismiss')));
});

test('state ไม่ใช่ APPROVED (CHANGES_REQUESTED) → INVALID_APPROVAL', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER, state: 'CHANGES_REQUESTED' }),
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
});

test('repository_node_id ของ review ไม่ตรง payload → INVALID_APPROVAL', async () => {
  const expected = expectedFixture(2);
  const review = reviewFrom(expected, { authorNodeId: ZONE2_SIGNER });
  review.repository_node_id = 'R_OTHER';
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => review,
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
  assert.ok(res.reasons.some((r) => r.includes('repository_node_id')));
});

test('author_node_id ของ review ไม่ตรง receipt (สลับชื่อ) → INVALID_APPROVAL', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE3_SIGNER }),
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
});

test('signer ไม่อยู่ policy ของ zone นั้น → INVALID_APPROVAL (pin node_id ราย zone)', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE3_SIGNER),
    policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE3_SIGNER }),
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
  assert.ok(res.reasons.some((r) => r.includes('ไม่มีสิทธิ์เซ็น zone 2')));
});

test('separation of duties: คนเดียวเซ็น zone2 แล้วเซ็น zone3 ของ endpoint เดียวกัน → INVALID_APPROVAL', async () => {
  const expected = expectedFixture(3, {
    source_digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
    meaning_digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
    evidence_digest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  });
  const res = await verifyZoneApproval({
    zone: 3,
    expected,
    currentDigests: {
      source_digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      meaning_digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
      evidence_digest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    },
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    zone2History: [{ author_node_id: ZONE2_SIGNER }],
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
  assert.ok(res.reasons.some((r) => r.includes('separation of duties')));
});

test('บัญชีต่างกันสอง zone: zone2 โดย U_zone2signer, zone3 โดย U_zone3signer → ทั้งคู่ CERTIFIED', async () => {
  const digests = currentDigests();
  const zone3Digests = { ...digests, evidence_digest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' };
  const expected2 = expectedFixture(2, digests);
  const expected3 = expectedFixture(3, zone3Digests);
  const r2 = await verifyZoneApproval({
    zone: 2, expected: expected2, currentDigests: digests,
    approvalRef: approvalRefFor(expected2, ZONE2_SIGNER), policy: POLICY,
    fetchReview: async () => reviewFrom(expected2, { authorNodeId: ZONE2_SIGNER }),
  });
  const r3 = await verifyZoneApproval({
    zone: 3, expected: expected3, currentDigests: zone3Digests,
    approvalRef: approvalRefFor(expected3, ZONE3_SIGNER), policy: POLICY,
    zone2History: [{ author_node_id: ZONE2_SIGNER }],
    fetchReview: async () => reviewFrom(expected3, { authorNodeId: ZONE3_SIGNER }),
  });
  assert.equal(r2.status, 'CERTIFIED');
  assert.equal(r3.status, 'CERTIFIED');
});

test('offline (gh ไม่มี/API fail) → APPROVAL_UNVERIFIED — ไม่ใช่ INVALID และไม่ CERTIFIED', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => { throw new Error('gh: command not found'); },
  });
  assert.equal(res.status, 'APPROVAL_UNVERIFIED');
  assert.equal(res.verified, false);
});

test('ไม่มี approval_ref → NONE (DRAFT)', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2, expected, currentDigests: currentDigests(),
    approvalRef: null, policy: POLICY, fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(res.status, 'NONE');
});

test('freshness: test-only change → zone2 ยัง CERTIFIED ไม่ใช่ INVALID (มติ verifier สองขั้น)', async () => {
  const signed = currentDigests();
  const expected = expectedFixture(2, signed);
  const current = { ...signed, test_digest: 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' };
  const res = await verifyZoneApproval({
    zone: 2, expected, currentDigests: current,
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER), policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(res.status, 'CERTIFIED', 'test_digest ไม่ได้อยู่ใน zone2 payload — ยัง current');
});

test('freshness: meaning_digest เปลี่ยน → STALE ของ zone2 (ไม่ใช่ INVALID)', async () => {
  const signed = currentDigests();
  const expected = expectedFixture(2, signed);
  const current = { ...signed, meaning_digest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
  const res = await verifyZoneApproval({
    zone: 2, expected, currentDigests: current,
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER), policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(res.status, 'STALE');
  assert.equal(res.verified, true, 'authentic อยู่ — เป็นเรื่อง freshness ไม่ใช่การปลอม');
  assert.ok(res.reasons.some((r) => r.includes('meaning')));
});

test('freshness: zone3 เมื่อ evidence_digest เปลี่ยน → STALE', async () => {
  const signed = {
    ...currentDigests(),
    evidence_digest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  };
  const expected = expectedFixture(3, signed);
  const current = { ...signed, evidence_digest: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' };
  const res = await verifyZoneApproval({
    zone: 3, expected, currentDigests: current,
    approvalRef: approvalRefFor(expected, ZONE3_SIGNER), policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE3_SIGNER }),
  });
  assert.equal(res.status, 'STALE');
});

test('extractPayloadBlock: หา block จาก body, ทน block อื่น, ปฏิเสธหลาย block', () => {
  const p = { a: 1 };
  const body = `ความเห็นมนุษย์\n\`\`\`${PAYLOAD_BLOCK_FENCE}\n${JSON.stringify(p)}\n\`\`\`\nขอบคุณ`;
  assert.deepEqual(extractPayloadBlock(body), { ok: true, payload: p });
  assert.equal(extractPayloadBlock('ไม่มี block').ok, false);
  assert.equal(extractPayloadBlock(`\`\`\`${PAYLOAD_BLOCK_FENCE}\n{}\n\`\`\`\n\`\`\`${PAYLOAD_BLOCK_FENCE}\n{}\n\`\`\``).ok, false);
  assert.equal(extractPayloadBlock(`\`\`\`${PAYLOAD_BLOCK_FENCE}\n{broken\n\`\`\``).ok, false);
});

test('payloadDigest = digestOf ของ canonical payload — verifier คำนวณใหม่ได้', () => {
  const p = expectedFixture(2);
  assert.equal(payloadDigest(p), digestOf(p));
  // key order ไม่มีผล
  const shuffled = { digests: p.digests, zone: p.zone, app_id: p.app_id, endpoint: p.endpoint, domain: p.domain, schema_version: p.schema_version, repository_node_id: p.repository_node_id, reviewed_commit: p.reviewed_commit, policy_digest: p.policy_digest };
  assert.equal(payloadDigest(shuffled), payloadDigest(p));
});

test('commit_id ของ review ไม่ตรง reviewed_commit → INVALID_APPROVAL', async () => {
  const expected = expectedFixture(2);
  const res = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER, commitId: '9999999deadbeef' }),
  });
  assert.equal(res.status, 'INVALID_APPROVAL');
  assert.ok(res.reasons.some((r) => r.includes('commit_id')));
});

test('commit_id ของ review เป็น null/หายไป เมื่อ expected.reviewed_commit ถูกกำหนด → INVALID_APPROVAL (fail closed)', async () => {
  const expected = expectedFixture(2);
  const resNull = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER, commitId: null }),
  });
  assert.equal(resNull.status, 'INVALID_APPROVAL');
  assert.ok(resNull.reasons.some((r) => r.includes('commit_id')));

  const resOmitted = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: currentDigests(),
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    fetchReview: async () => {
      const r = reviewFrom(expected, { authorNodeId: ZONE2_SIGNER });
      delete r.commit_id;
      return r;
    },
  });
  assert.equal(resOmitted.status, 'INVALID_APPROVAL');
  assert.ok(resOmitted.reasons.some((r) => r.includes('commit_id')));
});

test('freshness: currentDigests มี policy_digest → ตรวจเทียบกับ expected.policy_digest (ตรง=CERTIFIED, เปลี่ยน=STALE)', async () => {
  const expected = expectedFixture(2);
  const ok = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: { ...currentDigests(), policy_digest: expected.policy_digest },
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    zone2History: [],
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(ok.status, 'CERTIFIED');

  const stale = await verifyZoneApproval({
    zone: 2,
    expected,
    currentDigests: { ...currentDigests(), policy_digest: 'sha256:' + 'f'.repeat(64) },
    approvalRef: approvalRefFor(expected, ZONE2_SIGNER),
    policy: POLICY,
    zone2History: [],
    fetchReview: async () => reviewFrom(expected, { authorNodeId: ZONE2_SIGNER }),
  });
  assert.equal(stale.status, 'STALE');
  assert.ok(stale.reasons.some((r) => r.includes('policy')));
});

test('githubFetchReview + fetchRepositoryNodeId: map fields จาก GitHub API JSON (id/state/body/author/commit/repo) และ paginate', async () => {
  const calls = [];
  const fakeGhApi = async (endpoint) => {
    calls.push(endpoint);
    if (endpoint === 'repos/acme/app') return { node_id: 'R_repo999' };
    if (endpoint === 'repos/acme/app/pulls/7/reviews?per_page=100&page=1') {
      return Array.from({ length: 100 }, (_, i) => ({ id: i + 1, state: 'COMMENTED', body: '' }));
    }
    if (endpoint === 'repos/acme/app/pulls/7/reviews?per_page=100&page=2') {
      return [{
        id: 202,
        state: 'APPROVED',
        body: '```contract-payload\n{}\n```',
        user: { node_id: 'U_rev202', login: 'reviewer1' },
        submitted_at: '2026-10-01T12:00:00Z',
        commit_id: 'deadbeef1234',
      }];
    }
    throw new Error(`unexpected endpoint: ${endpoint}`);
  };
  const rev = await githubFetchReview({ owner: 'acme', repo: 'app', pr_id: 7, review_id: 202, ghApiFn: fakeGhApi });
  assert.deepEqual(rev, {
    id: 202,
    state: 'APPROVED',
    body: '```contract-payload\n{}\n```',
    author_node_id: 'U_rev202',
    author_login: 'reviewer1',
    submitted_at: '2026-10-01T12:00:00Z',
    commit_id: 'deadbeef1234',
    repository_node_id: 'R_repo999',
  });
  assert.equal(calls.length, 3);
  await assert.rejects(
    () => fetchRepositoryNodeId({ owner: 'acme', repo: 'app', ghApiFn: async () => ({}) }),
    /repository node_id/,
  );
  await assert.rejects(
    () => githubFetchReview({ owner: 'acme', repo: 'app', pr_id: 7, review_id: 999, ghApiFn: async () => [] }),
    /ไม่พบ review 999/,
  );
});
