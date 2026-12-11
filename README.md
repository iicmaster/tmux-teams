# tmux-teams — a multi-team delivery loop for agent work

tmux-teams is a Claude Code plugin that runs delivery as a loop between
declared teams: a person admits a unit of work, the teams pull it forward over
ACP, and every published page is drawn from an append-only custody ledger
rather than from what an agent said about itself. The founding rule is
**evidence over attestation**: a worker that finishes without writing its
outbox has produced nothing, a team at its WIP limit is left visibly blocked,
and a declaration that cannot be read fails the page closed with the reason.
It is for operators running agent teams who want the board to report what
actually happened.

Current release: **0.63.0** (`.claude-plugin/marketplace.json` and
`plugins/tmux-teams/.claude-plugin/plugin.json`). Upgrading from an earlier
release: [plugins/tmux-teams/docs/UPGRADING.md](plugins/tmux-teams/docs/UPGRADING.md).

## 1. Quick start

### AI-First Bootstrap (Any Harness — 3 Steps)

Send this repository link to your AI coding agent (`Claude Code`, `ZCode`, `Codex`, `OpenCode`, or `AGY`) and follow the three steps below. Project-local `--dry-run` is the safe default; global writes (`--scope global`) are opt-in only.

1. **Install the plugin** for your harness:
   - **Claude Code:**
     ```bash
     claude plugin marketplace add iicmaster/tmux-teams
     claude plugin install tmux-teams@tmux-teams
     ```
   - **ZCode / Codex / OpenCode / AGY:** clone `iicmaster/tmux-teams` (or install via `npx skills@latest add iicmaster/tmux-teams`) and set `<plugin-root>` to `<repo-or-cache>/plugins/tmux-teams`.

2. **Bootstrap BMAD subagents + default `party-auto` workflow (`.tmux-teams/workflow.json`) + Live Dashboard:**
   Generated subagent files combine **Persona + Tools (`skills` & `scripts`)** for interactive harness sessions, while automated `task-run.mjs` loops inject BMAD persona instructions, skills, and scripts directly into ACP hops. Applying `--yes` automatically launches and opens the project **Live Dashboard** (showing live task runs, workflow counts, and subagent inventory; pass `--no-open` or `--no-dashboard` to skip). Commit generated project-local subagent files (or keep them clean before `--auto-merge`).

   ```bash
   node <plugin-root>/skills/tmux-teams-setup/scripts/tmux-teams-setup.mjs bootstrap --project-root <repo>
   node <plugin-root>/skills/tmux-teams-setup/scripts/tmux-teams-setup.mjs bootstrap --yes --project-root <repo>
   ```

   Manage the dashboard manually anytime:
   ```bash
   node <plugin-root>/skills/tmux-teams/scripts/dashboard.mjs open <repo>
   node <plugin-root>/skills/tmux-teams/scripts/dashboard.mjs stop <repo>
   ```

   If `bootstrap` reports `needsConfig: true`, either configure review lanes (`tmux-teams:lane-setup` or `--review-gate-mode opencode-free`) or configure project verification (`--verify-command "..."` or `verify.command` in `.tmux-teams/workflow.json`), as noted in the `bootstrap` output.

3. **Queue or run tasks (`task-add` / `task-run`):** Accepts either `{path-of-specs-file}` or `{prompt}` (1 command to start; pauses at human `grill_gate` checkpoints and prints the exact `--answer ... --resume` command):

   ```bash
   # Queue a spec into docs/specs/ (`Todo` column on Live Dashboard; commit before `--auto-merge`)
   node <plugin-root>/skills/tmux-teams/scripts/task-run.mjs --project-root <repo> --add "Add feature X" --json

   # Execute by spec file path OR direct prompt
   node <plugin-root>/skills/tmux-teams/scripts/task-run.mjs --project-root <repo> "docs/specs/2026-12-09-add-feature-x.md" --json
   node <plugin-root>/skills/tmux-teams/scripts/task-run.mjs --project-root <repo> "Add feature X" --json
   ```

### Classic Team-Based Quick Start (`mode: "team"`)

1. Install the plugin:

   ```bash
   claude plugin marketplace add iicmaster/tmux-teams
   claude plugin install tmux-teams@tmux-teams
   ```

   You should see the marketplace registered and the plugin installed at version 0.63.0.

2. Declare the loop by invoking the bundled `tmux-teams:graph-setup` skill —
   an interview that runs until `.tmux-teams/graph.json` is complete, then validates it.

3. Run one tick and look at the board:

   ```bash
   node plugins/tmux-teams/skills/tmux-teams/scripts/loop-runner.mjs <repo>
   node plugins/tmux-teams/skills/tmux-teams/scripts/pulse.mjs once <repo>
   ```

   You should see the runner state what the tick moved (on a fresh loop:
   `[loop] nothing to move`) and `pulse.mjs` print the path of the published
   `pulse.html`. The admit, `--dry-run`, and `--watch=20` variants are in the [operating manual](plugins/tmux-teams/docs/manual.md).

## 2. What you get

- **A delivery loop** — dispatcher/worker/evaluator seats, WIP limits that cannot be pushed past, handover by pull, one ordered tick.
- **Published pages drawn from evidence** — `pulse.html`, `graph.html`, `kanban.html`, written from the custody ledger, never from attestation.
- **Four ACP advisor seats** — Claude, Codex, AGY (Gemini via Antigravity), and OpenCode, verified down to the model that actually answers.
- **A party verification gate** — a three-model adversarial review panel, read-only, isolated from the work it reviews.

## 3. Requirements

| Need | For |
|---|---|
| Node 20+ with `npx` | the ACP adapters (CI exercises Node 20 and Node 24) |
| `tmux` and the `codex` CLI | the tmux worker lane |
| `bun` | the `agy` ACP adapter (`bunx antigravity-acp@1.2.0`) |

The review gate declares no OS sandbox; why, and what it checks instead, is
[ADR 0006](plugins/tmux-teams/docs/adr/0006-the-review-gate-stops-declaring-bwrap.md).

## 4. The twenty-two skills

**Entry and orchestration**

- `tmux-teams:tmux-teams` — you are the PM: dispatch, completion detection, capture, the mailbox contract, the delivery loop.
- `tmux-teams:tmux-teams-setup` — verify and install free prerequisites (`bmad-method`, OpenCode v2, `bmad-party-mode`, Python runtime), generate 5-harness subagents, create `.tmux-teams/workflow.json`, and open Live Dashboard.
- `tmux-teams:task-run` — create and execute workflow tasks from `{path-of-specs-file}` or `{prompt}`, handle human grill gates, and deliver via worktree merge.
- `tmux-teams:task-add` — queue structured task specs into `docs/specs/` so they appear in the Live Dashboard `Todo` column ready for `/task-run`.

**Advisors**

- `tmux-teams:claude-advisor` — Claude's strongest model, pinned and verified.
- `tmux-teams:codex-advisor` — a read from outside the Claude family.
- `tmux-teams:agy-advisor` — a third family: Gemini through Antigravity.
- `tmux-teams:oc-advisor` — a fourth family: OpenCode's own ACP server.

**Planning and quality**

- `tmux-teams:sqthink` — structured step-by-step analysis, comparison, or planning before deciding.
- `tmux-teams:test-quality` — a test-adequacy evidence contract for agent-authored code.
- `tmux-teams:requirement-audit` — audit a requirement or story before it is estimated or dispatched.

**Delegation**

- `tmux-teams:pm-delegation` — act as PM over other agents: the brief contract, tickets as a dependency graph, audited worktrees.
- `tmux-teams:handoff` — end a session by writing `HANDOFF.md` for the next reader, which is another agent.
- `tmux-teams:learn` — extract reusable lessons, corrections, or workflows from the current conversation into Rules or Skills with a mandatory proposal-first gate.
- `tmux-teams:release` — a project-agnostic release lane: preflight → branch → PR → `codex-advisor[luna]` review → merge → tag/release (with branch-protection-safe version bump) → optional post-release publish/sync.
- `tmux-teams:lane-setup` — get a review lane callable on this machine, reporting what is missing per lane.

**Parties**

- `tmux-teams:party-mode` — the umbrella: routes a request to execution or advice.
- `tmux-teams:party-auto` — execute multi-file or production-impacting work with verification.
- `tmux-teams:party-advise` — advice, plan critique, tradeoff or risk review; read-only, never edits.

**Graph**

- `tmux-teams:graph-setup` — first run: interviews until the declaration is complete, then validates it.

**API documentation and verification**

- `tmux-teams:api-contract` — extract Zone-1 endpoint contracts (Laravel / CodeIgniter 3 auto-detect or config), verify citations, and build GitHub PR approval payloads.
- `tmux-teams:api-wiki` — reconcile repository endpoint inventory, validate digests/approvals (with optional `--strict-diagrams`), and render a zero-runtime static local HTML wiki with SVG diagrams.

Each advisor returns a round-table rather than a single voice; ask more than
one on a hard call, because where they disagree is the finding, and two seats
from the same vendor are not two families. This repository's development
environment also carries additional BMAD skills outside the plugin — they are
not shipped here.

## 5. How it works in one paragraph

Two layers that must never be conflated: the **declaration** —
`.tmux-teams/graph.json`, written once by a person, saying who exists and how
the teams are wired — and the **evidence** — the per-token custody ledger,
`pulse.json`, and the runner heartbeat, recording what actually happened and
never assumed. Work moves forward only, a team takes work only when it has
room, and every published page answers from the evidence layer. The diagrams
are in [how-it-works.md](plugins/tmux-teams/skills/tmux-teams/references/how-it-works.md);
the mechanics and the [glossary](plugins/tmux-teams/docs/manual.md#7-glossary)
are in the [operating manual](plugins/tmux-teams/docs/manual.md).

## 6. Documentation map

| Document | What it is |
|---|---|
| [Operating manual](plugins/tmux-teams/docs/manual.md) | the mechanics: the loop, ACP, the pages, full troubleshooting, reference, glossary |
| [how-it-works.md](plugins/tmux-teams/skills/tmux-teams/references/how-it-works.md) | the diagrams |
| [loop-system-contract.md](plugins/tmux-teams/skills/tmux-teams/references/loop-system-contract.md) | the rule book — the SSOT for the loop's clauses |
| [UPGRADING.md](plugins/tmux-teams/docs/UPGRADING.md) | what changed between releases, and what breaks |
| [ADR index](plugins/tmux-teams/docs/adr/) | every recorded decision, with its measurement |
| [ROADMAP.md](ROADMAP.md) | the roadmap (a published page renders it) |
| [RELEASE-PLAN.md](RELEASE-PLAN.md) | the closed release-plan record |
| GitHub Releases | what's new lives in Releases — never in this file's prose |

## 7. Troubleshooting — the top 3

**A board that looks normal while answering teams nobody declared.** With
`.tmux-teams/graph.json` absent, a bundled default is loaded for the pages and
`graph.mjs check` prints `ok (default)`; with it present but invalid,
everything fails closed. Run
`node plugins/tmux-teams/skills/tmux-teams/scripts/graph.mjs check <repo>` and
confirm the source is your file, not `(default)`.

**An installed copy does not have my changes.** The install cache is
version-keyed: run `claude plugin marketplace update tmux-teams` and THEN
`claude plugin update tmux-teams@tmux-teams` — both steps, in that order.

**The Gemini worker lane has been removed.** Retired surfaces are recorded, not
silently dropped — the [manual's transports section](plugins/tmux-teams/docs/manual.md#51-transports)
states what the companion now refuses, and the [ADR index](plugins/tmux-teams/docs/adr/)
records the decisions that shaped the plugin. Everything beyond these three
lives in the [manual's full troubleshooting](plugins/tmux-teams/docs/manual.md#4-troubleshooting-full).

## Reference

- **Topology.** This repository is canonical: `~/agent-skills` vendors it as the `plugins/tmux-teams` submodule, and OpenClaw is the remaining consumer of that submodule bridge; Codex and Claude load their own version-keyed plugin caches.
- **Pulse contracts.** Pulse v4 is the default contract; v3 remains the compatibility path — [v4 schema](plugins/tmux-teams/skills/tmux-teams/references/pulse-v4.schema.json) · [v3 schema](plugins/tmux-teams/skills/tmux-teams/references/pulse-v3.schema.json). The Pulse timezone contract is specified in the manual.
- **License and author.** MIT (declared in `plugins/tmux-teams/plugin.json`); written and maintained by IIC Master.
