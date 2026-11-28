---
name: learn
description: "Extract reusable lessons, user corrections, constraints, overrides, or hard-won fixes from the current conversation and propose updates to Rules or Skills with a mandatory proposal-first gate. Use when the user invokes /learn, corrects the agent, says remember this, asks to capture a rule or skill from the session, or wants a verified fix persisted across future runs. Never edits rule, skill, or config files before explicit user approval."
---

# Learn

Extract reusable behavioral corrections, architectural constraints, tooling quirks,
and verified workflows from the current conversation, then propose targeted
updates to **Rules** or **Skills** with a **mandatory proposal-first gate**.

Never modify any rule, skill, or configuration file until the user explicitly
approves the proposal.

## 1. Identify What to Learn

Analyze the conversation from start to finish with emphasis on:

- **User corrections and overrides:** Places where the user redirected the
  agent, rejected an assumption, stated an invariant ("always", "never", "do not"),
  or clarified project conventions.
- **Verified fix vs. hypothesis:** Compare failed attempts against the resolution
  to extract the **pivotal fix** and **root cause**. Verify whether candidate fixes
  were actually confirmed (for example, tests, builds, or commands passed after the
  fix) vs. merely hypothesized; flag unverified fixes as Open Questions or exclude
  them from permanent rules.
- **Conflict, collision & gitignore check:** Inspect existing project and global
  rules/skills for contradictions, stale guidance, or skill name/trigger
  collisions. Distinguish repo-tracked rules from local/gitignored overrides (e.g.,
  `CLAUDE.local.md`) so rules are not silently gitignored or unexpectedly committed.
- **Scope (`project` vs. `global`):**
  - `project`: Repository conventions, local architecture, repo tooling, domain
    rules, and workspace-specific workflows.
  - `global`: Cross-project habits, general CLI/tool pitfalls, or personal
    workflow preferences that apply across repositories.
- **Focus arguments:** If `$ARGUMENTS` or the user's prompt narrows the topic,
  prioritize those lessons while checking for tightly coupled constraints.

### No-Op Exit (Nothing New or Already Covered)

If the conversation contains **no** reusable behavior, constraint, correction, or
verified fix worth persisting, **or** the lesson is already accurately documented
in existing rules/skills:

1. Explain clearly why nothing needs to be recorded (and cite where an already-covered
   lesson lives).
2. Exit cleanly **without** creating an empty proposal and **without touching any files**.

### Ambiguous Scope or Intent

If whether a lesson belongs in `project` vs. `global` scope, or whether a remark
was a one-off preference vs. a permanent rule, is unclear, record the ambiguity as
an explicit **Open Question** in the proposal and wait for user confirmation.

### Pre-Proposal Sanitization

Before drafting `learning_proposal.md` or printing a proposal in chat, redact any
secrets, API keys, tokens, PII, and machine-local absolute home paths (user-specific
prefixes under `/Users` or `/home` — replace with `~`, `$HOME`, or `<repo>`).

## 2. Classify: Rules vs. Skills

| Mechanism | Use When | Avoid When |
|---|---|---|
| **Rule** | Always-on or scoped invariant, prohibition, safety boundary, naming/style convention, or short constraint enforced automatically | Multi-step runbooks or niche workflows that bloat unconditional context |
| **Skill** | Multi-step workflow, verification checklist, troubleshooting playbook, or specialized procedure loaded on demand | A single one-line prohibition or global invariant that must apply automatically |

If a lesson combines an unconditional guardrail and a multi-step procedure, keep
the short invariant in a Rule and the detailed procedure in a Skill.

## 3. Create vs. Update & Budget Guard

Prefer **updating an existing Rule or Skill** over creating a new file when the
lesson refines or extends an existing topic. Before drafting an edit, check size
and context budgets:

1. **Measure current size:** Check byte count (`wc -c <path>`) and line count,
   including any host-expanded `@[label](path)` includes.
2. **Respect per-file and aggregate budgets:**
   - **Rule cap:** Verify the active host's documented per-file rule cap before
     applying it (for Antigravity, this is **24 KB (24,000 bytes)** per rule
     file, where over-cap rules truncate on line boundaries). For hosts without
     a verified cap, record the limit as `unknown` (no verified host limit found)
     rather than asserting another host's threshold.
   - **Aggregate rules budget:** Check the active host's documented aggregate
     context budget across all always-on/global rules — including unscoped rule
     files without `paths:` or `trigger` scoping and expanded `@[label](path)`
     includes (for Antigravity, a **20,000-token** aggregate budget where
     over-budget rules demote to pointers). If the active host does not document
     an aggregate limit, mark it `unknown` and keep rules concise without
     fabricating thresholds.
   - **Skill conciseness:** Keep core `SKILL.md` concise (around `<= 200-300`
     lines), offloading bulky schemas, tables, or examples into `references/`,
     `scripts/`, or `examples/`.
3. **Never blindly append over budget:** If the target file is near, at, or over
   its verified host byte cap (e.g., 24 KB / 24,000 bytes on Antigravity), or
   shows truncation/aggregate-budget pressure, **do not append**. Instead, propose
   one of:
   - **Condense:** Tighten or deduplicate existing stale/verbose lines to stay under budget.
   - **Split into a scoped rule:** Move path- or directory-specific guidance into
     `.claude/rules/<topic>.md`, `.agents/rules/<topic>.md`, or subdirectory `AGENTS.md` / `GEMINI.md`.
   - **Extract a skill or `references/` file:** Promote procedural detail into a
     dedicated `SKILL.md` or offload bulky details into `references/`.

## 4. Multi-Host Discovery & Symlink Preservation

Detect active host(s) and existing customization layouts rather than assuming one:

| Host / Standard | Project Paths | Global Paths | Format Notes |
|---|---|---|---|
| **Claude Code** | `CLAUDE.md`, `.claude/rules/*.md`, `.claude/skills/<name>/SKILL.md` | `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md`, `~/.claude/skills/` | `SKILL.md` requires YAML frontmatter (`name`, `description`). `.claude/rules/*.md` supports `paths:` frontmatter. |
| **Codex / Portable** | `AGENTS.md`, `.agents/rules/*.md`, `.agents/skills/<name>/SKILL.md` | `~/.codex/AGENTS.md`, `~/.agents/skills/` | `AGENTS.md` is plain Markdown without frontmatter; skills use `SKILL.md` YAML frontmatter. |
| **Antigravity (AGY)** | `GEMINI.md`, `AGENTS.md`, `.agents/rules/*.md`, `.agents/rules.json`, `.agents/skills/<name>/SKILL.md`, `.agents/skills.json` | `~/.gemini/GEMINI.md`, `~/.agents/skills/`, `~/.gemini/config/` | Standalone `GEMINI.md` / `AGENTS.md` carry no frontmatter; `.agents/rules/*.md` uses `trigger` frontmatter and `.agents/rules.json` / `.agents/skills.json` follow host JSON schemas. Consult `agy-customizations` if available. |
| **OpenCode** | `AGENTS.md`, `.opencode/` (rules, skills, config) | `~/.config/opencode/` | Custom rule files typically require registration in `opencode.json` / `opencode.jsonc` (`instructions`) to be loaded. |

### Host, Divergent Files & Schema Checks

- Write only to paths the active host(s) load, matching each host's schema and
  frontmatter rules (no YAML frontmatter in standalone `AGENTS.md` / `GEMINI.md`;
  required `name` + `description` frontmatter in `SKILL.md`).
- **Divergent non-symlinked instruction files:** When multiple regular instruction
  files coexist without symlinks (e.g., both `CLAUDE.md` and `AGENTS.md` or
  `GEMINI.md` exist as separate regular files), ask the user in the proposal
  whether to keep them synced, target one authoritative file, or unify via symlink.

### Symlink Preservation (Mandatory)

1. Inspect both the leaf path (`lstat` / `test -L`) and ancestor directories using
   portable `realpath` (or a Node/Python path-resolution fallback rather than
   assuming GNU `readlink -f` on macOS/BSD).
2. Verify the resolved canonical target exists and stays within the intended
   workspace or global config boundary; if it is dangling or resolves outside that
   boundary, stop and ask the user before resolving.
3. Pass the resolved canonical target path explicitly to `Edit`/`Write` — **never
   overwrite a symlink with a plain file** — and verify `readlink` before and
   after editing.

## 5. Mandatory Proposal-First Gate

**Hard gate:** Never modify any rule, skill, or configuration file until the user
explicitly approves the proposal.

Ensure pre-proposal sanitization (secrets, API keys, tokens, PII, and machine-local
home paths redacted) is complete before presenting:

- **Artifact-capable hosts (such as Antigravity):** Write `learning_proposal.md` in
  the conversation's artifact directory with `Summary`, `UserFacing: true`, and
  `RequestFeedback: true` (`request_feedback = true`). **Never** write
  `learning_proposal.md` into the git repository root when an artifact directory is
  unavailable — fall back to inline Markdown in chat.
- **Standard Markdown / CLI hosts:** Present the full proposal as inline Markdown
  in chat and stop for confirmation.

Every proposal must assign explicit numbered item IDs (`[1]`, `[2]`, ...) for
unambiguous partial approval and include:

1. **Classification & Rationale:** Rule vs. Skill, Create vs. Update, `project` vs.
   `global` scope, and gitignore/tracking status.
2. **Root Cause & Pivotal Fix:** Failed attempts vs. verified resolution (and
   verification status).
3. **Target Path(s) & Symlink / Host Check:** Canonical target path(s), resolved
   symlink(s), divergent-file choice (if any), and active host loading check.
4. **Size & Budget Impact:** Current bytes/lines, projected post-edit size,
   active host cap status (verified limit such as Antigravity's 24 KB /
   24,000-byte cap, or `unknown` if undocumented by the active host), expanded
   `@[label](path)` / aggregate budget impact, and any condensation/split plan.
5. **Proposed Diff / Content:** Exact unified diff or fenced content per item ID.
6. **Open Questions & Approval Prompt:** Unresolved scope/intent/target questions
   and prompt to approve all, approve by item ID (`[1]`, `[2]`, ...), request
   changes, or cancel.

### Handling Approval Outcomes

- **Blocking Open Questions unanswered:** If a response approves without resolving
  a blocking Open Question, pause the affected item(s) and ask again before editing.
- **Request changes:** Revise the proposal and re-present for explicit approval.
- **Cancel:** Exit cleanly with zero edits.
- **Headless / subagent invocations:** Emit the proposal and stop; never self-approve.

## 6. Apply & Verify (Only After Explicit Approval)

1. **Pre-apply drift check:** Re-read target file(s) and verify byte size, symlink
   status (`readlink`), and diff context still match the proposal before writing.
2. **Apply only approved items:** Edit only explicitly approved items using their
   canonical target paths; preserve symlinks (`readlink` before and after editing).
3. **Validate syntax, frontmatter & schema:**
   - Parse-check any modified `.json` configs (e.g., `.agents/rules.json`, `opencode.json`).
   - Validate YAML frontmatter on `SKILL.md` (`name`, `description`), scoped rules
     (`paths:`, `trigger`), and command wrappers (`allowed-tools`, `argument-hint`),
     ensuring proper YAML quoting when `description` contains `: ` or special characters.
4. **Re-measure size & budget:** Run post-edit byte checks (`wc -c`) on modified
   **and newly created** files, expanded `@[label](path)` includes, and aggregate
   always-on/unscoped rules budget; confirm rules stay within any verified host
   cap (e.g., **24 KB / 24,000 bytes** on Antigravity) or note `unknown` when
   the active host documents none.
5. **Safety & hygiene scan:** Confirm no secrets, API keys, tokens, PII,
   machine-local home paths, or out-of-scope files were written.
6. **Post-edit repair boundary:** If fixing a post-edit budget or validation failure
   requires altering unapproved lines or creating unapproved files, pause/revert and
   propose a revision first rather than violating the proposal-first gate.

## 7. Failure Modes

- **Skipping the proposal gate** or self-approving in headless/subagent runs.
- **No-op noise** when no verified lesson exists or existing rules already cover it.
- **Blind append over budget or false budget claims** past a verified host cap (such as 24,000 bytes on Antigravity), into truncated aggregate rules, or applying undocumented host caps instead of marking them `unknown`.
- **Broken or dangling symlink** from writing onto a symlink path or assuming GNU `readlink -f`.
- **Wrong host path, unregistered OpenCode rule, or broken YAML/JSON** (unquoted `: ` in `description`, frontmatter on `AGENTS.md`/`GEMINI.md`).
- **Sensitive leakage or silent gitignoring** of credentials, PII, home paths, or unintended `.local.md` commits.
