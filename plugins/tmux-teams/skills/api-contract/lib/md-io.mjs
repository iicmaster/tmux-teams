// atomic zone-1 regenerate (มติ 3 / แผนข้อ 3):
//   - รักษา body bytes ทุก byte หลังบล็อก frontmatter
//   - hash ไฟล์ก่อนแทนที่ (ตรวจซ้ำก่อน rename) เพื่อไม่ทับการแก้พร้อมกัน
//   - parse fail → คงไฟล์เดิม และโยน error
//   - เขียน temp ใน dir เดียวกันแล้ว rename (atomic บน POSIX)
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sha256Hex } from './canonical.mjs';
import { parseContract, renderZone1, validateFrontmatter } from './contract-schema.mjs';

function hashPath(path) {
  return sha256Hex(readFileSync(path));
}

function writeAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, content, { flag: 'wx' });
  try {
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
}

/**
 * regenerate zone 1 ของ contract ที่มีอยู่ โดยรักษา body ทุก byte
 * opts.beforeWrite: async|sync hook เรียกหลัง parse ก่อนเขียน (ใช้ใน test จำลอง concurrent edit)
 * โยน error เมื่อ: ไฟล์ไม่มี, parse fail, frontmatter ใหม่ไม่ผ่าน schema, hash เปลี่ยนระหว่างทาง
 * คืน {bodyBytes, wrotePath}
 */
export function regenerateZone1({ path, frontmatter, beforeWrite }) {
  const hashBefore = hashPath(path); // ไฟล์ไม่มี → throw ENOENT ตามธรรมชาติ
  const original = readFileSync(path, 'utf8');
  const parsed = parseContract(original); // parse fail → throw → ไฟล์เดิมคงอยู่

  const errs = validateFrontmatter(frontmatter);
  if (errs.length > 0) throw new Error(`frontmatter ใหม่ไม่ผ่าน schema: ${errs.join('; ')}`);

  const newZone1 = renderZone1(frontmatter);
  const next = `${newZone1}${parsed.bodyText}`;

  if (typeof beforeWrite === 'function') beforeWrite();

  // ตรวจ hash อีกครั้งก่อน replace — ถ้ามีคนแก้ระหว่างทาง ให้ยกเลิก ไม่ทับงานคนอื่น
  if (hashPath(path) !== hashBefore) {
    throw new Error('hash เปลี่ยนระหว่าง regenerate (concurrent edit) — คงไฟล์เดิม');
  }
  if (next === original) return { unchanged: true, bodyText: parsed.bodyText };
  writeAtomic(path, next);
  return { unchanged: false, bodyText: parsed.bodyText };
}

/** สร้าง contract ใหม่ — ปฏิเสธถ้าไฟล์มีอยู่แล้ว (ไม่ทับข้อความคน) */
export function writeNewContract({ path, frontmatter, body }) {
  let existing = null;
  try {
    existing = readFileSync(path, 'utf8');
  } catch { /* ไม่มีไฟล์ — โอเค */ }
  if (existing !== null) throw new Error(`มีไฟล์อยู่แล้ว ห้ามทับ: ${path} (ใช้ regenerateZone1)`);

  const errs = validateFrontmatter(frontmatter);
  if (errs.length > 0) throw new Error(`frontmatter ไม่ผ่าน schema: ${errs.join('; ')}`);
  if (!body.startsWith('# ')) throw new Error('body ต้องเริ่มด้วย H1');

  writeAtomic(path, `${renderZone1(frontmatter)}${body}`);
  return { wrotePath: path };
}

export function readContract(path) {
  const text = readFileSync(path, 'utf8');
  return parseContract(text);
}

export { writeAtomic };
