#!/usr/bin/env python3
"""The release gate (docs/releasing.md#making-a-release): the release rules, the publish job's
signing, and the maintainer's promotion to Stable. Standard library only and no import of its own,
so the promotion command also runs as this one file outside a checkout.

  python3 scripts/release.py ready <tag> <commit> <notes.md>   the release skill, before it tags:
                                                              the release rules for them
  python3 scripts/release.py collect <tag>               release.yml, after building: the files and
                                                         their SHA256SUMS, in release/, all but the
                                                         Mac's, which publish.yml signs on main
  python3 scripts/release.py check <tag>                 publish.yml's first job: the rules, before
                                                         anything is signed, and the build's run
  python3 scripts/release.py publish <tag>               publish.yml: the rules again, the build's
                                                         files and the Mac's signed on main, then
                                                         signs with LATEST_KEY and publishes
  python3 scripts/release.py promote <tag>               the maintainer's promotion to Stable with
                                                         his own key, from his SSH agent
  python3 scripts/release.py check-promotion <tag>       promote.yml's first job: the promotion checks
                                                         and what he sees before he approves
  python3 scripts/release.py promote-approved <tag>      promote.yml's job after his approval: the
                                                         checks again, then signs with STABLE_KEY

Every comparison is exact and every lookup fails closed: a failed or empty answer from gh refuses.
GH_REPO names the repository; without it, gh takes the checkout's.
"""

from __future__ import annotations

import datetime
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# A release version, YYYY.M.N, without leading zeros, so it is also valid semver (version.py).
VERSION = re.compile(r"[1-9][0-9]{3}\.([1-9]|1[0-2])\.[1-9][0-9]*")
SHA = re.compile(r"[0-9a-f]{40}")
# One line of SHA256SUMS, as packages/protocol/src/release.ts reads it.
SUM_LINE = re.compile(rb"([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._-]*)")
LISTS = ["SHA256SUMS", "SHA256SUMS.sig"]
# The required release tests: workflows that must have passed on a release's commit. A new suite,
# such as the desktop app's end-to-end tests on Windows, is one more file name here.
REQUIRED_TESTS = ["full.yml"]
# The check every pull request must pass before it merges into main.
REQUIRED_CHECK = "ci-ok"
# What reaches members: a release needs a change under one of these.
SHIPPED = ("apps/", "packages/", "help/")
# Each channel's keys sign in their own namespace, as release.ts checks them.
NAMESPACES = {"latest": "yourterms-latest", "stable": "yourterms-stable"}
# Where 1Password's SSH agent listens on macOS and Linux, used when SSH_AUTH_SOCK names no agent. On
# Windows it takes the pipe of Windows' own OpenSSH agent, which Git for Windows' copy of OpenSSH does
# not reach, so signing uses Windows' own OpenSSH.
ONEPASSWORD_SOCKETS = ["Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock", ".1password/agent.sock"]
WINDOWS_OPENSSH = Path(os.environ.get("SystemRoot", "C:\\Windows")) / "System32" / "OpenSSH"


class Refused(Exception):
    pass


def release_files(version: str) -> dict[str, Path]:
    """The one definition of a release's files besides its two lists: each name, and the folder,
    relative to the checkout, where the build writes it."""
    return {
        f"YourTerms-Setup-{version}-x64.exe": Path("apps/desktop/out/make/squirrel.windows/x64"),
        f"YourTerms-{version}-full.nupkg": Path("apps/desktop/out/make/squirrel.windows/x64"),
        f"YourTerms-{version}-x64-RELEASES": Path("apps/desktop/out/make/squirrel.windows/x64"),
        f"YourTerms-{version}-arm64.dmg": Path("apps/desktop/out"),
        f"YourTerms-{version}-mac-arm64.zip": Path("apps/desktop/out"),
        f"yourterms-host-{version}-linux-x64.tar.gz": Path("apps/runner/out"),
    }


def signed_on_main(version: str) -> list[str]:
    """The release's files that publish.yml makes on main from the build's app, signed there with
    the Developer ID certificate (docs/releasing.md#signing), rather than the tag's build."""
    return [f"YourTerms-{version}-arm64.dmg", f"YourTerms-{version}-mac-arm64.zip"]


def built_by_tag(version: str) -> list[str]:
    """The release's files that the tag's build makes and lists."""
    return sorted(set(release_files(version)) - set(signed_on_main(version)))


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


def api(*args: str):
    """A GitHub API answer, parsed; one that is not JSON refuses."""
    answer = gh("api", *args)
    try:
        return json.loads(answer)
    except json.JSONDecodeError:
        raise Refused(f"gh api {args[-1]} gave no JSON: {answer[:200]!r}") from None


def quiet(*args: str) -> None:
    """A gh command that prints nothing, such as a download; a failure refuses."""
    result = subprocess.run(["gh", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise Refused(f"gh {' '.join(args[:3])} failed: {result.stderr.strip()}")


def repository() -> str:
    repo = os.environ.get("GH_REPO") or gh("repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise Refused(f"{repo!r} is not a repository")
    return repo


def resolve_tag(repo: str, tag: str) -> tuple[str, str, str]:
    """The annotated tag's object, the commit it points to, both as full SHAs, and its message."""
    ref = api(f"repos/{repo}/git/ref/tags/{tag}").get("object", {})
    obj = ref.get("sha", "")
    if ref.get("type") != "tag" or not SHA.fullmatch(obj):
        raise Refused(f"{tag} is not an annotated tag: {ref!r}")
    annotated = api(f"repos/{repo}/git/tags/{obj}")
    target = annotated.get("object", {})
    commit = target.get("sha", "")
    if annotated.get("tag") != tag or target.get("type") != "commit" or not SHA.fullmatch(commit):
        raise Refused(f"{tag}'s tag object does not point to a commit: {target!r}")
    return obj, commit, annotated.get("message", "")


def sha256(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def read_sums(path: Path, names: list[str]) -> dict[str, str]:
    """A SHA256SUMS's bytes, in the one format the updaters' reader takes (lines ending in a single
    LF), naming exactly `names`, each once, sorted."""
    data = path.read_bytes()
    if not data.endswith(b"\n"):
        raise Refused("SHA256SUMS does not end with a newline")
    sums = {}
    for line in data[:-1].split(b"\n"):
        match = SUM_LINE.fullmatch(line)
        if not match or match[2].decode() in sums:
            raise Refused(f"SHA256SUMS: not a sum line: {line!r}")
        sums[match[2].decode()] = match[1].decode()
    if list(sums) != sorted(names):
        raise Refused(f"SHA256SUMS names {list(sums)}, not exactly {sorted(names)}")
    return sums


def write_sums(folder: Path, names: list[str]) -> bytes:
    """Writes SHA256SUMS in `folder` for `names`, sorted, and returns its bytes."""
    data = "".join(f"{sha256(folder / name)}  {name}\n" for name in sorted(names)).encode()
    (folder / "SHA256SUMS").write_bytes(data)
    return data


def checked_files(folder: Path, names: list[str], what: str) -> None:
    """Refuses unless `folder` holds exactly `names` and their SHA256SUMS, each matching its sum."""
    present = sorted(path.name for path in folder.iterdir())
    if present != sorted([*names, "SHA256SUMS"]):
        raise Refused(f"{what} gave {present}, not exactly {sorted([*names, 'SHA256SUMS'])}")
    for name, expected in read_sums(folder / "SHA256SUMS", names).items():
        if sha256(folder / name) != expected:
            raise Refused(f"{name} does not match its sum")


def keys(repo: str, commit: str, channel: str) -> list[str]:
    """The channel's public keys as packages/protocol/src/release-key.json holds them at `commit`,
    which is what that release's own app and host build in."""
    raw = gh("api", "-H", "Accept: application/vnd.github.raw", f"repos/{repo}/contents/packages/protocol/src/release-key.json?ref={commit}")
    listed = json.loads(raw).get(channel)
    if not listed or not all(re.match(r"ssh-ed25519 [A-Za-z0-9+/]+=*( |$)", str(key)) for key in listed):
        raise Refused(f"release-key.json at {commit}, the list this release's installs trust, holds no {channel} keys: {listed!r}")
    return [" ".join(key.split()[:2]) for key in listed]


def verify(data: Path, signature: Path, channel: str, signers: list[str]) -> None:
    """Refuses unless `signature` is one of `signers`' signatures of `data`'s exact bytes in the
    channel's namespace."""
    namespace = NAMESPACES[channel]
    allowed = signature.parent / "allowed_signers"
    allowed.write_text("".join(f"{namespace} {key}\n" for key in signers))
    with data.open("rb") as file:
        verified = subprocess.run(
            ["ssh-keygen", "-Y", "verify", "-f", str(allowed), "-I", namespace, "-n", namespace, "-s", str(signature)],
            stdin=file,
            capture_output=True,
        )
    allowed.unlink()
    if verified.returncode != 0:
        raise Refused(f"{signature.name} is not a {channel} key's signature of {data.name}")


def numbers(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def highest_release(repo: str) -> str | None:
    """The tag of the published release with the highest version, None before the first. It reads
    every page of releases, a hundred at a time, keeping only the tags of published ones."""
    tags, page = [], 1
    while releases := api(f"repos/{repo}/releases?per_page=100&page={page}"):
        tags += [release.get("tag_name") for release in releases if release.get("draft") is False]
        page += 1
    return max(tags, key=lambda tag: numbers(version_of(tag)), default=None)


def open_holds(repo: str) -> None:
    # GitHub lists open issues unless asked for others.
    holds = api(f"repos/{repo}/issues?labels=release-blocker&per_page=1")
    if holds != []:
        raise Refused(f"an open issue is labelled release-blocker: {str(holds)[:300]}")


# Each commit of a history, newest first, with its first parent and the pull requests GitHub
# associates with it: number, merge, labels and the checks on its last commit. One request
# answers for a hundred commits.
HISTORY = """
query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        history(first: 100, after: $after) {
          pageInfo { endCursor }
          nodes {
            oid
            parents(first: 1) { nodes { oid } }
            associatedPullRequests(first: 5) {
              nodes {
                number merged baseRefName mergeCommit { oid }
                labels(first: 100) { nodes { name } }
                commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { ... on CheckRun { name conclusion } } } } } } }
              }
            }
          }
        }
      }
    }
  }
}"""


def summary(node: dict) -> tuple[str | None, list[dict]]:
    """What the rules keep of one commit in the history: its first parent, and of each pull request
    GitHub associates with it, the merge, whether it is labelled before-update and its ci-ok results."""
    parents = node["parents"]["nodes"]
    pulls = []
    for pull in node["associatedPullRequests"]["nodes"]:
        rollup = pull["commits"]["nodes"][0]["commit"]["statusCheckRollup"] or {"contexts": {"nodes": []}}
        pulls.append({
            "number": pull["number"], "merged": pull["merged"], "base": pull["baseRefName"], "merge": (pull["mergeCommit"] or {}).get("oid"),
            "before_update": "before-update" in [label["name"] for label in pull["labels"]["nodes"]],
            "checks": [check.get("conclusion") for check in rollup["contexts"]["nodes"] if check.get("name") == REQUIRED_CHECK],
        })  # fmt: skip
    return (parents[0]["oid"] if parents else None), pulls


def merged_pulls(repo: str, commit: str, base: str | None) -> list[dict]:
    """The pull request merged into main as each first-parent commit from `commit` back to `base`,
    or back to the repository's first commit, which no pull request made, before the first
    release; each must have passed REQUIRED_CHECK on its last commit. It reads the history a page
    at a time and keeps only each commit's summary, until the walk has passed it."""
    owner, name = repo.split("/")
    # A parent is always further down its child's history, so each wanted commit comes on a later page.
    seen, after, pulls, sha = {}, [], [], commit
    while sha != base:
        while sha not in seen:
            history = api("graphql", "-f", f"query={HISTORY}", "-F", f"owner={owner}", "-F", f"name={name}", "-f", f"oid={commit}", *after)
            history = history["data"]["repository"]["object"]["history"]
            seen.update((node["oid"], summary(node)) for node in history["nodes"])
            after = ["-f", f"after={history['pageInfo']['endCursor']}"]
        parent, associated = seen.pop(sha)
        if parent is None:
            break
        for pull in associated:
            if pull["merged"] and pull["base"] == "main" and pull["merge"] == sha:
                break
        else:
            raise Refused(f"{sha} on main came through no merged pull request")
        if not pull["checks"] or any(check != "SUCCESS" for check in pull["checks"]):
            raise Refused(f"#{pull['number']} did not pass {REQUIRED_CHECK} on its last commit")
        pulls.append(pull)
        sha = parent
    return pulls


def visible(line: str) -> bool:
    """Whether a Markdown line shows text: not a link definition, and with a letter or digit outside
    HTML tags."""
    return not re.match(r" {0,3}\[[^\]]+\]:", line) and re.search(r"\w", re.sub(r"<[^>]*>", "", line)) is not None


def read_notes(notes: str) -> tuple[set[int], dict[str, list[str]]]:
    """The pull requests the notes name as #<number>, internal ones included, and what members see:
    each ### heading with the lines under it that show text. GitHub hides an HTML comment, and an
    unclosed one hides the rest."""
    text = notes.replace("\r\n", "\n").replace("\r", "\n")
    named = {int(number) for number in re.findall(r"#([0-9]+)(?![0-9])", text)}
    sections, heading = {}, None
    for line in re.sub(r"<!--.*?(-->|\Z)", "", text, flags=re.DOTALL).split("\n"):
        if line.startswith("### "):
            heading = line[4:].strip()
            sections.setdefault(heading, [])
        elif heading and visible(line):
            sections[heading].append(line)
    return named, sections


def rules(repo: str, version: str, commit: str, notes: str) -> str | None:
    """The release rules a Latest release must meet (docs/releasing.md#the-release-rules), read
    from GitHub as it is now; returns the release they were checked against."""
    for workflow in REQUIRED_TESTS:
        if api(f"repos/{repo}/actions/workflows/{workflow}/runs?head_sha={commit}&status=success&per_page=1").get("total_count", 0) < 1:
            raise Refused(f"{workflow} has not passed on {commit}")
    open_holds(repo)
    if api(f"repos/{repo}/compare/{commit}...main?per_page=1").get("status") not in ("ahead", "identical"):
        raise Refused(f"{commit} is not on main")

    last = highest_release(repo)
    base = None
    if last:
        if numbers(version) <= numbers(version_of(last)):
            raise Refused(f"v{version} is not above the highest published release, {last}")
        base = resolve_tag(repo, last)[1]
        since = api(f"repos/{repo}/compare/{base}...{commit}?per_page=1")
        if since.get("status") != "ahead":
            raise Refused(f"{commit} does not come after the highest published release, {last}")
        # GitHub lists at most 300 files; past that a change under SHIPPED may be missed, which refuses.
        if not any(file.get("filename", "").startswith(SHIPPED) for file in since.get("files", [])):
            raise Refused(f"nothing under {', '.join(SHIPPED)} changed since {last}")
    pulls = merged_pulls(repo, commit, base)

    named, sections = read_notes(notes)
    missing = [f"#{pull['number']}" for pull in pulls if pull["number"] not in named]
    if missing:
        raise Refused(f"the notes do not account for {', '.join(missing)} (docs/releasing.md#release-notes)")
    act = [f"#{pull['number']}" for pull in pulls if pull["before_update"]]
    if (act and not sections.get("Before you update")) or (not act and "Before you update" in sections):
        raise Refused(f"the notes need a ### Before you update section with text exactly when a pull request is labelled before-update: {act or 'none is'}")
    if not any(sections.values()):
        raise Refused("the notes hold nothing for members under a ### heading")
    print(f"release: v{version} at {commit} meets the release rules; its notes account for {', '.join(f'#{pull['number']}' for pull in pulls) or 'no pull request'}")
    return last


def ready(tag: str, commit: str, notes_file: str) -> None:
    if not SHA.fullmatch(commit):
        raise Refused(f"{commit!r} is not a full commit SHA")
    rules(repository(), version_of(tag), commit, Path(notes_file).read_text(encoding="utf-8"))


def collect(tag: str) -> None:
    """Moves the files the tag's build made, by their exact names, into release/ and writes their
    SHA256SUMS."""
    version = version_of(tag)
    out = Path("release")
    out.mkdir()
    files = release_files(version)
    for name in built_by_tag(version):
        shutil.move(files[name] / name, out / name)
    print(write_sums(out, built_by_tag(version)).decode(), end="")


def check(tag: str) -> None:
    """The checks that need no built file, before the Developer ID certificate signs anything: the
    release rules, the tag's commit on main among them, and the one passed build of the tag, whose
    run it gives publish.yml's next jobs in GITHUB_OUTPUT as `run`; without GITHUB_OUTPUT it
    refuses, so no next job runs without that run."""
    repo = repository()
    _, commit, notes = resolve_tag(repo, tag)
    rules(repo, version_of(tag), commit, notes)
    output = os.environ.get("GITHUB_OUTPUT", "")
    if not output:
        raise Refused("GITHUB_OUTPUT is not set, so the jobs after check would get no build run")
    run = build_run(repo, tag, commit)
    with open(output, "a", encoding="utf-8") as file:
        file.write(f"run={run}\n")
    print(f"check: {tag} may be signed and published from build run {run}")


def build_run(repo: str, tag: str, commit: str) -> str:
    """The one passed release.yml run pushed for `tag` at `commit`. A version tag never moves, so a
    second one would be a second build of the same tag, which nothing makes."""
    found = api(f"repos/{repo}/actions/workflows/release.yml/runs?event=push&branch={tag}&head_sha={commit}&status=success&per_page=1")
    if found.get("total_count") != 1:
        raise Refused(f"want one passed release.yml run for {tag} at {commit}, found {found.get('total_count')}")
    return str(found["workflow_runs"][0]["id"])


def sign_with_secret(sums: Path, channel: str) -> None:
    """Signs `sums`, into SHA256SUMS.sig beside it, with the channel's key that a workflow's
    environment gives: LATEST_KEY in publish.yml, STABLE_KEY in promote.yml."""
    variable = f"{channel.upper()}_KEY"
    secret = os.environ.get(variable, "").strip()
    if not secret:
        raise Refused(f"{variable} is not set")
    key = sums.parent.parent / f"{channel}-key"
    with os.fdopen(os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        file.write(secret + "\n")
    signed = subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", str(key), "-n", NAMESPACES[channel], str(sums)], capture_output=True, text=True)
    key.unlink()
    if signed.returncode != 0:
        raise Refused(f"signing with {variable} failed: {signed.stderr.strip()}")


def draft_holds(repo: str, release: str, want: list[str]) -> None:
    attached = sorted(f"{asset.get('name')} {asset.get('digest')}" for asset in api(f"repos/{repo}/releases/{release}").get("assets", []))
    if attached != want:
        raise Refused(f"the draft holds {attached}, not exactly {want}")


def publish(tag: str) -> None:
    version = version_of(tag)
    repo = repository()
    tag_object, commit, notes = resolve_tag(repo, tag)
    last = rules(repo, version, commit, notes)
    run = build_run(repo, tag, commit)

    # This run, where publish.yml's macos-sign job left the Mac's files it signed on main.
    this_run = os.environ.get("GITHUB_RUN_ID", "")
    if not this_run.isdigit():
        raise Refused(f"GITHUB_RUN_ID is not a run ID: {this_run!r}")

    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary) / "release"
        quiet("run", "download", run, "--name", "release", "--dir", str(folder))
        checked_files(folder, built_by_tag(version), "the build")
        mac = Path(temporary) / "macos"
        quiet("run", "download", this_run, "--name", "macos", "--dir", str(mac))
        checked_files(mac, signed_on_main(version), "the signing on main")
        for name in signed_on_main(version):
            shutil.move(mac / name, folder / name)
        # The one list of the release, made over the files exactly as they are published.
        write_sums(folder, list(release_files(version)))
        sums = read_sums(folder / "SHA256SUMS", list(release_files(version)))
        # Signed here, and put on the draft only once every check has passed, so a draft the gate
        # refused never carries a signature that Latest installs take.
        sign_with_secret(folder / "SHA256SUMS", "latest")
        verify(folder / "SHA256SUMS", folder / "SHA256SUMS.sig", "latest", keys(repo, commit, "latest"))
        unsigned = sorted([*(f"{name} sha256:{digest}" for name, digest in sums.items()), f"SHA256SUMS sha256:{sha256(folder / 'SHA256SUMS')}"])
        signed = sorted([*unsigned, f"SHA256SUMS.sig sha256:{sha256(folder / 'SHA256SUMS.sig')}"])

        def upload(name: str) -> None:
            api(
                "-X", "POST", f"https://uploads.github.com/repos/{repo}/releases/{release}/assets?name={name}",
                "-H", "Content-Type: application/octet-stream", "--input", str(folder / name),
            )  # fmt: skip

        # A draft first, by its ID, published once every file is on it and checked there, because
        # an immutable release's files cannot change after it is published.
        release = str(api(
            "-X", "POST", f"repos/{repo}/releases", "-f", f"tag_name={tag}", "-f", f"target_commitish={commit}",
            "-f", f"name=YourTerms {version}", "-f", f"body={notes}", "-F", "draft=true", "-F", "prerelease=true",
        ).get("id"))  # fmt: skip
        if not release.isdigit():
            raise Refused(f"not a release ID: {release!r}")
        try:
            for name in sorted([*release_files(version), "SHA256SUMS"]):
                upload(name)
            # The last reads before signing, of what can still change, the quickest last: a release
            # published since the rules read them, the tag, a hold and the draft's files.
            if highest_release(repo) != last:
                raise Refused(f"a release was published since the rules were checked against {last}")
            if resolve_tag(repo, tag)[:2] != (tag_object, commit):
                raise Refused(f"{tag} moved after it was checked")
            open_holds(repo)
            draft_holds(repo, release, unsigned)
        except Refused as refused:
            raise Refused(f"{refused}; draft release {release} stays unpublished and unsigned: gh api repos/{repo}/releases/{release}") from None
        try:
            upload("SHA256SUMS.sig")
            draft_holds(repo, release, signed)
        except Refused as refused:
            try:
                quiet("api", "-X", "DELETE", f"repos/{repo}/releases/{release}")
            except Refused:
                raise Refused(f"{refused}; draft release {release} may carry the signature and could not be deleted: delete it with gh api -X DELETE repos/{repo}/releases/{release}") from None
            raise Refused(f"{refused}; draft release {release} was deleted with its signature") from None

    # From the publish request on, the release may be public whatever fails, so a failure says so.
    try:
        api("-X", "PATCH", f"repos/{repo}/releases/{release}", "-F", "draft=false")
        if resolve_tag(repo, tag)[:2] != (tag_object, commit):
            raise Refused(f"{tag} moved while it was published")
    except Refused as refused:
        raise Refused(f"{refused}; release {release} may be published: check it with gh api repos/{repo}/releases/{release}") from None
    print(f"publish: {tag} published at {commit} as pre-release {release}")


def stable_release(repo: str) -> str | None:
    """The tag of the release GitHub marks as latest, the one Stable installs take; None before the
    first promotion."""
    owner, name = repo.split("/")
    query = "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { latestRelease { tagName } } }"
    latest = api("graphql", "-f", f"query={query}", "-F", f"owner={owner}", "-F", f"name={name}")["data"]["repository"]["latestRelease"]
    return latest["tagName"] if latest else None


def regressions(repo: str, version: str, stable: str | None) -> list[str]:
    """Open issues labelled regression that name `version`, or a Latest release between the Stable
    one and it. It reads every page of them, a hundred at a time, keeping only those that block."""
    floor = numbers(version_of(stable)) if stable else (0,)
    found, page = [], 1
    while issues := api(f"repos/{repo}/issues?labels=regression&per_page=100&page={page}"):
        for issue in issues:
            named = re.findall(r"v([0-9]{4}\.[0-9]{1,2}\.[0-9]+)", f"{issue.get('title')} {issue.get('body')}")
            if any(numbers(each) == numbers(version) or floor < numbers(each) < numbers(version) for each in named):
                found.append(f"#{issue.get('number')} {issue.get('title')}")
        page += 1
    return found


def plain(text: str) -> str:
    """Text from GitHub without control characters, which could rewrite what the terminal shows."""
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", text or "")


def newer_than_stable(repo: str, tag: str) -> str | None:
    """Refuses unless `tag` is newer than the release GitHub marks as latest, which it returns, so
    a promotion never takes Stable back to an older release."""
    stable = stable_release(repo)
    if stable and numbers(version_of(tag)) <= numbers(version_of(stable)):
        raise Refused(f"{tag} is not newer than the Stable release, {stable}")
    return stable


def candidate(repo: str, tag: str, folder: Path) -> tuple[dict, str, list[str], str]:
    """The checks every promotion to Stable makes, whichever way it is signed: a published, immutable
    pre-release newer than the Stable one, whose list a latest key signed, whose files on GitHub are
    exactly that list's, whose own commit lists stable keys, and that no open regression rules out.
    It downloads the list and its signature into `folder` and returns the release, its commit, the
    stable keys its installs trust, and what the founder sees before he signs or approves."""
    version = version_of(tag)
    release = api(f"repos/{repo}/releases/tags/{tag}")
    if [release.get(field) for field in ["draft", "prerelease", "immutable"]] != [False, True, True]:
        raise Refused(f"{tag} is not a published, immutable pre-release: draft, prerelease, immutable = {[release.get(f) for f in ['draft', 'prerelease', 'immutable']]}")
    _, commit, _ = resolve_tag(repo, tag)
    stable = newer_than_stable(repo, tag)
    blocking = regressions(repo, version, stable)
    if blocking:
        raise Refused(f"open regression issues name {tag} or a release since {stable or 'the first'}: {'; '.join(blocking)}")

    quiet("release", "download", tag, "-R", repo, "-p", "SHA256SUMS", "-p", "SHA256SUMS.sig", "-D", str(folder))
    sums = read_sums(folder / "SHA256SUMS", list(release_files(version)))
    verify(folder / "SHA256SUMS", folder / "SHA256SUMS.sig", "latest", keys(repo, commit, "latest"))
    # Only a key listed at the release's own commit can promote it, so a release cut before a key
    # was listed is refused here, before anyone signs or approves.
    signers = keys(repo, commit, "stable")
    attached = sorted(f"{asset.get('name')} {asset.get('digest')}" for asset in release.get("assets", []))
    want = sorted([*(f"{name} sha256:{digest}" for name, digest in sums.items()), *(f"{name} sha256:{sha256(folder / name)}" for name in LISTS)])
    if attached != want:
        raise Refused(f"the release holds {attached}, not exactly the signed {want}")

    published_at = release.get("published_at", "")
    published = datetime.datetime.fromisoformat(published_at.replace("Z", "+00:00"))
    days = (datetime.datetime.now(datetime.timezone.utc) - published).total_seconds() / 86400
    shown = [
        f"Promote {tag} to Stable: commit {commit}, after {stable or 'no Stable release yet'}",
        f"On Latest since {published:%Y-%m-%d %H:%M} UTC: {days:.1f} days (a proposal needs 3)",
        f"No open regression issue names it or a release since {stable or 'the first'}.",
    ]
    # What GitHub holds, not what the gate that published it required, which may have been less:
    # a passed run that finished, as its last update shows, before the release was published.
    for workflow in REQUIRED_TESTS:
        runs = api(f"repos/{repo}/actions/workflows/{workflow}/runs?head_sha={commit}&status=success&per_page=100").get("workflow_runs", [])
        done = [run for run in runs if run.get("updated_at", "") < published_at]
        shown.append(f"{workflow}: " + (f"passed on it, finished {done[0].get('updated_at')} before it was published, {done[0].get('html_url')}" if done else "no passed run on it finished before it was published"))
    shown.append(f"The automation key signed its files' sums, and GitHub holds exactly these:\n{(folder / 'SHA256SUMS').read_text()}")
    proposals = api("-X", "GET", "search/issues", "-f", f'q=repo:{repo} is:issue is:open in:title "Promote {tag} to Stable"').get("items", [])
    shown += [f"Proposal {proposal.get('html_url')}:\n{plain(proposal.get('body'))}\n" for proposal in proposals]
    if not proposals:
        shown.append(f'No open issue titled "Promote {tag} to Stable" gives the evidence.\n')
    return release, commit, signers, "\n".join(shown)


def sign_with_agent(sums: Path, signers: list[str]) -> Path:
    """Signs a copy of `sums` with the stable key that the founder's SSH agent holds: on macOS and
    Linux the one SSH_AUTH_SOCK names or else 1Password's, on Windows the one at Windows' own
    OpenSSH's pipe, whatever SSH_AUTH_SOCK says. The private key stays in the agent."""
    env = dict(os.environ)
    if os.name == "nt":
        # Windows' own OpenSSH then asks its agent's pipe, not an agent Git Bash may have started.
        env.pop("SSH_AUTH_SOCK", None)
    elif not env.get("SSH_AUTH_SOCK"):
        for socket in ONEPASSWORD_SOCKETS:
            if (Path.home() / socket).exists():
                env["SSH_AUTH_SOCK"] = str(Path.home() / socket)
                break
    ssh_add, ssh_keygen = (str(WINDOWS_OPENSSH / f"{tool}.exe") if os.name == "nt" else tool for tool in ["ssh-add", "ssh-keygen"])
    held = subprocess.run([ssh_add, "-L"], env=env, capture_output=True, text=True).stdout.splitlines()
    key = next((" ".join(line.split()[:2]) for line in held if " ".join(line.split()[:2]) in signers), None)
    if not key:
        raise Refused("the SSH agent holds none of release-key.json's stable keys: docs/releasing.md#the-founders-own-key")
    folder = sums.parent / "stable"
    folder.mkdir()
    (folder / "key.pub").write_text(key + "\n")
    shutil.copy(sums, folder / "SHA256SUMS")
    # -U: the private key must be in the agent; ssh-keygen before OpenSSH 9.1 takes it from there anyway.
    signed = subprocess.run(
        [ssh_keygen, "-Y", "sign", "-U", "-f", str(folder / "key.pub"), "-n", NAMESPACES["stable"], str(folder / "SHA256SUMS")],
        env=env,
        capture_output=True,
        text=True,
    )
    if signed.returncode != 0:
        raise Refused(f"ssh-keygen did not sign, so nothing was changed: {signed.stderr.strip()}")
    return folder / "SHA256SUMS.sig"


def make_stable(repo: str, tag: str, release: dict, signers: list[str], sums: Path, signature: Path) -> None:
    """Checks `signature` of `sums` against the stable keys at the release's commit, adds it to the
    release's notes, clears the pre-release flag and marks the release as GitHub's latest."""
    verify(sums, signature, "stable", signers)
    body = f"{(release.get('body') or '').rstrip()}\n\n### Stable signature\n\n```\n{signature.read_text().strip()}\n```\n"
    # The last read before the edit, as a release may have gone Stable since the checks, while he
    # typed the version or another promotion ran.
    newer_than_stable(repo, tag)
    api("-X", "PATCH", f"repos/{repo}/releases/{release.get('id')}", "-f", f"body={body}", "-F", "prerelease=false", "-f", "make_latest=true")
    if stable_release(repo) != tag:
        raise Refused(f"{tag} was signed and edited, but GitHub does not show it as the latest release: gh release view {tag} -R {repo}")
    print(f"promote: {tag} is Stable")


def promote(tag: str) -> None:
    """The founder's promotion with his own key: shows the release, asks him to type its version,
    then signs with his SSH agent."""
    version = version_of(tag)
    repo = repository()
    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary)
        release, _, signers, shown = candidate(repo, tag, folder)
        print(shown)
        if input(f"Type {version} to sign it for Stable: ").strip() != version:
            raise Refused("not confirmed; nothing was signed")
        signature = sign_with_agent(folder / "SHA256SUMS", signers)
        make_stable(repo, tag, release, signers, folder / "SHA256SUMS", signature)


def check_promotion(tag: str) -> None:
    """promote.yml's first job: the checks, a required reviewer on the environment stable, and what
    the founder sees before he approves, for the job's summary. The proposal is text an agent wrote, so it is shown as text, never as Markdown,
    and with its colons escaped too, so no line of it is a workflow command (`::warning::`)."""
    repo = repository()
    with tempfile.TemporaryDirectory() as temporary:
        *_, shown = candidate(repo, tag, Path(temporary))
    # Without a required reviewer, the next job would get the approval key with no approval at all.
    # Only a required-reviewers rule lists reviewers; a missing environment refuses as GitHub's 404.
    if not any(rule.get("reviewers") for rule in api(f"repos/{repo}/environments/stable").get("protection_rules", [])):
        raise Refused("the environment stable names no required reviewer, so its job would sign without an approval: docs/releasing.md#the-founders-own-key")
    print(f"<pre>\n{html.escape(shown).replace(':', '&#58;')}\n</pre>")


def promote_approved(tag: str) -> None:
    """promote.yml's job after the founder approved it on GitHub: the checks again, because days may
    have passed, then signs with STABLE_KEY, the key the environment gives only after approval. It
    prints nothing of what the first job showed, because a line of an issue's text printed here
    could be a workflow command in the job that holds the key."""
    repo = repository()
    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary)
        release, _, signers, _ = candidate(repo, tag, folder)
        # A copy apart from the downloaded SHA256SUMS.sig, the automation key's.
        sums = folder / "stable" / "SHA256SUMS"
        sums.parent.mkdir()
        shutil.copy(folder / "SHA256SUMS", sums)
        sign_with_secret(sums, "stable")
        make_stable(repo, tag, release, signers, sums, folder / "stable" / "SHA256SUMS.sig")


def main(argv: list[str]) -> int:
    commands = {
        "ready": (ready, 5), "collect": (collect, 3), "check": (check, 3), "publish": (publish, 3),
        "promote": (promote, 3), "check-promotion": (check_promotion, 3), "promote-approved": (promote_approved, 3),
    }  # fmt: skip
    # An unknown command has no count that argv can have.
    command, count = commands.get(argv[1] if len(argv) > 1 else "", (None, 0))
    if len(argv) != count:
        print("usage: release.py ready <tag> <commit> <notes.md> | collect <tag> | check <tag> | publish <tag> | promote <tag> | check-promotion <tag> | promote-approved <tag>", file=sys.stderr)
        return 2
    try:
        command(*argv[2:])
    except Refused as refused:
        print(f"release: refused: {refused}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
