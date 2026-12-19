#!/bin/sh
# Installs this release of the YourTerms agent host, or puts it in place of the installed one, and
# starts it as the service yourterms-host (docs/install.md#installing-the-agent-host).
# Run it as root from the unpacked release: sudo ./install.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
version=$(cat "$here/VERSION")
fail() {
    echo "install: $1 (docs/install.md#$2)" >&2
    exit 1
}

[ "$(id -u)" = 0 ] || fail "run it as root, with sudo" installing-the-agent-host
command -v systemctl >/dev/null || fail "the host runs as a systemd service, and this machine has no systemd" installing-the-agent-host
# The same machine steps a development host needs: the agents' computers run in Docker under
# gVisor, behind the host firewall, which needs nftables, on networks from an address pool.
runsc=$(docker info --format '{{json .Runtimes.runsc}}') || fail "Docker does not answer" docker-and-gvisor
[ "$runsc" != null ] || fail "Docker has no gVisor runtime runsc" docker-and-gvisor
[ -x /usr/sbin/nft ] || fail "nftables is missing, which the host firewall needs" docker-and-gvisor
[ "$(docker info --format '{{json .DefaultAddressPools}}')" != null ] ||
    fail "Docker has its default address pools, which hold about 30 agents' networks; configure a pool first" address-pools

# Applied only when its table is not loaded: reapplying restarts the unit, which drops the table
# before it loads it again, and a development host on the machine may have agents running behind it.
nft list table inet yourterms_agents >/dev/null 2>&1 || python3 "$here/host-firewall.py" apply
# The host's own user, without a login, whose home holds the host's data.
id yourterms >/dev/null 2>&1 ||
    useradd --system --user-group --home-dir /var/lib/yourterms --no-create-home --shell /usr/sbin/nologin yourterms
docker build -t yourterms-agent:yourterms --label yourterms.stack=yourterms "$here/app/apps/runner/agent-image"

# Each version in a folder of its own, root's, and `current` points at the one the service runs.
# An update that goes back runs the previous version's installer from that folder.
dest=/opt/yourterms/$version
if [ "$here" != "$dest" ]; then
    rm -rf "$dest"
    mkdir -p /opt/yourterms
    cp -R "$here" "$dest"
fi
ln -sfn "$dest" /opt/yourterms/current
cp "$dest/yourterms-host.service" "$dest/yourterms-host-update.service" "$dest/yourterms-host-update.timer" /etc/systemd/system/
ln -sfn /opt/yourterms/current/app/apps/runner/src/update.ts /usr/local/sbin/yourterms-host-update
systemctl daemon-reload
systemctl enable yourterms-host.service
systemctl restart yourterms-host.service
# The service counts as started once Node runs; the host has started once it answers runner/status,
# which it does only after all its listeners are up.
started=no
for _ in $(seq 30); do
    if python3 -c '
import socket, sys
connection = socket.socket(socket.AF_UNIX)
connection.settimeout(5)
connection.connect(sys.argv[1])
connection.sendall(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"runner/status\"}\n")
sys.exit(b"\"result\"" not in connection.makefile("rb").readline())' /var/lib/yourterms/runner/runner.sock 2>/dev/null; then
        started=yes
        break
    fi
    sleep 1
done
[ "$started" = yes ] || fail "the host did not start within 30 seconds; journalctl -u yourterms-host says why" installing-the-agent-host
echo "install: the YourTerms agent host $version runs as yourterms-host.service; its address: journalctl -u yourterms-host"
