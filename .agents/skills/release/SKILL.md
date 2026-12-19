---
name: release
description: "Makes a YourTerms release with the founder: drafts the release's section of help/release-notes.md for a pull request, runs the full tier, tags the commit, waits for the founder to sign, and checks the published pre-release; with `promote <tag>`, promotes a release to Stable on his OK. Use only when explicitly invoked: `/release` in Claude Code, `$release` in Codex; in opencode, when the release skill is asked for by name. Not for building an installer or host archive to try a branch."
---

# Release

Outcome: release `v<version>` on the public repository's GitHub Releases as a pre-release, built from a commit on `main` that holds its notes and passed the full tier, with its files, `SHA256SUMS` and `SHA256SUMS.sig`, and the founder told where it is. Given `promote <tag>`, the outcome is that release marked Stable instead ([Promote](#promote)). The procedure, and why each step is there, is in [Making a release](../../../docs/releasing.md#making-a-release); this skill is how an agent carries it out.

Members install what this publishes, and an immutable release's files and tag can never change, so a wrong file or note reaches them and stays. Tag nothing without the founder's OK on the notes in this conversation and their pull request merged, and stop and report, rather than work around it, when a check fails: the full tier, `release.yml`, `publish.yml` or the final check, or when you cannot tell which run is yours. A run that ends without a release is a valid result when it says which step stopped it and why.

Work in a clone or worktree with `gh` signed in to an account that can push tags; `{owner}/{repo}` below is filled in from its remote. Start with `git fetch origin --tags`, and fetch again before each step that reads `origin/main`.

## 1. Before the first release

Check once, and stop and ask the founder if either fails, because both need him:

- `git show origin/main:packages/protocol/src/release-key.json` has an `ssh-ed25519` line as `publicKey`, the release key's public half ([the signed list](../../../docs/releasing.md#the-signed-list)).
- `gh api repos/{owner}/{repo}/immutable-releases` says `"enabled":true`, because GitHub protects only releases published after it is on. Reading it needs administration read access to the repository: when the call is refused (403 or 404), ask the founder to confirm the setting under Settings > General > Releases rather than report it off.

## 2. The notes

1. The version is `python3 scripts/version.py next`.
2. The last published release is `gh release list --exclude-drafts --limit 1 --json tagName --jq '.[].tagName'`, pre-releases included; a tag without a published release does not count, because its changes have not reached members. The changes since are `git log --first-parent --format='%s%n%b' <that tag>..origin/main`, or all of `main` when nothing was published yet; open a pull request with `gh pr view <number>` where its title does not say what changed for members.
3. Write the section `## <version>` at the top of the releases in [help/release-notes.md](../../../help/release-notes.md), as [release notes](../../../docs/releasing.md#making-a-release) says.
4. Show the founder the version and the section, change it as he asks, and on his OK put it on `main` through a pull request, reviewed and merged as every change is ([reviewing](../../../docs/reviewing.md)). Wait for the merge.

## 3. The commit and its full tier

1. `git fetch origin`; the commit to release is `git rev-parse origin/main`. `git show <commit>:help/release-notes.md` must have `## <version>`.
2. Start the full tier on `main`: `gh workflow run full.yml --ref main`. Its run is the one `gh run list --workflow full.yml --commit <commit> --event workflow_dispatch --json databaseId,status` lists; wait for it with `gh run watch <id> --exit-status`. If it fails, stop and report the failing jobs.
3. If `main` moved before the run started, so that no run has your commit, start this step again on the new commit; when what came in changes something members meet, add it to the notes first, as step 2 does.

## 4. Tag and build

```sh
git tag -a -m "YourTerms <version>" v<version> <commit>
git push origin v<version>
```

The push starts `release.yml`. Its run is the one `gh run list --workflow release.yml --commit <commit> --event push --json databaseId,headBranch` lists with `headBranch` equal to `v<version>`; if there are several, take the newest and say so. Wait for it with `gh run watch <id> --exit-status`. If it fails, report the failing step and stop; with the founder's OK, delete the tag (`git push origin :refs/tags/v<version>` and `git tag -d v<version>`), fix the cause on `main` through a pull request and start again at step 3. Nothing was published, so the version is free again.

## 5. The founder signs

Ask the founder to run `just release-sign v<version>` in a checkout on the machine that holds the release key, to enter its passphrase, and to tell you when it has finished. It shows the list of sums, signs it and starts `publish.yml`, whose run is named `publish v<version>`: the newest run with that `displayTitle` in `gh run list --workflow publish.yml --json databaseId,displayTitle,createdAt`, started after he signed. Wait for it with `gh run watch <id> --exit-status`. A failed check there publishes nothing; report it and stop.

## 6. Check the release

- `gh release view v<version> --json isPrerelease,isDraft,assets,body`: a published pre-release with the two files, `SHA256SUMS` and `SHA256SUMS.sig`, and the section from step 2 as its text.
- `gh api repos/{owner}/{repo}/releases/tags/v<version> --jq .immutable` prints `true`.
- Download it into an empty folder (`gh release download v<version>`) and check the whole release by hand as [the signed list](../../../docs/releasing.md#the-signed-list) says, with the key from `git show <commit>:packages/protocol/src/release-key.json`.

Report the release's link and what was checked.

## Promote

`promote <tag>` makes a release Stable under the conditions and with the command in [promotion to Stable](../../../docs/releasing.md#where-releases-live-and-the-channels):

1. Gather what is known: when it was published (`gh release view <tag> --json publishedAt`), and every public issue opened since then, open or closed, read across all pages: `gh api --paginate "repos/{owner}/{repo}/issues?state=all&since=<publishedAt>" --jq '.[] | select(.pull_request == null and .created_at >= "<publishedAt>") | "#\(.number) \(.state) \(.title)"'`.
2. Show the founder how long it has been on Latest and those issues, ask about his own use, and say whether the conditions for promotion hold, the early exception included.
3. On his OK, run the promotion command, then check that `gh api repos/{owner}/{repo}/releases/latest --jq .tag_name` prints `<tag>`, and report.
