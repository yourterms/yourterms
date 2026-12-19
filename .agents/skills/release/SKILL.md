---
name: release
description: "Makes a YourTerms release with the founder: runs the full tier on main, drafts the member release notes, tags the commit with them, waits for the founder to sign, and checks the pre-release that publish.yml publishes; with `promote <tag>`, promotes a release to Stable on his OK. Use only when explicitly invoked: `/release` in Claude Code, `$release` in Codex; in opencode, when the release skill is asked for by name. Not for building an installer or host archive to try a branch."
---

# Release

Outcome: release `v<version>` on the public repository's GitHub Releases as a pre-release, built from a commit on `main` that passed the full tier, with its member notes, its files, `SHA256SUMS` and `SHA256SUMS.sig`, and the founder told where it is. Given `promote <tag>`, the outcome is that release marked Stable instead ([Promote](#promote)). The design, and why each step is there, is in [docs/releasing.md](../../../docs/releasing.md#making-a-release).

Members install what this publishes, and an immutable release's files and tag can never change, so a wrong file or note reaches them and stays. Tag nothing without the founder's OK on the commit and the notes in this conversation, and stop and report, rather than work around it, when a check fails: the full tier, `release.yml`, `publish.yml` or the final check. A run that ends without a release is a valid result when it says which step stopped it and why.

Work in a clone or worktree with `gh` signed in to an account that can push tags; `{owner}/{repo}` below is filled in from its remote.

## 1. Before the first release

Check once, and stop and ask the founder if either fails, because both need him:

- `publicKey` in `packages/protocol/src/release-key.json` on `origin/main` is an `ssh-ed25519` line, the release key's public half ([the signed list](../../../docs/releasing.md#the-signed-list)).
- `gh api repos/{owner}/{repo}/immutable-releases` says `"enabled":true`, because GitHub protects only releases published after it is on.

## 2. The commit and its full tier

1. `git fetch origin --tags`, then start the full tier on `main`: `gh workflow run full.yml --ref main`.
2. Find that run (`gh run list --workflow full.yml --branch main --limit 1 --json databaseId,headSha`) and wait for it: `gh run watch <id> --exit-status`. Its `headSha` is the commit to release, even if `main` moved since. If it fails, stop and report the failing jobs.
3. The version is `python3 scripts/version.py next`.

## 3. The notes

The release notes are the annotated tag's message, and `publish.yml` makes them the release's notes on GitHub. Draft them from what reached `main` since the last release: `git log --first-parent --format='%s%n%b' <last tag>..<commit>` (`git describe --tags --abbrev=0 --match 'v*' <commit>` gives the last tag; the first release takes all of `main`), opening a pull request with `gh pr view <number>` where its title does not say what changed for members.

Write them for members, as [release notes](../../../docs/releasing.md#making-a-release) says: plain words about what they can now do or what works better, under the headings `### New`, `### Improved` and `### Fixed`, leaving out an empty heading and changes members never meet, such as docs, CI and the agents' own setup. Name a security fix as one.

Show the founder the version, the commit, the full tier's run and the notes, and wait for his OK; change the notes as he asks.

## 4. Tag and build

```sh
git tag -a --cleanup=verbatim -F <notes file> v<version> <commit>
git push origin v<version>
```

`--cleanup=verbatim` keeps the `###` headings, which git's default cleanup deletes as comments. The push starts `release.yml`; wait for it (`gh run list --workflow release.yml --branch v<version> --json databaseId`, then `gh run watch <id> --exit-status`). If it fails, report the failing step and stop; with the founder's OK, delete the tag (`git push origin :refs/tags/v<version>` and `git tag -d v<version>`), fix the cause on `main` through a pull request and start again at step 2. Nothing was published, so the version is free again.

## 5. The founder signs

Ask the founder to run `just release-sign v<version>` in a checkout on the machine that holds the release key, and to enter its passphrase. It shows the list of sums, signs it and starts `publish.yml`. Wait for his word, then for that run: `gh run list --workflow publish.yml --limit 1 --json databaseId,createdAt`, then `gh run watch <id> --exit-status`. A failed check there publishes nothing; report it and stop.

## 6. Check the release

- `gh release view v<version> --json isPrerelease,isDraft,assets,body`: a published pre-release with the two files, `SHA256SUMS` and `SHA256SUMS.sig`, and the notes.
- `gh api repos/{owner}/{repo}/releases/tags/v<version> --jq .immutable` prints `true`.
- Download it into an empty folder (`gh release download v<version>`) and check it by hand as [the signed list](../../../docs/releasing.md#the-signed-list) says, with the key from `release-key.json`.

Report the release's link and what was checked.

## Promote

`promote <tag>` makes a release Stable, as [promotion](../../../docs/releasing.md#where-releases-live-and-the-channels) says:

1. Show the founder how long it has been on Latest (`gh release view <tag> --json publishedAt`), the public issues opened since then (`gh issue list --search "created:>=<that date>"`), and ask about his own use. Under three days, ask only for a release that fixes a critical or actively exploited advisory, and say which.
2. On his OK: `gh release edit <tag> --prerelease=false --latest`.
3. Check that `gh api repos/{owner}/{repo}/releases/latest --jq .tag_name` prints `<tag>`, and report.
