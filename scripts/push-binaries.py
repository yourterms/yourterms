"""Measure distinct new binary versions, including files deleted before the tip."""

import subprocess
import sys

MIB = 1024 * 1024


def check(args):
    command = ["git", "rev-list", "--objects", "--no-object-names", "--filter=object:type=blob", "--stdin"]
    ci = len(args) == 2 and args[0] == "--ci"
    warning = "::warning::" if ci else "Warning: "
    if ci:
        tips, bases, remote = [b"HEAD"], [args[1].encode()], []
    else:
        tips, bases, remote = [], [], [f"--remotes={args[0]}"]
        for line in sys.stdin.buffer:
            _, new, _, old = line.split()
            if new.strip(b"0"):
                tips.append(new)
            if old.strip(b"0"):
                bases.append(old)
        if not tips:
            return

    # Limit content reads to the outgoing range, including intermediate revisions.
    revisions = tips + [b"^" + base for base in bases]
    objects = subprocess.check_output([*command, "--not", *remote], input=b"\n".join(revisions) + b"\n")
    if not objects:
        return

    total = 0
    known = None
    small = {}
    with subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as git:
        for oid in objects.splitlines():
            git.stdin.write(oid + b"\n")
            git.stdin.flush()
            _, kind, size = git.stdout.readline().split()
            remaining = int(size)
            # Use Git's NUL heuristic and bound memory even for large videos.
            prefix = git.stdout.read(min(8000, remaining))
            if kind == b"blob" and b"\0" in prefix:
                # A range walk can include a restored file absent from the base tree.
                # Only check old object IDs when a warning or rejection is possible.
                if known is None and (remaining > MIB or total + remaining > 5 * MIB):
                    history = subprocess.check_output([*command, *remote], input=b"\n".join(bases))
                    known = set(history.splitlines())
                    total = sum(size for key, size in small.items() if key not in known)
                if known is None:
                    small[oid] = remaining
                if known is None or oid not in known:
                    total += remaining
                if remaining > MIB and oid not in known:
                    print(f"{warning}Binary {oid[:12].decode()} is {remaining:,} bytes (over 1 MiB). "
                          "Explain its size in the pull request.")
                if total > 10 * MIB:
                    print("Over 10 MiB of new binary files. Keep experiments in .local/, optimize "
                          "final assets and squash unpublished drafts.")
                    return 3
            remaining -= len(prefix)
            while remaining:
                chunk = git.stdout.read(min(remaining, 65536))
                if not chunk:
                    raise EOFError
                remaining -= len(chunk)
            if git.stdout.read(1) != b"\n":
                raise EOFError
    if total > 5 * MIB:
        print(f"{warning}Over 5 MiB of new binary files ({total:,} bytes). Check for unnecessary versions.")


if __name__ == "__main__":
    sys.exit(check(sys.argv[1:]))
