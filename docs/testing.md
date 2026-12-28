# Testing

Tests here exist to catch real regressions in behaviour someone depends on. A test that cannot fail for a credible bug, or that breaks on a harmless refactor, costs more than it protects, so it does not belong here. Agents left to themselves write many slow tests that guard nothing; the rules below keep the suite few, simple, useful and fast.

The rules follow Khorikov's four pillars of a good test (*Unit Testing: Principles, Practices, and Patterns*): protection against regressions, resistance to refactoring, fast feedback and maintainability.

## What we test, and how

| Layer | Use it for |
|---|---|
| Unit tests | Pure logic with a clear contract: parsers, encodings, calculations, state transitions. In the desktop app, only the interface's state logic (what the app holds and shows for each event); markup and styling are judged by eye and by review |
| Integration tests | A real boundary in-process or on the local machine. The runner is tested through the protocol, as the desktop drives it, with a scripted model at the AI SDK's model interface that streams what each test needs (text, reasoning and tool calls), including a runner killed mid-turn and a client reconnecting from its last sequence number; the agent host's tool flows run without Docker. The fixtures are in [the runner's tests](../apps/runner/README.md#tests). Scripts are tested against a temporary directory |
| End-to-end tests | At most a handful of flows through the real app, desktop and runner together, for what only the whole app shows |
| Container tests | The agent's computer on the real Docker and gVisor, for what only the real sandbox shows: sudo, Stop killing inside it, its limits, its network blocks, and the runner's tools and local MCP servers running in it ([below](#container-tests)) |
| Machine test | The agent host's install and update as its owner runs them, as root on a real machine ([below](#the-machine-test)) |
| Review | Logic that is cheaper to read than to test, and prompts (reviewed against [prompting.md](prompting.md)) |

Prefer the strongest boundary that is still fast and deterministic. One test owns each contract; do not repeat the same regression at every layer it crosses.

The tests make no network calls, the container and machine tests aside (the Windows update test's job fetches its two old releases in a step of its own, before the test, which never starts them, as they would ask GitHub for releases), and `just e2e` only once the machine has Electron's release, which the first build fetches ([install](install.md#desktop-app)). A check that calls a real model is therefore no test; what it is instead is below.

## Test, eval or benchmark

What an agent does comes from our code, from what we give the model and from the model itself. We control the first, share the second and only choose the third, so each is checked in its own way. Ask: **if this goes wrong, what would we change?**

| We would change | It is | What to do |
|---|---|---|
| Our code | A test | Follow the rest of this page. When the app can enforce something, build it in code and test it, because a model can always slip. If payments may only go out with approval, a block in the app is a control, and a line in a prompt is not. |
| Our instructions, our tools or what the app shows the model | An eval | Keep it when it meets the rules below. |
| Only which model we use | A benchmark | Do not keep it here. Adding up numbers or writing good Dutch is the model maker's work, which others already measure. |

An eval belongs here when all of these hold:

1. **It checks our part, not the model's skill.** When the agent has no source for a tax rate, it checks that the reply does not present the rate as settled, as our prompt asks, not that the model knows the rate. When in doubt, run it with and without our instruction. If that makes no difference, look again at what the eval measures. Whether the instruction can go too is for [Check the reason before cutting a rule](prompting.md#product-prompts), because a protection stays until the app enforces it, however well a model does without it.
2. **It has a reason.** A model really made the mistake, or it is the opposite case, which keeps a fix from making the agent too careful or too eager. Without a recorded mistake, only when one miss would harm the member: money, private data, an action without approval or an alert that never comes.
3. **No other eval covers it,** and no code makes the mistake impossible. Once the app enforces a behaviour, its eval goes and a test takes over.

An eval gives a rate, not a yes or no, because the same model answers differently each time. Run it several times and compare before and after a change on the same model. It costs money and varies, so it never decides whether a change can merge in CI. A check of an eval's own scoring on written answers calls no model and is an ordinary test, so the cases it uses stay with it. How the runner's evals are written and run is in [its prompts README](../apps/runner/prompts/README.md#evaluation-tasks).

## Container tests

`just test-containers` runs the runner's container tests ([what they cover](../apps/runner/README.md#tests)) on the real Docker and gVisor. They are a command of their own because they need Docker and gVisor and take minutes, which `just test` must not. It builds the agent image for a stack of its own, `test-<random>`, and removes every object with that stack's label when it ends, failed or not. It needs Linux with Docker and gVisor set up as [install](install.md#agent-host) says, so it is not part of `just test`, which leaves out every `*.containers.test.ts`. Run it on the agent host before a change to the host or the agent's computer merges; CI runs it in the full tier ([tiers](#tiers-and-time-limits)). It takes under a minute once the image's layers are cached; the first build adds a few minutes.

This layer is exempt from two rules below, because what it proves lives outside the process: it uses the network (apt, the internet, the host's own addresses), and it runs longer than [Speed](#speed) allows. The network checks fail, naming the step, until the host firewall is applied; such a failure is reported as blocked on that step, never skipped.

## The machine test

`python3 apps/runner/release/machine_test.py` installs the agent host from its release, updates it and goes back, as root through `sudo`, on a real machine with systemd, Docker and gVisor, because the installer's and the updater's own tests run as an ordinary user on a temporary root and never reach systemd, Docker or root. It runs owner commands taken from the member pages ([installing](../help/installing.md), [updating](../help/updating.md)) and checks the host after each. Which commands it takes from the pages, which it supplies itself and why, what each step checks and what it leaves out are in [the runner's tests](../apps/runner/README.md#tests).

The full tier runs it as the job `machine` on a fresh GitHub runner ([tiers](#tiers-and-time-limits)), which takes about four minutes, so no release ships whose host cannot install and update. Like the container tests it uses the network and runs past [Speed](#speed)'s limits. Run it yourself only on a throwaway machine, because it sets the machine up and leaves the host installed, and refuses a machine with one already: Ubuntu on x64 with systemd, the [tools](install.md#tools) the build needs, and a user with `sudo`.

It stops at the first failed check, or any error, printing `machine test: <step>: …` with the step and what it expected, or the error, to the job's log. In `apps/runner/out/machine-test/` it leaves `machine-test.log` once it has run its first command: each command it ran through the shell, with its output, in order. The checks it makes quietly, such as of the service's state and the vault key's digest, are not in it; a failed one shows only in that `machine test:` line. It also leaves `update-<version>.txt`, the output of each update that ended, and, after a failure, `journal.txt`, the journal of the host, its firewall and Docker. The job keeps that folder as an artifact when it fails; a failure in the job's tool setup, before the test starts, is in the job's log only.

## Before adding a test

Answer all four; if one has no good answer, do not add the test:

1. Which observable behaviour, invariant or independent contract does it protect?
2. Which credible regression would make it fail?
3. Why does existing proof (another test, `just check`, a review) miss it?
4. Does it need an export, flag, wrapper or hook that production code does not use? If so, is that allowed under [Not allowed](#not-allowed)?

## Not allowed

- Tests that read source code or built artifacts and assert on their text: source greps, "file contains X", snapshots or goldens taken from the code under test, copied inventories or manifests. Expected encodings come from the spec, the real system, or are worked out by hand. Consistency of repository files is `just check`'s job, not a test's.
- Assertions on implementation shape: which function was called, with which arguments, in which order, unless that order is the contract.
- Self-comparisons and expected values computed by the code under test.
- Mocks that supply the behaviour being asserted, and test-only seams in production code: test at a real boundary instead. Parameters production also passes (path, clock, seed, the model client) are not seams. The one exception is the desktop app's update stand-in, with its reason in [the desktop's end-to-end flows](../apps/desktop/README.md#end-to-end-flows).
- Tests without a meaningful assertion, and negative controls that pass for an unrelated reason.
- Fixtures that invent behaviour the real system never produces. A provider's own stream (its HTTP chunks), where a test needs one, is recorded from the real provider, never written by hand; the stand-in model is the one exception, under [How to write them](#how-to-write-them).

## Keep

Tests of independent contracts are worth keeping even when slow or static: the protocol's messages, the session log's format, file formats, configuration and defaults, security boundaries such as approvals, pins and version selection, ordering that callers observe. A failing test is first a possible bug to fix, not a test to delete.

## How to write them

- Tests sit next to the code they test, because whoever changes the code then finds the test, with test data in a sibling `fixtures/` folder:
  - TypeScript: `<name>.test.ts` (or `.test.tsx`) beside `<name>.ts`, run by Vitest.
  - Rust: unit tests in a `#[cfg(test)] mod tests` at the end of the file, tests of a crate's public interface in its `tests/` folder, run by `cargo test`.
  - Python scripts: standard-library `unittest`, named `test_<script>.py` beside the script; the checks in `scripts/checks/` share one `test_checks.py`, because each check is a few lines.
  - End-to-end flows: `<name>.e2e.ts` in `apps/desktop/e2e/`, run by Playwright, which drives the real Electron app against the app's build and an agent host the test starts in its own process, each on its own temporary profile; they find elements by role and accessible name, never by class. Playwright leaves each failed attempt's error context in `apps/desktop/e2e/test-results/`. In CI that folder also holds a trace for each app the failed attempt launched. When the full tier's `e2e` job fails, it uploads the folder as `e2e-results` for seven days. `just e2e` builds the app and runs them (on Linux each app on a virtual screen of its own); which tier they belong to is under [Tiers and time limits](#tiers-and-time-limits). What the flows launch and what they assume about the system are in the [desktop README](../apps/desktop/README.md#tests).
  - The flows drive real processes, which take no fake clock, so they run on real time and wait for what the window shows, never for a fixed time.
  - **A stand-in model.** The flows' model provider is a local OpenAI-compatible server, the only hand-written provider stream, because it makes the flows cheaper, faster and more reliable. It streams only the minimal chunks every such provider sends, in the published Chat Completions streaming format, for the replies a flow scripts (text, and where a flow needs them reasoning and tool calls), so these flows prove the app and the runner, not how a real provider streams. The runner's tests of continuation data (what a provider returns to continue a reply later, such as signed reasoning) use it too, because they must pass through the real adapters. For them it stays simple and limited, since a full imitation of each provider costs upkeep and is likely wrong: it streams only as much of each provider's format as the adapters need to read a reply with signed data, and imitates a provider only where a recording cannot test, a provider refusing or dropping signed data after the history before it changed, checking only what the provider documents for that. Everything else about a provider, its stream shapes, where it puts its data and its error envelopes, is tested against the real provider in the live test (`apps/runner/scripts/continuation-live.ts`), never imitated. It sends a scripted reply at once. A test that must act mid-reply queues a stream instead (`model.stream()`). Each write sends words in uneven bursts, as a real model's stream comes. The test waits for what the window or client shows before it writes more or closes the stream, so the reply cannot end before the action. Where it lives is in [the desktop's tests](../apps/desktop/README.md#tests).
  - Streams recorded from a real provider belong in the runner's integration tests, for a test of how the runner reads a provider's HTTP stream. There are none yet: the runner's tests sit at the AI SDK's model interface (the scripted model), above those chunks, apart from the stand-in's.
- Deterministic and offline: no network, real accounts, secrets or model calls; time, randomness and ordering are fixed (fake clock, seeded values, sorted output), or, in the end-to-end flows, waited for rather than assumed; temporary directories, never the real `~/.yourterms` or home directory. A test that fails for reasons outside the code teaches everyone to ignore failures.
- Table-driven where cases share setup. Small factory helpers are fine, but each test shows the inputs it depends on (DAMP over DRY). No loops or branches in test bodies, apart from iterating a case table.
- Test names state the behaviour they protect; add a one-line comment when the name cannot say why it matters, such as the bug it reproduces.
- A bug fix brings its test. A regression test fails before the fix for the intended reason and passes after it. Check any new test by breaking the line it guards: it must fail.
- Never change an expected value to make a test pass unless you show the old value was wrong.
- Fix or delete a flaky test; never skip it or let a retry pass it ([flaky flows](#tiers-and-time-limits)).
- Test count and coverage are never goals; the four questions above decide what gets a test.

## Speed

`just test` stays under 60 seconds on a laptop, a target for authors and reviewers that no check enforces, because agents run it after every change and CI runs it on every pull request, and a slow suite gets skipped; the per-test and per-suite limits are under [Tiers and time limits](#tiers-and-time-limits). Tests never sleep or wait a fixed time: unit and integration tests advance a fake clock, and every test waits for the event it expects, except one that shows something does not happen, which watches for it for a set time and says why; only the stand-in model spaces out its bursts in tests that act mid-reply, under [How to write them](#how-to-write-them).

## Tiers and time limits

**What runs where.** `just test` runs the fast tier's tests: the script tests and the unit and integration tests. `just e2e` runs the end-to-end flows, or the flow files it is given (`just e2e scroll.e2e.ts`), and `just test-containers` the container tests.

**The tiers.** Pull-request CI exists to say quickly and cheaply which pull requests can merge and which break the product, because a long CI costs money and blocks merging. So it runs only the fast tier, and the slow tests run on demand and before a release, as OpenClaw does. A test's tier follows from its layer, with no hand-kept lists:

| Tier | What runs | When |
|---|---|---|
| Fast | `just check`, the secrets scan and `just test` ([ci.yml](../.github/workflows/ci.yml)), plus, on a pull request only, the review of the dependency versions it adds ([security fixes](../.agents/rules/dependencies.md#security-fixes)), and, when a change touches it, the rebuild of the Windows app's `Update.exe` ([releasing](releasing.md#the-windows-app)) | Every pull request and push to `main`; required through `ci-ok`. The tests run even when `just check` fails, so one failure cannot hide another |
| Full | The fast tier, the end-to-end flows, the Windows Setup's build ([releasing](releasing.md#the-windows-app)), the macOS disk image's build and launch ([releasing](releasing.md#the-macos-app)), the Windows app updating itself on Windows ([releasing](releasing.md#installing-an-update)), the Mac app updating itself on a Mac and the update flows there ([releasing](releasing.md#how-the-mac-app-updates)), the release gate's [mutation proof](releasing.md#the-gate), the container tests and the [machine test](#the-machine-test) ([full.yml](../.github/workflows/full.yml), which runs the fast tier's jobs too, so one green run is the whole tier's result for its commit) | On demand for a pull request or branch (`gh workflow run full.yml --ref <branch>`), and before a release ([releasing](releasing.md#making-a-release)); locally, whole or in part, when a change needs it, since a developer's own machine may be faster than CI's runners |

**The Windows update test** runs in CI only: `gh workflow run full.yml --ref <branch>` runs the full tier, whose `windows-update` job runs it ([releasing](releasing.md#installing-an-update)). It kills every YourTerms, installs test builds over the installed app and deletes the default profile, so `windows-update.ts run` refuses to run outside CI (`CI=true`) or where YourTerms is installed or has a default profile. It waits for states it observes, but for two things that give no event: a start that opens no window, which it gives 30 seconds, and the points at which it cuts Squirrel's update off, which are files appearing that it polls for every 5 milliseconds; both are said in the test. On a throwaway Windows machine of your own, with `CI=true` set, run what the `windows-update` job in [full.yml](../.github/workflows/full.yml) runs: `node apps/desktop/e2e/windows-update.ts build apps/desktop/out/windows-update`, the job's step that fetches the two old Setups into `apps/desktop/out/windows-update/nsis`, then `node apps/desktop/e2e/windows-update.ts run apps/desktop/out/windows-update`.

**The Mac update test** runs in CI only too: the full tier's `macos-app` job runs it with `just desktop-mac-update` ([releasing](releasing.md#how-the-mac-app-updates)), on an Apple silicon runner. It adds two throwaway signing keychains to the account's keychain search list, signs test builds with them, and replaces the account's own YourTerms profile and Squirrel.Mac's cache for the app, so `mac-update.ts` refuses to run unless `CI` is exactly `true`, and refuses an account that already holds that profile or cache. It runs on a throwaway account only; on a Mac of your own, make a new user for it and run the recipe there with `CI=true` set, after `pnpm install`. It waits for states it observes, but for one thing that gives no event: that nothing of the built-in updater starts before the member's click, which it watches for a minute with Automatic updates off, sampling every 200 ms for a feed folder, Squirrel.Mac's cache and ShipIt's job. The automatic restart has its own flow (`updates.e2e.ts`).

**Time limits.** Every test keeps to its limit, and a run that breaks one fails, because a limit forces tests that are necessary and run efficiently. Per-test limits stop one slow test; per-suite limits stop many fast tests adding up. Each is set in the tool that runs the tests: Vitest's config, the `test-containers` recipe, the flows' Playwright config and CI's fast-tier step. `unittest` has no limit per test, so a script test's 5 seconds is a rule for its author and reviewer, and only the fast tier's 150 seconds stops it in CI:

| Limit | Seconds |
|---|---|
| One unit or integration test | 5 |
| One end-to-end flow | 20 |
| One container test | 60 |
| The fast tier's tests, in CI | 150 |
| All end-to-end flows | 240 |

A limit changes only for a good reason, after an [audit](#auditing-existing-tests) has shown that no further simplification can be done, and with the founder's OK.

**In a pull request.** Run every flow the pull request edits (`just e2e <file>`, or `just e2e --only-changed=origin/main` for every flow the branch changed or whose helpers it changed), since pull-request CI runs none. State the measured time of each new test file, whatever its layer.

**Flaky flows.** CI retries a failed flow once, only to tell flaky from broken: a flow that passes only on its retry is reported as flaky, not broken, and the run still fails. Fixing it stays the priority.

## Auditing existing tests

When tests feel heavy, audit before adding: read each test with its subject and history, then keep, rewrite or delete it by the rules above, and record what proof remains for anything deleted. Never aim for a deletion count. Adapted from OpenClaw's `test-audit` skill (`.agents/skills/test-audit/SKILL.md` in github.com/openclaw/openclaw, MIT, read 2026-11-03).
