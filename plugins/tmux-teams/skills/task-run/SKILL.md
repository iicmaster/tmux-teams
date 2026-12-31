---
name: task-run
description: "Create or execute a workflow task in one command via `{path-of-specs-file}` or `{prompt}`. If given an existing spec file under `docs/specs/`, executes it directly through `.tmux-teams/workflow.json` (`party-auto` by default, or `--workflow quick-fix`). If given a natural-language prompt without a spec, drafts/reviews the spec first via `spec_author` + `grill_gate_spec` (or interactive interview), handles `waiting_human` gates until completion, and opens/updates the Live Dashboard Kanban board (`Todo -> Doing -> Done`). Use when the user invokes `/task-run`, says 'task-run', 'สั่งงานใหม่', 'รันสเปค', or 'รัน workflow'."
---

# `task-run` — Create & Execute a Workflow Task

Single entry point for running tasks through `.tmux-teams/workflow.json` (`mode: "agent"`).

Accepts **two input forms**:
1. **`{path-of-specs-file}`** (for example `docs/specs/2026-12-09-add-login.md`) — runs the pre-written or queued spec immediately (`spec_check` → `plan` → `plan_review` → `grill_gate_plan` → `implement` → `verify` → `completion_review` → `done`).
2. **`{prompt}`** (for example `"Add multiply(a, b) with unit tests"`) — either lets `spec_author` draft the spec automatically and pause at `grill_gate_spec`, or runs a short in-chat grill interview to save `docs/specs/<YYYY-MM-DD>-<slug>.md` first and then executes it.

## Commands

Resolve `<plugin-root>` from the sibling skill tree (`../tmux-teams/..`, or `${CLAUDE_PLUGIN_ROOT}` when installed via Claude Code):

```bash
# 1. Verify `.tmux-teams/workflow.json` exists; if missing, run `tmux-teams-setup bootstrap --yes` first.
node <plugin-root>/skills/tmux-teams/scripts/agent-workflow.mjs mode <repo>

# 2a. Execute an existing or queued spec (`Todo` -> `Doing` -> `Done`)
node <plugin-root>/skills/tmux-teams/scripts/task-run.mjs \
  --project-root <repo> \
  "docs/specs/2026-12-09-my-task.md" \
  --json

# 2b. Execute from a prompt (default `party-auto`, or `--workflow quick-fix`)
node <plugin-root>/skills/tmux-teams/scripts/task-run.mjs \
  --project-root <repo> \
  "<prompt>" \
  --json

# 3. Answer a paused `waiting_human` gate (`grill_gate_spec` / `grill_gate_plan`) and continue
#    Always use the exact `--answer ... --hop ... --question-hash ... --resume` command
#    printed in `next_command` (add `--auto-merge` when user approves delivery into main).
node <plugin-root>/skills/tmux-teams/scripts/task-run.mjs \
  --project-root <repo> \
  --answer <token_id> --hop <n> --question-hash <sha256> \
  --outcome approved --text "approved" --resume --auto-merge --json

# 4. Open Live Dashboard (Kanban Todo -> Doing live workflow -> Done)
node <plugin-root>/skills/tmux-teams/scripts/dashboard.mjs open <repo>
```

## Rules

- **Default 3-model review gate (`REVIEW_GATE_MODE=tiered`):** starts with `astra + neon + opus` (`codexAstra`, `agy`, `claude` via `REVIEW_GATE_TIER=default`) and walks the paid 3×3 matrix before using OpenCode free models:
  - **Top (`top`):** `astra` (`gpt-6.3-astra`) · `carbon` (`gemini-4-carbon-high`) · `fable` (`claude-fable-5-2`)
  - **Default (`default`, best value):** `astra` (`gpt-6.3-astra`) · `neon` (`gemini-pro-orchestrator-neon`) · `opus` (`claude-opus-5-5`)
  - **Base (`base`):** `luna` (`gpt-6-luna`) · `helium` (`gemini-helium-xhigh`) · `sonnet` (`claude-sonnet-5-5`)
  - On lane failure, downgrades/substitutes within the same provider first (`default -> base -> top`, never retrying a failed seat, so Codex walks `astra -> luna`), then mixes across remaining paid seats in the matrix to hold 3 distinct models, and only pulls from `opencode` free models (`deepseek -> inkling -> mimo -> ...`) when the paid matrix cannot supply 3 distinct seats.
- Override via `--review-gate-mode <tiered|strict|opencode-free>` / `--review-tier <top|default|base>` (or `REVIEW_GATE_MODE` / `REVIEW_GATE_TIER` env).
- Never bypass `grill_gate_spec` or `grill_gate_plan` without asking the user; read the generated artifact and relay any blocking questions or decisions clearly before running `--answer ... --resume`.
- Never merge into a dirty main working tree (`--auto-merge` fails closed cleanly with `main_tree_dirty` to protect uncommitted work).
