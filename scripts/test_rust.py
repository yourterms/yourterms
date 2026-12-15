"""rust.py on another tree: it runs cargo with this repository's toolchain, configs and lint
levels, runs every check step when one fails and then fails itself, and does nothing in a tree
without a Cargo.toml. A stand-in `cargo` first on PATH records each call, so no toolchain or
network is needed."""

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
TOOLCHAIN = tomllib.loads((PUBLIC / "rust-toolchain.toml").read_text())["toolchain"]["channel"]
CARGO_CONFIG = str(PUBLIC / ".cargo" / "config.toml")
DENY_CONFIG = str(PUBLIC / "deny.toml")

# Appends its arguments, working folder and the two variables to calls.jsonl beside it, and exits 1
# when STUB_FAIL names one of its arguments (a subcommand such as `clippy`).
STUB = """
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
call = {"args": args, "cwd": os.getcwd(),
        "RUSTUP_TOOLCHAIN": os.environ.get("RUSTUP_TOOLCHAIN"), "CLIPPY_CONF_DIR": os.environ.get("CLIPPY_CONF_DIR")}
with open(Path(__file__).with_name("calls.jsonl"), "a") as f:
    f.write(json.dumps(call) + "\\n")
sys.exit(1 if os.environ.get("STUB_FAIL") in args else 0)
"""

FMT_CHECK = ["--config", CARGO_CONFIG, "fmt", "--all", "--check"]
CLIPPY = [
    "--config", CARGO_CONFIG, "clippy", "--workspace", "--all-targets", "--locked", "--",
    "-D", "warnings", "-W", "clippy::pedantic", "-F", "clippy::too_many_lines",
    "-D", "clippy::allow_attributes", "-D", "clippy::allow_attributes_without_reason",
]
DENY = ["deny", "--config", DENY_CONFIG, "--locked", "check"]


@unittest.skipIf(sys.platform == "win32", "the stand-in cargo is a script with a shebang line")
class RunsOnATree(unittest.TestCase):
    def setUp(self):
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        self.tree = folder / "tree"
        self.tree.mkdir()
        self.bin = folder / "bin"
        self.bin.mkdir()
        cargo = self.bin / "cargo"
        cargo.write_text(f"#!{sys.executable}\n{STUB}")
        cargo.chmod(0o755)

    def run_script(self, command, fail=""):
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
        self.assertEqual([call["args"] for call in calls], [FMT_CHECK, CLIPPY, DENY])
        for call in calls:
            self.assertEqual(call["cwd"], str(self.tree.resolve()))
            self.assertEqual(call["RUSTUP_TOOLCHAIN"], TOOLCHAIN)
            self.assertEqual(call["CLIPPY_CONF_DIR"], str(PUBLIC))

    def test_check_runs_every_step_when_one_fails_and_then_fails(self):
        (self.tree / "Cargo.toml").write_text("")
        for failing in ("fmt", "clippy", "deny"):
            with self.subTest(failing):
                (self.bin / "calls.jsonl").unlink(missing_ok=True)
                code, calls = self.run_script("check", fail=failing)
                self.assertEqual(code, 1)
                self.assertEqual([call["args"] for call in calls], [FMT_CHECK, CLIPPY, DENY])

    def test_test_and_fmt_run_their_cargo_command(self):
        (self.tree / "Cargo.toml").write_text("")
        cases = [
            ("test", ["--config", CARGO_CONFIG, "test", "--workspace", "--locked"], "", 0),
            ("test", ["--config", CARGO_CONFIG, "test", "--workspace", "--locked"], "test", 1),
            ("fmt", ["--config", CARGO_CONFIG, "fmt", "--all"], "", 0),
        ]
        for command, args, fail, want in cases:
            with self.subTest(command=command, fail=fail):
                (self.bin / "calls.jsonl").unlink(missing_ok=True)
                code, calls = self.run_script(command, fail=fail)
                self.assertEqual(code, want)
                self.assertEqual([call["args"] for call in calls], [args])
                self.assertEqual(calls[0]["RUSTUP_TOOLCHAIN"], TOOLCHAIN)


if __name__ == "__main__":
    unittest.main()
