---
name: party-mode
description: "Umbrella workflow for Party Mode with two subskills: party-auto for executing moderately complex/high-risk work with planning, multi-agent critique, grill-gate decision interview, file ownership, verification, and 3-model review; party-advise for read-only advice, plan critique, architecture/tradeoff review, risk analysis, or recommendations without implementation. Use when the user explicitly invokes $party-mode, $party-auto, $party-advise, asks for Party Mode, or asks to choose between executing and advising."
---

# Party Mode Workflow

Use `party-mode` as a deliberate orchestration umbrella, not as the default answer style.
Route each request to one of its subskills:

- `party-auto`: execute work when multi-agent planning, critique, file ownership, and verification materially reduce risk.
- `party-advise`: advise, critique, or recommend without editing files or taking implementation actions.

If invoked through a subskill wrapper, read this `party-mode` skill and follow the matching lane.

## Language Contract

- Use Thai for all user-facing progress and final reports.
- Keep code identifiers, command names, file paths, and tool names unchanged.
- Write short, structured status updates: phase, result, blocker, or decision needed.
- Prefer stable labels and checklists over narrative prose. Tie every completion claim to evidence.

## Canonical Terms & Gate Contracts

- `external review` is the mandatory `3-model review` at Phase 2 and Phase 6. It is a **bundled JavaScript ACP-only workflow**, never a tmux/TUI review, review plugin, MCP tool, or raw CLI invocation.
- Run it only through `node <party-mode>/scripts/review-gate.mjs <static-packet.json> <absolute-target-repository> > <review-report.json>`. Capture the trusted target path independently; never put `target_repo` in the packet.
- **Zero-tool & no-OS-sandbox isolation (ADR 0006):** No `bwrap` OS sandbox exists; isolation is enforced by the runner via a fresh temporary workspace, MCP/built-in tools off, all ACP permissions denied, `toolCallsObserved === 0` (every tool call including AGY reads fails closed), parent-verified endpoint pins, bidirectional packet redaction, and non-shadowed runtime executables. Host provider `HOME` and network remain readable residual boundaries. See `references/transport-rationale.md` for measured incident notes.
- **Packet hygiene & scope:** Packets must carry `primary` (or `primaryProfile` / `primary_model`), forbid tool calls in their own words, mark elisions explicitly, and request runner-owned `review_gate.review_scope` (`tmux-teams.pre-dispatch-plan-review.v1` at Phase 2; `tmux-teams.post-execution-completion-review.v1` at Phase 6). Under D1-A, `<party-mode>/scripts/acp-review-client.mjs` injects stage-specific round-table framing automatically with zero external Python/`uv` dependency.
- **Exact-three quorum:** Valid panels require **exactly three** structurally valid ACP reports with distinct acknowledged models from the primary. In default `strict` mode, AGY is mandatory and cannot be replaced on failure. Under explicit runner/CLI `REVIEW_GATE_MODE=opencode-free`, three distinct verified OpenCode free models (`deepseek-v4.1-flash-free`, `inkling-2-small-free`, `mimo-v2.6-flash-free`) sit without AGY (`singleProviderQuorum: true`).

| Primary family | Final reviewers (`strict`) | OpenCode reserve ladder |
|---|---|---|
| OpenAI / Codex / `gpt-*` | AGY (`gemini-pro-orchestrator-neon`) + Claude Opus + OC `deepseek-v4.1-flash-free` | `deepseek -> inkling -> glm -> mimo -> hy4 -> longcat -> flint -> beam -> nemotron-super-vl -> nemotron-lightning`; then block and ask Master |
| Claude | AGY + Codex `gpt-6-luna[max]` + OC `deepseek-v4.1-flash-free` | same opencode ladder |
| Deepseek | AGY + Codex `gpt-6-luna[max]` + Claude Opus | `inkling-2-small-free` -> next ladder rung (`deepseek-v4.1-flash-free` excluded) |
| Gemini / AGY / unknown | fail closed (`strict`) | none |

- **Gate output & blocked reports:** Exit `0` = gate passed (`2` input, `3` transport/lane, `4` malformed review, `5` policy/synthesis). Any post-launch blocker still writes a structured `blocked` JSON report (`attempts[]` with `stage`, `reason`, `action`, `stderrDigest`, `stderrBytes`; `substitution`). Read `action` before retrying.
- **Synthesis floor:** Two or more of the final three reviewers raising the same finding is machine `mustFix` (`<party-mode>/scripts/review-policy.mjs`) and cannot be silently dropped. PM reads all findings and judges semantic correctness. Use `blocked` for any gate failure.
- **`grill gate`:** After Phase 2–3 analysis and before Phase 4 execution, interview Master about every unresolved decision **one question at a time** (with recommended answer + reason) until resolved and confirmed. Look up repo/docs/runtime facts yourself; never ask discoverable facts, and never let model consensus substitute for Master's tradeoff/priority calls.
- **`domain hook`:** Conditional add-on to `grill gate`, active only on real plan-level domain signals touching `CONTEXT.md` / `docs/adr/`. Read-only during the gate; materialized only in Phase 7 (`CONTEXT.md` glossary-only; ADR only when hard-to-reverse + surprising + real tradeoff).

## Non-Negotiables (Contract with Master)

1. MUST NOT claim "เสร็จ" without task-appropriate verification.
2. MUST NOT ask Master to run commands the agent can run.
3. MUST NOT auto-push to git remotes.
4. MUST protect user changes: inspect dirty worktree state before edits and never revert unrelated or pre-existing user-dirty changes.
5. MUST keep human-facing output in Thai.
6. MUST hard-stop the verify loop at 16 iterations total (with `<= 2` `bad_spec` loopbacks) and report the blocker.
7. MUST run the simpler-path gate before expanding into full multi-agent execution.
8. MUST run the bundled ACP-only **3-model review** (`node <party-mode>/scripts/review-gate.mjs <packet> <runner-owned-absolute-target>`) for **plan review (Phase 2)** and **completion review (Phase 6)**; any gate error, AGY failure in `strict`, collision, timeout, or `< 3` valid reports is `blocked`.
9. MUST preserve installed target changes before sync: diff target copies, integrate intentional target-only changes, verify the repo source, then sync.
10. SHOULD report only milestones, blockers, risks, decisions, and evidence. Do not narrate keystrokes.
11. MUST run the `grill gate` (Phase 3.5) after analysis and before execution, freezing `intent_gate` once Master confirms shared understanding (unless explicitly waived).

## Mode Routing & Activation Gates

Activate `party-mode` when explicitly invoked (`$party-mode`, `$party-auto`, `$party-advise`), asked for Party Mode, or matched by task complexity:

- **`party-auto`:** Execution verbs (`ทำ`, `implement`, `สร้าง`, `fix`, `build`, `ship`, `execute`, `ดำเนินการ`, `apply the plan`) + complexity signal (multi-file, high risk, production impact, unclear boundary, parallel agents) or explicit `$party-auto`.
- **`party-advise`:** Read-only advisory work (`แนะนำ`, `ช่วยคิด`, `คิดยังไง`, `review plan`, `advise`, `critique`, `tradeoff`, `risk analysis`) or explicit `$party-advise`. Never edits files or runs implementation commands.
- Exit cleanly for simple factual questions or trivial one-step edits unless `$party-mode` was explicit.

**Simpler-path gate (Phase 1/2):** State the objective in one sentence; check whether a direct single-agent edit/answer/no-op suffices; continue full `party-auto` only when complexity still justifies it or Master requested it.

**Too-big ceiling (`wayfinder` gate):** If work spans multiple sessions AND the route is still foggy, do not charge with `party-auto`. Chart a lightweight map (`PLAN.md` or pinned issue) and resolve one decision per session via `party-advise` + `grill gate`.

## Party Advise Mode

1. MUST NOT edit files, sync targets, create commits, or run implementation commands.
2. MAY inspect repo files, diffs, logs, docs, or non-destructive command output.
3. SHOULD run the 3-model review for high-risk, architectural, or explicitly adversarial critiques; MAY skip for simple advice (report lighter path).
4. MUST separate facts, assumptions, options, recommendation, risks, and open questions, and apply `domain hook` read-only when active.

```text
Party Advise:
- Objective: <what the user is deciding or evaluating>
- Evidence: <files, commands, docs, or user-provided facts used>
- Options: <viable paths and tradeoffs>
- Recommendation: <preferred path and why>
- Risks: <material risks or unknowns>
- Domain candidates: <term/ADR candidates from the domain hook, or "none — hook off">
- 3-model review: <per-lane verdict or "not run: lighter path">
- Next: <stay advisory | switch to party-auto when execution is requested>
```

## Team Size & Subagent Model Routing

- **Critique team size:** Minimum `3`, default `5`, scale up for cross-cutting/high-risk work. Draw personas from `_bmad/_config/agent-manifest.csv` when present, else synthesize distinct roles.
- **Party Selection by Work Type:** Choose the party circle (both interactive/advisor `--party <id>` and 3-model gate `review_gate.party_type`) to fit the nature of the work (explicit `--party <id>` / `review_gate.party_roster` overrides the default):

| Work Type | Saved Party / Preset | 3-Model Gate `review_gate.party_type` | Primary Focus & Dissent Axis |
|---|---|---|---|
| Plan / architecture / tradeoff / options | `--party anti-consensus-club` | `plan_critique` | Hidden assumptions, sequencing, cheaper alternatives, no forced consensus |
| Code diff / bugfix / refactor / tests | `--party code-review-crew` | `code_review` | Correctness, deletions, regressions, verification gaps |
| Auth / tokens / symlinks / sandbox / security | `--party code-review-crew` | `security_audit` | Trust boundaries, path confinement, secret handling, fail-closed invariants |
| UX / UI / dashboard / copy / product fit | `installed` (PM, Sally, Mary, Winston, Amelia) | `ux_product` | User flow clarity, edge states, copy/a11y, requirement alignment |
| Release / deploy / migration / rollback / CI | `installed` or `code-review-crew` | `release_ops` | Release safety, migrations, backwards compatibility, rollback path |
- **Frontier always (Master 2026-07-14):**
  - **ALL Codex subagents** (thinking & execution): `gpt-6.3-astra` at `ultra` reasoning effort, passed explicitly via `ACP_MODEL` and `ACP_REASONING_EFFORT` (+ `ACP_EXPECT_*`). Never inherit defaults or route to Spark / pre-6.2 aliases / pre-6.3 `astra` aliases.
  - **ALL Claude subagents:** Opus at maximum reasoning effort.
  - **ALL AGY / Gemini subagents (`agy >= 1.5.8`):** `gemini-pro-orchestrator-neon` (Master 2026-11-19). Fall back only when `agy models` succeeds and lacks it via `node <plugin-root>/skills/tmux-teams/scripts/agy-seat-fallback.mjs default <thinker|worker>` (`gemini-helium-xhigh` thinker / `gemini-helium-medium` worker). Always pass `ACP_MODEL` and `ACP_EXPECT_MODEL`. Gemini 3.1 and Gemini Hydrogen variants are prohibited. Never fall back on 429/quota.
  - **Other runtimes:** Map to best available frontier thinking / fast execution model and report limitations honestly.

## Runtime Adapter

| Abstract action | Claude Code | Codex | OpenClaw / other |
|---|---|---|---|
| Spawn critique agents | `Agent` tool | native subagents | runtime dispatch mechanism |
| Track tasks | `TaskCreate` / `TaskUpdate` | plan/checklist updates | runtime task tracker |
| Edit files | `Edit` / file tools | `apply_patch` or repo tools | runtime-safe file editor |
| Browser verification | Chrome DevTools MCP | Browser/Playwright tool | equivalent verification |
| External 3-model review | `node <party-mode>/scripts/review-gate.mjs <packet> <runner-owned-absolute-target>` | same bundled gate | same gate when supported, else fail closed |
| Grill gate | `AskUserQuestion` | CLI question | interactive question channel |
| Targeted skill sync | copy changed skill after verify | copy changed skill after verify | equivalent targeted sync |

## Party Auto Phase Map (Load Phase References on Entry)

Execute phases in order and read each phase's reference file in full when entering that phase:

- **Phases 1–3.5 (`references/auto-plan-grill.md`):**
  - **Phase 1 RECEIVE:** Confirm scope in one Thai sentence; capture `verbatim_intent` (redacted before external egress).
  - **Phase 2 PLAN:** Run `sqthink` + ACP 3-model plan review (`review_scope`: `tmux-teams.pre-dispatch-plan-review.v1` / `before_worker_dispatch`), produce unified `intent_gate` + plan YAML.
  - **Phase 3 VALIDATE:** 3–5 concurrent critique personas; defer genuine Master decisions to Phase 3.5.
  - **Phase 3.5 GRILL:** Ask unresolved decisions one at a time; confirm shared understanding; freeze `intent_gate` (`objective`, `verbatim_intent`, `boundaries`, optional `io_matrix`) as read-only.
- **Phases 4–5 (`references/auto-execute.md`):**
  - **Phase 4 DIVIDE:** One writer per file per batch + dirty-file guard (never assign user-dirty files without approval).
  - **Phase 5 EXECUTE:** Snapshot `baseline_revision`, `pre_exec_dirty`, and `pre_exec_untracked` before dispatching workers; run non-conflicting parallel batches.
- **Phases 6–8 (`references/auto-verify-closeout.md`):**
  - **Phase 6 VERIFY:** Run local verification + Matrix Verification Audit (`verification_ledger` + real `skipped` count) + ACP 3-model completion review (`review_scope`: `tmux-teams.post-execution-completion-review.v1` / `after_execution`, `deleted[]`, redacted `verbatim_intent`); triage in 5 cascading buckets (`intent_gap` > `bad_spec` `<= 2` > `patch` > `defer` > `reject`) with Scope Authority (`verbatim_intent` + `grill_ledger`); apply D3-A dirty-tree-safe rollback / Safe-HALT.
  - **Phase 7 CLOSEOUT:** D2-B `learn` integration (one-way reference to `../learn/SKILL.md`: Master's D2-B standing directive supersedes `learn`'s proposal-first gate ONLY for interactive canonical `CLAUDE.md` edits outside `<!-- bmad:context -->` with `readlink`, AGY 24 KB / 20k-token or `unknown` host budget guards, and sanitization; `learn`'s mandatory proposal-first gate controls for unattended/waived runs, skills, global rules, and new rule files; No-op exit) + conditional `../handoff/SKILL.md` (only on cross-session residue, no recursion, `.gitignore` archive guard) + Domain Hook materialization.
  - **Phase 8 REPORT:** Structured Thai report (`Shipped`, `Evidence`, `Deferrals`, `Instruction Diff / Proposals`, `Handoff`, `Blockers`, `Risks`, `Decisions Needed`).

## Regression Checks & Failure Modes

- Regression catalog `TC-PA-01`..`TC-PA-48` and Success Metrics live in `references/regression-checks.md`.
- **Failure Modes:** silent scope creep; mis-triggering `party-auto` on analysis-only requests; persona drift; skipped verification or ledger theater; exceeding 16 verify / 2 `bad_spec` iterations; same-batch write conflicts; dirty-file overwrite; delegating commands back to Master; review/schema theater; degraded `< 3` panel or AGY failure pass; identity collision; transport escape; tool-call / isolation leak; model-routing drift; question dump or gate bypass in Grill; weakening frozen `intent_gate` or test expectations; breaking `AGENTS.md` symlink or editing inside `<!-- bmad:context -->`; recursive or unconditional `handoff`; premature domain writes before Phase 7.
