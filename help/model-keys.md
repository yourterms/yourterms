# Adding a model key

Your agents think with an AI model from a provider such as Anthropic or OpenAI. YourTerms uses an account with the provider: the owner of the agent host, or an administrator, adds its API key once, and the provider bills that account for what every agent uses. For now anyone whose app is connected can add, replace or remove a key, because YourTerms has no roles yet; leave it to the owner. Until a key is added, the app says "No AI model is set up yet. Add a provider’s API key in Settings › Models."

## Add a key

1. In the YourTerms app, open Settings: click your picture in the bottom-left corner and choose **Settings…**, or press Ctrl+, (⌘, on a Mac). Choose **Models**: it lists the providers YourTerms works with.
2. Get an API key on the website of one of them, and copy it.
3. Under that provider, paste the key into its **API key** field and choose **Save key**. The agent host checks the key with the provider before it saves it.

The provider then says "Key saved on the agent host", and its models appear under it. With most providers, your first agent, Assistant, appears in the app. If it does not, the agent host could not make the agent's computer, for example because Docker is not running: `sudo journalctl -u yourterms-host` on the agent host's machine says why. If Docker is stopped, start it as [if the installer stops](installing.md#if-the-installer-stops) shows, then make the agent with **New agent**. If the log says `No free /28 is left`, follow [if an agent's computer cannot be made](installing.md#if-an-agents-computer-cannot-be-made) instead: its restart makes Assistant by itself, so do not make it with **New agent**.

OpenRouter is different: its models all start switched off, so no agent appears yet. Choose **Show all … models** under it, or search its models, and switch on the one your agents should use. Then make your first agent with **New agent**.

The key goes to the agent host, which keeps it encrypted and never shows it again, not even to you. It is not stored on your PC, so every app connected to the same agent host uses it. A backup of the agent host can bring the key back only with the copy of the vault's key the owner keeps, as [installing the agent host](installing.md#install-it) says.

If the app says "That isn’t an API key", or that the provider "didn’t accept this key", copy the key again from your account at the provider. If it says the key "couldn’t be checked", try again in a moment.

## Replace or remove a key

Under a provider with a saved key, **Replace** lets you paste a new one, for example after you made a new key at the provider. **Remove** deletes the key from the agent host, after asking. Agents that use that provider's models cannot reply until a key is added again; their chats stay.

## Choose the models

Each provider's models are listed under it on the same page, each with a switch. Turn off the ones your agents should not use; an agent already on a model you turn off keeps it until you change that agent's model.
