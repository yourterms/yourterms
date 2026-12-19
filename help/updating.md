# Updating YourTerms

You update the agent host by hand, installing a newer release over the one you have. The app on Windows updates itself once you agree, or you update it by hand too. New releases appear on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases).

You can update the agent host and the apps separately. If one is too old for the other, the app says so: "This app is too old for your agent host. Update the app to connect." or "Your agent host is too old for this app. Update the agent host to connect."

## The agent host

Before you install, check two things:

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

When a newer version is out, **Update available** shows at the top right of the window. It opens **Settings › Updates**, where **Update now** downloads that version, checks that the file matches the release, and installs it. To install, YourTerms closes and opens again on the new version by itself, but only once your agent host says no agent is working, so no reply is cut off. Your app data stays.

Settings › Updates also has:

- **Release channel:** **Stable**, the default, gets selected releases, usually after they have run on Latest for a few days, so it is more reliable. **Latest** checks for the newest release, pre-releases included.
- **Automatic updates:** off until you turn it on. When it is on, new versions install without asking, but only after you have been away from the computer for 10 minutes and no agent is working.

If an update fails, Settings › Updates says why, with **Try again**. If, after an update, the installer opens instead of YourTerms, it could not finish: close anything that might use YourTerms' files and run it again.

**By hand:** close YourTerms and run the newer release's installer, as [installing the app](installing.md#the-app-on-windows) shows. It replaces the app and keeps your app data. If YourTerms is still open, the installer stops and asks you to close it and run the installer again.
