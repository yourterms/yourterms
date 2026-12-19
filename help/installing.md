# Installing YourTerms

YourTerms has two parts. The **agent host** runs your agents on a Linux machine that stays on, at home or in the office; one person, the owner, installs it once. The **app** is what everyone uses to talk to the agents; each person installs it on their own Windows PC and connects it to the agent host.

Both are on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases). An app and an agent host from different releases work together; if one is too old for the other, the app says which one to update.

The commands below write `<version>` where the release's version goes. Put the version from the file name you downloaded in its place, without the angle brackets: for `yourterms-host-2027.1.3-linux-x64.tar.gz` that is `2027.1.3`.

## The agent host

### What the machine needs first

The agent host needs Linux on x64 with systemd and Python 3, and three things that keep each agent's computer sealed off from the machine and from each other. Each step runs once per machine, as an administrator.

- **Docker with gVisor.** Docker runs the agents' computers, and gVisor wraps each one in a kernel of its own. Install Docker, nftables and gVisor, from [gVisor's own package source](https://gvisor.dev/docs/user_guide/install/), and register gVisor in Docker; on Ubuntu:

  ```sh
  sudo apt-get update && sudo apt-get install -y docker.io nftables curl gpg
  curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
  sudo apt-get update && sudo apt-get install -y runsc
  sudo runsc install --runtime=runsc -- --allow-suid
  sudo systemctl reload docker
  ```

  Check by hand, because the installer does not: `sudo docker info --format '{{json .Runtimes.runsc}}'` shows `--allow-suid`. Without it, `sudo` fails inside the agents' computers. Other containers on the machine keep running as before.

- **An address pool.** Each agent's computer gets a network of its own from Docker's address pools, and Docker's default pools run out after about 30. First check: `sudo docker info --format '{{json .DefaultAddressPools}}'`.

  If it prints a pool, check that it has room left: `sudo docker network create yt-pool-check && sudo docker network rm yt-pool-check`. If that works, leave the pool and go on. If it fails with "all predefined address pools have been fully subnetted", the pool is full: follow steps 2 to 4 below, adding only the pool in step 3, as one more entry in the `default-address-pools` list already there.

  If it prints `null`, add a pool:

  1. Read Docker's own bridge with `sudo docker network inspect bridge --format '{{json .IPAM.Config}}'`; its gateway and the prefix of its subnet, such as `172.17.0.1/16`, go into `bip` below, so the bridge stays where it is.
  2. The pool below uses `10.200.0.0` to `10.203.255.255`. If your network or VPN already uses addresses in that range, pick another free range inside `10.0.0.0/8`, which the firewall keeps the agents from reaching.
  3. Add these two keys to `/etc/docker/daemon.json`, beside the `runtimes` key:

     ```json
     "bip": "172.17.0.1/16",
     "default-address-pools": [{ "base": "10.200.0.0/14", "size": 24 }]
     ```

  4. Restart Docker with `sudo systemctl restart docker`. This stops every container on the machine, and only those set to restart `always` or `unless-stopped` start again by themselves. Afterwards, `sudo docker ps -a` lists them all: start any you need that stayed down with `sudo docker start <name>`.

  Check: the first command now prints the pool with your base.

- **The firewall.** It keeps the agents' computers off the machine itself and off your network. The installer sets it up, so there is nothing to do here; it is checked after installing.

### Install it

1. Download `yourterms-host-<version>-linux-x64.tar.gz` from the release.
2. In the folder you downloaded it to, unpack it and run its installer:

   ```sh
   tar xzf yourterms-host-<version>-linux-x64.tar.gz
   sudo ./yourterms-host-<version>-linux-x64/install.sh
   ```

   The installer stops and names the step if Docker does not answer or has no gVisor or no address pool, or nftables is missing. When it is done it says `install: the YourTerms agent host <version> runs as yourterms-host.service; its address: journalctl -u yourterms-host`. From then on the agent host starts by itself whenever the machine starts.

   Check the firewall before your agents start work: `sudo nft list table inet yourterms_agents` shows the table, with rules that drop what the agents' networks (`ytb-*`) send to the machine and to private addresses. If it says the table does not exist, run the installer again.

   Keep a copy of the vault's key, `/etc/yourterms/vault.key` (`sudo cat` shows it), somewhere other than the agent host's data in `/var/lib/yourterms` and its backups, such as your password manager. The agent host encrypts saved model keys and connections with it, so a backup of the data cannot bring them back without that copy, and a backup that holds the key gives them away to whoever gets it.

3. Let your devices reach it. The agent host first listens only on its own machine. Put the machine on a Tailscale network ([Tailscale's quickstart](https://tailscale.com/docs/how-to/quickstart)) that holds only your devices and those of the people who use YourTerms with you; each of them joins it on their PC, as [the app's steps](#the-app-on-windows) say. Pick the machine's Tailscale address (`tailscale ip -4`). This release asks for no sign-in and does not encrypt the connection itself (Tailscale encrypts it between your devices), so any device that reaches the address can read every chat, give your agents work and change your model keys. Then run `sudo systemctl edit yourterms-host`, add these two lines with that address, save, and run `sudo systemctl restart yourterms-host`:

   ```ini
   [Service]
   Environment=YOURTERMS_HOST_INTERFACE=<address>
   ```

4. Find the address to give the app. `sudo journalctl -u yourterms-host -g 'host listening on' -n 1 --no-pager` shows the latest start's line, such as `host listening on 127.0.0.1:4711, 100.101.102.103:4711`. Take only the entry with the address you set in step 3, with its port: here `100.101.102.103:4711`. Give this address to everyone who installs the app.

## The app on Windows

1. Join the owner's Tailscale network on your PC: install Tailscale and sign in as the owner's invitation says. Everyone on that network can reach the agents, so the owner adds only people who use YourTerms together. Ask the owner for the agent host's address, such as `100.101.102.103:4711`.
2. Close YourTerms if it is open, download `YourTerms-Setup-<version>-x64.exe` from the release and run it. It needs no administrator.
3. If Windows says "Windows protected your PC", choose **More info**, then **Run anyway**. Windows warns because this release is not signed yet. Where Smart App Control is on, it can block the installer: it lets an app run that Microsoft's service trusts, and otherwise blocks one that is not signed. Once it blocks an app there is no way to allow just that app, so this release does not run on that PC until YourTerms is signed. On a work PC, a policy can block it too; ask whoever manages the PC.
4. The installer adds YourTerms to the Start menu and the desktop, and opens it.
5. The app asks for the address of your agent host. Enter the address the owner gave you and choose **Connect**. The app remembers it; to change it later, open Settings and choose **Agent host**, then **Change address**.

If you are the owner and just installed the agent host, [add a model key](model-keys.md) next, once, so your agents can answer. Everyone else can start chatting once the owner has done that.

To remove the app, open Windows Settings › Apps, find YourTerms and choose Uninstall. Your app data stays in `%APPDATA%\YourTerms` until you delete it; your agents and chats live on the agent host and are not touched.
