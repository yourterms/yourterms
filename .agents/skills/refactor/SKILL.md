---
name: refactor
description: "Runs a cleanup pass after a batch of features: simplifies code and tests, removes duplication and questions whether recently added things are still needed, on a named area or on everything since the last pass. Use only when explicitly invoked: `/refactor` in Claude Code, `$refactor` in Codex; in opencode, when the founder asks for a refactor or cleanup pass by name. Not for a quick question about one function, and not for bug hunting."
---

# Refactor

Outcome: a branch of small cleanup commits that change no behaviour, with `just check` and `just test` passing; and a question to the founder for each cleanup that would change behaviour. A pass that finds nothing worth changing is a valid result: it ends without a branch or pull request, and its report says so and what it covered.

## Target

The founder may name one: a folder, an area of the app, a range of commits. With none, the pass is a default pass: everything on `main` after the commit the last default pass examined, which that pass's last commit records in the trailer `Refactor-Default-Pass: <commit>` (`git log -1 --format='%(trailers:key=Refactor-Default-Pass,valueonly)' --grep='^Refactor-Default-Pass: ' main`), plus a lighter look at the files changed most often in recent history (`git log`), because that is where mess builds up. A pass on a named target does not move that starting point, because it left the rest unchecked, and neither does a pass that changed nothing, because it records nothing. With no default pass on `main` yet, the pass covers the whole repository.

A suggestion the founder already rejected is written, with its reason, in the README of the component it concerns, where reviewers check designs too; read it there and do not suggest it again.

## What to look for

The forms of needless complexity in "The simplest solution that works, every time" in the root `AGENTS.md`, plus:

- duplicated code that one function, component or module could replace;
- code, options and features that nothing uses any more, or that the doc or ruling that asked for them no longer needs;
- tests that do not meet `docs/testing.md`, judged as its "Auditing existing tests" section says;
- simplifications that make the code harder to read. These are not wins: clear beats short.

## How to work

- Split a large target among subagents, each with its own area, and run them in parallel. One session cannot read a whole repository well, and fresh eyes find more. Each finding names its place and its concrete cost, such as "the same date parsing in three files". Check each one against the code before you act on it.
- Apply a cleanup only if it changes nothing a member, another component or a test can observe. A test that still passes stays as written. A test that has to change shows that behaviour changed, unless the test was tied to internals; then replace it at the public interface, as `docs/testing.md` says, in the same commit.
- Removing a feature, an option or a ruled behaviour is the founder's decision. Ask, with what it is, who asked for it and what removing it saves; don't remove it on your own.
- Keep each commit to one kind of change, with the tests passing after it, so a reviewer can tell at a glance that nothing was meant to change. Start each commit message with `Refactor:`.
- Update the doc that describes what you changed, in the same commit (root `AGENTS.md`, "Keeping docs current").

## Finish

1. Run `just check` and `just test`. Fix what the cleanup broke; report a failure that was already there before the pass instead of fixing it, because it is outside the task.
2. On a default pass, end the last commit's message with the trailer `Refactor-Default-Pass: <commit>`, the full hash of the commit of `main` the pass examined; a pass on a named target writes no trailer, so no target name can be taken for a default pass. When the founder answers a question, write the decision and its reason in the README of the component it concerns, in the same branch, so reviewers and a later pass find it.
3. Review the branch as any change is reviewed (`docs/reviewing.md`).
4. Report to the founder: what changed, what the pass covered and the open questions.
