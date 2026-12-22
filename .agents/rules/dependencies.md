---
description: "Adding, updating or removing a third-party npm package, Rust crate or GitHub Action, or what the Windows app's Update.exe is built from: how versions are pinned, how lockfiles change, how a security advisory is fixed, and what needs the founder."
paths:
  - ".github/workflows/*.yml"
  - "deny.toml"
  - "**/package.json"
  - "pnpm-workspace.yaml"
  - "pnpm-lock.yaml"
  - "**/Cargo.toml"
  - "Cargo.lock"
  - ".cargo/config.toml"
  - "apps/desktop/squirrel/**"
---

# Dependencies

A third-party package or crate is code we did not write that runs on developers' machines, in CI and in the product, so each one arrives the same way. Whether one is justified at all is the simplest-solution rule in the root `AGENTS.md`. Our own apps and packages depend on each other through the workspace (`workspace:*` in npm, a `path` in Cargo), not through these steps.

- **Licence:** pick a maintained package under a permissive licence, because our code is published under the Elastic License 2.0 ([LICENSE](../../LICENSE)) and other people's code is not ours to relicense; a copyleft licence's obligations can conflict with how we license our own code. Two weaker licences are fine as well: OFL-1.1 for fonts bundled unmodified, whose licence text must then ship with the app ([how the desktop app ships it](../../apps/desktop/README.md#third-party-licences)), and MPL-2.0 for build tools used unmodified, whose copyleft reaches only their own files; strong copyleft (GPL, AGPL) is not. One library is accepted in one place only: WTL 9.0, under the Common Public License 1.0, as compiled into the prebuilt Setup of Squirrel.Windows 2.0.1, because Electron's Windows packaging ships that Setup, which is built on it, and the licence reaches only WTL's own files, which are unchanged and published ([its terms](../../apps/desktop/README.md#third-party-licences)); anywhere else, or in another version, it is judged by this rule again. `cargo deny` checks Rust licences; for npm packages, check by hand.
- **The release chain:** a package that would run where releases are built, packaged, signed, published or updated follows [the supply-chain rule](../../docs/releasing.md#the-supply-chain-rule).
- **npm:** put the exact version in `catalog:` in `pnpm-workspace.yaml` and write `catalog:` as the version in the member's `package.json`, so every app uses one version.
- **Rust:** put the exact version (`=1.2.3`) in `[workspace.dependencies]` of the root `Cargo.toml` and write `<crate>.workspace = true` in the member. `cargo deny` must pass ([when it runs](../../docs/code-style.md#rust)).
- **Lockfiles:** a dependency change (adding, updating or removing an entry) runs `pnpm install` or `cargo update -p <crate>`, which rewrites the lockfile, and commits it with the change. Every other install, and CI, uses the lockfile unchanged (`pnpm install --frozen-lockfile`), so all machines resolve the same versions.
- **Overrides** (`overrides` in `pnpm-workspace.yaml`, `[patch]` in the root `Cargo.toml`) replace what the dependency graph would otherwise install, so each has a comment directly above it saying why and when to remove it.
- **The 7-day wait** (`minimumReleaseAge` in `pnpm-workspace.yaml`, `global-min-publish-age` in `.cargo/config.toml`) stays as it is, because it gives a compromised release time to be caught. Only a security fix skips it, as [Security fixes](#security-fixes) says.
- **Install scripts stay blocked.** Allowing one under `allowBuilds` lets that package run code on every machine and in CI, so ask the founder first.
- **Updates:** routine upgrades of packages, crates, GitHub Actions and tool pins come from the [upgrade skill](../skills/upgrade/SKILL.md), which reads each changelog against our code; the developer starts it weekly and whenever they want an upgrade, because it opens pull requests in their name. Dependabot opens security pull requests only: its alerts and security updates are on in the repository settings, and with no `.github/dependabot.yml` it proposes no version updates. A feature pull request updates no unrelated dependency, so a regression traces to one change.
- **Removing:** once nothing uses a dependency, remove its catalog entry or workspace line too.

Tool versions (Node.js, pnpm, Rust, CI tools) are changed as [docs/install.md](../../docs/install.md#changing-a-version) says.

## Security fixes

A known vulnerability (an advisory) in a package, crate or GitHub Action we use reaches us as a Dependabot alert, often with Dependabot's pull request, or through the upgrade skill. CI's `dependency-review` job, part of `ci-ok`, fails a pull request that adds a version with a high or critical advisory, in any dependency scope. It judges only the versions the pull request adds, so an advisory against a version already on `main` never blocks unrelated work; a pull request that moves an affected package to another affected version does fail, until that advisory is fixed or ignored.

- **Triage within one working day:** the developer starts the upgrade skill with the advisory's ID, and an agent that comes across an advisory outside that skill tells them; a run of the skill that finds one triages it then. Triage settles whether the version we use is affected, whether it reaches what members run (the desktop app, the agent host, the agent image) or only development, and whether it is known to be exploited. The severity is the advisory's, one level lower, but not below low, when it does not reach members.
- **Fixed on `main`** within 2 days for critical, 7 for high and 30 for moderate; a low one waits for the next routine run. Malware in the lockfile goes the same day, back to the last good version, and the founder decides which secrets to rotate on machines that installed it. These targets are ours, not a promise to reporters, so `SECURITY.md` leaves them out. Releasing the fix is in [releasing](../../docs/releasing.md#where-releases-live-and-the-channels).
- **The fix** is the smallest change that removes the advisory, normally its first patched version on the line we use. With no fix yet, turn off what it affects or pin a fixed older line; ignoring an advisory needs the founder's OK, and the ignore (`allow-ghsas` in CI's `dependency-review` step, `ignore` in `deny.toml`) says why, through which dependency it arrives and when to remove it.
- **Skipping the 7-day wait** is allowed only for a critical or actively exploited advisory that reaches our code, only for the advisory's own patched version, and only with the founder's approval in the pull request, naming that version, because a release days old is what the wait guards against. The pull request shows the release's publisher (the same as the version before it) and that the diff between the two versions holds only the fix. The exception is that one version:
  - npm: one entry under `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, such as `- "example-lib@2.4.1"  # GHSA-aaaa-bbbb-cccc, approved 2027-01-05`; pnpm drops it once the lockfile no longer holds that version.
  - Cargo: no config change, one command, `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update -p <crate> --precise <version>`, whose lockfile diff must change that crate only, because the override also lets other young crates in.
