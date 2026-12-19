#!/usr/bin/env python3
"""Build the agent host's release (docs/releasing.md#the-host).

  python3 apps/runner/release/build.py

Writes apps/runner/out/yourterms-host-<version>-linux-x64.tar.gz, named from the `version` in
apps/runner/package.json. It holds the Node.js that .nvmrc pins, checked against nodejs.org's
signed checksum list; the runner with its production dependencies, installed from the lockfile;
the member docs; the agent image's Dockerfile; the host firewall; the systemd units and the
installer beside this file. Needs the network, pnpm and gpgv.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
ARCH = "linux-x64"
# The keyring of Node.js's active releasers, from github.com/nodejs/release-keys at the commit
# that last changed it, pinned by its SHA-256 so a changed download is refused (docs/install.md#changing-a-version).
NODE_KEYS_URL = "https://raw.githubusercontent.com/nodejs/release-keys/55afc97b126f104b8d265b4501f0b945230a33f0/gpg-only-active-keys/pubring.kbx"
NODE_KEYS_SHA256 = "bb8e51afef919d60bd3731086d61e075a065877a05f0f93cbaf9e8dbe67535ad"
# What of the repository the runner needs to run: its source and prompts, the protocol it imports,
# the member docs its `help` tool reads, and the workspace files pnpm installs the production
# dependencies from. Each keeps its place in the repository, so the runner finds them as in a checkout.
APP_FILES = [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "apps/runner/package.json",
    "apps/runner/src",
    "apps/runner/prompts",
    "apps/runner/agent-image",
    "packages/protocol/package.json",
    "packages/protocol/src",
    "help",
]
BUNDLE_FILES = [
    HERE / "install.sh",
    HERE / "install.py",
    HERE / "yourterms-host.service",
    HERE / "yourterms-host-update.service",
    HERE / "yourterms-host-update.timer",
    ROOT / "scripts/host-firewall.py",
]


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def check_signed_sum(file: Path, signed_list: Path, keyring: Path) -> None:
    """Fail unless `file`'s SHA-256 is the one for its name in `signed_list`, a clearsigned
    SHASUMS256.txt.asc whose signature a key in `keyring` made."""
    with tempfile.TemporaryDirectory() as gnupg:
        # An empty GnuPG home, so gpgv trusts only the keyring given, never the user's own keys.
        result = subprocess.run(
            ["gpgv", "--keyring", str(keyring.resolve()), "--output", "-", str(signed_list)],
            capture_output=True,
            env={**os.environ, "GNUPGHOME": gnupg},
        )
    if result.returncode != 0:
        raise ValueError(f"{signed_list.name}: no good signature from Node.js's release keys")
    # Only the text gpgv verified is read, so nothing outside the signature can add a line.
    sums = {}
    for line in result.stdout.decode().splitlines():
        digest, _, name = line.partition("  ")
        sums[name] = digest
    if sums.get(file.name) != sha256(file):
        raise ValueError(f"{file.name}: its SHA-256 is not the one Node.js's signed list gives")


def download(url: str, to: Path) -> Path:
    print(f"download {url}", flush=True)
    with urllib.request.urlopen(url) as response, to.open("wb") as file:
        shutil.copyfileobj(response, file)
    return to


def node(version: str, work: Path, into: Path) -> None:
    """Puts the checked Node.js binary and its licence in `into`."""
    keyring = download(NODE_KEYS_URL, work / "node-keys.kbx")
    if sha256(keyring) != NODE_KEYS_SHA256:
        raise ValueError(f"{NODE_KEYS_URL}: not the pinned keyring")
    base = f"https://nodejs.org/dist/v{version}"
    name = f"node-v{version}-{ARCH}"
    tarball = download(f"{base}/{name}.tar.xz", work / f"{name}.tar.xz")
    check_signed_sum(tarball, download(f"{base}/SHASUMS256.txt.asc", work / "SHASUMS256.txt.asc"), keyring)
    with tarfile.open(tarball) as archive:
        archive.extractall(work, members=[archive.getmember(f"{name}/bin/node"), archive.getmember(f"{name}/LICENSE")], filter="data")
    (into / "bin").mkdir(parents=True)
    shutil.copy2(work / name / "bin/node", into / "bin/node")
    shutil.copy2(work / name / "LICENSE", into / "LICENSE")


def app(into: Path) -> None:
    """Copies the tracked files the runner needs, without its tests, and installs its production
    dependencies from the lockfile, without what pnpm writes for the machine that installs them."""
    tracked = subprocess.run(["git", "ls-files", "-z", "--", *APP_FILES], cwd=ROOT, check=True, capture_output=True, text=True)
    for relative in tracked.stdout.split("\0"):
        if not relative or relative.endswith(".test.ts") or "/fixtures/" in relative:
            continue
        (into / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / relative, into / relative)
    subprocess.run(["pnpm", "install", "--prod", "--frozen-lockfile", "--filter", "@yourterms/runner..."], cwd=into, check=True)
    # pnpm's state files and its `.bin` shims name the folder it installed in; the runner reads none of them.
    for path in [*into.glob("node_modules/.modules.yaml"), *into.glob("node_modules/.pnpm-workspace-state*"), *into.glob("**/node_modules/.bin")]:
        if path.is_dir():
            shutil.rmtree(path)
        else:
            path.unlink()


def check_no_builder_paths(bundle: Path, paths: list[Path]) -> None:
    """Fail if a file names one of `paths`, the builder's home and checkout, which would publish
    where and as whom the release was built. The paths themselves are not printed."""
    # A whole path, so that a checkout at /work does not match the agents' /workspace.
    pattern = re.compile(b"|".join(re.escape(str(path).encode()) for path in paths) + rb"(?![A-Za-z0-9._-])")
    found = [
        str(file.relative_to(bundle))
        for file in sorted(bundle.rglob("*"))
        if file.is_file() and not file.is_symlink() and pattern.search(file.read_bytes())
    ]
    if found:
        raise ValueError("files that name the builder's home or checkout: " + ", ".join(found))


def as_root(info: tarfile.TarInfo) -> tarfile.TarInfo:
    """Owned by root, so the files root unpacks belong to no user of the machine."""
    info.uid = info.gid = 0
    info.uname = info.gname = "root"
    return info


def main() -> int:
    version = json.loads((ROOT / "apps/runner/package.json").read_text())["version"]
    name = f"yourterms-host-{version}-{ARCH}"
    out = ROOT / "apps/runner/out"
    out.mkdir(parents=True, exist_ok=True)
    # Built beside its output: in another file system pnpm would use a package store of its own there.
    with tempfile.TemporaryDirectory(dir=out) as temporary:
        work = Path(temporary)
        bundle = work / name
        node((ROOT / ".nvmrc").read_text().strip(), work, bundle / "node")
        app(bundle / "app")
        for file in BUNDLE_FILES:
            shutil.copy2(file, bundle / file.name)
        (bundle / "VERSION").write_text(f"{version}\n")
        check_no_builder_paths(bundle, [Path.home(), ROOT])
        target = out / f"{name}.tar.gz"
        with tarfile.open(target, "w:gz") as archive:
            archive.add(bundle, arcname=name, filter=as_root)
    print(f"wrote {target.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
