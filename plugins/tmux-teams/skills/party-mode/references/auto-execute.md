# Party Auto — Phases 4 and 5 (Divide and Execute)

Load this reference during Phases 4–5 of `party-auto`. Core contracts and model routing live in `../SKILL.md`.

## Phase 4: DIVIDE (file ownership + dirty-file guard)

Core rule: **one writer per file per execution batch.**

1. Inspect the working tree before assigning ownership (`git status --porcelain`).
2. **Dirty-file guard:** Do NOT assign a pre-existing user-dirty file to a worker batch unless Master explicitly approved editing that file in Phase 3.5 or a prior confirmation. If the task requires editing an unapproved user-dirty file, ask Master first or HALT before modifying it.
3. Merge overlapping concerns touching the same file into one owner brief. Split independent files across separate owners; keep atomic multi-file changes under one owner or sequence them explicitly.
4. Encode dependency order across imports, schemas, generated files, and public contracts.
5. Do not create worktrees by default; file ownership is the primary lock (unless repo policy explicitly requires per-writer worktrees).
6. Create task entries in the runtime's task tracker, naming owner, file/set, and dependency batch.

## Phase 5: EXECUTE (parallel)

### Pre-Execution Baseline Snapshot (D3-A)

Before launching the first Phase 5 edit or worker batch, record the clean baseline state:

1. `baseline_revision`: `git rev-parse HEAD` (or `NO_VCS` if not a git repo).
2. `pre_exec_dirty`: exact list of tracked modified/staged files from `git status --porcelain`.
3. `pre_exec_untracked`: exact list from `git ls-files --others --exclude-standard`.

Never run `git add` to snapshot or diff untracked files.

### Dispatch Rules

Dispatch execution agents in concurrent batches only when their write scopes do not conflict:

- **Codex workers:** `gpt-6.2-sol` at `ultra` reasoning effort (Frontier always; never Spark or inherited defaults).
- **AGY workers:** `gemini-pro-orchestrator-neon` (or `gemini-4-hydrogen-medium` only when `node <plugin-root>/skills/tmux-teams/scripts/agy-seat-fallback.mjs default worker` reports Neon absent), passing both `ACP_MODEL` and `ACP_EXPECT_MODEL` explicitly (`agy >= 1.5.8`).
- **Claude workers:** Opus at maximum reasoning effort.
- **Other runtimes:** closest fast execution model when selection is available.

Each execution brief MUST contain:

- Exact file path or atomic file set
- Exact change spec (consistent with frozen `intent_gate`)
- Relevant project instructions (`AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, BMAD notes when present)
- Verification hint
- Reminder: **do not revert or overwrite unrelated user or agent changes**

After each batch:

1. Inspect returned changes against the frozen `intent_gate`.
2. Integrate or resolve conflicts.
3. Update task status.
4. Proceed to the next dependency batch.
