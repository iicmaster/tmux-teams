// endpoint identity + กติกาชื่อไฟล์ contract MD
// มติ 9: identity = app_id + domain + METHOD /full-path
// endpoint_id = SHA-256 hex เต็มของ UTF-8 canonical JSON [app_id, domain, endpoint]
// filename = <method-lower>--<endpoint_id>.md  (มติ 9 — hash เต็ม เพื่อไม่ชน parameter/case/app)
import { canonicalJson, sha256Hex } from './canonical.mjs';

export const METHODS = [
  'ANY', // โทเคนสำหรับ CodeIgniter 3 convention routing ที่ไม่จำกัด HTTP method (แผนข้อ 9)
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
];

export function isMethodToken(method) {
  return typeof method === 'string' && METHODS.includes(method);
}

/** สร้าง endpoint string รูป "METHOD /path" — METHOD ตัวใหญ่ path เริ่ม "/" */
export function formatEndpoint(method, path) {
  if (!isMethodToken(method)) {
    throw new Error(`method ไม่อยู่ใน enum: ${String(method)} (enum=${METHODS.join('|')})`);
  }
  if (typeof path !== 'string' || !path.startsWith('/') || path.length < 1) {
    throw new Error(`path ต้องเป็น string ที่ขึ้นต้นด้วย "/": ${String(path)}`);
  }
  return `${method} ${path}`;
}

/** แยก "METHOD /path" กลับเป็นส่วน; โยน error เมื่อรูปไม่ถูก */
export function parseEndpoint(endpoint) {
  if (typeof endpoint !== 'string') throw new Error('endpoint ต้องเป็น string');
  const m = /^([A-Z]+) (\/.*)$/s.exec(endpoint);
  if (!m) throw new Error(`endpoint รูปไม่ถูก (ต้อง "METHOD /path"): ${endpoint}`);
  if (!isMethodToken(m[1])) throw new Error(`endpoint method ไม่อยู่ใน enum: ${m[1]}`);
  return { method: m[1], path: m[2] };
}

/**
 * endpoint_id — SHA-256 เต็ม (hex ตัวเล็ก) ของ canonical JSON [app_id, domain|null, endpoint]
 * domain เป็น null เมื่อ route ไม่มี domain constraint (มติ 9)
 */
export function endpointId({ app_id, domain, method, path }) {
  if (typeof app_id !== 'string' || app_id.length === 0) {
    throw new Error('app_id ต้องเป็น string ไม่ว่าง');
  }
  if (domain !== null && typeof domain !== 'string') {
    throw new Error('domain ต้องเป็น string หรือ null');
  }
  const endpoint = typeof method === 'string' && typeof path === 'string'
    ? formatEndpoint(method, path)
    : (() => { throw new Error('ต้องให้ method+path หรือ endpoint string'); })();
  const canonical = canonicalJson([app_id, domain ?? null, endpoint]);
  return sha256Hex(canonical);
}

/** ชื่อไฟล์ contract: <method-lower>--<sha256 เต็ม>.md */
export function contractFilename({ method, endpoint_id }) {
  if (!isMethodToken(method)) throw new Error(`method ไม่อยู่ใน enum: ${String(method)}`);
  if (!/^[0-9a-f]{64}$/.test(endpoint_id ?? '')) {
    throw new Error(`endpoint_id ต้องเป็น SHA-256 hex 64 ตัว: ${String(endpoint_id)}`);
  }
  return `${method.toLowerCase()}--${endpoint_id}.md`;
}

/** path สัมพัทธ์ใน docs/api/contracts/<app_id>/<file> */
export function contractRelPath({ app_id, method, endpoint_id }) {
  return `${app_id}/${contractFilename({ method, endpoint_id })}`;
}
