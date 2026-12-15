---
description: "Adding, updating or removing a third-party npm package or Rust crate: how versions are pinned, how lockfiles change, and what needs the founder."
paths:
  - "**/package.json"
  - "pnpm-workspace.yaml"
  - "pnpm-lock.yaml"
  - "**/Cargo.toml"
  - "Cargo.lock"
  - ".cargo/config.toml"
---

# Dependencies

A third-party package or crate is code we did not write that runs on developers' machines, in CI and in the product, so each one arrives the same way. Whether one is justified at all is the simplest-solution rule in the root `AGENTS.md`. Our own apps and packages depend on each other through the workspace (`workspace:*` in npm, a `path` in Cargo), not through these steps.

- **Licence:** pick a maintained package under a permissive licence, because our code is published under the Elastic License 2.0 ([LICENSE](../../LICENSE)) and other people's code is not ours to relicense; a copyleft licence's obligations can conflict with how we license our own code. Two weaker licences are fine as well: OFL-1.1 for fonts bundled unmodified, whose licence text must then be added to the app's third-party notices (`notices` in `apps/desktop/vite.renderer.config.ts`), and MPL-2.0 for build tools used unmodified, whose copyleft reaches only their own files; strong copyleft (GPL, AGPL) is not. `cargo deny` checks Rust licences; for npm packages, check by hand.
- **The release chain:** a package that would run where releases are built, packaged, signed, published or updated follows [the supply-chain rule](../../docs/releasing.md#the-supply-chain-rule).
- **npm:** put the exact version in `catalog:` in `pnpm-workspace.yaml` and write `catalog:` as the version in the member's `package.json`, so every app uses one version.
- **Rust:** put the exact version (`=1.2.3`) in `[workspace.dependencies]` of the root `Cargo.toml` and write `<crate>.workspace = true` in the member. `cargo deny` must pass ([when it runs](../../docs/code-style.md#rust)).
- **Lockfiles:** a dependency change (adding, updating or removing an entry) runs `pnpm install` or `cargo update -p <crate>`, which rewrites the lockfile, and commits it with the change. Every other install, and CI, uses the lockfile unchanged (`pnpm install --frozen-lockfile`), so all machines resolve the same versions.
- **The 7-day wait** (`minimumReleaseAge` in `pnpm-workspace.yaml`, `global-min-publish-age` in `.cargo/config.toml`) stays as it is, because it gives a compromised release time to be caught. If a fix needs a younger release, ask the founder.
- **Install scripts stay blocked.** Allowing one under `allowBuilds` lets that package run code on every machine and in CI, so ask the founder first.
- **Updates:** Dependabot groups minor and patch updates into one weekly pull request per ecosystem and opens a separate pull request for each major update it proposes; both get the normal review. A major update's description says what its changelog changes for us. A feature pull request updates no unrelated dependency, so a regression traces to one change.
- **Removing:** once nothing uses a dependency, remove its catalog entry or workspace line too.

Tool versions (Node.js, pnpm, Rust, CI tools) are changed as [docs/install.md](../../docs/install.md#changing-a-version) says.
