---
name: release
description: "Runs YourTerms' releases on GitHub as an agent: cuts and publishes a Latest release under the release rules, raises or lifts a release-blocker, files a regression against a published release, and proposes a release for Stable. Use only when explicitly invoked: `/release` in Claude Code, `$release` in Codex; in opencode, when the release skill is asked for by name. Not for building an installer or host archive to try a branch, nor for the founder's promotion to Stable."
---

# Release

Outcome, by the task you were given:

- **Cut** (the default): release `v<version>` published as a pre-release on the public repository's GitHub Releases, checked as [step 7](#7-check-the-release) says, and its link reported.
- **Block** or **unblock**: a `release-blocker` raised on an issue, or lifted ([Holds](#holds)).
- **Regression in `v<version>`**: an open `regression` issue that names it, and its page marked once a fix is out ([A bad release](#a-bad-release)).
- **Propose `v<version>`**: an open issue that proposes it for Stable with the evidence, or a report of the condition it fails ([Propose for Stable](#propose-for-stable)).

The rules, their reasons and what the founder decides are in [Making a release](../../../docs/releasing.md#making-a-release) and [Promotion to Stable](../../../docs/releasing.md#promotion-to-stable); this skill is how an agent carries them out. A Latest release needs no one's approval: the gate, `scripts/release.py`, decides. Latest installs take it without anyone checking it again, and a version tag or published release never changes, so a wrong release reaches members and stays until the next one.

Stop and report, naming the step and quoting the gate's or GitHub's message, when a command here fails or refuses, when you cannot tell which run is yours, or when the task would also change the release rules, the gate, the release workflows or the GitHub settings, because those reach `main` through their own pull request before a release relies on them. Moving or deleting a tag, deleting or republishing a release and promoting to Stable are not yours to do. A stop with its reason is a valid result.

## Setup

Work in a clone or worktree whose `origin` is the public repository, with `gh` signed in to credentials that have the [permissions an agent needs](../../../docs/releasing.md#an-agents-credentials). Set `export GH_REPO=<owner>/<name>` from `git remote get-url --push origin`, so every `gh` command and the gate act on that repository.

Before the first release, check once and stop, telling the developer what the founder must set up, if any fails:

- `git show origin/main:packages/protocol/src/release-key.json` lists at least one key under `latest`.
- `gh api repos/$GH_REPO/immutable-releases --jq .enabled` prints `true`; if the call is refused (403 or 404), ask the developer to confirm the setting instead of reporting it off.
- `gh label list --search release` shows `release-blocker` and `gh label list --search regression` shows `regression`, and `before-update` exists; create a missing one with `gh label create <name> --description "<what it means, from the release rules>"`.

## Cut a Latest release

### 1. The commit and its tests

1. `git fetch origin --tags`; the version is `python3 scripts/version.py next`.
2. For each workflow in `REQUIRED_TESTS` in `scripts/release.py`: `gh workflow run <workflow> --ref main` prints its run's link; without one, stop. The commit to release is the first run's `gh run view <id> --json headSha --jq .headSha`; every other run's `headSha` must be the same, or start this step again. Wait with `gh run watch <id> --exit-status`; if one fails, report its failing jobs and stop.
3. `git fetch origin`, then `git merge-base --is-ancestor <commit> origin/main` must succeed.

### 2. The notes

1. The last published release is `gh release list --exclude-drafts --limit 1 --json tagName --jq '.[].tagName'`.
2. Its pull requests: for each `<sha>` in `git log --first-parent --format=%H <last tag>..<commit>` (all of `main` before the first release, its first commit excluded), `gh api repos/$GH_REPO/commits/<sha>/pulls --jq '.[] | "#\(.number) \(.title) \([.labels[].name])"'`; read one with `gh pr view <number>` where its title does not say what changed for members.
3. Write `notes.md`, outside the checkout, as [release notes](../../../docs/releasing.md#release-notes) says. If every pull request is internal, stop: there is nothing to release yet.
4. `python3 scripts/release.py ready <commit> notes.md`. A refusal about the notes is yours to fix; on any other, stop.

### 3. Tag

```sh
git tag -a --cleanup=verbatim -F notes.md v<version> <commit>
git push origin v<version>
```

`--cleanup=verbatim` keeps the `###` headings, which git's default cleanup deletes as comments. If the push is refused because the tag exists, another agent took the version: `git tag -d v<version>`, then take the next version from step 1.1 and tag again.

### 4. Build

The build is the one run in `gh run list --workflow release.yml --branch v<version> --event push --json databaseId --jq '.[].databaseId'`; GitHub can take a few seconds to list it, so list again for up to a minute before stopping. Wait with `gh run watch <id> --exit-status`. If it fails, report its failing step (`gh run view <id> --log-failed`) and stop; the version stays unused.

### 5. Publish

`gh workflow run publish.yml --ref main -f tag=v<version>` prints the publish run's link, named `publish v<version>`; without one, stop. Wait with `gh run watch <id> --exit-status`.

### 6. If publishing failed

Read `gh run view <id> --log-failed`. The gate's message says whether a draft or a published release may exist and names it; report it with what `gh release view v<version> --json isDraft,isPrerelease` shows, or that no release exists. If the job failed before the gate ran or without its message, report what the log shows and that the state is unknown. Then stop; another attempt takes the next version once the cause is fixed.

### 7. Check the release

- `gh release view v<version> --json isDraft,isPrerelease,assets,body`: a published pre-release whose assets are exactly `YourTerms-Setup-<version>-x64.exe`, `yourterms-host-<version>-linux-x64.tar.gz`, `SHA256SUMS` and `SHA256SUMS.sig`, and whose text is `notes.md`.
- `gh api repos/$GH_REPO/releases/tags/v<version> --jq .immutable` prints `true`, and `git ls-remote origin 'refs/tags/v<version>^{}'` gives `<commit>`.
- `gh release download v<version> --dir <empty folder>`, then check it there as [the signed list](../../../docs/releasing.md#the-signed-list) says, with the `latest` key from `git show <commit>:packages/protocol/src/release-key.json`: a good signature, `SHA256SUMS` naming exactly the two files, and `OK` for each.

On any difference, report it and stop. Otherwise report the release's link and what was checked.

## Holds

- **Raise** a `release-blocker` for a break in what `main` would ship: `gh issue create --label release-blocker --title "<what is broken>" --body "<how it shows>"`, or `gh issue edit <number> --add-label release-blocker`.
- **Lift** it once the fix is merged: `gh issue close <number> --comment "Fixed by #<pull request>"`. A blocker the founder raised is his freeze, so leave it to him.

## A bad release

1. `gh issue create --label regression --title "v<version>: <what broke>" --body "<how it shows>"`, with the version in the title as `v<version>`, because the promotion command finds regressions by it.
2. Fix it forward: a pull request that reverts the change or fixes it, then a new cut.
3. Once a release fixes it, mark the bad one's page: `gh release view v<version> --json body --jq .body > notes.md`, put `> Known problem: <what>. Fixed in v<fix>.` above the rest, leaving the rest as it is, and `gh release edit v<version> --notes-file notes.md`. Then `gh issue close <number> --comment "Fixed in v<fix>"`.
4. If it destroys data, leaks a secret or carries malicious code, also raise a `release-blocker` and tell the developer, because deleting a release is the founder's decision.

## Propose for Stable

1. `gh release view v<version> --json isDraft,isPrerelease,publishedAt` shows a published pre-release, and the last Stable release is `gh release list --exclude-drafts --exclude-pre-releases --limit 1 --json tagName --jq '.[].tagName'`.
2. Check each condition in [Promotion to Stable](../../../docs/releasing.md#promotion-to-stable): the days since `publishedAt`; `gh issue list --label regression --state open --json number,title,body` names neither this version nor a release published after the last Stable one; and how the founder's install and the update from the last Stable release show it ran. If the days or a regression rule it out, report why and stop.
3. `gh issue create --title "Promote v<version> to Stable" --body-file proposal.md`, where `proposal.md` gives each condition with its evidence (for the two that are not mechanical, what was seen, for the founder to judge), the commit, `gh release download v<version> -p SHA256SUMS -O -`, and the command he runs: `just release-promote v<version>`. Close an older open proposal it replaces with a comment linking the new one. Report the issue's link.
