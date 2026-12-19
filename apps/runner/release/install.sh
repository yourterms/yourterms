#!/bin/sh
# Installs this release of the YourTerms agent host, or puts it in place of the installed one,
# starts it as the service yourterms-host, checks that it answers, and prints the address the app
# connects to (docs/install.md#installing-the-agent-host).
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
# gVisor, behind the host firewall, which needs nftables.
runsc=$(docker info --format '{{json .Runtimes.runsc}}') || fail "Docker does not answer" docker-and-gvisor
[ "$runsc" != null ] || fail "Docker has no gVisor runtime runsc" docker-and-gvisor
[ -x /usr/sbin/nft ] || fail "nftables is missing, which the host firewall needs" docker-and-gvisor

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
# The host is reached over Tailscale only, since it asks for no sign-in: it listens on the
# machine's Tailscale address when the machine has one, unless a drop-in, such as one written by
# `systemctl edit`, sets the address already. That setting stays as it is.
dropins=/etc/systemd/system/yourterms-host.service.d
tailnet=$(tailscale ip -4 2>/dev/null | head -n 1)
if [ -n "$tailnet" ] && ! grep -qs YOURTERMS_HOST_INTERFACE "$dropins"/*.conf; then
    mkdir -p "$dropins"
    printf '%s\n' "# Written by install.sh: this machine's Tailscale address, where the app connects." \
        '[Unit]' 'After=tailscaled.service' '' '[Service]' "Environment=YOURTERMS_HOST_INTERFACE=$tailnet" >"$dropins/address.conf"
fi
docker build -t yourterms-agent:yourterms --label yourterms.stack=yourterms "$here/app/apps/runner/agent-image"

# Run again from its installed folder, as /opt/yourterms/current/install.sh, a release stays where
# it is, because deleting that folder first would delete the files it copies.
# Each version in a folder of its own, root's, and `current` points at the one the service runs.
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
cp "$dest/yourterms-host.service" /etc/systemd/system/yourterms-host.service
chmod 0644 /etc/systemd/system/yourterms-host.service
systemctl daemon-reload
systemctl enable yourterms-host.service
systemctl restart yourterms-host.service
# The service counts as started once Node runs; the host has started once it answers runner/status
# where the app connects: on the address its unit sets, else loopback, at the port it saved, which
# it does only after all its listeners are up.
home=/var/lib/yourterms/runner
started=no
for _ in $(seq 30); do
    address=$(systemctl show -p Environment --value yourterms-host | tr ' ' '\n' | sed -n 's/^YOURTERMS_HOST_INTERFACE=//p' | tail -n 1)
    address=${address:-127.0.0.1}:$(cat "$home/port" 2>/dev/null || true)
    if python3 -c '
import socket, sys
host, port = sys.argv[1].rsplit(":", 1)
connection = socket.create_connection((host, int(port)), timeout=5)
connection.sendall(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"runner/status\"}\n")
sys.exit(b"\"result\"" not in connection.makefile("rb").readline())' "$address" 2>/dev/null; then
        started=yes
        break
    fi
    sleep 1
done
[ "$started" = yes ] || fail "the host did not answer its startup check; journalctl -u yourterms-host says why" installing-the-agent-host
nft list table inet yourterms_agents >/dev/null ||
    fail "the host firewall's table is not loaded; sudo systemctl restart yourterms-agent-firewall loads it" host-firewall

echo
echo "The YourTerms agent host $version runs as yourterms-host.service, behind the firewall that keeps the agents' computers off this machine and its network."
echo
case $address in
127.0.0.1:*)
    echo "It answers on this machine only ($address), so the app cannot reach it from another device yet. Put this machine on Tailscale (https://tailscale.com/download), sign in, and run this installer again." ;;
*)
    echo "In the app, enter this agent host's address: $address" ;;
esac
echo
echo "Keep a copy of the vault's key, $key, apart from the data in /var/lib/yourterms and its backups, such as in your password manager (sudo cat $key shows it). Without it, the saved model keys and connections cannot be read back from a backup."
