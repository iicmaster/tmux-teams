// canonical.mjs — digest 6 ชนิด (รวม policy_digest) + drift semantics (มติ 7 / แผนข้อ 7)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalJson, canonicalize, digestOf, meaningDigest, policyDigest,
  sourceDigest, testDigest, brunoDigest, evidenceDigest,
  zone2Drift, evidenceDrift, sha256Hex,
} from '../../plugins/tmux-teams/skills/api-contract/lib/canonical.mjs';

test('canonicalJson: sort keys ทุกชั้น, array คงลำดับ', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(canonicalJson(['x', 'a', 'b']), '["x","a","b"]');
});

test('canonicalize: ปฏิเสธ undefined', () => {
  assert.throws(() => canonicalize({ a: undefined }), /undefined/);
});

test('sha256Hex เทียบค่าที่รู้จัก', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('digest 6 ชนิดมีรูป sha256:<hex64> และแยกโดเมนจากกัน', () => {
  const src = sourceDigest({ identity: { app_id: 'api', domain: null, endpoint: 'GET /' }, dependencies: [{ path: 'a', type: 'source', sha256: 'x' }] });
  const tst = testDigest({ binding: 'absent', tests: [], test_files: [], runner: { kind: 'phpunit' } });
  const mean = meaningDigest('# GET /\n\n## ELI5\n...');
  const ev = evidenceDigest({ id: 'EV-1', verdict: 'pass', case_ids: ['TC-1'] });
  const pol = policyDigest({ zones: { '2': { signers: ['U_a'] } } });
  const bru = brunoDigest('absent', null);
  for (const d of [src, tst, mean, ev, pol]) assert.match(d, /^sha256:[0-9a-f]{64}$/);
  assert.equal(bru, null, 'bruno absent → null ตามมติ (กำกับด้วย bruno: absent)');
  const uniq = new Set([src, tst, mean, ev, pol]);
  assert.equal(uniq.size, 5, 'digest แต่ละชนิดต้องต่างกันเมื่อโดเมนต่างกัน');
});

test('meaningDigest: normalize CRLF→LF ให้ค่าเดียวกัน', () => {
  assert.equal(meaningDigest('# H\r\n\r\n## ELI5\nx'), meaningDigest('# H\n\n## ELI5\nx'));
});

test('evidenceDigest: ตัด approval_ref ของตัวเองออกก่อน hash, verdict เป็นส่วนที่เซ็น', () => {
  const base = { id: 'EV-1', scope: 'ci', verdict: 'pass', case_ids: ['TC-1'] };
  const d1 = evidenceDigest({ ...base, approval_ref: { provider: 'github', review_id: 1 } });
  const d2 = evidenceDigest({ ...base, approval_ref: { provider: 'github', review_id: 999 } });
  assert.equal(d1, d2, 'approval_ref เปลี่ยนต้องไม่กระทบ evidence_digest');
  const d3 = evidenceDigest({ ...base, verdict: 'fail' });
  assert.notEqual(d1, d3, 'เปลี่ยน verdict หลังเซ็นต้องถูกจับได้');
});

test('policyDigest deterministic + เปลี่ยนเมื่อ policy เปลี่ยน', () => {
  const p = { zones: { '2': { signers: ['U_a'] } } };
  assert.equal(policyDigest(p), policyDigest(JSON.parse(JSON.stringify(p))));
  assert.notEqual(policyDigest(p), policyDigest({ zones: { '2': { signers: ['U_b'] } } }));
});

test('drift: test-only change → evidence STALE แต่ zone 2 ยัง current (มติ 7)', () => {
  const signed = { source_digest: 'sha256:a', meaning_digest: 'sha256:b', policy_digest: 'sha256:c', test_digest: 'sha256:old' };
  const current = { ...signed, test_digest: 'sha256:new' };
  assert.equal(zone2Drift(signed, current).status, 'current', 'test เปลี่ยนเพียงอย่างเดียวไม่ void meaning');
  assert.equal(evidenceDrift(signed, current).status, 'stale', 'evidence ต้อง STALE เมื่อ test เปลี่ยน');
});

test('drift: source/meaning เปลี่ยน → zone 2 STALE', () => {
  const signed = { source_digest: 'sha256:a', meaning_digest: 'sha256:b', policy_digest: 'sha256:c' };
  for (const key of ['source_digest', 'meaning_digest', 'policy_digest']) {
    const current = { ...signed, [key]: 'sha256:zz' };
    assert.equal(zone2Drift(signed, current).status, 'stale', `${key} เปลี่ยนต้อง stale`);
    assert.equal(evidenceDrift(signed, current).status, 'stale');
  }
});

test('drift: bruno เปลี่ยน → evidence STALE ไม่แตะ zone 2', () => {
  const signed = { source_digest: 'sha256:a', meaning_digest: 'sha256:b', bruno_digest: 'sha256:x' };
  const current = { ...signed, bruno_digest: 'sha256:y' };
  assert.equal(zone2Drift(signed, current).status, 'current');
  assert.equal(evidenceDrift(signed, current).status, 'stale');
});

test('sourceDigest รวม manifest_version ใน hash — เปลี่ยนกติกา hash ต้องเปลี่ยนค่า', () => {
  const m = { identity: { endpoint: 'GET /' } };
  const d1 = sourceDigest(m);
  const raw = digestOf({ ...m, manifest_version: 1 });
  assert.equal(d1, raw);
});

test('digestOf key order ไม่มีผล', () => {
  assert.equal(digestOf({ a: 1, b: 2 }), digestOf({ b: 2, a: 1 }));
});
