// extract-ci3.mjs — fixture กับดักจริงของ repo (แผนข้อ 18):
//   8 controller ประกาศ method ไม่มี 'public' (grep 'public function' ตก), private ตัดออก,
//   default_controller/remap จาก routes.php, index-elision alias
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractCi3, parseController, parseRoutesConfig } from '../../plugins/tmux-teams/skills/api-contract/lib/extract-ci3.mjs';
import { extractAll } from '../../plugins/tmux-teams/skills/api-contract/scripts/extract.mjs';

const ROUTES_PHP = `<?php
defined('BASEPATH') OR exit('No direct script access allowed');

$route['default_controller'] = 'welcome';
$route['internal/api/member/authenticate'] = 'InternalMemberAuth/authenticate';
$route['404_override'] = '';
$route['translate_uri_dashes'] = FALSE;
`;

// Welcome.php มิเรอร์ repo จริง: public function index อยู่บรรทัด 22
const WELCOME_PHP = `<?php
defined('BASEPATH') OR exit('No direct script access allowed');

class Welcome extends CI_Controller {

	/**
	 * Index Page for this controller.
	 *
	 * Maps to the following URL
	 * 		http://example.com/index.php/welcome
	 *	- or -
	 *		http://example.com/index.php/welcome/index
	 *	- or -
	 * Since this controller is set as the default controller in
	 * config/routes.php, it's displayed at http://example.com/
	 *
	 * So any other public methods not prefixed with an underscore will
	 * map to /index.php/welcome/<method_name>
	 * @see https://codeigniter.com/user_guide/general/urls.html
	 */

	public function index()
	{
		$this->load->database();
		$data = [
			"db" => $this->db->database,
		];

		$this->load->view('welcome_message', $data);
	}

}
`;

// News.php แบบ repo จริง: method ไม่มี modifier เลย (กับดัก — grep 'public function' ตก)
const NEWS_PHP = `<?php defined('BASEPATH') OR exit('No direct script access allowed');

class News extends CI_Controller
{
    function __construct()
    {
        parent::__construct();
        \$this->load->library('Master_Libary');
        \$this->load->model('Master_model_new');
        \$this->load->helper('url');
    }

    function getNewsById()
    {
        \$obj = \$this->master_libary->decodeJson('php://input');
    }

    private function secretHelper()
    {
        // private ต้องไม่กลายเป็น route
    }

    function _internalPrefixed()
    {
        // _ นำหน้า = ไม่ใช่ route ตาม convention ของ CI3
    }
}
`;

// User.php แบบมี public + private + no-mod ผสม
const USER_PHP = `<?php
defined('BASEPATH') OR exit('No direct script access allowed');

class User extends CI_Controller
{
    public function __construct()
    {
        parent::__construct();
        \$this->load->model('User_model');
    }

    public function getUserByUserId()
    {
        return 'ok';
    }

    private function hashPassword()
    {
        return 'secret';
    }

    function checkLoginUser()
    {
        return 'ok-nomod';
    }
}
`;

const INTERNAL_AUTH_PHP = `<?php
defined('BASEPATH') OR exit('No direct script access allowed');

class InternalMemberAuth extends CI_Controller
{
    private \$legacyAuth;

    public function __construct()
    {
        parent::__construct();
        \$this->load->config('legacy_member_auth');
        \$this->load->library('LegacyMemberAuth');
    }

    public function authenticate()
    {
        return 'ok';
    }
}
`;

const MASTER_LIBARY_PHP = `<?php
class Master_Libary {
}
`;

const MASTER_MODEL_PHP = `<?php
class Master_model_new extends CI_Model {
}
`;

function buildFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ci3-fx-'));
  const mk = (p) => mkdirSync(join(root, p), { recursive: true });
  const wr = (p, c) => writeFileSync(join(root, p), c);
  mk('service/application/config');
  mk('service/application/controllers');
  mk('service/application/models');
  mk('service/application/libraries');
  mk('service/system/helpers');
  wr('service/application/config/routes.php', ROUTES_PHP);
  wr('service/application/controllers/Welcome.php', WELCOME_PHP);
  wr('service/application/controllers/News.php', NEWS_PHP);
  wr('service/application/controllers/User.php', USER_PHP);
  wr('service/application/controllers/InternalMemberAuth.php', INTERNAL_AUTH_PHP);
  wr('service/application/models/Master_model_new.php', MASTER_MODEL_PHP);
  wr('service/application/libraries/Master_Libary.php', MASTER_LIBARY_PHP);
  wr('service/system/helpers/url_helper.php', '<?php // core helper\n');
  return root;
}

test('visibility-aware: no-modifier method กลายเป็น route — private/protected/_-prefix/__construct ไม่ใช่ route', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractCi3(root, 'service');
    const paths = routes.map((r) => r.endpoint);
    assert.ok(paths.includes('ANY /News/getNewsById'), 'no-modifier method ต้องเป็น route (กับดัก repo จริง)');
    assert.ok(paths.includes('ANY /User/getUserByUserId'));
    assert.ok(paths.includes('ANY /User/checkLoginUser'));
    assert.ok(!paths.some((p) => p.includes('secretHelper')), 'private method ห้ามเป็น route');
    assert.ok(!paths.some((p) => p.includes('_internalPrefixed')), '_-prefix ห้ามเป็น route');
    assert.ok(!paths.some((p) => p.includes('__construct')));
    assert.ok(!paths.some((p) => p.includes('hashPassword')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('สถิติ visibility ตรงตามที่นับจริงของวิธีเดียวกับ repo (public + nomod = routable, private ตัด)', () => {
  const root = buildFixtureRepo();
  try {
    const { stats, routes } = extractCi3(root, 'service');
    // fixture: routable methods = Welcome::index + News::getNewsById + User::getUserByUserId + User::checkLoginUser + InternalMemberAuth::authenticate = 5
    assert.equal(stats.routable, 5);
    assert.equal(stats.excluded_private, 2, 'private: News::secretHelper + User::hashPassword');
    assert.equal(stats.excluded_underscore, 1, 'News::_internalPrefixed');
    // route จาก method 5 ตัว + alias /Welcome + ANY / + remap = 8
    assert.equal(routes.length, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('default_controller → ANY / ชี้ Welcome::index, declarations=routes.php:5, implicit_from ชี้ /Welcome/index', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractCi3(root, 'service');
    const d = routes.find((r) => r.endpoint === 'ANY /');
    assert.ok(d);
    assert.deepEqual(d.declarations, [{ file: 'service/application/config/routes.php', line: 4 }]);
    assert.equal(d.handler.kind, 'convention');
    assert.equal(d.handler.symbol, 'Welcome::index');
    assert.equal(d.handler.file, 'service/application/controllers/Welcome.php');
    assert.equal(d.handler.line, 22, 'line ของ public function index จริงตาม repo');
    assert.equal(d.implicit_from, 'ANY /Welcome/index');
    assert.ok(d.aliases.some((a) => a.kind === 'default_controller_alias' && a.path === '/Welcome'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('remap → ANY /internal/api/member/authenticate declarations=routes.php:6, handler convention ไม่มี namespace', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractCi3(root, 'service');
    const r = routes.find((x) => x.endpoint === 'ANY /internal/api/member/authenticate');
    assert.ok(r, 'remap entry ต้องกลายเป็น route');
    assert.deepEqual(r.declarations, [{ file: 'service/application/config/routes.php', line: 5 }]);
    assert.equal(r.handler.kind, 'convention');
    assert.equal(r.handler.symbol, 'InternalMemberAuth::authenticate');
    assert.ok(!r.handler.symbol.includes('\\'), 'convention symbol ต้องเป็น <Controller>::<method> เท่านั้น');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('index elision: ANY /Welcome เป็น alias ที่ implicit_from ชี้ ANY /Welcome/index', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractCi3(root, 'service');
    const alias = routes.find((r) => r.endpoint === 'ANY /Welcome');
    assert.ok(alias);
    assert.equal(alias.implicit_from, 'ANY /Welcome/index');
    const main = routes.find((r) => r.endpoint === 'ANY /Welcome/index');
    assert.ok(main.aliases.some((a) => a.path === '/Welcome' && a.kind === 'index_elision'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('load dependency: model/library ของ News ตามไปไฟล์จริง, helper url เจอที่ system/helpers, missing เป็น unresolved ไม่หาย', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractCi3(root, 'service');
    const news = routes.find((r) => r.endpoint === 'ANY /News/getNewsById');
    assert.ok(news.files.includes('service/application/models/Master_model_new.php'));
    assert.ok(news.files.includes('service/application/libraries/Master_Libary.php'));
    assert.ok(news.files.includes('service/system/helpers/url_helper.php'), 'CI3 core helper อยู่ system/helpers');
    assert.equal(news.state, 'resolved_static');

    // ถ้า model หาย → unresolved พร้อม reason ไม่ใช่หายเงียบ
    rmSync(join(root, 'service/application/models/Master_model_new.php'));
    const again = extractCi3(root, 'service');
    const news2 = again.routes.find((r) => r.endpoint === 'ANY /News/getNewsById');
    assert.equal(news2.state, 'unresolved');
    assert.ok(news2.reasons.some((x) => x.code === 'dependency_missing' && x.location.includes('News.php')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('InternalMemberAuth: config/library ของ constructor ตกไป route ทุกตัวของ controller นั้น (union constructor+method)', () => {
  const root = buildFixtureRepo();
  try {
    writeFileSync(join(root, 'service/application/config/legacy_member_auth.php'), '<?php\n');
    writeFileSync(join(root, 'service/application/libraries/LegacyMemberAuth.php'), '<?php\n');
    const { routes } = extractCi3(root, 'service');
    const auth = routes.find((r) => r.endpoint === 'ANY /internal/api/member/authenticate');
    assert.ok(auth.files.includes('service/application/libraries/LegacyMemberAuth.php'));
    assert.ok(auth.files.includes('service/application/config/legacy_member_auth.php'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseController แยก visibility ได้ถูกและทน comment/string ที่มีคำว่า function', () => {
  const root = buildFixtureRepo();
  try {
    const parsed = parseController(join(root, 'service/application/controllers/News.php'));
    const names = parsed.methods.map((m) => m.name);
    assert.deepEqual(names.sort(), ['__construct', '_internalPrefixed', 'getNewsById', 'secretHelper']);
    const getNews = parsed.methods.find((m) => m.name === 'getNewsById');
    assert.equal(getNews.visibility, 'nomod');
    const secret = parsed.methods.find((m) => m.name === 'secretHelper');
    assert.equal(secret.visibility, 'private');

    // string ที่มี 'function fake(' ต้องไม่กลายเป็น method
    const tricky = join(root, 'service/application/controllers/Tricky.php');
    writeFileSync(tricky, `<?php\nclass Tricky extends CI_Controller {\n    public function real() {\n        $s = 'function fakeCall(';\n        return $s;\n    }\n}\n`);
    const tp = parseController(tricky);
    assert.deepEqual(tp.methods.map((m) => m.name), ['real']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseRoutesConfig: reserved keys ไม่สร้าง route; wildcard → unsupported มองเห็นได้', () => {
  const root = buildFixtureRepo();
  try {
    const path = join(root, 'service/application/config/routes.php');
    writeFileSync(path, `<?php\n$route['default_controller'] = 'welcome';\n$route['404_override'] = '';\n$route['translate_uri_dashes'] = FALSE;\n$route['news/(:any)'] = 'News/getNewsById';\n`);
    const facts = parseRoutesConfig(path, 'service/application/config/routes.php');
    assert.equal(facts.default_controller, 'welcome');
    assert.equal(facts.remaps.length, 0, 'reserved ไม่นับเป็น remap');
    assert.equal(facts.unsupported.length, 1);
    assert.match(facts.unsupported[0].detail, /wildcard|regex/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('default_controller ตัวพิมพ์ต่างจากชื่อ class (welcome vs Welcome) resolve ได้เหมือน CI3 ucfirst', () => {
  const root = buildFixtureRepo();
  try {
    const { routes } = extractCi3(root, 'service');
    const d = routes.find((r) => r.endpoint === 'ANY /');
    assert.equal(d.handler.symbol, 'Welcome::index');
    assert.equal(d.implicit_from, 'ANY /Welcome/index', 'ชี้ด้วยชื่อ class จริง ไม่ใช่ welcome');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('public static method (ไม่ขึ้นต้นด้วย _) เป็น route ใน CI3 แต่ private/_-prefix ยังถูกตัด, และ require_once __DIR__/APPPATH ถูกติดตามใน files', () => {
  const root = buildFixtureRepo();
  try {
    writeFileSync(join(root, 'service/application/libraries/Qr_verification.php'), '<?php\nclass Qr_verification {}\n');
    writeFileSync(join(root, 'service/application/controllers/Verify.php'), `<?php
class Verify extends CI_Controller {
    public function __construct() {
        parent::__construct();
        require_once APPPATH . 'libraries/Qr_verification.php';
    }
    public static function helperStatic($x) {
        return $x;
    }
    private static function secretStatic() {
        return 1;
    }
    public static function _internalStatic() {
        return 2;
    }
    public function qrpage() {
        return $this->renderHelper();
    }
    private function renderHelper() {
        $this->load->view('verify_page');
    }
}
`);
    mkdirSync(join(root, 'service/application/views'), { recursive: true });
    writeFileSync(join(root, 'service/application/views/verify_page.php'), '<html></html>\n');
    const { routes } = extractCi3(root, 'service');
    const endpoints = routes.map((r) => r.endpoint);
    assert.ok(endpoints.includes('ANY /Verify/helperStatic'), 'public static ที่ไม่ขึ้นต้น _ ผ่าน method_exists/is_callable ของ CI3');
    assert.ok(!endpoints.some((e) => e.includes('secretStatic')), 'private static ต้องไม่เป็น route');
    assert.ok(!endpoints.some((e) => e.includes('_internalStatic')), 'public static _-prefix ต้องไม่เป็น route');
    const qr = routes.find((r) => r.endpoint === 'ANY /Verify/qrpage');
    assert.ok(qr);
    assert.ok(qr.files.includes('service/application/libraries/Qr_verification.php'), 'require_once APPPATH ต้องอยู่ใน files');
    assert.ok(qr.files.includes('service/application/views/verify_page.php'), 'view ที่เรียกผ่าน helper ต้องอยู่ใน files');

    // __DIR__ . '/../libraries/...' และ helper 2 hop
    writeFileSync(join(root, 'service/application/libraries/Upload_access.php'), '<?php\nclass Upload_access {}\n');
    writeFileSync(join(root, 'service/application/controllers/Picture.php'), `<?php
class Picture extends CI_Controller {
    function deletePicture() {
        return $this->mediaUploadBases();
    }
    private function mediaUploadBases() {
        return $this->uploadAccess();
    }
    private function uploadAccess() {
        require_once __DIR__ . '/../libraries/Upload_access.php';
    }
}
`);
    const withPic = extractCi3(root, 'service');
    const delPic = withPic.routes.find((r) => r.endpoint === 'ANY /Picture/deletePicture');
    assert.ok(delPic);
    assert.ok(delPic.files.includes('service/application/libraries/Upload_access.php'), 'require_once __DIR__/../libraries via helper chain ต้องอยู่ใน files');

    // extractAll ต้องไม่ทิ้ง problems ของ CI3 (เช่น unsupported route syntax ใน routes.php)
    writeFileSync(join(root, 'service/application/config/routes.php'), `<?php\n$route['api/(:any)'] = 'bad/route/deep';\n`);
    const fullExtract = extractAll(root);
    const svcApp = fullExtract.apps.find((a) => a.app_id === 'service');
    assert.ok(svcApp);
    assert.ok(Array.isArray(svcApp.problems) && svcApp.problems.length > 0, 'extractAll ต้องคง CI3 problems ไว้');
    assert.ok(Array.isArray(svcApp.unresolved_registrations) && svcApp.unresolved_registrations.length > 0, 'extractAll ต้องส่ง CI3 problems เข้า unresolved_registrations');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
