---
name: create-skill
description: "Writes a new skill or changes an existing one in .agents/skills/, after checking that the guidance belongs in a skill rather than an agent, an AGENTS.md line, a rule or a doc. Use when asked to write, add or change a skill. Not for editing AGENTS.md files, rules or agent definitions on their own."
---

# Create a skill

Outcome: a small skill in `.agents/skills/<name>/` that loads when it should and not otherwise in Claude Code, Codex and opencode, written to the standard in `docs/prompting.md` and tested.

If the guidance turns out not to be a skill, put it where it belongs and say so in one line. If it overlaps an existing skill, extend that skill instead of adding a second one.

## 1. Decide whether it is a skill

Every skill's description is loaded into every session (in the harness's list and the root index), except an explicit-only skill's, so each skill costs context even when unused; keep the set small. Decide with "Where each instruction goes" and "Skill or agent?" in `docs/prompting.md`; a deterministic check or transform is a script in `scripts/` instead.

## 2. Write it

- **Text:** "Skills" under "By kind of prompt" in `docs/prompting.md`, including when a skill is explicit-only. Put the trigger in the founder's words and front-load the key nouns, because harnesses shorten descriptions when many skills compete for space.
- **Files, frontmatter and the explicit-only switch:** "How to add" in `docs/harness-compatibility.md`. Edit only `.agents/skills/`.
- **All three harnesses:** write steps any harness can follow, plain Markdown and shell commands, with no tool names or syntax that only one harness has, because the same file runs in Claude Code, Codex and opencode.
- **Scripts** used by this skill alone go in its `scripts/` folder.

## 3. Sync and test

1. Run `just sync`, then `just check`.
2. Write three prompts that should load the skill and three near misses; the best near miss is a quick question on the same topic. For an explicit-only skill, the prompts that should load it invoke it by name, and the near misses are similar requests that do not. Run each in a fresh read-only session of Claude Code, Codex and opencode and note whether the skill loaded.
3. When you change an existing skill, run the same prompts before and after the change and compare.
4. If triggering is wrong, change the description, not the test prompts, because the prompts stand for real requests and a test tuned to pass proves nothing.
5. Put the results (prompt, harness, loaded or not) in the pull request description.
