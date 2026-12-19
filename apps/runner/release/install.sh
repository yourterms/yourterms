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
# One install at a time: two at once could each make a vault key, or one delete the release folder
# the other is copying.
exec 9>/run/lock/yourterms-install
flock 9
# What it makes is readable by the service and writable by root only, whatever umask sudo passes on.
umask 022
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
# The vault's key, outside the data folder, so a copy or backup of /var/lib/yourterms never holds
# it: made once and never replaced, because the vault opens only with the key it was made with. The
# host only reads it (YOURTERMS_VAULT_KEY_FILE); /etc/yourterms holds the host firewall's rules too.
key=/etc/yourterms/vault.key
mkdir -p /etc/yourterms
chown root:root /etc/yourterms
chmod 0755 /etc/yourterms
if [ ! -e "$key" ]; then
    [ ! -e /var/lib/yourterms/runner/vault.db ] ||
        fail "/var/lib/yourterms/runner/vault.db exists but $key does not: put back the key it was made with" when-the-host-refuses-the-vault
    new=$(mktemp "$key.XXXXXX")
    python3 -c 'import base64, os; print(base64.b64encode(os.urandom(32)).decode())' >"$new"
    # Synced, then linked into place, which fails rather than replace a key already there, so a
    # power loss leaves the whole key or none and a key the host may have opened its vault with stays.
    sync "$new"
    ln "$new" "$key" || [ -e "$key" ]
    rm "$new"
    sync /etc/yourterms
fi
# Set on every run, so a key put back by hand, such as with a plain copy, is the host's to read.
chown root:yourterms "$key"
chmod 0640 "$key"
docker build -t yourterms-agent:yourterms --label yourterms.stack=yourterms "$here/app/apps/runner/agent-image"

# Each version in a folder of its own, root's, and `current` points at the one the service runs.
# An update that goes back runs the previous version's installer from that folder, which it keeps.
dest=/opt/yourterms/$version
if [ ! "$here" -ef "$dest" ]; then
    rm -rf "$dest"
    mkdir -p /opt/yourterms
    cp -R "$here" "$dest"
fi
chown root:root /opt/yourterms
chmod 0755 /opt/yourterms
# The release keeps the modes of the umask it was unpacked under; the service must read all of it.
chmod -R u=rwX,go=rX "$dest"
ln -sfn "$dest" /opt/yourterms/current
for unit in yourterms-host.service yourterms-host-update.service yourterms-host-update.timer; do
    cp "$dest/$unit" "/etc/systemd/system/$unit"
    chmod 0644 "/etc/systemd/system/$unit"
done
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
[ "$started" = yes ] || fail "the host did not answer its startup check; journalctl -u yourterms-host says why" installing-the-agent-host
echo "install: the YourTerms agent host $version runs as yourterms-host.service; its address: journalctl -u yourterms-host"
