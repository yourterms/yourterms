#!/usr/bin/env python3
"""Run the Rust checks, tests or formatter on a tree, with this repository's Rust settings
(docs/code-style.md#rust), so every tree that runs it gets the same lints and limits.

  python3 scripts/rust.py check   rustfmt --check, clippy with the lint levels below, cargo deny
                                  on bans, licences and sources (why not advisories:
                                  docs/code-style.md#rust)
  python3 scripts/rust.py test    cargo test
  python3 scripts/rust.py fmt     rustfmt

It works on the tree YOURTERMS_TREE names, or on this repository when that is unset, and does
nothing in a tree without a root Cargo.toml. The settings are this repository's, passed
explicitly, so a tree needs no copy of them and its own cannot change them: the toolchain and
components from rust-toolchain.toml, rustfmt.toml through rustfmt's --config-path, clippy.toml
through CLIPPY_CONF_DIR, .cargo/config.toml through --config after the cargo subcommand (where
Clippy's own cargo run sees it too), and deny.toml through `cargo deny --config`. cargo deny gets
no .cargo/config.toml: with --locked it cannot create or change the lockfile, and versions
already locked are what it checks.
Each step runs even when one before it failed; exits 1 if any failed.
"""

import argparse
import os
import subprocess
import sys
import tomllib
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
ROOT = Path(os.environ.get("YOURTERMS_TREE") or HERE).resolve()

# Lint levels sit here, not in Cargo.toml, so every crate gets them without opting in
# (docs/code-style.md#rust). `-F` forbids the length lint, so no allow or expect can silence it.
LINTS = [
    "-D", "warnings",
    "-W", "clippy::pedantic",
    "-F", "clippy::too_many_lines",
    "-D", "clippy::allow_attributes",
    "-D", "clippy::allow_attributes_without_reason",
]


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the Rust checks, tests or formatter on a tree.")
    parser.add_argument("command", choices=["check", "test", "fmt"])
    command = parser.parse_args().command
    if not (ROOT / "Cargo.toml").is_file():
        return 0
    toolchain = tomllib.loads((HERE / "rust-toolchain.toml").read_text())["toolchain"]
    # The toolchain is chosen by RUSTUP_TOOLCHAIN below, which skips the components a toolchain
    # file would install, so add them here; with them present this needs no network.
    add = ["rustup", "--quiet", "component", "add", "--toolchain", toolchain["channel"], *toolchain["components"]]
    if subprocess.run(add).returncode != 0:
        return 1
    env = os.environ | {"RUSTUP_TOOLCHAIN": toolchain["channel"], "CLIPPY_CONF_DIR": str(HERE)}
    config = ["--config", str(HERE / ".cargo" / "config.toml")]
    rustfmt = ["--", "--config-path", str(HERE / "rustfmt.toml")]
    steps = {
        "check": [
            ("cargo fmt --check", ["cargo", "fmt", "--all", "--check", *rustfmt]),
            ("cargo clippy", ["cargo", "clippy", *config, "--workspace", "--all-targets", "--locked", "--", *LINTS]),
            ("cargo deny", ["cargo", "deny", "--config", str(HERE / "deny.toml"), "--locked", "check", "bans", "licenses", "sources"]),
        ],
        "test": [("cargo test", ["cargo", "test", *config, "--workspace", "--locked"])],
        "fmt": [("cargo fmt", ["cargo", "fmt", "--all", *rustfmt])],
    }[command]
    failed = False
    for name, step in steps:
        print(f"==> {name}", flush=True)
        failed |= subprocess.run(step, cwd=ROOT, env=env).returncode != 0
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
