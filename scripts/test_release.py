"""The release gate in release.py: the release rules, publishing only what the build made once the
automation key signed it, and the promotion to Stable, with the maintainer's key from an SSH agent
or, after his approval on GitHub, with STABLE_KEY.

GitHub is a stand-in in this file that takes the place of the `gh` processes release.py starts, so
no test can reach the real one. It answers as GitHub does, filters included (and, as GitHub does,
ignores a filter it does not know), and reads commits, ancestry and changed files from a real git
repository. git, ssh-keygen, ssh-add and ssh-agent are the real ones.
"""

import base64
import contextlib
import copy
import hashlib
import html
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path, PureWindowsPath
from types import SimpleNamespace
from unittest import mock
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("release", HERE / "release.py")
release = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(release)
REAL_RUN = subprocess.run

REPO = "example/yourterms"
TAG = "v2027.1.3"
VERSION = "2027.1.3"
# The release's files as docs/releasing.md names them, and where the build writes them.
FILES = {
    "YourTerms-Setup-2027.1.3-x64.exe": "apps/desktop/out/make/squirrel.windows/x64",
    "YourTerms-2027.1.3-full.nupkg": "apps/desktop/out/make/squirrel.windows/x64",
    "YourTerms-2027.1.3-x64-RELEASES": "apps/desktop/out/make/squirrel.windows/x64",
    "YourTerms-2027.1.3-arm64.dmg": "apps/desktop/out",
    "YourTerms-2027.1.3-mac-arm64.zip": "apps/desktop/out",
    "yourterms-host-2027.1.3-linux-x64.tar.gz": "apps/runner/out",
}
# Those publish.yml signs on main rather than the tag's build making them.
MAC_FILES = ["YourTerms-2027.1.3-arm64.dmg", "YourTerms-2027.1.3-mac-arm64.zip"]
OBJECT = "1" * 40
MOVED = "2" * 40  # the object of the same tag made again
LAST = "3" * 40  # the last release's tag object
NOTES = "### Fixed\n\n- Messages keep their order (#2).\n\n<!-- internal: #3 -->\n"
OWNER_NOTES = "### Before you update\n\n- Update the app first (#2).\n\n" + NOTES


def git(cwd, *args, env=None):
    return REAL_RUN(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


class GitHub:
    """Answers release.py's gh calls from `state`, as GitHub would."""

    def __init__(self, state, checkout):
        self.state, self.checkout, self.seen = state, checkout, {}

    def run(self, argv, **kwargs):
        if argv[0] != "gh":
            return REAL_RUN(argv, **kwargs)
        code, out = self.answer(argv[1:])
        return subprocess.CompletedProcess(argv, code, out if code == 0 else "", "" if code == 0 else out)

    def answer(self, args):
        joined = " ".join(args)
        for fault in self.state.get("faults", []):
            if fault["match"] in joined:
                fault["seen"] = fault.get("seen", 0) + 1
                if fault.get("call") in (None, fault["seen"] - 1):
                    return fault.get("code", 0), fault.get("out", "")
        if args[:2] == ["run", "download"]:
            source = self.state["artifacts"].get(f"{args[2]} {args[args.index('--name') + 1]}")
            if source is None:
                return 1, "no such artifact"
            shutil.copytree(source, args[args.index("--dir") + 1], dirs_exist_ok=True)
            return 0, ""
        if args[:2] == ["release", "download"]:
            found = self.by_tag(args[2])
            for name in [args[i + 1] for i, arg in enumerate(args) if arg == "-p"]:
                Path(args[args.index("-D") + 1], name).write_bytes(next(a["data"] for a in found["assets"] if a["name"] == name).encode("latin1"))
            return 0, ""
        assert args[0] == "api", joined
        method = args[args.index("-X") + 1] if "-X" in args else "GET"
        fields = {args[i + 1].split("=", 1)[0]: args[i + 1].split("=", 1)[1] for i, arg in enumerate(args) if arg in ("-f", "-F")}
        if args[1] == "graphql":
            return 0, json.dumps({"data": {"repository": self.graphql(fields)}})
        url = next(arg for arg in args[1:] if arg.startswith(("repos/", "https://", "search/")))
        parts, query = urlsplit(url).path.lstrip("/").split("/"), {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
        found = self.route(method, url, parts, query, fields, args)
        if found is None:
            return 1, "HTTP 404: Not Found"
        if "--slurp" in args:
            found = [found]
        return 0, found if isinstance(found, str) else json.dumps(found)

    def graphql(self, fields):
        s = self.state
        if "latestRelease" in fields["query"]:
            latest = next((r for r in s["releases"].values() if r.get("latest")), None)
            return {"latestRelease": latest and {"tagName": latest["tag_name"]}}
        # A commit's history as git log lists it, newest first, a page at a time.
        log = [line.split() for line in git(self.checkout, "log", "--format=%H %P", fields["oid"]).split("\n")]
        s["history_requests"] = s.get("history_requests", 0) + 1
        size, start = s.get("history_page", 100), int(fields.get("after", 0))
        nodes = [
            {"oid": sha, "parents": {"nodes": [{"oid": parent} for parent in parents[:1]]}, "associatedPullRequests": {"nodes": [p for p in s["pulls"] if sha in (p["mergeCommit"]["oid"], p["commits"]["nodes"][0]["commit"]["oid"])]}}
            for sha, *parents in log[start : start + size]
        ]
        more = start + size < len(log)
        return {"object": {"history": {"pageInfo": {"hasNextPage": more, "endCursor": str(min(start + size, len(log)))}, "nodes": nodes}}}

    def by_tag(self, tag):
        return next((r for r in self.state["releases"].values() if r["tag_name"] == tag), None)

    def route(self, method, url, parts, query, fields, args):
        s, at = self.state, parts[3:]
        if parts[0] == "search":
            title = re.search(r'in:title "(.*)"', fields["q"])[1]
            return {"items": [i for i in s["issues"] if i["state"] == "open" and i["title"] == title]}
        if url.startswith("https://uploads.github.com/"):
            data = Path(args[args.index("--input") + 1]).read_bytes()
            digest = s.get("digest_override", {}).get(query["name"], "sha256:" + hashlib.sha256(data).hexdigest())
            s["releases"][parts[4]]["assets"].append({"name": query["name"], "digest": digest, "data": data.decode("latin1")})
            return {"name": query["name"]}
        if at[:3] == ["git", "ref", "tags"]:
            answers = s["refs"].get(at[3])
            if answers is None:
                return None
            self.seen[at[3]] = self.seen.get(at[3], 0) + 1
            return {"object": answers[min(self.seen[at[3]], len(answers)) - 1]}
        if at[:2] == ["git", "tags"]:
            return s["tags"].get(at[2])
        if at[:2] == ["actions", "workflows"]:
            filters = [("event", "event"), ("branch", "head_branch"), ("head_sha", "head_sha"), ("status", "conclusion")]
            runs = [r for r in s["runs"] if r["path"] == at[2] and all(r[field] == query[name] for name, field in filters if name in query)]
            return {"total_count": len(runs), "workflow_runs": runs[: int(query.get("per_page", 30))]}
        if at == ["issues"]:
            wanted = query.get("state", "open")
            issues = [i for i in s["issues"] if wanted in ("all", i["state"]) and all(n in i["labels"] for n in query.get("labels", "").split(",") if n)]
            size, page = int(query.get("per_page", 30)), int(query.get("page", 1))
            return issues[(page - 1) * size : page * size]
        if at[0] == "compare":
            base, head = (git(self.checkout, "rev-parse", ref) for ref in at[1].split("..."))
            if base == head:
                return {"status": "identical", "files": []}
            ahead = REAL_RUN(["git", "merge-base", "--is-ancestor", base, head], cwd=self.checkout).returncode == 0
            files = git(self.checkout, "diff", "--name-only", base, head).split("\n") if ahead else []
            return {"status": "ahead" if ahead else "diverged", "files": [{"filename": f} for f in files]}
        if at[0] == "environments":
            return s.get("environments", {}).get(at[1])
        if at[0] == "contents":
            return s["contents"].get(f"{query.get('ref')}:{'/'.join(at[1:])}")
        if at == ["releases"] and method == "POST":
            if self.by_tag(fields["tag_name"]):
                return None
            s["releases"]["7"] = {"id": 7, "draft": True, "prerelease": True, "immutable": False, "assets": [], "tag_name": fields["tag_name"], "body": fields["body"]}
            return s["releases"]["7"]
        if at == ["releases"]:
            size, page = int(query.get("per_page", 30)), int(query.get("page", 1))
            return sorted(s["releases"].values(), key=lambda r: -r["id"])[(page - 1) * size : page * size]
        if at[:2] == ["releases", "tags"]:
            return self.by_tag(at[2])
        if at[0] == "releases" and method == "DELETE":
            return "" if s["releases"].pop(at[1], None) else None
        if at[0] == "releases":
            found = s["releases"].get(at[1])
            if found and method == "PATCH":
                if fields.get("draft") == "false":
                    found.update(draft=False, immutable=s["immutable"], published_at="2026-12-01T10:00:00Z")
                if "body" in fields:
                    found["body"] = fields["body"]
                if fields.get("prerelease") == "false":
                    found["prerelease"] = False
                if fields.get("make_latest") == "true":
                    for each in s["releases"].values():
                        each["latest"] = each is found
            return found
        raise AssertionError(f"no route for {parts}")


class Gate(unittest.TestCase):
    """A repository whose main has pull requests #1 to #3, the release v2027.1.2 after #1, a build
    of v2027.1.3 at #3's merge, and a GitHub where those passed among runs that must not count."""

    @classmethod
    def setUpClass(cls):
        cls.dir = Path(tempfile.mkdtemp())
        cls.addClassCleanup(shutil.rmtree, cls.dir)
        cls.keys = {}
        for name in ["latest", "stable", "other"]:
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", name, "-f", str(cls.dir / name)], check=True)
            cls.keys[name] = (cls.dir / f"{name}.pub").read_text().strip()
        repo = cls.checkout = cls.dir / "checkout"
        repo.mkdir()
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        # A second apart, so the history lists each pull request's commit between two merges.
        seconds = iter(range(10, 60))

        def at():
            date = f"2027-01-01T00:00:{next(seconds)}Z"
            return {**os.environ, "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date}

        git(repo, "init", "-q", "-b", "main")
        git(repo, *identity, "commit", "-q", "--allow-empty", "-m", "YourTerms", env=at())
        cls.merges, cls.heads = {}, {}
        for number, path in [(1, "apps/runner/a.ts"), (2, "apps/runner/a.ts"), (3, "docs/a.md")]:
            git(repo, "checkout", "-q", "-b", f"pr{number}")
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text(f"pull request {number}\n")
            git(repo, "add", path)
            git(repo, *identity, "commit", "-q", "-m", f"change {number}", env=at())
            cls.heads[number] = git(repo, "rev-parse", "HEAD")
            git(repo, "checkout", "-q", "main")
            git(repo, *identity, "merge", "-q", "--no-ff", f"pr{number}", "-m", f"Merge #{number}", env=at())
            cls.merges[number] = git(repo, "rev-parse", "HEAD")
        cls.commit = cls.merges[3]
        git(repo, "checkout", "-q", "-b", "side")
        git(repo, *identity, "commit", "-q", "--allow-empty", "-m", "not on main", env=at())
        cls.side = git(repo, "rev-parse", "HEAD")
        git(repo, "checkout", "-q", "main")
        # The tag's build: the files where it writes them, collected into release/; and the Mac's,
        # signed on main, with their list.
        build, cls.mac = cls.dir / "build", cls.dir / "macos"
        cls.mac.mkdir()
        for name, folder in FILES.items():
            (build / folder).mkdir(parents=True, exist_ok=True)
            (build / folder / name).write_bytes(f"{name} as built".encode())
        for name in MAC_FILES:
            shutil.move(build / FILES[name] / name, cls.mac / name)
        release.write_sums(cls.mac, MAC_FILES)
        with contextlib.chdir(build), contextlib.redirect_stdout(io.StringIO()):
            release.collect(TAG)
        cls.built = build / "release"
        # The list publish makes of all of them, as published.
        cls.sums = "".join(f"{hashlib.sha256(f'{name} as built'.encode()).hexdigest()}  {name}\n" for name in sorted(FILES))

    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.artifact, self.mac_artifact = self.home / "artifact", self.home / "macos"
        shutil.copytree(self.built, self.artifact)
        shutil.copytree(self.mac, self.mac_artifact)
        self.enterContext(contextlib.chdir(self.checkout))
        self.enterContext(mock.patch.dict(os.environ, {"GH_REPO": REPO, "HOME": str(self.home), "LATEST_KEY": (self.dir / "latest").read_text(), "GITHUB_RUN_ID": "90"}))

        def run(id, path, event, branch, sha, conclusion):
            # Created, then last updated as it finished, the day before the release is published.
            return {"id": id, "path": path, "event": event, "head_branch": branch, "head_sha": sha, "conclusion": conclusion, "created_at": "2026-11-30T10:00:00Z", "updated_at": "2026-11-30T10:20:00Z", "html_url": f"https://github.com/{REPO}/actions/runs/{id}"}

        def pull(number):
            # ci-ok passed on its last commit; dependency-review is skipped on a push.
            checks = [{"name": "ci-ok", "conclusion": "SUCCESS"}, {"name": "dependency-review", "conclusion": "SKIPPED"}, {}]
            last = {"commit": {"oid": self.heads[number], "statusCheckRollup": {"contexts": {"nodes": checks}}}}
            return {"number": number, "merged": True, "baseRefName": "main", "mergeCommit": {"oid": self.merges[number]}, "labels": {"nodes": []}, "commits": {"nodes": [last]}}

        self.github = {
            "refs": {TAG: [{"type": "tag", "sha": OBJECT}], "v2027.1.2": [{"type": "tag", "sha": LAST}]},
            "tags": {
                OBJECT: {"tag": TAG, "object": {"type": "commit", "sha": self.commit}, "message": NOTES},
                MOVED: {"tag": TAG, "object": {"type": "commit", "sha": self.commit}, "message": NOTES + "\nOther notes.\n"},
                LAST: {"tag": "v2027.1.2", "object": {"type": "commit", "sha": self.merges[1]}, "message": "### New\n\n- Chats (#1).\n"},
            },
            "runs": [
                run(30, "full.yml", "workflow_dispatch", "main", self.commit, "success"),
                run(31, "full.yml", "workflow_dispatch", "main", self.merges[2], "success"),
                run(32, "full.yml", "workflow_dispatch", "main", self.commit, "failure"),
                run(42, "release.yml", "push", TAG, self.commit, "success"),
                run(43, "release.yml", "push", TAG, self.commit, "failure"),
                run(44, "release.yml", "push", "v2027.1.2", self.commit, "success"),
                run(45, "release.yml", "push", TAG, self.merges[2], "success"),
                run(46, "release.yml", "workflow_dispatch", TAG, self.commit, "success"),
            ],
            "pulls": [pull(1), pull(2), pull(3)],
            "issues": [
                {"number": 9, "title": "A bug", "state": "open", "labels": ["bug"], "body": f"Seen in {TAG}"},
                {"number": 10, "title": "Hold", "state": "closed", "labels": ["release-blocker"], "body": ""},
                {"number": 11, "title": f"Regression in {TAG}", "state": "closed", "labels": ["regression"], "body": ""},
            ],
            "contents": {f"{self.commit}:packages/protocol/src/release-key.json": json.dumps({"latest": [self.keys["latest"]], "stable": [self.keys["stable"]]})},
            "releases": {"5": {"id": 5, "tag_name": "v2027.1.2", "draft": False, "prerelease": False, "latest": True, "immutable": True, "assets": [], "body": "### New\n"}},
            "artifacts": {"42 release": str(self.artifact), "90 macos": str(self.mac_artifact)},
            "environments": {"stable": {"name": "stable", "protection_rules": [{"type": "wait_timer", "wait_timer": 0}, {"type": "required_reviewers", "prevent_self_review": False, "reviewers": [{"type": "User", "reviewer": {"login": "founder"}}]}]}},
            "immutable": True,
        }

    def gate(self, *argv, github=None, env=None):
        self.state = copy.deepcopy(github or self.github)
        stderr, self.stdout = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(subprocess, "run", GitHub(self.state, self.checkout).run),
            mock.patch.dict(os.environ, env or {}),
            contextlib.redirect_stderr(stderr),
            contextlib.redirect_stdout(self.stdout),
        ):
            code = release.main(["release.py", *argv])
        return code, stderr.getvalue()

    def changed(self, **changes):
        """The GitHub of setUp with some parts replaced."""
        github = copy.deepcopy(self.github)
        github.update(changes)
        return github

    def published(self):
        return self.state["releases"].get("7", {}).get("draft") is False

    def assert_refused(self, result, reason):
        code, err = result
        self.assertEqual(code, 1, err)
        self.assertIn(reason, err)





class Rules(Gate):
    def ready(self, github=None, notes=NOTES, commit=None, tag=TAG):
        path = self.home / "notes.md"
        path.write_bytes(notes.encode())
        return self.gate("ready", tag, commit or self.commit, str(path), github=github)

    def owner_step(self):
        """The GitHub of setUp with #2 labelled before-update."""
        github = copy.deepcopy(self.github)
        github["pulls"][1]["labels"]["nodes"] = [{"name": "before-update"}]
        return github

    def test_passes_a_tested_commit_of_main_whose_notes_account_for_each_pull_request(self):
        cases = [
            ("as set up", self.github, NOTES),
            ("with Windows line endings and a Before you update", self.owner_step(), OWNER_NOTES.replace("\n", "\r\n")),
            ("past a hundred newer drafts", self.changed(releases={**self.github["releases"], **{str(i): {"id": i, "tag_name": f"v2027.1.{i}", "draft": True} for i in range(100, 200)}}), NOTES),
        ]
        for name, github, notes in cases:
            with self.subTest(name):
                self.assertEqual(self.ready(github, notes), (0, ""))

    def test_reads_the_history_a_page_at_a_time_only_as_far_as_the_last_release(self):
        # One commit a page: #3's merge, #3's own commit, then #2's merge; #1's, the last release's, is not read.
        self.assertEqual(self.ready(self.changed(history_page=1)), (0, ""))
        self.assertEqual(self.state["history_requests"], 3)

    def test_refuses_a_commit_the_rules_do_not_allow(self):
        untested = self.changed(runs=[r for r in self.github["runs"] if r["id"] != 30])
        blocked = self.changed(issues=[*self.github["issues"], {"number": 12, "title": "Freeze", "state": "open", "labels": ["release-blocker"], "body": ""}])
        direct = self.changed(pulls=self.github["pulls"][:2])
        side = self.changed(runs=[*self.github["runs"], {**self.github["runs"][0], "id": 34, "head_sha": self.side}])
        unchecked = copy.deepcopy(self.github)
        unchecked["pulls"][1]["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["nodes"][0]["conclusion"] = "FAILURE"
        docs_only = copy.deepcopy(self.github)
        docs_only["tags"][LAST]["object"]["sha"] = self.merges[2]
        docs_only["runs"].append({**self.github["runs"][0], "id": 33, "head_sha": self.merges[2]})
        # v2027.1.4 already shipped #1 only; v2027.1.3 would reach no install that has it.
        higher = copy.deepcopy(self.github)
        higher["releases"]["6"] = {"id": 6, "tag_name": "v2027.1.4", "draft": False, "prerelease": True, "assets": [], "body": ""}
        higher["refs"]["v2027.1.4"] = higher["refs"]["v2027.1.2"]
        # The same, listed after a newer release with a lower version.
        hidden = copy.deepcopy(higher)
        hidden["releases"]["4"] = hidden["releases"].pop("6") | {"id": 4}
        not_merged, other_base, by_head = (copy.deepcopy(self.github) for _ in range(3))
        not_merged["pulls"][2]["merged"] = False
        other_base["pulls"][2]["baseRefName"] = "release"
        # #3 associated with its merge only as its last commit, merged as another commit.
        by_head["pulls"][2]["commits"]["nodes"][0]["commit"]["oid"] = self.commit
        by_head["pulls"][2]["mergeCommit"]["oid"] = self.side
        unrun = copy.deepcopy(self.github)
        unrun["pulls"][1]["commits"]["nodes"][0]["commit"]["statusCheckRollup"] = None
        cases = [
            ("the required tests did not pass on it", untested, None, TAG, "full.yml has not passed"),
            ("an open release-blocker", blocked, None, TAG, "labelled release-blocker"),
            ("a commit not on main", side, self.side, TAG, "is not on main"),
            ("a commit pushed without a pull request", direct, None, TAG, "came through no merged pull request"),
            ("a pull request whose ci-ok failed", unchecked, None, TAG, "#2 did not pass ci-ok"),
            ("a pull request with no checks", unrun, None, TAG, "#2 did not pass ci-ok"),
            ("only docs changed since the last release", docs_only, None, TAG, "nothing under apps/"),
            ("the last release's own commit", docs_only, self.merges[2], TAG, "does not come after the highest published release"),
            ("a version below one already published", higher, None, TAG, "is not above the highest published release, v2027.1.4"),
            ("a version below one published before a lower one", hidden, None, TAG, "is not above the highest published release, v2027.1.4"),
            ("the published version again", self.github, None, "v2027.1.2", "is not above"),
            ("a pull request closed without merging", not_merged, None, TAG, "came through no merged pull request"),
            ("a pull request merged into another branch", other_base, None, TAG, "came through no merged pull request"),
            ("a pull request merged as another commit", by_head, None, TAG, "came through no merged pull request"),
            ("a short commit", None, self.commit[:12], TAG, "is not a full commit SHA"),
        ]
        for name, github, commit, tag, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.ready(github, commit=commit, tag=tag), reason)

    def test_refuses_notes_that_miss_a_pull_request_or_hide_what_members_must_see(self):
        cases = [
            ("a pull request left out", self.github, NOTES.replace(" (#2)", ""), "do not account for #2"),
            ("#21 is not #2", self.github, NOTES.replace("#2)", "#21)"), "do not account for #2"),
            ("no Before you update for an owner step", self.owner_step(), NOTES, "### Before you update section"),
            ("Before you update in a comment", self.owner_step(), NOTES + "<!--\n### Before you update\n- Update the app.\n-->\n", "### Before you update section"),
            ("Before you update after an unclosed comment", self.owner_step(), NOTES + "<!--\n### Before you update\n- Update the app.\n", "### Before you update section"),
            ("an empty Before you update", self.owner_step(), "### Before you update\n\n" + NOTES, "### Before you update section"),
            ("a Before you update with only a link definition", self.owner_step(), "### Before you update\n\n[help]: https://example.invalid\n\n" + NOTES, "### Before you update section"),
            ("a Before you update with only a rule and a tag", self.owner_step(), "### Before you update\n\n---\n<br>\n\n" + NOTES, "### Before you update section"),
            ("Before you update without an owner step", self.github, OWNER_NOTES, "### Before you update section"),
            ("headings with nothing under them", self.github, "### Fixed\n\n<!-- internal: #2 #3 -->\n", "hold nothing for members"),
            ("text only above the headings", self.github, "Order (#2).\n\n### Fixed\n\n<!-- internal: #3 -->\n", "hold nothing for members"),
        ]
        for name, github, notes, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.ready(github, notes), reason)

    def test_counts_every_pull_request_before_the_first_release(self):
        first = self.changed(releases={})
        self.assert_refused(self.ready(first), "do not account for #1")
        self.assertEqual(self.ready(first, NOTES.replace("#3", "#1 #3")), (0, ""))


class Publish(Gate):
    def publish(self, github=None, env=None, tag=TAG):
        return self.gate("publish", tag, github=github, env=env)

    def test_publishes_exactly_what_was_built_signed_by_the_automation_key(self):
        self.assertEqual(self.publish(), (0, ""))
        published = self.state["releases"]["7"]
        self.assertEqual([published["draft"], published["prerelease"], published["body"]], [False, True, NOTES])
        assets = {asset["name"]: asset["data"].encode("latin1") for asset in published["assets"]}
        self.assertEqual(sorted(assets), sorted([*FILES, "SHA256SUMS", "SHA256SUMS.sig"]))
        self.assertEqual(assets["SHA256SUMS"].decode(), self.sums)
        for name in ["SHA256SUMS", "SHA256SUMS.sig"]:
            (self.home / name).write_bytes(assets[name])
        (self.home / "signers").write_text(f"yourterms-latest {self.keys['latest']}\n")
        with (self.home / "SHA256SUMS").open("rb") as sums:
            verified = REAL_RUN(["ssh-keygen", "-Y", "verify", "-f", str(self.home / "signers"), "-I", "yourterms-latest", "-n", "yourterms-latest", "-s", str(self.home / "SHA256SUMS.sig")], stdin=sums, capture_output=True)
        self.assertEqual(verified.returncode, 0, verified.stderr)

    def test_reads_the_tags_notes_as_ready_reads_a_file(self):
        github = copy.deepcopy(self.github)
        github["pulls"][1]["labels"]["nodes"] = [{"name": "before-update"}]
        github["tags"][OBJECT]["message"] = OWNER_NOTES.replace("\n", "\r\n")
        self.assertEqual(self.publish(github), (0, ""))

    def test_checks_the_rules_again_once_the_draft_is_ready(self):
        hold = [{"number": 12, "title": "Freeze", "state": "open", "labels": ["release-blocker"], "body": ""}]
        newer = [{"id": 8, "tag_name": "v2027.1.4", "draft": False, "prerelease": True}]
        extra = [{"name": "extra.txt", "digest": "sha256:" + "0" * 64}]
        cases = [
            ("a hold raised meanwhile", [{"match": "labels=release-blocker", "call": 1, "out": json.dumps(hold)}], "labelled release-blocker"),
            ("a release published meanwhile", [{"match": "releases?per_page=100&page=1", "call": 1, "out": json.dumps(newer)}], "a release was published since"),
            ("a file added to the draft meanwhile", [{"match": "api repos/example/yourterms/releases/7", "call": 0, "out": json.dumps({"assets": extra})}], "the draft holds"),
        ]
        for name, faults, reason in cases:
            with self.subTest(name):
                result = self.publish(self.changed(faults=faults))
                self.assert_refused(result, reason)
                self.assertIn("draft release 7 stays unpublished and unsigned", result[1])
                self.assertNotIn("SHA256SUMS.sig", [asset["name"] for asset in self.state["releases"]["7"]["assets"]])

    def test_deletes_the_draft_when_its_signature_does_not_check_there(self):
        wrong = [{"match": "api repos/example/yourterms/releases/7", "call": 1, "out": json.dumps({"assets": []})}]
        cases = [
            ("deleted", wrong, "draft release 7 was deleted with its signature", False),
            ("not deleted", [*wrong, {"match": "-X DELETE", "code": 1, "out": "HTTP 500"}], "may carry the signature and could not be deleted", True),
        ]
        for name, faults, reason, left in cases:
            with self.subTest(name):
                self.assert_refused(self.publish(self.changed(faults=faults)), reason)
                self.assertEqual("7" in self.state["releases"], left)
                self.assertFalse(self.published())

    def test_refuses_files_other_than_the_built_ones(self):
        installer = self.artifact / "YourTerms-Setup-2027.1.3-x64.exe"
        cases = [
            ("an extra file named like the lists", lambda: (self.artifact / "SHA256SUMS.sig").write_text("x"), "the build gave"),
            ("a file changed after the build listed it", lambda: installer.write_bytes(b"changed"), "does not match its sum"),
            ("a listed file missing", lambda: installer.unlink(), "the build gave"),
        ]
        for name, change, reason in cases:
            with self.subTest(name):
                shutil.rmtree(self.artifact)
                shutil.copytree(self.built, self.artifact)
                change()
                self.assert_refused(self.publish(), reason)
                self.assertNotIn("7", self.state["releases"])

    def test_refuses_mac_files_other_than_those_signed_on_main(self):
        image = self.mac_artifact / "YourTerms-2027.1.3-arm64.dmg"
        cases = [
            ("an extra file", lambda: (self.mac_artifact / "YourTerms.app.zip").write_text("x"), "the signing on main gave"),
            ("a file changed after its list", lambda: image.write_bytes(b"changed"), "does not match its sum"),
            ("a file missing", lambda: image.unlink(), "the signing on main gave"),
            ("a list of other files", lambda: (self.mac_artifact / "SHA256SUMS").write_text(f"{'a' * 64}  YourTerms-2027.1.3-arm64.dmg\n"), "not exactly"),
        ]
        for name, change, reason in cases:
            with self.subTest(name):
                shutil.rmtree(self.mac_artifact)
                shutil.copytree(self.mac, self.mac_artifact)
                change()
                self.assert_refused(self.publish(), reason)
                self.assertNotIn("7", self.state["releases"])
        with self.subTest("outside a workflow run"):
            shutil.rmtree(self.mac_artifact)
            shutil.copytree(self.mac, self.mac_artifact)
            self.assert_refused(self.publish(env={"GITHUB_RUN_ID": ""}), "is not a run ID")
            self.assertNotIn("7", self.state["releases"])

    def test_refuses_a_list_the_updaters_reader_would_refuse_or_for_other_files(self):
        lines = (self.built / "SHA256SUMS").read_bytes()
        first, second, *rest = lines.split(b"\n")
        two = b"".join(f"{'a' * 64}  {n}\n".encode() for n in ["YourTerms-2027.1.3-2027.1.4-arm64.dmg", "YourTerms-2027.1.3-2027.1.4-full.nupkg", "YourTerms-2027.1.3-2027.1.4-mac-arm64.zip", "YourTerms-2027.1.3-2027.1.4-x64-RELEASES", "YourTerms-Setup-2027.1.3-2027.1.4-x64.exe", "yourterms-host-2027.1.3-2027.1.4-linux-x64.tar.gz"])
        cases = [
            ("lines ending in CRLF", lines.replace(b"\n", b"\r\n"), "not a sum line"),
            ("lines ending in CR", lines.replace(b"\n", b"\r"), "does not end with a newline"),
            ("no newline at the end", lines[:-1], "does not end with a newline"),
            ("a name twice", lines + first + b"\n", "not a sum line"),
            ("names out of order", b"\n".join([second, first, *rest]), "not exactly"),
            ("names that hold two versions", two, "not exactly"),
        ]
        for name, sums, reason in cases:
            with self.subTest(name):
                (self.artifact / "SHA256SUMS").write_bytes(sums)
                self.assert_refused(self.publish(), reason)
                self.assertNotIn("7", self.state["releases"])

    def test_refuses_to_sign_with_a_key_the_updaters_do_not_take(self):
        no_keys = copy.deepcopy(self.github)
        no_keys["contents"] = {f"{self.commit}:packages/protocol/src/release-key.json": json.dumps({"latest": [], "stable": [self.keys["stable"]]})}
        not_a_key = copy.deepcopy(self.github)
        not_a_key["contents"] = {f"{self.commit}:packages/protocol/src/release-key.json": json.dumps({"latest": [self.keys["latest"], "ssh-rsa AAAA"], "stable": []})}
        cases = [
            ("another key than release-key.json's", None, {"LATEST_KEY": (self.dir / "other").read_text()}, "is not a latest key's signature"),
            ("release-key.json with no latest key", no_keys, None, "holds no latest keys"),
            ("release-key.json with a line that is not an Ed25519 key", not_a_key, None, "holds no latest keys"),
            ("no automation key", None, {"LATEST_KEY": ""}, "LATEST_KEY is not set"),
            ("a key ssh-keygen cannot read", None, {"LATEST_KEY": "not a key"}, "signing with LATEST_KEY failed"),
        ]
        for name, github, env, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.publish(github, env), reason)
                self.assertNotIn("7", self.state["releases"])

    def test_refuses_a_tag_or_build_other_than_the_one_the_rules_passed(self):
        two = self.changed(runs=[*self.github["runs"], {**self.github["runs"][3], "id": 48}])
        none = self.changed(runs=[r for r in self.github["runs"] if r["id"] != 42])
        bad_notes = copy.deepcopy(self.github)
        bad_notes["tags"][OBJECT]["message"] = "### Fixed\n\n- Order (#3).\n"
        cases = [
            ("a tag that is not a release's", self.github, "v2027.1", "is not a release tag"),
            ("a version without its v", self.github, "x2027.1.3", "is not a release tag"),
            ("two passed builds of the tag's commit", two, TAG, "found 2"),
            ("no passed build of the tag's commit", none, TAG, "found 0"),
            ("notes that miss a pull request", bad_notes, TAG, "do not account for #2"),
        ]
        for name, github, tag, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.publish(github, tag=tag), reason)
                self.assertNotIn("7", self.state["releases"])

    def test_refuses_failed_empty_or_wrong_answers_from_github(self):
        ref = f"git/ref/tags/{TAG}"
        cases = [
            ("a failed lookup with an answer", [{"match": ref, "code": 1, "out": json.dumps({"object": {"type": "tag", "sha": OBJECT}})}], None, "failed"),
            ("an empty lookup", [{"match": ref, "out": ""}], None, "gave no answer"),
            ("an answer that is not JSON", [{"match": ref, "out": "tag"}], None, "gave no JSON"),
            ("a lightweight tag", [], {"type": "commit", "sha": self.commit}, "is not an annotated tag"),
            ("a short tag object", [], {"type": "tag", "sha": OBJECT[:7]}, "is not an annotated tag"),
            ("a tag object of another tag", [{"match": f"git/tags/{OBJECT}", "out": json.dumps({"tag": "v2027.1.2", "object": {"type": "commit", "sha": self.commit}})}], None, "does not point to a commit"),
            ("a tag object of a tree", [{"match": f"git/tags/{OBJECT}", "out": json.dumps({"tag": TAG, "object": {"type": "tree", "sha": self.commit}})}], None, "does not point to a commit"),
            ("a tag object of a short commit", [{"match": f"git/tags/{OBJECT}", "out": json.dumps({"tag": TAG, "object": {"type": "commit", "sha": self.commit[:7]}})}], None, "does not point to a commit"),
            ("no build to download", [{"match": "run download", "code": 1, "out": "gone"}], None, "gh run download 42 failed"),
            ("no release ID", [{"match": "-X POST repos/", "out": json.dumps({"id": None})}], None, "not a release ID"),
        ]
        for name, faults, ref_answer, reason in cases:
            with self.subTest(name):
                github = self.changed(faults=faults)
                if ref_answer:
                    github["refs"][TAG] = [ref_answer]
                self.assert_refused(self.publish(github), reason)
                self.assertFalse(self.published())

    def test_says_how_to_use_it_when_called_wrong(self):
        for argv in [("publish",), ("publish", TAG, "extra"), ("sign", TAG)]:
            with self.subTest(argv):
                self.assertEqual(self.gate(*argv)[0], 2)

    def test_refuses_another_repository_name(self):
        self.assert_refused(self.publish(env={"GH_REPO": "example/yourterms/../other"}), "is not a repository")

    def test_leaves_the_draft_unpublished_when_a_check_on_it_fails(self):
        moved_later = copy.deepcopy(self.github)
        moved_later["refs"][TAG] = [{"type": "tag", "sha": OBJECT}, {"type": "tag", "sha": MOVED}]
        cases = [
            ("the tag moved after it was checked", moved_later, "moved after it was checked"),
            ("GitHub holds a file differently", self.changed(digest_override={"SHA256SUMS": "sha256:" + "0" * 64}), "the draft holds"),
            ("an upload failed", self.changed(faults=[{"match": "uploads.github.com", "code": 1, "out": "{}"}]), "failed"),
        ]
        for name, github, reason in cases:
            with self.subTest(name):
                result = self.publish(github)
                self.assert_refused(result, reason)
                self.assertIn("draft release 7 stays unpublished", result[1])
                self.assertFalse(self.published())

    def test_says_the_release_may_be_published_when_a_check_after_publishing_fails(self):
        moved_then = copy.deepcopy(self.github)
        moved_then["refs"][TAG] = [{"type": "tag", "sha": OBJECT}] * 2 + [{"type": "tag", "sha": MOVED}]
        cases = [
            ("the publish request failed", self.changed(faults=[{"match": "-X PATCH", "code": 1, "out": "{}"}])),
            ("the last tag lookup failed", self.changed(faults=[{"match": f"git/ref/tags/{TAG}", "call": 2, "code": 1, "out": "{}"}])),
            ("the tag moved while it was published", moved_then),
        ]
        for name, github in cases:
            with self.subTest(name):
                self.assert_refused(self.publish(github), "release 7 may be published")


class Check(Gate):
    """publish.yml's first job, before the Developer ID certificate signs anything."""

    def test_passes_a_release_the_rules_allow_and_gives_its_build_run(self):
        output = self.home / "output"
        self.assertEqual(self.gate("check", TAG, env={"GITHUB_OUTPUT": str(output)}), (0, ""))
        self.assertEqual(output.read_text(), "run=42\n")
        self.assertIn("from build run 42", self.stdout.getvalue())

    def test_refuses_to_pass_without_a_place_to_give_the_build_run(self):
        for name, env in [("unset", {}), ("empty", {"GITHUB_OUTPUT": ""})]:
            with self.subTest(name), mock.patch.dict(os.environ):
                os.environ.pop("GITHUB_OUTPUT", None)
                self.assert_refused(self.gate("check", TAG, env=env), "GITHUB_OUTPUT is not set")

    def test_refuses_before_anything_is_signed(self):
        off_main = copy.deepcopy(self.github)
        off_main["tags"][OBJECT]["object"]["sha"] = self.side
        off_main["runs"] = [{**run, "head_sha": self.side} for run in self.github["runs"]]
        none = self.changed(runs=[r for r in self.github["runs"] if r["id"] != 42])
        for name, github, reason in [("a commit not on main", off_main, "is not on main"), ("no passed build", none, "found 0")]:
            with self.subTest(name):
                output = self.home / "output"
                output.unlink(missing_ok=True)
                self.assert_refused(self.gate("check", TAG, github=github, env={"GITHUB_OUTPUT": str(output)}), reason)
                self.assertFalse(output.exists())


class Promote(Gate):
    """Both ways to Stable: the maintainer's command with his stable key in an SSH agent, and
    promote.yml's jobs, before and after his approval, with the stable key as STABLE_KEY."""

    def setUp(self):
        super().setUp()
        # His own agent, which SSH_AUTH_SOCK names, and one where 1Password's listens on Linux.
        self.agent = self.start_agent(self.home / "agent.sock")
        self.onepassword = self.start_agent(self.home / ".1password" / "agent.sock")
        self.enterContext(mock.patch.dict(os.environ, {"SSH_AUTH_SOCK": self.agent["SSH_AUTH_SOCK"], "STABLE_KEY": (self.dir / "stable").read_text()}))
        # The release as publish leaves it, published a while ago, with its two lists.
        with mock.patch.object(subprocess, "run", GitHub(self.github, self.checkout).run), contextlib.redirect_stdout(io.StringIO()):
            release.publish(TAG)

    def start_agent(self, socket):
        socket.parent.mkdir(exist_ok=True)
        agent = subprocess.Popen(["ssh-agent", "-D", "-a", str(socket)], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env={**os.environ, "SSH_ASKPASS": "false", "SSH_ASKPASS_REQUIRE": "force"})
        self.addCleanup(agent.communicate)
        self.addCleanup(agent.kill)
        # The agent's socket, or its end: it stops at once on a path too long for a socket.
        deadline = time.monotonic() + 5
        while not socket.exists() and agent.poll() is None and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(socket.exists(), f"ssh-agent did not listen on {socket}")
        return {**os.environ, "SSH_AUTH_SOCK": str(socket)}

    def add_key(self, name, *options, agent=None):
        REAL_RUN(["ssh-add", "-q", *options, str(self.dir / name)], env=agent or self.agent, check=True, capture_output=True)

    def promote(self, github=None, typed=VERSION, env=None):
        with mock.patch("builtins.input", return_value=typed):
            return self.gate("promote", TAG, github=github, env=env)

    def approved(self, github=None, env=None):
        # The workflow asks no one: a prompt there would fail the job.
        with mock.patch("builtins.input", side_effect=AssertionError("promote-approved asked for input")):
            return self.gate("promote-approved", TAG, github=github, env=env)

    def assert_stable(self):
        promoted = self.state["releases"]["7"]
        self.assertEqual([promoted["prerelease"], promoted["latest"], self.state["releases"]["5"]["latest"]], [False, True, False])
        notes, signature = promoted["body"].split("\n\n### Stable signature\n\n```\n")
        self.assertEqual(notes, NOTES.rstrip())
        (self.home / "stable.sig").write_text(signature.removesuffix("```\n"))
        (self.home / "signers").write_text(f"yourterms-stable {self.keys['stable']}\n")
        sums = next(a["data"] for a in promoted["assets"] if a["name"] == "SHA256SUMS").encode()
        verified = REAL_RUN(["ssh-keygen", "-Y", "verify", "-f", str(self.home / "signers"), "-I", "yourterms-stable", "-n", "yourterms-stable", "-s", str(self.home / "stable.sig")], input=sums, capture_output=True)
        self.assertEqual(verified.returncode, 0, verified.stderr)

    @unittest.skipIf(os.name == "nt", "on Windows the command asks the agent at Windows' own OpenSSH's pipe, not one named by a Unix socket")
    def test_signs_with_the_stable_key_in_the_agent_ssh_auth_sock_names_and_makes_the_release_stable(self):
        # 1Password's socket is there too, without the key: the agent the user named comes first.
        self.add_key("other", agent=self.onepassword)
        self.add_key("stable")
        self.assertEqual(self.promote(), (0, ""))
        self.assert_stable()

    @unittest.skipIf(os.name == "nt", "on Windows the command asks the agent at Windows' own OpenSSH's pipe, not one named by a Unix socket")
    def test_signs_with_1passwords_agent_when_ssh_auth_sock_names_none(self):
        self.add_key("stable", agent=self.onepassword)
        self.assertEqual(self.promote(env={"SSH_AUTH_SOCK": ""}), (0, ""))
        self.assert_stable()

    def proposed(self, body):
        """The GitHub of setUp with an open proposal whose body is `body`."""
        github = copy.deepcopy(self.github)
        github["issues"].append({"number": 20, "title": f"Promote {TAG} to Stable", "state": "open", "labels": [], "body": body})
        return github

    def assert_no_workflow_command(self):
        # A line starting with :: is a command to the Actions runner, as ::warning:: is.
        self.assertEqual([line for line in self.stdout.getvalue().splitlines() if line.startswith("::")], [])

    def test_signs_with_stable_key_after_approval_without_asking_or_showing_the_proposal(self):
        self.assertEqual(self.approved(self.proposed("Build log:\n::warning::Build required a retry")), (0, ""))
        self.assert_stable()
        self.assert_no_workflow_command()
        self.assertNotIn("Build log", self.stdout.getvalue())

    def test_shows_what_will_be_signed_as_text_before_approval_and_changes_nothing(self):
        github = self.proposed("Ran on the host.\n```\n<img src=x> **Approve**\x1b[2J\n::warning::Build required a retry")
        self.assertEqual(self.gate("check-promotion", TAG, github=github), (0, ""))
        shown = self.stdout.getvalue()
        sums = self.sums
        for line in [f"Promote {TAG} to Stable: commit {self.commit}, after v2027.1.2", "days (a proposal needs 3)", sums, "Ran on the host.\n```\n<img src=x> **Approve**[2J\n::warning::Build"]:
            self.assertIn(line, html.unescape(shown))
        self.assertTrue(shown.startswith("<pre>\n") and shown.endswith("\n</pre>\n"), shown)
        self.assertEqual(shown.count("<"), 2, shown)
        self.assert_no_workflow_command()
        self.assertEqual(self.state["releases"], self.github["releases"])

    def test_refuses_to_show_a_promotion_that_no_one_has_to_approve(self):
        rules = [{"type": "required_reviewers", "prevent_self_review": False, "reviewers": []}, {"type": "wait_timer", "wait_timer": 0}]
        cases = [
            ("no protection rule", self.changed(environments={"stable": {"name": "stable", "protection_rules": []}}), "names no required reviewer"),
            ("a reviewers rule naming no one", self.changed(environments={"stable": {"name": "stable", "protection_rules": rules}}), "names no required reviewer"),
            ("no environment stable", self.changed(environments={}), "environments/stable failed"),
        ]
        for name, github, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.gate("check-promotion", TAG, github=github), reason)
                self.assertEqual(self.stdout.getvalue(), "")
                self.assertEqual(self.state["releases"], self.github["releases"])

    def test_refuses_after_approval_when_a_newer_release_went_stable_during_the_wait(self):
        self.assertEqual(self.gate("check-promotion", TAG), (0, ""))
        self.github["releases"]["5"]["latest"] = False
        self.github["releases"]["8"] = {"id": 8, "tag_name": "v2027.1.4", "draft": False, "prerelease": False, "latest": True, "immutable": True, "assets": [], "body": ""}
        self.assert_refused(self.approved(), "v2027.1.3 is not newer than the Stable release, v2027.1.4")
        self.assertEqual([r["tag_name"] for r in self.state["releases"].values() if r.get("latest")], ["v2027.1.4"])
        self.assertTrue(self.state["releases"]["7"]["prerelease"])

    def test_refuses_before_signing_either_way(self):
        self.add_key("stable")
        regression = copy.deepcopy(self.github)
        regression["issues"].append({"number": 13, "title": "Chats lost after updating", "state": "open", "labels": ["regression"], "body": f"Since {TAG}"})
        # Not yet promoted: v2027.1.2 is a Latest release before the candidate.
        earlier = copy.deepcopy(self.github)
        earlier["releases"]["5"].update(prerelease=True, latest=False)
        earlier["issues"].append({"number": 14, "title": "Regression in v2027.1.2", "state": "open", "labels": ["regression"], "body": ""})
        newer = copy.deepcopy(regression)
        newer["releases"]["8"] = {"id": 8, "tag_name": "v2027.1.4", "draft": False, "prerelease": False, "assets": [], "body": ""}
        draft = copy.deepcopy(self.github)
        draft["releases"]["7"]["immutable"] = False
        unsigned = copy.deepcopy(self.github)
        unsigned["releases"]["7"]["assets"] = [a if a["name"] != "SHA256SUMS.sig" else {**a, "data": "-----BEGIN SSH SIGNATURE-----\n-----END SSH SIGNATURE-----\n"} for a in unsigned["releases"]["7"]["assets"]]
        other_file = copy.deepcopy(self.github)
        other_file["releases"]["7"]["assets"][0]["digest"] = "sha256:" + "0" * 64
        older = copy.deepcopy(self.github)
        older["releases"]["5"]["latest"] = False
        older["releases"]["8"] = {"id": 8, "tag_name": "v2027.1.4", "draft": False, "prerelease": False, "latest": True, "assets": [], "body": ""}
        # Cut before a stable key was listed: its installs trust no stable key.
        unlisted = copy.deepcopy(self.github)
        unlisted["contents"] = {f"{self.commit}:packages/protocol/src/release-key.json": json.dumps({"latest": [self.keys["latest"]], "stable": []})}
        cases = [
            ("older than the Stable release", older, "is not newer than the Stable release, v2027.1.4"),
            ("no stable key listed at its commit", unlisted, "the list this release's installs trust, holds no stable keys"),
            ("an open regression names it", regression, "open regression issues name v2027.1.3"),
            ("an open regression names it, past a newer release that is not the Stable one", newer, "#13 Chats lost"),
            ("an open regression names an earlier Latest release", earlier, "#14 Regression in v2027.1.2"),
            ("a release that is not immutable", draft, "is not a published, immutable pre-release"),
            ("a list the automation key did not sign", unsigned, "is not a latest key's signature"),
            ("a file GitHub holds differently", other_file, "not exactly the signed"),
        ]
        ways = [
            ("promote", lambda github: self.promote(github)),
            ("check-promotion", lambda github: self.gate("check-promotion", TAG, github=github)),
            ("promote-approved", lambda github: self.approved(github)),
        ]
        for way, run in ways:
            for name, github, reason in cases:
                with self.subTest(f"{way}: {name}"):
                    self.assert_refused(run(github), reason)
                    self.assertTrue(self.state["releases"]["7"]["prerelease"])
        with self.subTest("promote: another version typed"):
            self.assert_refused(self.promote(typed="2027.1.2"), "not confirmed")
            self.assertTrue(self.state["releases"]["7"]["prerelease"])

    def test_counts_regressions_from_the_stable_release_to_it_on_every_page(self):
        # Stable is v2027.1.1, v2027.1.2 is a Latest release before the candidate, and v2027.1.4 is
        # a later release out of pre-release that GitHub does not mark latest.
        github = copy.deepcopy(self.github)
        github["releases"]["3"] = {"id": 3, "tag_name": "v2027.1.1", "draft": False, "prerelease": False, "latest": True, "assets": [], "body": ""}
        github["releases"]["5"].update(prerelease=True, latest=False)
        github["releases"]["8"] = {"id": 8, "tag_name": "v2027.1.4", "draft": False, "prerelease": False, "latest": False, "assets": [], "body": ""}
        unrelated = [{"number": 100 + i, "title": "Slow start", "state": "open", "labels": ["regression"], "body": "In v2026.12.9"} for i in range(100)]

        def regression(version):
            return {"number": 99, "title": f"Regression in {version}", "state": "open", "labels": ["regression"], "body": ""}

        cases = [
            ("a Latest release between Stable and it", [regression("v2027.1.2")], "#99 Regression in v2027.1.2"),
            ("it, past a full page of others", [*unrelated, regression(TAG)], f"#99 Regression in {TAG}"),
            ("the Stable release, which it replaces", [regression("v2027.1.1")], "not confirmed"),
            ("a later release", [regression("v2027.1.4")], "not confirmed"),
        ]
        for name, issues, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.promote(github | {"issues": issues}, typed="no"), reason)

    @unittest.skipIf(os.name == "nt", "on Windows the command asks the agent at Windows' own OpenSSH's pipe, not one named by a Unix socket")
    def test_refuses_without_the_stable_key_in_the_agent_or_its_approval(self):
        cases = [
            ("another key in the agent", ("other",), "holds none of release-key.json's stable keys"),
            # An agent that asks before each use, as 1Password's can; here the confirmation is refused.
            ("the signature not approved", ("stable", "-c"), "ssh-keygen did not sign"),
        ]
        for name, (key, *options), reason in cases:
            with self.subTest(name):
                REAL_RUN(["ssh-add", "-D"], env=self.agent, capture_output=True)
                self.add_key(key, *options)
                self.assert_refused(self.promote(), reason)
                self.assertTrue(self.state["releases"]["7"]["prerelease"])

    def test_refuses_after_approval_without_a_stable_key(self):
        cases = [
            ("another key than release-key.json's", {"STABLE_KEY": (self.dir / "other").read_text()}, "is not a stable key's signature"),
            ("no stable key", {"STABLE_KEY": ""}, "STABLE_KEY is not set"),
            ("a key ssh-keygen cannot read", {"STABLE_KEY": "not a key"}, "signing with STABLE_KEY failed"),
        ]
        for name, env, reason in cases:
            with self.subTest(name):
                self.assert_refused(self.approved(env=env), reason)
                self.assertTrue(self.state["releases"]["7"]["prerelease"])

    def test_says_so_when_github_does_not_show_it_as_latest(self):
        # The third read of the latest release, after the edit; the first two are the checks'.
        stale = json.dumps({"data": {"repository": {"latestRelease": {"tagName": "v2027.1.2"}}}})
        github = self.changed(faults=[{"match": "latestRelease", "call": 2, "out": stale}])
        self.assert_refused(self.approved(github), "does not show it as the latest release")

    def test_refuses_when_a_newer_release_goes_stable_before_the_edit(self):
        def advance():
            self.state["releases"]["5"]["latest"] = False
            self.state["releases"]["8"] = {"id": 8, "tag_name": "v2027.1.4", "draft": False, "prerelease": False, "latest": True, "immutable": True, "assets": [], "body": ""}

        original = GitHub.route

        def route(github, method, url, *args):
            # The approved job's read of the test runs comes after its first read of Stable.
            if "/actions/workflows/" in url:
                advance()
            return original(github, method, url, *args)

        self.add_key("stable")
        ways = [
            ("promote, while he types the version", lambda: mock.patch("builtins.input", side_effect=lambda _: advance() or VERSION), lambda: self.gate("promote", TAG)),
            ("promote-approved, during its other reads", lambda: mock.patch.object(GitHub, "route", route), self.approved),
        ]
        for name, during, run in ways:
            with self.subTest(name), during():
                self.assert_refused(run(), "v2027.1.3 is not newer than the Stable release, v2027.1.4")
                self.assertEqual([r["tag_name"] for r in self.state["releases"].values() if r.get("latest")], ["v2027.1.4"])
                self.assertTrue(self.state["releases"]["7"]["prerelease"])

    def test_signs_on_windows_with_the_agent_at_windows_openssh_pipe(self):
        # An agent here stands in for the one at Windows OpenSSH's pipe, which its tools ask when
        # SSH_AUTH_SOCK is unset; SSH_AUTH_SOCK names another agent, as Git Bash's may.
        pipe = self.start_agent(self.home / "pipe.sock")
        self.add_key("stable", agent=pipe)
        tools, original = [], GitHub.run

        def run(github, argv, **kwargs):
            if not argv[0].endswith(".exe"):
                return original(github, argv, **kwargs)
            tools.append(argv[0])
            self.assertNotIn("SSH_AUTH_SOCK", kwargs["env"])
            return REAL_RUN([PureWindowsPath(argv[0]).stem, *argv[1:]], **{**kwargs, "env": pipe})

        with (
            mock.patch.object(GitHub, "run", run),
            mock.patch.object(release, "os", SimpleNamespace(**(vars(os) | {"name": "nt"}))),
            mock.patch.object(release, "WINDOWS_OPENSSH", PureWindowsPath("C:/Windows/System32/OpenSSH")),
        ):
            self.assertEqual(self.promote(), (0, ""))
        self.assert_stable()
        self.assertEqual(sorted(set(tools)), [r"C:\Windows\System32\OpenSSH\ssh-add.exe", r"C:\Windows\System32\OpenSSH\ssh-keygen.exe"])

    def test_shows_what_a_regression_in_a_later_release_and_the_tests_before_publishing_say(self):
        github = copy.deepcopy(self.github)
        github["issues"].append({"number": 15, "title": "Regression in v2027.1.4", "state": "open", "labels": ["regression"], "body": ""})
        github["runs"] += [
            {**github["runs"][0], "id": 50, "path": "windows.yml", "updated_at": "2026-12-01T10:05:00Z"},  # created before publishing, finished after
            {**github["runs"][0], "id": 51, "path": "windows.yml", "head_sha": self.merges[2]},  # another commit
            {**github["runs"][0], "id": 52, "path": "windows.yml", "conclusion": "failure"},
        ]
        with mock.patch.object(release, "REQUIRED_TESTS", ["full.yml", "windows.yml"]):
            self.assertEqual(self.gate("check-promotion", TAG, github=github), (0, ""))
        shown = html.unescape(self.stdout.getvalue())
        self.assertIn(f"full.yml: passed on it, finished 2026-11-30T10:20:00Z before it was published, https://github.com/{REPO}/actions/runs/30", shown)
        self.assertIn("windows.yml: no passed run on it finished before it was published", shown)


if __name__ == "__main__":
    unittest.main()
