"""The release gate in release.py refuses what it must: an extra or wrongly named file, a list signed
for another version, a moved or empty tag, a stale or ambiguous build run, another key's signature.

GitHub is a stand-in `gh` that answers from a table of routes; the signatures are made by the real
ssh-keygen with throwaway keys, as the founder's signing command makes them.
"""

import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("release", HERE / "release.py")
release = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(release)

REPO = "example/yourterms"
TAG = "v2027.1.3"
OBJECT = "1" * 40
COMMIT = "c" * 40
OTHER = "d" * 40
MOVED = "2" * 40  # the tag object of a tag made again, at OTHER

# The stand-in gh: the first route whose pattern is in its arguments answers. A route's answers are
# used in turn and the last one repeats. `run download` copies the artifact's folder; an upload is
# recorded with its SHA-256, and the answer "@assets" gives what was uploaded, as GitHub does.
FAKE_GH = r'''#!/usr/bin/env python3
import hashlib, json, os, shutil, sys
args = " ".join(sys.argv[1:])
state = json.load(open(os.environ["FAKE_GH"]))
with open(os.environ["FAKE_GH"] + ".log", "a") as log:
    log.write(args + "\n")
if sys.argv[1:3] == ["run", "download"]:
    source = state["artifacts"].get(sys.argv[3] + ":" + sys.argv[sys.argv.index("--name") + 1])
    if source is None:
        sys.exit("no such artifact")
    shutil.copytree(source, sys.argv[sys.argv.index("--dir") + 1], dirs_exist_ok=True)
    sys.exit(0)
assets = os.environ["FAKE_GH"] + ".assets"
if "uploads.github.com" in args:
    name = args.split("?name=")[1].split(" ")[0]
    data = open(sys.argv[sys.argv.index("--input") + 1], "rb").read()
    open(assets, "a").write(f"{name} sha256:{hashlib.sha256(data).hexdigest()}\n")
for index, (pattern, answers) in enumerate(state["routes"]):
    if pattern in args:
        counter = os.environ["FAKE_GH"] + f".{index}"
        calls = int(open(counter).read()) if os.path.exists(counter) else 0
        open(counter, "w").write(str(calls + 1))
        out, code = answers[min(calls, len(answers) - 1)]
        if out == "@assets":
            out = open(assets).read().strip() if os.path.exists(assets) else ""
        print(out)
        sys.exit(code)
sys.exit("no route for: " + args)
'''


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Gate(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        bin_dir = self.dir / "bin"
        bin_dir.mkdir()
        (bin_dir / "gh").write_text(FAKE_GH)
        (bin_dir / "gh").chmod(0o755)
        self.state = self.dir / "gh.json"
        self.home = self.dir / "home"
        (self.home / "secrets").mkdir(parents=True)
        self.key = self.home / "secrets" / "release-key"
        for key in [self.key, self.dir / "other-key"]:
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
        env = {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "FAKE_GH": str(self.state), "GH_REPO": REPO, "YOURTERMS_HOME": str(self.home)}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)

    def build(self, names, version="2027.1.3", key=None, extra=()):
        """A build run's artifact folder: files, their SHA256SUMS, and its signature in base64."""
        folder = self.dir / f"build-{len(list(self.dir.glob('build-*')))}"
        folder.mkdir()
        for name in names:
            (folder / name).write_bytes(f"{name} built".encode())
        (folder / "SHA256SUMS").write_text("".join(f"{sha256((folder / n).read_bytes())}  {n}\n" for n in sorted(names)))
        sums = self.dir / "to-sign"
        shutil.copy(folder / "SHA256SUMS", sums)
        Path(f"{sums}.sig").unlink(missing_ok=True)
        subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", str(key or self.key), "-n", "yourterms-release", str(sums)], check=True, capture_output=True)
        signature = base64.b64encode(Path(f"{sums}.sig").read_bytes()).decode()
        for name in extra:
            (folder / name).write_text("not signed")
        return folder, signature

    def routes(self, folder, tag=TAG, ref=None, run_line=None, digests=None, runs=None):
        attached = digests or "@assets"
        return [
            [f"git/ref/tags/{tag}", ref or [[f"tag {OBJECT}", 0]]],
            [f"git/tags/{OBJECT} --jq .message", [["### Fixed\n\n- A fix.", 0]]],
            [f"git/tags/{OBJECT}", [[f"{tag} commit {COMMIT}", 0]]],
            [f"git/tags/{MOVED}", [[f"{tag} commit {OTHER}", 0]]],
            ["actions/runs/42", [[run_line or f".github/workflows/release.yml push {tag} {COMMIT} success", 0]]],
            ["actions/runs/41", [[f".github/workflows/release.yml push {tag} {OTHER} success", 0]]],
            ["workflows/release.yml/runs", runs or [["42 https://example.invalid/runs/42", 0]]],
            ["release-key.json", [[json.dumps({"publicKey": Path(f"{self.key}.pub").read_text().strip()}), 0]]],
            [f"POST repos/{REPO}/releases", [["7", 0]]],
            ["uploads.github.com", [["uploaded", 0]]],
            ["-X PATCH", [["7", 0]]],
            [f"repos/{REPO}/releases/7", [[attached, 0]]],
            ["workflow run publish.yml", [["https://example.invalid/runs/50", 0]]],
        ]

    def gh_state(self, routes, artifacts):
        """A fresh GitHub for one attempt: these routes and artifacts, and no calls or uploads yet."""
        for old in self.dir.glob("gh.json.*"):
            old.unlink()
        self.state.write_text(json.dumps({"routes": routes, "artifacts": artifacts}))

    def calls(self):
        log = Path(f"{self.state}.log")
        return log.read_text().splitlines() if log.exists() else []

    def run_gate(self, *argv, env=None):
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, env or {}), contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            code = release.main(["release.py", *argv])
        return code, stderr.getvalue()

    def publish(self, folder, signature, tag=TAG, commit=COMMIT, run="42", **routes):
        self.gh_state(self.routes(folder, tag=tag, **routes), {f"{run}:release": str(folder)})
        return self.run_gate("publish", env={"TAG": tag, "COMMIT": commit, "RUN": run, "SIGNATURE": signature})

    def published(self):
        return any("-X PATCH" in call for call in self.calls())


FILES = ["YourTerms-Setup-2027.1.3-x64.exe", "yourterms-host-2027.1.3-linux-x64.tar.gz"]


class Publish(Gate):
    def test_publishes_a_signed_release_with_exactly_its_files(self):
        folder, signature = self.build(FILES)
        code, err = self.publish(folder, signature)
        self.assertEqual((code, err), (0, ""))
        uploads = sorted(c.split("?name=")[1].split(" ")[0] for c in self.calls() if "uploads.github.com" in c)
        self.assertEqual(uploads, sorted(FILES + ["SHA256SUMS", "SHA256SUMS.sig"]))
        self.assertTrue(self.published())

    def test_refuses(self):
        cases = [
            ("an extra unsigned file named like the lists", lambda: self.publish(*self.build(FILES, extra=["SHA256SUMS.evil"]))),
            ("an extra unsigned file", lambda: self.publish(*self.build(FILES, extra=["README.txt"]))),
            (
                "a list whose names hold two versions, for either",
                lambda: self.publish(*self.build(["YourTerms-Setup-2027.1.3-2027.1.4-x64.exe", "yourterms-host-2027.1.3-2027.1.4-linux-x64.tar.gz"])),
            ),
            (
                "another version's files under this tag",
                lambda: self.publish(*self.build(["YourTerms-Setup-2027.1.2-x64.exe", "yourterms-host-2027.1.2-linux-x64.tar.gz"])),
            ),
            ("another key's signature", lambda: self.publish(*self.build(FILES, key=self.dir / "other-key"))),
            ("a tag that points to another commit than the signed one", lambda: self.publish(*self.build(FILES), commit=OTHER)),
            ("an empty tag lookup", lambda: self.publish(*self.build(FILES), ref=[["", 0]])),
            ("a failed tag lookup", lambda: self.publish(*self.build(FILES), ref=[["HTTP 503", 1]])),
            ("a lightweight tag", lambda: self.publish(*self.build(FILES), ref=[[f"commit {COMMIT}", 0]])),
            ("a stale run that built another commit", lambda: self.publish(*self.build(FILES), run="41")),
            ("a run of another workflow", lambda: self.publish(*self.build(FILES), run_line=f".github/workflows/full.yml push {TAG} {COMMIT} success")),
            ("a draft whose files GitHub holds differently", lambda: self.publish(*self.build(FILES), digests=f"{FILES[0]} sha256:{'0' * 64}")),
            (
                "a tag moved after it was checked",
                lambda: self.publish(*self.build(FILES), ref=[[f"tag {OBJECT}", 0], [f"tag {MOVED}", 0]]),
            ),
        ]
        for name, attempt in cases:
            with self.subTest(name):
                code, err = attempt()
                self.assertEqual(code, 1, err)
                self.assertIn("refused", err)
                self.assertFalse(self.published())

    def test_a_list_for_two_versions_passes_for_neither(self):
        names = ["YourTerms-Setup-2027.1.3-2027.1.4-x64.exe", "yourterms-host-2027.1.3-2027.1.4-linux-x64.tar.gz"]
        for tag in ["v2027.1.3", "v2027.1.4"]:
            with self.subTest(tag):
                code, _ = self.publish(*self.build(names), tag=tag)
                self.assertEqual(code, 1)
                self.assertFalse(self.published())


class Sign(Gate):
    def sign(self, folder, **routes):
        self.gh_state(self.routes(folder, **routes), {"42:sums": str(folder)})
        return self.run_gate("sign", TAG)

    def test_signs_the_one_build_of_the_tags_commit_and_starts_publish(self):
        folder, _ = self.build(FILES)
        code, err = self.sign(folder)
        self.assertEqual((code, err), (0, ""))
        dispatch = [c for c in self.calls() if c.startswith("workflow run publish.yml")]
        self.assertEqual(len(dispatch), 1)
        self.assertIn(f"commit={COMMIT}", dispatch[0])
        self.assertIn("run=42", dispatch[0])

    def test_refuses(self):
        cases = [
            ("an empty tag lookup", {"ref": [["", 0]]}),
            ("a lightweight tag", {"ref": [[f"commit {COMMIT}", 0]]}),
            ("no passed build of the tag's commit", {"runs": [["", 0]]}),
            ("two passed builds of the tag's commit", {"runs": [["42 https://example.invalid/runs/42\n43 https://example.invalid/runs/43", 0]]}),
            ("a failed run lookup", {"runs": [["HTTP 503", 1]]}),
        ]
        for name, routes in cases:
            with self.subTest(name):
                code, err = self.sign(self.build(FILES)[0], **routes)
                self.assertEqual(code, 1, err)
                self.assertFalse(any(c.startswith("workflow run") for c in self.calls()))

    def test_refuses_a_list_that_names_other_files(self):
        code, _ = self.sign(self.build(["YourTerms-Setup-2027.1.3-x64.exe"])[0])
        self.assertEqual(code, 1)
        self.assertFalse(any(c.startswith("workflow run") for c in self.calls()))


class Check(Gate):
    """release.yml's gate before building, in a checkout of the tag."""

    def setUp(self):
        super().setUp()
        self.checkout = self.dir / "checkout"
        self.checkout.mkdir()
        git = {"cwd": self.checkout, "check": True, "capture_output": True}
        subprocess.run(["git", "init", "-q"], **git)
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"], **git)
        subprocess.run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"], **git)
        self.head = subprocess.run(["git", "rev-parse", "HEAD"], text=True, **git).stdout.strip()
        patcher = mock.patch.object(release, "ROOT", self.checkout)
        patcher.start()
        self.addCleanup(patcher.stop)

    def check(self, commit=None, ref=None, full=None):
        self.gh_state(
            [
                [f"git/ref/tags/{TAG}", ref or [[f"tag {OBJECT}", 0]]],
                [f"git/tags/{OBJECT}", [[f"{TAG} commit {commit or self.head}", 0]]],
                ["workflows/full.yml/runs", full or [["1", 0]]],
            ],
            {},
        )
        return self.run_gate("check", TAG)

    def test_passes_an_annotated_tag_on_main_that_passed_the_full_tier(self):
        self.assertEqual(self.check(), (0, ""))

    def test_refuses(self):
        cases = [
            ("no passed full tier", {"full": [["0", 0]]}),
            ("a failed full tier lookup", {"full": [["HTTP 503", 1]]}),
            ("an empty full tier lookup", {"full": [["", 0]]}),
            ("a tag at another commit than the checkout", {"commit": OTHER}),
            ("an empty tag lookup", {"ref": [["", 0]]}),
        ]
        for name, routes in cases:
            with self.subTest(name):
                code, err = self.check(**routes)
                self.assertEqual(code, 1, err)


if __name__ == "__main__":
    unittest.main()
