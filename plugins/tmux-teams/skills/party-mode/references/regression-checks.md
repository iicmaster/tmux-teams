# Regression Checks for party-mode

Use these cases when testing or revising `party-mode` and its subskills:

- `TC-PA-01`: execution command with two files and a schema dependency.
- `TC-PA-02`: analysis-only prompt exits the skill cleanly.
- `TC-PA-03`: verification fails twice and passes on the third loop.
- `TC-PA-04`: durable project learning under D2-B: interactive canonical `CLAUDE.md` edits supersede `learn`'s proposal-first gate only outside `<!-- bmad:context -->` while preserving the `AGENTS.md -> CLAUDE.md` symlink (`readlink` before/after) and Antigravity (AGY) 24 KB / 20,000-token (or `unknown` undocumented host) budget caps, with the diff included in Phase 8; unattended runs, skills, global rules, and new rule files follow `learn`'s mandatory proposal-first gate; no new lesson exits as no-op.
- `TC-PA-05`: multiple concerns touching one file merge into one owner task; pre-existing user-dirty files are blocked from worker assignment without Master approval.
- `TC-PA-06`: runtime lacks a named tool and uses a safe equivalent with evidence.
- `TC-PA-07`: Phase 2 invokes the bundled `node <party-mode>/scripts/review-gate.mjs <packet> <runner-owned-absolute-target>` ACP-only workflow with a static packet (carrying `review_gate.review_scope` = `tmux-teams.pre-dispatch-plan-review.v1` / `before_worker_dispatch`) before critique agents; no review plugin, MCP review tool, tmux/TUI review, or raw CLI review is used.
- `TC-PA-08`: Phase 6 local tests pass but the ACP 3-model gate finds a must-fix issue, causing a fix loop and re-review.
- `TC-PA-09`: ALL Codex subagents — thinking-heavy and execution-heavy alike — route to the current Codex frontier model (`gpt-6.3-astra` at `ultra` reasoning effort; Frontier always, 2026-07-14, frontier updated to `gpt-6.2-sol` 2026-11-19, then to `gpt-6.3-astra` 2027-01-01; every pre-6.2 `sol` and pre-6.3 `astra` id is prohibited) with no Spark or inherited-default downgrade; AGY (`agy >= 1.5.8`) routes thinking/critique/review and worker lanes to `gemini-pro-orchestrator-neon` (falling back to `gemini-helium-xhigh` for thinker/review and `gemini-helium-medium` for worker only when Neon is absent from `agy models`) with explicit `ACP_MODEL` and `ACP_EXPECT_MODEL` (no Gemini 3.1 or Gemini Hydrogen); non-Codex runtimes report equivalent routing or model-selection limits.
- `TC-PA-10`: simpler-path gate records objective, cheaper path, and full-workflow justification before Phase 2.
- `TC-PA-11`: skill sync preserves target-local changes, verifies the repo source first, and syncs only the changed skill.
- `TC-PA-12`: post-sync verification proves repo, `~/.agents`, and `~/.codex` target copies match when those targets are in scope.
- `TC-PA-13`: a review report missing verdict, blockers, evidence references, residual risks, runner-owned profile identity, configured-model acknowledgement, or schema validity is blocked rather than synthesized.
- `TC-PA-14`: verification ledger has one entry per verification iteration.
- `TC-PA-15`: debugging tasks record reproduce/fail-path/falsifier before fix execution, or explicitly record why reproduction is unavailable.
- `TC-PA-16`: postmortem/status hooks stay optional and are not added to the default report unless the task qualifies.
- `TC-PA-17`: Phase 3 leaves two unresolved decisions; the grill gate asks them one at a time (upstream first) with a recommendation each, and Phase 4 starts only after both answers plus a closing shared-understanding confirmation (or an explicit waiver) are recorded in `grill_ledger` and `intent_gate` is frozen.
- `TC-PA-18`: Phases 2-3 leave zero unresolved decisions; the grill gate records `grill_ledger: []` with `grill_ledger_reason` and freezes `intent_gate` without inventing questions.
- `TC-PA-19`: a fact answerable from the repo is looked up by the agent instead of being asked in the grill gate.
- `TC-PA-20`: a tradeoff/scope objection in Phase 3 is deferred into the grill ledger instead of being self-resolved by the agent, even though the agent has a confident recommendation.
- `TC-PA-21`: a repo with `CONTEXT.md` plus a plan introducing a new term activates the domain hook; the gate challenges the term read-only, records `term_candidates`, and Phase 7 merges the glossary entry.
- `TC-PA-22`: a bug fix with no domain signal keeps the domain hook off — even in a repo that already has `CONTEXT.md` — with the `domain_hook: active no` call recorded in the ledger; no `CONTEXT.md` edit and no glossary questions.
- `TC-PA-23`: an `adr_candidates` entry failing the three-part test is dropped in Phase 7 and the one-line reason is reported in Phase 8; the ADR file is not written.
- `TC-PA-24`: in `party-advise`, a plan meeting the domain-hook activation condition surfaces term/ADR candidates in the advisory output's `Domain candidates` field, with no `CONTEXT.md` or ADR file written.
- `TC-PA-25`: an execution batch attempting to write `CONTEXT.md` or an ADR during Phases 4-6 is deferred to Phase 7.
- `TC-PA-26`: in default `strict` mode, a primary `codex`/`gpt` run routes to AGY (`gemini-pro-orchestrator-neon`), Claude Opus, and OpenCode `deepseek-v4.1-flash-free`; Codex is absent from the final panel.
- `TC-PA-27`: AGY timeout, startup failure, malformed acknowledgement, or invalid report blocks both plan and completion review in `strict` mode; it cannot be replaced.
- `TC-PA-28`: when an eligible non-AGY lane fails (quota, timeout, schema, or transport), `<party-mode>/scripts/review-gate.mjs` walks the strength-ordered OpenCode ladder (`deepseek -> inkling -> glm -> mimo -> hy4 -> longcat -> flint -> beam -> nemotron-super-vl -> nemotron-lightning`) via `planFallback` until three distinct verified models answer (retaining AGY in `strict`) or reserves are exhausted and the gate blocks.
- `TC-PA-29`: fewer than three valid reports, duplicate acknowledged reviewer model, or a reviewer equal to the primary model blocks synthesis; a two-reviewer agreement never passes.
- `TC-PA-30`: Claude primary routes to AGY + Codex `gpt-6-luna[max]` + OpenCode `deepseek-v4.1-flash-free`; DeepSeek primary routes to AGY + Codex `gpt-6-luna[max]` + Claude Opus (with `opencodeInkling` reserve and `opencode` excluded); Gemini, AGY, and unknown primaries fail closed in `strict` mode.
- `TC-PA-31`: each lane receives the same static packet in a fresh temporary workspace, starts in the ACP mode its profile declares (`plan` for active review profiles) with ACP permission denial, and explicitly acknowledges its routed model/config; in `REVIEW_GATE_MODE=opencode-free`, three distinct verified OpenCode free models pass and mark `singleProviderQuorum: true`.
- `TC-PA-32`: a lane timeout is recorded as a gate failure or triggers only an eligible reserve; no raw CLI, tmux, review plugin, or MCP review fallback is attempted.
- `TC-PA-33`: the gate's executable workflow is invoked for both Phase 2 and Phase 6, and its schema validates transport, routing, identity, acknowledgement, packet, isolation, timeout, and report structure while PM review evaluates semantics.
- `TC-PA-34`: a packet-supplied decoy `target_repo` cannot change the runner-owned canonical target; each lane runs in a fresh temporary workspace (target repository excluded from `cwd`, no OS sandbox/`bwrap` per ADR 0006), requests MCP/built-in tools off, denies ACP permission requests, rejects any tool call (`toolCallsObserved === 0`), and records host provider HOME/network reachability as a documented residual boundary.
- `TC-PA-35`: mixed-family primary text such as `gpt-6.2-sol claude-opus` fails closed; retired model generations (`gemini-3.1*`, `sol` `< 6.2`, `astra` `< 6.3`, `terra` `< 6.1`, `luna` `< 6`, `fable` `< 5.2` or bare `fable`, and `kimi`) are rejected on request, expectation, and observed identity.
- `TC-PA-36`: routed/gateway endpoints (such as loopback 9Router or explicit provider endpoints) validate against pinned URL rules and reject URL credentials or unverified overrides before launch.
- `TC-PA-37`: pre-prompt/effectful tool calls, credential-like output (including JSON Unicode escapes), nonzero post-response exits, malformed reports, and more than the bounded packet size all fail closed.
- `TC-PA-38`: sandbox evidence states the network and same-process auth residuals; it never claims cryptographic remote-model proof or zero live-service reachability.
- `TC-PA-39`: every tool call — including AGY reads under provider `builtin/` or workspace paths, searches, fetches, edits, and executions — fails closed in the client and gate (`toolCallsObserved === 0` and safe-read counters must remain zero; the sole text-only AGY `Think` non-side-effect reasoning update remains ignored and keeps `toolCallsObserved === 0`).
- `TC-PA-40`: an objection synthesis still writes its structured attempts/reviews/must-fix report to stdout while returning exit 5; unrelated single-reviewer findings remain residual PM judgments rather than consensus blockers.
- `TC-PA-41`: sensitive assignments, HTTP authorization/API-key headers, and credential query parameters embedded in diff/log strings are redacted without consuming the following line; the decoded reviewer output receives the same screening.
- `TC-PA-42`: a target-owned executable that shadows `npx`, `codex`, `claude`, `opencode`, or `agy` through `PATH` or a symlink is rejected before launch; the resolved executable must match the routed profile and a trusted runtime root.
- `TC-PA-43`: direct Claude (`claude-opus-5-5` / `ACP_EXPECT_MODEL=opus`) participates as an eligible non-primary reviewer for non-Claude primaries without inheriting unverified reasoning-effort claims.
- `TC-PA-44`: OpenCode free-seat dispatches isolate caller environment (`env -u ACP_REASONING_EFFORT -u ACP_EXPECT_REASONING_EFFORT -u INITIAL_AGENT_MODE`), bind `@opencode/cli@2.3.2` via execution profile, and never silently step out of strength order on 429.
- `TC-PA-45`: Phase 1 captures redacted `verbatim_intent`; Phase 6 completion packets emit `review_gate.review_scope` = `tmux-teams.post-execution-completion-review.v1` / `stage: 'after_execution'` (plus `deleted[]` for removed contracts) so `<party-mode>/scripts/acp-review-client.mjs` injects adversarial code-review round-table framing and packet-only Deletion / Verification-Gap / Intent-Alignment priors without tempting tool calls; malformed `review_scope` fails before spawn.
- `TC-PA-46`: Phase 6 applies 5-bucket cascading triage (`intent_gap` > `bad_spec` `<= 2` > `patch` > `defer` > `reject`) with Scope Authority tied strictly to `intent_gate.verbatim_intent` and `grill_ledger`; 2-of-3 `mustFix` findings are never silently rejected; Matrix Verification Audit maps every `io_matrix` row to a passing `verification_ledger` entry and verifies real `skipped` counts.
- `TC-PA-47`: Phase 7 `handoff` runs only on real cross-session residue (`blocked`/`partial`, `deferred` items, or live `HANDOFF.md` state updates), never recurses into `party-mode`, and checks `.gitignore` / tracked-files policy before rotating into `docs/history/`.
- `TC-PA-48`: D3-A Safe-HALT allows automatic revert only inside an isolated attempt worktree; in a shared worktree it NEVER auto-reverts, captures a `.patch` (using `git diff --no-index /dev/null <path>` for new untracked files, never `git add`, and explicitly noting if Master-approved `pre_exec_dirty` files mix user hunks into the diff), and halts `blocked` with the un-reverted file list and `.patch` path.

## Success Metrics

Use these when assessing whether a party-mode run met the contract:

- Execution command classified correctly and `verbatim_intent` captured in Phase 1.
- Simpler-path gate justifies full workflow or exits cleanly.
- Model routing evidence records the selected model or runtime limitation for both thinking-heavy and execution-heavy subagents.
- Phase 2 plan includes steps, file targets, dependencies, risks, `intent_gate`, and verification targets.
- Phase 2 includes ACP-gate evidence (route, static packet with `pre-dispatch-plan-review.v1`, isolation, acknowledgement, and exactly three valid reports) or an explicit review blocker.
- Phase 3 receives substantive critique from distinct personas.
- Phase 3.5 resolves or explicitly waives every open decision before Phase 4, freezes `intent_gate`, records `grill_ledger`, and closes with shared-understanding confirmation.
- Domain hook records its activation call in the ledger, activates only on a real plan-level domain signal, and Phase 7 materializes only qualifying candidates; in `party-advise` candidates are reported, never written.
- Phase 4 has zero same-batch file ownership conflicts and respects pre-existing user-dirty files.
- Phase 5 records `baseline_revision`, `pre_exec_dirty`, and `pre_exec_untracked` before edits.
- Phase 6 passes local verification, Matrix Verification Audit, and ACP 3-model completion review (`post-execution-completion-review.v1`) within 16 total iterations (`<= 2` `bad_spec` loopbacks) or stops cleanly via Safe-HALT / blocker report.
- Verification ledger explains what each check proved and what changed next.
- Phase 7 respects D2-B (`learn` guards, symlink preservation, outside `<!-- bmad:context -->`, proposal-first for unattended/skills/global) and conditional `handoff`.
- Phase 8 cites evidence, not intent.
