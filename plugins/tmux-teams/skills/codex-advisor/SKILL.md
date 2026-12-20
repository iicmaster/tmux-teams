---
name: codex-advisor
description: "Consult a Codex advisor over ACP and get the answer back as a bmad-party-mode round-table, never as a single voice. Takes an optional model — $codex-advisor [luna|sol|astra] — and locks reasoning effort to each model's maximum (ultra for astra and sol, max for luna; default astra[ultra]), which this adapter reports and the dispatch verifies. Use when the user invokes $codex-advisor, wants a second opinion from outside the Claude family, names a specific Codex seat, or adds --party <id> to seat a saved bmad-party-mode roster. Read-only: it advises, it never edits."
---

# Codex Advisor

The sibling of `claude-advisor`, and the reason both exist: an advisor from the
same family as the asker shares its blind spots. This lane asks a different
vendor's model, so a disagreement between the two is worth something.

## Why it is an ACP lane

Same mechanism as `claude-advisor`, and here it is the only mechanism — Codex is
not a Claude model, so no agent frontmatter can select it. `ACP_MODEL` and
`ACP_REASONING_EFFORT` set the session for this dispatch through the standard
ACP `session/set_config_option` calls; `ACP_EXPECT_MODEL` /
`ACP_EXPECT_REASONING_EFFORT` make the adapter acknowledge the resulting
identity. When an explicit expectation is omitted, the selected value is also
the expectation. A missing option, rejected value, or mismatch fails the
dispatch before prompt delivery rather than answering from a cheaper seat.

## Arguments

```
$codex-advisor              # default seat: gpt-6.3-astra[ultra]
$codex-advisor astra        # gpt-6.3-astra[ultra]
$codex-advisor luna         # gpt-6-luna[max]
$codex-advisor sol          # gpt-6.2-sol[ultra]
```

| `<model>` | dispatches | effort |
|---|---|---|
| *(omitted)* | `gpt-6.3-astra` | `ultra` |
| `astra` | `gpt-6.3-astra` | `ultra` |
| `luna` | `gpt-6-luna` | `max` |
| `sol` | `gpt-6.2-sol` | `ultra` |

A bare short name is accepted and expanded; the full model id (`gpt-6.3-*`,
`gpt-6.2-*`, `gpt-6-*`) is what
reaches the adapter and what the receipt must show. Any other name is a usage
error — **do not pass a model through unrecognised**, because an unknown value
either fails the dispatch or silently seats something nobody chose.

**Retired generations (Master 2026-11-19; astra 6.3 2026-12-12):** every pre-6.2 `sol` id
(`gpt-6-sol`, `gpt-6.0-sol`, `gpt-6.1-sol`) and pre-6.3 `astra` id (`gpt-6-astra`,
`gpt-6.0-astra`, `gpt-6.1-astra`, `gpt-6.2-astra`) and their suffixed/separator forms
is refused on request, expectation, and observed identity on every tmux-teams route.

**The lock is a version floor per family, not a list of names** (Master,
2026-11-19). A release at or above its floor passes even when this plugin has
never heard of it (a future `gpt-6.4-astra` or `gpt-7-sol` needs no plugin
change); anything below is refused:

- `sol`: `6.2` or newer
- `astra`: `6.3` or newer
- `terra`: `6.1` or newer (no `terra` seat is offered here; the floor only
  decides what a hand-typed id may reach)
- `luna`: `6` or newer
- `fable` (Claude routes): `5.2` or newer — see `claude-advisor`
- Gemini `3.1` and Gemini Hydrogen stay banned outright

The floor lives in ONE regex, `PROHIBITED_MODEL`, copied character-identical
into `skills/party-mode/scripts/review-profiles.mjs`, `acp-dispatch.mjs` and
`acp-companion.mjs`. To raise
a floor, edit its digits in all three copies together; the parity test in
`tests/review-policy.test.mjs` fails on any drift. A floor change is a policy
change for Master to make, not a seat swap.

### `--party <id>` — seat a saved bmad-party-mode roster

Any seat above also takes `--party <id>`, the same flag `bmad-party-mode` takes.
Instead of the lane inventing 3-5 voices, it answers as the operator's own saved
party — real names, titles and scene. One script renders the roster so all four
`*-advisor` skills seat it the same way:

```bash
node <plugin-root>/skills/tmux-teams/scripts/advisor-party.mjs <id>
```

By default `advisor-party.mjs` reads global `bmad-party-mode` data without
invoking project `_bmad/scripts` helpers; saved rosters that depend on project
helpers require explicit `--allow-project-party`.

`<plugin-root>` — the same spelling every dispatch command in this file uses,
expanded to `$CLAUDE_PLUGIN_ROOT` when you run it. NOT a repository-relative
path: an advisor is invoked from the operator's own project, where
`plugins/tmux-teams/...` resolves under THAT tree and exits `MODULE_NOT_FOUND`,
so `--party` would never reach the resolver. An openai review lane caught the
relative form in all four skills at once.

### Automatic party selection

If the operator names no room, or names `auto`, the script chooses a saved room
from the assigned work instead of inventing a cast. Pass the brief as a file:

```bash
node <plugin-root>/skills/tmux-teams/scripts/advisor-party.mjs auto --task-file <brief>
```

Leaving the id off entirely (`--task-file <brief>` alone) does the same thing.
Selection is a deterministic keyword count over the brief against the
`SELECTION_CATALOG` constant in `advisor-party.mjs` (documented for maintainers at
`_bmad-output/specs/spec-advisor-party-type/selection-catalog.md`); it makes no
network or model call.
A named id still wins and takes the resolve-or-refuse path unchanged.

On a hit, stdout is byte-identical to the mandate for that id seated explicitly,
so paste it into the brief exactly as above. One `selected-party: <name> (<id>)`
line goes to **stderr** — that is where the operator reads which room was chosen;
it is never part of the brief. Exit `0` means a room was selected.

Exit `3` means auto selection found no room (no catalog keyword hit, or a tie at
the top score): stdout is empty. **On `3`, emit the original "Cast 3-5 named
voices" paragraph and tell the operator that no saved room matched.** Auto never
fails open to a guessed room. Exit `2` here means `task_file_unreadable` (no
readable `--task-file`) or a resolver refusal — stop and tell the operator, as
with any `2`. Exit `1` is a command-usage error.

Paste what it prints into the brief **in place of** the invented-cast paragraph
(the one that asks for three to five named voices); leave the READ-ONLY paragraph
exactly as it is. Exit `0` is the only
success. Exit `2` names why it refused — `unknown_party` (with the ids that do
exist), `not_installed` (bmad-party-mode is a separate install, not shipped
here), `uv_missing`, `resolver_failed`, or `party_substituted` (the resolver
answered with a different party than the one asked for) — and on `2` **stop and
tell the operator, then ask whether to run with the invented cast instead.**
Exit `1` is a USAGE error in the command you typed — a missing id, a flag with
no value, an extra argument — and it prints the usage line and nothing else; fix
the command and run it again. A zai review lane found this section naming only
`0` and `2`, which left a lane that branches on those two with no rule for `1`
and free to proceed with the invented cast. Never substitute silently: someone
who typed `--party` asked for a specific room.

## Effort is LOCKED per model — it is not an argument

The caller chooses the model. The caller does **not** choose the effort. Each seat
locks reasoning effort to the highest tier supported by that model: `ultra` for
`astra` and `sol`; `max` for `luna` — the 2026-09-30 model refresh removed
luna's `ultra` tier, and the lane that asked for it was refused before its
prompt. The default seat runs
`gpt-6.3-astra` at `ultra`. A request to change the effort tier is a request for a
different skill.

The review lane in `plugins/tmux-teams/skills/party-mode/scripts/review-profiles.mjs`
pins the codex review profile to the `luna` seat (`gpt-6-luna` at `reasoning_effort:
'max'`, Master 2026-11-17) — that is a reviewer seat, not the `sol`/`astra`
frontier this skill dispatches.

**Pass the model and effort explicitly; never inherit them.** On 2026-07-29
`~/.codex/config.toml` read `model_reasoning_effort = "low"` while
`party-mode/SKILL.md` asserted the default was already the top of the range.
Every dispatch that trusted that sentence ran at the bottom while the document
promised the top — the model was right in that file and the effort was not,
which is a discrepancy no reader could see. The adapter now selects both values
per dispatch and verifies the correlated session response rather than assuming a
machine default.

Never downgrade for cost or quota. If the requested seat (`ultra` for `astra`
or `sol`, `max` for `luna`) is unavailable, **report that and stop**; an answer from
a lesser seat is not this skill.

## The consultation is a party. Only a party.

The advisor MUST answer as a `bmad-party-mode` round-table: several named voices
who argue with each other and are not reconciled into consensus. A single-voice
answer is a failed consultation — say so rather than passing it on.

## Running it

1. **Write the brief to a file** — the question, the concrete context (paths,
   diffs, measurements, not a summary you composed), and this mandate:

   ```
   Answer as a bmad-party-mode round-table. Cast 3-5 named voices with
   distinct expertise and real disagreements. They address each other, not
   only me. Do not resolve the clash into consensus; where they cannot
   agree, say so and say why. End with each voice's own bottom line.
   State plainly whatever you could not verify.
   ```

2. **Dispatch**, selecting and verifying the identity in one step. Derive `<model>`
   and `<effort>` from the chosen seat:
   - default (omitted) or `astra` -> `<model>` is `gpt-6.3-astra`, `<effort>` is `ultra`
   - `sol` -> `<model>` is `gpt-6.2-sol`, `<effort>` is `ultra`
   - `luna` -> `<model>` is `gpt-6-luna`, `<effort>` is `max`

   ```bash
   # The binary first, and ABSOLUTELY. `buildBuiltinProfile` refuses a
   # receipt-required Codex dispatch without an absolute CODEX_PATH and exits 2
   # before a session exists. This command omitted it until 2026-08-22 and could
   # not run as written on any machine — found by RUNNING it to dispatch a
   # review round, not by reading it. `agy-advisor` had the identical gap with
   # AGY_BIN and `claude-advisor` sets CLAUDE_CODE_EXECUTABLE, so this was the
   # last of the three, and it was the review of record.
   CODEX_PATH="$(realpath "$(command -v codex)" 2>/dev/null)"
   [ -n "$CODEX_PATH" ] || { echo 'no codex binary on this machine — stop'; exit 1; }

   INITIAL_AGENT_MODE="read-only" \
   CODEX_PATH="$CODEX_PATH" \
   ACP_SESSION_RECEIPT_REQUIRED=1 \
   ACP_SESSION_OPERATION="new" \
   ACP_MODEL="<model>" \
   ACP_REASONING_EFFORT="<effort>" \
   ACP_EXPECT_MODEL="<model>" \
   ACP_EXPECT_REASONING_EFFORT="<effort>" \
   node <plugin-root>/skills/tmux-teams/scripts/acp-dispatch.mjs \
     codex <cwd> <task-id> <brief-file> [stall-sec]
   ```

   **The first two lines are the read-only claim, and they were missing.** A
   release panel read this skill's own frontmatter — "Read-only: it advises, it
   never edits" — against the command below it and found nothing enforcing it:
   Codex children default to `INITIAL_AGENT_MODE=agent-full-access`, so the
   documented command launched a full-access advisor, and the brief was the only
   thing asking it to behave. `read-only` is one of the three modes the
   companion accepts, so this was an unenforced claim rather than an
   unenforceable one.

   And `ACP_SESSION_RECEIPT_REQUIRED=1`, because the default mode CONTINUES
   after a receipt-persistence failure with `receipt_digest: none` — so the
   identity this skill reports could rest on a receipt that was never written.
   **A consultation with no receipt is a failed consultation**; report it as one
   rather than reporting the identity it did not prove.

   **`acp-dispatch.mjs`, never `acp-companion.mjs` — and this is not a style
   preference.** The dispatcher puts the lane in its own process group and
   returns in seconds; the companion runs the lane in the FOREGROUND, so
   whatever cap the calling shell has becomes the lane's real deadline. On
   2026-08-17 that cost a finished review: `stall-sec` 1200 typed into a shell
   capped at 600, killed at exactly ten minutes with 461 protocol events
   recorded and the answer unwritten. Both numbers were typed by the same
   caller in the same command and nothing compared them.
   `tests/acp-dispatch.test.mjs` now refuses this file if it teaches the
   killable form.

   **Never set `ACP_CMD` on this lane.** The companion does not run `codex`
   directly: it launches a pinned `@agentclientprotocol/codex-acp` adapter whose
   entry point, digest and version it verifies first
   (`acp-companion.mjs` ~1104). `ACP_CMD` replaces that whole checked path with
   an unchecked one — and an earlier draft of this file did exactly that, which
   both discarded the integrity check and failed outright with
   `Error: stdin is not a terminal`, because bare `codex` opens a TUI rather
   than speaking ACP.

   The receipt should read `effective_identity: <model>[<effort>]` (`gpt-6.3-astra[ultra]`,
   `gpt-6.2-sol[ultra]`, or `gpt-6-luna[max]`),
   `identity_status: matched`. If the installed ACP agent does not advertise
   the requested model/effort, the adapter fails closed before the prompt.

3. **Arm a watcher, because the dispatch RETURNS while the lane runs.** Start
   `wait` with the Bash tool using `run_in_background: true`; do not run a
   foreground wait that blocks the main loop. Continue coordinating other work
   while the advisor runs — that parallelism is the reason dispatch detaches.
   Killing the background waiter does not touch the lane:

   ```bash
   node <plugin-root>/skills/tmux-teams/scripts/acp-dispatch.mjs \
     wait <cwd> <task-id> 3600
   # Bash tool option: run_in_background: true
   ```

   Track the task id until a completion notification arrives. On notification,
   read the outbox and the correlated receipt before using the advice. A
   background dispatch with no collection step is abandoned work, not
   consultation. Do not use foreground `wait` merely because the answer is
   needed later; schedule independent coordination now and collect at the gate.

   It exits `0` when the outbox is written, `2` when there is no outbox and the
   lane will not produce one — the turn ended without writing, OR it stopped
   reporting without reaching a terminal state. Both are exit 2 and they need
   different responses, so read the liveness rather than the code: a lane that
   ENDED is a re-dispatch, a lane that went quiet may still hold a session worth
   resuming. This said only "the turn ENDED" until a lane reproduced the second
   case and got `{"exit":2,"terminated":false,"notReporting":true,"livenessState":"active"}`
   (resume — see Failure modes), and `1` when the wait budget ran out with the
   lane still going. Both terminal outcomes end the wait, on purpose: a watcher
   that looked only for an outbox would stay silent through a turn that wrote
   nothing, and silence reads exactly like still-running.

4. **Read the outbox.** No outbox file means no advice, whatever scrolled past
   in the terminal.

5. **Report identity with the advice** — the acknowledged model and effort beside
   the round-table, so a reader never has to take provenance on trust.

## Using both advisors on one question

When the question is architectural, hard to reverse, or one where being wrong is
expensive, ask both and **put the two round-tables side by side without merging
them**. Where they agree, that is agreement across vendors, worth more than
agreement inside one. Where they disagree, the gap IS the finding — the thing
neither lane could have shown alone — and blending it away destroys the only
reason to have paid twice.

Do not average them into a recommendation. Report the disagreement and let the
person decide.

Two Codex seats are not two vendors. `astra`, `luna`, and `sol` are one family; a
disagreement between them is worth reading but it is not the cross-vendor check
this section is about.

## Read-only

This lane advises. It does not edit files, commit, push, or run anything that
changes state. Work that comes out of a consultation goes to `party-auto`.

## Failure modes

- **`no_outbox` — the turn finished and wrote nothing. TRY RESUME under the same task id before
  re-dispatching.** It is cheap and it is the only path that could still hold
  the analysis, but it is not guaranteed: tried once here on 2026-08-04, the
  load warned `load receipt lacks requested prior lineage` and the agent
  answered `I have nothing`. Take the session id and send a short prompt —
  "you already read it, write what you have to `<path>`, do not redo the
  analysis" — which costs a few hundred tokens instead of the whole review:

  ```bash
  node <plugin-root>/skills/tmux-teams/scripts/acp-dispatch.mjs \
    status <cwd> <task-id>
  ```

  `status` prints the resume command with the session id already in it, so
  nobody digs that out of `.tmux-teams/` by hand — and with `ACP_PRIOR_DISPATCH_ID`
  and `ACP_PRIOR_RECEIPT_DIGEST` as visible placeholders, because status cannot
  know them. **It is not ready to paste, and the two words were doing damage.**
  This file used to call it ready-to-paste in one paragraph and explain nine
  lines further down that a receipt-required load needs lineage status has no
  way to supply. The code sided with the wrong paragraph: it emitted neither the
  receipt flag nor the operation, so a paste did not fail, it DOWNGRADED — the
  companion defaults `receiptRequired` to false, and the recovered consultation
  came back without the guarantee the original ran under. Found by a
  codex-advisor lane reading this skill against the function it describes.

  Fill the placeholders from the failed run's receipt (using the `<model>` and
  `<effort>` corresponding to the seat that was dispatched) before running it.
  It looks like this, and the shape matters:

  ```bash
  INITIAL_AGENT_MODE="read-only" ACP_SESSION_RECEIPT_REQUIRED=1 \
  ACP_SESSION_OPERATION="load" \
  ACP_PRIOR_DISPATCH_ID="<dispatch-id from the failed run's receipt>" \
  ACP_PRIOR_RECEIPT_DIGEST="<receipt_digest from that run>" \
  ACP_RESUME="<session-id>" ACP_MODEL="<model>" ACP_REASONING_EFFORT="<effort>" \
  ACP_EXPECT_MODEL="<model>" ACP_EXPECT_REASONING_EFFORT="<effort>" \
  node <plugin-root>/skills/tmux-teams/scripts/acp-dispatch.mjs \
    codex <cwd> <task-id> <recovery-prompt> [stall-sec]
  ```

  **A receipt-required LOAD needs its lineage, and the first version of this
  block had none of it.** `ACP_SESSION_OPERATION=load` plus the prior dispatch
  id and receipt digest are what bind the resumed turn to the run that failed;
  without them the companion refuses, and without the whole set the resume is
  not receipt-backed at all. Three panel families reported the fresh-dispatch
  half of this and one reported the resume half — all against a command block
  that had been "fixed" the day before by adding one variable and testing that
  the variable was PRESENT.

  Read the two values out of the failed run's receipt; `status` cannot supply
  them, which is stated here rather than left for a paste to discover.

  **Resume under the SAME task id.** The companion tells the worker to write
  `.mailbox-out/<task-id>` and then reads that exact path back, so a resume
  under a fresh id moves the outbox out from under the prompt the agent was
  already given. On 2026-08-17 a recovery ran as `<task>-recover` while its
  prompt still named `.mailbox-out/<task>`: the agent wrote a complete 22KB
  review and the companion reported `no_outbox`. `status` now lists anything
  else sitting in `.mailbox-out/` for exactly that reason — read those before
  paying for a re-dispatch.

  Resume the seat you dispatched. Recovering one session under a different
  model is a different agent reading someone else's lineage.

  Two places the id lives: the run cwd's `.tmux-teams/` (the companion's own
  persisted session file), and
  `~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*-<session-id>.jsonl`. Grep those
  for a phrase from your brief to tell attempts apart.

  **So never `rm -rf` the run directory before recording the id.** On
  2026-08-04 this lane finished and wrote nothing four times and the directory
  was wiped between retries, so the companion's own session file was gone every
  time and the ids had to be recovered from `~/.codex/sessions` instead.
  **Always ask the recovery prompt to say "I have nothing" plainly if the
  context is gone.** That clause is what turned the one attempt into a legible
  failure — a 456KB session existed, the load warned about missing lineage, and
  the agent said it had nothing rather than rebuilding a review from the
  recovery prompt it had just been handed.
- **What causes `no_outbox` on this lane is unexplained.** Brief size was the
  obvious suspect and it is wrong: 203KB failed twice, then a 7KB brief failed
  identically, while 52KB had succeeded that morning. Putting a large diff on
  disk and giving the agent paths is still worth doing for its own sake, but do
  not expect it to fix this. Try resume, then re-dispatch — do not theorise.
- **Identity refused.** The adapter did not acknowledge the requested model and effort
  (`ultra` for `astra`/`sol`, `max` for `luna`). Report and stop.
- **Unknown model name.** Anything outside `astra`, `luna`, `sol` is a usage
  error. Ask, do not guess — a name that reaches the adapter unchecked either
  fails the dispatch or seats a model nobody chose.
- **Effort inherited rather than set.** If the invocation did not name the
  effort, the answer may have come from `low` — see above. Treat an unverified
  effort as a refused identity, not as a minor omission.
- **Single voice returned.** Not a consultation.
- **Never reconstruct an outbox from terminal output.** That is attestation, and
  this plugin does not accept attestation. Resume the session (above) or report
  that there is no advice — those are the only two honest outcomes.
