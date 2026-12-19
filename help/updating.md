# Updating YourTerms

New releases appear on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases). The agent host updates with one command; the app on Windows by running the newer installer.

You can update the agent host and the apps separately. If one is too old for the other, the app says so: "This app is too old for your agent host. Update the app to connect." or "Your agent host is too old for this app. Update the agent host to connect."

## The agent host

Nothing installs without you: the agent host updates when you run its update command, or each night once you turn that on.

```sh
sudo yourterms-host-update --check   # says whether a newer release is out
sudo yourterms-host-update           # says what is new, asks, then updates
```

It takes a release only when it is newer than the one you run, and only when YourTerms signed it for your channel: on stable releases, the default, it takes only a release the maintainer promoted and signed; on every release, also each new release with the signature it is published with. If that check fails, it installs nothing. It gives the replies your agents are writing up to a minute to finish, backs up your data to `/var/lib/yourterms-backups`, and installs the new release. If the new release does not start, it puts back the release and the data you had, and says so. Your agents, chats, address setting and model keys stay. The backup holds no vault key, so keep your own copy of `/etc/yourterms/vault.key`, as the installer told you.

- **Every release, not only stable ones:** `echo latest | sudo tee /etc/yourterms/channel`. Deleting that file goes back to stable releases, which the maintainer promotes once a release has run on the latest channel for a while.
- **Each night:** `sudo systemctl enable --now yourterms-host-update.timer` updates between 04:00 and 05:00; `sudo systemctl disable --now yourterms-host-update.timer` stops that.

### Going back after the update command

The update keeps the release you had in `/opt/yourterms/<version>` and your data from before the update in `/var/lib/yourterms-backups/<version>`. `sudo ls /var/lib/yourterms-backups` shows that version; put it in place of `2027.1.3` below and run the whole block, which stops at the first step that fails and starts the older release only once your data from before the update is back:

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

Your chats from after the update stay only in `/var/lib/yourterms.after-update`, which the older release may not be able to open. If the block stopped after moving your data aside, `sudo mv -T /var/lib/yourterms.after-update /var/lib/yourterms` puts it back.

### By hand

Before you install by hand, check two things:

1. **That no agent is working.** The installer restarts the agent host, which cuts off every reply in progress.
2. **A way back.** Installing by hand keeps no backup, and a newer release may store your data in a way an older one cannot read. If you might want to go back to the version you have, stop the agent host and copy its data first, into a new folder named after the time:

   ```sh
   sudo systemctl stop yourterms-host
   backup=/var/lib/yourterms.before-update-$(date +%Y%m%d-%H%M%S)
   sudo cp -a /var/lib/yourterms "$backup"
   echo "$backup"
   ```

   Note the folder name the last line prints: it is the copy to put back.

Then install the newer release exactly as the first time: download it, unpack it and run its installer, as [installing the agent host](installing.md#install-it) shows. Your address setting and model keys stay.

Your agents, their chats and their computers stay: the new release carries your data forward, also across releases you skipped. A reply cut off by the restart keeps what it wrote so far, and you can ask the agent to go on. A command an agent left running in the background may keep running through the restart; the agent host picks it up again and the agent gets its result when it ends.

### Going back to an older release

Run the older release's installer from its download, as [installing the agent host](installing.md#install-it) shows: in the folder where you unpacked it, or after downloading and unpacking it again,

```sh
sudo ./yourterms-host-<older version>-linux-x64/install.sh
```

If a release since then stored your data in a newer way, the older agent host does not start on it and the installer says the host did not start; `journalctl -u yourterms-host` then says the database "is at storage version …, which a newer host wrote". Your data is left as it is. Put back the copy you made before the update, with the folder name you noted in place of `<your copy>`, and run the installer again:

```sh
sudo systemctl stop yourterms-host
sudo mv /var/lib/yourterms /var/lib/yourterms.after-update-$(date +%Y%m%d-%H%M%S)
sudo mv <your copy> /var/lib/yourterms
sudo ./yourterms-host-<older version>-linux-x64/install.sh
```

Your chats from after the update stay only in the `yourterms.after-update-…` folder, which the older release cannot open.

## The app on Windows

Close YourTerms and run the newer release's installer, as [installing the app](installing.md#the-app-on-windows) shows. It replaces the app and keeps your app data. If YourTerms is still open, the installer stops and asks you to close it and run the installer again.
