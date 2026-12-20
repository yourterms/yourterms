"""Runs inside the agent's computer, from /, for one folder_rules call.

Open only the paths to the work. Keep each directory open so a concurrent
rename or symlink swap cannot redirect a read. The process owns the handles.
"""

import json
import os
from pathlib import PurePosixPath
import stat
import subprocess
import sys

NAMES = ("AGENTS.md", "CLAUDE.md")


def git(*args):
    # Read local objects only. No checkout, filters, hooks, user configuration
    # or partial clone fetching (which could run a remote helper).
    return subprocess.check_output(
        ["git", "--git-dir=.git", "--work-tree=.", "--no-pager", "--literal-pathspecs",
         "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args],
        env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
             "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_NO_REPLACE_OBJECTS": "1"},
        stderr=subprocess.DEVNULL,
    )


def committed(commit, parent, budget):
    paths = [str(parent / name) for name in NAMES]
    entries = git("ls-tree", "-lz", commit, "--", *paths)
    if not entries:
        return None
    # Git sorts these two names in our preference order.
    fields, path = entries.split(b"\0", 1)[0].split(b"\t", 1)
    mode, kind, oid, size = fields.split()
    if mode not in (b"100644", b"100755") or kind != b"blob":
        raise ValueError("A rules file in the base revision is a link or other non-regular file.")
    return path.decode(), git("cat-file", "blob", oid) if int(size) <= budget else None


def live(fd, parent, budget):
    for name in NAMES:
        try:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            continue
        path = str(parent / name)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"{path} is a link or other non-regular file.")
        if info.st_size > budget:
            return path, None
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(name, flags, dir_fd=fd), "rb") as file:
            return path, file.read(budget + 1)


def locate(folder, relative, base):
    directory = PurePosixPath(relative)
    target = folder / directory
    if directory.is_absolute() or ".." in target.parts or len(target.parts) > 33:
        raise ValueError("Use a relative directory within the folder, no .. and at most 32 levels.")
    # A nested worktree can start below the assigned folder. Walk as far as
    # it exists, even for a review of a directory since deleted or replaced.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    handles = [os.open(".", flags)]
    for part in target.parts[1:]:
        try:
            handles.append(os.open(part, flags, dir_fd=handles[-1]))
        except FileNotFoundError:
            if not base and len(handles) < len(folder.parts):
                raise
            break
        except NotADirectoryError:
            if not base:
                raise
            break
    root = len(folder.parts) - 1
    for depth in reversed(range(len(handles))):
        try:
            marker = os.stat(".git", dir_fd=handles[depth], follow_symlinks=False)
        except FileNotFoundError:
            continue
        if not (stat.S_ISDIR(marker.st_mode) or stat.S_ISREG(marker.st_mode)):
            raise ValueError("The .git marker is neither a directory nor a regular file.")
        root = depth
        break
    else:
        if base:
            raise ValueError("No Git repository found for this base revision.")

    return target, PurePosixPath(*target.parts[:root + 1]), handles[root:]


def read(request, budget):
    folder = PurePosixPath("/workspace") / request["folder"]
    base = request.get("base")
    root = None
    directories = []
    parents = {}
    for relative in request.get("directories", ["."]):
        target, start, handles = locate(folder, relative, base)
        if root is not None and root != start:
            raise ValueError("These directories have different roots. Call folder_rules separately for each root.")
        root = start
        directories.append(str(target))
        # Visit common ancestors once, in request order. Only a Git review can
        # reach a directory that no longer has a handle in the live tree.
        parts = target.relative_to(root).parts
        for depth in range(len(parts) + 1 if base else len(handles)):
            parent = PurePosixPath(*parts[:depth])
            parents.setdefault(parent, handles[depth] if depth < len(handles) else None)

    rules = []
    result = {"root": str(root), "directories": directories, "rules": rules}
    if base:
        os.fchdir(parents[PurePosixPath(".")])
        # A prefix lets Git validate short names and hashes without parsing options.
        git("check-ref-format", "refs/" + base)
        commit = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").decode().strip()
        result["base"] = commit
    for parent, handle in parents.items():
        entry = committed(commit, parent, budget) if base else live(handle, parent, budget)
        if entry is None:
            continue
        path, data = entry
        if data is None or len(data) > budget:
            rules.append({"file": path, "omitted": "Too large. Read separately at the same revision."})
        elif b"\0" in data:
            raise ValueError(f"{path} is not text.")
        else:
            rules.append({"file": path, "text": data.decode("utf-8-sig")})
            budget -= len(data)
    return result


try:
    print(json.dumps(read(json.loads(sys.argv[1]), int(sys.argv[2])), ensure_ascii=False))
except subprocess.CalledProcessError:
    sys.exit("Cannot read the base revision locally. Check the revision and the available Git objects.")
except (OSError, ValueError) as error:
    sys.exit(str(error))
