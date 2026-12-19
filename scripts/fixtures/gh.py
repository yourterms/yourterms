"""A stand-in for the GitHub CLI in the release gate's tests (test_release.py): a small GitHub held in
a JSON state file, answering the calls release.py makes as GitHub does, filters included.

  python3 gh.py <state.json> <gh arguments...>

The state holds refs (each a list of answers, used in turn, the last one repeating), tag objects,
workflow runs, artifacts, file contents at commits, releases, and faults: answers that replace a
call's, by a substring of its arguments and which matching call it is. Every call is logged in the
state, so a test can see what was asked and what was published.
"""

import hashlib
import json
import shutil
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

state_path = Path(sys.argv[1])
args = sys.argv[2:]
state = json.loads(state_path.read_text())
joined = " ".join(args)
state.setdefault("calls", []).append(joined)


def finish(out: object = None, code: int = 0, raw: bool = False) -> None:
    state_path.write_text(json.dumps(state))
    if out is not None:
        print(out if raw else json.dumps(out))
    sys.exit(code)


for fault in state.get("faults", []):
    if fault["match"] in joined:
        fault["seen"] = fault.get("seen", 0) + 1
        if fault.get("call") in (None, fault["seen"] - 1):
            finish(fault.get("out", ""), fault.get("code", 0), raw=True)

if args[:2] == ["run", "download"]:
    source = state["artifacts"].get(f"{args[2]}:{args[args.index('--name') + 1]}")
    if source is None:
        finish("no such artifact", 1, raw=True)
    shutil.copytree(source, args[args.index("--dir") + 1], dirs_exist_ok=True)
    finish()

if args[:3] == ["workflow", "run", "publish.yml"]:
    fields = dict(args[i + 1].split("=", 1) for i, arg in enumerate(args) if arg == "-f")
    state.setdefault("dispatches", []).append(fields)
    finish(state.get("dispatch_output", "https://github.com/example/yourterms/actions/runs/50"), raw=True)

assert args[0] == "api", joined
method = args[args.index("-X") + 1] if "-X" in args else "GET"
fields = {args[i + 1].split("=", 1)[0]: args[i + 1].split("=", 1)[1] for i, arg in enumerate(args) if arg in ("-f", "-F")}
url = next(arg for arg in args[1:] if arg.startswith(("repos/", "https://")))
path, query = urlsplit(url).path.lstrip("/"), {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
parts = path.split("/")


def counted(key: str, answers: list) -> object:
    seen = state.setdefault("seen", {})
    seen[key] = seen.get(key, 0) + 1
    return answers[min(seen[key], len(answers)) - 1]


if parts[3:6] == ["git", "ref", "tags"]:
    answers = state["refs"].get(parts[6])
    if answers is None:
        finish("HTTP 404: Not Found", 1, raw=True)
    finish({"object": counted(f"ref:{parts[6]}", answers)})
if parts[3:5] == ["git", "tags"]:
    finish(state["tags"].get(parts[5]) or {"message": "Not Found"}, 0 if parts[5] in state["tags"] else 1)
if parts[3:5] == ["actions", "workflows"]:
    # GitHub's own filters for a workflow's runs.
    runs = [
        run
        for run in state["runs"]
        if run["path"] == f".github/workflows/{parts[5]}"
        and all(
            run[field] == query[name]
            for name, field in [("event", "event"), ("branch", "head_branch"), ("head_sha", "head_sha"), ("status", "conclusion")]
            if name in query
        )
    ]
    page = {"total_count": len(runs), "workflow_runs": runs}
    finish([page] if "--slurp" in args else page)
if parts[3:5] == ["actions", "runs"]:
    run = next((run for run in state["runs"] if str(run["id"]) == parts[5]), None)
    finish(run or "HTTP 404: Not Found", 0 if run else 1, raw=run is None)
if parts[3] == "contents":
    content = state["contents"].get(f"{query.get('ref')}:{'/'.join(parts[4:])}")
    finish(content if content is not None else "HTTP 404: Not Found", 0 if content is not None else 1, raw=True)
if parts[3] == "releases" and method == "POST" and len(parts) == 4:
    release = {"id": 7, "draft": fields["draft"] == "true", "assets": [], **fields}
    state.setdefault("releases", {})["7"] = release
    finish(release)
if url.startswith("https://uploads.github.com/"):
    release = state["releases"][parts[4]]
    data = Path(args[args.index("--input") + 1]).read_bytes()
    digest = state.get("digest_override", {}).get(query["name"], "sha256:" + hashlib.sha256(data).hexdigest())
    release["assets"].append({"name": query["name"], "digest": digest})
    finish({"name": query["name"]})
if parts[3] == "releases" and len(parts) == 5:
    release = state.get("releases", {}).get(parts[4])
    if release is None:
        finish("HTTP 404: Not Found", 1, raw=True)
    if method == "PATCH":
        release["draft"] = fields["draft"] == "true"
    finish(release)
finish(f"no route for: {joined}", 1, raw=True)
