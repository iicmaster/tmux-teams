# Party Auto — Phases 6 to 8 (Verify, Triage, Closeout, Report)

Load this reference during Phases 6–8 of `party-auto`. Core contracts and blocked-report details live in `../SKILL.md`.

## Phase 6: VERIFY (max 16 total iterations + ACP 3-model completion gate)

### 1. Discover Verification Surfaces & Run Checks

Inspect `package.json`, `composer.json`, `Makefile`, CI config, README/docs, and existing test/lint scripts, then verify by task type:

| Task type | Verification method |
|---|---|
| UI / Livewire / Blade | Browser navigation + screenshot + console check |
| CSS / Tailwind change | `npm run build`, refresh browser, capture screenshot |
| Config / env / cleanup | `git ls-files`, `rg`, schema or config inspection |
| Python worker | Run script + assert exit 0 + inspect output shape |
| Laravel command | `php artisan <cmd>` and inspect output |
| Docs | grep consistency + markdown/render sanity check |
| DB migration | Migration status + schema inspection |
| Tests | Project test runner and parse exact counts |
| Unknown task type | Derive a smoke test from changed files and report limitation |

Record one `verification_ledger` entry per check:

```yaml
verification_ledger:
  - check: <command, browser action, schema inspection, or review>
    result: <pass|fail|blocked>
    ruled_in: <what this proves>
    ruled_out: <what this disproves>
    next_action: <continue|fix|retry|block>
```

### 2. Matrix Verification Audit (when `intent_gate.io_matrix` exists)

- Every row in `intent_gate.io_matrix` MUST map to at least one `verification_ledger` entry with `result: pass`.
- For test-backed rows, verify the exact runner summary (including `skipped`/`filtered` counts — e.g. `node --test` baseline `skipped 6` in this repo). A skipped, disabled, or mocked-away test counts as **missing**, not passing.
- **Never weaken a test expectation to match buggy code.** Fix the implementation, or route genuine matrix contradictions to `intent_gap`.

### 3. ACP-Only 3-Model Completion Review

Build a static completion packet containing:
- `primary`
- Redacted `verbatim_intent` and resolved `grill_ledger` decisions
- Changed files, relevant diffs (compute new untracked diffs via `git diff --no-index /dev/null <path>` — never `git add`), and a bounded `deleted[]` array (`location`, `removed`, `context`) whenever meaningful code/contracts were removed
- Actual verification output (commands, counts, skips), known risks, and `acceptance_criteria`
- Runner-enforced scope contract:
  ```json
  "review_gate": {
    "review_scope": {
      "schema": "tmux-teams.post-execution-completion-review.v1",
      "stage": "after_execution"
    }
  }
  ```

Invoke with the runner-owned expected stage bound:

```bash
REVIEW_GATE_EXPECTED_STAGE=after_execution \
node <party-mode>/scripts/review-gate.mjs <static-packet.json> <absolute-target-repository> > <review-report.json>
```

Under D1-A, `<party-mode>/scripts/acp-review-client.mjs` frames `after_execution` as an adversarial code-review round-table and injects three packet-only priors (Deletion Check, Verification-Gap Check, Intent Alignment Check) with explicit zero-tool rules. Do not treat schema validity or exit 0 as semantic approval; the PM evaluates every finding and assigns final severity (`high`, `medium`, `low`).

### 4. Five-Bucket Cascading Triage & Loop Control

Retain the machine floor: **2-of-3 matching findings are `mustFix`** (`<party-mode>/scripts/review-policy.mjs`) and **cannot be silently dropped into `reject`**. Classify every verified finding in cascading priority:

1. **`intent_gap`** (highest priority): Unresolved ambiguity or contradiction inside frozen `intent_gate`.
   - *Interactive run:* Stop code edits and return to Phase 3.5 GRILL to resolve with Master.
   - *Unattended / waived run:* Trigger **Safe-HALT** below.
2. **`bad_spec`**: Code matches a flawed plan/step or diverged from `intent_gate` because the plan was incomplete.
   - Extract `KEEP` instructions (working behavior that must survive re-derivation).
   - Perform **D3-A dirty-tree-safe rollback** (below), amend plan/steps *outside* frozen `intent_gate`, log the amendment in `spec_change_log`, and re-run Phases 4–5 (re-visiting Phase 2/3/3.5 if plan assumptions or Master decisions changed).
   - **Cap `bad_spec` loopbacks at `<= 2`** inside the **16-iteration total verify cap**. Exceeding either cap stops and reports `blocked`.
3. **`patch`**: Localized code/test defect fixable without changing `intent_gate` or plan architecture. Fix, re-run local verification + 3-model completion review, increment iteration count.
4. **`defer`**: Verified pre-existing issue not caused by this change. Record `{ summary, evidence, location, severity }` for Phase 7/8 (`handoff` / `REPORT`). If a 2-of-3 `mustFix` finding falls here, document the pre-existing evidence explicitly and confirm deferral with Master before treating the gate as clear.
5. **`reject`**: Verified noise / false positive (only for non-`mustFix` findings, with a recorded one-line reason).

**Scope Authority rule:** Never classify a finding as out-of-scope (`defer`/`reject`) merely because the Phase 2 plan or current diff omitted it. Scope authority belongs solely to `intent_gate.verbatim_intent`, `intent_gate.boundaries`, and `grill_ledger`.

### 5. D3-A Safe Rollback & Unattended Safe-HALT

When `bad_spec` rollback or unattended (`grill` waived) `intent_gap` triggers:

1. **Isolated attempt worktree vs. shared worktree:**
   - **Auto-revert allowed ONLY** inside an **isolated attempt worktree** created specifically for the attempt (where no user edits share the checkout).
   - **In any shared worktree** (the default `party-auto` checkout): **NEVER auto-revert** any tracked or untracked file (a byte check in a shared checkout cannot rule out a concurrent user edit between check and revert).
2. Capture a diff `.patch` (`git diff HEAD -- <touched-paths>` plus `git diff --no-index /dev/null <new-untracked-path>` for newly created files — never `git add`) and save it in a scratch/artifact directory outside tracked repo paths.
   - Label the `.patch` honestly: if any touched file was in `pre_exec_dirty` (approved by Master in Phase 4), note explicitly that the diff from `HEAD` contains pre-existing user hunks mixed with agent changes rather than calling it strictly agent-only.
3. In a shared worktree (or whenever any rollback precondition is uncertain), leave all files untouched and **HALT `blocked`** reporting:
   - the `.patch` file path (and whether any `pre_exec_dirty` files are mixed into it),
   - the exact list of un-reverted touched files, and
   - the unresolved `intent_gap` questions or `bad_spec` blocker.

### Targeted Skill Sync Contract

- Applies only when the task changes a skill and asks to install/sync it.
- Diff target copies first and preserve intentional target-only changes; verify the repo `SKILL.md` before copying.
- Sync only the changed skill directory unless Master asked for broad sync; include `~/.codex/skills/<skill-name>/` only when Codex is in scope, and verify with `diff -q` or checksum afterward.

## Phase 7: CLOSEOUT (`learn` + Conditional `handoff` + Domain Hook)

Do **NOT** modify `../learn/SKILL.md` or `../handoff/SKILL.md`; reference them one-way from this closeout flow.

### 1. Learning & Project Instructions (D2-B)

**Precedence contract:** Master's D2-B standing directive supersedes `../learn/SKILL.md`'s mandatory proposal-first gate **ONLY** for **interactive** edits to canonical project `CLAUDE.md` strictly outside managed blocks (`<!-- bmad:context --> ... <!-- /bmad:context -->`), reusing `../learn/SKILL.md`'s safety guards (sanitization, symlink preservation, host budget check, no-op exit) directly without invoking `learn`'s approval gate. For **all other targets** — unattended/waived runs, skills, global rules, new rule files, or broad policy changes — `../learn/SKILL.md`'s mandatory proposal-first gate controls.

- **No-Op Exit:** If the run produced no reusable lesson, constraint, or verified fix beyond existing docs, make zero instruction edits and report `ไม่มี durable instruction change`.
- **Interactive narrow auto-apply (`CLAUDE.md` only):** Permitted **only** for canonical project `CLAUDE.md` during an **interactive** run when ALL guards pass:
  1. **Symlink preservation:** Resolve canonical target via portable `realpath` and verify `readlink` before and after editing — never write directly onto symlink `AGENTS.md` (atomic rename replaces the symlink with a plain file).
  2. **Managed-block guard:** Never edit inside `<!-- bmad:context --> ... <!-- /bmad:context -->` (those edits are overwritten on refresh); place manual durable guidance outside markers or run the proper context refresh.
  3. **Host budget & sanitization:** Measure bytes (`wc -c`); on **Antigravity (AGY)** keep each rule file under `24 KB (24,000 bytes)` and stay within AGY's `20,000-token` aggregate rules budget (treat hosts that do not document a limit as `unknown` without inventing thresholds). Never blindly append over budget; redact secrets/PII/machine-local home paths, and avoid stale names (use `CLAUDE.local.md`, never `.Codex.local.md`).
  4. **Diff transparency:** Include the exact instruction diff in Phase 8.
- **Mandatory proposal-first gate:** For **unattended/waived runs**, skill edits, global rules, new rule files, or broad policy changes, **do not edit any file** — emit numbered proposals (`[1]`, `[2]`, ...) in Phase 8 (or `learning_proposal.md` in the artifact dir) and wait for Master's explicit approval.

### 2. Conditional `handoff`

Run `../handoff/SKILL.md` **ONLY** when real cross-session residue exists:
- Exit status is `blocked` or `partial`, OR
- `deferred` findings remain non-empty, OR
- Work in this run materially changed live state already tracked in `HANDOFF.md`.

**Never** trigger `handoff` merely because `HANDOFF.md` exists on disk. When triggered from inside `party-auto`:
- Compose concisely with `bmad-party-mode` (or direct synthesis without recursing back into `party-auto`).
- Respect `HANDOFF.md`'s 32 KiB target / 48 KiB hard ceiling (`wc -c HANDOFF.md`), owner-block boundaries, `file:line` precision, and `READ THIS FIRST`, `HOW TO VERIFY`, `STATE`, `DO NOT`, `DECIDED`, `UNPROVEN`, `WHERE THINGS LIVE`.
- **Archive-policy check:** Before rotating overflow into `docs/history/handoff-archive-YYYYMMDD.md`, check `.gitignore` and repo tracked-files policy. If `/docs/` is gitignored (as in `tmux-teams`), do NOT create a committed pointer to an ignored archive — use a machine-local sidecar (flagged machine-local) or prompt Master to compact `HANDOFF.md`.

### 3. Domain Hook Materialization

Only when `grill_ledger` recorded `term_candidates` or `adr_candidates`:
- Merge `term_candidates` into `CONTEXT.md` (glossary-only, no implementation details).
- Write `docs/adr/NNNN-<slug>.md` (or repo-sanctioned ADR path) only for `adr_candidates` passing all three criteria (hard to reverse, surprising without context, real tradeoff); drop others with a one-line reason in Phase 8.

## Phase 8: REPORT (Thai)

```text
Shipped:
- <file path + line ref>: <what changed>

Evidence:
- <command/test/screenshot/schema check>: <result>
- <3-model ACP gate (review-gate.mjs)>: <route, packet/isolation evidence, acknowledged identities, per-lane verdict, matching-finding synthesis, or blocker>
- <verification ledger & matrix audit>: <key checks and decisions>

Deferrals:
- <none or structured deferred items>

Instruction Diff / Proposals:
<CLAUDE.md diff, numbered [1]/[2] learn proposals, or "ไม่มี durable instruction change">

Handoff:
<updated HANDOFF.md wc -c + summary, or "no handoff needed">

Blockers:
- <none or blocker / Safe-HALT patch path + overlapping dirty files>

Risks:
- <material residual risk only>

Decisions Needed:
- <none or options>
```

Optional closeout hooks: concise `post-mortem` handoff for validated incident root causes; `management-talk` only when Master asks for stakeholder framing. Do not narrate agent chatter or cleanup steps.
