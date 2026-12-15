---
name: upgrade
description: "Upgrades npm packages, Rust crates, GitHub Actions and tool pins to their newest releases at least 7 days old: checks open security advisories first, reads each changelog against our code, and opens pull requests with one commit per package; given an advisory ID, triages and fixes that advisory. Use only when explicitly invoked: `/upgrade` in Claude Code, `$upgrade` in Codex; in opencode, when the upgrade skill is asked for by name. Not for adding a new dependency."
---

# Upgrade

Outcome, for a routine run: one pull request with every minor and patch update that is due, one commit per package; one pull request per major update; a hold comment at the pin of each update left out; `just check` and `just test` passing on each. For a run given an advisory ID (`/upgrade GHSA-…` or `RUSTSEC-…`), only step 1, for that advisory. A run that finds nothing due ends without a branch and says so.

The founder merges on the review and the commit messages without reading every changelog, so a wrong "nothing we use" ships a break to members. Say what you checked; a part you could not check is stated as unchecked, which is a valid result.

Bring the founder a question instead of a change for: a major update whose migration is more than mechanical (with a plan), skipping the 7-day wait, ignoring an advisory, and an `allowBuilds` entry. The [dependencies rule](../../rules/dependencies.md) holds the rest that applies: catalog pins, the licence of each package new to the lockfile, the release chain's supply-chain rule.

## Start

Work in a new worktree from `origin/main` on the branch `upgrade/<cutoff>`, with `just setup` and `pnpm install --frozen-lockfile`. The cutoff is today's date in UTC; a version is due only if it was published at least 7 days before it. The last run's cutoff is `git log -1 --format='%(trailers:key=Upgrade-Cutoff,valueonly)' --grep='^Upgrade-Cutoff: ' origin/main`.

## 1. Advisories first

An advisory has a deadline and a routine update does not, so read these before anything else:

- Dependabot alerts: `gh api 'repos/yourterms/yourterms/dependabot/alerts?state=open&per_page=100'` (the token needs the `security_events` scope);
- `pnpm audit --json`;
- once a root `Cargo.toml` exists, `cargo deny --config deny.toml --locked check advisories`, which also reports crates marked unmaintained or unsound;
- each action in `.github/workflows/`: `gh api '/advisories?ecosystem=actions&affects=<owner>/<repo>'`, against the version in the `# v<version>` comment after its SHA, because Dependabot raises no alert for an action pinned by SHA;
- the security releases of Electron and Node.js, for the `electron` pin, `.nvmrc` and the agent image's Node.js.

Each open advisory is triaged and fixed as [Security fixes](../../rules/dependencies.md#security-fixes) says, in its own pull request, ahead of the routine run.

## 2. What is due

- **npm:** `pnpm outdated --recursive --format json`; publish dates from `pnpm view <package> time --json`.
- **Crates:** `https://crates.io/api/v1/crates/<crate>/versions` (`created_at`, `yanked`).
- **Actions:** `gh api repos/<owner>/<repo>/releases` (`published_at`), and the tag's commit with `gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`.
- **Tool pins:** each row of [Changing a version](../../../docs/install.md#changing-a-version), which also says how each pin moves and which pins move together (Electron, Node.js and `@types/node`).

The target is the newest version due at the cutoff. A routine run never adds an exception to the 7-day wait.

**Holds.** An update left out is held with a comment at its pin, so the hold disappears with the pin and no list drifts: `example-lib: 3.1.0  # held: 3.2 changes how saved drafts load; revisit when 3.2.1 fixes it`, in the same form in `Cargo.toml`, after an action's SHA or beside a tool pin. Re-check every hold's condition on each run and lift those that are met.

## 3. Each changelog against our code

For each due update, read the release notes from our version to the target, find our uses of the package and of every API the notes change, and decide what it changes for us. When it breaks something we use, adapt our code in the same commit, or hold the update.

## 4. Commits and pull requests

These messages are the logbook: squash merges here keep every commit message, so they reach `main` and `git log` finds them.

- **Minor and patch updates:** one pull request per run, one commit per package, so a bad update can be dropped alone. Subject `Upgrade <package> <from> → <to>`; the body gives the ecosystem, the release date and age at the cutoff, patch or minor, the changelog link, what it changes for us ("nothing we use" when that is what step 3 found) and the code changed, if any.
- **Lockfile refresh,** a commit after the updates, so transitive dependencies do not age and their fixes arrive: regenerate `pnpm-lock.yaml` (delete it and run `pnpm install`) and run `cargo update`; both respect the 7-day wait. The body lists the transitive packages that changed and each new one with its licence.
- **Run summary,** the last commit: the sources read, the holds kept, added or lifted with their reasons, the advisories seen and where each went, and the check results; it ends with the trailer `Upgrade-Cutoff: <cutoff>`. It goes in the minor-and-patch pull request, or in a major's when the run has none.
- **Each major update:** its own pull request on `upgrade/<cutoff>-<package>`, with commits in the same form.
- **The pull request description** shows the updates as a table (package, from → to, age, kind, what it changes for us), then the held updates and the advisories.

## 5. Finish

1. Run `just check` and `just test` on each branch, and for an Electron major also the full tier (`gh workflow run full.yml --ref <branch>`). Fix what fails; an update that cannot be made to pass is dropped and held, not left as a failing commit.
2. Push each branch and open its pull request; it is reviewed as every change is ([reviewing](../../../docs/reviewing.md)), and the founder merges.
3. Report: the pull requests, the holds, the advisories and the questions for the founder.
