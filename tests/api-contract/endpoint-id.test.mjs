// endpoint-id.mjs — รูป identity / ชื่อไฟล์ (มติ 9 / แผนข้อ 9)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  METHODS, formatEndpoint, parseEndpoint, endpointId, contractFilename, contractRelPath,
} from '../../plugins/tmux-teams/skills/api-contract/lib/endpoint-id.mjs';
import { sha256Hex } from '../../plugins/tmux-teams/skills/api-contract/lib/canonical.mjs';

test('METHOD enum รวมโทเคน ANY ของ CI3', () => {
  assert.ok(METHODS.includes('ANY'));
  for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) assert.ok(METHODS.includes(m));
});

test('formatEndpoint: METHOD ตัวใหญ่ + space + path ขึ้นต้น /', () => {
  assert.equal(formatEndpoint('GET', '/certificates/{number}'), 'GET /certificates/{number}');
  assert.equal(formatEndpoint('ANY', '/'), 'ANY /');
  assert.throws(() => formatEndpoint('get', '/x'), /enum/);
  assert.throws(() => formatEndpoint('GET', 'x'), /path ต้องเป็น string/);
});

test('parseEndpoint กลับเป็นส่วนและปฏิเสธรูปผิด', () => {
  assert.deepEqual(parseEndpoint('POST /v1/import/certificates'), { method: 'POST', path: '/v1/import/certificates' });
  assert.throws(() => parseEndpoint('POST v1/x'), /รูปไม่ถูก/);
  assert.throws(() => parseEndpoint('TRACE /x'), /enum/);
});

test('endpoint_id = SHA-256 ของ canonical JSON [app_id, domain, endpoint]', () => {
  const id = endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/certificates/{number}' });
  const expected = sha256Hex(JSON.stringify(['api', null, 'GET /certificates/{number}']));
  assert.equal(id, expected);
  assert.match(id, /^[0-9a-f]{64}$/);
});

test('domain=null กับ domain ที่ต่างกันให้ id ต่างกัน (แยก namespace)', () => {
  const a = endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/x' });
  const b = endpointId({ app_id: 'api', domain: 'admin.example', method: 'GET', path: '/x' });
  const c = endpointId({ app_id: 'service', domain: null, method: 'GET', path: '/x' });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

test('ชื่อไฟล์ <method-lower>--<sha256 เต็ม>.md ไม่ชนระหว่าง parameter/case/app', () => {
  const a = endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/certificates/{number}' });
  const b = endpointId({ app_id: 'api', domain: null, method: 'GET', path: '/certificates/12345' });
  assert.equal(contractFilename({ method: 'GET', endpoint_id: a }), `get--${a}.md`);
  assert.notEqual(contractFilename({ method: 'GET', endpoint_id: a }), contractFilename({ method: 'GET', endpoint_id: b }));
  assert.equal(contractFilename({ method: 'ANY', endpoint_id: a }), `any--${a}.md`);
  assert.throws(() => contractFilename({ method: 'GET', endpoint_id: 'short' }), /SHA-256/);
  assert.throws(() => contractFilename({ method: 'get', endpoint_id: a }), /enum/);
});

test('contractRelPath อยู่ใต้ app_id', () => {
  const id = endpointId({ app_id: 'service', domain: null, method: 'ANY', path: '/' });
  assert.equal(contractRelPath({ app_id: 'service', method: 'ANY', endpoint_id: id }), `service/any--${id}.md`);
});

test('รูปเดียวกันเป็น deterministic', () => {
  const args = { app_id: 'api', domain: null, method: 'POST', path: '/v1/import/certificates' };
  assert.equal(endpointId(args), endpointId(args));
});
