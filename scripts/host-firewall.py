#!/usr/bin/env python3
"""Keep the agents' computers off the host, the local network and the tailnet (docs/install.md).

  sudo python3 scripts/host-firewall.py apply    install the rules and load them now and at every boot
  sudo python3 scripts/host-firewall.py remove   unload the rules and delete what apply installed
  python3 scripts/host-firewall.py status        whether they are installed and loaded (sudo also lists them)

The rules are one nftables table of their own, so Docker (iptables over nf_tables) and ufw keep
theirs. Its chain sits on prerouting at raw priority, before Docker's and ufw's rules and before
Docker's port forwarding, and drops what an agent bridge sends to any address of the host, to
private, link-local and tailnet ranges, and all of its IPv6 (agent networks have none).
A systemd unit loads the table before Docker starts, at every boot.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

# Every agent bridge is named with this prefix (BRIDGE_PREFIX in apps/runner/src/computer.ts).
BRIDGES = "ytb-*"
TABLE = "inet yourterms_agents"
RULES = Path("/etc/yourterms/agent-firewall.nft")
UNIT_NAME = "yourterms-agent-firewall.service"
UNIT = Path("/etc/systemd/system") / UNIT_NAME

RULESET = f"""\
# Installed by scripts/host-firewall.py; it replaces this table each time it loads.
table {TABLE}
delete table {TABLE}
table {TABLE} {{
	chain prerouting {{
		type filter hook prerouting priority raw; policy accept;
		iifname "{BRIDGES}" meta nfproto ipv6 drop
		iifname "{BRIDGES}" fib daddr type {{ local, broadcast, multicast }} drop
		iifname "{BRIDGES}" ip daddr {{ 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 }} drop
	}}
}}
"""

UNIT_FILE = f"""\
# Installed by scripts/host-firewall.py.
[Unit]
Description=Keep YourTerms agent computers off the host and private networks
Before=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f {RULES}
ExecStop=/usr/sbin/nft delete table {TABLE}

[Install]
WantedBy=multi-user.target
"""


def run(*args: str) -> None:
    print("+", " ".join(args))
    subprocess.run(args, check=True)


def apply() -> None:
    # Root's and readable by all, whatever umask sudo passed on: under 077 the installed host could
    # not reach its vault key in the same folder, and under 000 anyone could change the rules.
    os.umask(0o022)
    RULES.parent.mkdir(parents=True, exist_ok=True)
    os.chown(RULES.parent, 0, 0)
    RULES.parent.chmod(0o755)
    for path, text in ((RULES, RULESET), (UNIT, UNIT_FILE)):
        path.write_text(text)
        # An existing file keeps its mode through write_text.
        path.chmod(0o644)
        print(f"wrote {path}")
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", UNIT_NAME)
    run("systemctl", "restart", UNIT_NAME)


def remove() -> None:
    if UNIT.exists():
        run("systemctl", "disable", "--now", UNIT_NAME)
    for path in (UNIT, RULES):
        if path.exists():
            path.unlink()
            print(f"deleted {path}")
    run("systemctl", "daemon-reload")


def status() -> None:
    for path in (RULES, UNIT):
        print(f"{path}: {'present' if path.exists() else 'absent'}")
    for check in ("is-enabled", "is-active"):
        result = subprocess.run(["systemctl", check, UNIT_NAME], capture_output=True, text=True)
        print(f"{UNIT_NAME} {check}: {result.stdout.strip() or result.stderr.strip()}")
    if os.geteuid() != 0:
        print("run with sudo to list the loaded rules")
        return
    result = subprocess.run(["nft", "list", "table", *TABLE.split()], capture_output=True, text=True)
    print(result.stdout.strip() or f"table {TABLE}: not loaded")


def main() -> int:
    commands = {"apply": apply, "remove": remove, "status": status}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    if sys.argv[1] != "status" and os.geteuid() != 0:
        print(f"{sys.argv[1]} changes the host's firewall: run it with sudo", file=sys.stderr)
        return 2
    commands[sys.argv[1]]()
    return 0


if __name__ == "__main__":
    sys.exit(main())
