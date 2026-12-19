# Install

What a machine needs to work in this repository, how to set up a clone, how to install and update the agent host from a release, and how to change a tool's version. Supported systems are macOS, Linux and Windows, where `just` runs in Git Bash ([Windows](#windows)). The agent host and its commands (`just up`, `just down`) need Linux; a laptop runs the desktop app against the host on the Linux machine ([a laptop on the agent host](#a-laptop-on-the-agent-host)).

## Tools

Node.js, pnpm and Rust have one version each, pinned in their standard files, so every machine and CI run the same one; once installed, they follow their pin. `just` and cargo-deny are pinned for CI only, and git, Python and `gh` need only the minimum in the table.

| Tool | Version | Install |
|---|---|---|
| git | any recent | your system's package manager; on Windows, [Git for Windows](https://gitforwindows.org), which brings Git Bash |
| Python 3 | 3.12 or later (CI runs 3.12) | your system's, or Homebrew's on macOS, whose own is older; on Windows the [python.org installer](https://www.python.org/downloads/windows/) with "Add python.exe to PATH". Repository scripts use the standard library only |
| just | pinned in `tool:` of the install steps in `.github/workflows/` | `brew install just`, `winget install Casey.Just`, or `cargo install just --locked --version <that version>` |
| Node.js | pinned in `.nvmrc` | a version manager that reads `.nvmrc`, such as `nvm install` or `fnm install` in the repository (fnm also runs on Windows) |
| pnpm | pinned in `packageManager` in `package.json` | `npm install -g pnpm`; inside the repository pnpm switches itself to the pinned version |
| Rust, with rustfmt and clippy | pinned in `rust-toolchain.toml` | rustup from [rustup.rs](https://rustup.rs); the first `cargo` command in the repository installs the pinned toolchain |
| cargo-deny | pinned in `tool:` of the install step in `.github/workflows/ci.yml` | `cargo install cargo-deny --locked --version <that version>`; needed only for the [Rust checks](code-style.md#rust) |
| NSIS (`makensis`) | Ubuntu's | `sudo apt install nsis`; only building the [Windows installer](releasing.md#the-windows-app) (`just desktop-installer`, on Linux) needs it |
| GitHub CLI (`gh`) | any recent | your system's package manager or [its releases](https://github.com/cli/cli/releases) |
| GnuPG (`gpg`, `gpgv`) | any recent | Ubuntu ships it; elsewhere your system's package manager. [Docker and gVisor](#docker-and-gvisor) installs `gpg` and uses it for gVisor's signing key; building the [host release](releasing.md#the-host) (`just host-release`) checks Node.js's signature with `gpgv`; that build's tests make their keys with `gpg` and are skipped unless both are there |
| OpenSSH's `ssh-keygen` | any recent | comes with Linux, macOS and Git for Windows; `just test` uses it to check a release's [signed list](releasing.md#the-signed-list) with throwaway keys, and [the founder's signing command](releasing.md#making-a-release) signs with it |

Node.js follows the Node.js line that the current stable Electron bundles, so the tools and the desktop app run on the same Node.js.

The agent harnesses (Claude Code, Codex, opencode) are yours: install and update them however you like.

## Per-machine folder

Settings and secrets for this machine live in `~/.yourterms`, outside every checkout and shared by all of them; set `YOURTERMS_HOME` to use another folder ([layout](layout.md#per-machine-folder)). Create it once per machine, readable only by you:

```sh
h="${YOURTERMS_HOME:-$HOME/.yourterms}"
mkdir -p "$h/config" "$h/secrets" && chmod 700 "$h" "$h/config" "$h/secrets"
```

- `config/personal-terms.txt` (optional): your own identifiers, one per line (name, usernames, machine names); `just check` then fails when a repository file contains one, without printing it. Without the file the check is skipped, as in CI.
- `config/AGENTS.local.md` (optional): your own notes for agents, such as a wrapper to run in place of a harness; which harness loads it how is in [personal notes](harness-compatibility.md#personal-notes).
- `secrets/`: one file per secret, written by you by hand ([tools/secret](../tools/secret/README.md)).

## Each clone

From the repository root, once per clone or worktree:

```sh
just setup                        # git hooks, the generated agent files, then the TypeScript tools as locked
just check && just test           # the checks and tests CI runs on every pull request
```

The desktop app's end-to-end flows run with `just e2e` ([tiers](testing.md#tiers-and-time-limits)); on Linux they need the one-time [Linux steps](#linux) first, and on macOS nothing more.

CI also scans the git history with Betterleaks ([the workflow](../.github/workflows/ci.yml)).

Run `pnpm install --frozen-lockfile` again after a pull that changes `pnpm-lock.yaml`.

In Codex, trust the project's hooks once per clone with `/hooks`, so it loads your notes; every worktree of the clone reuses that trust ([hook trust](harness-compatibility.md#why-it-is-set-up-this-way)).

Signing in is the developer's own step, because each sign-in is interactive and binds the machine to their account: `gh auth login` for GitHub and `codex login` for Codex. Agents never run them.

## Desktop app

`just desktop` starts the app in `apps/desktop` ([how it is built](../apps/desktop/README.md)) on this worktree's agent host after `just up`, else on the host address the app saved; it needs no model key, because the key stays with the host. `just desktop-debug` packages a debug build and starts it ([the debug build](../apps/desktop/README.md#the-debug-build)). macOS and Windows need nothing more; what Linux needs depends on the host ([Linux](#linux)).

**The first build needs the network.** pnpm installs no Electron binary, because install scripts stay blocked. The first command in a clone that runs or packages the app (`just desktop`, `just desktop-debug` or `just e2e`) downloads Electron's release for the pinned version (about 100 MB) into Electron's download cache (`~/.cache/electron` on Linux, `~/Library/Caches/electron` on macOS) and unpacks it into `node_modules`; a clone on a machine whose cache already holds that version only unpacks it. After that, `just e2e` runs offline.

### Linux

Two one-time steps depend on the host, and each is needed only where its condition holds.

**A host that restricts unprivileged user namespaces** needs an AppArmor profile for Electron, because Electron's sandbox needs those namespaces. Ubuntu introduced the restriction in 23.10, off by default, and turns it on by default from 24.04 ([24.04 release notes](https://discourse.ubuntu.com/t/ubuntu-24-04-lts-noble-numbat-release-notes/39890)); `sysctl kernel.apparmor_restrict_unprivileged_userns` prints `= 1` where it is on. There, without a profile, the app aborts with "The SUID sandbox helper binary was found, but is not configured correctly". Once per such machine, you add a profile for the Electron binaries pnpm installs (it needs `sudo`):

```sh
sudo tee /etc/apparmor.d/yourterms-electron >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile yourterms-electron /**/node_modules/.pnpm/electron@*/node_modules/electron/dist/electron flags=(unconfined) {
  userns,
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/yourterms-electron
```

The profile covers the Electron binary that `just desktop` and the tests run. On such a host a packaged binary in `apps/desktop/out/`, such as the debug build of `just desktop-debug`, is another path, so it aborts the same way unless a profile of its own names it; add that one the same way, if packaged builds are to run on the machine:

```sh
sudo tee /etc/apparmor.d/yourterms-desktop-out >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile yourterms-desktop-out "/**/apps/desktop/out/YourTerms*-linux-*/YourTerms*" flags=(unconfined) {
  userns,
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/yourterms-desktop-out
```

A host without the restriction needs neither profile.

Do not start the app with `--no-sandbox` instead, because that turns off the renderer sandbox the app's security rests on.

**Linux** needs Xvfb, because the end-to-end flows (`just e2e`) open each app on a virtual screen of its own, with or without a display; install it once per machine with `sudo apt install -y xvfb`. macOS needs nothing for this.

### Trying the app over VNC

On a machine without a display, such as a server reached over SSH, `just desktop-vnc` opens the app on a virtual screen that a VNC viewer on another device shows. It needs TigerVNC's server once per machine (`sudo apt install -y tigervnc-standalone-server`) and `YOURTERMS_VNC_INTERFACE` set to the address it may listen on. The screen is display `:1`, port 5901, shared by every worktree on the machine: an app started from a second worktree opens on the same screen.

The server asks for no password, so the address is the lock: use one that only your own devices reach, such as the machine's address on a private network like a tailnet, never a public or shared one. macOS's built-in Screen Sharing may refuse a server without a password; TigerVNC Viewer or RealVNC Viewer connect. To use it from a browser instead, over HTTPS: install noVNC (`sudo apt install -y novnc websockify`); `just desktop-vnc` then also starts its bridge on `127.0.0.1:6080`. Publish that inside a tailnet once per machine with `tailscale serve --bg --https=<port> http://127.0.0.1:6080` (after `sudo tailscale set --operator=$USER`) and open `https://<machine>.<tailnet>.ts.net:<port>/vnc.html?autoconnect=1&resize=scale`. Tailscale Serve stays inside the tailnet; never use Funnel for this.

Without a window manager the window has no frame and cannot be moved or maximised. Install Openbox once per machine (`sudo apt install -y openbox`); `just desktop-vnc` then starts it on display `:1`.

Install the desktop portal once per machine (`sudo apt install -y xdg-desktop-portal-gtk`; its FileChooser must be version 3 or later, as in Ubuntu 22.04 and newer), because without one the file picker that Add files opens returns nothing for a file opened by a double-click or Enter ([Files](../apps/desktop/README.md#files)). `just desktop-vnc` runs the app on a D-Bus session of its own, where the portal it starts draws on `:1` and ends with the app, leaving your own session as it was; it warns when no portal answers. Restart a running `just desktop-vnc` after installing.

### Windows

Run `just` in Git Bash, which Git for Windows installs, never in PowerShell or the Command Prompt: the recipes are bash, and Windows looks for a program in `System32` before `PATH`, where WSL puts its own `bash.exe`. The `justfile` therefore runs its one-line recipes in Git's `sh` (`windows-shell`), calls Python as `python` (`python3` on Windows can be the Microsoft Store's stand-in), and sets `PYTHONUTF8=1` so the scripts read files as UTF-8. Install Node.js and pnpm so that `node` and `pnpm` are on Git Bash's `PATH`. The laptop recipes (`setup`, `desktop`, `desktop-debug`, `check`, `test`) are built to run there; the git hooks call `python3` and do nothing where it is missing, and the end-to-end flows have run on Linux only so far.

### Installing on Windows

A Windows PC that uses YourTerms, rather than working on it, installs the desktop app with its installer ([what it is](releasing.md#the-windows-app)), taken from one of two places:

- **A release:** its installer from the release on GitHub Releases ([where releases live](releasing.md#where-releases-live-and-the-channels)).
- **A branch's build,** to try work that is not released: sign in to GitHub, which artifacts need, and open Actions, then the `full` workflow, then the run for the commit the agent host runs, then Artifacts. Take that run, because the app connects only to a host that speaks its protocol.

Close YourTerms if it runs, then run the installer as yourself; it asks for no administrator. If the build is unsigned, Windows may first show Windows protected your PC: choose More info, then Run anyway, for this file only. If Windows blocks it with no way to go on, as Smart App Control or a managed PC's policy can, stop and ask the PC's administrator. The installer adds a Start menu and a desktop shortcut and opens the app; give the app the agent host's address ([its address](#its-address)).

- **Check:** YourTerms is in the Start menu, and Settings > Apps lists it with its version.
- **Undo:** close YourTerms, then Settings > Apps > YourTerms > Uninstall, which removes the app, its shortcuts and its entry. The app's data stays in `%APPDATA%\YourTerms` until you delete it.

## Agent host

The agent host is the runner started by `just up` in a worktree on the Linux development machine ([the stack](../apps/runner/README.md#the-stack)). It gives each agent a computer of its own: a Docker container under gVisor ([the runner README](../apps/runner/README.md#the-agents-computer)). Once per such machine the computers need the steps below, [Docker and gVisor](#docker-and-gvisor), the [host firewall](#host-firewall) and, where Docker has none, an [address pool](#address-pools), each with `sudo`, so the developer runs them, not an agent; `just test-containers` then checks the first two ([testing](testing.md#container-tests)). A laptop that only runs the desktop app needs none of them.

### Docker and gVisor

The host needs Docker Engine (Ubuntu's `docker.io`) used without `sudo`, nftables for the [host firewall](#host-firewall), curl and gpg for gVisor's signing key, and gVisor registered in Docker as the runtime `runsc` with `--allow-suid`, from [gVisor's apt repository](https://gvisor.dev/docs/user_guide/install/):

```sh
sudo apt-get update && sudo apt-get install -y docker.io nftables curl gpg
sudo usermod -aG docker "$USER"    # then log out and back in
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install --runtime=runsc -- --allow-suid
sudo systemctl reload docker
```

- **What it changes:** the `docker.io`, `nftables`, `curl` and `gpg` packages (where they are missing), your user in the `docker` group (which, through Docker, amounts to root on this machine), an apt source and its key, the `runsc` package in `/usr/bin`, and a `runsc` entry with `"runtimeArgs": ["--allow-suid"]` in `/etc/docker/daemon.json`. Docker's default runtime stays `runc`, so every other container runs as before. `--allow-suid` lets setuid programs such as `sudo` raise their rights inside gVisor's own kernel only; without it `sudo` in an agent's computer fails with "effective uid is not 0".
- **Check:** without `sudo`, `docker info --format '{{json .Runtimes.runsc}}'` shows `--allow-suid`, and `command -v nft` prints a path. A permission error from `docker` means the new group is not active yet in this login.
- **Undo:** `sudo runsc uninstall --runtime=runsc && sudo systemctl reload docker`, then `sudo apt-get remove runsc` and delete `/etc/apt/sources.list.d/gvisor.list` and the key; `sudo gpasswd -d "$USER" docker` takes your user out of the group.

### Host firewall

Docker keeps an agent's computer off other Docker networks, but not off the host: a computer reaches every address of the host, the local network and the tailnet, as a test on the host showed. By default it reaches none of them, so an agent touches nothing on the machine or network it runs on unless that is opened on purpose. `scripts/host-firewall.py` adds the rules that drop it. It loads them with `/usr/sbin/nft`, from the `nftables` package that [Docker and gVisor](#docker-and-gvisor) installs; without that command `apply` fails and no rule is loaded.

```sh
sudo python3 scripts/host-firewall.py apply     # install, load now and at every boot
python3 scripts/host-firewall.py status         # installed and loaded? (with sudo it also lists the rules)
```

- **What it changes:** it writes `/etc/yourterms/agent-firewall.nft` and the systemd unit `yourterms-agent-firewall.service`, which loads that file at every boot before Docker starts. The file is one nftables table of its own, `inet yourterms_agents`. Its one chain runs before every other rule and before Docker forwards a port. It drops what any agent bridge (`ytb-*`) sends to an address of the host (all of them, port forwards included), to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, the tailnet's `100.64.0.0/10` and link-local `169.254.0.0/16`, and all its IPv6, since agent networks have none. The internet stays open. Nothing else on the host is affected.
- **Why nftables:** Docker's firewall backend may be iptables over nf_tables (`docker info`, `iptables --version`) or nftables, and ufw may be on or off (`sudo ufw status`). A table of its own works the same in each case, and neither ufw nor a Docker restart removes it. One thing does: enabling `nftables.service`, whose `/etc/nftables.conf` starts with `flush ruleset`. After that, run `apply` again and restart Docker.
- **Check:** `just up` stops, naming this step, while `yourterms-agent-firewall.service` is not active, and the network tests of `just test-containers` fail until it is applied.
- **Undo:** `sudo python3 scripts/host-firewall.py remove` stops the unit, which deletes the table, and deletes both files.

### Disk encryption

The host runs the same on an encrypted or a plain disk. Encrypting it is the machine owner's choice, as with Home Assistant, and recommended, because a host run from a checkout keeps the chats and uploaded files unencrypted in the stack's data folder ([the stack](../apps/runner/README.md#the-stack)), its connector secrets encrypted with [the vault's key](#the-vaults-key), which by default sits beside them, and the agents' files, copies of attachments included, in Docker's volumes ([the agent's computer](../apps/runner/README.md#the-agents-computer)). Docker keeps its volumes in its own data folder, which can sit on another disk than the checkout, so encrypt every disk that holds either; use whatever fits the machine, such as LUKS on Linux or the cloud provider's volume encryption. A host run from a checkout makes no backups, so a backup is the owner's to make. What an installed host keeps in its encrypted vault, and when it takes a backup, is in [the host's release requirements](releasing.md#the-host).

### The vault's key

The host keeps connectors' credentials and the model providers' API keys entered in the app (Settings › Models) in its own encrypted file, `vault.db`, and reads the key that opens it from a file ([how the vault works](../apps/runner/README.md#the-vault)). By default the first start generates that key as `vault.key` in the host's home, readable by your user only: for `just up` that is `runner/vault.key` in the data folder it prints (`up: stack …, data in …`).

An [installed host](#installing-the-agent-host) keeps its key apart from its data instead, in `/etc/yourterms/vault.key`, which its installer makes, because its data folder, `/var/lib/yourterms`, is what its owner copies and what an update backs up, and a copy holding the key would give away every connected account. A development host keeps the key beside its data because that data is its stack's folder in the checkout, which no update backs up and `just down` deletes with the key, so a key kept elsewhere would only outlive the vault it opens; if you copy that folder, copy it without `runner/vault.key`.

To keep the key somewhere else, set `YOURTERMS_VAULT_KEY_FILE` to the key file's absolute path in the environment the host starts in; only leaving the variable out gives the generated key, and an empty value is refused. Then whatever key tool you prefer can supply the file: systemd-creds (`%d/<name>` in the unit), a Docker or Kubernetes secret (`/run/secrets/<name>`), a secrets manager's agent or a TPM tool. The file holds 32 random bytes in base64, as `openssl rand -base64 32` prints; to move a generated key there, copy `vault.key` to the new place, set the variable, and delete the old file. The host never writes a key to a path you set. An installed host is the exception: it keeps its key at `/etc/yourterms/vault.key`, so leave the variable to its unit and the key at that path. Its installer checks only that path, sets the key's owner and mode there on every run, and stops while the vault exists without a key there, so a key moved elsewhere stops the next update until you put it back.

- **Back it up apart from the data.** Without the key nobody can read `vault.db`, you included. A backup that holds the key next to the data gives away every connected account and model key to whoever gets it, so keep the key's copy in another place, such as your password manager. That copy pairs with each data backup made while it was the key, so a new key needs a new copy.
- **Older databases hold credentials in plain text.** A host from before the vault kept connector credentials inside `runner.db`; its first start with the vault moves that file aside as `runner.db.bak` ([storage](../apps/runner/README.md#storage)) with the credentials still in it, unencrypted. Delete it once you need nothing in it, or keep it out of backups that leave the machine.
- **Check:** after a start, `vault.key` (or your file) exists, and `stat -c %a` on the generated one prints `600`; on an installed host, `sudo stat -c '%a %U:%G' /etc/yourterms/vault.key` prints `640 root:yourterms`, and `/var/lib/yourterms/runner` holds no `vault.key`.

#### When the host refuses the vault

If the key file is missing, unreadable or not a key, or the key does not open `vault.db`, the host refuses to start, names the path and leaves the vault as it is. Then, in order of preference:

1. **Put back the original key** at the path it names, from your copy, and start again. On an installed host, run its `install.sh` again to start it, since a key copied back as root belongs to root's group and the host cannot read it: the installer sets it to `root:yourterms` and mode `0640` (or run `sudo chown root:yourterms /etc/yourterms/vault.key` and `sudo chmod 0640 /etc/yourterms/vault.key`, then `sudo systemctl restart yourterms-host`).
2. **Restore `vault.db` from a data backup and put back the key's separate copy that pairs with it**, when the vault itself is damaged or only partly restored (the host then says the vault holds credentials but not the row that checks its key, which no key fixes).
3. **Start over without the old credentials**, only if you accept removing and adding every connector again and entering every model key again: stop the host and move `vault.db` aside; then either unset `YOURTERMS_VAULT_KEY_FILE` and move `vault.key` aside, so a new key is generated in the home, or point `YOURTERMS_VAULT_KEY_FILE` at a new valid key (on an installed host, move `/etc/yourterms/vault.key` aside too, and its `install.sh`, run again, makes a new one and starts the host); then start it, keep a separate copy of the new key, and add each connection again, since the old ones can neither connect nor sign in.

### Support access

YourTerms has no way into a self-hosted machine of its own. An owner who wants our help grants access through their own infrastructure, limited to what the work needs, such as an SSH key added for the session or a role in their cloud account, and removes it when the work is done. Never grant access that reaches the host's port or the VNC screen, such as an open invitation to the tailnet they listen on, because neither asks for a sign-in ([its address](#its-address), [VNC](#trying-the-app-over-vnc)).

### Its address

To reach the host from a laptop, set `YOURTERMS_HOST_INTERFACE` in this machine's shell profile to its address on a private network the laptop is on, such as its LAN address (`ip -4 addr`) or its tailnet address (`tailscale ip -4`), as `YOURTERMS_VNC_INTERFACE` is set for the VNC screen; which addresses the host accepts, and what it then listens on, is in [the agent host](../apps/runner/README.md#the-agent-host). Use only an address that your own devices reach, never a public or shared one, because the host asks for no sign-in ([transport](../packages/protocol/README.md#transport)). Each worktree's host has its own port ([the stack](../apps/runner/README.md#the-stack)).

### Address pools

Each agent's computer has a Docker network of its own, so agents cannot reach each other. Docker's default address pools give each new network a `/16` or a `/20`, which holds about 30 networks for the whole machine, across every stack and every other project on it; past that, creating an agent's computer fails with "all predefined address pools have been fully subnetted". So `just up` stops, naming this step, while Docker has no pool of its own: `docker info --format '{{json .DefaultAddressPools}}'` prints `null`. A pool set before, with room for the agents' networks, stays as it is. Otherwise, once per such machine, read the default bridge's gateway and subnet with `docker network inspect bridge --format '{{json .IPAM.Config}}'`, add these two keys to `/etc/docker/daemon.json`, next to `runtimes`, with that gateway and the subnet's prefix as `bip` (shown here with Docker's usual ones), and `sudo systemctl restart docker`:

```json
"bip": "172.17.0.1/16",
"default-address-pools": [{ "base": "10.200.0.0/14", "size": 24 }]
```

- **What it changes:** new networks get a `/24` each from `10.200.0.0` to `10.203.255.255`, room for 1024 (a Docker daemon with this pool made 1023 agent networks, against 29 with the default ones). The range lies apart from Docker's default pools (`172.17.0.0` to `172.31.255.255` and `192.168.0.0/16`), so networks made before keep their subnets and block none of the new ones; pick another base if the local network or a VPN already uses this one. `bip` keeps Docker's default bridge at the address it has now. Isolation stays as it was: every agent keeps a network and a bridge of its own, and the [host firewall](#host-firewall) drops what an agent sends to `10.0.0.0/8`, which holds the other agents' networks. The restart stops every running container; those with a restart policy start again, the others must be started by hand.
- **Check:** `just up` no longer stops at this step, and `docker network create yt-pool-check && docker network inspect -f '{{json .IPAM.Config}}' yt-pool-check && docker network rm yt-pool-check` shows a `/24` from that range.
- **Undo:** delete the keys this step added and restart Docker.

## Installing the agent host

A machine that runs YourTerms for real work, rather than a checkout, installs the agent host from its release ([what the release is](releasing.md#the-host)). It needs Linux on x64 with systemd and Python 3, and two of the [agent host](#agent-host)'s machine steps, each with `sudo`: [Docker and gVisor](#docker-and-gvisor), which also installs the nftables the firewall needs, and an [address pool](#address-pools). The installer applies the [host firewall](#host-firewall) itself when its rules are not loaded. From the folder that holds the downloaded release:

```sh
tar xzf yourterms-host-<version>-linux-x64.tar.gz
sudo ./yourterms-host-<version>-linux-x64/install.sh
```

It stops, naming the step, while Docker does not answer or lacks gVisor or an address pool, or nftables is missing, when `/var/lib/yourterms` holds a vault but `/etc/yourterms/vault.key` is missing, since a new key would not open it ([when the host refuses the vault](#when-the-host-refuses-the-vault)), and when the started host has not answered `runner/status` on its socket after 30 tries a second apart, each waiting up to 5 seconds for the answer, so between 30 seconds and about 3 minutes: its startup check. Otherwise it ends with `install: the YourTerms agent host <version> runs as yourterms-host.service`.

**It cannot run an agent yet.** The host reads no model key from the secret store or a file: the owner is to enter providers and their keys in the app, which keeps them in the host's vault ([the host](releasing.md#the-host)), and the app cannot do that yet. So the installed host starts with no model, its log says `no model can run`, and it makes no agent ([configuration](../apps/runner/README.md#configuration)).

- **What it changes:** the host firewall, as [its step](#host-firewall) says, unless its rules are already loaded; the system user `yourterms`, which has no login; the agent image `yourterms-agent:yourterms`, which it builds; [the vault's key](#the-vaults-key) `/etc/yourterms/vault.key`, root's and readable by the `yourterms` group, which it makes when it is missing, never replaces, and gives that owner and mode again on every run; the release in `/opt/yourterms/<version>`, owned by root and readable by all whatever umask it was unpacked or installed under, with the link `/opt/yourterms/current` to the version that runs; the unit `/etc/systemd/system/yourterms-host.service` (`apps/runner/release/yourterms-host.service`), enabled and started; and, for [updates](#updating-the-agent-host), the command `/usr/local/sbin/yourterms-host-update`, a link into `current`, and the units `yourterms-host-update.service` and `yourterms-host-update.timer` beside the host's, neither enabled. The unit runs `current` as `yourterms`, with its home and data in `/var/lib/yourterms` and its Docker objects under the stack name `yourterms`. It grants the service the `docker` group, to make the agents' computers, which amounts to root on the machine. It lets the service write only in `/var/lib/yourterms` and a `/tmp` and `/var/tmp` of its own, so the host can read its key but neither change nor delete it, hides `/home`, `/root` and `/run/user` from it, and puts no model key in its environment. It requires the firewall's unit: it starts only with it and stops when it stops. That unit stays active once it has loaded the rules, so a step that removes the rules without stopping it, such as the one [the firewall's step](#host-firewall) warns of, leaves the host running unprotected until the rules are applied again.
- **Another release:** [update](#updating-the-agent-host), which checks the release's signature and goes back when the new version does not start. Its `install.sh` run the same way also puts that version in place and restarts the host, without those steps. Either way the vault's key stays as it is, and one install runs at a time: a second waits for the first to finish. The data stays when the new version knows the database's schema. A new version with a newer schema moves the database aside to `runner.db.bak` and starts a new one, without the agents and chats ([storage](../apps/runner/README.md#storage)), and one with an older schema refuses to start.
- **Its address:** the host listens on loopback, on a port its first start picks and keeps; `journalctl -u yourterms-host` shows its line `host listening on <address>:<port>, …`. To reach it from another device, choose an address as [its address](#its-address) says and give it to the service: `sudo systemctl edit yourterms-host`, add the two lines below, then `sudo systemctl restart yourterms-host`. That saves them in `/etc/systemd/system/yourterms-host.service.d/override.conf`.

  ```ini
  [Service]
  Environment=YOURTERMS_HOST_INTERFACE=<address>
  ```

- **Check:** `systemctl is-active yourterms-host` prints `active`, and the journal shows `host listening on …`: the host runs and takes connections from the app. Its log's `no model can run` is expected, as above.
- **Undo:** `sudo python3 /opt/yourterms/current/host-firewall.py remove` unless a development host on the machine still needs the firewall, then `sudo systemctl disable --now yourterms-host yourterms-host-update.timer`, `sudo rm -rf /etc/systemd/system/yourterms-host.service /etc/systemd/system/yourterms-host.service.d /etc/systemd/system/yourterms-host-update.service /etc/systemd/system/yourterms-host-update.timer /usr/local/sbin/yourterms-host-update /etc/yourterms/channel`, which also removes the address setting, any other drop-in of the service being removed and the update channel, `sudo systemctl daemon-reload` and `sudo rm -rf /opt/yourterms`. The data, chats included, stays in `/var/lib/yourterms`, and an update's backup of it in `/var/lib/yourterms-backups`, until you delete them and the user (`sudo userdel yourterms`), and the vault's key in `/etc/yourterms/vault.key`: delete it with the data, never before, because a reinstall over that data needs it and refuses to start without it; then `sudo rmdir --ignore-fail-on-non-empty /etc/yourterms`, which keeps the firewall's rules there while a development host still needs them. The agents' computers are the Docker objects labelled `yourterms.stack=yourterms`.

## Updating the agent host

An installed host updates only when its owner asks, or each night once the owner turns that on ([the host](releasing.md#the-host)). It takes the newest release on its channel: Stable, unless `/etc/yourterms/channel` says `latest` ([the channels](releasing.md#where-releases-live-and-the-channels)).

```sh
sudo yourterms-host-update --check   # says whether a newer release is out
sudo yourterms-host-update           # says what is out, asks, then updates
echo latest | sudo tee /etc/yourterms/channel   # the Latest channel; `stable` or deleting the file goes back to Stable
```

One update runs at a time: it holds a kernel lock on `/run/lock/yourterms-update` for its whole run, which the kernel drops when it ends however it ends, and another update, such as the timer's, stops at once with `update: another update runs`. The installers it runs take their own lock, `/run/lock/yourterms-install`, which the update never holds, so a by-hand `install.sh` waits only for another install, not for an update; run none during an update. Once it holds its lock, an update checks again which version the host runs, and does nothing when that is already the release it was to install or a newer one. Then it:

1. downloads the release's signed list and stops, changing nothing, unless the list is the release key's and names the release's archive; then downloads the archive and stops the same way unless its SHA-256 is the listed one ([the signed list](releasing.md#the-signed-list));
2. stops, changing nothing, unless `/var/lib/yourterms-backups` is on the same file system as `/var/lib/yourterms` and has room for a copy of it once any earlier backup is gone;
3. stops the host, which [drains](../apps/runner/README.md#lifecycle) first; apps that the new version accepts reconnect once it runs, and one it refuses tells its member to update ([versions](../packages/protocol/README.md#versions));
4. deletes any earlier backup and copies `/var/lib/yourterms`, the host's data, to `/var/lib/yourterms-backups/<version it ran>`, written under another name first so a backup by that name is whole; the disk holds one copy of the data beside it, also while the update runs. The backup holds no vault key, which stays in `/etc/yourterms/vault.key` ([the vault's key](#the-vaults-key)): the backup's credentials open only with that key, so a backup alone, without your separate copy of the key, cannot restore them;
5. runs the new version's `install.sh`, which puts it in place and starts it, ending with its [startup check](#installing-the-agent-host);
6. when that installer fails, stops the host, renames the data to `/var/lib/yourterms.failed` and the backup to `/var/lib/yourterms`, two renames on one file system that need no room, and runs the previous version's `install.sh`; once that one has started the host, it deletes `/var/lib/yourterms.failed`.

Afterwards it keeps the version that runs and the version its backup was made on, and deletes the other versions; after going back, the backup has become the data, so none is left. The agents' computers, their files included, are Docker objects that an update does not touch. How it ends:

- `update: the host runs <new version>`, exit status 0: the update worked.
- `update: the host runs <previous version> again, on the data as it was`, exit status 1: the new version did not start, and the host runs as it did before the update.
- `update: the backup failed, so nothing was updated; the host runs <previous version> again: …`, exit status 1, such as when the disk filled meanwhile.
- `update: … did not start again …; systemd reports the host as <state> …`, exit status 1: an installer did not see the host answer. `<state>` is what `systemctl is-active yourterms-host` printed then: `activating` or `active` when it may still start, `failed` or `inactive` when it stopped. The message says where the data is: after going back, the data as it was before the update in `/var/lib/yourterms` and what the new version left in `/var/lib/yourterms.failed`. `journalctl -u yourterms-host` and the installer's output above it say why, often an [installer check](#installing-the-agent-host) that every version needs, such as Docker answering. Stop the host (`sudo systemctl stop yourterms-host`) before you move any of the data.

- **Nightly:** `sudo systemctl enable --now yourterms-host-update.timer` runs `yourterms-host-update --yes` each night between 04:00 and 05:00; `journalctl -u yourterms-host-update` shows what it did. `sudo systemctl disable --now yourterms-host-update.timer` turns it off.
- **Check:** after an update, `sudo yourterms-host-update --check` says `update: no release on the <channel> channel is newer than <version>, which this host runs`.
- **Undo:** go back to the version before and to the data as it was before the update. An older host needs that data when the update changed the database's schema, because it refuses a newer database ([another release](#installing-the-agent-host)); the chats since the update are then set aside in `/var/lib/yourterms.after-update`. `sudo ls /var/lib/yourterms-backups` shows the backup, named by the version before; set `v` to that name, then run the whole block. It stops at the first step that fails, and each step leaves the machine in a state the next lines below describe; the host starts only once the backup is the data:

  ```sh
  v=2027.1.3
  sudo sh -eu -c '
    test -x "/opt/yourterms/$1/install.sh"
    test -f "/var/lib/yourterms-backups/$1/runner/runner.db"
    test ! -e /var/lib/yourterms.after-update
    systemctl stop yourterms-host
    mv -T /var/lib/yourterms /var/lib/yourterms.after-update
    mv -T "/var/lib/yourterms-backups/$1" /var/lib/yourterms
    "/opt/yourterms/$1/install.sh"
  ' undo "$v"
  ```

  The two `mv -T` are renames on one file system, so each either happens whole or not at all, and `-T` refuses to move a folder into another. If it stopped after the first, the data is in `/var/lib/yourterms.after-update` and the host is stopped: `sudo mv -T /var/lib/yourterms.after-update /var/lib/yourterms` puts it back. Once the installer ends with `runs as yourterms-host.service`, `sudo rm -rf /var/lib/yourterms.after-update` deletes the data the new version had. When the update did not change the schema, `sudo "/opt/yourterms/$v/install.sh"` alone goes back to the version before and keeps the chats since.

## A laptop on the agent host

A Windows or macOS laptop runs the desktop app from a checkout and connects to a stack on the Linux machine over a private network both are on, a LAN or a tailnet; it needs no Docker and no secrets, because the model key stays on the host. Once per laptop: install the [tools](#tools) (on Windows used from Git Bash, as [above](#windows); Rust and cargo-deny serve only the [Rust checks](code-style.md#rust), and `gh` is not needed for the app), join that network (for a tailnet, install Tailscale and sign it in yourself, because that is a sign-in to your account), and set up the clone with `just setup` as in [each clone](#each-clone). To fetch branches that are not pushed, add the development machine's clone as a remote once, over SSH: `git remote add dev <machine>:<path of its clone>`. Then, for each branch to try:

1. On the Linux machine, with `YOURTERMS_HOST_INTERFACE` set as [its address](#its-address) says, in the branch's worktree: `just up`, and wait for its line `host listening on <address>:<port>, …`. Check that it names the private address, else the host answers on loopback only; the port is the stack's. Leave it running, and use another terminal for anything else on that machine.
2. On the laptop, get the branch from `<remote>`, `origin` after a push or `dev` without one. When the laptop has no local branch of that name yet: `git fetch <remote> <branch> && git switch --track <remote>/<branch>`. When it has one, such as `main` in a fresh clone, and to bring in new commits later: `git switch <branch> && git pull --ff-only`. Then `pnpm install --frozen-lockfile`.
3. `just desktop`, or `just desktop-debug` for the packaged debug build, which is built on the laptop itself. With no stack in the laptop's checkout, the app starts without `--host`, and on a fresh profile it asks for the host's address: `<machine>:<port>`, with the machine's name or address on that network. It keeps the address in its user data, so later it connects by itself. To use another worktree's stack, choose Settings › Agent host › Change address and enter that stack's port.

## Requirements for trying changes

What the trying setups above are to become, so the repository supports remote setups without naming anyone's:

- **One screen per worktree.** Each worktree has its own host and data, so its app is to get a virtual screen of its own: a `just` recipe opens the worktree's app there and prints its VNC address, on an interface and port set by environment variables, so a developer's remote setup stays in their [personal notes](harness-compatibility.md#personal-notes).
- **Preview builds on Windows and macOS,** the simplest setup that tests the real apps on real machines, as Zed and Mattermost do: a `just` recipe, or an agent, has CI build a branch's installers; the developer installs the build beside the real app, and it connects to that worktree's host on the development machine and shows its commit. Previews are unsigned until releases are signed ([releasing](releasing.md#the-windows-app)). Work on a laptop itself uses the native local run. A Windows machine in the browser comes only if previews prove too slow, and a Mac in the browser only with the iOS app.

## Changing a version

Every version is exact. Packages and crates are changed as the [dependencies rule](../.agents/rules/dependencies.md) says, including its 7-day wait for a new release, which pnpm and Cargo enforce themselves, and who runs the upgrades. Each pin below is a release at least 7 days old, with its release date checked by hand, so a compromised or broken release has time to be caught and pulled first.

| What | Where | How |
|---|---|---|
| GitHub Actions | commit SHAs in `.github/workflows/` | the commit SHA of the release's tag, with `# v<version>` after it |
| Node.js | `.nvmrc` | the newest patch of the Node.js line that the current stable Electron bundles ([releases.electronjs.org](https://releases.electronjs.org)); `.nvmrc` holds only the version. `@types/node` in `pnpm-workspace.yaml` stays on that line's major, because types for a newer Node.js would let code call APIs the pinned runtime lacks, so a new Node.js line moves it too. The [host release](releasing.md#the-host) ships this version |
| Node.js's release keys, for the host release | `NODE_KEYS_URL` and `NODE_KEYS_SHA256` in `apps/runner/release/build.py` | when `just host-release` finds no good signature because a new releaser signed the Node.js release: the newest commit of [nodejs/release-keys](https://github.com/nodejs/release-keys) that changed `gpg-only-active-keys/pubring.kbx`, in the URL, and that file's `sha256sum` |
| pnpm | `packageManager` in `package.json` | the version and its sha512 in hex: `pnpm view pnpm@<version> dist.integrity \| cut -d- -f2- \| base64 -d \| od -An -v -tx1 \| tr -d ' \n'` |
| Rust | `rust-toolchain.toml` | a newer stable release in `channel` |
| just, cargo-deny | `tool:` of the install steps in `.github/workflows/` (cargo-deny only in `ci.yml`) | the action checks each download against its own checksum list |
| Betterleaks | `BETTERLEAKS_VERSION` and `BETTERLEAKS_SHA256` in `ci.yml` | the sha256 from the release's `checksums.txt`, cross-checked against the asset digest (`gh api repos/betterleaks/betterleaks/releases/tags/v<version>`) |
| gVisor in CI | `GVISOR_VERSION` and `GVISOR_SHA512` in `full.yml` | a dated release from `https://storage.googleapis.com/gvisor/releases/release/<version>/x86_64/`, and the sha512 from `gvisor.tar.zstd.sha512` beside it; the agent host takes gVisor's current release from apt |
| Node.js in the agent image | `version` and each architecture's `sum` in `apps/runner/agent-image/Dockerfile` | a release of the newest Node.js line that current MCP servers ask for, at least 7 days old; each `sum` is the first field, the SHA-256 digest, of the `node-v<version>-linux-<arch>.tar.xz` line for `x64` and for `arm64` in the release's `SHASUMS256.txt` (`https://nodejs.org/dist/v<version>/`) |
| The agent image's base | `FROM` in `apps/runner/agent-image/Dockerfile` | a dated `debian:trixie-<date>-slim` tag with its digest (`docker pull` prints it); the packages come from Debian's archive at build time |

