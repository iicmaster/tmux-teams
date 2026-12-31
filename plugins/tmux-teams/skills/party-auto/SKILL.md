---
name: party-auto
description: "Subskill of party-mode for executing moderately complex, high-risk, multi-file, or production-impacting work. Use when the user explicitly invokes $party-auto or asks to implement, fix, build, ship, execute, apply a plan, or do the work, and multi-agent planning, critique, file ownership, verification, and 3-model review reduce risk. Do not use for pure advice, analysis-only review, brainstorming, or trivial one-step edits; use party-advise instead."
---

# Party Auto Subskill

Use this as the execution lane of `party-mode`.

## Source Of Truth

Before acting, read the sibling `party-mode/SKILL.md` from the same skill root and load its phase references (`references/auto-plan-grill.md`, `references/auto-execute.md`, `references/auto-verify-closeout.md`) as you enter each phase.

Common locations (try in order):

- Sibling: `../party-mode/SKILL.md` relative to this skill's own directory — works in every layout, including plugin installs (e.g. the `tmux-teams` plugin's `skills/` dir)
- Repo source: `skills/shared/party-mode/SKILL.md`
- Installed roots: `$HOME/.agents/skills/party-mode/SKILL.md`, `$HOME/.codex/skills/party-mode/SKILL.md`, `$HOME/.openclaw/skills/party-mode/SKILL.md` (`$HOME/.claude/skills/` may have no copy — Claude Code gets these skills via the `tmux-teams` plugin)

If `party-mode` is unavailable, report the missing umbrella skill and stop instead of reconstructing the workflow from memory.

## Routing

- Continue only when the request is an execution task and the simpler-path gate still justifies Party Mode.
- If the request is advisory, analysis-only, or review-only, switch to `party-advise`.
- Preserve the `party-mode` contracts: Thai user-facing output, `verbatim_intent` capture in Phase 1, user-change protection + pre-execution dirty snapshot (`baseline_revision`, `pre_exec_dirty`, `pre_exec_untracked`), bundled ACP-only 3-model plan/completion review through `node <party-mode>/scripts/review-gate.mjs <packet> <runner-owned-absolute-target>` with runner-owned `review_scope` (`pre-dispatch-plan-review.v1` / `post-execution-completion-review.v1`) and D1-A stage-specific round-table framing, exact-three validation (`strict` AGY-required default or `REVIEW_GATE_MODE=opencode-free`), grill gate (Phase 3.5 interview + freezing `intent_gate` after Master confirmation), verification ledger + Matrix Verification Audit, 5-bucket cascading triage (`intent_gap` > `bad_spec` `<= 2` > `patch` > `defer` > `reject`) within max 16 total verify iterations, D3-A dirty-tree Safe-HALT, D2-B `learn` + conditional `handoff` closeout in Phase 7, and no auto-push. Do not replace the review gate with plugins, MCP review tools, tmux/TUI review, raw CLI review, or a two-reviewer fallback.
- **Reviewer seats (Master 2026-11-17; seat/ladder changed Master 2026-11-18):** each of the three gate lanes is prompted inside the gate with a stage-specific `bmad-party-mode` round-table framing (`agy-advisor` default seat `gemini-pro-orchestrator-neon` or `gemini-helium-xhigh` fallback when `agy models` lacks it; `codex-advisor[luna]` `gpt-6-luna[max]`; `oc-advisor` `deepseek-v4.1-flash-free`; `claude-opus-5-5` / `opus` when primary is non-Claude), while the gate keeps its own transport, isolation, acknowledgement, and closed-schema JSON checks. Three seats must be distinct by acknowledged MODEL. In `strict` mode AGY failure blocks after primaries settle without substitution; failed non-AGY lanes walk the OpenCode ladder `deepseek -> inkling -> glm -> mimo -> hy4 -> longcat -> flint -> beam -> nemotron-super-vl -> nemotron-lightning` via `planFallback` until three distinct models answer or reserves exhaust.
- **Party circle selection by work type:** Follow the `Party Selection by Work Type` table in `../party-mode/SKILL.md` by setting `review_gate.party_type` (`plan_critique`, `code_review`, `security_audit`, `ux_product`, `release_ops`) — plus optional `review_gate.party_roster` for saved `--party <id>` rosters — so all three review models deliberate in the matching `bmad-party-mode` circle.
- **Tiered 3-model fallback mode (`REVIEW_GATE_MODE=tiered`, default for `task-run` / `party-auto` automation):** seats `astra + neon + opus` (`codexAstra`, `agy`, `claude` at `REVIEW_GATE_TIER=default`), and on any lane failure walks the 3×3 paid matrix (`top`: `astra / carbon / fable`; `default`: `astra / neon / opus`; `base`: `luna / helium / sonnet`)—first within the failed provider (`default -> base -> top`, never retrying a failed seat, so Codex walks `astra -> luna`), then cross-mixing the remaining paid seats to keep 3 distinct models—and only pulls OpenCode free seats (`deepseek -> inkling -> mimo -> ...`) to fill missing slots when the paid matrix cannot form 3 distinct reviewers (reporting `singleProviderQuorum: true` if all 3 final seats come from one provider).
- **Free-only opt-in mode (`REVIEW_GATE_MODE=opencode-free`):** for fresh machines bootstrapped with `tmux-teams:tmux-teams-setup` (`bmad-method` + OpenCode v2 only), opt in with `REVIEW_GATE_MODE=opencode-free` to seat three distinct verified free OpenCode models (`deepseek-v4.1-flash-free`, `inkling-2-small-free`, `mimo-v2.6-flash-free`) and label `singleProviderQuorum: true`. `REVIEW_GATE_MODE=strict` remains available when strict AGY-mandatory policy is explicitly requested.
