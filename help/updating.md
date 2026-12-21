# Updating YourTerms

New releases appear on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases). The agent host updates with one command, and each night once you turn that on. The app on Windows downloads a new version by itself and installs it when you select **Restart to update**, or, with **Automatic updates** on, once you have been away from the computer; you can also update it by hand by running the newer installer. On a Mac, a signed release does the same, and you can replace the app with the one in the newer disk image.

You can update the agent host and the apps separately. If one is too old for the other, the app says so: "This app is too old for your agent host. Update the app to connect." or "Your agent host is too old for this app. Update the agent host to connect."

## The agent host

Nothing installs without you: the agent host updates when you run its update command or the install command again, or each night once you turn that on. Your agents, their chats and their computers stay: a new release carries your data forward, also across releases you skipped. Your address setting and model keys stay too.

Whichever way you update, the agent host stops and starts again. Replies your agents are still writing get up to a minute to finish first; one still running after that is interrupted, keeps what it wrote, and you can ask the agent to go on. A command an agent left running in the background may keep running through the restart; the agent host picks it up again and the agent gets its result when it ends.

### With the update command

```sh
sudo yourterms-host-update --check   # shows whether a newer release is out
sudo yourterms-host-update           # shows it, asks, then updates
```

Both show the newer release's version, the version you run and a link to the release's page. Before you answer `y`, open that link: if the release's notes have a **Before you update** section, do what it says first.

Which release it takes depends on your channel. **Stable**, the default, takes only releases the maintainer has promoted to stable. **Latest** takes the newest release as soon as it is published, before the maintainer promotes it. The [install command](installing.md#install-it) writes the channel you installed from to `/etc/yourterms/channel`; to change it, run `echo latest | sudo tee /etc/yourterms/channel` or `echo stable | sudo tee /etc/yourterms/channel`. A missing file means Stable. On either channel, the command takes a release only when it is newer than the one you run and carries a valid YourTerms signature for that channel; otherwise it installs nothing.

The command backs up your data to `/var/lib/yourterms-backups`, then installs the new release. If the new release does not start, it tries to bring back the release and the data you had:

- `update: the host runs <version> again, on the data as it was` means that worked.
- `… did not start again …` means the release you had did not start either. The message says what systemd reports of the agent host and where your data is; follow [If the installer stops](installing.md#if-the-installer-stops) for what the installer printed above it.

The backup holds no vault key, so keep your own copy of `/etc/yourterms/vault.key`, as the installer told you.

To update each night between 04:00 and 05:00, run `sudo systemctl enable --now yourterms-host-update.timer`, the line the install command prints at its end. Each night the agent host then runs `sudo yourterms-host-update --yes`, which installs a newer release without asking, so you see no **Before you update** section first. `sudo systemctl disable --now yourterms-host-update.timer` stops that. Installing again, by hand or with a newer release, leaves it as you set it; `systemctl is-enabled yourterms-host-update.timer` shows it: `enabled` when it is on.

Running the [install command](installing.md#install-it) again on a machine that has the agent host does the same as `sudo yourterms-host-update --yes`: it says so, then updates without asking. With `YOURTERMS_CHANNEL=latest` or `YOURTERMS_CHANNEL=stable`, it first writes that channel to `/etc/yourterms/channel`, so the agent host follows it from then on, also when no newer release is there to install; without one, it keeps the channel you are on.

### Going back after the update command

The update keeps the release you had in `/opt/yourterms/<version>` and your data from before the update in `/var/lib/yourterms-backups/<version>`; your chats since the update are then set aside.

1. Turn nightly updates off and wait until an update that is running has finished, so none moves your data meanwhile. The block below waits for a nightly one; one you started yourself in a terminal, with `sudo yourterms-host-update` or the install command, let finish there. Start none until you are done:

   ```sh
   sudo systemctl disable --now yourterms-host-update.timer
   while [ "$(systemctl show -p ActiveState --value yourterms-host-update.service)" = activating ]; do sleep 5; done
   ```

2. `sudo ls /var/lib/yourterms-backups` shows the version you had. Put it in place of `2027.1.3` below and run the whole block. It stops at the first step that fails, refuses to start while an update holds its lock, and starts the older release only once your data from before the update is back:

   ```sh
   v=2027.1.3
   sudo flock -n /run/lock/yourterms-update sh -eu -c '
     test -x "/opt/yourterms/$1/install.sh"
     test -f "/var/lib/yourterms-backups/$1/runner/runner.db"
     test ! -e /var/lib/yourterms.after-update
     systemctl stop yourterms-host
     mv -T /var/lib/yourterms /var/lib/yourterms.after-update
     mv -T "/var/lib/yourterms-backups/$1" /var/lib/yourterms
     "/opt/yourterms/$1/install.sh"
   ' undo "$v"
   ```

3. If it stopped before the line `"/opt/yourterms/$1/install.sh"`:
   - Before the first `mv -T`, nothing moved.
   - At the second `mv -T`, `/var/lib/yourterms` does not exist and the agent host is stopped. Only then, `sudo mv -T /var/lib/yourterms.after-update /var/lib/yourterms` puts your data back.

4. If the older release's installer stopped, after both moves, keep both folders as they are: your data from before the update is in `/var/lib/yourterms`, the data since in `/var/lib/yourterms.after-update`. Fix what the installer reported, as [If the installer stops](installing.md#if-the-installer-stops) says, then run `sudo "/opt/yourterms/$v/install.sh"` again on its own.

Once the installer ends with `runs as yourterms-host.service`, `sudo rm -rf /var/lib/yourterms.after-update` deletes the data from after the update, which the older release may not be able to open. If you turn nightly updates back on, the next one can install the release you just went back from.

### By hand

Before you install by hand, make a way back: installing by hand keeps no backup, and a newer release may store your data in a way an older one cannot read. If you might want to go back to the version you have, first turn nightly updates off and wait for a running one, as step 1 of [going back after the update command](#going-back-after-the-update-command) shows, so none changes the data while you copy it. Then stop the agent host and copy its data, into a new folder named after the time:

```sh
sudo systemctl stop yourterms-host
backup=/var/lib/yourterms.before-update-$(date +%Y%m%d-%H%M%S)
sudo cp -a /var/lib/yourterms "$backup"
echo "$backup"
```

Note the folder name the last line prints: it is the copy to put back.

Then install the newer release by hand: download it, unpack it and run its installer, as [installing by hand](installing.md#by-hand) shows, which first turns nightly updates off and waits for a running one, and says when to turn them on again.

### Going back to an older release

First turn nightly updates off and wait for a running one, as step 1 of [going back after the update command](#going-back-after-the-update-command) shows, and leave them off while you run the older release, because the next nightly update would install the newer release again. Then run the older release's installer from its download, as [installing by hand](installing.md#by-hand) shows: in the folder where you unpacked it, or after downloading and unpacking it again,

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

When a newer version is out, YourTerms downloads it in the background, whether or not **Automatic updates** is on, and checks that the file matches the release. The installer is about a hundred megabytes, downloaded on any connection, metered ones included; if no data comes for a minute the download stops, and the next try starts over. Once downloaded it stays on disk across launches until it is installed, replaced by a newer version, or removed because a check no longer offers it. Closing and opening YourTerms again does not install it: select **Restart to update**.

Meanwhile a small icon at the bottom of the bar on the left, above your picture, fills a circle as the download comes in; point at it to see how far it is. In a narrow window that bar is in the sidebar: select **Open sidebar** to see it. Once the update is ready, pointing at the icon says **Restart to update to** the new version: select it, and YourTerms closes and opens again on the new version by itself, usually within seconds, longer while its files are still in use, with its window where it was and the agent you had open. If your screens changed meanwhile, the window is moved onto one; if that agent is gone, YourTerms opens on your primary agent. Nothing closes because a download finished: YourTerms waits for you, or, with **Automatic updates** on, until you have been away. Your agents keep working on the agent host meanwhile, and a reply in progress goes on when YourTerms is back. Your app data and your saved draft text stay.

Restarting removes the files attached to messages you haven't sent, earlier drafts included, so while there are some, YourTerms asks **Restart to update?** first: send them, or attach them again afterwards, and select **Restart**, or **Cancel** to keep them. It also asks if you attach a file while it is restarting, before it closes. If a newer version turns up while it asks, the question closes, and you choose again for the new one.

If an update fails, the icon turns red and says **Couldn't update** to that version. Selecting it, or **Try again** in Settings › Updates, checks for the release afresh: if it finds the same version, as signed before, it downloads it again; if the release changed, or a newer one is out, that is what you see next, and a version that failed to install may need **Try again** once more. What happens without it depends on whether YourTerms had started installing that version:

- If it hadn't, because the download failed or didn't match what YourTerms signed, or YourTerms couldn't get the update ready to install, nothing changed, and YourTerms downloads that version again by itself at its next check. If YourTerms couldn't get the update ready, closing other programs that may be using YourTerms' files can help; then select **Try again**.
- Once YourTerms has gone on to install a version, it never tries that version again by itself, even with Automatic updates on and after a restart: if the installer couldn't start, the update didn't finish, or a later try of that version fails in any way, it waits for **Try again**. That downloads it, if the check finds it as signed before, and then it installs only when you select **Restart to update**, not by itself while you are away. A newer version still downloads as usual.

Settings › Updates also has:

- **Release channel:** **Stable**, the default, gets selected releases, usually after they have run on Latest for a few days, so it is more reliable. **Latest** checks for the newest release, pre-releases included.
- **Automatic updates:** off until you turn it on. It decides only whether YourTerms restarts by itself; downloading happens either way. When it is on, a downloaded update also installs without asking, once you have been away from the computer for 10 minutes, and not while a message you haven't sent, an earlier draft included, has files attached; not a version that failed to install before, which waits for **Restart to update**.

Settings › Updates shows the same as the icon, in words, with the same **Restart to update** and **Try again**, and you can select and copy what it says. If an update fails, it says what happened, with **Try again**. If YourTerms closed to install an update and opened again on the old version, Settings says the update didn't finish once it finds that version again: select **Try again**, and if that fails too, close anything that might use YourTerms' files, or install it by hand as below.

If YourTerms closed to install an update and its window doesn't come back within a minute, open YourTerms again from the Start menu. If it won't open, or opens on the old version again after another **Try again**, install the newer version by hand: download its installer from the [releases page](https://github.com/yourterms/yourterms/releases) and run it, as [installing the app](installing.md#the-app-on-windows) shows.

If you run YourTerms 2026.12.1 or 2026.12.2, its **Update now** closes YourTerms without installing anything. Install a release newer than 2026.12.2 by hand once, as **By hand** below says. After that, updates download by themselves and install when you select **Restart to update**, or by themselves while you are away if you turn on **Automatic updates**.

YourTerms keeps a record of its update attempts in `%APPDATA%\YourTerms\Updates\update.log`. Each line has a time and says what YourTerms or the installer did: which installer file it started and the names of the options it passed, whether the installer took over, how long it waited for YourTerms to close, whether it put the old version back, whether Windows started the version it tried to start, and the installer's exit code. A failed download or check writes nothing there, so the file may be missing or describe an earlier try. When you report an update that failed, copy only the lines of that try, and before you share them remove anything personal you find, such as a folder path, your account name or an address.

If Settings says updates are paused because YourTerms can't read its update settings, another program may be holding YourTerms' files. YourTerms keeps trying by itself, every half minute and when you select **Try again**, and updates go on as soon as it can read them; until then the release channel and Automatic updates can't be changed.

**By hand:** close YourTerms and run the newer release's installer, as [installing the app](installing.md#the-app-on-windows) shows. It replaces the app and keeps your app data. If YourTerms is still open, the installer stops and asks you to close it and run the installer again.

## The app on a Mac

A release of YourTerms signed by its developer updates itself on a Mac as it does on Windows: it downloads a new version in the background, and installs it when you select **Restart to update** on the icon at the bottom of the bar on the left, or, with **Automatic updates** on, once you have been away from the computer for 10 minutes. YourTerms closes and opens again on the new version by itself, usually within seconds. A version YourTerms installs itself opens straight away, without the Privacy & Security steps a downloaded version needs, and keeps what macOS allowed the version before.

YourTerms updates itself only where your Mac account can change both the app and the folder it is in. If it can't, Settings › Updates says so, and you update by hand, below:

- **Not in the Applications folder,** such as when it runs straight from the disk image: quit YourTerms, drag it to the Applications folder, and open it from there.
- **Somewhere your account can't change,** such as the Applications folder on a Mac account that isn't an administrator: update it by hand, or ask whoever manages the Mac.
- **Not signed for updates,** as a copy you built yourself, or an older release that was not signed for updates: install a newer release by hand once; after that it updates itself.

If YourTerms closed to install an update and its window doesn't come back within a minute, open YourTerms again from the Applications folder. If it isn't there, won't open, or opens on the old version again after another **Try again**, install the newer version by hand.

**By hand:**

1. Quit YourTerms.
2. Download the newer `YourTerms-<version>-arm64.dmg` from the [releases page](https://github.com/yourterms/yourterms/releases) and open it.
3. Drag YourTerms onto the Applications folder, and choose **Replace** if asked. Then eject YourTerms in the Finder's sidebar.
4. Open YourTerms from the Applications folder and allow it in Privacy & Security, as steps 4 and 5 of [installing the app on a Mac](installing.md#the-app-on-a-mac) show. macOS asks for each version you download yourself, because this release is not yet notarized by Apple.

Your app data and the agent host's address stay, so the app connects as before. When you first install a signed release over an older copy, and once more when the developer's signature changes, macOS may ask again for what the earlier version had:

- **Its keychain item,** usually first, as the new version opens: macOS may ask for your login password so that YourTerms can use the item it keeps in your keychain. **Allow** lets it do so this once, and **Always Allow** lets it do so without asking again; **Deny** refuses this request ([Apple's explanation](https://support.apple.com/guide/mac-help/allow-apps-to-access-your-keychain-kychn002/mac)). The choice is yours.
- **Permissions,** such as for notifications or folders, when YourTerms next needs them: if something YourTerms did before stops working, turn YourTerms on again in System Settings, under Notifications or Privacy & Security.
