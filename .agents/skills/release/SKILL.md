---
name: release
description: "Makes a YourTerms release with the founder: runs the full tier on main, drafts the member release notes from the merged pull requests, tags the commit with them, waits for the founder to sign, and checks the published pre-release; with `promote <tag>`, promotes a release to Stable on his OK. Use only when explicitly invoked: the founder asks for the release skill by name, because a release published by mistake cannot be taken back. Not for building an installer or host archive to try a branch."
---

# Release

Outcome: release `v<version>` on the public repository's GitHub Releases as a pre-release, built from a commit on `main` that passed the full tier, with its member notes, its files, `SHA256SUMS` and `SHA256SUMS.sig`, and the founder told where it is. Given `promote <tag>`, the outcome is that release marked Stable instead ([Promote](#promote)). The procedure, and why each step is there, is in [Making a release](../../../docs/releasing.md#making-a-release); this skill is how an agent carries it out.

Members install what this publishes, and an immutable release's files and tag can never change, so a wrong file or note reaches them and stays. Tag nothing without the founder's OK on the commit and the notes in this conversation, and stop and report, rather than work around it, when a check fails: the full tier, `release.yml`, `publish.yml` or the final check, or when you cannot tell which run is yours. A run that ends without a release is a valid result when it says which step stopped it and why.

Work in a clone or worktree with `gh` signed in to an account that can push tags; `{owner}/{repo}` below is filled in from its remote. Start with `git fetch origin --tags`, and fetch again before each step that reads `origin/main`.

## 1. Before the first release

Check once, and stop and ask the founder if either fails, because both need him:

- `git show origin/main:packages/protocol/src/release-key.json` has an `ssh-ed25519` line as `publicKey`, the release key's public half ([the signed list](../../../docs/releasing.md#the-signed-list)).
- `gh api repos/{owner}/{repo}/immutable-releases` says `"enabled":true`, because GitHub protects only releases published after it is on. Reading it needs administration read access to the repository: when the call is refused (403 or 404), ask the founder to confirm the setting under Settings > General > Releases rather than report it off.

## 2. The commit and its full tier

Each run this skill waits on is identified by its ID, taken from the action that started it, and checked against the commit; when a run cannot be identified that way, stop rather than pick one from a list, because a list also holds earlier attempts.

1. `git fetch origin --tags`; the version is `python3 scripts/version.py next`.
2. `gh workflow run full.yml --ref main` prints the link of the run it started; that run's ID is this attempt's full tier. If it prints none, stop and say so.
3. The commit to release is that run's `headSha` (`gh run view <id> --json headSha,event`, with `event` `workflow_dispatch`), the commit its tests ran on. Wait for it with `gh run watch <id> --exit-status`; if it fails, stop and report the failing jobs.

## 3. The notes

The notes are written in this one step, into one file, `notes.md` outside the checkout, which step 4 makes the tag's message, so the release page gets them.

1. The last published release is `gh release list --exclude-drafts --limit 1 --json tagName --jq '.[].tagName'`, pre-releases included; a tag without a published release does not count, because its changes have not reached members.
2. The pull requests to cover are GitHub's for each commit since: for every `<sha>` in `git log --first-parent --format=%H <that tag>..<commit>` (all of `main` up to the commit when nothing was published yet), `gh api repos/{owner}/{repo}/commits/<sha>/pulls --jq '.[] | "#\(.number) \(.title)"'`. A commit without a pull request counts as one on its own. Read a pull request with `gh pr view <number>` where its title does not say what changed for members.
3. Write the notes as [release notes](../../../docs/releasing.md#making-a-release) says.
4. Show the founder the version, the commit, the full tier's run and the notes, with a checklist below them of every pull request from item 2, each marked with the heading it went under or as internal, so that none is dropped silently. Change them as he asks, and wait for his OK.

## 4. Tag and build

1. Note the IDs of the `release.yml` runs that already exist for the commit: `gh run list --workflow release.yml --commit <commit> --json databaseId`.
2. Tag and push, with `--cleanup=verbatim` so that git keeps the `###` headings, which its default cleanup deletes as comments:

   ```sh
   git tag -a --cleanup=verbatim -F <notes.md> v<version> <commit>
   git push origin v<version>
   ```

3. This attempt's build is the one run in `gh run list --workflow release.yml --commit <commit> --event push --json databaseId,headBranch` that is not among those IDs and has `headBranch` `v<version>`; if none or more than one, stop. Wait for it with `gh run watch <id> --exit-status`.

If the build fails, report the failing step and stop; with the founder's OK, delete the tag (`git push origin :refs/tags/v<version>` and `git tag -d v<version>`), fix the cause on `main` through a pull request and start again at step 2. Nothing was published, so the version is free again.

## 5. The founder signs

Ask the founder to run `just release-sign v<version>` in a checkout on the machine that holds the release key, to enter its passphrase, and to give you the publish run's link it prints at the end. That run, named `publish v<version> from run <build ID>`, is this attempt's; check that its name has step 4's build ID, and wait for it with `gh run watch <id> --exit-status`. Without the link, stop rather than pick a run. If the run fails, report the gate's message, which says whether a draft or a release may exist and names it; for a release that may be published, check it by that ID (`gh api repos/{owner}/{repo}/releases/<id> --jq .draft`) and tell the founder, and stop.

## 6. Check the release

- `gh release view v<version> --json isPrerelease,isDraft,assets,body`: a published pre-release with the two files, `SHA256SUMS` and `SHA256SUMS.sig`, and the notes from step 3 as its text.
- `gh api repos/{owner}/{repo}/releases/tags/v<version> --jq .immutable` prints `true`, and `git ls-remote origin 'refs/tags/v<version>^{}'` gives `<commit>`.
- Download it into an empty folder (`gh release download v<version>`) and check the whole release by hand as [the signed list](../../../docs/releasing.md#the-signed-list) says, with the key from `git show <commit>:packages/protocol/src/release-key.json`.

Report the release's link and what was checked.

## Promote

`promote <tag>` makes a release Stable under the conditions and with the command in [promotion to Stable](../../../docs/releasing.md#where-releases-live-and-the-channels):

1. Gather what is known: when it was published (`gh release view <tag> --json publishedAt`), and every public issue opened since then, open or closed, read across all pages: `gh api --paginate "repos/{owner}/{repo}/issues?state=all&since=<publishedAt>" --jq '.[] | select(.pull_request == null and .created_at >= "<publishedAt>") | "#\(.number) \(.state) \(.title)"'`.
2. Show the founder how long it has been on Latest and those issues, ask about his own use, and say whether the conditions for promotion hold, the early exception included.
3. On his OK, run the promotion command, then check that `gh api repos/{owner}/{repo}/releases/latest --jq .tag_name` prints `<tag>`, and report.
