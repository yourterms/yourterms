#!/usr/bin/env python3
"""Check that the runner's fixed prefix stays within its budget, so a list that grows with the
member's setup cannot grow every request unseen.

The prefix is what starts every request on the agent host: the longest system text, of any language part, and the host's tool
definitions as sent, in characters, as apps/runner/scripts/prefix-size.ts measures them. The budget
makes growth a choice: raise it only after discussing it with the founder, and say why in the
pull request and the prompt's release entry (apps/runner/prompts/README.md, "Changing the
prompt"). A pass says nothing about what an agent's memory, skills or connectors add.
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = "apps/runner/scripts/prefix-size.ts"
BUDGET = 27_500  # characters, with room for the connector bridge's one tool

measured = subprocess.run(["node", SCRIPT], cwd=ROOT, capture_output=True, text=True)
if measured.returncode != 0:
    last = (measured.stderr.strip().splitlines() or ["no output"])[-1]
    print(f"{SCRIPT}:1: could not measure the prefix: {last}")
    sys.exit(1)
sizes = json.loads(measured.stdout)
total = sizes["system"] + sizes["tools"]
if total > BUDGET:
    print(
        f"{SCRIPT}:1: the runner's prefix is {total:,} characters (system text {sizes['system']:,}, tools "
        f"{sizes['tools']:,}), over its budget of {BUDGET:,}: make the change smaller, or agree a new budget "
        "with the founder"
    )
    sys.exit(1)
print(f"prefix {total:,} of {BUDGET:,} characters (system text {sizes['system']:,}, tools {sizes['tools']:,})")
