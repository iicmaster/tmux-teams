---
name: api-wiki
description: สำรวจ inventory endpoint ทั้ง repo — reconcile discovery↔mapping↔contract MD, เติม stub ที่ขาดผ่าน initializer ของ api-contract, validate digests/approval ทั้งหมด แล้ว render เว็บ static local ที่ build/api-wiki/index.html พร้อมสองช่องสถานะ ความหมาย/หลักฐาน + inventory badge ระดับโครงการ — Use when / ใช้เมื่อ ต้องการ validate สัญญา API ทั้ง repo, นับ coverage, ตรวจ diagram/citations หรือ render เว็บ API wiki แบบ static
---

# api-wiki — inventory ทั้ง repo + validate + render

`api-wiki` ดูแล **รายการ endpoint ทั้งโปรเจกต์** ส่วน `api-contract` ดูแลหนึ่ง endpoint
เครื่องมือหลัก (schema/parser/digest/payload/extractor/initializer/verifier) มาจาก bundled sibling ของปลั๊กอิน (`skills/api-contract/`) เท่านั้น — **ห้ามสร้าง parser/template/schema ชุดที่สอง**

## ไฟล์ของสกิลนี้

| ไฟล์ | หน้าที่ |
|---|---|
| `scripts/validate.mjs` | entrypoint validate: extract ใหม่ → reconcile discovery↔mapping↔MD → เติม stub ผ่าน `init` → ตรวจ digests ทั้ง 6 / approval (GitHub + `commit_id` หรือ advisor receipt เมื่อ policy ตั้ง `approval.source: advisor-receipt`) / separation of duties / claim-ref สี่ ELI / retired disposition (+ `--strict-diagrams`); exit 0=valid, 1=invalid, 2=operational |
| `scripts/coverage.mjs` | เครื่องนับความครบ zone 2 ของ contract MD ทุกไฟล์ (16 หัวข้อ) — ตัดสินจากข้อความในไฟล์เอง ไม่เชื่อ frontmatter/status; พิมพ์ JSON หนึ่งบรรทัด |
| `scripts/render.mjs` | entrypoint render: snapshot MD ครั้งเดียว → สร้าง output ทั้งชุดใน temp → hash input ซ้ำก่อนจบ → atomic swap `build/api-wiki/` + `manifest.json` provenance (+ `--strict-diagrams`) |
| `scripts/diagrams.mjs` | dual diagram renderer (`ondine` หลัก in-process → `mermaid-cli` opt-in ผ่าน `API_WIKI_MERMAID_FALLBACK=1`) + `checkStrictDiagrams` |
| `scripts/citation-report.mjs` | สร้างรายงาน mismatch ของ citations (`docs/api/reports/citation-repair-<date>.md`) ผ่าน `skills/api-contract/scripts/verify-claim.mjs` |
| `tools/package.json` | manifest ต้นแบบสำหรับติดตั้ง `ondine@0.0.3` นอก repo เป้าหมาย (zero Chromium / zero `puppeteer`) |
| `lib/render-page.mjs` | pure layer: การประเมินสถานะ + template HTML (escape, relative links, สองช่องสถานะ, ELI สี่ระดับ no-JS ครบ) |

## การใช้งาน

```bash
# ตรวจสอบแบบปลอดภัยไม่แก้ไฟล์ (safe check)
node <plugin-root>/skills/api-wiki/scripts/validate.mjs --repo <root> --no-mutate

# validate ทั้ง repo (สร้าง stub ที่ขาด + refresh zone1 ผ่าน init ของ api-contract)
node <plugin-root>/skills/api-wiki/scripts/validate.mjs --repo <root> [--contracts-dir docs/api/contracts] [--strict-diagrams]

# นับความครบ zone 2 ของสัญญาทุกไฟล์
node <plugin-root>/skills/api-wiki/scripts/coverage.mjs --repo <root> [--contracts-dir docs/api/contracts] [--verbose]

# ตรวจ citations ทั้ง repo และออกรายงาน Markdown
node <plugin-root>/skills/api-wiki/scripts/citation-report.mjs --repo <root>

# render เว็บ (แนบผลตรวจ approval ล่าสุดจาก validate ผ่าน --approval-report)
node <plugin-root>/skills/api-wiki/scripts/validate.mjs --repo <root> --no-mutate > /tmp/api-validate.json
node <plugin-root>/skills/api-wiki/scripts/render.mjs --repo <root> --approval-report /tmp/api-validate.json [--strict-diagrams]

# เปิดตัวสำรอง mermaid-cli (opt-in — ดูหัวข้อ "Diagram engine" ด้านล่างก่อนใช้)
API_WIKI_MERMAID_FALLBACK=1 node <plugin-root>/skills/api-wiki/scripts/render.mjs --root <root>
```

ลำดับงานปกติ: `scripts/validate.mjs` (ได้ report JSON บน stdout) → เซฟ report → `scripts/render.mjs --approval-report`
เพราะ render แบบ standalone ไม่ยิง network — certification/evidence ที่ไม่มีผลตรวจล่าสุดจะแสดง `UNVERIFIED` เสมอ

## Bootstrap & Trust Model (`loadDefaultDeps`)

1. โปรเจกต์ใหม่ต้องมี `docs/api/contract-policy.yml` และ `docs/api/endpoint-map.yml` (ดูรูปแบบเริ่มต้นใน `skills/api-contract/SKILL.md`)
2. `loadDefaultDeps(repoRoot)` **โหลดจาก bundled sibling (`skills/api-contract/`) ของปลั๊กอินเสมอ** เพื่อป้องกัน target repo แทรกแซง schema หรือ approval verifier (`skills/api-contract/lib/approval-github.mjs` ใช้ของปลั๊กอินเท่านั้น)
3. หากต้องการ pin รุ่น extractor/init เฉพาะโปรเจกต์ ให้ระบุผ่าน env var `API_WIKI_EXTRACTOR_SKILL_DIR=/path/to/pinned/api-contract` (opt-in เท่านั้น; ระบบจะบันทึกลง `skill_source` ใน report)
4. **Diagram engine trust (`scripts/render.mjs`):** ค่าเริ่มต้นจะค้นหาเครื่องมือเฉพาะที่ระบุผ่าน `API_WIKI_TOOLS_DIR` หรือ `skills/api-wiki/tools/` ของปลั๊กอินเท่านั้น (**fail closed — ไม่อ่าน/ไม่โหลด `.agents/tools*` จาก target repo โดยอัตโนมัติ**); หากต้องการอนุญาตให้ใช้ `.agents/tools` / `.agents/tools-fallback` ใน repo เป้าหมายต้องกำหนด `API_WIKI_ALLOW_REPO_TOOLS=1` อย่างชัดเจน (และสำหรับตรวจเทียบ policy กับ base branch ที่เชื่อถือให้ส่ง `--trusted-policy-ref <base-ref>` หรือ `API_WIKI_TRUSTED_POLICY_REF=<base-ref>` ให้ `scripts/validate.mjs`)
5. **CI Git history (`fetch-depth: 0`):** `scripts/validate.mjs` บังคับตรวจประวัติ Zone 2 signer จาก Git history แบบ fail-closed และปฏิเสธ shallow clone (`isShallow() !== false` → `UNVERIFIED`); ใน CI workflow ต้องตั้ง `actions/checkout` ด้วย `fetch-depth: 0` เสมอ (และหลีกเลี่ยง `--depth=1`) เพื่อให้ประวัติ SoD ครบถ้วน

Interface หลักที่เรียกจาก `api-contract`:

- `skills/api-contract/lib/contract-schema.mjs` — `parseContract`, `validateContract`, `parseCertification`, `parseEvidence`
- `skills/api-contract/lib/canonical.mjs` — `meaningDigest`, `policyDigest`, `evidenceDigest`
- `skills/api-contract/lib/approval-github.mjs` — `verifyZoneApproval`, `payloadDigest`, `githubFetchReview`
- `skills/api-contract/lib/approval-advisor.mjs` — `verifyAdvisorApproval`, `readReviewFile` (เฉพาะ `approval.source: advisor-receipt`)
- `skills/api-contract/lib/endpoint-id.mjs` — `endpointId`, `parseEndpoint`, `contractRelPath`
- `skills/api-contract/scripts/extract.mjs` — `extractAll(repoRoot)`
- `skills/api-contract/scripts/init.mjs` — `initEndpoint`, `findRoute`, `buildFrontmatter`
- `skills/api-contract/scripts/payload.mjs` — `PAYLOAD_SCHEMA_VERSION`, `buildPayload`

## Diagram engine (`ondine` = ตัวหลัก · `mermaid-cli` = opt-in)

| engine | บทบาท | ต้องมีอะไรเพิ่ม | เรนเดอร์ใน | ตำแหน่งติดตั้ง |
|---|---|---|---|---|
| `ondine` 0.0.3 (Rust/WASM) | **ตัวหลัก** — ใช้เสมอ | ไม่ต้องมี Chromium | โปรเซส Node | `API_WIKI_TOOLS_DIR` หรือ `.agents/tools` |
| `mermaid-cli` (Node + Chromium) | **ตัวสำรอง — opt-in** | Chromium ~1.3GB | **process ลูก** (`mmdc` → Chromium) | `.agents/tools-fallback` |

ติดตั้ง `ondine` นอก repo เป้าหมายด้วย manifest ที่แนบมากับปลั๊กอิน (ไม่ต้องทิ้งไฟล์ใน repo ผู้ใช้):

```bash
mkdir -p ~/.cache/api-wiki-tools && cp "<plugin-root>/skills/api-wiki/tools/package.json" ~/.cache/api-wiki-tools/
npm install --prefix ~/.cache/api-wiki-tools
export API_WIKI_TOOLS_DIR=~/.cache/api-wiki-tools
```

**ตัวสำรองเปิดด้วย env var เท่านั้น:** `API_WIKI_MERMAID_FALLBACK=1`

- หลักฐาน "ไม่ต่อเน็ต" ครอบคลุม process แม่ (`ondine` in-process) เท่านั้น; เส้นทาง fallback เป็น process ลูก (`mmdc` → Chromium) จึงอยู่นอกขอบเขตหลักฐานนี้
- เมื่อ engine หลักล้ม: ถ้า fallback **ปิด** build จะ **ล้ม** พร้อมบอกสาเหตุ + วิธีเปิด `API_WIKI_MERMAID_FALLBACK=1`; ถ้า fallback **เปิด** และสำเร็จ build จะผ่านพร้อมบันทึก warning ใน `manifest.diagram_warnings`

## กติกาสำคัญที่ validate บังคับ

1. **ห้าม auto-delete**: endpoint ที่หายจาก scan ไม่ถูกลบ — entry active ที่หาย = blocker (`invalid`); จะถอนต้องเปลี่ยน entry เป็น `retired` พร้อม `disposition` + `approved_by` และเก็บ MD เดิมไว้
2. **digests**: frontmatter `source`/`test`/`bruno` ต้องตรงค่าที่คำนวณใหม่จาก `skills/api-contract/lib/canonical.mjs`; meaning/policy/evidence digest ต่างจากที่เซ็น = `STALE`
3. **approval**: แหล่งตาม `approval.source` ใน `contract-policy.yml` — ไม่มี key = `github`: ตรวจจาก GitHub API ใหม่ทุกครั้งผ่าน `gh api` พร้อมเทียบ `commit_id` กับ `reviewed_commit` (ไม่รับ cache) · `advisor-receipt` (opt-in): ตรวจ receipt + outbox ที่ commit ใต้ `docs/api/reviews/` ตามหัวข้อ "แหล่งรับรองแบบ advisor receipt" ใน `skills/api-contract/SKILL.md` — **trust boundary อ่อนกว่า** (คนที่ push ได้ปลอมไฟล์ได้ ตรวจได้เพียงความสอดคล้อง) ใช้คู่ branch protection · มี key แต่เป็น null/ว่าง/ค่าอื่น = `policy_invalid` · ref แบบ advisor ใต้ policy github = `INVALID_APPROVAL` · เฉพาะเมื่อมี key: report มี `approval.source` และหน้า render แสดงแถว `approval_source` (เฉพาะ advisor-receipt) — ไม่มี key = output เดิมทุก byte
4. **separation of duties**: ผู้เซ็น zone 2 (ทั้งประวัติ git ของไฟล์นั้น) ห้ามเซ็น zone 3 ของ endpoint เดียวกัน — github เทียบ `node_id`; advisor-receipt เทียบ seat ที่ตัด `[effort]` ออก
5. **claim-ref สี่ ELI & Test Cases**: ทุก claim ที่ ELI5/10/15 อ้างต้องประกาศใน Expert และ `## Test Cases` ที่มี `TC-*` จะถูกใช้เป็น `requiredCaseIds` ในการตรวจหลักฐาน `PASS`

## ข้อจำกัด v1

- `runtime_check = not_run` → `STATIC_ONLY` (`INVENTORY_UNRESOLVED`)
- ไม่รัน PHP/Laravel/Go/runtime ใดๆ ของแอปเป้าหมาย — Node.js stdlib ล้วน
- inventory backend มาจาก `api-contract` extractor: Laravel, CodeIgniter 3 และ Go gin (`go.mod`; route ของ Go มี `test_binding: unresolved` ใน v1)
- `--strict-diagrams` บังคับเฉพาะเอกสารที่มีบล็อก ```` ```mermaid ```` ใน `## Sequence` / `## Flow` (ตรวจ syntax header, ห้าม external URL, และต้องมี `%% @trace` บนบรรทัดลูกศร)
