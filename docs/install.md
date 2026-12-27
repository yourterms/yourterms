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
| GitHub CLI (`gh`) | any recent | your system's package manager or [its releases](https://github.com/cli/cli/releases) |
| GnuPG (`gpg`, `gpgv`) | any recent | Ubuntu ships it; elsewhere your system's package manager. [Docker and gVisor](#docker-and-gvisor) installs `gpg` and uses it for gVisor's signing key; building the [host release](releasing.md#the-host) (`just host-release`) checks Node.js's signature with `gpgv`; that build's tests make their keys with `gpg` and are skipped unless both are there |
| OpenSSH's `ssh-keygen` | any recent | comes with Linux, macOS and Git for Windows; on Windows, signing with the founder's own key needs Windows' own **OpenSSH Client** instead (Settings › System › Optional features), because the command runs that one; `just test` uses it, `ssh-agent` and `ssh-add` to sign and check a release's [signed list](releasing.md#the-signed-list) with throwaway keys and a throwaway agent; [the founder's promotion to Stable with his own key](releasing.md#the-founders-own-key) signs with it and `ssh-add`, through his SSH agent |

Node.js follows the Node.js line that the current stable Electron bundles, so the tools and the desktop app run on the same Node.js.

The agent harnesses (Claude Code, Codex, opencode) are yours: install and update them however you like. opencode's install script edits your shell profile unless you pass `--no-modify-path`. It has no model route of its own ([models](models.md)), so give it a provider you already use: a local OpenAI-compatible proxy as a custom provider in your own opencode config, with the proxy's key passed in through `just secret exec`, or its `claude-agent` provider, which runs Claude Code on your existing login.

## Per-machine folder

Settings and secrets for this machine live in `~/.yourterms`, outside every checkout and shared by all of them; set `YOURTERMS_HOME` to use another folder ([layout](layout.md#per-machine-folder)). Create it once per machine, readable only by you:

```sh
h="${YOURTERMS_HOME:-$HOME/.yourterms}"
mkdir -p "$h/config" "$h/secrets" && chmod 700 "$h" "$h/config" "$h/secrets"
```

- `config/personal-terms.txt` (optional): your own identifiers, one per line (name, usernames, machine names); `just check` then fails when a repository file contains one, without printing it. Without the file the check is skipped, as in CI.
- `config/private-tree` (optional): the path of a repository that keeps private material beside this one; `just check` then also fails on that repository's private paths and words, in files and, in a checkout that has `origin/main`, in the messages of the commits on `origin/main..HEAD` ([layout](layout.md#per-machine-folder)); `scripts/checks/boundary.py --text` checks text on stdin against the same manifests. Such a repository's own setup writes it.
- `config/AGENTS.local.md` (optional): your own notes for agents, such as a wrapper to run in place of a harness; which harness loads it how is in [personal notes](harness-compatibility.md#personal-notes).
- `secrets/`: one file per secret, written by you by hand ([tools/secret](../tools/secret/README.md)).

## Each clone

From the repository root, once per clone or worktree:

```sh
just setup                        # git hooks, the generated agent files, then the TypeScript tools as locked
just check && just test           # the checks and tests CI runs on every pull request
```

The desktop app's end-to-end flows run with `just e2e` ([tiers](testing.md#tiers-and-time-limits)); they need the one-time [Linux steps](#linux) first on Linux, and [macOS 26 and Xcode 26](#macos) on a Mac.

CI also scans the git history with Betterleaks ([the workflow](../.github/workflows/ci.yml)).

Run `pnpm install --frozen-lockfile` again after a pull that changes `pnpm-lock.yaml`.

In Codex, when it shows "Hooks need review", choose "Review hooks" rather than "Trust all and continue", which would also trust any unrelated hook that is pending. Open `SessionStart` and then `SubagentStart`, check that the entry is "YourTerms: load your machine notes (config/AGENTS.local.md)" from this project's `.codex/hooks.json`, and press `t` on it to trust it, so Codex loads your notes. When Codex asks again is in [hook trust](harness-compatibility.md#why-it-is-set-up-this-way).

Signing in is the developer's own step, because each sign-in is interactive and binds the machine to their account: `gh auth login` for GitHub and `codex login` for Codex. Agents never run them.

## Desktop app

`just desktop` starts the app in `apps/desktop` ([how it is built](../apps/desktop/README.md)) on this worktree's agent host after `just up`, else on the host address the app saved; it needs no model key, because the key stays with the host. `just desktop-debug` packages a debug build and starts it ([the debug build](../apps/desktop/README.md#the-debug-build)). Windows needs nothing more; what Linux needs depends on the host ([Linux](#linux)), and a Mac needs more only to package the app ([macOS](#macos)).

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

### macOS

Packaging the app on a Mac needs macOS 26 and Xcode 26, or later: `just desktop-debug`, `just e2e` and `just desktop-dmg` do it, and stop with an error without them. The packager compiles the [layered app icon](../apps/desktop/README.md#look-and-text) with Xcode's `actool`, which it runs only there. `just desktop` packages nothing, so it needs neither, and a downloaded app runs on older macOS too ([installing it](#installing-on-macos)).

### Trying the app over VNC

On a machine without a display, such as a server reached over SSH, `just desktop-vnc` opens the app on a virtual screen that a VNC viewer on another device shows. It needs TigerVNC's server once per machine (`sudo apt install -y tigervnc-standalone-server`) and `YOURTERMS_VNC_INTERFACE` set to the address it may listen on. The screen is display `:1`, port 5901, shared by every worktree on the machine: an app started from a second worktree opens on the same screen.

The server asks for no password, so the address is the lock: use one that only your own devices reach, such as the machine's address on a private network like a tailnet, never a public or shared one. macOS's built-in Screen Sharing may refuse a server without a password; TigerVNC Viewer or RealVNC Viewer connect. To use it from a browser instead, over HTTPS: install noVNC (`sudo apt install -y novnc websockify`); `just desktop-vnc` then also starts its bridge on `127.0.0.1:6080`. Publish that inside a tailnet once per machine with `tailscale serve --bg --https=<port> http://127.0.0.1:6080` (after `sudo tailscale set --operator=$USER`) and open `https://<machine>.<tailnet>.ts.net:<port>/vnc.html?autoconnect=1&resize=scale`. Tailscale Serve stays inside the tailnet; never use Funnel for this.

Without a window manager the window has no frame and cannot be moved or maximised. Install Openbox once per machine (`sudo apt install -y openbox`); `just desktop-vnc` then starts it on display `:1`.

Install the desktop portal once per machine (`sudo apt install -y xdg-desktop-portal-gtk`; its FileChooser must be version 3 or later, as in Ubuntu 22.04 and newer), because without one the file picker that Add files opens returns nothing for a file opened by a double-click or Enter ([Files](../apps/desktop/README.md#files)). `just desktop-vnc` runs the app on a D-Bus session of its own, where the portal it starts draws on `:1` and ends with the app, leaving your own session as it was; it warns when no portal answers. Restart a running `just desktop-vnc` after installing.

### Windows

Run `just` in Git Bash, which Git for Windows installs, never in PowerShell or the Command Prompt: the recipes are bash, and Windows looks for a program in `System32` before `PATH`, where WSL puts its own `bash.exe`. The `justfile` therefore runs its one-line recipes in Git's `sh` (`windows-shell`), calls Python as `python` (`python3` on Windows can be the Microsoft Store's stand-in), and sets `PYTHONUTF8=1` so the scripts read files as UTF-8. Install Node.js and pnpm so that `node` and `pnpm` are on Git Bash's `PATH`. The laptop recipes (`setup`, `desktop`, `desktop-debug`, `check`, `test`) are built to run there; the pre-push check uses `python` on Windows. The other hooks call `python3` and do nothing where it is missing. The end-to-end flows have run on Linux only so far.

### Installing on Windows

A Windows PC that uses YourTerms, rather than working on it, installs the desktop app with its Setup ([what it is](releasing.md#the-windows-app)); building it, `just desktop-installer`, runs on Windows only and needs nothing beyond the table above, as Forge's Squirrel maker brings its own tools. A release's Setup, from GitHub Releases ([where releases live](releasing.md#where-releases-live-and-the-channels)), installs as [the member page](../help/installing.md#the-app-on-windows) says, Windows' warnings included. A branch's build, to try work that is not released: sign in to GitHub, which artifacts need, and open Actions, then the `full` workflow, then the run for the commit the agent host runs, then Artifacts, and download `windows-installer`, a zip holding the Setup, the update package and its list. Take that run, because the app connects only to a host that speaks its protocol. Extract the zip, run `YourTerms-Setup-0.0.0-x64.exe` as the member page says, and give the app that host's address ([its address](#its-address)). It installs where a release installs, replacing an installed release (uninstall it afterwards and run a release's Setup to go back), and, as version 0.0.0, never updates itself.

- **Check:** YourTerms is in the Start menu, `%LOCALAPPDATA%\YourTerms` holds a folder `app-<version>`, and Settings > Apps lists it with its version.
- **Undo:** uninstall it in Settings › Apps, as [removing the app](../help/installing.md#the-app-on-windows) says; the profile in `%APPDATA%\YourTerms` stays until you delete it.

### Installing on macOS

A Mac that uses YourTerms installs the desktop app from its disk image ([what it is](releasing.md#the-macos-app)): a Mac with Apple Silicon and macOS 13 or later. A release's image, from GitHub Releases, installs as [the member page](../help/installing.md#the-app-on-a-mac) says, macOS's Open Anyway step included. A branch's build installs the same way: in the `full` run found as for [Windows](#installing-on-windows), Artifacts lists the image itself as `YourTerms-0.0.0-arm64.dmg`, 0.0.0 because the full tier stamps no version.

- **Check:** YourTerms is in the Applications folder and opens with a double-click, and YourTerms › About YourTerms shows its version.
- **Undo:** quit YourTerms, then drag it from the Applications folder to the Trash. The app's data stays in `~/Library/Application Support/YourTerms` until you delete it.

## Agent host

The agent host is the runner started by `just up` in a worktree on the Linux development machine ([the stack](../apps/runner/README.md#the-stack)). It gives each agent a computer of its own: a Docker container under gVisor ([the runner README](../apps/runner/README.md#the-agents-computer)). Once per such machine the computers need the steps below, [Docker and gVisor](#docker-and-gvisor) and the [host firewall](#host-firewall), each with `sudo`, so the developer runs them, not an agent; `just test-containers` then checks the first two ([testing](testing.md#container-tests)). A laptop that only runs the desktop app needs none of them.

### Docker and gVisor

The host needs Docker Engine (Ubuntu's `docker.io`), nftables for the [host firewall](#host-firewall), iproute2's `ip` with JSON output, which it reads the machine's routes with to pick [its agents' networks](#agents-networks), and gVisor registered in Docker as the runtime `runsc` with `--allow-suid`. The commands are those of an installed release, under "Docker with gVisor" in [the member page](../help/installing.md#what-the-machine-needs-first). A development host also uses Docker without `sudo`, so add your user to its group:

```sh
sudo usermod -aG docker "$USER"    # then log out and back in
```

- **What it changes:** the `docker.io`, `nftables`, `iproute2`, `curl` and `gpg` packages (where they are missing), your user in the `docker` group (which, through Docker, amounts to root on this machine), an apt source and its key, the `runsc` package in `/usr/bin`, and a `runsc` entry with `"runtimeArgs": ["--allow-suid"]` in `/etc/docker/daemon.json`. Docker's default runtime stays `runc`, so every other container runs as before. `--allow-suid` lets setuid programs such as `sudo` raise their rights inside gVisor's own kernel only; without it `sudo` in an agent's computer fails with "effective uid is not 0".
- **Check:** without `sudo`, `docker info --format '{{json .Runtimes.runsc}}'` shows `--allow-suid`, `command -v nft` prints a path, and `ip -4 -j route show table all` prints the routes as JSON (`[{"dst":…`); `just up` and the installer stop, naming the package, when it does not. A permission error from `docker` means the new group is not active yet in this login.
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

### Agents' networks

Each agent's computer has a Docker network of its own, so agents cannot reach each other. Docker's default address pools hold only about 30 networks for the whole machine, so the host picks each new network's subnet itself and passes it to `docker network create --subnet`; it needs no Docker address pool and never changes or restarts Docker. This section owns the rule (`apps/runner/src/subnets.ts`):

- **The block:** `10.213.0.0/16` by default, which holds 4096 subnets of `/28`, shared by every host on the machine. `YOURTERMS_AGENT_SUBNETS`, in the environment the host starts in, names another: a block inside `10.0.0.0/8`, `172.16.0.0/12` or `192.168.0.0/16`, which the [host firewall](#host-firewall) keeps every agent from reaching, so agents stay off each other's networks, starting on its own boundary and `/28` or larger. The host refuses any other value at its start.
- **The choice:** the first `/28` of the block that overlaps none of the subnets the machine's Docker networks report and none of the IPv4 routes `ip -4 -j route show table all` lists at that moment (local addresses, the LAN, VPNs and Tailscale's table), the default route aside. A VPN that routes part of the block leaves the rest of it free: with a route for `10.213.0.0/24`, the first choice is `10.213.1.0/28`. A Docker or route query that fails stops the creation with its own error, rather than choosing from a partial list. A route added after the choice and before Docker creates the network is not seen.
- **The cost:** once, when an agent's computer is created, never on a turn: one `docker network ls`, one `docker network inspect` of all the machine's networks and one route listing, then a sort; it grows with the machine's networks and routes, not with the block's size.
- **When none is free:** when no whole `/28` of the block is left outside those subnets and routes, creating the computer fails with `No free /28 is left in <block>`, and the error names `YOURTERMS_AGENT_SUBNETS=<a /16>`, the first `/16` of the three private ranges, in that order, that overlaps nothing in the same view, or says that none is free. An installed host takes it as [the member page's recovery](../help/installing.md#if-an-agents-computer-cannot-be-made) shows, and a checkout's host as `YOURTERMS_AGENT_SUBNETS=<that block> just up`. A host whose first agent's computer cannot be made does not start, so a restart with a block that is not free fails the same way.

Networks made before, from a Docker address pool or another block, keep their subnets.

## Installing the agent host

A machine that runs YourTerms for real work, rather than a checkout, installs the agent host from its release ([what the release is](releasing.md#the-host)) as [the member page](../help/installing.md#the-agent-host) says: the machine's steps, Docker with gVisor and Tailscale, then [one command](../help/installing.md#install-it), which ends by printing the address the app connects to. That command ([what it does](#the-one-command)) runs the release's own installer, `sudo ./install.sh` (which runs `install.py` beside it), which can also be run by hand from the unpacked archive ([by hand](../help/installing.md#by-hand)). The owner then adds a model key in the app ([adding a model key](../help/model-keys.md)); until then the host has no model, its log says `no model can run`, and it makes no agent ([configuration](../apps/runner/README.md#configuration)). This section is what the install does on the machine, and how to undo it. The machine step is this guide's [Docker and gVisor](#docker-and-gvisor); the installer checks it, iproute2's `ip` included, before it changes anything, and applies the [host firewall](#host-firewall) itself when its table is not loaded.

Besides the stops the member page names, the installer stops when `/var/lib/yourterms` holds a vault but `/etc/yourterms/vault.key` is missing, since a new key would not open it ([when the host refuses the vault](#when-the-host-refuses-the-vault)), when the host does not pass its start-up check within 30 seconds of its restart, and when the firewall's table `inet yourterms_agents` does not exist at the end; that check is that the table is there, not what its rules are, which the network tests of `just test-containers` prove ([container tests](testing.md#container-tests)). The start-up check passes only when the runner on the service's own socket, `/var/lib/yourterms/runner/runner.sock`, which no other runner uses, reports this release's version and the same process ID as the runner answering `runner/status` at the address the installer prints, so another runner that took the saved port, such as a development host's, never passes for it; the 30 seconds are a deadline that every query and probe counts against, a reply that arrives after it included.

- **What it changes:** the host firewall, as [its step](#host-firewall) says, unless its table is already loaded, which restarts the firewall's own unit `yourterms-agent-firewall.service`; the system user `yourterms`, which has no login; the agent image `yourterms-agent:yourterms`, which it builds; [the vault's key](#the-vaults-key) `/etc/yourterms/vault.key`, root's and readable by the `yourterms` group, which it makes when it is missing, never replaces, and gives that owner and mode again on every run; the release in `/opt/yourterms/<version>`, owned by root and readable by all whatever umask it was unpacked or installed under, with the link `/opt/yourterms/current` to the version that runs; the unit `/etc/systemd/system/yourterms-host.service` (`apps/runner/release/yourterms-host.service`), enabled and started, which it replaces only while it is missing or exactly as a release in `/opt/yourterms` shipped it: one edited by hand, as `sudo systemctl edit --full yourterms-host` does, is the owner's and stays as it is, so a later release's changes to the unit reach it only once the owner puts them in; the update's command `/usr/local/sbin/yourterms-host-update`, a link into `current`, and its units `yourterms-host-update.service` and `yourterms-host-update.timer` beside the host's, neither enabled, which it replaces by the same rule as the host's unit; and, on a machine with Tailscale, the address's drop-in (below). It changes nothing in Docker's settings and restarts neither Docker nor any container. The unit runs `current` as `yourterms`, with its home and data in `/var/lib/yourterms` and its Docker objects under the stack name `yourterms`. It grants the service the `docker` group, to make the agents' computers, which amounts to root on the machine. It lets the service write only in `/var/lib/yourterms` and a `/tmp` and `/var/tmp` of its own, so the host can read its key but neither change nor delete it, hides `/home`, `/root` and `/run/user` from it, and puts no model key in its environment. It requires the firewall's unit: it starts only with it and stops when it stops. That unit stays active once it has loaded the rules, so a step that removes the rules without stopping it, such as the one [the firewall's step](#host-firewall) warns of, leaves the host running unprotected until the rules are applied again.
- **Another release:** [update](#updating-the-agent-host), which checks the release, backs up, and when the new version does not start tries to bring the previous one back, saying whether that worked ([how an update ends](#updating-the-agent-host)). By hand instead, as [the member page](../help/updating.md#by-hand) says, with its copy of the data first and the archive's `install.sh` ([installing by hand](../help/installing.md#by-hand)): that installer puts the version in place and restarts the host, and keeps the vault's key and the address as they are. The copy holds no key; the key stays in `/etc/yourterms/vault.key` ([the vault's key](#the-vaults-key)). One install runs at a time: a second waits for the first to finish, and only then resolves its own folder and reads its version, so run as `/opt/yourterms/current/install.sh` it installs the release `current` points at by then. It copies a release into a new folder beside the version's folder and replaces that folder only once the copy is complete, so neither a run from that folder, which it keeps as it is, nor a release unpacked inside it, nor a copy an interrupted install left, is deleted before it is copied. The agents and chats stay: the new version carries the database forward from whichever earlier release wrote it ([storage](../apps/runner/README.md#storage)).
- **Going back to an older release:** as [the member page](../help/updating.md#going-back-to-an-older-release) says, with the older release's `install.sh` from its unpacked download, or from `/opt/yourterms/<version>` when an update kept that version there, since a release run from its own folder stays as it is. An older version refuses a database that a newer one took to a newer schema, naming both versions, and leaves it as it is, so the installer then reports that the host did not start; the page's second step puts back the copy from before the update. The chats since the update stay only in the folder it sets aside, which the older version cannot open.
- **Its address:** the host listens on loopback, and on the address in `YOURTERMS_HOST_INTERFACE` when its unit sets one, on a port its first start picks and keeps; which addresses it accepts is in [the agent host](../apps/runner/README.md#the-agent-host). A setting made before is kept: whatever the unit, its drop-ins or their environment files set, as `systemctl show -p Environment,EnvironmentFiles` reports them before the installer replaces or reloads anything (a failed query stops it), such as an address set by hand with `sudo systemctl edit yourterms-host`, stays and is what the host listens on. Only when nothing sets it and the machine has Tailscale (`tailscale ip -4` answers) does the installer write the drop-in `/etc/systemd/system/yourterms-host.service.d/address.conf` with that address, because until sign-in exists the host is reached over Tailscale only; it creates that file only where none exists, so a file saved there meanwhile stays. With neither, the host listens on loopback alone. The installer prints the address read from the running service's own environment (`/proc/<pid>/environ`) and the port the host saved, once the start-up check passed there.
- **Check:** the installer's last lines, which it prints only after the start-up check and the table check passed. Its log's `no model can run` is expected until a model key is added, as above.
- **Undo:** as [removing the agent host](../help/installing.md#removing-the-agent-host) says, including the one line to leave out on a machine where a development host still needs the [host firewall](#host-firewall); the last `rmdir` of its second block then keeps the firewall's rules in `/etc/yourterms`. It keeps the data, the agents' computers and the vault's key until that second block deletes them.

### The one command

The command of [the member page](../help/installing.md#install-it), which owns its wording, runs `apps/runner/release/bootstrap.sh` from `main`. That script comes over TLS from raw GitHub, which caches it for five minutes, so a change merged there reaches every new install within that time; nothing signs the script itself. It is not a release file, because it has to work before anything of a release is on the machine, and a release's file names carry its version. It is POSIX `sh` and runs as the user who runs it:

1. It stops unless the machine reports Linux on x64. Then it checks, by presence only, the commands the host and the script use: `systemctl` and `sudo` (unless it runs as root) each stop it with their own message; Docker, gVisor's `runsc`, nftables, iproute2's `ip`, `curl`, `python3`, `ssh-keygen`, `sha256sum` and `tar` missing print `Missing on this machine:` with the commands that install them. Whether Docker answers and gVisor is registered, the installer checks as root before it changes anything. Whether systemd runs and `ssh-keygen` has `-Y verify` (OpenSSH 8.1 or later) nothing checks first: without systemd the installer's `systemctl` commands fail, and an older `ssh-keygen` fails the signature check.
2. Where `/opt/yourterms/current` exists, it runs `sudo yourterms-host-update --yes`, so running it again is the update, with the update's backup and attempt to go back ([updating the agent host](#updating-the-agent-host)). Only when `YOURTERMS_CHANNEL` is given does it first write that channel to `/etc/yourterms/channel`, and says the host follows it only once that write succeeded; otherwise the updater reads the host's channel as root. It never reads that file itself. An update that does not end with a newer release running ends it with `Not finished:`.
3. Otherwise it asks GitHub's API for the release its channel offers, as the updater does: `YOURTERMS_CHANNEL`, Stable by default, which prints the Latest form of the command and stops while `releases/latest` answers 404. In a new temporary folder it downloads `SHA256SUMS` and checks its signature with `ssh-keygen -Y verify` by [the signed list](releasing.md#the-signed-list)'s rule for each channel: Stable takes only a stable key's signature from the release's notes; Latest takes that, or a latest key's in `SHA256SUMS.sig`, which it downloads only when the notes hold none. Then it downloads the host's archive and stops unless its SHA-256 and name are a whole line of the list; it does not read the list's other lines, as `readSignedSums` does. Only then does it unpack the archive.
4. As root through `sudo`, it writes `/etc/yourterms/channel`, which stops it with `Stopped:` when that fails, and then runs the release's `install.sh`. When the installer stops, the release may already be in `/opt/yourterms`, so it ends with `Not finished:` and names `sudo /opt/yourterms/current/install.sh` to run once the reason is fixed, not itself, which would hand over to the updater. Otherwise it prints the line that turns nightly updates on, which stay off until the owner runs it. Every command it prints for the owner carries `sudo`, or none when it runs as root.

Its body is functions called from its last line, so a download cut off at a line before the last runs nothing. It makes one unauthenticated request to GitHub's API per run, of the 60 an hour GitHub allows an address. Because it runs alone, it carries two copies: the keys of `release-key.json`, as `ssh-keygen`'s allowed signers, and the gVisor lines of the member page's machine step, which it prints when `runsc` is missing; `just check` fails when either differs from its source (`scripts/checks/bootstrap_copies.py`). `apps/runner/release/test_bootstrap.py` tests it with a stand-in for `sudo`, and [the machine test](testing.md#the-machine-test) runs it with the real one.

## Updating the agent host

The owner's commands, the channel, nightly updates and going back after an update are on [the member page](../help/updating.md#the-agent-host), which ships with each release. This section is what an update does on the machine. Its channel is read only from `/etc/yourterms/channel` (Stable when the file is missing). Which release it takes, and the signature each channel requires, are [the signed list](releasing.md#the-signed-list)'s rules.

One update runs at a time: it holds a kernel lock on `/run/lock/yourterms-update` for its whole run, which the kernel drops when it ends however it ends, and another update, such as the timer's, stops at once with `update: another update runs`. The installers it runs take their own lock, `/run/lock/yourterms-install`, which the update never holds, so a by-hand `install.sh` waits only for another install, not for an update; run none during an update. Once it holds its lock, an update checks again which version the host runs, and does nothing when that is already the release it was to install or a newer one. Then it:

1. checks the release as [the signed list](releasing.md#the-signed-list) says and stops, changing nothing, unless it passes and its list names the release's archive, whose SHA-256 must then match;
2. stops, changing nothing, unless `/var/lib/yourterms-backups` is on the same file system as `/var/lib/yourterms` and has room for a copy of it once any earlier backup is gone;
3. stops the host, which [drains](../apps/runner/README.md#lifecycle) first; apps that the new version accepts reconnect once it runs, and one it refuses tells its member to update ([versions](../packages/protocol/README.md#versions));
4. deletes any earlier backup and copies `/var/lib/yourterms`, the host's data, to `/var/lib/yourterms-backups/<version it ran>`, written under another name first so a backup by that name is whole; the disk holds one copy of the data beside it, also while the update runs. The backup holds no vault key ([the vault's key](#the-vaults-key)), so a backup alone, without the owner's separate copy of the key, cannot restore the credentials;
5. runs the new version's `install.sh`, which puts it in place and starts it, ending with its [start-up check](#installing-the-agent-host), whose deadline includes the storage steps the new version takes the database through ([storage](../apps/runner/README.md#storage));
6. when that installer fails, stops the host, renames the data to `/var/lib/yourterms.failed` and the backup to `/var/lib/yourterms`, two renames on one file system that need no room, and tries the previous version's `install.sh`; once that one has started the host, it deletes `/var/lib/yourterms.failed`.

Afterwards it keeps the version that runs and the version its backup was made on, and deletes the other versions; after going back, the backup has become the data, so none is left. The agents' computers, their files included, are Docker objects that an update does not touch. The units `yourterms-host-update.service` and `yourterms-host-update.timer` are laid down by the installer and off until the owner enables the timer. How an update ends:

- `update: the host runs <new version>`, exit status 0: the update worked.
- `update: the host runs <previous version> again, on the data as it was`, exit status 1: the new version did not start, and the previous one runs as it did before the update.
- `update: the backup failed, so nothing was updated; the host runs <previous version> again: …`, exit status 1, such as when the disk filled meanwhile.
- `update: … did not start again …; systemd reports the host as <state> …`, exit status 1: an installer did not see the host answer. `<state>` is what `systemctl is-active yourterms-host` printed then: `activating` or `active` when it may still start, `failed` or `inactive` when it stopped. The message says where the data is: after going back, the data as it was before the update in `/var/lib/yourterms` and what the new version left in `/var/lib/yourterms.failed`. `journalctl -u yourterms-host` and the installer's output above it say why, often an [installer check](#installing-the-agent-host) that every version needs, such as Docker answering. Stop the host (`sudo systemctl stop yourterms-host`) before you move any of the data.

## A laptop on the agent host

A Windows or macOS laptop runs the desktop app from a checkout and connects to a stack on the Linux machine over a private network both are on, a LAN or a tailnet; it needs no Docker and no secrets, because the model key stays on the host. Once per laptop: install the [tools](#tools) (on Windows used from Git Bash, as [above](#windows); Rust and cargo-deny serve only the [Rust checks](code-style.md#rust), and `gh` is not needed for the app), join that network (for a tailnet, install Tailscale and sign it in yourself, because that is a sign-in to your account), and set up the clone with `just setup` as in [each clone](#each-clone). To fetch branches that are not pushed, add the development machine's clone as a remote once, over SSH: `git remote add dev <machine>:<path of its clone>`. Then, for each branch to try:

1. On the Linux machine, with `YOURTERMS_HOST_INTERFACE` set as [its address](#its-address) says, in the branch's worktree: `just up`, and wait for its line `host listening on <address>:<port>, …`. Check that it names the private address, else the host answers on loopback only; the port is the stack's. Leave it running, and use another terminal for anything else on that machine.
2. On the laptop, get the branch from `<remote>`, `origin` after a push or `dev` without one. When the laptop has no local branch of that name yet: `git fetch <remote> <branch> && git switch --track <remote>/<branch>`. When it has one, such as `main` in a fresh clone, and to bring in new commits later: `git switch <branch> && git pull --ff-only`. Then `pnpm install --frozen-lockfile`.
3. `just desktop`, or `just desktop-debug` for the packaged debug build, which is built on the laptop itself and on a Mac needs [macOS 26 and Xcode 26](#macos). With no stack in the laptop's checkout, the app starts without `--host`, and on a fresh profile it asks for the host's address: `<machine>:<port>`, with the machine's name or address on that network. It keeps the address in its user data, so later it connects by itself. To use another worktree's stack, choose Settings › Agent host › Change address and enter that stack's port.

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

