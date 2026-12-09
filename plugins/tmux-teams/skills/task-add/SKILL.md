---
name: task-add
description: "Create and queue a structured task spec file under `docs/specs/<YYYY-MM-DD>-<slug>.md` without executing implementation yet, so it appears in the Live Dashboard `Todo` column ready for `/task-run <spec-path>`. Use when the user invokes `/task-add`, says 'task-add', 'เพิ่มงาน', 'สร้าง spec รอทำ', or 'ใส่คิวงาน'."
---

# `task-add` — Queue a Task Spec (`Todo`)

Creates a well-structured spec file in `docs/specs/<YYYY-MM-DD>-<slug>.md` and puts it into the project queue (`Todo` column on the Live Dashboard) without running `implement` yet.

## Workflow

1. **Clarify if ambiguous:** If the request lacks clear acceptance criteria or workflow preference (`party-auto` vs `quick-fix`), ask only the minimum clarifying questions needed (never invent risky internal-control exceptions).
2. **Persist the queued spec:**
   - **Fast local queue (`--add`):**
     ```bash
     node <plugin-root>/skills/tmux-teams/scripts/task-run.mjs \
       --project-root <repo> \
       --add "<prompt>" \
       --title "<short title>" \
       --workflow party-auto \
       --json
     ```
   - **Analyst-authored spec (`--spec-only`):** Run `task-run.mjs --project-root <repo> --prompt "<prompt>" --json`, inspect `hop-1-spec_author`, and confirm with `--answer <tok> ... --outcome approved --spec-only --json`.
3. **Report queued path & next command:** Show the created `docs/specs/<YYYY-MM-DD>-<slug>.md` path, note that it now appears under **Todo** in the Live Dashboard (`<plugin-root>/skills/tmux-teams/scripts/dashboard.mjs open <repo>`), remind the operator to commit the queued spec before running with `--auto-merge` (or omit `--auto-merge` if leaving specs uncommitted on the main tree), and give the exact `/task-run docs/specs/...` command to start it when ready.
