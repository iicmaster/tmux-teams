# Party Auto — Phases 1 to 3.5 (Receive, Plan, Validate, Grill)

Load this reference during Phases 1–3.5 of `party-auto`. Core contracts and routing tables live in `../SKILL.md`.

## Phase 1: RECEIVE

1. Confirm the command in one Thai sentence:
   ```text
   เริ่ม party-auto: Phase 1 RECEIVE -> <one-sentence scope confirmation>
   ```
2. Capture `verbatim_intent` directly from Master's original request (without paraphrasing away constraints or surface expectations). Redact secrets, tokens, PII, and machine-local home paths before placing `verbatim_intent` into any external review packet.
3. Derive scope from context. Ask at most one targeted question only when the execution target is genuinely ambiguous; deeper decision questions belong to Phase 3.5 GRILL.

## Phase 2: PLAN (`sqthink` + ACP-only 3-model review)

1. Invoke `sqthink` skill for structured planning (or apply `sqthink`-style structured reasoning inline).
2. Record the simpler-path gate result in `intent_gate`.
3. Run the mandatory **3-model plan review** before Phase 3 with the runner-owned expected stage bound:
   ```bash
   REVIEW_GATE_EXPECTED_STAGE=before_worker_dispatch \
   node <party-mode>/scripts/review-gate.mjs <static-packet.json> <absolute-target-repository> > <review-report.json>
   ```
   - Capture `<absolute-target-repository>` independently; never put `target_repo` inside the packet.
   - Include `primary`, redacted `verbatim_intent`, user constraints, proposed plan YAML, current repo/runtime assumptions, explicit ask (`find blocking plan flaws, missing dependencies, unsafe sequencing, verification gaps, and cheaper equivalent paths`), and the runner-enforced scope contract:
     ```json
     "review_gate": {
       "review_scope": {
         "schema": "tmux-teams.pre-dispatch-plan-review.v1",
         "stage": "before_worker_dispatch"
       }
     }
     ```
   - Notice: under D1-A, `<party-mode>/scripts/acp-review-client.mjs` automatically frames `before_worker_dispatch` as an anti-consensus plan-critique round-table inside each lane (no external Python/`uv` resolver is invoked).
4. Validate exactly three distinct acknowledged models (AGY required in default `strict` mode; `REVIEW_GATE_MODE=opencode-free` only on explicit runner/CLI opt-in).
5. If two or more final reviewers raise the same objection, revise the Phase 2 plan before Phase 3. If AGY fails in `strict` mode or fewer than three valid reports return, mark `blocked`.

### Unified Plan & Contract Schema

```yaml
intent_gate:
  objective: <one-sentence actual objective>
  verbatim_intent: <Master's original request — redacted before external egress>
  simpler_path: <direct edit|single-agent|no-op|none>
  party_auto_justification: <why full workflow is still warranted>
  boundaries:
    always: [<invariant rules>]
    block_if: [<decisions requiring Master input>]
    never: [<non-goals and forbidden approaches>]
  io_matrix: # omit entirely when no meaningful I/O or state-transition scenarios exist
    - scenario: <name>
      input_state: <input or precondition>
      expected: <observable outcome at outermost surface>
      error_handling: <expected failure behavior>
  frozen_after_grill: false # flipped to true once Phase 3.5 closes
steps:
  - id: P1
    goal: <short action>
    files: [<path or unknown>]
    domain: <backend|frontend|db|docs|ops|test|security|other>
dependencies:
  - before: P1
    after: P2
parallel_batches:
  - [P1, P3]
risks:
  - <risk and mitigation>
verification_targets:
  - <command, test, screenshot, schema check, or manual evidence>
three_model_plan_review:
  transport: acp
  command: node <party-mode>/scripts/review-gate.mjs <packet> <absolute-target-repository>
  packet: <static packet path or digest>
  target_repository: <runner-owned canonical absolute path>
  primary: <acknowledged primary model/profile>
  workspace: <temporary isolated workspace path or digest>
  reviewers:
    - lane: agy
      model: <acknowledged routed model>
      profile: <acknowledged routed profile>
      verdict: <pass|objections>
    - lane: <codex-luna|oc-deepseek|claude-opus|ladder reserve>
      model: <acknowledged routed model>
      profile: <acknowledged routed profile>
      verdict: <pass|objections>
    - lane: <oc-deepseek|claude-opus|ladder reserve>
      model: <acknowledged routed model>
      profile: <acknowledged routed profile>
      verdict: <pass|objections>
  structural_status: <valid|blocked>
  synthesis: <two-or-more matching findings are must-fix>
  result: <pass|revised|blocked>
  notes:
    - <failure/replacement/PM decision, with the lane(s) that raised it>
evidence_ledger:
  - observation: <fact gathered before execution>
    implication: <what it proves or changes in the plan>
debug_discipline:
  applies: <yes|no>
  reproduce: <command, failing path, or none>
  fail_path: <entry point -> affected files -> side effect>
  falsifier: <what would prove the hypothesis wrong>
```

**Debug task add-on:** Applies only to bug, failure, regression, or incident work. Do not propose a fix until the failure is reproduced or the limitation is explicitly recorded; track hypotheses via `evidence_ledger`.

## Phase 3: VALIDATE (parallel critique)

1. Spawn 3–5 critique agents in one concurrent batch when the runtime supports it. If runtime limits prevent 3 critique agents, report the limit, run the maximum safe number alongside inline critique or the 3-model review, and do not claim full parallel critique.
2. Follow the Subagent Model Routing rules in `../SKILL.md` (`gpt-6.3-astra` at `ultra` for Codex; `gemini-pro-orchestrator-neon` or `<plugin-root>/skills/tmux-teams/scripts/agy-seat-fallback.mjs default thinker` fallback with explicit `ACP_MODEL`/`ACP_EXPECT_MODEL` for AGY; Opus at max effort for Claude).
3. Give every critique agent a self-contained prompt: full Phase 2 plan, one distinct persona, explicit ask (`find objections, risks, gaps; be adversarial`), and expected output (blockers, risks, missing tests, recommended plan changes).
4. Synthesize results in Thai. Accept, reject, or defer each objection with a reason.
5. **Deferral rule:** Any objection that is a genuine decision (Master's priorities, risk tolerance, scope preference, or a tradeoff between valid alternatives) MUST be deferred to Phase 3.5 GRILL — never self-resolved by the PM.
6. If no real objections appear from at least two distinct personas, run one targeted critique pass or document why the plan is low-risk.

## Phase 3.5: GRILL (decision interview & contract freeze)

Run the `grill gate` after Phases 2–3 and before any Phase 4/5 work:

1. Collect every unresolved decision from Phase 2, Phase 3 critique, and 3-model review notes. Model consensus never substitutes for Master's decision on priorities, scope, or tradeoffs.
2. Look up repo/docs/runtime facts yourself first — never ask a discoverable fact.
3. Order remaining decisions (foundational/upstream first) and ask Master **one question at a time** (use `AskUserQuestion` when available, otherwise plain chat), stating a recommended answer and reason for each. Never dump a list of questions.
4. Wait for each answer; update or drop downstream questions accordingly.
5. Apply each answer to the plan and record it in `grill_ledger`.
6. **Close & Freeze:** Summarize the resolved decisions and ask Master to confirm shared understanding. Once confirmed (or waived by an explicit no-questions directive like `"ไม่ต้องถาม"` / `"อย่าถาม"` / pre-authorized unattended run — note generic `"ทำเลย"` only approves disclosed items), set `intent_gate.frozen_after_grill: true`:
   - `intent_gate` (`objective`, `verbatim_intent`, `boundaries`, `io_matrix`) is **read-only** across Phases 4–6 (including `bad_spec` loopbacks).
   - Any contradiction discovered inside the frozen `intent_gate` later is an `intent_gap` and cannot be rewritten silently.
7. **Domain hook (conditional):** Active only when changes touch, conflict with, or miss an existing `CONTEXT.md` / `docs/adr/` entry, or introduce new domain terms / architectural boundaries. Read-only during the gate; record `term_candidates` and `adr_candidates` for Phase 7.

```yaml
grill_ledger:
  - decision: <what had to be decided>
    recommended: <recommendation and why>
    answer: <Master's answer | "assumed: recommendation" when waived>
    impact: <plan change caused, or none>
grill_ledger_reason: <required only when grill_ledger is empty>
domain_hook:
  active: <yes|no>
  reason: <plan-level domain signal found, or why none>
term_candidates:
  - term: <canonical term>
    definition: <one-line glossary definition, no implementation details>
adr_candidates:
  - decision: <what was decided, alternatives, and why>
```

Skip condition: if Phases 2–3 leave zero unresolved decisions (without emptying the pool by self-resolving tradeoffs), record `grill_ledger: []` with `grill_ledger_reason` and freeze `intent_gate`.
