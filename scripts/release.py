#!/usr/bin/env python3
"""The release gate's checks and steps (docs/releasing.md#making-a-release).

  python3 scripts/release.py check <tag>      release.yml, before building: the tag is annotated,
                                              on main, and the full tier passed on its commit
  python3 scripts/release.py collect <tag>    release.yml, after building: the release's files and
                                              their SHA256SUMS, in release/
  python3 scripts/release.py sign <tag>       the founder's signing command (`just release-sign`)
  python3 scripts/release.py publish          publish.yml, with TAG, COMMIT, RUN and SIGNATURE set

Every comparison is exact and every lookup fails closed: a failed or empty answer from gh stops the
command. A tag is resolved to its commit once, and that commit is carried through every later step.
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

ROOT = Path(__file__).resolve().parent.parent
NAMESPACE = "yourterms-release"
SHA = re.compile(r"[0-9a-f]{40}")
SUM_LINE = re.compile(r"([0-9a-f]{64})  (\S+)")
LISTS = ["SHA256SUMS", "SHA256SUMS.sig"]


class Refused(Exception):
    pass


def release_files(version: str) -> list[str]:
    """The files a release of `version` holds besides its two lists, by their exact names."""
    return sorted([f"YourTerms-Setup-{version}-x64.exe", f"yourterms-host-{version}-linux-x64.tar.gz"])


def version_of(tag: str) -> str:
    if not (tag.startswith("v") and VERSION.fullmatch(tag[1:])):
        raise Refused(f"{tag!r} is not a release tag (v and YYYY.M.N, such as v2027.1.3)")
    return tag[1:]


def gh(*args: str) -> str:
    """gh's output, stripped; a failed or empty answer refuses."""
    result = subprocess.run(["gh", *args], capture_output=True, text=True)
    what = "gh " + " ".join(arg for arg in args[:3] if not arg.startswith("-"))
    if result.returncode != 0:
        raise Refused(f"{what} failed: {result.stderr.strip()}")
    if not result.stdout.strip():
        raise Refused(f"{what} gave no answer")
    return result.stdout.strip()


def repository() -> str:
    repo = os.environ.get("GH_REPO") or gh("repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise Refused(f"{repo!r} is not a repository")
    return repo


def resolve_tag(repo: str, tag: str) -> tuple[str, str]:
    """The annotated tag's object and the commit it points to, both checked as full SHAs."""
    ref = gh("api", f"repos/{repo}/git/ref/tags/{tag}", "--jq", '.object.type + " " + .object.sha')
    kind, _, obj = ref.partition(" ")
    if kind != "tag" or not SHA.fullmatch(obj):
        raise Refused(f"{tag} is not an annotated tag: {ref!r}")
    target = gh("api", f"repos/{repo}/git/tags/{obj}", "--jq", '.tag + " " + .object.type + " " + .object.sha')
    name, kind, commit = (target.split(" ") + ["", ""])[:3]
    if name != tag or kind != "commit" or not SHA.fullmatch(commit):
        raise Refused(f"{tag}'s tag object does not point to a commit: {target!r}")
    return obj, commit


def release_notes(repo: str, tag_object: str) -> str:
    """The release's notes: the one place they are read from, the annotated tag's message."""
    return gh("api", f"repos/{repo}/git/tags/{tag_object}", "--jq", ".message") + "\n"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_sums(path: Path, version: str) -> dict[str, str]:
    """SHA256SUMS, which must name exactly the release's files, each once, in order."""
    lines = path.read_text().split("\n")
    if lines[-1] != "":
        raise Refused("SHA256SUMS does not end with a newline")
    sums = {}
    for line in lines[:-1]:
        match = SUM_LINE.fullmatch(line)
        if not match:
            raise Refused(f"SHA256SUMS: not a sum line: {line!r}")
        sums[match[2]] = match[1]
    if list(sums) != release_files(version) or len(lines) - 1 != len(sums):
        raise Refused(f"SHA256SUMS names {list(sums)}, not exactly {release_files(version)}")
    return sums


def check(tag: str) -> None:
    """release.yml's gate before it builds, run in the tag's checkout."""
    version_of(tag)
    repo = repository()
    _, commit = resolve_tag(repo, tag)
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip()
    if head != commit:
        raise Refused(f"the checkout is at {head}, not at {tag}'s commit {commit}")
    if subprocess.run(["git", "merge-base", "--is-ancestor", commit, "origin/main"], cwd=ROOT).returncode != 0:
        raise Refused(f"{commit} is not on main")
    runs = gh(
        "api",
        f"repos/{repo}/actions/workflows/full.yml/runs?head_sha={commit}&status=success&per_page=1",
        "--jq",
        ".total_count",
    )
    if not runs.isdigit() or int(runs) < 1:
        raise Refused(f"the full tier has not passed on {commit}")
    print(f"release: {tag} is annotated, on main at {commit}, and passed the full tier")


def collect(tag: str) -> None:
    """Moves the built files, by their exact names, into release/ and writes their SHA256SUMS."""
    version = version_of(tag)
    out = ROOT / "release"
    out.mkdir()
    built = {
        f"YourTerms-Setup-{version}-x64.exe": ROOT / "apps/desktop/out",
        f"yourterms-host-{version}-linux-x64.tar.gz": ROOT / "apps/runner/out",
    }
    lines = []
    for name in release_files(version):
        shutil.move(built[name] / name, out / name)
        lines.append(f"{sha256(out / name)}  {name}\n")
    (out / "SHA256SUMS").write_text("".join(lines))
    print("".join(lines), end="")


def build_run(repo: str, tag: str, commit: str) -> tuple[str, str]:
    """The one passed release.yml run for `tag` at `commit`: its ID and link."""
    found = gh(
        "api",
        "--paginate",
        f"repos/{repo}/actions/workflows/release.yml/runs?event=push&head_sha={commit}&status=success&per_page=100",
        "--jq",
        f'.workflow_runs[] | select(.head_branch == "{tag}" and .head_sha == "{commit}") | "\\(.id) \\(.html_url)"',
    ).splitlines()
    if len(found) != 1:
        raise Refused(f"want one passed release.yml run for {tag} at {commit}, found {len(found)}")
    run, _, url = found[0].partition(" ")
    if not run.isdigit() or not url:
        raise Refused(f"not a run: {found[0]!r}")
    return run, url


def sign(tag: str) -> None:
    version = version_of(tag)
    repo = repository()
    _, commit = resolve_tag(repo, tag)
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
    # gh says where the run it started is on stderr or stdout, depending on its version.
    dispatched = subprocess.run(
        ["gh", "workflow", "run", "publish.yml", "-f", f"tag={tag}", "-f", f"commit={commit}", "-f", f"run={run}", "-f", f"signature={signature}"],
        capture_output=True, text=True,
    )
    if dispatched.returncode != 0:
        raise Refused(f"gh workflow run publish.yml failed: {dispatched.stderr.strip()}")
    print(f"release-sign: signed. Give the agent the publish run below.\n{dispatched.stdout}{dispatched.stderr}", end="")


def download(run: str, artifact: str, into: Path) -> None:
    result = subprocess.run(["gh", "run", "download", run, "--name", artifact, "--dir", str(into)], capture_output=True, text=True)
    if result.returncode != 0:
        raise Refused(f"gh run download {run} {artifact} failed: {result.stderr.strip()}")


def publish() -> None:
    tag, commit, run = os.environ["TAG"], os.environ["COMMIT"], os.environ["RUN"]
    version = version_of(tag)
    if not SHA.fullmatch(commit) or not run.isdigit():
        raise Refused(f"COMMIT {commit!r} or RUN {run!r} is malformed")
    repo = repository()
    tag_object, tagged = resolve_tag(repo, tag)
    if tagged != commit:
        raise Refused(f"{tag} points to {tagged}, not to the signed {commit}")
    built = gh("api", f"repos/{repo}/actions/runs/{run}", "--jq", '[.path, .event, .head_branch, .head_sha, .conclusion] | join(" ")')
    if built != f".github/workflows/release.yml push {tag} {commit} success":
        raise Refused(f"run {run} is not a passed release.yml run for {tag} at {commit}: {built!r}")

    folder = Path(tempfile.mkdtemp())
    download(run, "release", folder)
    (folder / "SHA256SUMS.sig").write_bytes(base64.b64decode(os.environ["SIGNATURE"], validate=True))
    key = json.loads(gh("api", "-H", "Accept: application/vnd.github.raw", f"repos/{repo}/contents/packages/protocol/src/release-key.json?ref={commit}"))["publicKey"]
    signers = folder.parent / f"{folder.name}.allowed_signers"
    signers.write_text(f"{NAMESPACE} {key}\n")
    with (folder / "SHA256SUMS").open("rb") as sums_file:
        verified = subprocess.run(
            ["ssh-keygen", "-Y", "verify", "-f", str(signers), "-I", NAMESPACE, "-n", NAMESPACE, "-s", str(folder / "SHA256SUMS.sig")],
            stdin=sums_file, capture_output=True, text=True,
        )
    if verified.returncode != 0:
        raise Refused("SHA256SUMS.sig is not the release key's signature of SHA256SUMS")
    sums = read_sums(folder / "SHA256SUMS", version)
    upload = release_files(version) + LISTS
    present = sorted(path.name for path in folder.iterdir())
    if present != sorted(upload):
        raise Refused(f"the build gave {present}, not exactly {sorted(upload)}")
    for name, expected in sums.items():
        if sha256(folder / name) != expected:
            raise Refused(f"{name} does not match its signed sum")
    notes = release_notes(repo, tag_object)

    # A draft first, by its ID, published once every file is on it and checked there, because an
    # immutable release's files cannot change after it is published.
    release = gh(
        "api", "-X", "POST", f"repos/{repo}/releases", "-f", f"tag_name={tag}", "-f", f"target_commitish={commit}",
        "-f", f"name=YourTerms {version}", "-f", f"body={notes}", "-F", "draft=true", "-F", "prerelease=true", "--jq", ".id",
    )
    if not release.isdigit():
        raise Refused(f"not a release ID: {release!r}")
    for name in upload:
        gh(
            "api", "-X", "POST", f"https://uploads.github.com/repos/{repo}/releases/{release}/assets?name={name}",
            "-H", "Content-Type: application/octet-stream", "--input", str(folder / name), "--jq", ".name",
        )
    want = sorted(f"{name} sha256:{sha256(folder / name)}" for name in upload)
    attached = sorted(gh("api", f"repos/{repo}/releases/{release}", "--jq", '.assets[] | .name + " " + (.digest // "")').splitlines())
    if attached != want:
        raise Refused(f"draft {release} holds {attached}, not exactly {want}")
    if resolve_tag(repo, tag) != (tag_object, commit):
        raise Refused(f"{tag} moved after it was checked; draft {release} stays unpublished")
    gh("api", "-X", "PATCH", f"repos/{repo}/releases/{release}", "-F", "draft=false", "--jq", ".id")
    if resolve_tag(repo, tag) != (tag_object, commit):
        raise Refused(f"{tag} moved while release {release} was published; delete that release")
    print(f"publish: {tag} published at {commit} as a pre-release, release {release}")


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
