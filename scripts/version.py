#!/usr/bin/env python3
"""The release version, `YYYY.M.N`, which the host and the apps share (docs/releasing.md#versions).

  python3 scripts/version.py next             print the next release's version
  python3 scripts/version.py stamp <version>  write a version into every app's package.json

`next` reads the `v*` tags of this clone, so fetch them first (`git fetch --tags`): N is one more
than the highest N tagged in the current month (UTC), starting at 1.

`stamp` runs in a release build, before anything is built. It sets `version` in each
`apps/*/package.json`, which is where each artifact reads its version; a checkout keeps 0.0.0
there.
"""

import datetime
import json
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
# release.py also runs as one file, so it holds the definition.
from release import VERSION

ROOT = Path(__file__).resolve().parent.parent


def next_version(tags: list[str], today: datetime.date) -> str:
    month = f"{today.year}.{today.month}"
    tagged = [int(m[1]) for tag in tags if (m := re.fullmatch(rf"v{re.escape(month)}\.([1-9][0-9]*)", tag))]
    return f"{month}.{max(tagged, default=0) + 1}"


def stamp(root: Path, version: str) -> list[Path]:
    if not VERSION.fullmatch(version):
        raise ValueError(f"{version!r} is not a release version (YYYY.M.N, such as 2027.1.3)")
    stamped = sorted(root.glob("apps/*/package.json"))
    for path in stamped:
        package = json.loads(path.read_text(encoding="utf-8"))
        package["version"] = version
        path.write_text(json.dumps(package, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return stamped


def main(argv: list[str]) -> int:
    if argv[1:2] == ["next"] and len(argv) == 2:
        tags = subprocess.run(
            ["git", "tag", "--list", "v*"], cwd=ROOT, check=True, capture_output=True, text=True
        ).stdout.split("\n")
        print(next_version(tags, datetime.datetime.now(datetime.timezone.utc).date()))
        return 0
    if argv[1:2] == ["stamp"] and len(argv) == 3:
        try:
            for path in stamp(ROOT, argv[2]):
                print(f"{path.relative_to(ROOT)}: {argv[2]}")
        except ValueError as err:
            print(f"version.py: {err}", file=sys.stderr)
            return 1
        return 0
    print("usage: version.py next | version.py stamp <version>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
