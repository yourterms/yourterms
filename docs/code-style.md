# Code style

Code here is kept consistent by tool settings, not by memory: `just check` runs the formatters, linters and Rust's dependency check, and CI runs `just check` on every pull request. A style rule that must hold is a setting in a tool's config, which enforces it, as [principle 10](prompting.md#principles) says. An exception to a checked rule is written in the code it excuses, with its reason, so a reviewer sees it. Biome formats and lints TypeScript and the rest ([biome.json](../biome.json)).

## TypeScript

Biome checks every TypeScript file with its recommended rules and those [biome.json](../biome.json) adds; `just fmt` fixes the formatting.

- **Warnings fail:** `just check` runs Biome with `--error-on-warnings` (the root `lint` script in [package.json](../package.json)), so a warning fails it as an error does, because a warning that passes stays, and among many a new one goes unseen. A suppression that no longer suppresses anything is a warning too, so it goes with its finding.
- **React:** Biome's React rules, the recommended set of its `react` domain (the dependencies of hooks, calling hooks at the top level of a component or custom hook, list keys), are on for the files its React override in [biome.json](../biome.json) covers, because Biome does not turn them on by itself there.
- **Function length:** at most 300 lines in a function (`noExcessiveLinesPerFunction` in [biome.json](../biome.json)), because a longer one is hard to read, test and review as one unit. Split it. Test files, test fixtures and the end-to-end flows are left out by an override there, because a test file's long function is a `describe` block whose length counts the tests in one group, not code to read in one go.
- **Exceptions:** `// biome-ignore <rule>: <why>` on the line before the code it excuses, never a rule turned off for a finding. An effect that runs on a trigger it does not read, such as a Try again count, or leaves out a function made anew on each render is such an exception; its reason says what it runs on.

## Rust

Rust gets every check from its first line, so the first crate starts clean instead of fixing drift later. [scripts/rust.py](../scripts/rust.py) runs them: `just check` runs its `check`, `just test` its `test` and `just fmt` its `fmt`, which fixes the formatting. It does nothing until the root `Cargo.toml` exists, so a machine needs Rust and cargo-deny ([install](install.md#tools)) only from then on. Another repository runs the same script on the tree `YOURTERMS_TREE` names and gets the same checks with no copy of a config, because the script passes this repository's toolchain and configs to the tools explicitly.

- **Formatting:** rustfmt with its defaults: [rustfmt.toml](../rustfmt.toml) sets nothing, and the script passes it to rustfmt on every tree, so a tree's own cannot change the formatting.
- **Lints:** clippy with every warning failing, rustc's included, and its `pedantic` group on top of the groups it runs by default. The levels are flags in [scripts/rust.py](../scripts/rust.py), not `[workspace.lints]` in `Cargo.toml`, because a crate must opt into the latter (`lints.workspace = true`) and a crate that forgets would skip them without a sign. Plain `cargo clippy` therefore reports less than `just check`.
- **Function length:** at most 100 lines of code in a function, blank and comment lines not counted (`too-many-lines-threshold` in [clippy.toml](../clippy.toml), clippy's own default), because a longer function is hard to read, test and review as one unit. Split it. The check forbids `clippy::too_many_lines` (`-F` in the script), so no `allow` or `expect`, on an item or a whole crate, can silence it: the limit has no exceptions.
- **Exceptions:** for every other lint, `#[expect(<lint>, reason = "<why>")]` on the smallest item that needs it. `#[allow]` and an `expect` without a reason fail the check, and so does an `expect` whose lint no longer fires on the item it covers.
- **Dependencies:** `cargo deny` checks the Rust dependencies for known vulnerabilities, licences and sources under the policy in [deny.toml](../deny.toml); how a crate is added is in the [dependencies rule](../.agents/rules/dependencies.md).
