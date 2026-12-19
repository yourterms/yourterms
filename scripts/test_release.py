"""The release gate in release.py publishes only what the founder signed, and refuses everything else.

GitHub is a stand-in (fixtures/gh.py) that the gate is given in place of the GitHub CLI, so no test
can reach the real one; it filters runs as GitHub does, holds the releases the gate makes and
records what is uploaded. Keys and signatures come from the real ssh-keygen, and each run goes
through the gate's own steps: collect builds the list, sign signs it and dispatches, and publish
takes exactly what sign dispatched.
"""

import base64
import contextlib
import copy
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
# The release's files as docs/releasing.md names them, and where the build writes them.
FILES = {
    "YourTerms-Setup-2027.1.3-x64.exe": "apps/desktop/out",
    "yourterms-host-2027.1.3-linux-x64.tar.gz": "apps/runner/out",
}
OBJECT = "1" * 40
MOVED = "2" * 40  # the object of the same tag made again
NOTES = "### Fixed\n\n- Messages keep their order.\n"


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class Gate(unittest.TestCase):
    """A checkout with two commits on main, the release key, and a GitHub where the tag's build
    passed among builds that must not count; then the files collected and the list signed."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.checkout = self.dir / "checkout"
        self.checkout.mkdir()
        git(self.checkout, "init", "-q")
        for message in ["first", "second"]:
            git(self.checkout, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", message)
        git(self.checkout, "update-ref", "refs/remotes/origin/main", "HEAD")
        self.first, self.commit = git(self.checkout, "rev-parse", "HEAD~1"), git(self.checkout, "rev-parse", "HEAD")
        self.key = self.dir / "home" / "secrets" / "release-key"
        self.key.parent.mkdir(parents=True)
        for key in [self.key, self.dir / "other-key"]:
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
        self.output = self.dir / "github-output"
        self.state_path = self.dir / "github.json"
        for patcher in [
            mock.patch.dict(os.environ, {"GH_REPO": REPO, "YOURTERMS_HOME": str(self.dir / "home"), "GITHUB_OUTPUT": str(self.output)}),
            mock.patch.object(release, "GH", [sys.executable, str(HERE / "fixtures" / "gh.py"), str(self.state_path)]),
        ]:
            patcher.start()
            self.addCleanup(patcher.stop)
        previous = os.getcwd()
        os.chdir(self.checkout)
        self.addCleanup(os.chdir, previous)

        def run(id, path, event, branch, sha, conclusion):
            return {"id": id, "path": f".github/workflows/{path}", "event": event, "head_branch": branch, "head_sha": sha, "conclusion": conclusion, "html_url": f"https://github.com/{REPO}/actions/runs/{id}"}

        self.github = {
            "refs": {TAG: [{"type": "tag", "sha": OBJECT}]},
            "tags": {
                OBJECT: {"tag": TAG, "object": {"type": "commit", "sha": self.commit}, "message": NOTES},
                MOVED: {"tag": TAG, "object": {"type": "commit", "sha": self.commit}, "message": "### Fixed\n\n- Other notes.\n"},
            },
            "runs": [
                run(30, "full.yml", "workflow_dispatch", "main", self.commit, "success"),
                run(31, "full.yml", "workflow_dispatch", "main", self.first, "success"),
                run(32, "full.yml", "workflow_dispatch", "main", self.commit, "failure"),
                run(42, "release.yml", "push", TAG, self.commit, "success"),
                run(43, "release.yml", "push", TAG, self.commit, "failure"),
                run(44, "release.yml", "push", "v2027.1.2", self.commit, "success"),
                run(45, "release.yml", "push", TAG, self.first, "success"),
                run(46, "release.yml", "workflow_dispatch", TAG, self.commit, "success"),
            ],
            "artifacts": {},
            "contents": {f"{self.commit}:packages/protocol/src/release-key.json": json.dumps({"publicKey": Path(f"{self.key}.pub").read_text().strip()})},
        }
        # The build: the files where the build writes them, collected into release/.
        for name, folder in FILES.items():
            (self.checkout / folder).mkdir(parents=True, exist_ok=True)
            (self.checkout / folder / name).write_bytes(f"{name} as built".encode())
        self.assertEqual(self.gate("collect", TAG), (0, ""))
        self.artifact = self.checkout / "release"
        self.sums = self.dir / "sums"
        self.sums.mkdir()
        shutil.copy(self.artifact / "SHA256SUMS", self.sums)

    def save(self, github):
        github.setdefault("artifacts", {}).update({"42:release": str(self.artifact), "42:sums": str(self.sums)})
        self.state_path.write_text(json.dumps(github))

    def state(self):
        return json.loads(self.state_path.read_text())

    def gate(self, *argv, env=None):
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, env or {}), contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            code = release.main(["release.py", *argv])
        return code, stderr.getvalue()

    def sign(self, github=None):
        self.save(github or self.github)
        return self.gate("sign", TAG)

    def signed(self):
        """What the founder's signing command dispatched, as publish.yml receives it."""
        self.assertEqual(self.sign(), (0, ""))
        fields = self.state()["dispatches"][0]
        return {"TAG": fields["tag"], "TAG_OBJECT": fields["tag-object"], "COMMIT": fields["commit"], "RUN": fields["run"], "SIGNATURE": fields["signature"]}

    def publish(self, env, github=None):
        self.output.unlink(missing_ok=True)
        self.save(copy.deepcopy(github or self.github))
        return self.gate("publish", env=env)

    def published(self):
        return self.state().get("releases", {}).get("7", {}).get("draft") is False

    def resign(self, sums: bytes, key=None):
        """The list replaced by `sums`, signed with the release key or `key`, as base64."""
        (self.artifact / "SHA256SUMS").write_bytes(sums)
        target = self.dir / "to-sign"
        target.write_bytes(sums)
        Path(f"{target}.sig").unlink(missing_ok=True)
        subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", str(key or self.key), "-n", "yourterms-release", str(target)], check=True, capture_output=True)
        return base64.b64encode(Path(f"{target}.sig").read_bytes()).decode()

    def assert_refused(self, result, reason):
        code, err = result
        self.assertEqual(code, 1, err)
        self.assertIn(reason, err)


class Publish(Gate):
    def test_publishes_exactly_what_was_signed(self):
        self.assertEqual(self.publish(self.signed()), (0, ""))
        published = self.state()["releases"]["7"]
        self.assertFalse(published["draft"])
        self.assertEqual(published["body"], NOTES)
        self.assertEqual(sorted(asset["name"] for asset in published["assets"]), sorted([*FILES, "SHA256SUMS", "SHA256SUMS.sig"]))
        self.assertEqual(self.output.read_text(), "release=7\n")

    def test_refuses_files_other_than_the_signed_ones(self):
        env = self.signed()
        installer = self.artifact / "YourTerms-Setup-2027.1.3-x64.exe"
        cases = [
            ("an extra file named like the lists", lambda: (self.artifact / "SHA256SUMS.evil").write_text("x"), "the build gave"),
            ("a file changed after signing", lambda: installer.write_bytes(b"changed"), "does not match its signed sum"),
            ("a listed file missing", lambda: installer.unlink(), "the build gave"),
        ]
        for name, change, reason in cases:
            with self.subTest(name):
                backup = self.dir / "backup"
                shutil.copytree(self.artifact, backup)
                change()
                self.assert_refused(self.publish(env), reason)
                self.assertFalse(self.published())
                shutil.rmtree(self.artifact)
                backup.rename(self.artifact)

    def test_refuses_a_list_the_updaters_reader_would_refuse_or_for_other_files(self):
        lines = (self.artifact / "SHA256SUMS").read_bytes()
        first, second = lines.split(b"\n")[:2]
        two = b"".join(f"{'a' * 64}  {n}\n".encode() for n in ["YourTerms-Setup-2027.1.3-2027.1.4-x64.exe", "yourterms-host-2027.1.3-2027.1.4-linux-x64.tar.gz"])
        cases = [
            ("lines ending in CRLF", lines.replace(b"\n", b"\r\n"), "not a sum line"),
            ("lines ending in CR", lines.replace(b"\n", b"\r"), "does not end with a newline"),
            ("no newline at the end", lines[:-1], "does not end with a newline"),
            ("a name twice", lines + first + b"\n", "not a sum line"),
            ("names out of order", second + b"\n" + first + b"\n", "not exactly"),
            ("names that hold two versions", two, "not exactly"),
        ]
        for name, sums, reason in cases:
            with self.subTest(name):
                env = {**self.signed(), "SIGNATURE": self.resign(sums)}
                self.assert_refused(self.publish(env), reason)
                self.assertFalse(self.published())

    def test_refuses_another_keys_signature(self):
        env = {**self.signed(), "SIGNATURE": self.resign((self.artifact / "SHA256SUMS").read_bytes(), key=self.dir / "other-key")}
        self.assert_refused(self.publish(env), "is not the release key's signature")
        self.assertFalse(self.published())

    def test_refuses_a_tag_or_run_other_than_the_signed_ones(self):
        env = self.signed()
        moved = copy.deepcopy(self.github)
        moved["refs"][TAG] = [{"type": "tag", "sha": MOVED}]
        cases = [
            ("the tag made again with other notes", {}, moved, "is no longer the tag object"),
            ("a stale build of another commit", {"RUN": "45"}, self.github, "is not a passed release.yml run"),
            ("a failed build", {"RUN": "43"}, self.github, "is not a passed release.yml run"),
            ("a run of another workflow", {"RUN": "30"}, self.github, "is not a passed release.yml run"),
            ("a malformed commit", {"COMMIT": self.commit[:12]}, self.github, "is malformed"),
            ("a tag that is not a release's", {"TAG": "v2027.1"}, self.github, "is not a release tag"),
        ]
        for name, change, github, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.publish({**env, **change}, github), reason)
                self.assertFalse(self.published())

    def test_refuses_failed_empty_or_wrong_answers_from_github(self):
        env = self.signed()
        ref = f"git/ref/tags/{TAG}"
        cases = [
            ("a failed lookup with an answer", [{"match": ref, "code": 1, "out": json.dumps({"object": {"type": "tag", "sha": OBJECT}})}], None, "failed"),
            ("an empty lookup", [{"match": ref, "out": ""}], None, "gave no answer"),
            ("an answer that is not JSON", [{"match": ref, "out": "tag"}], None, "gave no JSON"),
            ("a lightweight tag", [], {"type": "commit", "sha": self.commit}, "is not an annotated tag"),
            ("a short tag object", [], {"type": "tag", "sha": OBJECT[:7]}, "is not an annotated tag"),
            ("a tag object of another tag", [{"match": f"git/tags/{OBJECT}", "out": json.dumps({"tag": "v2027.1.2", "object": {"type": "commit", "sha": self.commit}})}], None, "does not point to a commit"),
            ("a tag object of a tree", [{"match": f"git/tags/{OBJECT}", "out": json.dumps({"tag": TAG, "object": {"type": "tree", "sha": self.commit}})}], None, "does not point to a commit"),
            ("a tag message without notes", [{"match": f"git/tags/{OBJECT}", "call": 1, "out": json.dumps({"tag": TAG, "object": {"type": "commit", "sha": self.commit}, "message": " \n"})}], None, "holds no release notes"),
        ]
        for name, faults, ref_answer, reason in cases:
            with self.subTest(name):
                github = copy.deepcopy(self.github)
                github["faults"] = faults
                if ref_answer:
                    github["refs"][TAG] = [ref_answer]
                self.assert_refused(self.publish(env, github), reason)
                self.assertFalse(self.published())

    def test_leaves_the_draft_unpublished_when_a_check_on_it_fails(self):
        env = self.signed()
        moved_later = copy.deepcopy(self.github)
        moved_later["refs"][TAG] = [{"type": "tag", "sha": OBJECT}, {"type": "tag", "sha": MOVED}]
        other_digest = copy.deepcopy(self.github)
        other_digest["digest_override"] = {"SHA256SUMS": "sha256:" + "0" * 64}
        failed_upload = copy.deepcopy(self.github)
        failed_upload["faults"] = [{"match": "uploads.github.com", "code": 1, "out": "{}"}]
        cases = [
            ("the tag moved after it was checked", moved_later, "moved after it was checked"),
            ("GitHub holds a file differently", other_digest, "the draft holds"),
            ("an upload failed", failed_upload, "failed"),
        ]
        for name, github, reason in cases:
            with self.subTest(name):
                result = self.publish(env, github)
                self.assert_refused(result, reason)
                self.assertIn("draft release 7 stays unpublished", result[1])
                self.assertFalse(self.published())

    def test_refuses_a_build_it_cannot_download_or_a_release_github_did_not_make(self):
        env = self.signed()
        no_artifact = copy.deepcopy(self.github)
        no_artifact["faults"] = [{"match": "run download", "code": 1, "out": ""}]
        no_id = copy.deepcopy(self.github)
        no_id["faults"] = [{"match": "-X POST repos/", "out": json.dumps({"id": None})}]
        for name, github, reason in [("no build to download", no_artifact, "gh run download 42 release failed"), ("no release ID", no_id, "not a release ID")]:
            with self.subTest(name):
                self.assert_refused(self.publish(env, github), reason)
                self.assertFalse(self.published())

    def test_says_the_release_may_be_published_when_a_check_after_publishing_fails(self):
        env = self.signed()
        cases = [
            ("the publish request failed", [{"match": "-X PATCH", "code": 1, "out": "{}"}]),
            ("the last tag lookup failed", [{"match": f"git/ref/tags/{TAG}", "call": 2, "code": 1, "out": "{}"}]),
            ("the tag moved while it was published", None),
        ]
        for name, faults in cases:
            with self.subTest(name):
                github = copy.deepcopy(self.github)
                if faults is None:
                    github["refs"][TAG] = [{"type": "tag", "sha": OBJECT}] * 2 + [{"type": "tag", "sha": MOVED}]
                else:
                    github["faults"] = faults
                self.assert_refused(self.publish(env, github), "release 7 may be published")
                self.assertFalse(self.output.exists())


class Sign(Gate):
    def test_signs_the_one_passed_build_of_the_tags_commit_and_dispatches_it(self):
        self.assertEqual(self.sign(), (0, ""))
        [fields] = self.state()["dispatches"]
        self.assertEqual({k: v for k, v in fields.items() if k != "signature"}, {"tag": TAG, "tag-object": OBJECT, "commit": self.commit, "run": "42"})

    def test_refuses(self):
        two = copy.deepcopy(self.github)
        two["runs"].append({**next(run for run in two["runs"] if run["id"] == 42), "id": 48})
        none = copy.deepcopy(self.github)
        none["runs"] = [run for run in none["runs"] if run["id"] != 42]
        no_link = copy.deepcopy(self.github)
        no_link["dispatch_output"] = "Created workflow_dispatch event for publish.yml at main"
        failed = copy.deepcopy(self.github)
        failed["faults"] = [{"match": "workflow run", "code": 1, "out": ""}]
        empty_ref = copy.deepcopy(self.github)
        empty_ref["faults"] = [{"match": "git/ref/tags", "out": ""}]
        cases = [
            ("an empty tag lookup", empty_ref, "gave no answer"),
            ("two passed builds of the tag's commit", two, "found 2"),
            ("no passed build of the tag's commit", none, "found 0"),
            ("a dispatch without a link to its run", no_link, "gave no link"),
            ("a failed dispatch", failed, "gh workflow run publish.yml failed"),
        ]
        for name, github, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.sign(github), reason)

    def test_refuses_another_repository_name(self):
        with mock.patch.dict(os.environ, {"GH_REPO": "example/yourterms/../other"}):
            self.assert_refused(self.sign(), "is not a repository")

    def test_refuses_a_list_for_other_files_before_signing(self):
        (self.sums / "SHA256SUMS").write_bytes((self.sums / "SHA256SUMS").read_bytes().split(b"\n")[0] + b"\n")
        self.assert_refused(self.sign(), "not exactly")
        self.assertNotIn("dispatches", self.state())


class Check(Gate):
    def check(self, github):
        self.save(github)
        return self.gate("check", TAG)

    def test_passes_an_annotated_tag_on_main_that_passed_the_full_tier(self):
        self.assertEqual(self.check(self.github), (0, ""))

    def test_refuses(self):
        at_first = copy.deepcopy(self.github)
        at_first["tags"][OBJECT]["object"]["sha"] = self.first
        untested = copy.deepcopy(self.github)
        untested["runs"] = [run for run in untested["runs"] if run["id"] != 30]
        cases = [
            ("a tag at another commit of main than the checkout", at_first, "the checkout is at"),
            ("no passed full tier on the commit", untested, "has not passed"),
        ]
        for name, github, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.check(github), reason)

    def test_refuses_a_commit_not_on_main(self):
        git(self.checkout, "update-ref", "refs/remotes/origin/main", self.first)
        self.assert_refused(self.check(self.github), "is not on main")


if __name__ == "__main__":
    unittest.main()
