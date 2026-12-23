# Installing YourTerms

YourTerms has two parts. The **agent host** runs your agents on a Linux machine that stays on, at home or in the office; one person, the owner, installs it once. The **app** is what everyone uses to talk to the agents; each person installs it on their own Windows PC or Mac and connects it to the agent host.

The agent host installs with one command, which downloads it from the [YourTerms releases page](https://github.com/yourterms/yourterms/releases); the app's installers are on that page, the newest release at the top. An app and an agent host from different releases work together; if one is too old for the other, the app says which one to update.

The file names below write `<version>` where the release's version goes: on the releases page they carry it, such as `YourTerms-Setup-2027.1.3-x64.exe`. In a command, put the version from the file name you downloaded in its place, without the angle brackets: for `yourterms-host-2027.1.3-linux-x64.tar.gz` that is `2027.1.3`.

## The agent host

### What the machine needs first

The agent host needs Linux on x64 with systemd and Python 3, and two things set up once per machine, as an administrator:

- **Docker with gVisor.** Docker runs the agents' computers, and gVisor wraps each one in a kernel of its own, so an agent cannot reach the machine through it. Install Docker, nftables, iproute2 (whose `ip` command the agent host reads the machine's routes with) and gVisor, from [gVisor's own package source](https://gvisor.dev/docs/user_guide/install/), and register gVisor in Docker. If Docker is already installed from Docker's own packages, keep it: when `dpkg-query -W -f '${Status}' docker-ce` prints `install ok installed`, leave `docker.io` out of the first line below, because Ubuntu's `docker.io` cannot be installed beside it. On Ubuntu:

  ```sh
  sudo apt-get update && sudo apt-get install -y docker.io nftables iproute2 curl gpg
  curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
  sudo apt-get update && sudo apt-get install -y runsc
  sudo runsc install --runtime=runsc -- --allow-suid
  sudo systemctl reload docker
  ```

  Check by hand, because the installer does not: `sudo docker info --format '{{json .Runtimes.runsc}}'` shows `--allow-suid`. Without it, `sudo` fails inside the agents' computers. Other containers on the machine keep running as before.

- **Tailscale.** Your devices reach the agent host over a Tailscale network that holds only your devices and those of the people who use YourTerms with you: install Tailscale on the machine and sign in, as [Tailscale's quickstart](https://tailscale.com/docs/how-to/quickstart) shows. This release asks for no sign-in of its own and does not encrypt the connection itself (Tailscale encrypts it between your devices), so any device that reaches the agent host can read every chat, give your agents work and change your model keys.

### Install it

To install the agent host for the first time, run this on the machine, as the user you log in with rather than as root:

```sh
curl -fsSL https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh | sh
```

That installs from the **Stable** channel, the releases the maintainer has promoted, and saves it as the agent host's channel. To install from **Latest** instead, which gets every release as soon as it is published, put `YOURTERMS_CHANNEL=latest` before `sh` ([channels](updating.md#with-the-update-command)):

```sh
curl -fsSL https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh | YOURTERMS_CHANNEL=latest sh
```

If no release has been promoted to Stable, the first command installs nothing: it prints `No release is on the Stable channel yet` and shows the second.

On a machine that has the agent host already, either command does not install: it updates, without asking, to the newest release of the agent host's saved channel, Stable when none is saved. With `YOURTERMS_CHANNEL`, it saves that channel first, also when no newer release is there to install ([running it again](updating.md#with-the-update-command)).

The command first checks that the commands the agent host needs are installed, such as Docker, gVisor's `runsc` and nftables; whether they work, the installer checks later. If any is missing, it prints `Missing on this machine:` with the commands that install them, and downloads nothing. Then it finds the newest release of your channel, checks that YourTerms signed its list of files and that the download is the file the list gives, and stops before anything is installed if either check fails. Only then does it ask for your password for `sudo` and run the release's own installer.

The installer needs `sudo` because the agent host runs as a system service under a user of its own, sets the firewall rules that keep the agents' computers off the machine and your network, and keeps its key where only it can read it. It leaves Docker's settings alone and restarts neither Docker nor any other container on the machine.

It checks its own work and prints what you need next:

```text
The YourTerms agent host <version> runs as yourterms-host.service, behind the firewall that keeps the agents' computers off this machine and its network.

In the app, enter this agent host's address: 100.101.102.103:4711

Keep a copy of the vault's key, /etc/yourterms/vault.key, apart from the data in /var/lib/yourterms and its backups, such as in your password manager (sudo cat /etc/yourterms/vault.key shows it). Without it, the saved model keys and connections cannot be read back from a backup.
```

Give that address to everyone who installs the app. If an address was set for the agent host before, by an earlier install or by hand (with `sudo systemctl edit yourterms-host`, or in the service's file itself), the installer keeps it and prints that one, so check that it is this machine's Tailscale address (`tailscale ip -4`) before you share it. Keep the key's copy as it says: the agent host encrypts saved model keys and connections with it, so a backup of the data cannot bring them back without that copy, and a backup that holds the key gives them away to whoever gets it.

With no address set before and no Tailscale on the machine, the agent host answers on the machine only, and the installer says so: set up Tailscale, then run the installer again. From then on the agent host starts by itself whenever the machine starts.

Last, the command prints the one line that turns nightly updates on, `sudo systemctl enable --now yourterms-host-update.timer`. They stay off until you run it: whether the agent host updates itself, without asking, is your choice ([updating](updating.md#the-agent-host)). Running the command again updates the agent host at once.

To run the installer again, such as after setting up Tailscale, run `sudo /opt/yourterms/current/install.sh`. It keeps the address, the key and your data.

#### By hand

To install a release without the command, such as an older one, download `yourterms-host-<version>-linux-x64.tar.gz` from the release. If the agent host is installed already, first turn nightly updates off and wait for one that is running, as step 1 of [going back after the update command](updating.md#going-back-after-the-update-command) shows, so none replaces the version you install. Then, in the folder you downloaded it to, unpack it and run its installer:

```sh
tar xzf yourterms-host-<version>-linux-x64.tar.gz
cd yourterms-host-<version>-linux-x64
sudo ./install.sh
```

Unlike the command, this checks no signature, and it writes no channel: the update command keeps the channel saved before, or takes Stable when none is saved ([channels](updating.md#with-the-update-command)). The installer ends as above, and leaves nightly updates as they were. If you had them on and the version you installed is the newest of your channel, turn them on again with `sudo systemctl enable --now yourterms-host-update.timer`; if it is an older one, leave them off, because the next nightly update would install the newer release again.

### If the installer stops

What stopped tells you what to do:

- `Missing on this machine:` comes from the command, before it downloads anything: install what it lists with the commands it prints, then run the command again.
- `Stopped:` and a reason comes from the command before the installer runs: the release failed a check, a download failed, `sudo` refused, or the machine is not one the agent host runs on. Nothing was installed; fix the reason and run the command again.
- `Not finished:` comes from the command after the installer stopped, with the installer's own `install:` line and its reason above it. (On a machine that has the agent host, it comes after the update instead, whose `update:` lines above say what happened, as [updating](updating.md#with-the-update-command) explains.) The release may already be in `/opt/yourterms` and the agent host not started. Fix the reason as below, then run `sudo /opt/yourterms/current/install.sh` if `/opt/yourterms/current` exists, or the command again if it does not. Running the command again on a machine where the release is in place hands over to the update, which installs only a newer release.

What to do for each of the installer's reasons:

- **Docker does not answer:** start it with `sudo systemctl start docker`, check that `sudo docker info` answers, and run the installer again.
- **No gVisor runtime, nftables or `ip` missing:** do the Docker with gVisor step [above](#what-the-machine-needs-first), then run the installer again.
- **The vault exists but its key does not:** put back your copy of the key at `/etc/yourterms/vault.key` and run the installer again. Without a copy, the saved model keys and connections cannot be read again. To start over without them, set the vault aside with `sudo mv /var/lib/yourterms/runner/vault.db /var/lib/yourterms/runner/vault.db.lost` and run the installer again, which makes a new key; then keep a copy of that key, enter your model keys again and add your connections again in the app.
- **The host did not answer within 30 seconds:** `sudo journalctl -u yourterms-host -n 50 --no-pager` says why; fix that and run the installer again.
- **The firewall's table is not loaded:** run `sudo systemctl restart yourterms-agent-firewall`, then the installer again.
- **A command failed:** its own output, just above, says why.

### If an agent's computer cannot be made

The agent host gives each agent's computer a small network of its own, from the addresses `10.213.0.0` to `10.213.255.255`, skipping any this machine already uses. If your network or a VPN uses all of that range, the agent host cannot make a new agent's computer, and its log says `No free /28 is left` and names a range nothing on the machine uses at that moment, found the way the agent host finds its networks. Then give it that range:

1. Print the range the agent host named:

   ```sh
   sudo journalctl -u yourterms-host --no-pager | grep -o 'YOURTERMS_AGENT_SUBNETS=[0-9./]*' | tail -n 1
   ```

   It prints a line such as `YOURTERMS_AGENT_SUBNETS=172.29.0.0/16`. If the log says `No private /16 is free on this machine either`, every private range is in use, and only freeing one, such as by leaving a VPN, helps.
2. Run `sudo systemctl edit yourterms-host`, add these two lines, the second one being the line step 1 printed after `Environment=`, and save:

   ```ini
   [Service]
   Environment=YOURTERMS_AGENT_SUBNETS=172.29.0.0/16
   ```

3. Run `sudo systemctl restart yourterms-host`. If you had no agent yet, the agent host makes your first agent, Assistant, as it starts, and it appears in the app: do not make another. If you already had agents and only a new one failed, make it again with **New agent**.

### Removing the agent host

First turn nightly updates off and wait for one that is running, as step 1 of [going back after the update command](updating.md#going-back-after-the-update-command) shows, so no update puts the agent host back meanwhile. Then stop the agent host and its agents' computers, and remove it and its settings, the address and the channel included, with the block below. It always stops the agent host and its computers first; the firewall comes off only after them, so no agent's computer runs without it. If another YourTerms on this machine, such as a developer's, still uses the firewall, leave out the one line `sudo python3 /opt/yourterms/current/host-firewall.py remove`.

```sh
sudo systemctl disable --now yourterms-host
sudo docker ps -q --filter label=yourterms.stack=yourterms | xargs -r sudo docker stop
sudo python3 /opt/yourterms/current/host-firewall.py remove
sudo rm -rf /etc/systemd/system/yourterms-host.service /etc/systemd/system/yourterms-host.service.d /etc/systemd/system/yourterms-host-update.service /etc/systemd/system/yourterms-host-update.timer /usr/local/sbin/yourterms-host-update /etc/yourterms/channel
sudo systemctl daemon-reload
sudo rm -rf /opt/yourterms
```

Your agents, their chats and the rest of the agent host's data stay in `/var/lib/yourterms`, an update's backup of them in `/var/lib/yourterms-backups`, the agents' computers in Docker, stopped, and the vault's key in `/etc/yourterms/vault.key`, so installing again brings them all back. Delete the key only together with the data, never before: an install over that data needs it. To delete them all, which cannot be undone:

```sh
label=label=yourterms.stack=yourterms
sudo docker ps -aq --filter "$label" | xargs -r sudo docker rm -f
sudo docker network ls -q --filter "$label" | xargs -r sudo docker network rm
sudo docker volume ls -q --filter "$label" | xargs -r sudo docker volume rm -f
sudo docker image ls -q --filter "$label" | sort -u | xargs -r sudo docker image rm -f
sudo rm -rf /var/lib/yourterms /var/lib/yourterms-backups /etc/yourterms/vault.key
sudo userdel yourterms
sudo rmdir --ignore-fail-on-non-empty /etc/yourterms
```

## The app on Windows

1. Join the owner's Tailscale network on your PC: install Tailscale and sign in as the owner's invitation says. Everyone on that network can reach the agents, so the owner adds only people who use YourTerms together. Ask the owner for the agent host's address, such as `100.101.102.103:4711`.
2. If YourTerms is already on this PC, first deal with files attached to messages you haven't sent: Setup and uninstalling close YourTerms, and those files are lost, even in a saved draft, whose text alone stays. Send those messages, or keep your own copy of each file to attach again afterwards. Then, if you run YourTerms 2026.12.1 or 2026.12.2, uninstall it, as [updating the app](updating.md#before-you-update) says.
3. Download `YourTerms-Setup-<version>-x64.exe` from the newest release on the [releases page](https://github.com/yourterms/yourterms/releases) and run it. It needs no administrator.
4. If Windows says "Windows protected your PC", choose **More info**, then **Run anyway**. Windows warns because this release is not signed yet. Where Smart App Control is on, it can block Setup: it lets an app run that Microsoft's service trusts, and otherwise blocks one that is not signed. Once it blocks an app there is no way to allow just that app, so this release does not run on that PC until YourTerms is signed. On a work PC, a policy can block it too; ask whoever manages the PC.
5. Setup shows a small animation for a few seconds while it installs YourTerms for you alone, into `%LOCALAPPDATA%\YourTerms`, adds it to the Start menu and the desktop, and opens it. Running Setup again later closes YourTerms if it runs and installs it afresh, which also repairs an install that no longer opens.
6. The app asks for the address of your agent host. Enter the address the owner gave you and choose **Connect**. The app remembers it; to change it later, open Settings and choose **Agent host**, then **Change address**.

If you are the owner and just installed the agent host, [add a model key](model-keys.md) next, once, so your agents can answer. Everyone else can start chatting once the owner has done that.

To remove the app, first send any message you haven't sent that has files attached, or keep your own copy of each file, as step 2 says; then open Windows Settings › Apps, find YourTerms and choose Uninstall; it closes YourTerms if it runs. Your app data stays in `%APPDATA%\YourTerms` until you delete it; your agents and chats live on the agent host and are not touched.

## The app on a Mac

The app runs on a Mac with Apple silicon and macOS 13 or later. To check, choose Apple menu › About This Mac: the **Chip** line shows an Apple chip name, such as Apple M1. An Intel Mac shows **Processor** instead.

Already have YourTerms on your Mac? [Update it](updating.md#the-app-on-a-mac) instead.

1. Join the owner's Tailscale network on your Mac and get the agent host's address, as in step 1 [for Windows](#the-app-on-windows).
2. Download `YourTerms-<version>-arm64.dmg` from the newest release on the [releases page](https://github.com/yourterms/yourterms/releases) and open it.
3. In the window that opens, drag YourTerms onto the Applications folder. Close the window and eject YourTerms in the Finder's sidebar.
4. Open YourTerms from the Applications folder. macOS does not open it and says that Apple cannot check it for malicious software. Close the message without moving YourTerms to the Trash: on macOS 15 and later, choose **Done**.
5. Open System Settings › Privacy & Security and scroll down to Security, where it says YourTerms was blocked. Choose **Open** or **Open Anyway**, whichever is there. When macOS asks again, choose **Open Anyway** or **Open**, and enter your Mac's login password if asked.
6. If the app asks for the address of your agent host, enter the address the owner gave you and choose **Connect**. To change it later, open YourTerms › Settings… (⌘,) and choose **Agent host**, then **Change address**.

Steps 4 and 5 come the first time each version of YourTerms you download yourself opens, because this release is not yet notarized: Apple has not checked it for malicious software ([Apple's explanation](https://support.apple.com/en-us/102445)). After that, the version opens like any other app, and a version YourTerms installs itself as an update skips these steps. The button shows for about an hour after step 4: if neither **Open** nor **Open Anyway** is there, open YourTerms from the Applications folder again and go back to Privacy & Security. Since macOS 15, Control-click › Open no longer skips these steps. On a work Mac, a policy can block the app; ask whoever manages the Mac.

If you are the owner and just installed the agent host, [add a model key](model-keys.md) next, once, so your agents can answer. Everyone else can start chatting once the owner has done that.

To remove the app, quit YourTerms and drag it from the Applications folder to the Trash. Your app data stays in `~/Library/Application Support/YourTerms` until you delete it; your agents and chats live on the agent host and are not touched.
