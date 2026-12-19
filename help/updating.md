# Updating YourTerms

You update the agent host by hand, installing a newer release over the one you have. The app on Windows updates itself once you agree, or you update it by hand too. New releases appear on the [YourTerms releases page](https://github.com/yourterms/yourterms/releases).

You can update the agent host and the apps separately. If one is too old for the other, the app says so: "This app is too old for your agent host. Update the app to connect." or "Your agent host is too old for this app. Update the agent host to connect."

## The agent host

Before you install, check three things:

1. **The notes of every release since yours,** not only the newest. The agent host compares the way your data is stored with the way the new release stores it, so a change in a release you skip counts too. If any of them says the agent host stores its data differently, your agents and chats do not carry over to the new version (below).
2. **What you want to keep.** Installing by hand keeps no backup: if your agents and chats do not carry over, the agent host keeps only its old database, which the app cannot open. Download any file you want to keep from the chats first, even when no note warns you; for a file an agent has not shared, ask it to share it.
3. **That no agent is working.** The installer restarts the agent host, which cuts off every reply in progress. A command can also keep running after its reply ended: a chat's **Background work** tab shows it, with **Stop**. Let such commands finish, or stop them, because if your agents and chats do not carry over, a command still running goes on with no agent to hear its result.

Then install the newer release exactly as the first time: download it, unpack it and run its installer, as [installing the agent host](installing.md#install-it) shows. Your address setting and model keys stay.

**When the data carries over,** your agents, their chats and their computers stay. A reply cut off by the restart keeps what it wrote so far, and you can ask the agent to go on. A command an agent left running in the background may keep running through the restart; the agent host picks it up again and the agent gets its result when it ends.

**When it does not,** the agent host sets its old database aside, in `/var/lib/yourterms/runner/runner.db.bak`, and starts a new one: your agents and chats are gone from the app. Your model keys stay, but which models are switched on goes back to how a new agent host starts: every OpenRouter model off, every other provider's on. Before you chat, open Settings › Models and switch them as you want them. A new, empty Assistant appears if a model is switched on; check which model it got in its **Settings** tab. With only an OpenRouter key, switch a model on and make an agent with **New agent**. The old agents' computers and their files stay in Docker, apart from that copy, and a command left running there may go on, but no agent hears of it.

## The app on Windows

When a newer version is out, **Update available** shows at the top right of the window. It opens **Settings › Updates**, where **Update now** downloads that version, checks that YourTerms signed it, and installs it. To install, YourTerms closes and opens again on the new version by itself, but only once your agent host says no agent is working, so no reply is cut off. Your app data stays.

Settings › Updates also has:

- **Release channel:** **Stable**, the default, gets a new version once it has run on Latest for a few days, so it is more reliable. **Latest** gets every new version as soon as it is released.
- **Automatic updates:** off until you turn it on. When it is on, new versions install without asking, but only after you have been away from the computer for 10 minutes and no agent is working.

If an update fails, Settings › Updates says why, with **Try again**. If, after an update, the installer opens instead of YourTerms, it could not finish: close anything that might use YourTerms' files and run it again.

**By hand:** close YourTerms and run the newer release's installer, as [installing the app](installing.md#the-app-on-windows) shows. It replaces the app and keeps your app data. If YourTerms is still open, the installer stops and asks you to close it and run the installer again.
