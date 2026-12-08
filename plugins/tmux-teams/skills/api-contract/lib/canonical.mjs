// canonical JSON + digest เดียวของระบบ (มติ 7 / แผนข้อ 7: เจ้าของเดียวคือไฟล์นี้)
// digest 6 ชนิด: source / test / bruno / meaning / evidence / policy
// กติกา canonical (มติ ข้อ 5 หัวข้อ digest):
//   - UTF-8 canonical JSON, sort object keys
//   - array ที่เป็น set เรียงตาม schema ที่ผู้เรียกจัดก่อนส่ง, array เชิงพฤติกรรมคงลำดับ
//   - hash จาก bytes/ค่าจริง ไม่รวม mtime
import { createHash } from 'node:crypto';

export function sha256Hex(data) {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  return createHash('sha256').update(buf).digest('hex');
}

/** คืน object ใหม่ที่ key ทุกชั้นถูก sort (array คงลำดับ) — โยนเมื่อเจอ undefined */
export function canonicalize(value) {
  if (value === undefined) throw new Error('canonicalize: ไม่ยอมรับ undefined ใน structure');
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = canonicalize(value[k]);
  return out;
}

/** canonical JSON string (compact, keys sorted) */
export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function digestText(text) {
  return `sha256:${sha256Hex(text)}`;
}

/** digest ของค่าใด ๆ แบบ canonical JSON → "sha256:<hex>" */
export function digestOf(value) {
  return digestText(canonicalJson(value));
}

export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export function isDigest(v) {
  return typeof v === 'string' && DIGEST_RE.test(v);
}

// ---------------------------------------------------------------------------
// meaning_digest — hash ของ zone 2 (H1 .. Test Cases) หลัง normalize CRLF→LF
// ตัด Certification และ Evidence ออกเพื่อไม่เกิดวงจร self-hash (มติ ข้อ 3 digest)
// ---------------------------------------------------------------------------
export function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n');
}

export function meaningDigest(zone2Text) {
  return digestText(normalizeLf(zone2Text));
}

// ---------------------------------------------------------------------------
// policy_digest — hash ของ canonical form ของ contract-policy.yml (มติ 13 บังคับใน payload)
// ---------------------------------------------------------------------------
export function policyDigest(policyObject) {
  return digestOf(policyObject);
}

// ---------------------------------------------------------------------------
// source_digest — hash ของ manifest versioned (มติ ข้อ 1 digest)
// manifest: {manifest_version, identity, route_facts, extractor_version,
//            dependencies[], composer_projections[], unresolved[]}
//   dependencies: [{path, type, sha256}] — sorted by path, hash จาก bytes จริง
//   ไม่รวม tests/Bruno/เอกสาร/output/เวลา build/HEAD
// ---------------------------------------------------------------------------
export const SOURCE_MANIFEST_VERSION = 1;
export function sourceDigest(manifest) {
  return digestOf({ ...manifest, manifest_version: SOURCE_MANIFEST_VERSION });
}

// ---------------------------------------------------------------------------
// test_digest — hash ของ test manifest รวม shared test config + runner deps
// binding: mapped | absent | unresolved
// ---------------------------------------------------------------------------
export const TEST_MANIFEST_VERSION = 1;
export function testDigest(manifest) {
  return digestOf({ ...manifest, manifest_version: TEST_MANIFEST_VERSION });
}

// ---------------------------------------------------------------------------
// bruno_digest — Bruno absent ใช้ null (กำกับด้วย bruno: absent ใน frontmatter)
// ---------------------------------------------------------------------------
export function brunoDigest(brunoState, collectionManifest) {
  if (brunoState === 'absent') return null;
  if (brunoState === 'unresolved') return null;
  if (typeof brunoState === 'string') return digestOf(collectionManifest);
  throw new Error(`bruno state ไม่รู้จัก: ${String(brunoState)}`);
}

// ---------------------------------------------------------------------------
// evidence_digest — canonical JSON ของ record โดยตัด approval_ref ของตัวเองออก
// verdict และ supersedes เป็นส่วนที่เซ็นด้วย (มติ ข้อ 4 digest)
// ---------------------------------------------------------------------------
export const EVIDENCE_RECORD_VERSION = 1;
export function evidenceDigest(record) {
  const { approval_ref, ...signed } = record;
  return digestOf({ ...signed, record_version: EVIDENCE_RECORD_VERSION });
}

// ---------------------------------------------------------------------------
// drift semantics (มติ 7 / Sally: test-only change ไม่ void meaning)
//   zone 2 เกี่ยวกับ: source, meaning, policy
//   evidence เกี่ยวกับ: source, meaning, policy, test, bruno, evidence
// ---------------------------------------------------------------------------
export const ZONE2_RELEVANT = ['source', 'meaning', 'policy'];
export const EVIDENCE_RELEVANT = ['source', 'meaning', 'policy', 'test', 'bruno', 'evidence'];

/** normalize kind ของ digest key: 'test_digest'/'test' → 'test' */
function digestKind(key) {
  return String(key).replace(/_digest$/, '');
}

/** เทียบ digest ที่เซ็นกับปัจจุบัน → {changed: [kind], same} (kind แบบ normalize) */
export function compareDigests(signed, current) {
  const keys = new Set([...Object.keys(signed ?? {}), ...Object.keys(current ?? {})]);
  const changed = [...keys]
    .filter((k) => (signed?.[k] ?? null) !== (current?.[k] ?? null))
    .map(digestKind)
    .sort();
  return { changed, same: changed.length === 0 };
}

/**
 * zone2 drift: STALE เฉพาะเมื่อ digest ที่ zone2 เกี่ยวข้องเปลี่ยน
 * test/bruno เปลี่ยนเพียงอย่างเดียว → ยัง 'current' ที่ระดับ zone2 (evidence จัดการเอง)
 */
export function zone2Drift(signedDigests, currentDigests) {
  const { changed, same } = compareDigests(signedDigests, currentDigests);
  const relevantChanged = changed.filter((k) => ZONE2_RELEVANT.includes(k));
  return { status: same ? 'current' : relevantChanged.length > 0 ? 'stale' : 'current', changed, relevantChanged };
}

/** evidence drift: test/bruno/evidence เปลี่ยน → STALE ของหลักฐาน ไม่แตะ zone2 */
export function evidenceDrift(signedDigests, currentDigests) {
  const { changed, same } = compareDigests(signedDigests, currentDigests);
  const relevantChanged = changed.filter((k) => EVIDENCE_RELEVANT.includes(k));
  return { status: same ? 'current' : relevantChanged.length > 0 ? 'stale' : 'current', changed, relevantChanged };
}
