# Setting up an agent

Choose **New agent**, enter a name and choose a colour. Give the agent a job in **Instructions** or leave the field empty. Choose **Create agent**.

To open the agent’s details later, select its name above the chat. In **Settings** you can [change the model](model-keys.md#change-a-model) and choose when the agent summarises earlier messages under **Compact automatically at**. Choose **Save changes** when you’re done.

## Give the agent a standing job

Use **Instructions** for directions that apply across tasks. For example, “You’re our accounts assistant. Always check invoices against the payment terms in each contract and list disputed amounts separately.”

For a task you only need once, ask in chat. For work on a schedule, set up a [routine](routines.md).

## Choose what the agent can use

Expand **Advanced** in **Settings**. Each switch starts on. Saved changes apply from the next reply.

| Switch | What it controls |
| --- | --- |
| Saved memory | The agent can remember facts and preferences across tasks. |
| Skills | The agent can save methods for repeated tasks and use them again. |
| Automatic learning | The agent can update memory and skills on its own. Turning this off discards automatic updates in progress. You can still ask it to save a preference with **Saved memory** on or a method with **Skills** on. |
| Manage routines in chat | You can ask the agent to list, create, edit or delete routines. Existing routines keep running if you turn this off. |
| Conversation search | The agent can search its chat and threads by keyword. With search off, it can still read messages in the chat or thread where it’s replying, including the earlier messages in a [thread you continued](threads.md#continue-from-a-message). |

Memory and skills are files on [the agent’s computer](agents-computer.md). With **Saved memory** or **Skills** off, the app stops sending the agent those files and blocks its requests to open or update them. Commands the agent runs on its computer can still read or change those files. The agent can also use facts and methods from earlier messages.

To remove a fact or a skill, go to **Memory** or **Skills**. Earlier messages stay in place, and open conversations may keep the old version until the agent summarises them. If a correction matters now, tell the agent in that conversation.

## Find a skill

With the [**Skills** switch](#choose-what-the-agent-can-use) on, start a message with `/` to see the agent’s skills below the commands. Choose a skill to put its name in your message.

Type a word after `/` to filter the names and descriptions in the list. If **Show more** appears, the list is incomplete. Choose it to see more matches, or type the full name after `/` to find a skill anywhere in the list.

You can also browse the **Skills** tab in the agent’s details, even with the switch off.

If the skills don’t load in the `/` menu, choose **Try again** or press Escape to close it. Both keep your draft.

## Why didn’t the agent choose my skill?

For some skills, you need to ask by name. Choose the skill from the `/` menu or type its name in your message. The agent can choose other skills on its own.

When the agent edits a skill you have to ask for by name, it keeps that rule. If you install a replacement file, the app checks that the rule is still there. Keep `disable-model-invocation: true` in `SKILL.md` or include `agents/openai.yaml` with `allow_implicit_invocation: false` in a zip of the skill folder.

## Review changes to memory and skills

Open **Change history** in the agent’s details. It shows up to 50 changes the agent made to memory and skills in the past 30 days.

1. Select a change to compare versions.
2. If the change includes memory, save or discard any edits in **Memory** first.
3. Choose **Undo change…** to restore the previous versions and remove any skills or files the change added.

If undo would overwrite a later edit, nothing changes. You can still edit **Memory** or replace a skill under **Skills**.

Undo leaves earlier messages in place. A chat or thread that’s already open, including a routine’s thread, may still use what you just undid until the agent summarises the conversation. If a correction matters for the next reply or scheduled run, tell the agent in that conversation.
