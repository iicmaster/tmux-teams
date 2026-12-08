// extract-laravel.mjs — fixture มิเรอร์ web.php/api.php/Kernel/Provider/controllers/tests ปัจจุบัน
// (ยืนยันจากไฟล์จริง: web.php:16,20,22-27 · api.php:16 · Kernel.php:16-22,29-44,53-66 (comment AuthenticateSession ถูกตัด) ·
//  CertificateController csvImport:15/show:97 · CertificateImportAuthTest 2 tests ยิง /v1/import/certificates)
// ห้าม assert ตัวเลข call-site กลางคันของ repo จริง — ทุก assertion อยู่บน fixture (แผนข้อ 27)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractLaravel, deriveTestBindings, scanHandlerDependencies } from '../../plugins/tmux-teams/skills/api-contract/lib/extract-laravel.mjs';

// มิเรอร์ api/routes/web.php จริง (docblock กินบรรทัด 5-14 ทำให้ Route::get อยู่ line 16,
// certificates line 20, prefix v1 line 22, GET/POST import line 24/25) + redirect เพิ่มท้ายเพื่อทดสอบ unsupported
const WEB_PHP = `<?php

use App\\Http\\Controllers\\CertificateController;

/*
|--------------------------------------------------------------------------
| Web Routes
|--------------------------------------------------------------------------
|
| Here is where you may register web routes for your application. These
| routes are loaded by the RouteServiceProvider within a group which
| contains the "web" middleware group. Now create something great!
|
 */

Route::get('/', function () {
    return view('welcome');
});

Route::get('/certificates/{number}', [CertificateController::class, 'show'])->middleware('auth.token');

Route::prefix('v1')->group(function () {
    Route::prefix('import')->middleware('legacy.admin:0,1')->group(function () {
        Route::get('/certificates', [CertificateController::class, 'csvImport']);
        Route::post('/certificates', [CertificateController::class, 'csvImport']);
    });
});

// unsupported เพื่อพิสูจน์ว่า route ใหม่/ที่ไม่รองรับกลายเป็น unresolved ที่มองเห็น ไม่หาย
Route::redirect('/old', '/new');
`;

// มิเรอร์ api/routes/api.php จริง (Route::middleware('auth:api')->get อยู่ line 16)
const API_PHP = `<?php

use Illuminate\\Http\\Request;

/*
|--------------------------------------------------------------------------
| API Routes
|--------------------------------------------------------------------------
|
| Here is where you may register API routes for your application. These
| routes are loaded by the RouteServiceProvider within a group which
| is assigned the "api" middleware group. Enjoy building your API!
|
 */

Route::middleware('auth:api')->get('/user', function (Request $request) {
    return $request->user();
});
`;

const KERNEL_PHP = `<?php

namespace App\\Http;

use Illuminate\\Foundation\\Http\\Kernel as HttpKernel;

class Kernel extends HttpKernel
{
    protected $middleware = [
        \\App\\Http\\Middleware\\TrustProxies::class,
        \\App\\Http\\Middleware\\CheckForMaintenanceMode::class,
        \\Illuminate\\Foundation\\Http\\Middleware\\ValidatePostSize::class,
        \\App\\Http\\Middleware\\TrimStrings::class,
        \\Illuminate\\Foundation\\Http\\Middleware\\ConvertEmptyStringsToNull::class,
    ];

    protected $middlewareGroups = [
        'web' => [
            \\App\\Http\\Middleware\\EncryptCookies::class,
            \\Illuminate\\Cookie\\Middleware\\AddQueuedCookiesToResponse::class,
            \\Illuminate\\Session\\Middleware\\StartSession::class,
            // \\Illuminate\\Session\\Middleware\\AuthenticateSession::class,
            \\Illuminate\\View\\Middleware\\ShareErrorsFromSession::class,
            \\App\\Http\\Middleware\\VerifyCsrfToken::class,
            \\Illuminate\\Routing\\Middleware\\SubstituteBindings::class,
        ],

        'api' => [
            'throttle:60,1',
            'bindings',
        ],
    ];

    protected $routeMiddleware = [
        'auth' => \\App\\Http\\Middleware\\Authenticate::class,
        'auth.basic' => \\Illuminate\\Auth\\Middleware\\AuthenticateWithBasicAuth::class,
        'bindings' => \\Illuminate\\Routing\\Middleware\\SubstituteBindings::class,
        'throttle' => \\Illuminate\\Routing\\Middleware\\ThrottleRequests::class,
        'auth.token' => \\App\\Http\\Middleware\\AuthenticateToken::class,
        'legacy.admin' => \\App\\Http\\Middleware\\AuthenticateLegacyAdminToken::class,
    ];

    protected $middlewarePriority = [
        \\Illuminate\\Session\\Middleware\\StartSession::class,
        \\Illuminate\\Routing\\Middleware\\SubstituteBindings::class,
        \\App\\Http\\Middleware\\Authenticate::class,
    ];
}
`;

const PROVIDER_PHP = `<?php

namespace App\\Providers;

use Illuminate\\Support\\Facades\\Route;
use Illuminate\\Foundation\\Support\\Providers\\RouteServiceProvider as ServiceProvider;

class RouteServiceProvider extends ServiceProvider
{
    protected $namespace = 'App\\\\Http\\\\Controllers';

    protected function mapWebRoutes()
    {
        Route::middleware('web')
             ->namespace($this->namespace)
             ->group(base_path('routes/web.php'));
    }

    protected function mapApiRoutes()
    {
        Route::prefix('api')
             ->middleware('api')
             ->namespace($this->namespace)
             ->group(base_path('routes/api.php'));
    }
}
`;

function controllerPhp() {
  // มิเรอร์ตำแหน่งของ api/app/Http/Controllers/CertificateController.php จริง:
  // csvImport อยู่บรรทัด 15, show อยู่บรรทัด 97 + body จริงที่มี Artisan::call / Certificate::
  const lines = [
    '<?php', // 1
    '', // 2
    'namespace App\\Http\\Controllers;', // 3
    '', // 4
    'use App\\Models\\Certificate;', // 5
    'use Artisan;', // 6
    'use Illuminate\\Http\\Request;', // 7
    '/**', // 8
    ' * Certificate import.', // 9
    ' */', // 10
    '', // 11
    '// padding', // 12
    '// padding', // 13
    '// padding', // 14
    '    public function csvImport(Request $request)', // 15
    '    {', // 16
    "        Artisan::call('import:cert', ['file' => 'imports/x.csv']);", // 17
    "        // อย่านับ call ใน comment: Artisan::call('ghost:cmd', [])", // 18
    "        $stats = session('import_stats');", // 19
    '        return response()->json($stats ?? []);', // 20
    '    }', // 21
  ];
  while (lines.length < 96) lines.push('    // padding');
  lines.push('    public function show(Request $request, $number)'); // 97
  lines.push('    {');
  lines.push("        $cer = Certificate::where('cert_records.cer_number', $number)->first();");
  lines.push('        return response()->json($cer);');
  lines.push('    }');
  return lines.join('\n');
}

// มิเรอร์ api/app/Console/Commands/Import.php จริง: signature ขึ้นบรรทัดใหม่หลังชื่อ command
const IMPORT_CMD_PHP = `<?php

namespace App\\Console\\Commands;

use App\\Console\\Commands\\Base;
use App\\Models\\UserCert;

class Import extends Base
{
    protected $signature = 'import:cert
                            {file : file name.}
                            {--stats : display failed records.}';

    protected $description = 'Create or Update certificate data from CSV/Excel file';

    public function handle()
    {
        return 0;
    }
}
`;

const BASE_CMD_PHP = `<?php

namespace App\\Console\\Commands;

class Base
{
    protected $signature = 'base';
}
`;

// command ใน subdirectory — พิสูจน์ว่าสแกน Console/Commands แบบ recursive (แต่ไม่ถูกเรียก ต้องไม่เข้า chain)
const JARVIS_CMD_PHP = `<?php

namespace App\\Console\\Commands\\Jarvis;

class SyncCert
{
    protected $signature = 'jarvis:sync-cert';
}
`;

const CERT_MODEL_PHP = `<?php

namespace App\\Models;

use Illuminate\\Database\\Eloquent\\Model;

class Certificate extends Model
{
    protected $table = 'cert_records';
}
`;

const COMPOSER_JSON = JSON.stringify({
  require: { 'php': '^7.2', 'laravel/framework': '^6.2' },
  'require-dev': { 'phpunit/phpunit': '^8.0' },
  autoload: { 'psr-4': { 'App\\': 'app/' } },
}, null, 4);

const COMPOSER_LOCK = JSON.stringify({
  packages: [{ name: 'laravel/framework', version: 'v6.20.12' }],
  'packages-dev': [{ name: 'phpunit/phpunit', version: '8.5.14' }],
});

const CERT_IMPORT_TEST = `<?php

namespace Tests\\Feature;

use Tests\\TestCase;
use Illuminate\\Foundation\\Http\\Middleware\\VerifyCsrfToken;

class CertificateImportAuthTest extends TestCase
{
    public function testImportRejectsMissingLegacyAdminToken()
    {
        $this->withoutMiddleware(VerifyCsrfToken::class);

        $response = $this->post('/v1/import/certificates');

        $response->assertStatus(401);
    }

    public function testImportRejectsMalformedLegacyAdminTokenBeforeDatabaseLookup()
    {
        $this->withoutMiddleware(VerifyCsrfToken::class);

        $response = $this->withHeader('token', 'not-a-legacy-token')
            ->post('/v1/import/certificates');

        $response->assertStatus(401);
    }
}
`;

const EXAMPLE_TEST = `<?php

namespace Tests\\Feature;

use Tests\\TestCase;

class ExampleTest extends TestCase
{
    public function testBasicTest()
    {
        $response = $this->get('/');

        $response->assertStatus(200);
    }
}
`;

const UNIT_EXAMPLE = `<?php

namespace Tests\\Unit;

use Tests\\TestCase;

class ExampleTest extends TestCase
{
    public function testBasicTest()
    {
        $this->assertTrue(true); // Unit assertion ไม่เป็น coverage ของ endpoint
    }
}
`;

const TEST_CASE_PHP = `<?php

namespace Tests;

use Illuminate\\Foundation\\Testing\\TestCase as BaseTestCase;

abstract class TestCase extends BaseTestCase
{
    use CreatesApplication;
}
`;

const PHPUNIT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<phpunit bootstrap="vendor/autoload.php">
    <testsuites>
        <testsuite name="Unit"><directory suffix="Test.php">./tests/Unit</directory></testsuite>
        <testsuite name="Feature"><directory suffix="Test.php">./tests/Feature</directory></testsuite>
    </testsuites>
</phpunit>
`;

function buildFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'laravel-fx-'));
  const mk = (p) => mkdirSync(join(root, p), { recursive: true });
  const wr = (p, content) => writeFileSync(join(root, p), content);
  mk('api/routes');
  mk('api/app/Http/Controllers');
  mk('api/app/Http/Middleware');
  mk('api/app/Providers');
  mk('api/app/Console/Commands/Jarvis');
  mk('api/app/Models');
  mk('api/tests/Feature');
  mk('api/tests/Unit');
  wr('api/routes/web.php', WEB_PHP);
  wr('api/routes/api.php', API_PHP);
  wr('api/app/Http/Kernel.php', KERNEL_PHP);
  wr('api/app/Providers/RouteServiceProvider.php', PROVIDER_PHP);
  wr('api/app/Http/Controllers/CertificateController.php', controllerPhp());
  wr('api/app/Console/Commands/Import.php', IMPORT_CMD_PHP);
  wr('api/app/Console/Commands/Base.php', BASE_CMD_PHP);
  wr('api/app/Console/Commands/Jarvis/SyncCert.php', JARVIS_CMD_PHP);
  wr('api/app/Models/Certificate.php', CERT_MODEL_PHP);
  wr('api/composer.json', COMPOSER_JSON);
  wr('api/composer.lock', COMPOSER_LOCK);
  wr('api/tests/Feature/CertificateImportAuthTest.php', CERT_IMPORT_TEST);
  wr('api/tests/Feature/ExampleTest.php', EXAMPLE_TEST);
  wr('api/tests/Unit/ExampleTest.php', UNIT_EXAMPLE);
  wr('api/tests/TestCase.php', TEST_CASE_PHP);
  wr('api/phpunit.xml', PHPUNIT_XML);
  return root;
}

test('inventory ได้ 9 METHOD+path จาก 5 declarations (รวม HEAD×4 จาก Laravel Router)', () => {
  const root = buildFixtureRepo();
  try {
    const result = extractLaravel(root, 'api');
    const endpoints = result.routes.map((r) => r.endpoint).sort();
    assert.deepEqual(endpoints, [
      'GET /', 'GET /api/user', 'GET /certificates/{number}', 'GET /v1/import/certificates',
      'HEAD /', 'HEAD /api/user', 'HEAD /certificates/{number}', 'HEAD /v1/import/certificates',
      'POST /v1/import/certificates',
    ]);
    const declSites = new Set(result.routes.filter((r) => !r.endpoint.startsWith('HEAD')).map((r) => `${r.declarations[0].file}:${r.declarations[0].line}`));
    assert.equal(declSites.size, 5, '5 verb declarations');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('closure resolve ตาม file/line (web.php:16, api.php:16) ไม่ใช่ unresolved', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractLaravel(root, 'api');
    const g0 = routes.find((r) => r.endpoint === 'GET /');
    assert.equal(g0.handler.kind, 'closure');
    assert.equal(g0.handler.file, 'api/routes/web.php');
    assert.equal(g0.handler.line, 16);
    const au = routes.find((r) => r.endpoint === 'GET /api/user');
    assert.equal(au.handler.kind, 'closure');
    assert.equal(au.handler.line, 16);
    assert.equal(au.handler.file, 'api/routes/api.php');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('controller handler resolve FQCN + บรรทัดจริงของ method (show:97, csvImport:15)', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractLaravel(root, 'api');
    const show = routes.find((r) => r.endpoint === 'GET /certificates/{number}');
    assert.equal(show.handler.kind, 'controller');
    assert.equal(show.handler.symbol, 'App\\Http\\Controllers\\CertificateController::show');
    assert.equal(show.handler.file, 'api/app/Http/Controllers/CertificateController.php');
    assert.equal(show.handler.line, 97);
    const imp = routes.find((r) => r.endpoint === 'POST /v1/import/certificates');
    assert.equal(imp.handler.symbol, 'App\\Http\\Controllers\\CertificateController::csvImport');
    assert.equal(imp.handler.line, 15);
    assert.equal(imp.declarations[0].file, 'api/routes/web.php');
    assert.equal(imp.declarations[0].line, 25, 'declaration ชี้บรรทัด Route::post จริง');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('middleware: declared ของแต่ละ route + expansion ผ่าน kernel (comment ถูกตัด, alias คง parameters)', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractLaravel(root, 'api');
    const by = (e) => routes.find((r) => r.endpoint === e);

    assert.deepEqual(by('GET /').middleware.declared, ['web']);
    assert.deepEqual(by('GET /certificates/{number}').middleware.declared, ['web', 'auth.token']);
    assert.deepEqual(by('POST /v1/import/certificates').middleware.declared, ['web', 'legacy.admin:0,1']);
    assert.deepEqual(by('GET /api/user').middleware.declared, ['api', 'auth:api']);

    const webExpanded = by('GET /').middleware.expanded;
    assert.equal(webExpanded.length, 6, 'AuthenticateSession ที่ถูก comment ต้องไม่ถูกนับ');
    assert.ok(!webExpanded.includes('Illuminate\\Session\\Middleware\\AuthenticateSession'));
    assert.ok(webExpanded.includes('App\\Http\\Middleware\\VerifyCsrfToken'));

    const impExpanded = by('POST /v1/import/certificates').middleware.expanded;
    assert.equal(impExpanded[impExpanded.length - 1], 'App\\Http\\Middleware\\AuthenticateLegacyAdminToken');

    const apiExpanded = by('GET /api/user').middleware.expanded;
    assert.deepEqual(apiExpanded, [
      'Illuminate\\Routing\\Middleware\\ThrottleRequests',
      'Illuminate\\Routing\\Middleware\\SubstituteBindings',
      'App\\Http\\Middleware\\Authenticate',
    ]);

    assert.equal(by('GET /').middleware.global.length, 5);
    assert.ok(by('GET /').middleware.priority.length >= 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HEAD: implicit_from ชี้ GET แต่ไม่สืบทอด test/approval', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractLaravel(root, 'api');
    const head = routes.find((r) => r.endpoint === 'HEAD /');
    assert.equal(head.implicit_from, 'GET /');
    assert.deepEqual(head.tests, []);
    assert.equal(head.test_binding, 'absent');
    const headImport = routes.find((r) => r.endpoint === 'HEAD /v1/import/certificates');
    assert.equal(headImport.implicit_from, 'GET /v1/import/certificates');
    assert.deepEqual(headImport.tests, [], 'HEAD ของ import ต้องไม่สืบทอด 2 tests จาก POST/GET');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('test binding จากไฟล์จริง: POST import = 2 tests, GET / = ExampleTest, อื่น = absent; Unit ไม่ผูก', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractLaravel(root, 'api');
    const by = (e) => routes.find((r) => r.endpoint === e);
    const post = by('POST /v1/import/certificates');
    assert.equal(post.test_binding, 'mapped');
    assert.deepEqual(post.tests.map((t) => t.id).sort(), [
      'Tests\\Feature\\CertificateImportAuthTest::testImportRejectsMalformedLegacyAdminTokenBeforeDatabaseLookup',
      'Tests\\Feature\\CertificateImportAuthTest::testImportRejectsMissingLegacyAdminToken',
    ], 'รวม test ที่ยิงผ่าน chain withHeader(...)->post()');
    assert.ok(post.tests.every((t) => t.file === 'api/tests/Feature/CertificateImportAuthTest.php'));

    const g0 = by('GET /');
    assert.deepEqual(g0.tests, [{ file: 'api/tests/Feature/ExampleTest.php', id: 'Tests\\Feature\\ExampleTest::testBasicTest' }]);

    assert.equal(by('GET /certificates/{number}').test_binding, 'absent');
    assert.equal(by('GET /v1/import/certificates').test_binding, 'absent', 'GET import ไม่มี test ยิง GET');
    assert.equal(by('GET /api/user').test_binding, 'absent');
    // test manifest รวม shared test config (มติ 23)
    assert.ok(g0.test_files.includes('api/tests/TestCase.php'), 'GET / ผูก test ต้องรวม TestCase ใน test_files');
    assert.ok(g0.test_files.includes('api/phpunit.xml'), 'phpunit.xml ต้องอยู่ใน test_files');
    assert.ok(post.test_files.includes('api/tests/TestCase.php'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unsupported registration (Route::redirect) → มองเห็นที่ระดับ app ไม่ทำ route อื่น unresolved ไม่หาย', () => {
  const root = buildFixtureRepo();
  try {
    const result = extractLaravel(root, 'api');
    assert.ok(result.routes.every((r) => r.state === 'resolved_static'), JSON.stringify(result.routes.filter((r) => r.state !== 'resolved_static').map((r) => r.reasons)));
    const redirect = (result.unresolved_registrations ?? []).find((x) => x.code === 'unsupported_registration');
    assert.ok(redirect, 'ต้องมี unresolved_registrations ระดับ app');
    assert.match(redirect.location, /api\/routes\/web\.php:\d+/);
    assert.match(redirect.detail, /Route::redirect/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime_check = not_run (มติ 20 — v1 static only)', () => {
  const root = buildFixtureRepo();
  try {
    const result = extractLaravel(root, 'api');
    assert.equal(result.runtime_check, 'not_run');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('deriveTestBindings: จับ chain ->post และไม่ผูก Unit assertion', () => {
  const root = buildFixtureRepo();
  try {
    const { bindings, shared } = deriveTestBindings(join(root, 'api'), root);
    const importPosts = bindings.filter((b) => b.path === '/v1/import/certificates');
    assert.equal(importPosts.length, 2);
    assert.ok(bindings.some((b) => b.path === '/' && b.method === 'GET' && b.id.includes('ExampleTest')));
    assert.ok(!bindings.some((b) => b.id.startsWith('Tests\\Unit\\')), 'Unit test ไม่ผูก endpoint');
    assert.ok(Array.isArray(shared));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- dependency chain จาก body ของ handler (มติ 21 FINAL + มติ digest ข้อ 1) ----

test('dependency chain: Artisan::call → ไฟล์ command, model ที่ body อ้าง → ไฟล์ model, comment/Illuminate ไม่นับ', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractLaravel(root, 'api');
    const by = (e) => routes.find((r) => r.endpoint === e);
    // มติ 21 FINAL: console command ที่ HTTP เรียกต้องอยู่ใน source dependency chain
    assert.deepEqual(by('POST /v1/import/certificates').files, ['api/app/Console/Commands/Import.php'],
      'csvImport เรียก Artisan::call(\'import:cert\') — Import.php ต้องอยู่ใน chain');
    assert.deepEqual(by('GET /v1/import/certificates').files, ['api/app/Console/Commands/Import.php']);
    // มติ digest ข้อ 1: model ที่ handler เรียก (Certificate::where ใน show)
    assert.deepEqual(by('GET /certificates/{number}').files, ['api/app/Models/Certificate.php']);
    assert.deepEqual(by('HEAD /certificates/{number}').files, ['api/app/Models/Certificate.php'],
      'HEAD สังเคราะห์จาก GET ด้วย handler เดียวกัน — chain เดียวกัน');
    // ไม่ใช่ dependency: closure ไม่อ้าง class ของ app / Request เป็นของ Illuminate
    assert.deepEqual(by('GET /').files, []);
    assert.deepEqual(by('GET /api/user').files, []);
    // command ที่ไม่ถูกเรียก (jarvis:sync-cert) ต้องไม่รั่วเข้า chain ของใคร
    assert.ok(routes.every((r) => !r.files.some((f) => f.includes('Jarvis'))));
    // Artisan::call('ghost:cmd') ใน comment ต้องไม่กลายเป็น reason (masked ก่อนสแกน)
    const post = by('POST /v1/import/certificates');
    assert.ok(post.reasons.every((r) => r.code !== 'artisan_command_not_found'));
    assert.equal(post.state, 'resolved_static');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scanHandlerDependencies: command ที่ไม่มีอยู่ → reason ไม่หายเงียบ; FQCN inline กับ use-map ก็จับได้', () => {
  const body = `{
    Artisan::queue('import:cert');
    Artisan::call('ghost:cmd', []);
    // Artisan::call('nope:cmd', []) — ใน comment ต้องไม่นับ
    $a = \\App\\Models\\UserCert::all();
    $b = new Certificate([]);
    return [$a, $b];
}`;
  const res = scanHandlerDependencies(
    body,
    new Map([['Certificate', 'App\\Models\\Certificate']]),
    [{ name: 'import:cert', rel: 'api/app/Console/Commands/Import.php' }],
    { 'App\\': 'app/' },
    'api',
  );
  assert.deepEqual(res.files.sort(), ['api/app/Console/Commands/Import.php', 'api/app/Models/Certificate.php', 'api/app/Models/UserCert.php'],
    'ได้ทั้ง command ที่รู้จัก, FQCN inline, และ use-map short ที่ถูก new');
  assert.equal(res.reasons.length, 1, 'มีแค่ ghost:cmd — nope:cmd ใน comment ต้องไม่ถูกนับ');
  assert.equal(res.reasons[0].code, 'artisan_command_not_found');
  assert.equal(res.reasons[0].location, 'ghost:cmd');
});
