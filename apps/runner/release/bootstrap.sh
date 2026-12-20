#!/bin/sh
# Installs the YourTerms agent host from the newest release of its channel, or updates the one
# installed here (help/installing.md#install-it). Run as the owner, not as root:
#
#   curl -fsSL https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh | sh
#
# YOURTERMS_CHANNEL=latest (before `sh`) takes the Latest channel; Stable is the default. As the
# owner's user it checks the machine, finds the channel's release, and checks the release's signed
# list and the archive against it by the updater's rules (docs/releasing.md#the-signed-list), so
# nothing downloaded runs before it passed. Only then does it ask for sudo, to write the channel and
# run the release's own installer; it ends by printing the line that turns nightly updates on, which
# stay the owner's choice. Where a host is installed already, it hands over to the host's updater
# instead, which backs up the data and tries to go back when the new release does not start.
#
# Everything runs from main(), called on the last line, so a download cut off midway runs nothing.

say() {
	printf '%s\n' "$*"
}

stop() {
	printf 'Stopped: %s\n' "$*" >&2
	exit 1
}

# Prints the commands on its input for the person to run, indented: as written, with sudo, or
# without it when this script runs as root, where sudo may be missing.
commands() {
	if [ -n "$sudo" ]; then sed 's/^/  /'; else sed -e 's/sudo //g' -e 's/^/  /'; fi
}

# The release keys of packages/protocol/src/release-key.json, as ssh-keygen's allowed signers, each
# accepted in its own channel's namespace only. `just check` fails when they differ from that file
# (scripts/checks/bootstrap_copies.py).
signers() {
	cat <<'EOF'
yourterms-latest namespaces="yourterms-latest" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFJwien0BFDUCpLOJN4azrtYWxLoA7o3iFJb0VDFQF50 yourterms-latest
yourterms-stable namespaces="yourterms-stable" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM/Y8ii8A3LtVcfnvPsJtOqy4W4VCQWL/jo4ivNDQCLV yourterms-stable-approval
EOF
}

# Whether the commands the host and this script need are there, before anything is downloaded
# (help/installing.md, What the machine needs first): a presence check only. It names what is
# missing with the commands that install it, and installs nothing itself. Whether systemd runs,
# Docker answers and gVisor is registered the installer checks, as root, before it changes anything.
check_machine() {
	command -v systemctl >/dev/null 2>&1 || stop "the agent host runs as a systemd service, and this machine has no systemctl."
	[ -z "$sudo" ] || command -v sudo >/dev/null 2>&1 ||
		stop "this machine has no sudo. As root, install it (apt-get install sudo) and give your user the right to use it, then run this command again as your user; or run this command as root."
	missing=
	for need in curl:curl python3:python3 ssh-keygen:openssh-client sha256sum:coreutils tar:tar docker:docker.io nft:nftables ip:iproute2; do
		command -v "${need%%:*}" >/dev/null 2>&1 || missing="$missing ${need#*:}"
	done
	command -v runsc >/dev/null 2>&1 || gvisor=1
	[ -z "$missing$gvisor" ] && return
	[ -z "$gvisor" ] || missing="$missing curl gpg"
	say "Missing on this machine: what the agent host needs. Nothing was downloaded. On Ubuntu, install it with:"
	say ""
	say "sudo apt-get update && sudo apt-get install -y$missing" | commands
	# gVisor's own package source and its registration in Docker, the lines of help/installing.md's
	# machine step after its first (`just check` holds the two the same).
	[ -z "$gvisor" ] || commands <<'EOF'
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install --runtime=runsc -- --allow-suid
sudo systemctl reload docker
EOF
	say ""
	say "If Docker is installed from Docker's own packages, leave docker.io out. Then run this command again."
	exit 1
}

# Downloads $1 to $2, or stops.
get() {
	curl -fsSL -o "$2" "$1" || stop "could not download $1; nothing was installed."
}

# Installs the newest release of $channel: as the user, finds it, checks its signed list and its
# archive in a new temporary folder, and unpacks it; then, as root, writes the channel and runs the
# release's installer.
install_host() {
	channel=${channel:-stable}
	dir=$(mktemp -d) || stop "could not make a temporary folder."
	trap 'rm -rf "$dir"' EXIT
	# The one release the channel offers, as the host's updater finds it: on Stable the one GitHub
	# marks latest, on Latest the newest published, pre-releases included.
	if [ "$channel" = stable ]; then url=$api/latest; else url="$api?per_page=1"; fi
	code=$(curl -sSL -o "$dir/release.json" -w '%{http_code}' "$url") || stop "could not reach GitHub at $url; nothing was installed."
	if [ "$code" = 404 ] && [ "$channel" = stable ]; then
		say "No release is on the Stable channel yet, so there is nothing to install from it."
		say "To install the newest release, on the Latest channel, run:"
		say ""
		say "  curl -fsSL $script | YOURTERMS_CHANNEL=latest sh"
		exit 1
	fi
	[ "$code" = 200 ] || stop "GitHub answered $code at $url; nothing was installed."
	# Its tag, and each signature block of its notes, as the updater reads them (readSignedSums in
	# packages/protocol/src/release.ts), each into a file of its own.
	tag=$(python3 -I - "$dir/release.json" "$dir/notes" <<'EOF'
import json, re, sys
release = json.load(open(sys.argv[1]))
release = (release or [{}])[0] if isinstance(release, list) else release
tag = release.get("tag_name") or ""
if not re.fullmatch(r"v[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,4}", tag):
    sys.exit(1)
blocks = re.findall(r"-----BEGIN SSH SIGNATURE-----(?:(?!-----BEGIN SSH SIGNATURE-----)[\s\S])*?-----END SSH SIGNATURE-----", release.get("body") or "")
for number, block in enumerate(blocks):
    open(f"{sys.argv[2]}-{number}.sig", "w").write("\n".join(line.strip() for line in block.splitlines()) + "\n")
print(tag)
EOF
	) || stop "GitHub's answer at $url names no release; nothing was installed."
	version=${tag#v}
	name=yourterms-host-$version-linux-x64
	say "Installing the agent host $version, the newest release on the $channel channel."

	get "$downloads/$tag/SHA256SUMS" "$dir/SHA256SUMS"
	signers >"$dir/allowed_signers"
	# Stable takes only a stable key's signature from the notes; Latest that, or a latest key's in
	# SHA256SUMS.sig.
	signed=
	for block in "$dir"/notes-*.sig; do
		[ -e "$block" ] || continue
		ssh-keygen -Y verify -f "$dir/allowed_signers" -I yourterms-stable -n yourterms-stable -s "$block" <"$dir/SHA256SUMS" >/dev/null 2>&1 && signed=stable
	done
	if [ -z "$signed" ] && [ "$channel" = latest ]; then
		get "$downloads/$tag/SHA256SUMS.sig" "$dir/SHA256SUMS.sig"
		ssh-keygen -Y verify -f "$dir/allowed_signers" -I yourterms-latest -n yourterms-latest -s "$dir/SHA256SUMS.sig" <"$dir/SHA256SUMS" >/dev/null 2>&1 && signed=latest
	fi
	[ -n "$signed" ] || stop "no $channel key of YourTerms signed the list of $tag's files; nothing was installed."
	say "The list of $tag's files carries a good $signed signature."

	get "$downloads/$tag/$name.tar.gz" "$dir/$name.tar.gz"
	sum=$(sha256sum "$dir/$name.tar.gz") || stop "could not read $name.tar.gz."
	grep -qxF "${sum%% *}  $name.tar.gz" "$dir/SHA256SUMS" || stop "$name.tar.gz is not the file the signed list of $tag gives; nothing was installed."
	say "$name.tar.gz is the file the signed list gives."
	tar -xzf "$dir/$name.tar.gz" -C "$dir" || stop "could not unpack $name.tar.gz; nothing was installed."

	say "Saving the $channel channel and running its installer as root${sudo:+, with sudo}:"
	$sudo sh -c 'mkdir -p "$1" && printf "%s\n" "$2" >"$1/channel"' save "$config" "$channel" ||
		stop "the $channel channel could not be saved as root, so the installer did not run; nothing was installed."
	if ! $sudo "$dir/$name/install.sh"; then
		{
			say "Not finished: the installer stopped, and its install: line above says why. The release may already be in $installed and the agent host not started. Once you have fixed that, run"
			say "sudo $installed/current/install.sh" | commands
			say "if $installed/current exists, or this command again if it does not: on a machine with the release in place, this command hands over to the update, which installs only a newer release."
		} >&2
		exit 1
	fi
	say ""
	say "Running this command again updates the host. To have it update itself each night between 04:00 and 05:00 from the $channel channel, run:"
	say ""
	say "sudo systemctl enable --now yourterms-host-update.timer" | commands
	say ""
	say "Each night it then installs a newer release without asking, after backing up the host's data, and tries to bring back the release and the data you had if the new release does not start."
}

# Hands over to the installed host's updater, which reads the host's channel as root; only a
# channel given in YOURTERMS_CHANNEL is written first, and stays the host's channel from then on.
update_host() {
	on="its"
	[ -z "$channel" ] || on="the $channel"
	say "The agent host $(cat "$installed/current/VERSION") is installed here, so its updater takes over: if a newer release is on $on channel, it installs it without asking, after backing up the host's data, and tries to bring back the release and the data it has now if the new release does not start."
	if [ -n "$channel" ]; then
		$sudo sh -c 'printf "%s\n" "$2" >"$1/channel"' save "$config" "$channel" ||
			stop "the $channel channel could not be saved as root, so this host follows the channel it had and nothing was updated."
		say "This host follows the $channel channel from now on, also if no update follows."
	fi
	if ! $sudo "$updater" --yes; then
		say "Not finished: the update did not end with a newer release running. Its update: lines above say what happened; without any, it did not run and nothing was updated." >&2
		exit 1
	fi
}

main() {
	api=https://api.github.com/repos/yourterms/yourterms/releases
	downloads=https://github.com/yourterms/yourterms/releases/download
	script=https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh
	installed=/opt/yourterms
	config=/etc/yourterms
	updater=/usr/local/sbin/yourterms-host-update
	channel=${YOURTERMS_CHANNEL:-}
	case $channel in
	"" | latest | stable) ;;
	*) stop "YOURTERMS_CHANNEL is \"$channel\"; set it to latest or stable, or leave it out for stable." ;;
	esac
	[ "$(uname -s) $(uname -m)" = "Linux x86_64" ] || stop "the agent host runs on Linux on x64, and this machine is $(uname -s) on $(uname -m)."
	sudo=sudo
	[ "$(id -u)" != 0 ] || sudo=
	# The machine's own tools, nftables' and iproute2's included, which a user's PATH may lack.
	PATH=$PATH:/usr/sbin:/sbin
	gvisor=
	check_machine
	if [ -e "$installed/current/VERSION" ]; then update_host; else install_host; fi
}

main "$@"
