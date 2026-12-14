#!/usr/bin/env python3
"""Secret values for commands, without anyone seeing them: `just secret check|exec`.

Secret <name> is the file `$YOURTERMS_HOME/secrets/<name>` (default `~/.yourterms`), outside every
checkout. Names use lowercase letters, digits, `-` and `_`, with `/` between a scope and a name. The
value is the file's content without one trailing line break.

check [NAME ...]                       says whether each secret exists and is non-empty; without
                                       names, lists every secret. Never prints a value. Exit 1 if
                                       a named secret is missing or empty.
exec --env VAR=NAME [...] -- COMMAND   runs COMMAND with each value only in its variable VAR.
                                       Prints, logs and writes no value.

Exit codes: 0 ok, 1 a named secret missing or empty, 2 usage error or a secret exec cannot use.
"""

import argparse
import os
import re
import sys
from pathlib import Path

NAME = re.compile(r"^[a-z0-9_-]+(/[a-z0-9_-]+)*$")
ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def secrets_dir() -> Path:
    return Path(os.environ.get("YOURTERMS_HOME") or "~/.yourterms").expanduser() / "secrets"


def shown_dir() -> str:
    """The folder as written in the docs, so output never holds a home path."""
    return "$YOURTERMS_HOME/secrets" if os.environ.get("YOURTERMS_HOME") else "~/.yourterms/secrets"


def fail(message: str) -> None:
    print(f"secret: {message}", file=sys.stderr)
    sys.exit(2)


def require_name(name: str) -> Path:
    if not NAME.match(name):
        fail(f"{name!r} is not a secret name: lowercase letters, digits, '-', '_', and '/' between parts")
    return secrets_dir() / name


def state(path: Path) -> str:
    """'ok', 'empty' or 'missing'. Reads at most three bytes: only a line break can be stripped."""
    if not path.is_file():
        return "missing"
    with path.open("rb") as handle:
        head = handle.read(3)
    return "ok" if len(head) == 3 or head.removesuffix(b"\n").removesuffix(b"\r") else "empty"


def cmd_check(names: list[str]) -> int:
    if names:
        found = [(name, state(require_name(name))) for name in names]
    else:
        base = secrets_dir()
        files = sorted(p.relative_to(base).as_posix() for p in base.rglob("*") if p.is_file()) if base.is_dir() else []
        files = [name for name in files if NAME.match(name)]  # not editor or OS files such as .DS_Store
        if not files:
            print(f"no secrets in {shown_dir()}")
        found = [(name, state(base / name)) for name in files]
    for name, result in found:
        print(f"{name}\t{result}")
    return 1 if names and any(result != "ok" for _, result in found) else 0


def cmd_exec(pairs: list[str], command: list[str]) -> int:
    command = command[1:] if command[:1] == ["--"] else command
    if not pairs:
        fail("give at least one --env VAR=NAME")
    if not command:
        fail("no command given after --")
    env = dict(os.environ)
    for pair in pairs:
        var, _, name = pair.partition("=")
        if not ENV_NAME.match(var):
            fail(f"--env needs VAR=NAME; {var!r} is not a variable name")
        path = require_name(name)
        if state(path) != "ok":
            fail(f"secret {name} is {state(path)} in {shown_dir()} (see tools/secret/README.md)")
        value = path.read_bytes().removesuffix(b"\n").removesuffix(b"\r")
        env[var] = value.decode("utf-8", errors="surrogateescape")
    try:
        os.execvpe(command[0], command, env)
    except OSError as err:
        fail(f"cannot run {command[0]}: {err.strerror}")
    return 2


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command_name", required=True)
    check = sub.add_parser("check", help="whether secrets exist and are non-empty; never values")
    check.add_argument("names", nargs="*")
    run = sub.add_parser("exec", help="run a command with secret values only in its environment")
    run.add_argument("--env", action="append", default=[], metavar="VAR=NAME")
    run.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.command_name == "check":
        return cmd_check(args.names)
    return cmd_exec(args.env, args.command)


if __name__ == "__main__":
    sys.exit(main())
