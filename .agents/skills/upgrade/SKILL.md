---
name: upgrade
description: "Upgrades npm packages, Rust crates, GitHub Actions and tool pins to their newest releases at least 7 days old: checks open security advisories first, reads each changelog against our code, and opens pull requests with one commit per package; given an advisory ID, triages and fixes that advisory. Use only when explicitly invoked: `/upgrade` in Claude Code, `$upgrade` in Codex; in opencode, when the upgrade skill is asked for by name. Not for adding a new dependency."
---

# Upgrade

Outcome, for a routine run: one pull request with every minor and patch update that is due, one commit per package, and the run's summary; one pull request per major update; every update left out held with its reason; `just check` and `just test` passing on each. A run that finds nothing to change ends without a branch and says so.

Given an advisory ID (`/upgrade GHSA-…` or `RUSTSEC-…`), the run triages only that advisory, as [Security fixes](../../rules/dependencies.md#security-fixes) says. If its deadline calls for a fix now, make it on its own branch ([Start](#start)) and finish as step 5 says, with no routine updates and no run summary: its check results go in its pull request description, and none of its commits carries an `Upgrade-Cutoff` trailer, because the next routine run reads the holds from the last summary that does; otherwise report the triage and which run will fix it.

Whoever merges relies on the review and the commit messages without re-reading every changelog, so a wrong "nothing we use" ships a break to members. Say what you checked; a part you could not check is stated as unchecked, which is a valid result.

For a major update whose migration is more than mechanical, bring the founder a plan and a question instead of a branch. What else needs the founder (an age exception, an ignored advisory, an `allowBuilds` entry), and the licence and release-chain checks for a package new to the lockfile, are in the [dependencies rule](../../rules/dependencies.md).

## Start

Work in a new worktree from `origin/main`, with `just setup`. Each pull request of a run has its own branch, named for the run's date in UTC: `upgrade/<date>` for the minor-and-patch one, `upgrade/<date>-<package>` for a major and `upgrade/<date>-security-<package>-<version>` for an advisory fix, named for the version it moves to, however many advisories it closes, each after the package it moves.

The cutoff is the moment the run starts, in UTC to the minute (`date -u +%Y-%m-%dT%H:%MZ`); a version is due only if it was published at least 7 days before it, because pnpm and Cargo count their wait from the moment they resolve, not from a date. The last run is `git log -1 --format=%B --grep='^Upgrade-Cutoff: ' origin/main`. The crate steps below (`cargo deny`, crate updates, `cargo update`) apply only once a root `Cargo.toml` exists; the Rust toolchain and cargo-deny are tool pins and move without one.

GitHub lists come one page at a time, so read every list below with `gh api --paginate`; `{owner}/{repo}` is filled in from the checkout's remote.

## 1. Advisories first

An advisory has a deadline and a routine update does not, so read these before anything else:

- Dependabot alerts: `gh api --paginate 'repos/{owner}/{repo}/dependabot/alerts?state=open'` (the token must be able to read the repository's alerts);
- `pnpm audit --json`;
- `cargo deny --config deny.toml --locked check advisories`, which also reports the crates we depend on directly that are marked unmaintained or unsound;
- each action in `.github/workflows/`: `gh api --paginate '/advisories?ecosystem=actions&affects=<owner>/<repo>'`, against the version in the `# v<version>` comment after its SHA, because Dependabot raises no alert for an action pinned by SHA;
- the security releases of Electron and Node.js, for the `electron` pin, `.nvmrc` and the agent image's Node.js.

Triage each open advisory under the rule. A critical or high one, by that triage, is fixed in its own pull request ahead of the routine updates, because its deadline is days; a moderate or low one joins this run's updates.

## 2. What is due

- **npm:** `pnpm outdated --recursive --format json`; publish dates from `pnpm view <package> time --json`.
- **Crates:** `https://crates.io/api/v1/crates/<crate>/versions` (`created_at`, `yanked`).
- **Actions:** `gh api --paginate repos/<owner>/<repo>/releases` (`published_at`), and the tag's commit with `gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`.
- **Tool pins:** each row of [Changing a version](../../../docs/install.md#changing-a-version), which says how each pin moves and which pins move together.

The target is the newest version due at the cutoff. A routine run never adds an exception to the 7-day wait. Pins that move together (Electron, `.nvmrc` and `@types/node`, as the Node.js row says) are one update in one pull request, a major's when any of them changes major. A pin without semantic versions, such as a dated image or release, goes in the minor-and-patch pull request.

**Holds.** An update left out is held with its reason and the condition for taking it, as a comment on its own line directly above the pin, so it sits with the pin and no list drifts; in a Dockerfile, above the whole instruction that holds the pin, because Docker reads a `#` after an instruction as part of it. It goes when its pin goes.

```yaml
  # held: 3.2 changes how saved drafts load; revisit when 3.2.1 fixes it
  example-lib: 3.1.0
```

A pin in a file without comments (`.nvmrc`, `packageManager` in `package.json`) is held in the run summary, and each run copies the holds it keeps into its own. Read both kinds, and the comment above each override that the [dependencies rule](../../rules/dependencies.md) asks for; re-check each condition, lift the holds and remove the overrides whose condition is met.

## 3. Each changelog against our code

For each due update, read the release notes from our version to the target, find our uses of the package and of every API the notes change, and decide what it changes for us. When it breaks something we use, adapt our code in the same commit, or hold the update.

## 4. Commits and pull requests

These messages are the logbook. The repository squash-merges, and GitHub writes each commit's subject (as `* <subject>`) and body into the squash commit's message, so the per-package messages reach `main` as that commit's body, not as separate commits, and the last one's trailer stays a trailer.

- **Minor and patch updates:** one pull request per run, one commit per package, so a bad update can be dropped alone. Subject `Upgrade <package> <from> → <to>`; the body gives the ecosystem, the release date and age at the cutoff, patch or minor, the changelog link, what it changes for us ("nothing we use" when that is what step 3 found) and the code changed, if any.
- **Lockfile refresh,** a commit after the updates, so transitive dependencies do not age and their fixes arrive: regenerate `pnpm-lock.yaml` (delete it and every `node_modules` folder, then run `pnpm install`, because pnpm otherwise rebuilds the lockfile from what is installed) and run `cargo update`; both respect the 7-day wait. The body lists the transitive packages that changed and each new one with its licence.
- **Run summary,** the last commit, written once after step 5's checks with `git commit --allow-empty`, because it may change no file: it carries the hold comments added or lifted, and its message gives the sources read, the holds kept, added or lifted with their reasons (all of them for pins without comments) and the advisories seen and where each went; it ends with the trailer `Upgrade-Cutoff: <cutoff>`. It goes in the minor-and-patch pull request, which a run opens whenever it changes anything, even with no minor or patch update.
- **Each major update:** its own pull request, with commits in the same form.
- **The pull request description** shows the updates as a table (package, from → to, age, kind, what it changes for us), then the held updates, the advisories and the check results.

## 5. Finish

1. Run `just check` and `just test` on each branch. Fix what fails; an update that cannot be made to pass is dropped and held, not left as a failing commit. Then, on a routine run, commit the run summary (step 4).
2. Push each branch and open its pull request. For an Electron major, then run the full tier on the pushed branch (`gh workflow run full.yml --ref <branch>`), wait for that run with `gh run watch <run id> --exit-status`, and put its result in the pull request description; after a fix, push and run it again.
3. Each pull request is reviewed as every change is ([reviewing](../../../docs/reviewing.md)) and merges as the root [`AGENTS.md`](../../../AGENTS.md#how-work-reaches-main) says.
4. Report: the pull requests, the holds, the advisories and the questions for the founder.
