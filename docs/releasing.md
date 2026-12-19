# Releasing

How finished work reaches the people who run YourTerms: one version for everything, a release that an agent prepares and the founder approves, files on the public repository's GitHub Releases, two channels, and installs that update only when their user agrees. This page sets the requirements for the release chain, and owns its procedure, signing, release notes and supply-chain rule.

## The supply-chain rule

The release chain avoids third-party dependencies at its critical points (building, packaging, signing, publishing and updating), because a compromised package there reaches every install. Self-managed or open-source tooling is preferred where possible, and each dependency that remains there is a deliberate choice, with its reason in the pull request that adds it. Three measures cut what the chain is exposed to:

- **Pinned runtimes.** Electron's Windows download is checked against the checksums in the `electron` package's `checksums.json`, pinned by the lockfile, and the host's Node.js against nodejs.org's signed checksum list.
- **Releases signed with our own key.** Each release's list of SHA-256 sums is signed with our own Ed25519 key, and the app's and the host's updaters check it with a public key built into them before installing anything, as Signal does ([the signed list](#the-signed-list)). It works while the Windows app is unsigned, and it rejects a release our key did not sign even if GitHub is compromised.
- **A publish job that runs no npm code.** The job that installs and builds, and so runs npm code, holds no secrets and cannot write to the repository. The publish job runs no npm code and publishes only the files it is given whose digests match a list the founder signed, so his signature is his approval.

The signing key stays on the founder's machine, protected by a passphrase only he knows. At each release he approves, the release skill pauses, and he runs one signing command and enters the passphrase. Agents cannot sign without him, and GitHub never holds the key. Signing stays one simple command; that is the founder's condition for keeping the key with him.

### The signed list

Every release carries two files beside the ones members download:

- **`SHA256SUMS`** has one line per other file of the release, sorted by name, in `sha256sum`'s format: the file's SHA-256 in lowercase hex, two spaces, its name, and a newline (`3f2a…9c  yourterms-host-2027.1.3-linux-x64.tar.gz`). Names are plain file names (letters, digits, `.`, `_` and `-`) and each holds the release's version, so one release's list never vouches for another release's files.
- **`SHA256SUMS.sig`** is an OpenSSH signature of `SHA256SUMS`'s exact bytes (`ssh-keygen -Y sign`, format [PROTOCOL.sshsig](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig)) by the release key, an Ed25519 key, in the namespace `yourterms-release`, over a SHA-512 hash, ssh-keygen's default.

The release key is an OpenSSH key because `ssh-keygen` comes with Linux, macOS and Git for Windows, keeps the private key encrypted under a passphrase, and makes a signature that `node:crypto` checks on its own, so the chain adds no signing tool or package. The founder makes the key once, on his own machine, in the secrets of its [per-machine folder](layout.md#per-machine-folder), and sets a passphrase when asked: `ssh-keygen -t ed25519 -C yourterms-release -f "${YOURTERMS_HOME:-$HOME/.yourterms}/secrets/release-key"`. Its private half, `release-key`, never leaves that folder. Its public line, `ssh-ed25519 …`, is `publicKey` in [packages/protocol/src/release-key.json](../packages/protocol/src/release-key.json), the one place it is written; it is empty until the key exists, and then no list passes.

The app and the host build the key in through [packages/protocol/src/release.ts](../packages/protocol/src/release.ts), imported as `@yourterms/protocol/release`: `readSignedSums(sums, signature)` takes the bytes of `SHA256SUMS` and the text of `SHA256SUMS.sig`, checks the signature against the built-in key and namespace, and returns each file's SHA-256 by name; it throws when the signature is not the release key's or a line is not a sum. An updater installs a release only after these steps, and refuses the release, deleting what it downloaded, at the first that fails:

1. Download `SHA256SUMS` and `SHA256SUMS.sig` from the release.
2. Read them with `readSignedSums`.
3. Look up the file it needs under the name that file has in the release's version, the release's tag without its `v`.
4. Download that file and compare its SHA-256 with the listed one.

Anyone can check a release by hand with OpenSSH and coreutils, from the folder that holds its files: write the one line `yourterms-release ssh-ed25519 …`, with the public line from `release-key.json`, to a file `allowed_signers`, then run `ssh-keygen -Y verify -f allowed_signers -I yourterms-release -n yourterms-release -s SHA256SUMS.sig < SHA256SUMS`, which prints `Good "yourterms-release" signature`, and `sha256sum -c --strict SHA256SUMS`, which prints `OK` for every file of the release. To check only the files you downloaded, run `sha256sum -c --ignore-missing SHA256SUMS` instead and look for `OK` after each of them, because it passes even when a listed file is missing.

## Versions

The host, the apps and their docs share one calendar version, `YYYY.M.N`, where N counts the month's releases: `2027.1.3` is the third release of January 2027. Members see at once how recent their version is (OpenClaw's scheme). The protocol between app and host keeps its own number. From the first release, app and host update independently: each reports its version, an older app or host keeps working with a newer one for as long as the protocol can stay compatible, the host says what it can do and the app hides what an older host lacks, and protocol changes are additive. How they check each other is the protocol's [Versions](../packages/protocol/README.md#versions). There is no support period: an update is required only when a change cannot be made compatible, because members who run their own agent host update it when they choose, and a cut-off by age would break a pair that still works. A release raises the oldest protocol version only for a change that cannot be made additive, and its release notes say that older apps or hosts must update. A release can raise the minimum app version after a security fix in the app (`minAppVersion` in `apps/runner/src/config.ts`): its host then refuses older apps, and they tell their member to update.

A release's tag, `v` and its version (`v2027.1.3`), is the one source of its version, because a release tags a commit already on `main`, and a version kept in a tracked file would need a pull request of its own for every release. `python3 scripts/version.py next` gives the next version from the clone's tags, so fetch them first (`git fetch --tags`) or it may repeat a version already published, and the release build runs `python3 scripts/version.py stamp <version>` before it builds anything, which writes the version into each app's `package.json`. Every artifact takes its version from there: the desktop app reports it through Electron's `app.getVersion()` and its Windows file properties, which Electron Forge fills from it, the Windows installer carries it, and the host reports it as `runnerVersion` in `runner/status`. A checkout's apps say `0.0.0`, which no release carries.

## Making a release

Agents make releases with the founder's approval, through the [release skill](../.agents/skills/release/SKILL.md), so that everyone does it the same way:

1. On the founder's word, an agent runs the full tier of tests on `main`'s newest commit ([tiers](testing.md#tiers-and-time-limits)), drafts the release notes and shows them.
2. On his OK it tags that commit `v<version>` with an annotated tag whose message is the notes, and pushes the tag.
3. The tag starts [release.yml](../.github/workflows/release.yml). It checks that the tag is annotated, that its commit is the one checked out and on `main`, and that `full.yml` passed on it, stamps the version, builds the [host's release](#the-host) and the [Windows installer](#the-windows-app), and keeps them and their `SHA256SUMS` as its run's artifacts. It holds no secret and can only read the repository.
4. The skill pauses for the founder to sign: in a checkout on his machine he runs `just release-sign v<version>` and enters the key's passphrase. It resolves the tag to its commit, takes the one passed `release.yml` run for that tag and commit, shows its `SHA256SUMS`, signs it with the release key and starts [publish.yml](../.github/workflows/publish.yml) with the tag, the commit, the run and the signature.
5. The publish job checks out nothing and runs no npm code: it runs the gate, fetched at the workflow's own commit, with the runner image's Python, `gh` and `ssh-keygen`. It publishes only when the tag still points to the signed commit, the run is `release.yml`'s passed run for that tag and commit, the signature is the release key's as `release-key.json` holds it at that commit, `SHA256SUMS` names exactly the release's files under the names its version gives them, and the run's files are exactly those and the two lists, each matching its sum. It creates a draft release with the notes as its text, puts those files on it, checks that GitHub holds exactly them with the same SHA-256, checks that the tag has not moved, and only then publishes it as a pre-release, which Latest clients take, because an immutable release's files cannot change once it is published. The skill then checks the published release against the signed list.

The gate is [scripts/release.py](../scripts/release.py), which the build, the signing command and the publish job share, so each check is written once. Every comparison in it is exact, every failed or empty answer from GitHub stops it, and a tag is resolved to its commit once and that commit carried through every later step. A failed check publishes nothing. A tag whose build failed has no release, so with the founder's OK it is deleted and the version made again once `main` has the fix; a published release is never replaced, only followed by the next.

**Release notes** have one copy: the release's page on GitHub. Nothing is written per pull request and no notes file is kept in the repository. At release time the release skill writes them from the pull requests merged since the last published release, the exact list GitHub gives, for members in plain words, about what they can now do or what works better:

- `### Before you update`, only when the owner must do something before or while updating, such as update an older app or host after a release that raises the oldest protocol version ([versions](#versions));
- `### New`, `### Improved` and `### Fixed`, leaving out an empty one.

A security fix is named as one; what members never meet, such as docs, CI and the agents' own setup, is left out. The founder sees the draft with a checklist of every pull request, each marked with where it went or as internal, so that none is dropped silently. The approved text is the annotated tag's message, written with `git tag -a --cleanup=verbatim`, because git's default cleanup deletes lines that start with `#`, and the publish job makes it the release's text. The app's "What's new" shows that text from the release. The full change list for developers comes from GitHub.

**Prompts.** Until evaluations exist, a release carries each prompt version marked "unevaluated", with `prompt-reviewer`'s review as the gate ([changing the prompt](../apps/runner/prompts/README.md#changing-the-prompt)).

## Where releases live, and the channels

Release files are published on the public repository's GitHub Releases. This repository is public from its creation for this reason: a private repository's files need a GitHub login, which an installed app or host does not have. GitHub Releases has no total size or bandwidth limit, and runs a public repository's standard runners, Windows included, for free. Release immutability is turned on for the repository or the organisation before the first release is published, because GitHub protects only releases published after it is on. There is no bucket or download server of our own.

The two channels are GitHub's own release flags. A new release is published as a pre-release. **Latest** clients consider pre-releases and promoted releases alike, and take the newest. **Stable** clients take only the release GitHub marks as latest. A member chooses the desktop app's channel in its Settings › Updates, where Stable is the default. The apps and the host read GitHub's release list directly, and our backend serves no update files, which leaves one fewer moving part.

**Promotion to Stable.** The founder promotes a release by hand. After at least three days on Latest, the release skill shows what is known about it (the founder's own use, feedback reports) and asks; on his OK the release's pre-release flag is cleared and the same release is marked as GitHub's latest (`gh release edit <tag> --prerelease=false --latest`), since GitHub does not let a pre-release be the latest; an immutable release still allows both. A release that carries the fix for a critical or actively exploited advisory reaching our code ([security fixes](../.agents/rules/dependencies.md#security-fixes)) may be promoted before its three days, again on his OK at promotion, because Stable members would otherwise stay exposed for those days. Promotion is manual because nothing tells yet whether a release ran "without reported failures"; automatic promotion with holds waits until enough installs run Latest for that to mean something.

## The Windows app

Electron Forge packages the app. NSIS, from Ubuntu's signed package archive, builds a per-user installer on Linux. The app's own updater checks for a release, asks the user (unless they turned on automatic updates), downloads it, checks the signed SHA-256 list and runs the next installer: Signal's pattern. No `electron-winstaller`, npm package or prebuilt binary takes part in installing, because every option needs our own updater anyway, which leaves the installer script as the only part we add. The trade-off: an update cut off halfway, by a shutdown for example, can need the installer run again.

**The installer** is one file, `YourTerms-Setup-<version>-x64.exe`, named from the `version` in `apps/desktop/package.json`. `just desktop-installer` builds it into `apps/desktop/out/` on Linux, and the full tier builds it too and keeps it as an artifact of its run ([tiers](testing.md#tiers-and-time-limits)). Forge packages the app for Windows on x64, with Electron's download checked as [the supply-chain rule](#the-supply-chain-rule) says, and `makensis` wraps that folder with [installer.nsi](../apps/desktop/installer.nsi). It installs for the user who runs it, with no administrator ([installing it](install.md#installing-on-windows)), always into `%LOCALAPPDATA%\Programs\YourTerms`, whose earlier contents it replaces whole. With `/S`, as the updater runs it, it installs silently and opens nothing. A file it cannot replace, as while the app runs, stops it with exit code 2 before it registers the new version, and the uninstaller stops the same way before it removes the app's entry, so Settings > Apps keeps the entry it had, and running either again once the app is closed finishes.

The first releases ship unsigned. Windows shows its warning for an unrecognised app on download, and a PC with Smart App Control on blocks the app, updates included. Code signing comes later, probably with Microsoft's Artifact Signing; updates rely on [our own signature](#the-supply-chain-rule), not on Windows signing, so they work the same before and after.

### Checking for an update

The updater ([updates.ts](../apps/desktop/src/main/updates.ts)) runs in an installed release on Windows; a checkout or a branch's build says `0.0.0` ([versions](#versions)) and never updates. An installed release runs once per profile, as Slack's does: starting it again brings the open window forward, so one process owns the profile's download folder.

At its start and every 4 hours it reads GitHub's release list for the member's [channel](#where-releases-live-and-the-channels), unauthenticated, which GitHub allows 60 times an hour, and gives each request 30 seconds, so one a sleeping computer cut off does not hold the next checks. Stable reads the release GitHub marks latest; Latest reads one page, the 30 most recent releases, and takes the newest version on it. It never offers a version older than the one it runs, so a member who switches from Latest to Stable waits until Stable passes them. Switching channels drops what the old channel offered, its download included, and checks the new one.

A newer version shows the top bar's Update available, and Settings › Updates holds Update now, the member's consent ([Updates in the app](../apps/desktop/README.md#updates)). Only then does the updater download the release into `Updates` in the app's user data and check it as [the signed list](#the-signed-list) says, refusing it at the first step that fails. The folder holds at most the one download on offer: the updater empties it at start, before each download, and when a download fails or its release is no longer the one on offer. A member who turned on Automatic updates gives that consent ahead, so the updater downloads as soon as it finds a version.

### Installing an update

The app never restarts while an agent works, a turn or background work, and never while it cannot tell, as after its window reloaded or the agent host came back, until the window has the host's thread list again. While the host is unavailable the window shows no live work, and a host that refuses the app as too old has only the update to bring it back, so neither holds the update. Once a checked download waits:

- with the member's consent (Update now, or Restart now while it waits), the app restarts as soon as no agent works;
- with only Automatic updates, it restarts once no agent works and the member has also been away from the computer for 10 minutes, as Claude's and Grok Bot's desktop apps wait, so the window never closes under them;
- with Automatic updates turned off since it came, it is offered again and waits for Update now.

To install, the app starts a hidden PowerShell and quits only once PowerShell has started; if it cannot start, the app stays open and says so, with Try again. PowerShell waits for the app's process to end and runs the installer with `/S`. While the installer exits 2 because the app's last processes still hold its files, PowerShell runs it again after a second, at most 30 times in all. When the installer succeeds, PowerShell opens the new version; when it does not, PowerShell opens the installer in view, so the member sees why and can finish it, because a failed install may already have removed the old version's files (the trade-off above).

## The host

An installed host is a release, not a checkout: it runs as its own service, under its own user and home apart from the development defaults, and reads no key from the development secret store or a file: the owner or an administrator sets up providers and their keys in the app's settings, and the host stores the keys encrypted in its vault with its other credentials. Once an update starts, by the owner's action or the timer they turned on, it:

1. checks the download against the signed list,
2. finishes or pauses running work,
3. backs up the data, which holds no vault key, since the installed host keeps it apart ([the vault's key](install.md#the-vaults-key)),
4. switches to the new version,
5. checks that the host started correctly, and falls back to the previous version if it did not.

**The release** is one archive, `yourterms-host-<version>-linux-x64.tar.gz`, named from the `version` in `apps/runner/package.json`, which `just host-release` builds into `apps/runner/out/` (`apps/runner/release/build.py`). It holds the runner's tracked source and prompts, without tests, with its production dependencies, installed from the lockfile; the agent image's Dockerfile; the [host firewall](install.md#host-firewall); the service and its installer; and the Node.js that `.nvmrc` pins, the one the runner is tested on. The build takes Node.js from nodejs.org and stops unless its SHA-256 is in that release's `SHASUMS256.txt.asc` under a good signature from Node.js's active release keys. It reads the sum only from the signed text, and takes the keys from [nodejs/release-keys](https://github.com/nodejs/release-keys) at a pinned commit, checked against a pinned SHA-256 ([changing it](install.md#changing-a-version)). The build stops too when a file in it names the builder's home or checkout, such as the state files pnpm writes, which it leaves out. It is built for Linux on x64 only.

**Installed,** each version keeps a folder of its own beside the one before, so an update can go back to it; what the installer puts where, and what the service may reach, is in [install](install.md#installing-the-agent-host).

## Member docs

Member docs live in a folder of the public repository and are written in the pull request that changes the behaviour they describe. The repository is their source of truth, written so the docs can be hosted as a website later; where and how is decided when people outside the household need them on the web. Each release carries its own member pages and every earlier release's notes, which the agent's `help` tool reads. Reference pages, such as the settings, are generated from the code, and CI fails when a page names something the code lacks.
