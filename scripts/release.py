#!/usr/bin/env python3
"""The release gate (docs/releasing.md#making-a-release), shared by the build, the founder's signing
command and the publish job, so each check is written once.

  python3 scripts/release.py check <tag>      release.yml, in the tag's checkout, before building:
                                              the tag is annotated, on main, and passed the full tier
  python3 scripts/release.py collect <tag>    release.yml, after building: the release's files and
                                              their SHA256SUMS, in release/
  python3 scripts/release.py sign <tag>       the founder's signing command (`just release-sign`)
  python3 scripts/release.py publish          publish.yml, with TAG, TAG_OBJECT, COMMIT, RUN and
                                              SIGNATURE set as the signing command dispatched them

Every comparison is exact and every lookup fails closed: a failed or empty answer from gh refuses.
A tag is resolved once to its tag object and commit, and both are carried through every later step.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from version import VERSION

# The GitHub CLI. A test puts its stand-in here, so it never reaches the real one.
GH = ["gh"]
NAMESPACE = "yourterms-release"
SHA = re.compile(r"[0-9a-f]{40}")
# One line of SHA256SUMS, as packages/protocol/src/release.ts reads it.
SUM_LINE = re.compile(rb"([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._-]*)")
LISTS = ["SHA256SUMS", "SHA256SUMS.sig"]


class Refused(Exception):
    pass


def release_files(version: str) -> dict[str, Path]:
    """The one definition of a release's files besides its two lists: each name, and the folder,
    relative to the checkout, where the build writes it."""
    return {
        f"YourTerms-Setup-{version}-x64.exe": Path("apps/desktop/out"),
        f"yourterms-host-{version}-linux-x64.tar.gz": Path("apps/runner/out"),
    }


def version_of(tag: str) -> str:
    if not (tag.startswith("v") and VERSION.fullmatch(tag[1:])):
        raise Refused(f"{tag!r} is not a release tag (v and YYYY.M.N, such as v2027.1.3)")
    return tag[1:]


def gh(*args: str) -> str:
    """gh's output, stripped; a failed or empty answer refuses."""
    result = subprocess.run([*GH, *args], capture_output=True, text=True)
    what = "gh " + " ".join(arg for arg in args[:3] if not arg.startswith("-"))
    if result.returncode != 0:
        raise Refused(f"{what} failed: {result.stderr.strip()}")
    if not result.stdout.strip():
        raise Refused(f"{what} gave no answer")
    return result.stdout.strip()


def api(*args: str):
    """A GitHub API answer, parsed; one that is not JSON refuses."""
    answer = gh("api", *args)
    try:
        return json.loads(answer)
    except json.JSONDecodeError:
        raise Refused(f"gh api {args[-1]} gave no JSON: {answer[:200]!r}") from None


def repository() -> str:
    repo = os.environ.get("GH_REPO") or gh("repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise Refused(f"{repo!r} is not a repository")
    return repo


def resolve_tag(repo: str, tag: str) -> tuple[str, str]:
    """The annotated tag's object and the commit it points to, both as full SHAs."""
    ref = api(f"repos/{repo}/git/ref/tags/{tag}").get("object", {})
    obj = ref.get("sha", "")
    if ref.get("type") != "tag" or not SHA.fullmatch(obj):
        raise Refused(f"{tag} is not an annotated tag: {ref!r}")
    annotated = api(f"repos/{repo}/git/tags/{obj}")
    target = annotated.get("object", {})
    commit = target.get("sha", "")
    if annotated.get("tag") != tag or target.get("type") != "commit" or not SHA.fullmatch(commit):
        raise Refused(f"{tag}'s tag object does not point to a commit: {target!r}")
    return obj, commit


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_sums(path: Path, version: str) -> dict[str, str]:
    """SHA256SUMS's bytes, in the one format the updaters' reader takes (lines ending in a single
    LF), naming exactly the release's files, each once, sorted."""
    data = path.read_bytes()
    if not data.endswith(b"\n"):
        raise Refused("SHA256SUMS does not end with a newline")
    sums = {}
    for line in data[:-1].split(b"\n"):
        match = SUM_LINE.fullmatch(line)
        if not match or match[2].decode() in sums:
            raise Refused(f"SHA256SUMS: not a sum line: {line!r}")
        sums[match[2].decode()] = match[1].decode()
    if list(sums) != sorted(release_files(version)):
        raise Refused(f"SHA256SUMS names {list(sums)}, not exactly {sorted(release_files(version))}")
    return sums


def check(tag: str) -> None:
    """release.yml's gate before it builds, run in the tag's checkout."""
    version_of(tag)
    repo = repository()
    _, commit = resolve_tag(repo, tag)
    head = subprocess.run(["git", "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
    if head != commit:
        raise Refused(f"the checkout is at {head}, not at {tag}'s commit {commit}")
    if subprocess.run(["git", "merge-base", "--is-ancestor", commit, "origin/main"]).returncode != 0:
        raise Refused(f"{commit} is not on main")
    passed = api(f"repos/{repo}/actions/workflows/full.yml/runs?head_sha={commit}&status=success&per_page=1").get("total_count")
    if not isinstance(passed, int) or passed < 1:
        raise Refused(f"the full tier has not passed on {commit}")
    print(f"release: {tag} is annotated, on main at {commit}, and passed the full tier")


def collect(tag: str) -> None:
    """Moves the built files, by their exact names, into release/ and writes their SHA256SUMS."""
    out = Path("release")
    out.mkdir()
    lines = []
    for name, folder in sorted(release_files(version_of(tag)).items()):
        shutil.move(folder / name, out / name)
        lines.append(f"{sha256(out / name)}  {name}\n")
    (out / "SHA256SUMS").write_bytes("".join(lines).encode())
    print("".join(lines), end="")


def build_run(repo: str, tag: str, commit: str) -> tuple[str, str]:
    """The one passed release.yml run pushed for `tag` at `commit`: its ID and link. GitHub filters
    the runs by each of those, so any second run is a second build of the same tag and commit."""
    pages = api(
        "--paginate",
        "--slurp",
        f"repos/{repo}/actions/workflows/release.yml/runs?event=push&branch={tag}&head_sha={commit}&status=success&per_page=100",
    )
    found = [run for page in pages for run in page.get("workflow_runs", [])]
    if len(found) != 1:
        raise Refused(f"want one passed release.yml run for {tag} at {commit}, found {len(found)}")
    return str(found[0]["id"]), found[0]["html_url"]


def sign(tag: str) -> None:
    version = version_of(tag)
    repo = repository()
    tag_object, commit = resolve_tag(repo, tag)
    run, url = build_run(repo, tag, commit)
    key = Path(os.environ.get("YOURTERMS_HOME") or Path.home() / ".yourterms") / "secrets" / "release-key"
    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary)
        download(run, "sums", folder)
        read_sums(folder / "SHA256SUMS", version)
        print(f"release-sign: {tag} at {commit}, built by {url}:")
        print((folder / "SHA256SUMS").read_text(), end="")
        subprocess.run(["ssh-keygen", "-Y", "sign", "-f", str(key), "-n", NAMESPACE, str(folder / "SHA256SUMS")], check=True)
        signature = base64.b64encode((folder / "SHA256SUMS.sig").read_bytes()).decode()
    fields = {"tag": tag, "tag-object": tag_object, "commit": commit, "run": run, "signature": signature}
    # gh says where the run it started is on stderr or stdout, depending on its version.
    dispatched = subprocess.run(
        [*GH, "workflow", "run", "publish.yml", *(arg for name, value in fields.items() for arg in ("-f", f"{name}={value}"))],
        capture_output=True,
        text=True,
    )
    if dispatched.returncode != 0:
        raise Refused(f"gh workflow run publish.yml failed: {dispatched.stderr.strip()}")
    link = re.search(rf"https://github\.com/{re.escape(repo)}/actions/runs/[0-9]+", dispatched.stdout + dispatched.stderr)
    if not link:
        raise Refused(
            "publish.yml was started but gh gave no link to its run, so it may already be running: "
            f"find the run named 'publish {tag} from run {run}' with gh run list --workflow publish.yml"
        )
    print(f"release-sign: signed. Give the agent this publish run: {link[0]}")


def download(run: str, artifact: str, into: Path) -> None:
    result = subprocess.run([*GH, "run", "download", run, "--name", artifact, "--dir", str(into)], capture_output=True, text=True)
    if result.returncode != 0:
        raise Refused(f"gh run download {run} {artifact} failed: {result.stderr.strip()}")


def publish() -> None:
    tag, tag_object, commit, run = (os.environ[name] for name in ["TAG", "TAG_OBJECT", "COMMIT", "RUN"])
    version = version_of(tag)
    if not SHA.fullmatch(tag_object) or not SHA.fullmatch(commit) or not run.isdigit():
        raise Refused(f"TAG_OBJECT {tag_object!r}, COMMIT {commit!r} or RUN {run!r} is malformed")
    repo = repository()
    if resolve_tag(repo, tag) != (tag_object, commit):
        raise Refused(f"{tag} is no longer the tag object {tag_object} at {commit} that was signed")
    found = api(f"repos/{repo}/actions/runs/{run}")
    built = [found.get(name) for name in ["path", "event", "head_branch", "head_sha", "conclusion"]]
    if built != [".github/workflows/release.yml", "push", tag, commit, "success"]:
        raise Refused(f"run {run} is not a passed release.yml run for {tag} at {commit}: {built!r}")

    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary) / "release"
        download(run, "release", folder)
        (folder / "SHA256SUMS.sig").write_bytes(base64.b64decode(os.environ["SIGNATURE"], validate=True))
        key = json.loads(gh("api", "-H", "Accept: application/vnd.github.raw", f"repos/{repo}/contents/packages/protocol/src/release-key.json?ref={commit}"))["publicKey"]
        signers = Path(temporary) / "allowed_signers"
        signers.write_text(f"{NAMESPACE} {key}\n")
        with (folder / "SHA256SUMS").open("rb") as sums_file:
            verified = subprocess.run(
                ["ssh-keygen", "-Y", "verify", "-f", str(signers), "-I", NAMESPACE, "-n", NAMESPACE, "-s", str(folder / "SHA256SUMS.sig")],
                stdin=sums_file,
                capture_output=True,
            )
        if verified.returncode != 0:
            raise Refused("SHA256SUMS.sig is not the release key's signature of SHA256SUMS")
        sums = read_sums(folder / "SHA256SUMS", version)
        upload = sorted([*release_files(version), *LISTS])
        present = sorted(path.name for path in folder.iterdir())
        if present != upload:
            raise Refused(f"the build gave {present}, not exactly {upload}")
        for name, expected in sums.items():
            if sha256(folder / name) != expected:
                raise Refused(f"{name} does not match its signed sum")
        notes = api(f"repos/{repo}/git/tags/{tag_object}").get("message", "")
        if not notes.strip():
            raise Refused(f"{tag}'s message holds no release notes")
        want = sorted(f"{name} sha256:{sha256(folder / name)}" for name in upload)

        # A draft first, by its ID, published once every file is on it and checked there, because
        # an immutable release's files cannot change after it is published.
        release = str(api(
            "-X", "POST", f"repos/{repo}/releases", "-f", f"tag_name={tag}", "-f", f"target_commitish={commit}",
            "-f", f"name=YourTerms {version}", "-f", f"body={notes}", "-F", "draft=true", "-F", "prerelease=true",
        ).get("id"))  # fmt: skip
        if not release.isdigit():
            raise Refused(f"not a release ID: {release!r}")
        draft = f"draft release {release} stays unpublished: gh api repos/{repo}/releases/{release}"
        try:
            for name in upload:
                api(
                    "-X", "POST", f"https://uploads.github.com/repos/{repo}/releases/{release}/assets?name={name}",
                    "-H", "Content-Type: application/octet-stream", "--input", str(folder / name),
                )  # fmt: skip
            assets = api(f"repos/{repo}/releases/{release}").get("assets", [])
            attached = sorted(f"{asset.get('name')} {asset.get('digest')}" for asset in assets)
            if attached != want:
                raise Refused(f"the draft holds {attached}, not exactly {want}")
            if resolve_tag(repo, tag) != (tag_object, commit):
                raise Refused(f"{tag} moved after it was checked")
        except Refused as refused:
            raise Refused(f"{refused}; {draft}") from None

    # From the publish request on, the release may be public whatever fails, so a failure says so.
    try:
        api("-X", "PATCH", f"repos/{repo}/releases/{release}", "-F", "draft=false")
        if resolve_tag(repo, tag) != (tag_object, commit):
            raise Refused(f"{tag} moved while it was published")
    except Refused as refused:
        raise Refused(
            f"{refused}; release {release} may be published: check it with gh api repos/{repo}/releases/{release} "
            "before another attempt, and delete it if it is"
        ) from None
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"release={release}\n")
    print(f"publish: {tag} published at {commit} as pre-release {release}")


def main(argv: list[str]) -> int:
    try:
        if argv[1:2] == ["check"] and len(argv) == 3:
            check(argv[2])
        elif argv[1:2] == ["collect"] and len(argv) == 3:
            collect(argv[2])
        elif argv[1:2] == ["sign"] and len(argv) == 3:
            sign(argv[2])
        elif argv[1:] == ["publish"]:
            publish()
        else:
            print("usage: release.py check <tag> | collect <tag> | sign <tag> | publish", file=sys.stderr)
            return 2
    except Refused as refused:
        print(f"release: refused: {refused}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
