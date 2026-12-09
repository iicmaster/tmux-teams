---
name: api-contract
description: สร้าง/ปรับ contract MD ของหนึ่ง endpoint, สกัด zone 1 จาก source (Laravel / CodeIgniter 3 / Go gin auto-detect หรือ config), ร่าง zone 2, เตรียม approval payload (ผ่าน scripts/payload.mjs เท่านั้น) และตรวจ approval ผ่าน GitHub PR review (ค่าเริ่มต้น) หรือ advisor receipt ที่ commit ใน repo (opt-in) — Use when / ใช้เมื่อ ต้องการสกัด endpoint contracts, ร่าง Zone 2, ยืนยัน citation จาก source หรือสร้าง GitHub PR approval payload
---

# api-contract — contract หนึ่ง endpoint

Skill นี้ดูแล **MD ของหนึ่ง endpoint** (`api-contract`); การสำรวจทั้ง repo / stub ทั้งชุด / render เป็นเว็บเป็นหน้าที่ของ `api-wiki` ซึ่งเรียกเครื่องมือชุดเดียวกันผ่าน `skills/api-contract/lib/contract-schema.mjs` และ bundled sibling ของปลั๊กอิน

กติกานามธรรม:

- **Node.js stdlib ล้วน** ไม่มี npm dependency ในตัวสคริปต์ ไม่แตะ vendor ของแอป ไม่แก้โค้ดของระบบเดิม
- **MD คือ source of truth**; zone 1 (frontmatter YAML) เครื่อง regenerate แบบ atomic ได้เท่านั้น (รักษา body bytes ทุก byte); Certification และ Evidence เป็นซองของมนุษย์ — เครื่องห้ามแต่ง
- **approval = GitHub PR review (APPROVE) + structured payload block**; payload ต้องสร้างด้วย `scripts/payload.mjs` เท่านั้น — **ห้าม agent แต่ง payload เอง**; identity ใช้ `node_id` ถาวรจาก GitHub API (`repository` + account) ไม่ใช่ login ปัจจุบันของเครื่อง
- ตรวจ approval ใหม่จาก GitHub API ก่อนรายงาน certified/pass เสมอ; edited/dismissed/commit-mismatch/unauthorized = `INVALID_APPROVAL`; ตรวจไม่ได้ = `APPROVAL_UNVERIFIED`; ไม่รับจาก cache
- ผู้เคยเซ็น zone 2 ห้ามเซ็น zone 3 ของ endpoint เดียวกัน (เทียบ `node_id` กับประวัติ); ทีม signer คนเดียว → zone 3 ว่าง
- แหล่งรับรองที่สอง (opt-in): `approval.source: advisor-receipt` — ดูหัวข้อ "แหล่งรับรองแบบ advisor receipt"; ไม่มี key `approval.source` = GitHub ตามเดิมทุกพฤติกรรม
- ช่องไม่ทราบต้องเขียน `unresolved — เหตุผล` หรือ `not_applicable — เหตุผล`; ห้ามเดา METHOD/path/ปลายทาง external

## Bootstrap โปรเจกต์ใหม่จากศูนย์

สร้างไฟล์ตั้งต้น 2 ไฟล์ใน repo เป้าหมายก่อนรัน `api-wiki validate`:

1. `docs/api/contract-policy.yml`:

```yaml
repository:
  provider: github
  full_name: org/repo
  node_id: R_example
signers:
  zone2:
    - U_exampleZone2Signer
  zone3: []
  same_operator_node_ids: []
```

2. `docs/api/endpoint-map.yml`:

```yaml
entries: []
unresolved_candidates: []
```

3. (ตัวเลือก) `docs/api/api-contract.config.json` เมื่อโครงสร้างไม่ตรง auto-detect ของ `lib/repo-config.mjs` (Laravel, CodeIgniter 3 และ Go gin จาก `go.mod` ทั้งที่ root `.` หรือโฟลเดอร์ย่อยระดับแรก รวมถึง AngularJS SPA callers ใน `frontend/app`, `admin/app`):

```json
{
  "extractor_version": "api-contract-extract-v1",
  "apps": [
    { "app_id": "api", "stack": "laravel", "root": "api" },
    { "app_id": "service", "stack": "ci3", "root": "service" }
  ],
  "spa_roots": [
    { "spa": "frontend", "dir": "frontend/app" }
  ]
}
```

> **Trust anchor ของ `contract-policy.yml`:** เมื่อตรวจ PR จากภายนอก ให้ส่ง `--trusted-policy-ref <base-ref>` (หรือตั้ง `API_WIKI_TRUSTED_POLICY_REF=<base-ref>`) ให้ `skills/api-wiki/scripts/validate.mjs` เพื่อเทียบ `policyDigest` ของ checkout กับ base branch ที่เชื่อถือก่อนรับรอง

## แหล่งรับรองแบบ advisor receipt (opt-in)

สำหรับทีมที่ใช้ AI รีวิวและไม่มีบัญชี GitHub แยกคนให้เซ็น — เปิดใน `docs/api/contract-policy.yml`:

```yaml
approval:
  source: advisor-receipt          # ไม่มี key = github (output เดิมทุก byte) · null/ว่าง/ค่าอื่น = policy_invalid (fail closed)
  zone2_seats:
    - "codex:gpt-6-luna[max]"      # <lane>:<effective_identity> ต้อง quote เพราะมี : และ [
  zone3_seats:
    - "agy:gemini-4-carbon-high"
```

หลักฐานต่อการรับรอง = สองไฟล์ที่ **commit อยู่ใน repo ใต้ `docs/api/reviews/`** (ไม่อ่าน `.tmux-teams/` หรือ `.mailbox-out/` ของเครื่อง):

1. receipt `acp-session-receipt.v1` ของ `acp-companion.mjs` (คัดลอกทั้งไฟล์ทุก byte แล้ว commit)
2. outbox ของ advisor ที่มีบรรทัด `REVIEWED_HEAD: <sha 40 หลัก>`, `VERDICT: APPROVE|ACCEPT`, `PAYLOAD_DIGEST: <payload_digest จาก scripts/payload.mjs>` อย่างละหนึ่งบรรทัด และบรรทัดสุดท้าย `TEAM_DONE <task_id ของ receipt>` — brief ของ advisor ต้องสั่งให้เขียน `PAYLOAD_DIGEST` นี้

ตัวอย่าง **Advisor Certification Brief** ที่ใช้สั่ง advisor lane ให้สร้าง outbox ที่ผ่าน verifier (รัน `scripts/payload.mjs` เพื่อคำนวณ `PAYLOAD_DIGEST` และหาค่า `REVIEWED_HEAD` ก่อนส่ง brief; หาก advisor พบปัญหาที่ต้องแก้ก่อน ให้เขียน `VERDICT: REQUEST_CHANGES` แทน `APPROVE` โดยห้ามใส่คอมเมนต์ต่อท้ายบรรทัด):

```text
You are READ-ONLY. Review this API contract against the supplied evidence and source files.
Do not edit any repository file; write your complete review only to your outbox.

Context:
- REVIEWED_HEAD: <40-char lowercase commit SHA>
- PAYLOAD_DIGEST: sha256:<digest from scripts/payload.mjs>
- Contract & source files: <inline contract MD + cited source excerpts>

Required outbox tail (exact format, one per line):
REVIEWED_HEAD: <40-char lowercase commit SHA>
VERDICT: APPROVE
PAYLOAD_DIGEST: sha256:<digest from scripts/payload.mjs>
TEAM_DONE <task_id>
```

`approval_ref` ใน Certification/Evidence (ลำดับ key ตายตัว):

```yaml
approval_ref:
  provider: advisor-receipt
  seat: "codex:gpt-6-luna[max]"
  receipt_path: docs/api/reviews/<ชื่อ>.receipt.json
  receipt_sha256: sha256:<sha256 ของไบต์ไฟล์>
  outbox_path: docs/api/reviews/<ชื่อ>.outbox.txt
  outbox_sha256: sha256:<sha256 ของไบต์ไฟล์>
  payload_digest: sha256:<payload_digest>
```

`lib/approval-advisor.mjs` ตรวจ: ไบต์ของสองไฟล์อ่านจาก git ที่ **HEAD** (ไม่ใช่ที่ `reviewed_commit` เพราะ outbox เขียนหลัง commit ที่รีวิว) — untracked/staged/ไม่ commit หรือ working tree ต่างจาก HEAD = `INVALID_APPROVAL` (gitOps ไม่มีให้ตรวจ = `APPROVAL_UNVERIFIED`) · sha256 ของสองไฟล์ตรง ref · ไฟล์เป็น regular file ใต้ `docs/api/reviews/` โดยทุก component ของ path ไม่ใช่ symlink และ realpath อยู่ใต้ realpath ของ `docs/api/reviews/` · receipt ผ่าน `validateReceiptValue` ของ `skills/tmux-teams/scripts/acp-receipt-schema.mjs` (schema ชุดเดียวกับที่ acp-companion ใช้เขียน: key ครบไม่เกิน ชนิด และ invariant ของ receipt ที่สำเร็จ) + `task_id` เป็น string ไม่ว่าง + `identity_status: matched` + `operation_outcome: succeeded` · `<worker>:<effective_identity>` = `seat` และอยู่ใน `zoneN_seats` · ต้องมี `TEAM_DONE` ที่ผูก `task_id` · `reviewed_commit` และ `REVIEWED_HEAD` เป็น SHA 40 หลักตัวพิมพ์เล็กและเท่ากัน และ `reviewed_commit` ต้องมีอยู่จริงใน repo (`git cat-file -e <sha>^{commit}`) — **ไม่ตรวจ ancestry** กับ HEAD เพราะ squash merge ทำให้ commit ที่รีวิวไม่อยู่ในสายของ main (โหมด github คงกติกาเดิม) · `PAYLOAD_DIGEST` และ `payload_digest` = payload ที่ต้องเซ็น · VERDICT อยู่ใน APPROVE/ACCEPT — ข้อใดไม่ผ่าน = `INVALID_APPROVAL`; digest เปลี่ยนหลังรับรอง = `STALE` ตามเดิม · ref แบบ advisor ภายใต้ policy github = `INVALID_APPROVAL` (กัน downgrade/สลับแหล่ง)

**Separation of duties:** เทียบ seat โดยตัด `[effort]` ท้ายออก (`codex:gpt-6-luna[max]` กับ `codex:gpt-6-luna[high]` = ผู้เซ็นเดียวกัน) แทน `node_id`; model ต่างกันใน lane เดียวกันนับเป็นอิสระ

> **Trust boundary — อ่อนกว่า GitHub review:** ไฟล์ทั้งสองอยู่ใน repo ใครที่ push ได้สามารถปลอม receipt + outbox ที่สอดคล้องกันทุกข้อได้ (ไม่มีลายเซ็น cryptographic จาก advisor) — verifier พิสูจน์ได้เพียง **ความสอดคล้อง** ไม่ใช่ **ความแท้** · ผู้เขียน contract/agent ยังห้ามแต่ง receipt หรือ outbox เอง · ใช้คู่กับ branch protection (PR บังคับ + reviewer มนุษย์อนุมัติการเพิ่มไฟล์ใน `docs/api/reviews/`) และ `--trusted-policy-ref` เพื่อกันแก้ seat ใน policy


```bash
# inventory ทั้ง repo → JSON รูปตายตัว (interface ร่วมกับ api-wiki)
node <plugin-root>/skills/api-contract/scripts/extract.mjs <repo-root> [--out <file>] [--pretty]

# สร้าง/refresh contract หนึ่ง endpoint (ไฟล์มี → refresh zone 1; ไม่มี → stub ใหม่)
node <plugin-root>/skills/api-contract/scripts/init.mjs <repo-root> \
  --app api --endpoint "POST /v1/orders" \
  [--contracts-dir docs/api/contracts] [--short-name "สร้างคำสั่งซื้อ"]
node <plugin-root>/skills/api-contract/scripts/init.mjs <repo-root> --all   # ทุก endpoint

# สร้าง approval payload ให้มนุษย์โพสต์ใน GitHub PR review
node <plugin-root>/skills/api-contract/scripts/payload.mjs \
  --contract docs/api/contracts/<app>/<method>--<id>.md --repo <repo-root> --zone 2 \
  [--policy docs/api/contract-policy.yml] [--repository-node-id R_...] [--evidence-id <id>]

# ตรวจ citation file:line และ token กับ source จริงใน repo
node <plugin-root>/skills/api-contract/scripts/verify-claim.mjs --repo <repo-root> [--report] [--enforce-hard] [--json <out>]
```

## โครงสร้างไฟล์

~~~text
lib/repo-config.mjs       zero-config auto-detect (Laravel/CI3/Go/SPA) + โหลด docs/api/api-contract.config.json + path/app_id guards
lib/endpoint-id.mjs       endpoint_id = SHA-256 canonical [app_id,domain,endpoint]; <method-lower>--<hash>.md
lib/canonical.mjs         canonical JSON + digest 6 ชนิด (source/test/bruno/meaning/evidence + policy_digest) + drift
lib/contract-schema.mjs   frontmatter 16 keys + 18 body headings + splitZones + claim-ref สี่ ELI + Certification/Evidence parser + mini-YAML
lib/md-io.mjs             atomic zone-1 regenerate (temp+rename, hash ก่อนแทนที่, parse fail คงไฟล์เดิม)
lib/extract-laravel.mjs   Laravel: routes+providers/bootstrap/app.php+kernel+middleware+HEAD synthesis+composer projections+test binding
lib/extract-ci3.mjs       CodeIgniter 3 convention routing: visibility-aware + default/remap/index-elision + load deps
lib/extract-go.mjs        Go gin: <recv>.GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS/Any/Handle + Group ซ้อน + Use · `:id`→`{id}` · ข้าม `_test.go`/`vendor/`
lib/spa-callers.mjs       AngularJS SPA call sites (factory + Upload.upload/$http) + internal/external แยกด้วย path เทียบ inventory
lib/approval-github.mjs   verifier: authenticity/freshness/commit_id/separation of duties ผ่าน gh api (node_id ถาวร)
lib/approval-advisor.mjs  verifier แบบ advisor receipt (opt-in): ความสอดคล้อง receipt/outbox ใน repo + SoD ด้วย seat
scripts/extract.mjs       inventory JSON รูปตายตัว (fail closed เมื่อพบ stack ที่ไม่รู้จัก)
scripts/init.mjs          สร้าง/refresh contract (ใช้ STACK_EXTRACTORS เดียวกับ scripts/extract.mjs)
scripts/payload.mjs       canonical approval payload (deterministic)
scripts/verify-claim.mjs  ตรวจ file:line citations และ identifier claims เทียบ source จริง (รองรับทั้งไทย/อังกฤษ)
~~~

## Exported functions ที่ api-wiki เรียกใช้

- `lib/repo-config.mjs`: `DEFAULT_EXTRACTOR_VERSION`, `loadRepoConfig(repoRoot)`, `detectApps(repoRoot)`, `detectSpaRoots(repoRoot)`, `joinRepoRel(rootRel, subRel)`
- `lib/endpoint-id.mjs`: `METHODS`, `formatEndpoint(method, path)`, `parseEndpoint(str)`, `endpointId({app_id,domain,method,path})`, `contractFilename({method,endpoint_id})`, `contractRelPath({app_id,method,endpoint_id})`
- `lib/canonical.mjs`: `canonicalJson(v)`, `digestOf(v)`, `meaningDigest(zone2Text)`, `policyDigest(policyObj)`, `sourceDigest(manifest)`, `testDigest(manifest)`, `evidenceDigest(record)`, `zone2Drift(signed, current)`, `evidenceDrift(signed, current)`, `sha256Hex(s)`
- `lib/contract-schema.mjs`: `FRONTMATTER_KEYS`, `BODY_HEADINGS` (18), `ZONE2_HEADINGS` (16), `parseContract(text)`, `validateContract(text)`, `validateFrontmatter(fm)`, `validateClaimRefs(split)`, `parseCertification(section)`, `parseEvidence(section)`, `buildStubBody(endpoint)`, `renderZone1(fm)`, `parseYaml(text)`, `parseDbAccessBlock(sectionText)`, `validateDbAccess(split)`, `validateDbResolution(access, id)`, `DB_RESOLUTIONS`, `DB_RESOLUTION_MEANING`, `DB_RESOLUTIONS_WITH_TABLE`, `DB_RESOLUTIONS_REQUIRING_EVIDENCE`, `SOURCE_ANCHOR_KEYS`
- `lib/md-io.mjs`: `readContract(path)`, `regenerateZone1({path, frontmatter})`, `writeNewContract({path, frontmatter, body})`
- `lib/approval-github.mjs`: `verifyZoneApproval({zone, expected, currentDigests, approvalRef, policy, zone2History, fetchReview})`, `payloadDigest(payload)`, `githubFetchReview({owner,repo,pr_id,review_id})`, `fetchRepositoryNodeId({owner,repo})`, `signedFreshness(zone, expected, currentDigests)`
- `lib/approval-advisor.mjs`: `verifyAdvisorApproval({zone, expected, currentDigests, approvalRef, policy, zone2History, readFile})`, `readReviewFile(repoRoot, relPath)`, `parseOutbox(text)`, `seatOf(receipt)`, `seatModelKey(seat)`
- `scripts/extract.mjs`: `STACK_EXTRACTORS`, `extractApp(repoRoot, appCfg)`, `extractAll(repoRoot)` → `{extractor_version, apps[], spa_callers[], observed_external[]}`
- `scripts/init.mjs`: `initEndpoint(repoRoot, appId, endpoint, {contractsDir, shortName, domain})`, `findRoute(repoRoot, appId, endpoint, domain)`, `buildFrontmatter(repoRoot, app, route, opts)`

## MD schema v1 (สรุป — strict single profile)

v1 ใช้ schema มาตรฐานชุดเดียวครบ 18 หัวข้อ:

frontmatter keys (16): `schema_version, app_id, endpoint, domain, route{name,declarations,handler{kind,symbol,file,line},implicit_from}, middleware{global,declared,expanded,priority}, files, tests, test_files, test_binding, bruno, source_digest, test_digest, bruno_digest, extractor_version, extraction{state,reasons,runtime_check}`

body headings (18 ตามลำดับ): `ELI5, ELI10, ELI15, Expert, Request and Response, Sequence, DB Access, Flow, Internal and External, Reads and Writes, Preconditions and Postconditions, Rules, Permissions and Side Effects, Logging, Failure Cases, Test Cases, Certification, Evidence`

- `DB Access` — YAML block (`scope`/`state`/`reason`/`sources` + `accesses`) — ใช้ได้กับ SQL/table access หรือบันทึก `not_applicable — เหตุผล` / `unresolved — เหตุผล` เมื่อใช้ cache/queue/external API:
  - `literal` = อ้างอิงชื่อตรง ๆ (ต้องมี `table` + `claim` + `sources`)
  - `inferred` = อนุมานจากหลักฐาน (ต้องมี `table` + `expression` + `reason`)
  - `unresolved` = ยังระบุชื่อไม่ได้ (`table: null` + `expression` + `reason`)
- `Flow` — mermaid flowchart ของ control flow (เมื่อใช้ `api-wiki --strict-diagrams` ทุกบรรทัดลูกศรต้องมี `%% @trace` และห้ามมี external URL)
- zone 1 = YAML; zone 2 = H1..Test Cases (`Certification` = ซองใบรับรอง zone 2); zone 3 = `Evidence`
- ELI5/10/15 ทุก claim ต้องอ้าง `CLM-*` ที่ประกาศใน Expert
- `handler.kind` enum: `controller | closure | convention`
- `METHOD` enum รวม `ANY`; `HEAD` ของ Laravel ใช้ `implicit_from` ชี้ `GET`

## เขียน `## Sequence` / `## Flow` — กฎ label ที่ผ่าน ondine และ mermaid-cli

1. label ของ node และ edge label ใน flowchart ห้ามมีวงเล็บ `(` `)` และห้ามหนีด้วย double quotes (`first()` → `first`)
2. label ห้ามลงท้ายด้วยจุด (`.` หรือ `。`)
3. ในโหมดเข้มงวด (`--strict-diagrams`) ทุกบรรทัดลูกศรใน flowchart/sequence ต้องมี `%% @trace` (`%% @trace {"id":"S-01","claims":["CLM-2"],"db":[]}`) และห้ามมี external `http(s)://` URL
4. label ชื่อตารางควรอยู่ในรูป canonical: `"<OPERATION ตัวพิมพ์ใหญ่> <ชื่อตาราง>"` เช่น `SELECT users` · `DELETE tokens` · `UNKNOWN sessions`

## ขอบเขตที่รองรับใน v1

- **Backend extractors:** Laravel (`routes/web.php`, `routes/api.php`, `RouteServiceProvider.php`, `bootstrap/app.php` `apiPrefix`) CodeIgniter 3 convention routing (`application/controllers`, visibility-aware) และ Go gin (`go.mod`; stack `go`/`gin`; path/group/method ที่ไม่ใช่ literal, receiver แบบ chain, `.Group()` ไม่ผูกตัวแปร, `Match/Static*/NoRoute` = reason ไม่เดา; go.mod/app root ต้อง realpath อยู่ใน repo (`path_outside_repo`) และ require `github.com/gin-gonic/gin` (`go_framework_unsupported`); หยุด scan ที่ go.mod ซ้อน; ข้ามไฟล์ `_test.go` และชื่อขึ้นต้น `_`/`.`; registration ต้องอยู่ในตัวฟังก์ชันระดับบนสุดโดยตรง (`conditional_registration`) และ `Use` ใน block ซ้อน = `conditional_middleware`)

  **Go name resolution = default-deny (grammar ปิด)** — ทุก identifier ที่ proof พึ่ง (receiver, ตัวแปร group, gin alias, ชื่อ factory, handler ident, range var) เชื่อได้ก็ต่อเมื่อ *ทุกการปรากฏ* ของ token ในฟังก์ชันที่ครอบ (รวม signature) อยู่ในรายการนี้เท่านั้น:
  - binding — local ต้องมีพอดี 1 ตัว · ชื่อระดับ package/file (import alias, func ในแพ็กเกจ) ต้องมี 0 ตัว: B1 parameter/receiver · B2 `x := <RHS>` ต้นประโยคที่ depth 1 · B3 `for _, x := range <literal>` ที่ depth 1
  - การอ่าน: R1 `x.Sel` · R2 `x(` · R3 argument (`(x`/`, x` ตามด้วย `,`/`)`) · R4 element/value ใน composite (`{x,` `K: x}`) · R5 `return x` · R6 `x {` (ชื่อชนิดใน composite `T{`/`&T{` หรือค่าก่อน block เช่น `if x {`)
  - RHS ที่รับ: `<ginAlias>.New()`/`.Default()` (alias import gin) · factory `F()`/`pkg.F()` ใน module ที่มี `return v` ตัวเดียวที่ depth 1 · `<p>.Group("lit", mw...)`
  - parameter = engine เมื่อ **ทุก** call site resolve receiver type ได้ (`T{}`/`&T{}`/`F()`→`*T`/`x :=`/range literal) และส่ง engine ที่ middleware ตรงกัน — resolve ไม่ได้แม้ call site เดียว = ไม่พิสูจน์
  - รูปอื่นทั้งหมด (`x =`, `x, y :=`, `var`/`var (...)`, func literal param, named result, `&x`, `x++`, เทียบค่า ฯลฯ) = route `unresolved` (`receiver_origin_unproven` / `handler_binding_unproven`) โดย prefix ว่าง ไม่เดา
  - ไฟล์ใดใน proof chain (declaration, call site, factory, handler) มี `//go:build`/`// +build`/ชื่อ `_GOOS`/`_GOARCH`/`import "C"` = `build_constrained`
  - engine/group ที่ proof พึ่งถูกส่งเป็น argument (R3) ก่อน route = `receiver_escapes_to_call` (ไม่ไล่ middleware ข้ามฟังก์ชัน) — ยกเว้น call ของ registration func/method ที่ทุกตัวชื่อนั้นใน module ใช้ parameter นั้นโดยไม่ `Use` ไม่ส่งต่อเป็น argument และไม่อยู่นอก grammar; การหลุดผ่าน composite (R4) / `return` (R5) ยังไม่นับ
  - `Use` บน engine (local, factory ข้ามไฟล์, parameter) = `middleware.global`; handler resolve แบบ qualified (`recv.Field.Method`, `pkg.Func` ใน module, `Func` ในแพ็กเกจ); symlink ภายในโฟลเดอร์ไม่ถูกอ่าน; `files` = ทุกไฟล์ในแพ็กเกจของ handler + go.mod/go.sum + ไฟล์ที่พิสูจน์ engine — ยังไม่ตาม import ข้ามแพ็กเกจ (service/repo แพ็กเกจอื่นแก้แล้ว source_digest ไม่เปลี่ยน); test binding ของ Go ยังไม่ derive

  stack อื่นนอกจากนี้ fail closed
- **Frontend SPA caller extractor:** AngularJS (`backendAPI`, `laravelAPI`, `$http`, `Upload.upload`) — SPA ที่ใช้ `fetch`/`axios` จะยังสกัดไม่พบใน v1
- **Runtime:** เมื่อไม่ได้รัน runtime verification จริง คง `runtime_check: not_run` → `INVENTORY_UNRESOLVED`
