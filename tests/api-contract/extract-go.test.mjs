// extract-go.mjs — fixture จำลองรูปจริงของ mcop-service-investment (RegisterRoutes + middleware + closure ใน main.go)
// บวกรูปที่ investment ไม่ใช้แต่ gin รองรับ: Group ซ้อน + Use + Any + Handle + catch-all + fail closed
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { extractGo, ginJoinPaths, ginPathToTemplate, maskGoComments } from '../../plugins/tmux-teams/skills/api-contract/lib/extract-go.mjs';
import { extractAll } from '../../plugins/tmux-teams/skills/api-contract/scripts/extract.mjs';
import { detectApps, loadRepoConfig } from '../../plugins/tmux-teams/skills/api-contract/lib/repo-config.mjs';
import { buildFrontmatter } from '../../plugins/tmux-teams/skills/api-contract/scripts/init.mjs';

const MOD_GO = `package bank

import "github.com/gin-gonic/gin"

func (m *Module) RegisterRoutes(r gin.IRouter) {
	// r.GET("/api/commented-out", m.Ctl.Nope)
	/* r.POST("/api/block-commented", m.Ctl.Nope) */
	r.GET("/api/bank-accounts", m.Ctl.ListBankAccounts)
	r.GET("/api/bank-accounts/:id", m.Ctl.GetBankAccount)
	r.POST("/api/bank-transactions/:id/approve-edit", employeeauth.RequireEmployee(m.auth, true), employeeauth.RequireRealmRole("a(b"), m.Ctl.ApproveEdit)
	r.DELETE("/api/missing", m.Ctl.NotDefined)
}

type Module struct {
	Ctl  *Controller
	auth any
}
`;

const CTL_GO = `package bank

import "github.com/gin-gonic/gin"

type Controller struct{}

func (ctl *Controller) ListBankAccounts(c *gin.Context) {}

func (ctl *Controller) GetBankAccount(c *gin.Context) {
	c.String(200, "r.GET(\\"/fake\\", x)")
}

func (ctl *Controller) ApproveEdit(c *gin.Context) {}
`;

const MAIN_GO = `package main

import "github.com/gin-gonic/gin"

func main() {
	ginEngine := gin.New()
	ginEngine.GET("/health", func(c *gin.Context) {
		c.JSON(200, gin.H{"status": "ok)"})
	})
	v1 := ginEngine.Group("/api/v1", authMW())
	v1.Use(auditMW)
	{
		admin := v1.Group("admin")
		admin.Use(adminOnly())
		admin.PATCH("/users/:userId", handlers.PatchUser)
		admin.Any("/echo", echo)
		admin.Handle("PUT", "/files/*filepath", putFile)
		admin.Handle(method, "/dyn", putFile)
	}
	v1.HEAD("/ping", ping)
	v1.OPTIONS("/ping", ping)
	ginEngine.GET(prefix+"/x", ping)
	bad := ginEngine.Group(prefixVar)
	bad.GET("/y", ping)
	ginEngine.Group("/chained").GET("/z", ping)
	ginEngine.NoRoute(ping)
}

func echo(c *gin.Context) {}
func ping(c *gin.Context) {}
func putFile(c *gin.Context) {}
func authMW() gin.HandlerFunc { return nil }
`;

const GO_MOD = 'module example\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.10.0\n';

// engine จาก factory ข้ามไฟล์ + Use ใน factory → ต้องเป็น middleware.global ของ route ใน RegisterRoutes
const ROUTE_GO = `package routes

import "github.com/gin-gonic/gin"

func NewEngine() *gin.Engine {
	r := gin.New()
	r.Use(gin.Recovery(), corsMW())
	return r
}
`;

const SERVER_GO = `package main

import (
	"example/app/modules/bank"
	"example/routes"
)

func serve() {
	eng := routes.NewEngine()
	m := bank.New()
	m.RegisterRoutes(eng)
}
`;

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'api-contract-go-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'go.mod': GO_MOD,
    'main.go': MAIN_GO,
    'server.go': SERVER_GO,
    'routes/route.go': ROUTE_GO,
    'app/modules/bank/bank.svc.go': 'package bank\n\nfunc svc() {}\n',
    'app/modules/bank/bank.mod.go': MOD_GO,
    'app/modules/bank/bank.ctl.go': CTL_GO,
    'app/modules/bank/bank_test.go': 'package bank\nfunc x(r gin.IRouter) { r.GET("/test-only", h) }\n',
    'vendor/github.com/x/y.go': 'package y\nfunc x(r gin.IRouter) { r.GET("/vendored", h) }\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

const byEndpoint = (routes) => Object.fromEntries(routes.map((r) => [r.endpoint, r]));

test('extractGo: RegisterRoutes สกัด method/path/middleware/handler citation ตามจริง', (t) => {
  const root = makeRepo(t);
  const out = extractGo(root, '.', 'api');
  const r = byEndpoint(out.routes);
  assert.equal(out.stack_kind, 'go-gin');
  assert.equal(out.extractor_version, 'go-gin-v1');

  const approve = r['POST /api/bank-transactions/{id}/approve-edit'];
  assert.ok(approve, 'ต้องสกัด approve-edit');
  assert.deepEqual(approve.declarations, [{ file: 'app/modules/bank/bank.mod.go', line: 10 }]);
  assert.deepEqual(approve.handler, { kind: 'controller', symbol: 'm.Ctl.ApproveEdit', file: 'app/modules/bank/bank.ctl.go', line: 13 });
  assert.deepEqual(approve.middleware.declared, ['employeeauth.RequireEmployee(m.auth, true)', 'employeeauth.RequireRealmRole("a(b")']);
  assert.equal(approve.state, 'resolved_static');
  assert.deepEqual(approve.middleware.global, ['gin.Recovery()', 'corsMW()']);
  assert.ok(approve.files.includes('app/modules/bank/bank.svc.go') && approve.files.includes('go.mod') && approve.files.includes('routes/route.go'), approve.files.join(','));

  assert.equal(r['GET /api/bank-accounts/{id}'].handler.line, 9);
  const missing = r['DELETE /api/missing'];
  assert.equal(missing.state, 'unresolved');
  assert.equal(missing.reasons[0].code, 'handler_method_not_found');
  assert.deepEqual(missing.handler, { kind: 'controller', symbol: 'm.Ctl.NotDefined', file: 'app/modules/bank/bank.mod.go', line: 11 });

  // comment, string, _test.go และ vendor/ ไม่กลายเป็น route
  for (const p of ['/api/commented-out', '/api/block-commented', '/fake', '/test-only', '/vendored']) {
    assert.ok(!out.routes.some((x) => x.path === p), `ห้ามมี ${p}`);
  }
});

test('extractGo: main.go closure + Group ซ้อน + Use + Any + Handle + catch-all', (t) => {
  const root = makeRepo(t);
  const out = extractGo(root, '.', 'api');
  const r = byEndpoint(out.routes);

  const health = r['GET /health'];
  assert.deepEqual(health.handler, { kind: 'closure', symbol: 'closure', file: 'main.go', line: 7 });
  assert.deepEqual(health.declarations, [{ file: 'main.go', line: 7 }]);

  const patch = r['PATCH /api/v1/admin/users/{userId}'];
  assert.ok(patch, 'Group ซ้อนต้อง join prefix');
  assert.deepEqual(patch.middleware.declared, ['authMW()', 'auditMW', 'adminOnly()']);
  assert.equal(patch.handler.kind, 'controller');
  // admin ผูกใน block ซ้อน { } → ไม่อยู่ใน whitelist (depth 1) จึง unresolved · handlers ไม่ใช่ import ที่รู้จัก
  assert.deepEqual(patch.reasons.map((x) => x.code), ['conditional_group_binding', 'conditional_registration', 'handler_not_resolved']);

  assert.equal(r['ANY /api/v1/admin/echo'].handler.line, 29);
  assert.deepEqual(r['ANY /api/v1/admin/echo'].reasons.map((x) => x.code), ['conditional_group_binding', 'conditional_registration']);
  assert.equal(r['HEAD /api/v1/ping'].state, 'resolved_static');
  const put = r['PUT /api/v1/admin/files/{filepath}'];
  assert.equal(put.state, 'unresolved');
  assert.deepEqual(put.reasons.map((x) => x.code), ['conditional_group_binding', 'conditional_registration', 'catch_all_param']);
  assert.deepEqual(r['HEAD /api/v1/ping'].middleware.declared, ['authMW()', 'auditMW']);
  assert.ok(r['OPTIONS /api/v1/ping']);

  // group prefix ไม่ใช่ literal → route อยู่แต่ unresolved
  const y = out.routes.find((x) => x.declarations[0].line === 24);
  assert.equal(y.state, 'unresolved');
  assert.equal(y.reasons[0].code, 'group_prefix_not_literal');
  // chained receiver → unresolved
  const z = out.routes.find((x) => x.declarations[0].line === 25);
  assert.equal(z.reasons[0].code, 'receiver_not_resolved');

  const codes = out.problems.map((p) => `${p.code}@${p.location}`).sort();
  assert.deepEqual(codes, [
    'group_not_assigned@main.go:25', // .Group("/chained") ไม่ผูกตัวแปร
    'method_not_literal@main.go:18',
    'path_not_literal@main.go:22',
    'unsupported_registration@main.go:26',
  ]);
  assert.equal(out.routes.length, 12);
});

test('extractAll: go.mod auto-detect → stack go และ endpoint_id คำนวณได้', (t) => {
  const root = makeRepo(t);
  assert.deepEqual(detectApps(root), [{ app_id: 'api', stack: 'go', root: '.' }]);
  const all = extractAll(root);
  assert.equal(all.apps[0].stack_kind, 'go-gin');
  assert.equal(all.apps[0].routes.length, 12);
  assert.ok(all.apps[0].routes.every((x) => /^[0-9a-f]{64}$/.test(x.endpoint_id)));
  assert.equal(all.apps[0].unresolved_registrations.length, 4);
});

test('detectApps: go.mod ในโฟลเดอร์ย่อยระดับแรก', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'api-contract-go-sub-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'svc'));
  writeFileSync(join(root, 'svc', 'go.mod'), 'module svc\n');
  assert.deepEqual(detectApps(root), [{ app_id: 'svc', stack: 'go', root: 'svc' }]);
});

function miniRepo(t, files, goMod = GO_MOD) {
  const root = mkdtempSync(join(tmpdir(), 'api-contract-go-mini-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries({ 'go.mod': goMod, ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

test('receiver ที่พิสูจน์ที่มาไม่ได้ = unresolved (ไม่มี call site / caller ส่ง group)', (t) => {
  const root = miniRepo(t, {
    'p/routes.go': `package p

func B(g gin.IRouter) {
	g.GET("/three", h)
}

func RegisterX(r gin.IRouter) {
	r.GET("/x", h)
}

func wire() {
	eng := gin.New()
	api := eng.Group("/v1")
	RegisterX(api)
}

func h(c *gin.Context) {}
`,
  });
  const r = byEndpoint(extractGo(root, '.', 'api').routes);
  assert.equal(r['GET /three'].state, 'unresolved');
  assert.equal(r['GET /three'].reasons[0].code, 'receiver_origin_unproven');
  assert.equal(r['GET /x'].state, 'unresolved');
  assert.equal(r['GET /x'].reasons[0].code, 'receiver_origin_unproven');
});

test('handler qualified: pkg.Func ไปแพ็กเกจที่ import · recv.Field.Method ตามชนิด field', (t) => {
  const root = miniRepo(t, {
    'main.go': `package main

import (
	"example/other"
	"github.com/gin-gonic/gin"
)

func main() {
	e := gin.New()
	e.GET("/o", other.Get)
	m := &Module{}
	m.Register(e)
}

func Get(c *gin.Context) {}
`,
    'mod.go': `package main

type Module struct {
	Ctl *Controller
}

func (m *Module) Register(r gin.IRouter) {
	r.GET("/s", m.Ctl.Send)
}

func (c *Controller) Send(x *gin.Context) {}
func (s *Sub) Send(x *gin.Context) {}
`,
    'other/get.go': `package other

func Get(c *gin.Context) {}
`,
  });
  const r = byEndpoint(extractGo(root, '.', 'api').routes);
  assert.deepEqual(r['GET /o'].handler, { kind: 'controller', symbol: 'other.Get', file: 'other/get.go', line: 3 });
  assert.deepEqual(r['GET /s'].handler, { kind: 'controller', symbol: 'm.Ctl.Send', file: 'mod.go', line: 11 });
  assert.equal(r['GET /s'].state, 'resolved_static');
});

test('group shadow ใน block ซ้อน: route หลัง block ใช้ group นอก', (t) => {
  const root = miniRepo(t, {
    'main.go': `package main

func main() {
	r := gin.New()
	g := r.Group("/outer")
	{
		g := r.Group("/inner")
		g.GET("/in", h)
	}
	g.GET("/after", h)
}

func h(c *gin.Context) {}
`,
  });
  const paths = extractGo(root, '.', 'api').routes.map((x) => x.path).sort();
  assert.deepEqual(paths, ['/inner/in', '/outer/after']);
});

test('files ครอบแพ็กเกจของ handler: แก้ไฟล์ service ในแพ็กเกจแล้ว source_digest เปลี่ยน', (t) => {
  const root = makeRepo(t);
  const app = extractGo(root, '.', 'api');
  const route = app.routes.find((x) => x.path === '/api/bank-accounts');
  const before = buildFrontmatter(root, app, route).source_digest;
  writeFileSync(join(root, 'app/modules/bank/bank.svc.go'), 'package bank\n\nfunc svc() { _ = 1 }\n');
  const after = buildFrontmatter(root, app, route).source_digest;
  assert.notEqual(before, after);
});

test('go.mod ที่ไม่ require gin = go_framework_unsupported ไม่สกัด route', (t) => {
  const root = miniRepo(t, { 'main.go': 'package main\n\nfunc main() {\n\tr := gin.New()\n\tr.GET("/x", h)\n}\n' }, 'module example\n\ngo 1.22\n');
  const out = extractGo(root, '.', 'api');
  assert.equal(out.routes.length, 0);
  assert.deepEqual(out.problems.map((p) => p.code), ['go_framework_unsupported']);
});

test('หยุด scan ที่ go.mod ซ้อน', (t) => {
  const root = miniRepo(t, {
    'main.go': 'package main\n\nfunc main() {\n\tr := gin.New()\n\tr.GET("/root", h)\n}\n\nfunc h(c *gin.Context) {}\n',
    'tools/go.mod': GO_MOD,
    'tools/main.go': 'package main\n\nfunc main() {\n\tr := gin.New()\n\tr.GET("/nested", h)\n}\n\nfunc h(c *gin.Context) {}\n',
  });
  assert.deepEqual(extractGo(root, '.', 'api').routes.map((x) => x.path), ['/root']);
});

test('config: stack "gin" normalize เป็น go', (t) => {
  const root = makeRepo(t);
  mkdirSync(join(root, 'docs/api'), { recursive: true });
  writeFileSync(join(root, 'docs/api/api-contract.config.json'), JSON.stringify({ apps: [{ app_id: 'inv', stack: 'gin', root: '.' }] }));
  assert.deepEqual(loadRepoConfig(root).apps, [{ app_id: 'inv', stack: 'go', root: '.' }]);
  assert.equal(extractAll(root).apps[0].routes.length, 12);
});

test('repoRoot แบบ relative (".") ได้ path ไฟล์เหมือน absolute', (t) => {
  const root = makeRepo(t);
  const prev = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prev));
  const files = (out) => out.apps[0].routes.flatMap((r) => [r.declarations[0].file, r.handler.file]).sort();
  const rel = files(extractAll('.'));
  assert.deepEqual(rel, files(extractAll(root)));
  assert.ok(rel.includes('main.go') && rel.includes('app/modules/bank/bank.mod.go'), rel.join(','));
});

// ── luna r2: whitelist — ที่พิสูจน์ไม่ได้ต้อง unresolved พร้อม reason ──
const GIN = 'import "github.com/gin-gonic/gin"\n';
const codesOf = (r) => r.reasons.map((x) => x.code);

test('r2: gin.New นับเป็น engine เฉพาะ alias ที่ชี้ gin และไม่ถูก shadow', (t) => {
  const root = miniRepo(t, {
    'a.go': `package main

${GIN}
func serve(gin Factory) {
	r := gin.New()
	r.GET("/shadow", h)
}

func h(c *gin.Context) {}
`,
    'b/b.go': `package b

import gin "example/fake"

func serve() {
	r := gin.New()
	r.GET("/fake", h)
}

func h(c int) {}
`,
  });
  const r = byEndpoint(extractGo(root, '.', 'api').routes);
  assert.deepEqual(codesOf(r['GET /shadow']), ['receiver_origin_unproven']);
  assert.deepEqual(codesOf(r['GET /fake']), ['receiver_origin_unproven']);
});

test('r2: call site ของ method จับคู่ receiver type — type อื่นชื่อ method เดียวกันไม่พิสูจน์', (t) => {
  const root = miniRepo(t, {
    'main.go': `package main

${GIN}
type A struct{}
type B struct{}

func (a *A) Register(r gin.IRouter) {
	r.GET("/a", h)
}

func (b *B) Register(r gin.IRouter) {
	r.GET("/b", h)
}

func main() {
	e := gin.New()
	b := &B{}
	b.Register(e)
}

func h(c *gin.Context) {}
`,
  });
  const r = byEndpoint(extractGo(root, '.', 'api').routes);
  assert.equal(r['GET /b'].state, 'resolved_static');
  assert.deepEqual(codesOf(r['GET /a']), ['receiver_origin_unproven']);
});

test('r2: Group ผูกใหม่ใน if ทำให้ route หลัง if unresolved', (t) => {
  const root = miniRepo(t, {
    'main.go': `package main

${GIN}
func main() {
	r := gin.New()
	g := r.Group("/v1")
	if flag {
		g = r.Group("/v2")
	}
	g.GET("/after", h)
	r.GET("/plain", h)
}

func h(c *gin.Context) {}
`,
  });
  const routes = extractGo(root, '.', 'api').routes;
  const after = routes.find((x) => x.path.endsWith('/after'));
  assert.equal(after.state, 'unresolved');
  assert.deepEqual(codesOf(after), ['conditional_group_binding']);
  assert.equal(byEndpoint(routes)['GET /plain'].state, 'resolved_static');
});

test('r2: Use ใน if บน engine = conditional_middleware ไม่ใส่ global', (t) => {
  const root = miniRepo(t, {
    'main.go': `package main

${GIN}
func main() {
	r := gin.New()
	r.Use(logMW)
	if flag {
		r.Use(auth)
	}
	r.GET("/x", h)
}

func h(c *gin.Context) {}
`,
  });
  const x = byEndpoint(extractGo(root, '.', 'api').routes)['GET /x'];
  assert.deepEqual(x.middleware.global, ['logMW']);
  assert.deepEqual(codesOf(x), ['conditional_middleware']);
});

test('r2: registration ใน func literal (parameter shadow group) = conditional_registration', (t) => {
  const root = miniRepo(t, {
    'main.go': `package main

${GIN}
func main() {
	r := gin.New()
	g := r.Group("/outer")
	func(g gin.IRouter) {
		g.GET("/c", h)
	}(r)
	g.GET("/d", h)
}

func h(c *gin.Context) {}
`,
  });
  const routes = extractGo(root, '.', 'api').routes;
  const c = routes.find((x) => x.path.endsWith('/c'));
  assert.equal(c.state, 'unresolved');
  assert.ok(codesOf(c).includes('conditional_registration'), codesOf(c).join(','));
  assert.equal(byEndpoint(routes)['GET /outer/d'].state, 'resolved_static');
});

test('r2: handler identifier ที่ถูก shadow ด้วย local = handler_shadowed', (t) => {
  const root = miniRepo(t, {
    'main.go': `package main

${GIN}
func main() {
	r := gin.New()
	h := func(c *gin.Context) {}
	r.GET("/s", h)
}

func h(c *gin.Context) {}
`,
  });
  const s = byEndpoint(extractGo(root, '.', 'api').routes)['GET /s'];
  assert.deepEqual(codesOf(s), ['handler_shadowed']);
  assert.deepEqual(s.handler, { kind: 'controller', symbol: 'h', file: 'main.go', line: 8 });
});

test('r2: go.mod symlink ออกนอก repo = path_outside_repo ไม่อ่าน', (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'api-contract-go-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'go.mod'), GO_MOD);
  const root = miniRepo(t, { 'main.go': `package main\n\n${GIN}\nfunc main() {\n\tr := gin.New()\n\tr.GET("/x", h)\n}\n\nfunc h(c *gin.Context) {}\n` });
  rmSync(join(root, 'go.mod'));
  symlinkSync(join(outside, 'go.mod'), join(root, 'go.mod'));
  const out = extractGo(root, '.', 'api');
  assert.equal(out.routes.length, 0);
  assert.deepEqual(out.problems.map((p) => p.code), ['path_outside_repo']);
});

test('r2: ไฟล์มี build constraint = build_constrained', (t) => {
  const body = (p) => `package main\n\n${GIN}\nfunc ${p}() {\n\tr := gin.New()\n\tr.GET("/${p}", h${p})\n}\n\nfunc h${p}(c *gin.Context) {}\n`;
  const root = miniRepo(t, {
    'tagged.go': `//go:build linux\n\n${body('tagged')}`,
    'srv_windows.go': body('win'),
    'plain.go': body('plain'),
  });
  const r = byEndpoint(extractGo(root, '.', 'api').routes);
  assert.deepEqual(codesOf(r['GET /tagged']), ['build_constrained']);
  assert.deepEqual(codesOf(r['GET /win']), ['build_constrained']);
  assert.equal(r['GET /plain'].state, 'resolved_static');
});

test('r2: Use บน engine ที่พิสูจน์ผ่าน parameter เข้า middleware.global · call site สแกนครั้งเดียว', (t) => {
  const many = Array.from({ length: 30 }, (_, i) => `\tr.GET("/r${i}", h)`).join('\n');
  const root = miniRepo(t, {
    'main.go': `package main

${GIN}
type M struct{}

func (m *M) RegisterRoutes(r gin.IRouter) {
	r.Use(audit)
${many}
}

func main() {
	e := gin.New()
	m := &M{}
	m.RegisterRoutes(e)
}

func h(c *gin.Context) {}
`,
  });
  const out = extractGo(root, '.', 'api');
  const r0 = byEndpoint(out.routes)['GET /r0'];
  assert.equal(r0.state, 'resolved_static');
  assert.deepEqual(r0.middleware.global, ['audit']);
  assert.deepEqual(r0.middleware.declared, []);
  assert.equal(out.routes.length, 30);
  assert.equal(out.stats.callsite_scans, 1);
});

test('helpers: gin joinPaths/param template/comment mask', () => {
  assert.equal(ginJoinPaths('/', '/api'), '/api');
  assert.equal(ginJoinPaths('/api/v1', 'admin'), '/api/v1/admin');
  assert.equal(ginJoinPaths('/api', '/x/'), '/api/x/');
  assert.equal(ginJoinPaths('/api', ''), '/api');
  assert.deepEqual(ginPathToTemplate('/a/:id/b/*rest'), { path: '/a/{id}/b/{rest}', catchAll: true });
  assert.equal(maskGoComments('a // x\nb "//keep" /* c */ d'), 'a     \nb "//keep"         d');
});
