# Installing YourTerms

YourTerms has two parts. The **agent host** runs your agents on a Linux machine that stays on, at home or in the office; one person, the owner, installs it once. The **app** is what everyone uses to talk to the agents; each person installs it on their own Windows PC and connects it to the agent host.

Both are on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases). An app and an agent host from different releases work together; if one is too old for the other, the app says which one to update.

The commands below write `<version>` where the release's version goes. Put the version from the file name you downloaded in its place, without the angle brackets: for `yourterms-host-2027.1.3-linux-x64.tar.gz` that is `2027.1.3`.

## The agent host

### What the machine needs first

The agent host needs Linux on x64 with systemd and Python 3, and two things set up once per machine, as an administrator:

- **Docker with gVisor.** Docker runs the agents' computers, and gVisor wraps each one in a kernel of its own, so an agent cannot reach the machine through it. Install Docker, nftables and gVisor, from [gVisor's own package source](https://gvisor.dev/docs/user_guide/install/), and register gVisor in Docker; on Ubuntu:

  ```sh
  sudo apt-get update && sudo apt-get install -y docker.io nftables curl gpg
  curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
  sudo apt-get update && sudo apt-get install -y runsc
  sudo runsc install --runtime=runsc -- --allow-suid
  sudo systemctl reload docker
  ```

  Check by hand, because the installer does not: `sudo docker info --format '{{json .Runtimes.runsc}}'` shows `--allow-suid`. Without it, `sudo` fails inside the agents' computers. Other containers on the machine keep running as before.

- **Tailscale.** Your devices reach the agent host over a Tailscale network that holds only your devices and those of the people who use YourTerms with you: install Tailscale on the machine and sign in, as [Tailscale's quickstart](https://tailscale.com/docs/how-to/quickstart) shows. This release asks for no sign-in of its own and does not encrypt the connection itself (Tailscale encrypts it between your devices), so any device that reaches the agent host can read every chat, give your agents work and change your model keys.

### Install it

1. Download `yourterms-host-<version>-linux-x64.tar.gz` from the release.
2. In the folder you downloaded it to, unpack it and run its installer:

   ```sh
   tar xzf yourterms-host-<version>-linux-x64.tar.gz
   cd yourterms-host-<version>-linux-x64
   sudo ./install.sh
   ```

   It needs `sudo` because the agent host runs as a system service under a user of its own, sets the firewall rules that keep the agents' computers off the machine and your network, and keeps its key where only it can read it. That one command is all; it changes nothing else on the machine and restarts no other service or container.

   It checks its own work and ends by printing what you need next:

   ```text
   The YourTerms agent host <version> runs as yourterms-host.service, behind the firewall that keeps the agents' computers off this machine and its network.

   In the app, enter this agent host's address: 100.101.102.103:4711

   Keep a copy of the vault's key, /etc/yourterms/vault.key, apart from the data in /var/lib/yourterms and its backups, such as in your password manager (sudo cat /etc/yourterms/vault.key shows it). Without it, the saved model keys and connections cannot be read back from a backup.
   ```

   Give that address to everyone who installs the app. Keep the key's copy as it says: the agent host encrypts saved model keys and connections with it, so a backup of the data cannot bring them back without that copy, and a backup that holds the key gives them away to whoever gets it.

   If something is missing, such as Docker, gVisor or nftables, the installer stops, names the step and what to do. Without Tailscale on the machine, the agent host answers on the machine only, and the installer says so: set up Tailscale, then run the installer again. From then on the agent host starts by itself whenever the machine starts.

To run the installer again later, such as after setting up Tailscale, run it from the unpacked folder or as `sudo /opt/yourterms/current/install.sh`. It keeps the address, the key and your data.

## The app on Windows

1. Join the owner's Tailscale network on your PC: install Tailscale and sign in as the owner's invitation says. Everyone on that network can reach the agents, so the owner adds only people who use YourTerms together. Ask the owner for the agent host's address, such as `100.101.102.103:4711`.
2. Close YourTerms if it is open, download `YourTerms-Setup-<version>-x64.exe` from the release and run it. It needs no administrator.
3. If Windows says "Windows protected your PC", choose **More info**, then **Run anyway**. Windows warns because this release is not signed yet. Where Smart App Control is on, it can block the installer: it lets an app run that Microsoft's service trusts, and otherwise blocks one that is not signed. Once it blocks an app there is no way to allow just that app, so this release does not run on that PC until YourTerms is signed. On a work PC, a policy can block it too; ask whoever manages the PC.
4. The installer adds YourTerms to the Start menu and the desktop, and opens it.
5. The app asks for the address of your agent host. Enter the address the owner gave you and choose **Connect**. The app remembers it; to change it later, open Settings and choose **Agent host**, then **Change address**.

If you are the owner and just installed the agent host, [add a model key](model-keys.md) next, once, so your agents can answer. Everyone else can start chatting once the owner has done that.

To remove the app, open Windows Settings › Apps, find YourTerms and choose Uninstall. Your app data stays in `%APPDATA%\YourTerms` until you delete it; your agents and chats live on the agent host and are not touched.
