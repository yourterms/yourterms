"""Measure distinct new binary versions, including files deleted before the tip."""

import subprocess
import sys

MIB = 1024 * 1024


def push_revisions():
    for line in sys.stdin.buffer:
        _, new, _, old = line.split()
        if new.strip(b"0"):
            yield new
            if old.strip(b"0"):
                yield b"^" + old


def check(args):
    command = ["git", "rev-list", "--objects", "--no-object-names", "--filter=object:type=blob"]
    ci = len(args) == 2 and args[0] == "--ci"
    warning = "::warning::" if ci else "Warning: "
    if ci:
        objects = subprocess.check_output([*command, "HEAD", "^" + args[1]])
    else:
        revisions = list(push_revisions())
        if not revisions:
            return
        # A new branch has no old tip. Exclude the destination's known history too.
        objects = subprocess.check_output(
            [*command, "--not", f"--remotes={args[0]}", "--stdin"],
            input=b"\n".join(revisions) + b"\n",
        )
    if not objects:
        return

    total = 0
    with subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as git:
        for oid in objects.splitlines():
            git.stdin.write(oid + b"\n")
            git.stdin.flush()
            _, kind, size = git.stdout.readline().split()
            remaining = int(size)
            # Use Git's NUL heuristic and bound memory even for large videos.
            prefix = git.stdout.read(min(8000, remaining))
            if kind == b"blob" and b"\0" in prefix:
                total += remaining
                if remaining > MIB:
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
