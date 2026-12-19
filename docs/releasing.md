# Releasing

How finished work reaches the people who run YourTerms: one version for everything, releases that agents cut under fixed rules, files on the public repository's GitHub Releases, two channels, and installs that update only when their user agrees. Agents move fast on Latest; Stable takes only what the founder signed himself. This page sets the requirements for the release chain, and owns its rules, signing, release notes and supply-chain rule; the [release skill](../.agents/skills/release/SKILL.md) holds the commands an agent runs.

## The supply-chain rule

The release chain avoids third-party dependencies at its critical points (building, packaging, signing, publishing and updating), because a compromised package there reaches every install. Self-managed or open-source tooling is preferred where possible, and each dependency that remains there is a deliberate choice, with its reason in the pull request that adds it. Three measures cut what the chain is exposed to:

- **Pinned runtimes.** Electron's Windows download is checked against the checksums in the `electron` package's `checksums.json`, pinned by the lockfile, and the host's Node.js against nodejs.org's signed checksum list.
- **Releases signed with our own keys.** Each release's list of SHA-256 sums is signed with our own Ed25519 keys, and the app's and the host's updaters check it with public keys built into them before installing anything, as Signal does ([the signed list](#the-signed-list)). It works while the Windows app is unsigned, and it rejects a release none of our keys signed even if GitHub is compromised.
- **A publish job that runs no npm code.** The job that installs and builds, and so runs npm code, holds no secrets and cannot write to the repository. The publish job runs no npm code: it checks the [release rules](#the-release-rules), signs the build's list with the automation key and publishes exactly the files that list names.

There are two kinds of key, one per channel, as Firefox signs Nightly with a less guarded key than its releases and RAUC lets development systems take development and release certificates but release systems only release ones:

- **The automation key** signs every release, with no one's hand on it, so agents can publish Latest releases. It lives only as the secret `LATEST_KEY` of the GitHub environment `release`, which admits only `main` with no administrator bypass, so only `publish.yml` as merged on `main` can use it, and a workflow on any other branch or tag never sees it.
- **The founder's key** signs a release for Stable. It lives in 1Password and never on a disk ([the founder's key](#the-founders-key)), on devices where agents do not run, because an agent on the same machine and user could change what he signs. A backup key of his, kept offline, can sign in its place.

So a compromised `main`, GitHub account or Actions secret can at most ship to Latest installs, and nothing that does not hold the founder's key reaches Stable ones.

### The signed list

Every release carries two files beside the ones members download:

- **`SHA256SUMS`** has one line per other file of the release, sorted by name, in `sha256sum`'s format: the file's SHA-256 in lowercase hex, two spaces, its name, and a newline (`3f2a…9c  yourterms-host-2027.1.3-linux-x64.tar.gz`). Names are plain file names (letters, digits, `.`, `_` and `-`) and each holds the release's version, so one release's list never vouches for another release's files.
- **`SHA256SUMS.sig`** is the automation key's OpenSSH signature of `SHA256SUMS`'s exact bytes (`ssh-keygen -Y sign`, format [PROTOCOL.sshsig](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig)), in the namespace `yourterms-latest`, over a SHA-512 hash, ssh-keygen's default.

A release promoted to Stable carries a third signature: the founder's, of the same bytes, in the namespace `yourterms-stable`, in a fenced block under `### Stable signature` at the end of the release's notes. It goes in the notes because an immutable release's files and tag cannot change once it is published, while its title, notes and pre-release and latest flags still can ([GitHub's immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)); and both updaters already read the notes, in the same answer from GitHub that names the release. Anyone with write access can edit the notes, but not make a signature that the founder's key checks: the most they can do is remove it, which stops Stable updates, and a copied signature names another version's files, so it vouches for nothing else.

The keys are OpenSSH keys because `ssh-keygen` comes with Linux, macOS and Windows, works with keys held in an SSH agent such as 1Password's, and makes a signature that `node:crypto` checks on its own, so the chain adds no signing tool or package. Their public lines, `ssh-ed25519 …`, are in [packages/protocol/src/release-key.json](../packages/protocol/src/release-key.json), the one place they are written: `latest` holds the automation key's, `stable` the founder's and his backup's. While a list is empty, nothing signed for that channel passes.

The app and the host build the keys in through [packages/protocol/src/release.ts](../packages/protocol/src/release.ts), imported as `@yourterms/protocol/release`: `readSignedSums(channel, sums, { notes, signature })` takes the update channel, the bytes of `SHA256SUMS`, the release's notes (`body` in GitHub's answer) and the text of `SHA256SUMS.sig`, and returns each file's SHA-256 by name. On Stable it accepts only a `stable` key's signature from the notes; on Latest that, or a `latest` key's signature in `SHA256SUMS.sig`. It throws when neither holds or a line is not a sum. An updater installs a release only after these steps, and refuses it, deleting what it downloaded, at the first that fails:

1. Read the release from GitHub (on Stable the one GitHub marks latest, on Latest the newest published one), with its notes, and take it only if its version is newer than its own, because GitHub's flags are not signed and an older signed release must not come back as an update.
2. Download `SHA256SUMS`, and on Latest `SHA256SUMS.sig`.
3. Read them with `readSignedSums`.
4. Look up the file it needs under the name that file has in the release's version, the release's tag without its `v`.
5. Download that file and compare its SHA-256 with the listed one.

Anyone can check a release by hand with OpenSSH and coreutils, from the folder that holds its files: write the line `yourterms-latest ssh-ed25519 …`, with a public line from `latest` in `release-key.json`, to a file `allowed_signers`, then run `ssh-keygen -Y verify -f allowed_signers -I yourterms-latest -n yourterms-latest -s SHA256SUMS.sig < SHA256SUMS`, which prints `Good "yourterms-latest" signature`, and `sha256sum -c --strict SHA256SUMS`, which prints `OK` for every file of the release. A Stable signature checks the same way with `yourterms-stable`, a `stable` key and the signature block from the notes saved as a file. To check only the files you downloaded, run `sha256sum -c --ignore-missing SHA256SUMS` instead and look for `OK` after each of them, because it passes even when a listed file is missing.

### The founder's key

Signing needs only what any of his devices has: Python 3, the GitHub CLI signed in to his account, OpenSSH's `ssh-keygen` and `ssh-add`, and 1Password with its SSH agent. The private key stays in 1Password: `ssh-keygen -Y sign` takes the public key's file with `-f` and asks the SSH agent for the signature ([ssh-keygen(1)](https://man.openbsd.org/ssh-keygen.1)), and `-U` makes it refuse a private key file from OpenSSH 9.1 on. 1Password asks him to approve each use. Once, on one device:

1. In 1Password, **New Item › SSH Key › Add Private Key › Generate New Key**, type Ed25519, titled `YourTerms stable key`, in a vault his other devices sync ([1Password's guide](https://www.1password.dev/ssh/get-started/)).
2. Make a backup key the same way, in a separate vault or account kept for recovery, or on a hardware key in a drawer, so losing the first key does not strand every Stable install.
3. Copy each key's public line from its item into `stable` in `release-key.json`, through a pull request; the next release carries them, and installs trust them from that release on.

On each device he signs on, turn on 1Password's SSH agent (**Settings › Developer › Use the SSH Agent**). On macOS and Linux the promotion command finds the agent where 1Password puts it (`~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock` and `~/.1password/agent.sock`), so no `SSH_AUTH_SOCK` setting is needed; on Linux the agent does not work in 1Password's Flatpak or Snap. On Windows, disable the **OpenSSH Authentication Agent** service, so that 1Password takes its pipe; the command signs with Windows' own OpenSSH even in Git Bash, because Git for Windows' copy does not reach that pipe.

**The automation key** is made on a machine where `gh` is signed in as a repository administrator, so that its private half goes straight into the environment's secret, unshown, and leaves no file behind; the line it prints is the public half, for `latest` in `release-key.json`:

```sh
d=$(mktemp -d) && ssh-keygen -q -t ed25519 -N '' -C yourterms-latest -f "$d/key" &&
  gh secret set LATEST_KEY --env release -R yourterms/yourterms < "$d/key" && cat "$d/key.pub"; rm -rf "$d"
```

**Replacing a key.** A lost or leaked automation key: make a new one as above, replace it in `latest` through a pull request, and promote the first release that carries it, because installs take a new key list only from a release that an old key signed. A lost founder key: his backup key promotes a release whose `stable` list replaces it. A leaked one: the same, and Stable installs stay exposed until they take that release, as with any updater key without revocation.

## Versions

The host, the apps and their docs share one calendar version, `YYYY.M.N`, where N counts the month's releases: `2027.1.3` is the third release of January 2027. Members see at once how recent their version is (OpenClaw's scheme). The protocol between app and host keeps its own number. From the first release, app and host update independently: each reports its version, an older app or host keeps working with a newer one for as long as the protocol can stay compatible, the host says what it can do and the app hides what an older host lacks, and protocol changes are additive. How they check each other is the protocol's [Versions](../packages/protocol/README.md#versions). There is no support period: an update is required only when a change cannot be made compatible, because members who run their own agent host update it when they choose, and a cut-off by age would break a pair that still works. A release raises the oldest protocol version only for a change that cannot be made additive, and a release can raise the minimum app version after a security fix in the app (`minAppVersion` in `apps/runner/src/config.ts`): its host then refuses older apps, and they tell their member to update. A pull request that raises either, or otherwise needs the owner to act before or while updating, carries the label `before-update`, which puts `### Before you update` in its release's notes ([release notes](#release-notes)).

A release's tag, `v` and its version (`v2027.1.3`), is the one source of its version, because a release tags a commit already on `main`, and a version kept in a tracked file would need a pull request of its own for every release. `python3 scripts/version.py next` gives the next version from the clone's tags, so fetch them first (`git fetch origin --tags`) or it may repeat a version already taken, and the release build runs `python3 scripts/version.py stamp <version>` before it builds anything, which writes the version into each app's `package.json`. Every artifact takes its version from there: the desktop app reports it through Electron's `app.getVersion()` and its Windows file properties, which Electron Forge fills from it, the Windows installer carries it, and the host reports it as `runnerVersion` in `runner/status`. A checkout's apps say `0.0.0`, which no release carries. A version tag never moves and is never deleted: a tag whose build or publish failed keeps its number unused, and the next attempt takes the next one, because a moved tag is how a known release could be swapped for another.

## Making a release

Agents cut Latest releases with no human step, whenever they judge one is needed and as often as that is, through the [release skill](../.agents/skills/release/SKILL.md); the founder's input is needed only to [promote a release to Stable](#promotion-to-stable). What keeps that safe is that the rules below are checked by the gate, not by the agent's judgement, and that GitHub settings hold what an agent's credentials could otherwise undo.

1. An agent runs the required release tests on `main`'s newest commit, writes the notes, and runs `python3 scripts/release.py ready <commit> <notes.md>`, which checks the release rules before a version number is spent.
2. It tags that commit `v<version>` with an annotated tag whose message is the notes, and pushes the tag. The tag starts [release.yml](../.github/workflows/release.yml), which stamps the version, builds the [host's release](#the-host) and the [Windows installer](#the-windows-app), and keeps them and their `SHA256SUMS` as its run's artifact. It holds no secret and can only read the repository.
3. Once the build passed, the agent starts [publish.yml](../.github/workflows/publish.yml) on `main` with the tag. The publish job checks out nothing and runs no npm code: it fetches the gate at its own commit, stops unless the file is exactly that commit's blob, and runs it with the runner image's Python, `gh` and `ssh-keygen`. The gate checks the release rules again, now with the tag's message as the notes, takes the one passed `release.yml` run for that tag and commit, checks that its files are exactly the release's under the names its version gives them and match their sums, signs `SHA256SUMS` with the automation key, and checks that signature against `latest` in `release-key.json` at that commit, so a key the release's own updaters would not take never publishes. It creates a draft release with the notes as its text, puts the files on it, checks that GitHub holds exactly them with the same SHA-256, checks that the tag has not moved, and only then publishes it as a pre-release, which Latest installs take, because an immutable release's files cannot change once it is published.

### The release rules

A Latest release is published only when all of these hold for its commit, each checked by the gate, with no way to skip one:

- **Reviewed work only.** The commit is on `main`, and every commit on `main`'s first-parent line since the last published release (since the repository's first commit, before the first release) is the merge of a pull request into `main` whose `ci-ok` check passed on its last commit, because a commit that reached `main` without review must not reach members.
- **Tested.** Every required release test passed on that exact commit. The required release tests are the workflows in `REQUIRED_TESTS` in [scripts/release.py](../scripts/release.py), today the full tier ([tiers](testing.md#tiers-and-time-limits)); a new suite, such as end-to-end tests of the desktop app on Windows, becomes required by adding its workflow there.
- **Not on hold.** No open issue carries the label `release-blocker`. It is the one switch that stops every release: the founder's freeze, or any agent's, for a known break.
- **Something ships.** A file under `apps/`, `packages/` or `help/` changed since the last release, because a release without one costs members an update for nothing.
- **The notes account for every change.** Each of those pull requests is named in the notes as `#<number>` ([release notes](#release-notes)), and the notes have a `### Before you update` heading exactly when one of them carries the label `before-update`.

There is no limit on how often: agents release whenever the change is worth an update. An agent never moves or deletes a version tag, never republishes a version, never gets past a failed check, never promotes to Stable, and never changes these rules, the gate, the release workflows or the GitHub settings that hold them in a task that makes a release, so that a rule change is reviewed and merged before a release relies on it. GitHub enforces the first two: a tag ruleset blocks updating and deleting `v*` tags for everyone, and immutable releases keep a published release's files and tag as they are.

**When a release fails.** A failed rule or build leaves the version unused, and nothing is published. A publish that fails after its draft exists leaves the draft unpublished and names it; from the publish request on, the gate's message says that the release may be published and names it, because the request may have gone through. The skill then reports what it saw and stops: deleting a draft or a published release is the founder's decision, never an agent's, because members may already have installed a published one.

**When a published release is bad,** it is fixed by the next release, never rewritten: revert the pull request that broke it, the smallest reviewed change, or merge a fix, and cut a release. The bad one gets an open issue labelled `regression` that names its version as `v<version>`, which blocks its promotion and that of every later release until it is closed, and a line at the top of its notes that says what is wrong and which release fixes it. A release that destroys data, leaks a secret or carries malicious code also gets a `release-blocker`, and the founder decides whether to delete it.

### The gate

The gate is [scripts/release.py](../scripts/release.py), which the skill, the build, the publish job and the founder's promotion share, so each check is written once, and which defines the release's file names once (`release_files`). Every comparison in it is exact, every failed or empty answer from GitHub stops it, and `SHA256SUMS` must be in the exact format the updaters' reader takes. It uses only Python's standard library and imports nothing of ours, so it also runs as one file. Each of its checks has a test in [test_release.py](../scripts/test_release.py) that fails without it, and `python3 scripts/release_mutations.py` shows this by removing each check in turn, each `raise` and each filter in its GitHub queries; the full tier runs it, so a check that loses its test stops the next release. The rules read GitHub's answers for every pull request since the last release, a few requests each, which stays small because releases are frequent.

### An agent's credentials

Agents release with a fine-grained token for this repository alone, or an account with no more than it, with these repository permissions and no others:

| Permission | Access | For |
|---|---|---|
| Contents | read and write | pushing a version tag; reading and editing a release's notes |
| Actions | read and write | starting `full.yml` and `publish.yml`, and watching their runs |
| Issues | read and write | `release-blocker`, `regression` and `before-update` labels, holds, regressions and proposals |
| Pull requests | read | the pull requests a release names |
| Checks | read | their `ci-ok` check, in `release.py ready` |
| Metadata | read | every call; GitHub requires it |

Without Administration, Environments, Secrets or Workflows, such a token cannot change the tag ruleset, the `release` environment, the automation key or a workflow file, and its account is on no ruleset's bypass list. Contents write also lets it edit a release's flags and delete a release, which GitHub has no narrower permission for: a changed flag installs nothing, because updaters trust only the signatures, and the tag ruleset keeps a deleted release's tag.

### Release notes

**Release notes** have one copy: the release's page on GitHub. Nothing is written per pull request and no notes file is kept in the repository. At release time the agent writes them from the pull requests merged since the last published release, for members in plain words, about what they can now do or what works better:

- `### Before you update`, only when a pull request is labelled `before-update`: what the owner must do before or while updating, such as update an older app or host after a release that raises the oldest protocol version ([versions](#versions));
- `### New`, `### Improved` and `### Fixed`, leaving out an empty one, each line ending with the pull requests it comes from, such as `(#41)`.

A security fix is named as one. A pull request members never meet, such as docs, CI and the agents' own setup, is named only in a last line that GitHub does not show, `<!-- internal: #44 #48 -->`, so the gate can tell that none was dropped. When every pull request is internal, there is nothing to release yet. The text is the annotated tag's message, written with `git tag -a --cleanup=verbatim`, because git's default cleanup deletes lines that start with `#`, and the publish job makes it the release's text. The full change list for developers comes from GitHub.

**Prompts.** Until evaluations exist, a release carries each prompt version marked "unevaluated", with `prompt-reviewer`'s review as the gate ([changing the prompt](../apps/runner/prompts/README.md#changing-the-prompt)).

## Where releases live, and the channels

Release files are published on the public repository's GitHub Releases. This repository is public from its creation for this reason: a private repository's files need a GitHub login, which an installed app or host does not have. GitHub Releases has no total size or bandwidth limit, and runs a public repository's standard runners, Windows included, for free. Release immutability is turned on for the repository before the first release is published, because GitHub protects only releases published after it is on. There is no bucket or download server of our own.

The two channels are GitHub's own release flags, with the signatures above as their authority, because anyone with write access can change a flag. A new release is published as a pre-release. **Latest** installs consider every published release, pre-releases and promoted ones alike, and take the newest that the automation key or the founder signed. **Stable** installs take only the release GitHub marks as latest, and only with the founder's signature. The apps and the host read GitHub's release list directly, and our backend serves no update files, which leaves one fewer moving part.

### Promotion to Stable

An agent proposes a release for Stable, with an open issue titled `Promote v<version> to Stable`, when all of these hold, and the issue says how each is evidenced:

- it has been on Latest for at least 3 days;
- no issue labelled `regression` is open against it or against an earlier release published since the last Stable one;
- the founder's own install ran it, as his host's `runner/status` or his app's version shows;
- the update from the current Stable release to it was exercised, by the updater, with that release's data.

The last two are not mechanical yet, so the proposal states what was seen and the founder decides. He promotes with one command, on one of his devices, from a checkout of `main` (`just release-promote v<version>`), or with the gate alone, one file fetched from `main`, as the code he signs with must be reviewed code:

```sh
gh api -H "Accept: application/vnd.github.raw" repos/yourterms/yourterms/contents/scripts/release.py > release.py
GH_REPO=yourterms/yourterms python3 release.py promote v<version>
```

On Windows, run either in Git Bash, with `python` for `python3`.

The command refuses a release that is not a published, immutable pre-release, one whose list the automation key did not sign or whose files on GitHub differ from that list, and one that an open `regression` issue names, or that comes after a release one names since the last Stable. Otherwise it shows the version and commit, its time on Latest, the open proposal's evidence and the signed digests, and asks him to type the version; then 1Password asks him to approve the signature, the command checks it against `stable` in `release-key.json` at the release's commit, adds it to the notes, clears the pre-release flag and marks the release as GitHub's latest. He may promote a release that has been on Latest for less than 3 days, such as the fix for a critical or actively exploited advisory reaching our code ([security fixes](../.agents/rules/dependencies.md#security-fixes)), because Stable members would otherwise stay exposed for those days.

## The Windows app

Electron Forge packages the app. NSIS, from Ubuntu's signed package archive, builds a per-user installer on Linux. The app's own updater checks for a release, asks the user (unless they turned on automatic updates), downloads it, checks the signed SHA-256 list and runs the next installer: Signal's pattern. No `electron-winstaller`, npm package or prebuilt binary takes part in installing, because every option needs our own updater anyway, which leaves the installer script as the only part we add. The trade-off: an update cut off halfway, by a shutdown for example, can need the installer run again.

**The installer** is one file, `YourTerms-Setup-<version>-x64.exe`, named from the `version` in `apps/desktop/package.json`. `just desktop-installer` builds it into `apps/desktop/out/` on Linux, and the full tier builds it too and keeps it as an artifact of its run ([tiers](testing.md#tiers-and-time-limits)). Forge packages the app for Windows on x64, with Electron's download checked as [the supply-chain rule](#the-supply-chain-rule) says, and `makensis` wraps that folder with [installer.nsi](../apps/desktop/installer.nsi). It installs for the user who runs it, with no administrator ([installing it](install.md#installing-on-windows)), always into `%LOCALAPPDATA%\Programs\YourTerms`, whose earlier contents it replaces whole. With `/S`, as the updater is to run it, it installs silently and opens nothing. A file it cannot replace, as while the app runs, stops it with exit code 2 before it registers the new version, and the uninstaller stops the same way before it removes the app's entry, so Settings > Apps keeps the entry it had, and running either again once the app is closed finishes.

The first releases ship unsigned. Windows shows its warning for an unrecognised app on download, and a PC with Smart App Control on can block the app, updates included: it allows an unsigned app only when Microsoft's reputation service trusts it, and has no exception for one app ([Microsoft's FAQ](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions)). Code signing comes later, probably with Microsoft's Artifact Signing; updates rely on [our own signature](#the-supply-chain-rule), not on Windows signing, so they work the same before and after.

## The host

An installed host is a release, not a checkout: it runs as its own service, under its own user and home apart from the development defaults, and reads no key from the development secret store or a file: the owner or an administrator sets up providers and their keys in the app's settings, and the host stores the keys encrypted in its vault with its other credentials. Once an update starts, by the owner's action or the timer they turned on, it:

1. checks the download against the signed list,
2. finishes or pauses running work,
3. backs up the data, which holds no vault key, since the installed host keeps it apart ([the vault's key](install.md#the-vaults-key)),
4. switches to the new version,
5. checks that the host started correctly, and falls back to the previous version if it did not.

**The data carries over.** From the first release on, an update keeps the member's agents and chats: the new version takes the database forward from whichever release wrote it, by storage steps tested on a database of each earlier version in every test run ([storage](../apps/runner/README.md#storage)). The previous version refuses a database taken to a newer schema, so falling back puts the backup from step 3 in place too.

**The release** is one archive, `yourterms-host-<version>-linux-x64.tar.gz`, named from the `version` in `apps/runner/package.json`, which `just host-release` builds into `apps/runner/out/` (`apps/runner/release/build.py`). It holds the runner's tracked source and prompts, without tests, with its production dependencies, installed from the lockfile; the [member docs](#member-docs); the agent image's Dockerfile; the [host firewall](install.md#host-firewall); the service and its installer; and the Node.js that `.nvmrc` pins, the one the runner is tested on. The build takes Node.js from nodejs.org and stops unless its SHA-256 is in that release's `SHASUMS256.txt.asc` under a good signature from Node.js's active release keys. It reads the sum only from the signed text, and takes the keys from [nodejs/release-keys](https://github.com/nodejs/release-keys) at a pinned commit, checked against a pinned SHA-256 ([changing it](install.md#changing-a-version)). The build stops too when a file in it names the builder's home or checkout, such as the state files pnpm writes, which it leaves out. It is built for Linux on x64 only.

**Installed,** each version keeps a folder of its own beside the one before, so an update can go back to it; what the installer puts where, and what the service may reach, is in [install](install.md#installing-the-agent-host).

## Member docs

Member docs are the pages in [help/](../help/README.md), written for members in plain words, and in the pull request that changes the behaviour they describe. The repository is their source of truth, written so the docs can be hosted as a website later; where and how is decided when people outside the household need them on the web. Each release carries its own member pages and every earlier release's notes, which the agent's `help` tool reads. The host's release holds the `help/` folder of the commit it is built from, so its pages are always its own version's, and an older release's agent answers from that release's pages, not the newest ones; what the tool reads, and the source code it points to, is in [the runner's tools](../apps/runner/README.md#the-tools). The `help/` folder travels on its own, so a member page never links to a file in the repository tree outside it, a GitHub link to such a file included; it links to other member pages and to the web, such as the public Releases page for downloads and notes. `just check` fails a relative link from a member page to a path outside `help/`; it does not read web links. Reference pages, such as the settings, are to be generated from the code, with CI failing a page that names something the code lacks.
