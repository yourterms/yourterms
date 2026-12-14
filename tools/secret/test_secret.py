"""secret.py: the name guard, that `check` never prints a value, and that `exec` puts a value only in
the child's environment. Runs the helper against a temporary YOURTERMS_HOME."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "secret.py"
SECRET = "s3cr3t-" + "Value"
CHILD = f"""import os, sys
sys.exit(0 if os.environ.get("API_KEY") == {SECRET!r} and {SECRET!r} not in " ".join(sys.argv) else 1)
"""


class SecretHelperTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.env = {**os.environ, "YOURTERMS_HOME": str(self.home)}
        self.put("web/api_key", f"{SECRET}\n")
        self.put("empty", "\n")

    def put(self, name, text):
        path = self.home / "secrets" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def secret(self, *args):
        result = subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=self.env)
        self.assertNotIn(SECRET, result.stdout + result.stderr)
        return result

    def test_check_reports_each_named_secret_and_fails_on_a_missing_or_empty_one(self):
        cases = [  # (names, exit code, expected lines)
            (["web/api_key"], 0, ["web/api_key\tok"]),
            (["web/api_key", "empty", "absent"], 1, ["web/api_key\tok", "empty\tempty", "absent\tmissing"]),
            ([], 0, ["empty\tempty", "web/api_key\tok"]),
        ]
        for names, code, lines in cases:
            with self.subTest(names=names):
                result = self.secret("check", *names)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(result.stdout.splitlines(), lines)

    def test_names_outside_the_secrets_folder_are_refused(self):
        for name in ("../config/personal-terms.txt", "web/../../x", "/etc/passwd", "Web/Key", "web//key", "web/"):
            with self.subTest(name=name):
                self.assertEqual(self.secret("check", name).returncode, 2)
                result = self.secret("exec", "--env", f"API_KEY={name}", "--", sys.executable, "-c", "")
                self.assertEqual(result.returncode, 2)

    def test_exec_puts_the_value_only_in_the_child_environment(self):
        result = self.secret("exec", "--env", "API_KEY=web/api_key", "--", sys.executable, "-c", CHILD)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_exec_refuses_a_missing_or_empty_secret_and_runs_nothing(self):
        marker = self.home / "ran"
        for name in ("empty", "absent"):
            with self.subTest(name=name):
                result = self.secret("exec", "--env", f"API_KEY={name}", "--", sys.executable, "-c",
                                     f"open({str(marker)!r}, 'w')")
                self.assertEqual(result.returncode, 2)
                self.assertIn(f"secret {name} is", result.stderr)
                self.assertFalse(marker.exists())

    def test_exec_needs_a_variable_name_and_a_command(self):
        cases = [
            ("--env", "1BAD=web/api_key", "--", sys.executable, "-c", ""),
            ("--env", "API_KEY=web/api_key", "--"),
            ("--", sys.executable, "-c", ""),
        ]
        for args in cases:
            with self.subTest(args=args):
                self.assertEqual(self.secret("exec", *args).returncode, 2)


if __name__ == "__main__":
    unittest.main()
