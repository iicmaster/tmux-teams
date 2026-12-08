// spa-callers.mjs — fixture ครอบ factory + Upload.upload/$http direct + internal/external + destination unresolved
// (แผนข้อ 22: แยก internal/external ด้วย path เทียบ inventory ไม่ใช่ชื่อ factory)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractSpaCallers, templateMatchesPath, classify } from '../../plugins/tmux-teams/skills/api-contract/lib/spa-callers.mjs';

const HOME_CTRL = `angular.module('app').controller('homeCtrl', function($scope, laravelAPI, backendAPI) {
  $scope.getNews = function() {
    var params = { page: 1 };
    laravelAPI.get('/v1/news', params).$promise.then(function(res) { $scope.news = res; });
  };
  $scope.getHomeStats = function() {
    laravelAPI.get('/v1/stats/home', {}).$promise.then(function(res) { $scope.stats = res; });
  };
  $scope.getUser = function() {
    var config = { url: '/User/getUserByUserId' };
    backendAPI.get(config.url, {}).$promise.then(function(res) { $scope.u = res; });
  };
});
`;

const EVENT_VIEW_CTRL = `angular.module('app').controller('EventViewCtrl', function($scope, laravelAPI) {
  $scope.addBooking = function() {
    var api = {
      url: '/v1/bookings',
      body: { user_id: 1 }
    };
    laravelAPI.post(api.url, {}, api.body).$promise.then(function(res) {});
  };
  $scope.transferBooking = function() {
    var api2 = { url: '/v1/bookings/transfer' };
    laravelAPI.post(api2.url).$promise.then(function(res) {});
  };
  $scope.deleteBooking = function(booking_id) {
    var api3 = {
      url: '/v1/bookings/' + $scope.delete_member_booking_id,
    };
    laravelAPI.delete(api3.url).$promise.then(function(res) {});
  };
});
`;

const CERT_EDIT_CTRL = `angular.module('app').controller('recordEditCtrl2', function($scope, $rootScope, Upload) {
  $scope.upload = function(file, index) {
    if (file) {
      file.upload = Upload.upload({
        url: $rootScope.config.BASE_API_URL + '/v1/import/certificates',
        headers: { token: 'x' },
        data: { file: file }
      });
      file.upload.then(function(response) {});
    }
  };
  $scope.oldDelete = function(id) {
    $http.delete('/v1/bookings/' + id).then(function(res) {});
  };
});
`;

const NEWS_LISTS_CTRL = `angular.module('app').controller('newsListsCtrl', function($scope, laravelAPI) {
  $scope.load = function(page) {
    laravelAPI.get('/v1/news', { page: page }).$promise.then(function(res) {});
  };
});
`;

const INVENTORY = [
  { app_id: 'api', method: 'GET', path: '/v1/import/certificates' },
  { app_id: 'api', method: 'POST', path: '/v1/import/certificates' },
  { app_id: 'service', method: 'ANY', path: '/User/getUserByUserId' },
];

function buildFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'spa-fx-'));
  const wr = (p, c) => {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), c);
  };
  wr('frontend/app/components/home/homeCtrl.js', HOME_CTRL);
  wr('frontend/app/components/news/newsListsCtrl.js', NEWS_LISTS_CTRL);
  wr('admin/app/components/event/EventViewCtrl.js', EVENT_VIEW_CTRL);
  wr('admin/app/components/certificate/recordEditCtrl2.js', CERT_EDIT_CTRL);
  return root;
}

test('สกัด factory call site ทั้ง backendAPI และ laravelAPI พร้อม file/line/method', () => {
  const root = buildFixtureRepo();
  try {
    const { spa_callers } = extractSpaCallers(root, INVENTORY);
    const news = spa_callers.filter((c) => c.path_template === '/v1/news');
    assert.equal(news.length, 2, '/v1/news มี 2 call sites (homeCtrl + newsListsCtrl)');
    assert.ok(news.every((c) => c.kind === 'factory' && c.factory === 'laravelAPI' && c.method === 'GET'));
    assert.ok(news.some((c) => c.file === 'frontend/app/components/home/homeCtrl.js' && c.line === 4));
    assert.ok(news.some((c) => c.file === 'frontend/app/components/news/newsListsCtrl.js' && c.line === 3));

    const stats = spa_callers.find((c) => c.path_template === '/v1/stats/home');
    assert.equal(stats.method, 'GET');

    const backend = spa_callers.find((c) => c.path_template === '/User/getUserByUserId');
    assert.ok(backend, 'var config = { url: ... } ต้อง resolve ผ่าน identifier ได้');
    assert.equal(backend.factory, 'backendAPI');
    assert.equal(backend.line, 11);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Upload.upload + BASE_API_URL concat: path ตัด base ออกเหลือ /v1/import/certificates', () => {
  const root = buildFixtureRepo();
  try {
    const { spa_callers } = extractSpaCallers(root, INVENTORY);
    const up = spa_callers.find((c) => c.factory === 'Upload.upload');
    assert.ok(up, 'Upload.upload({url: ...}) ข้ามหลายบรรทัดต้องถูกจับ');
    assert.equal(up.kind, 'direct');
    assert.equal(up.method, 'POST');
    assert.equal(up.path_template, '/v1/import/certificates');
    assert.equal(up.file, 'admin/app/components/certificate/recordEditCtrl2.js');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('$http.delete + concat ตัวแปร → dynamic template /v1/bookings/<id>', () => {
  const root = buildFixtureRepo();
  try {
    const { spa_callers } = extractSpaCallers(root, INVENTORY);
    const dyn = spa_callers.filter((c) => c.dynamic);
    const bookings = dyn.find((c) => c.path_template === '/v1/bookings/<id>' && c.factory === 'laravelAPI');
    assert.ok(bookings, 'laravelAPI.delete(api3.url) ที่ url = concat ต้องได้ /v1/bookings/<id>');
    assert.equal(bookings.method, 'DELETE');
    const httpDyn = dyn.find((c) => c.factory === '$http');
    assert.ok(httpDyn, '$http.delete("/v1/bookings/" + id) ต้องจับได้');
    assert.equal(httpDyn.path_template, '/v1/bookings/<id>');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('internal/external แยกด้วย path เทียบ inventory — ไม่ใช่ชื่อ factory (มติ 22)', () => {
  const root = buildFixtureRepo();
  try {
    const { spa_callers, observed_external } = extractSpaCallers(root, INVENTORY);

    // Upload.upload ไม่ผ่าน laravelAPI แต่ path ตรง inventory ของ api → internal (กรณี recordEditCtrl2)
    const up = spa_callers.find((c) => c.factory === 'Upload.upload');
    assert.equal(up.classification, 'internal');
    assert.equal(up.target_app_id, 'api');

    // backendAPI → /User/getUserByUserId ตรง inventory ของ service → internal
    const backend = spa_callers.find((c) => c.factory === 'backendAPI');
    assert.equal(backend.classification, 'internal');
    assert.equal(backend.target_app_id, 'service');

    // laravelAPI → /v1/news ไม่มีใน inventory → external
    const news = spa_callers.find((c) => c.path_template === '/v1/news');
    assert.equal(news.classification, 'external');

    // observed_external: 5 path จาก 6 call sites ตามแผนข้อ 22
    const extPaths = observed_external.map((o) => o.path).sort();
    assert.deepEqual(extPaths, ['/v1/bookings', '/v1/bookings/<id>', '/v1/bookings/transfer', '/v1/news', '/v1/stats/home']);
    const newsExt = observed_external.find((o) => o.path === '/v1/news');
    assert.equal(newsExt.callers.length, 2);
    assert.ok(observed_external.every((o) => o.destination === 'unresolved'), 'ปลายทาง external ต้องเป็น unresolved เท่านั้น — ห้ามเดา');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('classify: template <id> เทียบ route {param} ตรงกัน; case-insensitive fallback ของ CI3/PHP', () => {
  assert.ok(templateMatchesPath('/v1/bookings/<id>', '/v1/bookings/{booking}'));
  assert.ok(!templateMatchesPath('/v1/bookings/<id>', '/v1/bookings'));
  assert.ok(!templateMatchesPath('/v1/news', '/v1/news/x'));
  assert.equal(templateMatchesPath('/user/checkLogInAdmin', '/User/checkLogInAdmin'), false, 'exact ต้อง case-sensitive ก่อน');
  const cls = classify('/user/checkLogInAdmin', [{ app_id: 'service', method: 'ANY', path: '/User/checkLogInAdmin' }]);
  assert.equal(cls.classification, 'internal', 'fallback case-insensitive (PHP method + CI3 ucfirst)');
  assert.ok(cls.case_insensitive_match);
  assert.equal(classify('/v1/news', INVENTORY).classification, 'external');
  assert.equal(classify(null, INVENTORY).classification, 'unresolved');
});

test('comment ที่มี pattern ปลอมไม่ถูกนับ', () => {
  const root = mkdtempSync(join(tmpdir(), 'spa-fx-'));
  try {
    mkdirSync(join(root, 'frontend/app'), { recursive: true });
    writeFileSync(
      join(root, 'frontend/app/a.js'),
      '// laravelAPI.get("/v1/from-comment")\n/* backendAPI.post("/x") */\nfunction noop() {}\n',
    );
    const { spa_callers } = extractSpaCallers(root, INVENTORY);
    assert.equal(spa_callers.filter((c) => c.file === 'frontend/app/a.js').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
