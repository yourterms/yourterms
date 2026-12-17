# Adding a model key

Your agents think with an AI model from a provider such as Anthropic or OpenAI. YourTerms uses your own account with the provider: you add its API key once, in the app, and the provider bills that account for what your agents use. Until a key is added, the app says "No AI model is set up yet. Add a provider's API key in Settings › Models."

## Add a key

1. Get an API key on the website of one of the providers YourTerms works with: OpenRouter, Anthropic, OpenAI, Google or Mistral. Copy it.
2. In the YourTerms app, open Settings: click your picture in the bottom-left corner and choose **Settings…**, or press Ctrl+,.
3. Choose **Models**. Under the provider, paste the key into its **API key** field and choose **Save key**.

The provider then says "Key saved on the agent host", and its models appear under it. If the agent host had no agent yet, your first agent, Assistant, appears in the app.

The key goes to the agent host, which keeps it encrypted and never shows it again, not even to you. It is not stored on your PC, so every app connected to the same agent host uses it.

If the app says "That isn't an API key", copy the key again from the provider: a key has no spaces, line breaks or accented letters.

## Replace or remove a key

Under a provider with a saved key, **Replace** lets you paste a new one, for example after you made a new key at the provider. **Remove** deletes the key from the agent host, after asking. Agents that use that provider's models cannot reply until a key is added again; their chats stay.

## Choose the models

Each provider's models are listed under it on the same page, each with a switch. Turn off the ones your agents should not use; an agent already on a model you turn off keeps it until you change that agent's model.
