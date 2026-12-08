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

- Pass `REVIEW_GATE_MODE=opencode-free` only when the user explicitly opts into zero-cost single-provider OpenCode review on machines without strict `agy + claude + codex` lanes.
- Never bypass `grill_gate_spec` or `grill_gate_plan` without asking the user; read the generated artifact and relay any blocking questions or decisions clearly before running `--answer ... --resume`.
- Never merge into a dirty main working tree (`--auto-merge` fails closed cleanly with `main_tree_dirty` to protect uncommitted work).
