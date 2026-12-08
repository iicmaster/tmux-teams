// payload.mjs — payload builder: ครบทุก field, deterministic, เทียบ digest ที่ verifier คำนวณใหม่ได้
// (แผนข้อ 13: สร้างจาก lib เท่านั้น ห้าม ad-hoc; identity = node_id ถาวร)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPayload, resolveRepositoryNodeId, PAYLOAD_SCHEMA_VERSION } from '../../plugins/tmux-teams/skills/api-contract/scripts/payload.mjs';
import { payloadDigest } from '../../plugins/tmux-teams/skills/api-contract/lib/approval-github.mjs';
import { meaningDigest, policyDigest, evidenceDigest } from '../../plugins/tmux-teams/skills/api-contract/lib/canonical.mjs';
import { initEndpoint } from '../../plugins/tmux-teams/skills/api-contract/scripts/init.mjs';
import { readContract } from '../../plugins/tmux-teams/skills/api-contract/lib/md-io.mjs';

const WEB_PHP = `<?php

use App\\Http\\Controllers\\CertificateController;

Route::prefix('v1')->group(function () {
    Route::prefix('import')->middleware('legacy.admin:0,1')->group(function () {
        Route::post('/certificates', [CertificateController::class, 'csvImport']);
    });
});
`;

const API_PHP = `<?php
`;

const CONTROLLER_PHP = `<?php

namespace App\\Http\\Controllers;

use Illuminate\\Http\\Request;

class CertificateController extends Controller
{
    public function csvImport(Request $request)
    {
        return response()->json([]);
    }
}
`;

const KERNEL_PHP = `<?php

namespace App\\Http;

use Illuminate\\Foundation\\Http\\Kernel as HttpKernel;

class Kernel extends HttpKernel
{
    protected $middleware = [
        \\App\\Http\\Middleware\\TrimStrings::class,
    ];

    protected $middlewareGroups = [
        'web' => [
            \\App\\Http\\Middleware\\EncryptCookies::class,
            \\App\\Http\\Middleware\\VerifyCsrfToken::class,
        ],
        'api' => [
            'throttle:60,1',
            'bindings',
        ],
    ];

    protected $routeMiddleware = [
        'auth.token' => \\App\\Http\\Middleware\\AuthenticateToken::class,
        'legacy.admin' => \\App\\Http\\Middleware\\AuthenticateLegacyAdminToken::class,
    ];

    protected $middlewarePriority = [
        \\App\\Http\\Middleware\\Authenticate::class,
    ];
}
`;

const PROVIDER_PHP = `<?php

namespace App\\Providers;

class RouteServiceProvider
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

const COMPOSER_JSON = JSON.stringify({
  require: { 'php': '^7.2', 'laravel/framework': '^6.2' },
  'require-dev': { 'phpunit/phpunit': '^8.0' },
  autoload: { 'psr-4': { 'App\\': 'app/' } },
}, null, 4);

const POLICY_YML = `schema_version: 1
zones:
  '2':
    signers:
      - U_zone2signer
  '3':
    signers:
      - U_zone3signer
`;

function buildFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'payload-fx-'));
  const mk = (p) => mkdirSync(join(root, p), { recursive: true });
  const wr = (p, c) => writeFileSync(join(root, p), c);
  mk('api/routes');
  mk('api/app/Http/Controllers');
  mk('api/app/Providers');
  mk('docs/api');
  wr('api/routes/web.php', WEB_PHP);
  wr('api/routes/api.php', API_PHP);
  wr('api/app/Http/Kernel.php', KERNEL_PHP);
  wr('api/app/Providers/RouteServiceProvider.php', PROVIDER_PHP);
  wr('api/app/Http/Controllers/CertificateController.php', CONTROLLER_PHP);
  wr('api/composer.json', COMPOSER_JSON);
  wr('docs/api/contract-policy.yml', POLICY_YML);
  return root;
}

const CONTRACT_DIR_NAME = 'docs/api/contracts';

test('buildPayload zone 2: ครบทุก field + ค่า digest มาจาก lib จริง', async () => {
  const root = buildFixtureRepo();
  try {
    const { path: contractPath } = initEndpoint(root, 'api', 'POST /v1/import/certificates', {
      contractsDir: join(root, CONTRACT_DIR_NAME),
    });
    const payload = buildPayload({
      contractPath,
      repoRoot: root,
      zone: 2,
      policyPath: 'docs/api/contract-policy.yml',
      repositoryNodeId: 'R_kgDTEST',
      reviewedCommit: 'e8acb5b3ae1c125a95f37e847d5c317a9fdec505',
    });

    assert.equal(payload.schema_version, PAYLOAD_SCHEMA_VERSION);
    assert.equal(payload.repository_node_id, 'R_kgDTEST');
    assert.equal(payload.app_id, 'api');
    assert.equal(payload.endpoint, 'POST /v1/import/certificates');
    assert.equal(payload.domain, null);
    assert.equal(payload.zone, 2);
    assert.equal(payload.reviewed_commit, 'e8acb5b3ae1c125a95f37e847d5c317a9fdec505');
    assert.match(payload.policy_digest, /^sha256:[0-9a-f]{64}$/);

    // policy_digest ตรงค่าที่ policyDigest คำนวณจาก canonical form ของ policy เดียวกัน
    assert.equal(payload.policy_digest, policyDigest({
      schema_version: 1,
      zones: { '2': { signers: ['U_zone2signer'] }, '3': { signers: ['U_zone3signer'] } },
    }));

    // digests ของ zone 2 = source_digest จาก frontmatter + meaning_digest จาก body ปัจจุบัน
    const contract = readContract(contractPath);
    assert.equal(payload.digests.source_digest, contract.frontmatter.source_digest);
    assert.equal(payload.digests.meaning_digest, meaningDigest(contract.zone2Text));
    assert.deepEqual(Object.keys(payload.digests).sort(), ['meaning_digest', 'source_digest']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('deterministic: เรียกซ้ำได้ payload เท่ากันทุก byte', async () => {
  const root = buildFixtureRepo();
  try {
    const { path: contractPath } = initEndpoint(root, 'api', 'POST /v1/import/certificates', {
      contractsDir: join(root, CONTRACT_DIR_NAME),
    });
    const args = {
      contractPath, repoRoot: root, zone: 2,
      policyPath: 'docs/api/contract-policy.yml',
      repositoryNodeId: 'R_kgDTEST',
      reviewedCommit: 'e8acb5b3ae1c125a95f37e847d5c317a9fdec505',
    };
    assert.deepEqual(buildPayload(args), buildPayload(args));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('payload_digest ตรงกับที่ verifier คำนวณใหม่ (payloadDigest ฝั่ง approval-github)', async () => {
  const root = buildFixtureRepo();
  try {
    const { path: contractPath } = initEndpoint(root, 'api', 'POST /v1/import/certificates', {
      contractsDir: join(root, CONTRACT_DIR_NAME),
    });
    const payload = buildPayload({
      contractPath, repoRoot: root, zone: 2,
      policyPath: 'docs/api/contract-policy.yml',
      repositoryNodeId: 'R_kgDTEST',
      reviewedCommit: 'abc',
    });
    // จำลองมนุษย์โพสต์ canonical JSON แล้ว verifier อ่านกลับ
    const roundTrip = JSON.parse(JSON.stringify(payload));
    assert.equal(payloadDigest(roundTrip), payloadDigest(payload));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('zone 3: เพิ่ม evidence_digest ของ record ที่เลือก; ไม่มี record → throw', async () => {
  const root = buildFixtureRepo();
  try {
    const { path: contractPath } = initEndpoint(root, 'api', 'POST /v1/import/certificates', {
      contractsDir: join(root, CONTRACT_DIR_NAME),
    });
    assert.throws(
      () => buildPayload({
        contractPath, repoRoot: root, zone: 3,
        policyPath: 'docs/api/contract-policy.yml',
        repositoryNodeId: 'R_kgDTEST', reviewedCommit: 'abc',
      }),
      /evidence record/,
    );

    // ใส่ evidence record หนึ่งรายการในหัวข้อ Evidence แล้ว payload ต้องผูก digest ของ record นั้น
    const { readFileSync, writeFileSync: wf } = await import('node:fs');
    const original = readFileSync(contractPath, 'utf8');
    const record = [
      '```yaml',
      'id: EV-1',
      'case_ids: [TC-1]',
      'scope: ci',
      'revision: abc',
      'environment: local',
      'build_or_deployment_id: none',
      'observed_at: "2026-09-29T00:00:00Z"',
      'source_digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111"',
      'meaning_digest: "sha256:2222222222222222222222222222222222222222222222222222222222222222"',
      'test_digest: "sha256:3333333333333333333333333333333333333333333333333333333333333333"',
      'bruno_digest: null',
      'artifact:',
      '  uri: file:///tmp/out.json',
      '  sha256: "sha256:5555555555555555555555555555555555555555555555555555555555555555"',
      'verdict: pass',
      'supersedes: null',
      'approval_ref:',
      '  provider: github',
      '  repository_node_id: R_kgDTEST',
      '  pr_id: 12',
      '  review_id: 345',
      '  author_node_id: U_zone3signer',
      '  payload_digest: "sha256:6666666666666666666666666666666666666666666666666666666666666666"',
      '```',
      '',
    ].join('\n');
    const updated = original.replace('## Evidence\nnone\n', `## Evidence\n${record}`);
    wf(contractPath, updated);

    const payload = buildPayload({
      contractPath, repoRoot: root, zone: 3,
      policyPath: 'docs/api/contract-policy.yml',
      repositoryNodeId: 'R_kgDTEST', reviewedCommit: 'abc',
      evidenceId: 'EV-1',
    });
    assert.equal(payload.zone, 3);
    assert.ok(payload.digests.evidence_digest);
    const recordObj = {
      id: 'EV-1',
      case_ids: ['TC-1'],
      scope: 'ci',
      revision: 'abc',
      environment: 'local',
      build_or_deployment_id: 'none',
      observed_at: '2026-09-29T00:00:00Z',
      source_digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      meaning_digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
      test_digest: 'sha256:3333333333333333333333333333333333333333333333333333333333333333',
      bruno_digest: null,
      artifact: { uri: 'file:///tmp/out.json', sha256: 'sha256:5555555555555555555555555555555555555555555555555555555555555555' },
      verdict: 'pass',
      supersedes: null,
    };
    assert.equal(payload.digests.evidence_digest, evidenceDigest(recordObj), 'evidence_digest ต้องตัด approval_ref ของตัวเองตามมติ');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ไม่มี policy file → โยน (ห้ามสร้าง payload โดยไม่ผูก policy_digest — มติ 13)', async () => {
  const root = buildFixtureRepo();
  try {
    const { path: contractPath } = initEndpoint(root, 'api', 'POST /v1/import/certificates', {
      contractsDir: join(root, CONTRACT_DIR_NAME),
    });
    assert.throws(
      () => buildPayload({
        contractPath, repoRoot: root, zone: 2,
        policyPath: 'docs/api/does-not-exist.yml',
        repositoryNodeId: 'R_kgDTEST', reviewedCommit: 'abc',
      }),
      /ENOENT/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveRepositoryNodeId: ใช้ค่า explicit ที่ให้มาเสมอ (ไม่ยิง gh)', async () => {
  assert.equal(resolveRepositoryNodeId('/whatever', 'R_explicit'), 'R_explicit');
  assert.throws(() => resolveRepositoryNodeId('/nonexistent-repo-xyz', undefined), /git|node_id|origin/i);
});

test('meaning_digest ใน payload เปลี่ยนเมื่อแก้ zone 2 — ไม่เปลี่ยนเมื่อแก้ Evidence เท่านั้น', async () => {
  const root = buildFixtureRepo();
  try {
    const { path: contractPath } = initEndpoint(root, 'api', 'POST /v1/import/certificates', {
      contractsDir: join(root, CONTRACT_DIR_NAME),
    });
    const args = {
      contractPath, repoRoot: root, zone: 2,
      policyPath: 'docs/api/contract-policy.yml',
      repositoryNodeId: 'R_kgDTEST', reviewedCommit: 'abc',
    };
    const before = buildPayload(args);
    const { readFileSync: rf, writeFileSync: wf } = await import('node:fs');
    wf(contractPath, rf(contractPath, 'utf8').replace('## Evidence\nnone', '## Evidence\nnone\n<!-- note -->'));
    const afterEvidenceOnly = buildPayload(args);
    assert.equal(afterEvidenceOnly.digests.meaning_digest, before.digests.meaning_digest, 'zone 3 เปลี่ยนต้องไม่กระทบ meaning');
    wf(contractPath, rf(contractPath, 'utf8').replace('## Test Cases\n', '## Test Cases\nเพิ่มบรรทัด\n'));
    const afterZone2 = buildPayload(args);
    assert.notEqual(afterZone2.digests.meaning_digest, before.digests.meaning_digest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
