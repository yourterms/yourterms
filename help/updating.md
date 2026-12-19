# Updating YourTerms

This page is about updating by hand: installing a newer release over the one you have. New releases appear on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases). Read the release's notes before you update.

You can update the agent host and the apps separately. If one is too old for the other, the app says so: "This app is too old for your agent host. Update the app to connect." or "Your agent host is too old for this app. Update the agent host to connect."

## The agent host

Before you install, check three things:

1. **The release notes.** If they say the agent host stores its data differently, your agents and chats do not carry over to the new version (below).
2. **What you want to keep.** Installing by hand keeps no backup: if your agents and chats do not carry over, the agent host keeps only its old database, which the app cannot open. Download any file you want to keep from the chats first; for a file an agent has not shared, ask it to share it.
3. **That no agent is working.** The installer restarts the agent host, which stops whatever the agents are doing at that moment.

Then install the newer release exactly as the first time: download it, unpack it and run its installer, as [installing the agent host](installing.md#install-it) shows. Your address setting and model keys stay.

**When the data carries over,** your agents, their chats and their computers stay. A reply cut off by the restart keeps what it wrote so far, and you can ask the agent to go on. A command an agent left running in the background may keep running through the restart; the agent host picks it up again and the agent gets its result when it ends.

**When it does not,** the agent host sets its old database aside, in `/var/lib/yourterms/runner/runner.db.bak`, and starts a new one: your agents and chats are gone from the app. A new, empty Assistant appears if a model is switched on; otherwise make an agent as in [adding a model key](model-keys.md#add-a-key). The old agents' computers and their files stay in Docker, apart from that copy, and a command left running there may go on, but no agent hears of it.

## The app on Windows

Close YourTerms and run the newer release's installer, as [installing the app](installing.md#the-app-on-windows) shows. It replaces the app and keeps your app data. If YourTerms is still open, the installer stops and asks you to close it and run the installer again.
