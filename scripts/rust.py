#!/usr/bin/env python3
"""Run the Rust checks, tests or formatter on a tree, with this repository's Rust settings
(docs/code-style.md#rust), so every tree that runs it gets the same lints and limits.

  python3 scripts/rust.py check   rustfmt --check, clippy with the lint levels below, cargo deny
  python3 scripts/rust.py test    cargo test
  python3 scripts/rust.py fmt     rustfmt

It works on the tree YOURTERMS_TREE names, or on this repository when that is unset, and does
nothing in a tree without a root Cargo.toml. The settings are this repository's, passed
explicitly, so a tree needs no copy of them: the toolchain from rust-toolchain.toml, clippy.toml
through CLIPPY_CONF_DIR, .cargo/config.toml through `cargo --config`, and deny.toml through
`cargo deny --config`. Each step runs even when one before it failed; exits 1 if any failed.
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
    toolchain = tomllib.loads((HERE / "rust-toolchain.toml").read_text())["toolchain"]["channel"]
    env = os.environ | {"RUSTUP_TOOLCHAIN": toolchain, "CLIPPY_CONF_DIR": str(HERE)}
    cargo = ["cargo", "--config", str(HERE / ".cargo" / "config.toml")]
    steps = {
        "check": [
            ("cargo fmt --check", [*cargo, "fmt", "--all", "--check"]),
            ("cargo clippy", [*cargo, "clippy", "--workspace", "--all-targets", "--locked", "--", *LINTS]),
            ("cargo deny", ["cargo", "deny", "--config", str(HERE / "deny.toml"), "--locked", "check"]),
        ],
        "test": [("cargo test", [*cargo, "test", "--workspace", "--locked"])],
        "fmt": [("cargo fmt", [*cargo, "fmt", "--all"])],
    }[command]
    failed = False
    for name, step in steps:
        print(f"==> {name}", flush=True)
        failed |= subprocess.run(step, cwd=ROOT, env=env).returncode != 0
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
