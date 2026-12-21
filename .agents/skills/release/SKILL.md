---
name: release
description: "Runs YourTerms' releases on GitHub as an agent: cuts and publishes a Latest release under the release rules, raises or lifts a release-blocker, files a regression against a published release, and proposes a release for Stable. Use only when explicitly invoked: the founder asks for the release skill by name, because a release published by mistake cannot be taken back. Not for building an installer or host archive to try a branch, nor for approving or signing a promotion to Stable, which are the founder's."
---

# Release

Outcome, by the task the developer gave you:

- **Cut** (the default), when the developer asked for a release in this task or their local notes give agents a standing approval to cut them: release `v<version>` published as a pre-release on the public repository's GitHub Releases, checked as [Check the release](#7-check-the-release) says, and its link reported.
- **Block** or **unblock**: a `release-blocker` raised on an issue, or lifted ([Holds](#holds)).
- **Regression in `v<version>`**: an open `regression` issue that names it, with a hold first when it is severe; the fix follows only when the developer asked for it too, and a release that ships it only as a cut ([A bad release](#a-bad-release)).
- **Propose `v<version>`**: an open issue that proposes it for Stable with its evidence, and a promotion run reported with the state it was seen in, or a report of what rules it out or is missing ([Propose for Stable](#propose-for-stable)).

The rules, their reasons and what the founder decides are in [Making a release](../../../docs/releasing.md#making-a-release) and [Promotion to Stable](../../../docs/releasing.md#promotion-to-stable); this skill is how an agent carries them out. A cut publishes, so it happens only on the developer's request for a release or their standing approval, never because a fix or another task needs one; no one signs a Latest release, because the gate, `scripts/release.py`, checks the rules. Latest installs take it without anyone checking it again, and a published release's files and tag never change, so a wrong release reaches members and stays until the next one.

Where a step says how to recover from a failure, do that; otherwise stop and report, naming the step and quoting the gate's or GitHub's message. Stop too when you cannot tell which run is yours, or when the task would also change the release rules, the gate, the release workflows or the GitHub settings, because those reach `main` through their own pull request before a release relies on them. A tag pushed to the repository is never moved or deleted, a published release is never deleted or republished (its notes may be edited where a step says so), and promotion to Stable is the founder's, so never approve a waiting promotion run, on its page or through `gh api` ([what agents may do](../../../docs/releasing.md#what-each-way-proves)). A stop with its reason is a valid result.

## Setup

1. In the clone you were given, `git fetch origin --tags`. The repository is `origin`'s: `export GH_REPO=<owner>/<name>` from `git remote get-url --push origin`, so every `gh` command and the gate act on it.
2. Run the release commands in a checkout of that clone where `git rev-parse HEAD` prints what `git rev-parse origin/main` prints and `git status --porcelain` prints nothing, so the gate, `REQUIRED_TESTS` and the version script are `main`'s as reviewed. A release changes no file there, so one that already meets both will do; otherwise `git worktree add --detach <new folder> origin/main`.
3. Before a cut, check what it relies on ([GitHub settings and labels](../../../docs/releasing.md#making-a-release)), and stop on any other output, telling the developer what was read, for the founder to set, restore or judge; a refused or missing read (403 or 404) is such a stop:
   - `git show origin/main:packages/protocol/src/release-key.json` lists at least one key under `latest`.
   - `gh api repos/$GH_REPO/immutable-releases --jq .enabled` prints `true`.
   - `for id in $(gh api --paginate "repos/$GH_REPO/rulesets?targets=tag" --jq '.[] | select(.enforcement == "active") | .id'); do gh api "repos/$GH_REPO/rulesets/$id" --jq '[.conditions.ref_name.include, .conditions.ref_name.exclude, ([.rules[].type | select(. == "update" or . == "deletion" or . == "non_fast_forward")] | sort), .bypass_actors]'; done` prints, among its lines, `[["refs/tags/v*"],[],["deletion","non_fast_forward","update"],[]]`; a `null` last means your access hides the bypass list.
   - `gh api repos/$GH_REPO/environments/release --jq '[.can_admins_bypass, .deployment_branch_policy.custom_branch_policies]'` prints `[false,true]`, `gh api --paginate repos/$GH_REPO/environments/release/deployment-branch-policies --jq '.branch_policies[] | "\(.type) \(.name)"'` prints only `branch main`, and `gh api repos/$GH_REPO/environments/release/secrets/LATEST_KEY --jq .name` prints `LATEST_KEY`.
   - The same for `macos-signing`, where publishing signs the Mac app: `gh api repos/$GH_REPO/environments/macos-signing --jq '[.can_admins_bypass, .deployment_branch_policy.custom_branch_policies]'` prints `[false,true]`, `gh api --paginate repos/$GH_REPO/environments/macos-signing/deployment-branch-policies --jq '.branch_policies[] | "\(.type) \(.name)"'` prints only `branch main`, and `for secret in MAC_CERTIFICATE_BASE64 MAC_CERTIFICATE_PASSWORD; do gh api "repos/$GH_REPO/environments/macos-signing/secrets/$secret" --jq .name; done` prints the two names; and `gh api --paginate repos/$GH_REPO/actions/secrets --jq '.secrets[].name'` prints none of `LATEST_KEY`, `MAC_CERTIFICATE_BASE64` and `MAC_CERTIFICATE_PASSWORD`, nor, when `gh api repos/$GH_REPO --jq .owner.type` prints `Organization`, does `gh api --paginate repos/$GH_REPO/actions/organization-secrets --jq '.secrets[].name'`, because a repository secret or an organization's shared one reaches every workflow on every branch.
   - `for label in release-blocker regression before-update; do gh api "repos/$GH_REPO/labels/$label" --jq .name; done` prints the three names; a 404 means that label is missing, so report it and leave it missing.
4. Run each `gh run watch` below as a [long job](../../../docs/harness-compatibility.md#long-jobs), because a harness may move a foreground call to the background after a few minutes; its log ends with `exit=0` when the run passed.

## Cut a Latest release

### 1. The commit and its tests

1. The version is `python3 scripts/version.py next`.
2. For each workflow in `REQUIRED_TESTS` in `scripts/release.py`: `gh workflow run <workflow> --ref main` prints its run's link; without one, stop. The commit to release is the first run's `gh run view <id> --json headSha --jq .headSha`; every other run's `headSha` must be the same, or start this step again. Wait with `gh run watch <id> --exit-status`; if one fails, report its failing jobs and stop.
3. `git fetch origin`, then `git merge-base --is-ancestor <commit> origin/main` must succeed.

### 2. The notes

1. Choose a file outside the checkout for the notes and keep its absolute path: `NOTES=<path>`.
2. The newest published release is `gh release list --exclude-drafts --limit 1 --json tagName --jq '.[].tagName'`; stop if it prints nothing.
3. Its pull requests: for each `<sha>` in `git log --first-parent --format=%H <that tag>..<commit>`, `gh api repos/$GH_REPO/commits/<sha>/pulls --jq '.[] | "#\(.number) \(.title) \([.labels[].name])"'`; read one with `gh pr view <number>` where its title does not say what changed for members.
4. Write `"$NOTES"` as [release notes](../../../docs/releasing.md#release-notes) says. If every pull request is internal, stop: there is nothing to release yet.
5. `python3 scripts/release.py ready v<version> <commit> "$NOTES"`. A refusal about the notes is yours to fix, then run it again; on any other, stop.

### 3. Tag

```sh
git tag -a --cleanup=verbatim -F "$NOTES" v<version> <commit>
git push origin v<version>
```

`--cleanup=verbatim` keeps the `###` headings, which git's default cleanup deletes as comments. If the push is refused because the tag exists, another agent took the version: delete your local, unpushed tag (`git tag -d v<version>`), `git fetch origin --tags`, take the next version, run `ready` with it and tag again.

### 4. Build

The build is the one run in `gh run list --workflow release.yml --branch v<version> --event push --json databaseId --jq '.[].databaseId'`; GitHub can take a few seconds to list it, so list again for up to a minute before stopping. Wait with `gh run watch <id> --exit-status`. If it fails, report its failing step (`gh run view <id> --log-failed`) and stop; the version stays unused.

### 5. Publish

`gh workflow run publish.yml --ref main -f tag=v<version>` prints the publish run's link, named `publish v<version>`; without one, stop. Wait with `gh run watch <id> --exit-status`. One publish runs at a time, so it may wait for another first.

### 6. If publishing failed

Read `gh run view <id> --log-failed`. The gate's message says whether a draft or a published release may exist and names it; report it with what `gh release view v<version> --json isDraft,isPrerelease` shows, or that no release exists. If the job failed before the gate ran, was cancelled, or ended without the gate's message, report what the log shows and that the state is unknown. Then stop; another attempt takes the next version once the cause is fixed.

### 7. Check the release

- `gh release view v<version> --json isDraft,isPrerelease,assets,body | python3 -c 'import json, sys; sys.path.insert(0, "scripts"); import release; r = json.load(sys.stdin); print(r["isDraft"], r["isPrerelease"], sorted(a["name"] for a in r["assets"]) == sorted([*release.release_files(sys.argv[1]), *release.LISTS]), r["body"] == open(sys.argv[2], encoding="utf-8", newline="").read())' <version> "$NOTES"` prints `False True True True`: a published pre-release whose assets are exactly the release's files as the gate names them, and whose text is the notes byte for byte, line endings included (`gh`'s `--jq .body` adds a newline, so `diff` against it always differs).
- `gh api repos/$GH_REPO/releases/tags/v<version> --jq .immutable` prints `true`, and `git ls-remote origin 'refs/tags/v<version>^{}'` gives `<commit>`.
- Download the release and check it as [the signed list](../../../docs/releasing.md#the-signed-list) says, from the checkout, as one command, because a shell variable does not outlive a call in every harness; the last line deletes the download (about 440 MB) whatever the checks showed:

  ```sh
  folder="$(mktemp -d)"
  gh release download v<version> --dir "$folder"
  git show <commit>:packages/protocol/src/release-key.json | python3 -c 'import json, sys; print(*("yourterms-latest " + key for key in json.load(sys.stdin)["latest"]), sep="\n")' > "$folder/allowed_signers"
  ssh-keygen -Y verify -f "$folder/allowed_signers" -I yourterms-latest -n yourterms-latest -s "$folder/SHA256SUMS.sig" < "$folder/SHA256SUMS"
  (cd "$folder" && sha256sum -c --strict SHA256SUMS)
  python3 -c 'import sys; from pathlib import Path; sys.path.insert(0, "scripts"); import release; print(*release.read_sums(Path(sys.argv[1]), list(release.release_files(sys.argv[2]))))' "$folder/SHA256SUMS" <version>
  rm -rf -- "$folder"
  ```

  It prints `Good "yourterms-latest" signature`, `OK` for each file, and then the release's files other than the two lists, which `read_sums` prints only when `SHA256SUMS` names exactly those in the gate's own order, which no locale changes; otherwise the gate's `Refused`.

On any difference, report it and stop. Otherwise report the release's link and what was checked.

## Holds

- **Raise** a `release-blocker` for a break in what `main` would ship: `gh issue create --label release-blocker --title "<what is broken>" --body "<how it shows>"`, or `gh issue edit <number> --add-label release-blocker`.
- **Lift** it once the fix is merged: `gh issue close <number> --comment "Fixed by #<pull request>"`. A blocker the founder raised is his freeze, so leave it to him.

## A bad release

1. If it is severe, so that it loses data, opens a security hole, or leaves an install that cannot start, raise a `release-blocker` for it first ([Holds](#holds)) and tell the developer, because releases stop until it is understood and deleting a release is the founder's decision.
2. `gh issue create --label regression --title "v<version>: <what broke>" --body "<how it shows>"`, with the version in the title as `v<version>`, because the promotion command finds regressions by it. This ends a request to file it.
3. When the developer asked for the fix too: a pull request that reverts the change or fixes it, and once it is merged, lift the hold ([Holds](#holds)). Keep the regression open. Shipping the fix is a [cut](#cut-a-latest-release), done only as the Outcome's cut says; without that, report that the fix is merged and stop.
4. Once a release fixes it, mark the bad one's page with a line above its text, whose bytes stay as they are: `gh release view v<version> --json body | python3 -c 'import json, sys; sys.stdout.buffer.write(("> Known problem: " + sys.argv[1] + ". Fixed in v" + sys.argv[2] + ".\n\n" + json.load(sys.stdin)["body"]).encode())' "<what>" <fix> > "$NOTES"`, then `gh release edit v<version> --notes-file "$NOTES"`. Then `gh issue close <number> --comment "Fixed in v<fix>"`.

## Propose for Stable

1. `gh release view v<version> --json isDraft,isPrerelease,publishedAt` shows a published pre-release. The Stable release is `gh api repos/$GH_REPO/releases/latest --jq .tag_name`; a 404 means there is none yet.
2. Check the conditions in [Promotion to Stable](../../../docs/releasing.md#promotion-to-stable), reading every open regression, all pages, with `gh api --paginate "repos/$GH_REPO/issues?labels=regression&state=open&per_page=100" --jq '.[] | {number, title, body}'`. If the days or a regression rule it out, report why and stop. If what shows the founder's install ran it is missing, or, once a Stable release exists, what shows the update from it, report what is missing and stop.
3. `python3 scripts/release.py check-promotion v<version>` runs the promotion checks and changes nothing; if it refuses, report its message and stop, before any issue is opened or closed. A refusal about the environment `stable` (no required reviewer, or no such environment) comes only once every other check passed: then go on, but offer and start no promotion run.
4. `gh issue create --title "Promote v<version> to Stable" --body-file <proposal>`, where the proposal gives each condition with its evidence (for the two that are not mechanical, what was seen, for the founder to judge), the commit, `gh release download v<version> -p SHA256SUMS -O -`, and how he promotes it ([Promotion to Stable](../../../docs/releasing.md#promotion-to-stable)): `just release-promote v<version>`, and approving the `promote v<version>` run once it waits for him only when step 3 passed and `git show v<version>:packages/protocol/src/release-key.json` lists under `stable` a line with the comment `yourterms-stable-approval`, the approval key's. Close an older open proposal it replaces with a comment linking the new one.
5. Start a run only when the proposal offers it; otherwise go to step 7. Whether your account may start the run he reviews is under [Prevent self-review](../../../docs/releasing.md#what-each-way-proves): `gh api repos/$GH_REPO/environments/stable --jq '.protection_rules[] | select(.type == "required_reviewers") | {prevent_self_review, reviewers: [.reviewers[].reviewer.login]}'` shows the setting and the reviewers, and `gh api user --jq .login` your account. If it names no reviewer, or `prevent_self_review` is `true` and your account is a reviewer, start no run, and go to step 7 with that reason. Otherwise `gh workflow run promote.yml --ref main -f tag=v<version>` prints the promotion run's link, named `promote v<version>`; without one, go to step 7 saying so.
6. Its first job, `check`: `gh run view <id> --json jobs --jq '.jobs[] | select(.name == "check") | .conclusion'` prints nothing while it is queued or runs, so ask again for up to ten minutes.
7. Report the issue's link, the run's if one was started, and the state you saw: `gh api repos/$GH_REPO/actions/runs/<id>/pending_deployments --jq '.[].environment.name'` prints `stable` while it waits for the founder's approval; otherwise give what `gh run view <id> --json status,conclusion` shows, saying so when it was still queued or running after the ten minutes, and for a completed run that failed, the gate's message from `gh run view <id> --log-failed`.
