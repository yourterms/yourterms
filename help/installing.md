# Installing YourTerms

YourTerms has two parts. The **agent host** runs your agents on a Linux machine that stays on, at home or in the office; one person, the owner, installs it once. The **app** is what everyone uses to talk to the agents; each person installs it on their own Windows PC and connects it to the agent host.

Both come from the same release, on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases). Take the agent host and the app from the same release, because an app and an agent host of different versions may not connect ([Updating YourTerms](updating.md)).

## The agent host

The agent host needs a Linux machine on x64 with systemd and Python 3, and two one-time steps on that machine, each run as an administrator with `sudo`: [Docker and gVisor](https://github.com/yourterms/yourterms/blob/main/docs/install.md#docker-and-gvisor), which keep each agent's computer sealed off from the machine, and an [address pool](https://github.com/yourterms/yourterms/blob/main/docs/install.md#address-pools), which gives each agent's computer a network of its own.

1. Download `yourterms-host-<version>-linux-x64.tar.gz` from the release.
2. In the folder you downloaded it to, unpack it and run its installer:

   ```sh
   tar xzf yourterms-host-<version>-linux-x64.tar.gz
   sudo ./yourterms-host-<version>-linux-x64/install.sh
   ```

   If a step is missing, the installer stops and names it. When it is done it says `install: the YourTerms agent host <version> runs as yourterms-host.service`. From then on the agent host starts by itself whenever the machine starts.

3. Let your devices reach it. The agent host first listens only on its own machine. Pick the machine's address on a private network that your devices are on and nobody else is, such as your home network or a Tailscale network, because the agent host asks for no sign-in: anyone who can reach that address can use your agents. Then run `sudo systemctl edit yourterms-host`, add these two lines with that address, save, and run `sudo systemctl restart yourterms-host`:

   ```ini
   [Service]
   Environment=YOURTERMS_HOST_INTERFACE=<address>
   ```

4. Find the address to give the app: `journalctl -u yourterms-host` shows a line `host listening on <address>:<port>`. The part after `listening on`, such as `192.168.1.20:4711`, is what each app asks for.

## The app on Windows

1. Close YourTerms if it is open, download `YourTerms-Setup-<version>-x64.exe` from the release and run it. It needs no administrator.
2. If Windows says "Windows protected your PC", choose **More info**, then **Run anyway**. Windows warns because this release is not signed yet. If Windows blocks it with no way to go on, as some work PCs do, ask whoever manages the PC.
3. The installer adds YourTerms to the Start menu and the desktop, and opens it.
4. The app asks for the address of your agent host. Enter the address from step 4 above and choose **Connect**. The app remembers it; to change it later, open Settings and choose **Agent host**, then **Change address**.

Your agents need an AI model before they can answer: [add a model key](model-keys.md) next.

To remove the app, open Windows Settings › Apps, find YourTerms and choose Uninstall. Your app data stays in `%APPDATA%\YourTerms` until you delete it; your agents and chats live on the agent host and are not touched.
