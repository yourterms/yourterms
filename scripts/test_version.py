"""The release version from version.py: the next one from the tags, and stamping it into the apps."""

import datetime
import importlib.util
import json
import shutil
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("version", HERE / "version.py")
version = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(version)

JANUARY = datetime.date(2027, 1, 20)


class NextVersion(unittest.TestCase):
    def test_counts_the_months_releases(self):
        cases = [
            ("first of the month", [], JANUARY, "2027.1.1"),
            ("after two", ["v2027.1.1", "v2027.1.2"], JANUARY, "2027.1.3"),
            ("after a gap", ["v2027.1.5"], JANUARY, "2027.1.6"),
            ("tens compare as numbers", ["v2027.1.9", "v2027.1.10"], JANUARY, "2027.1.11"),
            ("last month's do not count", ["v2026.12.4"], JANUARY, "2027.1.1"),
            # A match on the prefix "v2027.1" would count October's and November's tags as January's.
            ("October is not January", ["v2027.10.4", "v2027.11.1"], JANUARY, "2027.1.1"),
            ("two-digit month", ["v2027.12.1"], datetime.date(2027, 12, 31), "2027.12.2"),
            ("other tags ignored", ["v2027.1.2-rc", "2027.1.7", "v2027.1.x"], JANUARY, "2027.1.1"),
        ]
        for name, tags, today, expected in cases:
            with self.subTest(name):
                self.assertEqual(version.next_version(tags, today), expected)


class Stamp(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        for app in ("desktop", "runner"):
            (self.root / "apps" / app).mkdir(parents=True)
            (self.root / "apps" / app / "package.json").write_text(
                json.dumps({"name": f"@yourterms/{app}", "version": "0.0.0", "private": True}, indent=2) + "\n"
            )
        (self.root / "packages" / "protocol").mkdir(parents=True)
        (self.root / "packages" / "protocol" / "package.json").write_text('{"name": "@yourterms/protocol"}\n')

    def package(self, path: str) -> dict:
        return json.loads((self.root / path / "package.json").read_text())

    def test_writes_the_version_into_every_app_and_nothing_else(self):
        version.stamp(self.root, "2027.1.3")
        for app in ("apps/desktop", "apps/runner"):
            with self.subTest(app):
                self.assertEqual(
                    self.package(app),
                    {"name": f"@yourterms/{app[5:]}", "version": "2027.1.3", "private": True},
                )
        # The protocol keeps its own number.
        self.assertEqual(self.package("packages/protocol"), {"name": "@yourterms/protocol"})

    def test_refuses_what_is_not_a_release_version(self):
        for bad in ("v2027.1.3", "2027.01.3", "2027.13.1", "2027.1.0", "2027.1.03", "27.1.3", "2027.1", ""):
            with self.subTest(bad):
                with self.assertRaises(ValueError):
                    version.stamp(self.root, bad)
                self.assertEqual(self.package("apps/desktop")["version"], "0.0.0")


if __name__ == "__main__":
    unittest.main()
