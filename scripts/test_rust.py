"""rust.py on another tree: it adds the pinned toolchain's components, runs cargo with this
repository's toolchain, configs and lint levels, runs every check step when one fails and then
fails itself, and does nothing in a tree without a Cargo.toml. Stand-in `rustup` and `cargo` first
on PATH record each call, so no toolchain or network is needed."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
PUBLIC = HERE.parent
SCRIPT = HERE / "rust.py"
TOOLCHAIN = tomllib.loads((PUBLIC / "rust-toolchain.toml").read_text())["toolchain"]
CARGO_CONFIG = str(PUBLIC / ".cargo" / "config.toml")
RUSTFMT_CONFIG = str(PUBLIC / "rustfmt.toml")
DENY_CONFIG = str(PUBLIC / "deny.toml")

# Appends its name and arguments, working folder and the two variables to calls.jsonl beside it,
# and exits 1 when STUB_FAIL is its name and first argument, such as `cargo clippy`.
STUB = """
import json, os, sys
from pathlib import Path
args = [Path(sys.argv[0]).name, *sys.argv[1:]]
call = {"args": args, "cwd": os.getcwd(),
        "RUSTUP_TOOLCHAIN": os.environ.get("RUSTUP_TOOLCHAIN"), "CLIPPY_CONF_DIR": os.environ.get("CLIPPY_CONF_DIR")}
with open(Path(__file__).with_name("calls.jsonl"), "a") as f:
    f.write(json.dumps(call) + "\\n")
sys.exit(1 if os.environ.get("STUB_FAIL") == " ".join(args[:2]) else 0)
"""

# Selecting the toolchain by RUSTUP_TOOLCHAIN skips the components rust-toolchain.toml lists.
ADD_COMPONENTS = ["rustup", "--quiet", "component", "add", "--toolchain", TOOLCHAIN["channel"], *TOOLCHAIN["components"]]
# A tree's own rustfmt.toml must not change the formatting.
FMT_CHECK = ["cargo", "fmt", "--all", "--check", "--", "--config-path", RUSTFMT_CONFIG]
# --config after the subcommand, because Clippy's own `cargo check` drops one given before it.
CLIPPY = [
    "cargo", "clippy", "--config", CARGO_CONFIG, "--workspace", "--all-targets", "--locked", "--",
    "-D", "warnings", "-W", "clippy::pedantic", "-F", "clippy::too_many_lines",
    "-D", "clippy::allow_attributes", "-D", "clippy::allow_attributes_without_reason",
]
DENY = ["cargo", "deny", "--config", DENY_CONFIG, "--locked", "check", "bans", "licenses", "sources"]
TEST = ["cargo", "test", "--config", CARGO_CONFIG, "--workspace", "--locked"]
FMT = ["cargo", "fmt", "--all", "--", "--config-path", RUSTFMT_CONFIG]


@unittest.skipIf(sys.platform == "win32", "the stand-ins are scripts with a shebang line")
class RunsOnATree(unittest.TestCase):
    def setUp(self):
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        self.tree = folder / "tree"
        self.tree.mkdir()
        self.bin = folder / "bin"
        self.bin.mkdir()
        for name in ("cargo", "rustup"):
            stub = self.bin / name
            stub.write_text(f"#!{sys.executable}\n{STUB}")
            stub.chmod(0o755)

    def run_script(self, command, fail=""):
        (self.bin / "calls.jsonl").unlink(missing_ok=True)
        env = os.environ | {
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "YOURTERMS_TREE": str(self.tree),
            "STUB_FAIL": fail,
        }
        result = subprocess.run(
            [sys.executable, str(SCRIPT), command], env=env, capture_output=True, text=True, timeout=30
        )
        log = self.bin / "calls.jsonl"
        calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        return result.returncode, calls

    def test_a_tree_without_cargo_toml_runs_nothing(self):
        for command in ("check", "test", "fmt"):
            with self.subTest(command):
                self.assertEqual(self.run_script(command), (0, []))

    def test_check_passes_this_repositorys_toolchain_configs_and_lint_levels(self):
        (self.tree / "Cargo.toml").write_text("")
        code, calls = self.run_script("check")
        self.assertEqual(code, 0)
        self.assertEqual([call["args"] for call in calls], [ADD_COMPONENTS, FMT_CHECK, CLIPPY, DENY])
        for call in calls[1:]:
            self.assertEqual(call["cwd"], str(self.tree.resolve()))
            self.assertEqual(call["RUSTUP_TOOLCHAIN"], TOOLCHAIN["channel"])
            self.assertEqual(call["CLIPPY_CONF_DIR"], str(PUBLIC))

    def test_check_runs_every_step_when_one_fails_and_then_fails(self):
        (self.tree / "Cargo.toml").write_text("")
        for failing in ("cargo fmt", "cargo clippy", "cargo deny"):
            with self.subTest(failing):
                code, calls = self.run_script("check", fail=failing)
                self.assertEqual(code, 1)
                self.assertEqual([call["args"] for call in calls], [ADD_COMPONENTS, FMT_CHECK, CLIPPY, DENY])

    def test_nothing_runs_without_the_toolchains_components(self):
        (self.tree / "Cargo.toml").write_text("")
        for command in ("check", "test", "fmt"):
            with self.subTest(command):
                code, calls = self.run_script(command, fail="rustup --quiet")
                self.assertEqual(code, 1)
                self.assertEqual([call["args"] for call in calls], [ADD_COMPONENTS])

    def test_test_and_fmt_run_their_cargo_command(self):
        (self.tree / "Cargo.toml").write_text("")
        cases = [
            ("test", TEST, "", 0),
            ("test", TEST, "cargo test", 1),
            ("fmt", FMT, "", 0),
        ]
        for command, args, fail, want in cases:
            with self.subTest(command=command, fail=fail):
                code, calls = self.run_script(command, fail=fail)
                self.assertEqual(code, want)
                self.assertEqual([call["args"] for call in calls], [ADD_COMPONENTS, args])
                self.assertEqual(calls[1]["RUSTUP_TOOLCHAIN"], TOOLCHAIN["channel"])


if __name__ == "__main__":
    unittest.main()
