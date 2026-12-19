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

- **An address pool.** Each agent's computer gets a network of its own, and Docker's default pools run out after about 30. First check: `sudo docker info --format '{{json .DefaultAddressPools}}'`. If it prints a pool, leave it and go on. Only if it prints `null`:

  1. Read Docker's own bridge with `sudo docker network inspect bridge --format '{{json .IPAM.Config}}'`; its gateway and the prefix of its subnet, such as `172.17.0.1/16`, go into `bip` below, so the bridge stays where it is.
  2. The pool below uses `10.200.0.0` to `10.203.255.255`. If your network or VPN already uses addresses in that range, pick another free range inside `10.0.0.0/8`, which the firewall keeps the agents from reaching.
  3. Add these two keys to `/etc/docker/daemon.json`, beside the `runtimes` key:

     ```json
     "bip": "172.17.0.1/16",
     "default-address-pools": [{ "base": "10.200.0.0/14", "size": 24 }]
     ```

  4. Run `sudo systemctl restart docker`. The restart stops the machine's running containers; those set to restart start again.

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

3. Let your devices reach it. The agent host first listens only on its own machine. Put the machine and every PC that runs the app on a Tailscale network that holds only your devices and those of the people who use YourTerms with you, and pick the machine's Tailscale address (`tailscale ip -4`). This release asks for no sign-in and does not encrypt the connection itself (Tailscale encrypts it between your devices), so any device that reaches the address can read every chat, give your agents work and change your model keys. Then run `sudo systemctl edit yourterms-host`, add these two lines with that address, save, and run `sudo systemctl restart yourterms-host`:

   ```ini
   [Service]
   Environment=YOURTERMS_HOST_INTERFACE=<address>
   ```

4. Find the address to give the app. `sudo journalctl -u yourterms-host -g 'host listening on' -n 1 --no-pager` shows the latest start's line, such as `host listening on 127.0.0.1:4711, 100.101.102.103:4711`. Take only the entry with the address you set in step 3, with its port: here `100.101.102.103:4711`.

## The app on Windows

1. Close YourTerms if it is open, download `YourTerms-Setup-<version>-x64.exe` from the release and run it. It needs no administrator.
2. If Windows says "Windows protected your PC", choose **More info**, then **Run anyway**. Windows warns because this release is not signed yet. If Windows blocks it with no way to go on, Smart App Control or a work PC's policy is blocking apps that are not signed. Smart App Control makes no exception for one app, so this release does not run on a PC where it is on until YourTerms is signed; on a work PC, ask whoever manages it.
3. The installer adds YourTerms to the Start menu and the desktop, and opens it.
4. The app asks for the address of your agent host. Enter the address from step 4 above and choose **Connect**. The app remembers it; to change it later, open Settings and choose **Agent host**, then **Change address**.

If you are the owner and just installed the agent host, [add a model key](model-keys.md) next, once, so your agents can answer. Everyone else can start chatting once the owner has done that.

To remove the app, open Windows Settings › Apps, find YourTerms and choose Uninstall. Your app data stays in `%APPDATA%\YourTerms` until you delete it; your agents and chats live on the agent host and are not touched.
