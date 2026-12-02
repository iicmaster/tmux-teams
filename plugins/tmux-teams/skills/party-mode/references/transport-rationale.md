# Transport Rationale & Measured Incident Notes

This file preserves the historical measurements and design rationale behind the active rules in `../SKILL.md`. It lives inside `<party-mode>/references/` so portable plugin installs retain the full context without inflating the core `SKILL.md` prompt.

## 1. No OS Sandbox (ADR 0006, 2026-08-24)

- ADR 0006's 2026-08-24 amendment removed `bwrap` OS sandboxing so the ACP gate runs uniformly on macOS and Linux.
- `osSandbox` is no longer read by any shipped script under `<party-mode>/scripts/`, and `inspectAgySafeRead` / `builtin/` read exemptions are gone — any AGY read blocks the lane (`toolCallsObserved !== 0`).
- `prepareProviderState` creates an empty state directory and returns; the child inherits the host `HOME` (`hostProviderHomeVisible: true`, `hostDataRootsMasked: false` in the evidence object).
- Active enforcement comes from the runner and gate: fresh temporary workspace, MCP/built-in tools off, all ACP permissions denied, `toolCallsObserved === 0`, parent-verified endpoint pin, bidirectional packet redaction, and resolved non-shadowed executables. Treat same-process auth, readable host `HOME`, and shared network reachability as residual boundaries.

## 2. Static Packet & Context Trimming Lessons (2026-08-14)

- **Do not tempt tool calls:** A documentation packet quoting many file paths caused an AGY lane to open a file on the first try (`toolCallsObserved !== 0`), blocking the panel, while the same three lanes answered two other packets cleanly. Say explicitly in the objective that every usable byte is in the packet, and instruct lanes to report missing context as a finding rather than opening files.
- **Trimming invents adjacency:** Eliding unchanged lines placed an acceptance-criterion row six lines below an unrelated "not yet enforced" heading, causing a lane to report enforced behavior as unenforced. Mark every elision explicitly and prefer dropping whole hunks over trimming lines until adjacent lines mislead.
- **Objective parity:** Splitting rules and logs into two packets while leaving an AC-change claim in the log half caused all three lanes to spend blocking findings on the missing change.
- **Legitimate size reduction:** Removing 139 mechanical rename pairs line by line reduced a contract packet from 72 KiB to 22 KiB (stated in the objective), letting a previously failing `schema_invalid` lane pass cleanly. Split by meaning and state any excluded hunks explicitly.

## 3. Codex Reasoning Effort Drift (2026-07-29)

- On 2026-07-29, `~/.codex/config.toml` contained `model_reasoning_effort = "low"` while documentation assumed the CLI default was `ultra`. Every unpinned dispatch ran at the bottom of the effort range while claiming the top.
- Therefore both `ACP_MODEL` and `ACP_REASONING_EFFORT` (plus `ACP_EXPECT_MODEL` and `ACP_EXPECT_REASONING_EFFORT`) must be passed explicitly and verified via receipt.

## 4. Structured Blocked Reports & `LANE_FAILURES` (`<party-mode>/scripts/review-gate.mjs`)

- Once lanes launch, every blocker exits nonzero and writes a `blocked` JSON report to stdout so `> <review-report.json>` is never empty.
- `attempts[]` records `profile`, `status`, `stage`, `reason`, `action`, `failure`, `stderrDigest`, and `stderrBytes` (raw provider stderr never crosses into the report because redaction is denylist-based and cannot catch e.g. OAuth `code=` parameters in device-flow URLs).
- Deterministic transport stages (`config`, `policy`, `input`) emit `lane_rejected` ("do not retry, fix the profile") rather than transient `lane_failed` ("re-run and compare `stderrDigest`").
- `LANE_FAILURES` is deep-frozen so same-process callers cannot mutate `action` guidance; `packet_hash` discards and rebuilds the packet, whereas `schema_invalid` permits a single re-run.
- Custom `validateReview` failure subjects are filtered to printable ASCII (`SAFE_SUBJECT`); control bytes, newlines, or ANSI escapes drop the subject.
