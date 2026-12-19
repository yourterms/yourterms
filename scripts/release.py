#!/usr/bin/env python3
"""The release gate (docs/releasing.md#making-a-release): the release rules, the publish job's
signing, and the maintainer's promotion to Stable. Standard library only and no import of its own,
so the promotion command also runs as this one file outside a checkout.

  python3 scripts/release.py ready <tag> <commit> <notes.md>   the release skill, before it tags:
                                                              the release rules for them
  python3 scripts/release.py collect <tag>               release.yml, after building: the files and
                                                         their SHA256SUMS, in release/
  python3 scripts/release.py publish <tag>               publish.yml: the rules again, then signs
                                                         with LATEST_KEY and publishes a pre-release
  python3 scripts/release.py promote <tag>               the maintainer's promotion to Stable

Every comparison is exact and every lookup fails closed: a failed or empty answer from gh refuses.
GH_REPO names the repository; without it, gh takes the checkout's.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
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
# Where 1Password's SSH agent listens on macOS and Linux. On Windows it takes the pipe of Windows'
# own OpenSSH, which Git for Windows' copy of OpenSSH does not reach, so signing uses Windows' own.
ONEPASSWORD_SOCKETS = ["Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock", ".1password/agent.sock"]
WINDOWS_OPENSSH = Path(os.environ.get("SystemRoot", "C:\\Windows")) / "System32" / "OpenSSH"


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


def download(*args: str) -> None:
    """A gh command that writes files and prints nothing; a failure refuses."""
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


def keys(repo: str, commit: str, channel: str) -> list[str]:
    """The channel's public keys as packages/protocol/src/release-key.json holds them at `commit`,
    which is what that release's own app and host build in."""
    raw = gh("api", "-H", "Accept: application/vnd.github.raw", f"repos/{repo}/contents/packages/protocol/src/release-key.json?ref={commit}")
    listed = json.loads(raw).get(channel)
    if not listed or not all(isinstance(key, str) and re.match(r"ssh-ed25519 [A-Za-z0-9+/]+=* ?", key) for key in listed):
        raise Refused(f"release-key.json at {commit} holds no {channel} keys: {listed!r}")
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


def newest_release(repo: str) -> str | None:
    """The tag of the newest published release, None before the first. GitHub lists releases
    newest first, drafts included, so it reads pages until it meets a published one."""
    page = 1
    while releases := api(f"repos/{repo}/releases?per_page=100&page={page}"):
        for release in releases:
            if release.get("draft") is False:
                return release.get("tag_name")
        page += 1
    return None


# Each commit of a history, newest first, with its first parent and the pull requests GitHub
# associates with it: number, merge, labels and the checks on its last commit. One request
# answers for a hundred commits.
HISTORY = """
query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        history(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            oid
            parents(first: 1) { nodes { oid } }
            associatedPullRequests(first: 5) {
              nodes {
                number merged baseRefName mergeCommit { oid }
                labels(first: 50) { nodes { name } }
                commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { ... on CheckRun { name conclusion } } } } } } }
              }
            }
          }
        }
      }
    }
  }
}"""


def merged_pulls(repo: str, commit: str, base: str | None) -> list[dict]:
    """The pull request merged into main as each first-parent commit from `commit` back to `base`,
    or back to the repository's first commit, which no pull request made, before the first
    release; each must have passed REQUIRED_CHECK on its last commit."""
    owner, name = repo.split("/")
    seen, after, more, pulls, sha = {}, [], True, [], commit
    while sha != base:
        while sha not in seen and more:
            history = api("graphql", "-f", f"query={HISTORY}", "-F", f"owner={owner}", "-F", f"name={name}", "-f", f"oid={commit}", *after)
            history = history["data"]["repository"]["object"]["history"]
            seen.update((node["oid"], node) for node in history["nodes"])
            more, after = history["pageInfo"]["hasNextPage"], ["-f", f"after={history['pageInfo']['endCursor']}"]
        node = seen[sha]
        parents = node["parents"]["nodes"]
        if not parents:
            break
        for pull in node["associatedPullRequests"]["nodes"]:
            if pull["merged"] and pull["baseRefName"] == "main" and (pull["mergeCommit"] or {}).get("oid") == sha:
                break
        else:
            raise Refused(f"{sha} on main came through no merged pull request")
        last = pull["commits"]["nodes"][0]["commit"]["statusCheckRollup"] or {"contexts": {"nodes": []}}
        runs = [check.get("conclusion") for check in last["contexts"]["nodes"] if check.get("name") == REQUIRED_CHECK]
        if not runs or any(run != "SUCCESS" for run in runs):
            raise Refused(f"#{pull['number']} did not pass {REQUIRED_CHECK} on its last commit")
        pulls.append(pull)
        sha = parents[0]["oid"]
    return pulls


def read_notes(notes: str) -> tuple[set[int], dict[str, list[str]]]:
    """The pull requests the notes name as #<number>, internal ones included, and what members see:
    each ### heading with the lines under it that hold text. GitHub hides an HTML comment, and an
    unclosed one hides the rest."""
    text = notes.replace("\r\n", "\n").replace("\r", "\n")
    named = {int(number) for number in re.findall(r"#([0-9]+)(?![0-9])", text)}
    sections, heading = {}, None
    for line in re.sub(r"<!--.*?(-->|\Z)", "", text, flags=re.DOTALL).split("\n"):
        if line.startswith("### "):
            heading = line[4:].strip()
            sections.setdefault(heading, [])
        elif line.strip() and heading:
            sections[heading].append(line)
    return named, sections


def rules(repo: str, version: str, commit: str, notes: str) -> list[int]:
    """The release rules a Latest release must meet (docs/releasing.md#the-release-rules), read
    from GitHub as it is now; returns the pull requests it releases."""
    for workflow in REQUIRED_TESTS:
        passed = api(f"repos/{repo}/actions/workflows/{workflow}/runs?head_sha={commit}&status=success&per_page=1").get("total_count")
        if not isinstance(passed, int) or passed < 1:
            raise Refused(f"{workflow} has not passed on {commit}")
    # GitHub lists open issues unless asked for others.
    blockers = api(f"repos/{repo}/issues?labels=release-blocker&per_page=1")
    if blockers != []:
        raise Refused(f"an open issue is labelled release-blocker: {str(blockers)[:300]}")
    if api(f"repos/{repo}/compare/{commit}...main?per_page=1").get("status") not in ("ahead", "identical"):
        raise Refused(f"{commit} is not on main")

    last = newest_release(repo)
    base = None
    if last:
        if numbers(version) <= numbers(version_of(last)):
            raise Refused(f"v{version} is not above the newest published release, {last}")
        base = resolve_tag(repo, last)[1]
        since = api(f"repos/{repo}/compare/{base}...{commit}?per_page=1")
        if since.get("status") != "ahead":
            raise Refused(f"{commit} does not come after the newest published release, {last}")
        # GitHub lists at most 300 files; past that a change under SHIPPED may be missed, which refuses.
        if not any(file.get("filename", "").startswith(SHIPPED) for file in since.get("files", [])):
            raise Refused(f"nothing under {', '.join(SHIPPED)} changed since {last}")
    pulls = merged_pulls(repo, commit, base)

    named, sections = read_notes(notes)
    missing = [f"#{pull['number']}" for pull in pulls if pull["number"] not in named]
    if missing:
        raise Refused(f"the notes do not account for {', '.join(missing)} (docs/releasing.md#release-notes)")
    act = [f"#{pull['number']}" for pull in pulls if "before-update" in [label["name"] for label in pull["labels"]["nodes"]]]
    if (act and not sections.get("Before you update")) or (not act and "Before you update" in sections):
        raise Refused(f"the notes need a ### Before you update section with text exactly when a pull request is labelled before-update: {act or 'none is'}")
    if not any(sections.values()):
        raise Refused("the notes hold nothing for members under a ### heading")
    return [pull["number"] for pull in pulls]


def ready(tag: str, commit: str, notes_file: str) -> None:
    if not SHA.fullmatch(commit):
        raise Refused(f"{commit!r} is not a full commit SHA")
    pulls = rules(repository(), version_of(tag), commit, Path(notes_file).read_text(encoding="utf-8"))
    print(f"release: {tag} at {commit} meets the release rules; its notes account for {', '.join(f'#{n}' for n in pulls) or 'no pull request'}")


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


def build_run(repo: str, tag: str, commit: str) -> str:
    """The one passed release.yml run pushed for `tag` at `commit`. A version tag never moves, so a
    second one would be a second build of the same tag, which nothing makes."""
    found = api(f"repos/{repo}/actions/workflows/release.yml/runs?event=push&branch={tag}&head_sha={commit}&status=success&per_page=1")
    runs = found.get("workflow_runs", [])
    if found.get("total_count") != 1 or len(runs) != 1:
        raise Refused(f"want one passed release.yml run for {tag} at {commit}, found {found.get('total_count')}")
    return str(runs[0]["id"])


def sign_latest(sums: Path) -> None:
    """Signs `sums` with the automation key, which publish.yml's environment gives as LATEST_KEY."""
    secret = os.environ.get("LATEST_KEY", "").strip()
    if not secret:
        raise Refused("LATEST_KEY, the automation key, is not set")
    key = sums.parent.parent / "latest-key"
    with os.fdopen(os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        file.write(secret + "\n")
    signed = subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", str(key), "-n", NAMESPACES["latest"], str(sums)], capture_output=True, text=True)
    key.unlink()
    if signed.returncode != 0:
        raise Refused(f"signing with LATEST_KEY failed: {signed.stderr.strip()}")


def publish(tag: str) -> None:
    version = version_of(tag)
    repo = repository()
    tag_object, commit, notes = resolve_tag(repo, tag)
    rules(repo, version, commit, notes)
    run = build_run(repo, tag, commit)

    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary) / "release"
        download("run", "download", run, "--name", "release", "--dir", str(folder))
        sums = read_sums(folder / "SHA256SUMS", version)
        present = sorted(path.name for path in folder.iterdir())
        if present != sorted([*release_files(version), "SHA256SUMS"]):
            raise Refused(f"the build gave {present}, not exactly {sorted([*release_files(version), 'SHA256SUMS'])}")
        for name, expected in sums.items():
            if sha256(folder / name) != expected:
                raise Refused(f"{name} does not match its sum")
        sign_latest(folder / "SHA256SUMS")
        verify(folder / "SHA256SUMS", folder / "SHA256SUMS.sig", "latest", keys(repo, commit, "latest"))
        want = sorted([*(f"{name} sha256:{digest}" for name, digest in sums.items()), *(f"{name} sha256:{sha256(folder / name)}" for name in LISTS)])

        # A draft first, by its ID, published once every file is on it and checked there, because
        # an immutable release's files cannot change after it is published.
        release = str(api(
            "-X", "POST", f"repos/{repo}/releases", "-f", f"tag_name={tag}", "-f", f"target_commitish={commit}",
            "-f", f"name=YourTerms {version}", "-f", f"body={notes}", "-F", "draft=true", "-F", "prerelease=true",
        ).get("id"))  # fmt: skip
        if not release.isdigit():
            raise Refused(f"not a release ID: {release!r}")
        try:
            for name in sorted([*release_files(version), *LISTS]):
                api(
                    "-X", "POST", f"https://uploads.github.com/repos/{repo}/releases/{release}/assets?name={name}",
                    "-H", "Content-Type: application/octet-stream", "--input", str(folder / name),
                )  # fmt: skip
            attached = sorted(f"{asset.get('name')} {asset.get('digest')}" for asset in api(f"repos/{repo}/releases/{release}").get("assets", []))
            if attached != want:
                raise Refused(f"the draft holds {attached}, not exactly {want}")
            if resolve_tag(repo, tag)[:2] != (tag_object, commit):
                raise Refused(f"{tag} moved after it was checked")
            # Again, as GitHub is now: a hold or a release can have come since the first check.
            # publish.yml runs one publish at a time, so nothing else publishes until this one ends.
            rules(repo, version, commit, notes)
        except Refused as refused:
            raise Refused(f"{refused}; draft release {release} stays unpublished: gh api repos/{repo}/releases/{release}") from None

    # From the publish request on, the release may be public whatever fails, so a failure says so.
    try:
        api("-X", "PATCH", f"repos/{repo}/releases/{release}", "-F", "draft=false")
        if resolve_tag(repo, tag)[:2] != (tag_object, commit):
            raise Refused(f"{tag} moved while it was published")
    except Refused as refused:
        raise Refused(f"{refused}; release {release} may be published: check it with gh api repos/{repo}/releases/{release}") from None
    print(f"publish: {tag} published at {commit} as pre-release {release}")


def numbers(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def stable_release(repo: str) -> str | None:
    """The tag of the release GitHub marks as latest, the one Stable installs take; None before the
    first promotion."""
    owner, name = repo.split("/")
    query = "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { latestRelease { tagName } } }"
    latest = api("graphql", "-f", f"query={query}", "-F", f"owner={owner}", "-F", f"name={name}")["data"]["repository"]["latestRelease"]
    return latest["tagName"] if latest else None


def regressions(repo: str, version: str, stable: str | None) -> list[str]:
    """Open issues labelled regression that name `version`, or a Latest release between the Stable
    one and it. Open regressions are few, so all their pages are read."""
    floor = numbers(version_of(stable)) if stable else (0,)
    found = []
    for page in api("--paginate", "--slurp", f"repos/{repo}/issues?labels=regression&per_page=100"):
        for issue in page:
            named = re.findall(r"v([0-9]{4}\.[0-9]{1,2}\.[0-9]+)", f"{issue.get('title')} {issue.get('body')}")
            if any(numbers(each) == numbers(version) or floor < numbers(each) < numbers(version) for each in named):
                found.append(f"#{issue.get('number')} {issue.get('title')}")
    return found


def plain(text: str) -> str:
    """Text from GitHub without control characters, which could rewrite what the terminal shows."""
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", text or "")


def sign_stable(sums: Path, signers: list[str]) -> Path:
    """Signs `sums` with the stable key that the SSH agent holds, 1Password's where it runs; the
    private key stays in the agent."""
    env = dict(os.environ)
    for socket in ONEPASSWORD_SOCKETS:
        if (Path.home() / socket).exists():
            env["SSH_AUTH_SOCK"] = str(Path.home() / socket)
            break
    ssh_add, ssh_keygen = (str(WINDOWS_OPENSSH / f"{tool}.exe") if os.name == "nt" else tool for tool in ["ssh-add", "ssh-keygen"])
    held = subprocess.run([ssh_add, "-L"], env=env, capture_output=True, text=True).stdout.splitlines()
    key = next((" ".join(line.split()[:2]) for line in held if " ".join(line.split()[:2]) in signers), None)
    if not key:
        raise Refused("the SSH agent holds none of release-key.json's stable keys: docs/releasing.md#the-founders-key")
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


def promote(tag: str) -> None:
    version = version_of(tag)
    repo = repository()
    release = api(f"repos/{repo}/releases/tags/{tag}")
    if [release.get(field) for field in ["draft", "prerelease", "immutable"]] != [False, True, True]:
        raise Refused(f"{tag} is not a published, immutable pre-release: draft, prerelease, immutable = {[release.get(f) for f in ['draft', 'prerelease', 'immutable']]}")
    _, commit, _ = resolve_tag(repo, tag)
    stable = stable_release(repo)
    blocking = regressions(repo, version, stable)
    if blocking:
        raise Refused(f"open regression issues name {tag} or a release since {stable or 'the first'}: {'; '.join(blocking)}")

    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary)
        download("release", "download", tag, "-R", repo, "-p", "SHA256SUMS", "-p", "SHA256SUMS.sig", "-D", str(folder))
        sums = read_sums(folder / "SHA256SUMS", version)
        verify(folder / "SHA256SUMS", folder / "SHA256SUMS.sig", "latest", keys(repo, commit, "latest"))
        attached = sorted(f"{asset.get('name')} {asset.get('digest')}" for asset in release.get("assets", []))
        want = sorted([*(f"{name} sha256:{digest}" for name, digest in sums.items()), *(f"{name} sha256:{sha256(folder / name)}" for name in LISTS)])
        if attached != want:
            raise Refused(f"the release holds {attached}, not exactly the signed {want}")

        published_at = release.get("published_at", "")
        published = datetime.datetime.fromisoformat(published_at.replace("Z", "+00:00"))
        days = (datetime.datetime.now(datetime.timezone.utc) - published).total_seconds() / 86400
        proposals = api("-X", "GET", "search/issues", "-f", f'q=repo:{repo} is:issue is:open in:title "Promote {tag} to Stable"').get("items", [])
        print(f"Promote {tag} to Stable: commit {commit}, after {stable or 'no Stable release yet'}")
        print(f"On Latest since {published:%Y-%m-%d %H:%M} UTC: {days:.1f} days (a proposal needs 3)")
        print(f"No open regression issue names it or a release since {stable or 'the first'}.")
        # What GitHub holds, not what the gate that published it required, which may have been less.
        for workflow in REQUIRED_TESTS:
            before = urllib.parse.quote(f"<{published_at}")
            passed = api(f"repos/{repo}/actions/workflows/{workflow}/runs?head_sha={commit}&status=success&created={before}&per_page=1").get("workflow_runs", [])
            print(f"{workflow}: " + (f"passed on it before it was published, {passed[0].get('html_url')}" if passed else "no passed run on it before it was published"))
        print(f"The automation key signed its files' sums, and GitHub holds exactly these:\n{(folder / 'SHA256SUMS').read_text()}")
        for proposal in proposals:
            print(f"Proposal {proposal.get('html_url')}:\n{plain(proposal.get('body'))}\n")
        if not proposals:
            print(f'No open issue titled "Promote {tag} to Stable" gives the evidence.\n')
        if input(f"Type {version} to sign it for Stable: ").strip() != version:
            raise Refused("not confirmed; nothing was signed")

        signers = keys(repo, commit, "stable")
        signature = sign_stable(folder / "SHA256SUMS", signers)
        verify(folder / "SHA256SUMS", signature, "stable", signers)
        body = f"{(release.get('body') or '').rstrip()}\n\n### Stable signature\n\n```\n{signature.read_text().strip()}\n```\n"

    api("-X", "PATCH", f"repos/{repo}/releases/{release.get('id')}", "-f", f"body={body}", "-F", "prerelease=false", "-f", "make_latest=true")
    if stable_release(repo) != tag:
        raise Refused(f"{tag} was signed and edited, but GitHub does not show it as the latest release: gh release view {tag} -R {repo}")
    print(f"promote: {tag} is Stable")


def main(argv: list[str]) -> int:
    commands = {"ready": (ready, 5), "collect": (collect, 3), "publish": (publish, 3), "promote": (promote, 3)}
    command, count = commands.get(argv[1] if len(argv) > 1 else "", (None, 0))
    if command is None or len(argv) != count:
        print("usage: release.py ready <tag> <commit> <notes.md> | collect <tag> | publish <tag> | promote <tag>", file=sys.stderr)
        return 2
    try:
        command(*argv[2:])
    except Refused as refused:
        print(f"release: refused: {refused}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
