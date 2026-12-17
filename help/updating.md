# Updating YourTerms

This page is about updating by hand: installing a newer release over the one you have. New releases appear on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases). Read the release's notes before you update.

Update the agent host and every app to the same release. An app and an agent host of different versions may not connect; the app then says "This app and the agent host are different versions of YourTerms. Update the one that's older so both match."

## The agent host

Install the newer release exactly as the first time: download it, unpack it and run its installer, as [installing the agent host](installing.md#install-it) shows. Your address setting and model keys stay.

The installer restarts the agent host, so update it while no agent is working. A reply cut off by the restart keeps what it wrote so far, and you can ask the agent to go on. A command an agent left running in the background may keep running through the restart, and the agent gets its result when it ends.

Your agents, their chats and their computers stay, unless the new release changes how the agent host stores its data. Then the agent host sets its old database aside and starts a new one: your agents and chats are gone from the app, and you start again with a new, empty Assistant (with OpenRouter, once you switch a model on and make an agent, as in [adding a model key](model-keys.md#add-a-key)). The old database is kept in `/var/lib/yourterms/runner/runner.db.bak`. It holds only the database: the old agents' computers and their files stay in Docker, apart from it.

## The app on Windows

Close YourTerms and run the newer release's installer, as [installing the app](installing.md#the-app-on-windows) shows. It replaces the app and keeps your app data. If YourTerms is still open, the installer stops and asks you to close it and run the installer again.
