# Choosing and managing AI models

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

## Choose which models appear in the list

In **Settings › Models**, turn on the models you want to see when choosing one. Agents and threads already using a model keep it if you turn it off. A model marked **Not for agents** can’t use the tools your agent needs on that provider.

## Change a model

Select the model name below the message box. Choose a model, check the provider and select **Use model**. Where available, **Reasoning effort** lets you choose how much the model thinks before answering. **Default** leaves that choice to the provider.

Where you choose the model determines which conversations use it.

| Where | What changes |
| --- | --- |
| Main chat | Changing the model, effort or alias moves your draft and files to a [new thread without earlier messages](threads.md#start-a-fresh-thread). The main chat keeps its model. |
| Thread | Only this thread changes model. It keeps its earlier messages. |
| The agent’s **Settings** | Select the agent’s name above the chat. Choose a model, then **Save changes** to apply the new default to the main chat and new threads without earlier messages. Existing threads keep their model. |
| Settings › Agents | Select several agents and choose **Change model…** to change their defaults together. |
| Routines | Choose a model for the [routine](routines.md) and its thread together. **Use agent default** resets both to the agent’s current choice. |

When you [continue from a message](threads.md#continue-from-a-message), the new thread starts with the original conversation’s current model. You can choose another before sending.

A routine uses its thread’s model on the next run. Even with **Use agent default**, changing the agent’s default later leaves the existing thread on its current model. To update both the routine and its thread, choose the model in **Routines**.

If you delete the thread, the next run opens a new one. It uses the model you chose in **Routines**, or the agent’s current default if you left that option on.

## When the model changes

When a model you use has a retirement date, **Settings › Agents** shows a notice with the model, provider and date. Notices exclude archived work. If the provider stops serving that model, choose another to get replies and run routines.

Choose **Select them**, then **Change model…** to update the agents that use the retiring model by default. In **Threads**, look for the model or alias beside the thread title. It appears when the choice differs from the agent’s default. [Change a thread’s model](#change-a-model) below its message box.

For a routine, select the agent’s name above the chat and open **Routines**. Choose a replacement model there for the routine and its thread.

The new model takes over from the next reply. If your agent is still working, [check which provider can receive a new message or answer](#before-changing-providers).

If a queued message is too long for the new model, wait for the agent to read it or withdraw it. Then try the change again.

If a model stops offering your reasoning effort, select the model again and use **Default** or another available effort. For the main chat, do this in the agent’s **Settings**.

## Set up a workspace alias

An alias gives a model, provider and reasoning effort a shared name, such as “Invoice checks”. Select the name in the model picker. When you change the model behind that name, the work using it can move together.

In **Settings › Models**, choose **Add alias** under **Workspace aliases**. Enter a unique name, choose the model and effort, then select **Create alias**. You can have up to 100 aliases.

To delete an alias, first change the model for every agent, thread and routine using it. You can see the list when you [review a model change](#change-the-model-behind-an-alias) and go **Back to editing** without applying it. When nothing uses the alias, open **Edit alias** and choose **Delete alias**.

## Change the model behind an alias

Changing an alias affects everyone in the workspace who uses it. Choose **Edit alias**, change the model or effort and select **Review changes**. The review shows which agents, routines and threads will switch and which will keep their current model.

For longer lists, the review shows counts for agents, routines and threads. Choose **View details** to see their names.

- Clear **Include existing threads** to leave them on their current model and effort. They’ll stop following the alias.
- If a queued message is too long for the new model, applying the change leaves that conversation on its current model outside the alias. To include it, wait for the agent to read the message or withdraw it, then review again.
- If an answer to the agent’s question is too long, the new model can read it in parts. You don’t need to send it again.

When you see **View exceptions**, use it to find the conversations with messages or answers that are too long.

Check [what a new provider may receive](#before-changing-providers), then choose **Apply changes**. If anything affecting the switch changed while the review was open, the app asks you to review it again.

## Before changing providers

A reply in progress keeps its model. If you press Enter or choose **Send now**, the model writing that reply can read your message. Its provider can also receive answers you give while the reply is still running.

To use the new model for your message, choose **Send after this reply**. To answer a question with the new model, wait for the current reply to finish. The new model also handles work that starts again when a background command finishes.

The new provider may receive earlier messages, the agent’s instructions, memory, skills and earlier routine results. Even a thread started without earlier messages can include material the agent finds in files and other chats. Your agent may also send information to the provider to write titles and summaries or update its memory and skills.

With [**Automatic learning**](agent-settings.md#choose-what-the-agent-can-use) on, your agent may update its memory and skills after a reply. If you switch models during a reply, any update due at the end of that reply waits. The new model handles it after finishing a reply of its own.

Switching models discards an automatic update already in progress without saving its changes. Your agent waits until the next update is due.

If the new model has less room for context, the previous model may summarise earlier messages first. For that summary, the previous provider receives only earlier conversation history and the request to summarise it. Messages and answers for the agent’s next reply stay out of that request, along with changes to instructions, memory and skills.

Images stay in the conversation when you switch. The new provider may receive them. The previous provider may receive earlier images as part of the history it summarises. If a model can’t read an image, its provider receives a note in place of the image.

## Inspect a reply

Inspect a reply to see which provider and model your agent used and what it sent.

Open the **Context** ring beside **Send** and choose **Inspect latest reply…**. For an earlier reply, open its **More actions** menu and choose **Inspect reply…**. For a result posted from a thread, open the original thread first.

Your agent may call the model several times for one reply. **Reply context** lists the latest call first.

- Open a call to check the provider, model and reasoning effort. **Requested** shows what the agent asked for. **Confirmed** shows what the provider reported back.
- The size beside a call is the total size of the material in the request. Each entry under **Sources, actions and results** shows its own size.
- Under **Tokens**, **Cache read** counts input tokens the provider reused and **Cache write** counts those it saved for reuse. **Not reported** means the provider didn’t supply that detail.
- Expand an entry to read the text or see what a tool returned. **Omitted** means the request left out some or all of the original material. **Text unavailable** means the app can’t show the text, for example after you delete a message.
