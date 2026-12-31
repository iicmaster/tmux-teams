import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const skill = readFileSync(new URL('../plugins/tmux-teams/skills/codex-advisor/SKILL.md', import.meta.url), 'utf8');
const agySkill = readFileSync(new URL('../plugins/tmux-teams/skills/agy-advisor/SKILL.md', import.meta.url), 'utf8');
const claudeMd = readFileSync(new URL('../CLAUDE.md', import.meta.url), 'utf8');
const tmuxSkill = readFileSync(new URL('../plugins/tmux-teams/skills/tmux-teams/SKILL.md', import.meta.url), 'utf8');

test('codex-advisor documents model effort tiers and derived dispatch', () => {
  assert.match(skill, /\$codex-advisor\s+# default seat: gpt-6\.3-astra\[ultra\]/);
  assert.match(skill, /\| \*\(omitted\)\* \| `gpt-6\.3-astra` \| `ultra` \|/);
  assert.match(skill, /\| `sol` \| `gpt-6\.2-sol` \| `ultra` \|/);
  assert.doesNotMatch(skill, /\| `terra` \|/);
  assert.doesNotMatch(skill, /gpt-5/);
  assert.match(skill, /\| `luna` \| `gpt-6-luna` \| `max` \|/);
  assert.doesNotMatch(skill, /gpt-6-luna\[ultra\]/);
  assert.match(skill, /\| `astra` \| `gpt-6\.3-astra` \| `ultra` \|/);
  assert.match(skill, /ACP_MODEL="<model>"[\s\S]*ACP_REASONING_EFFORT="<effort>"[\s\S]*ACP_EXPECT_REASONING_EFFORT="<effort>"/);
  assert.match(skill, /gpt-6\.3-astra\[ultra\]/);
  const lines = skill.split('\n')
  const noteStart = lines.findIndex(line => line.startsWith('**Retired generations'))
  assert.notEqual(noteStart, -1, 'the retired-generations note is missing')
  const noteLines = new Set([noteStart, noteStart + 1, noteStart + 2, noteStart + 3])
  const oldId = /gpt-6(?:(?:[._-]?[01])?[._-]?sol|(?:[._-]?[0-2])?[._-]?astra)/
  for (const [index, line] of lines.entries()) {
    if (oldId.test(line)) assert.ok(noteLines.has(index), `retired id outside the note at line ${index + 1}: ${line}`)
  }
  assert.match(lines[noteStart + 2] ?? '', /gpt-6\.2-astra/, 'the retired note lost its astra entry')
  assert.match(skill, /every pre-6\.2 `sol` id[\s\S]*pre-6\.3 `astra` id/);
  // Master, 2026-11-19: the lock is a per-family version floor (astra raised to 6.3 on 2026-12-12).
  assert.match(skill, /- `sol`: `6\.2` or newer/);
  assert.match(skill, /- `astra`: `6\.3` or newer/);
  assert.match(skill, /- `terra`: `6\.1` or newer/);
  assert.match(skill, /- `luna`: `6` or newer/);
  assert.match(skill, /- `fable` \(Claude routes\): `5\.2` or newer/);
  assert.match(skill, /edit its digits in all three copies together/);
});

test('every default Codex route and example names astra, never sol', () => {
  for (const file of [
    'party-auto/SKILL.md',
    'party-mode/SKILL.md',
    'party-mode/references/auto-execute.md',
    'party-mode/references/auto-plan-grill.md',
    'task-run/SKILL.md',
    'tmux-teams/SKILL.md',
    'tmux-teams/references/codex-cli-reference.md',
    'tmux-teams/references/codex-tmux.md',
    'tmux-teams/workflows/mailbox-run.js',
  ]) {
    const text = readFileSync(new URL(`../plugins/tmux-teams/skills/${file}`, import.meta.url), 'utf8');
    assert.match(text, /astra/, `${file} does not name astra`);
    assert.doesNotMatch(text, /gpt-6\.2-sol|codexSol|`sol[` ]/, `${file} still defaults to sol`);
  }
  // The top row already names astra, so pin the default row itself, not just the file.
  const read = file => readFileSync(new URL(`../plugins/tmux-teams/skills/${file}`, import.meta.url), 'utf8');
  assert.match(read('task-run/SKILL.md'), /\*\*Default \(`default`[^)]*\):\*\* `astra` \(`gpt-6\.3-astra`\)/);
  assert.match(read('party-auto/SKILL.md'), /`default`: `astra \/ neon \/ opus`/);
  assert.match(read('tmux-teams/references/codex-cli-reference.md'),
    /model = "gpt-6\.3-astra"\nmodel_reasoning_effort = "ultra" .*\| ultra\b/);
  const checks = readFileSync(new URL('../plugins/tmux-teams/skills/party-mode/references/regression-checks.md', import.meta.url), 'utf8');
  assert.match(checks, /current Codex frontier model \(`gpt-6\.3-astra` at `ultra` reasoning effort/);
});

test('every tmux launch of codex pins astra instead of inheriting the account default', () => {
  for (const file of ['SKILL.md', 'references/codex-tmux.md', 'workflows/mailbox-run.js']) {
    const text = readFileSync(new URL(`../plugins/tmux-teams/skills/tmux-teams/${file}`, import.meta.url), 'utf8');
    const launches = [...text.matchAll(/tmux send-keys [^\n']*'(codex\b[^']*)' Enter/g)].map(match => match[1]);
    assert.equal(launches.length, 1, `${file}: expected one codex launch, found ${launches.length}`);
    assert.match(launches[0], /^codex --model gpt-6\.3-astra -c model_reasoning_effort=ultra\b/, `${file} launches codex unpinned`);
  }
});

test('agy-advisor documents the Neon orchestrator default and Neon / Carbon / Argon / Helium / Orchestrator / 3.8 Flash seats', () => {
  assert.match(agySkill, /\$agy-advisor\s+# default seat: gemini-pro-orchestrator-neon \(via `default thinker`\)/);
  assert.match(agySkill, /node <plugin-root>\/skills\/tmux-teams\/scripts\/agy-seat-fallback\.mjs default thinker/);
  assert.match(agySkill, /A seat the caller NAMED is used as written and never resolved over\./);
  assert.match(agySkill, /\$agy-advisor orchestrator-neon\s+# gemini-pro-orchestrator-neon/);
  for (const tier of ['xhigh', 'high', 'medium', 'low']) {
    assert.match(agySkill, new RegExp(`\\$agy-advisor neon-${tier}\\s+# gemini-4-neon-${tier}`));
  }
  assert.match(agySkill, /prints `gemini-helium-xhigh` \(thinker;/);
  assert.match(agySkill, /`default worker` prints `gemini-helium-medium`/);
  assert.match(agySkill, /\$agy-advisor high\s+# gemini-4-carbon-high/);
  assert.match(agySkill, /\$agy-advisor medium\s+# gemini-4-carbon-medium/);
  assert.match(agySkill, /\$agy-advisor low\s+# gemini-4-carbon-low/);
  assert.match(agySkill, /\$agy-advisor carbon\s+# gemini-4-carbon-high/);
  assert.match(agySkill, /\$agy-advisor carbon-high\s+# gemini-4-carbon-high/);
  assert.match(agySkill, /\$agy-advisor carbon-medium\s+# gemini-4-carbon-medium/);
  assert.match(agySkill, /\$agy-advisor carbon-low\s+# gemini-4-carbon-low/);
  assert.match(agySkill, /\$agy-advisor argon-high\s+# gemini-4-argon-high/);
  assert.match(agySkill, /\$agy-advisor argon-medium\s+# gemini-4-argon-medium/);
  assert.match(agySkill, /\$agy-advisor argon-low\s+# gemini-4-argon-low/);
  assert.match(agySkill, /\$agy-advisor helium-xhigh\s+# gemini-helium-xhigh/);
  assert.match(agySkill, /\$agy-advisor helium-high\s+# gemini-helium-high/);
  assert.match(agySkill, /\$agy-advisor helium-medium\s+# gemini-helium-medium/);
  assert.match(agySkill, /\$agy-advisor helium-low\s+# gemini-helium-low/);
  assert.doesNotMatch(agySkill, /\$agy-advisor hydrogen-/);
  assert.match(agySkill, /\$agy-advisor orchestrator\s+# gemini-pro-orchestrator/);
  assert.match(agySkill, /\$agy-advisor orchestrator-argon\s+# gemini-pro-orchestrator-argon/);
  assert.match(agySkill, /\$agy-advisor flash-high\s+# gemini-3\.8-flash-high/);
  assert.match(agySkill, /\$agy-advisor flash-medium\s+# gemini-3\.8-flash-medium/);
  assert.match(agySkill, /\$agy-advisor flash-low\s+# gemini-3\.8-flash-low/);
  assert.match(agySkill, /effective_identity: gemini-4-carbon-high \(matched\)/);
});

test('CLAUDE.md and tmux-teams SKILL.md document the Neon orchestrator default for every AGY role and its helium fallbacks', () => {
  assert.match(claudeMd, /\*\*Every AGY role defaults to `gemini-pro-orchestrator-neon`\*\*/);
  assert.match(claudeMd, /thinker\/advisor\/review gate fall back to\s+`gemini-helium-xhigh` and workers to `gemini-helium-medium`/);
  assert.match(claudeMd, /gemini-pro-orchestrator-argon/);
  assert.match(claudeMd, /Floors: fable `5\.2` \(bare `fable` refused\), Codex sol `6\.2`, astra `6\.3`, terra `6\.1`, luna `6`/);
  assert.match(tmuxSkill, /Default for EVERY role \(worker \/ execution, thinker \/ evaluator, `\$agy-advisor`\):\s+`gemini-pro-orchestrator-neon`/);
  assert.match(tmuxSkill, /worker →\s+`gemini-helium-medium`, thinker \/ evaluator \/ advisor \/ review gate →\s+`gemini-helium-xhigh`/);
});

test('agy-advisor documents explicit Antigravity-hosted Claude Opus/Sonnet seats while keeping family and refusal guards', () => {
  assert.match(agySkill, /\$agy-advisor opus\s+# claude-opus-5-5-high/);
  assert.match(agySkill, /\$agy-advisor sonnet\s+# claude-sonnet-5-5-high/);
  for (const tier of ['high', 'medium', 'low']) {
    assert.match(agySkill, new RegExp(`\\$agy-advisor opus-${tier}\\s+# claude-opus-5-5-${tier}`));
    assert.match(agySkill, new RegExp(`\\$agy-advisor sonnet-${tier}\\s+# claude-sonnet-5-5-${tier}`));
  }
  assert.match(agySkill, /claude-opus-5-5-\{high,medium,low\}/);
  assert.match(agySkill, /claude-sonnet-5-5-\{high,medium,low\}/);
  assert.match(agySkill, /gpt-oss-\*.*gemini-3\.1\*.*remain refused/s);
  assert.doesNotMatch(agySkill, /Never send a `claude-\*` or `gpt-oss-\*` value through this lane/);
  assert.match(agySkill, /Claude\/Anthropic family/i);
  assert.match(agySkill, /never[\s\S]{0,60}default seat or (?:automatic |quota )?fallback/i);
});
