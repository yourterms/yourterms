# Updating YourTerms

Nothing updates by itself: you choose when to move to a newer release. New releases appear on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases).

Update the agent host and every app to the same release. An app and an agent host of different versions may not connect; the app then says "This app and the agent host are different versions of YourTerms. Update the one that's older so both match."

## The agent host

Update it while no agent is working, because the update restarts the agent host and stops whatever the agents are doing at that moment. A reply cut off this way keeps what it wrote so far, and you can ask the agent to go on.

Download `yourterms-host-<version>-linux-x64.tar.gz` from the newer release and install it exactly as the first time:

```sh
tar xzf yourterms-host-<version>-linux-x64.tar.gz
sudo ./yourterms-host-<version>-linux-x64/install.sh
```

It puts the new version in place, restarts the agent host and says `install: the YourTerms agent host <version> runs as yourterms-host.service` when it is running again. Your address setting and model keys stay.

Your agents, their chats and their computers stay too, unless the new release changes how the agent host stores them: then the agent host sets the old data aside and starts again with no agents or chats, keeping the old data in `/var/lib/yourterms/runner/runner.db.bak`. Read the release's notes before you update.

## The app on Windows

Close YourTerms, download `YourTerms-Setup-<version>-x64.exe` from the same release and run it, as when you installed it. It replaces the app and keeps your app data. If YourTerms is still open, the installer stops and asks you to close it and run the installer again.
