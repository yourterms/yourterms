#!/usr/bin/env python3
"""Check that generated harness files and the root AGENTS.md index are current (agents_pairs.py checks the shims)."""

import os
import subprocess
import sys
from pathlib import Path

SYNC = Path(__file__).resolve().parents[1] / "sync-agents.py"
# CI checkouts never ran `just sync`, so the ignored harness folders are absent there.
flags = ["--check", "--tracked-only"] if os.environ.get("CI") else ["--check"]
sys.exit(subprocess.run([sys.executable, str(SYNC), *flags]).returncode)
