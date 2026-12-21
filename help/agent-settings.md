# Setting up an agent

Choose **New agent**, enter a name and choose a colour. Give the agent a job in **Instructions** or leave the field empty. Choose **Create agent**.

Select the agent’s name above the chat to open its details. If the agent has [routines](routines.md), select the count under its name to open **Routines**. The count follows each routine’s **On** or **Off** switch, even after its schedule ends. **1 routine waiting** opens the routine waiting for your answer. If several are waiting, the link opens the first. **Sign-in required** opens **Connections**.

In **Settings** you can [change the model](model-keys.md#change-a-model) and choose when the agent summarises earlier messages under **Compact automatically at**. Choose **Save changes** when you’re done.

If a save fails, the reason appears above **Save changes** until you edit a field. Your edits stay in **Settings** when you open another tab, such as **Memory**. Closing the agent’s details asks before discarding them.

If you return to **Settings** during a save, you can edit the fields again. Wait for the spinner on **Save changes** to disappear. Check for a message above the button before saving again.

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
| Conversation search | The agent can search its chat and threads by keyword. With search off, it can still read messages in the chat or thread where it’s replying, including the earlier messages in a [thread you continued](threads.md#continue-from-a-message). You can always search your messages. When you turn this back on, the agent’s search skips messages, tool results and thread titles added while it was off. |

Memory and skills are files on [the agent’s computer](agents-computer.md). With **Saved memory** or **Skills** off, the app stops sending the agent those files and blocks its requests to open or update them. Commands the agent runs on its computer can still read or change those files. The agent can also use facts and methods from earlier messages.

## Read or change memory and skills

Open the **Memory** tab in the agent’s details. For an agent named Assistant, select **What Assistant remembers** to read its notes in `MEMORY.md`. On the **Skills** tab, select a skill to read its instructions in `SKILL.md`. You can read both with the switches off. If you see only part of a file, ask the agent to share the full file in chat.

To make a change, choose **Ask Assistant…** beside the notes or skill. This starts a message in chat. Finish it and send it when you’re ready. For example, “Update your memory to say I invoice in euros.”

If **Ask Assistant…** or **New skill** is missing, check the [**Saved memory** or **Skills** switch](#choose-what-the-agent-can-use) for the file you want to change. Wait for any uploads to finish. If the agent is archived, choose **Restore agent** first.

## Create, install or remove a skill

In the agent’s details, open the **Skills** tab and choose **New skill** to start a message. Describe the task, for example, “Create a skill for checking weekly invoices against our purchase orders.”

If **New skill** is missing, [check the switch and the agent’s status](#read-or-change-memory-and-skills).

If you have a skill file, choose **Add files** in chat and attach `SKILL.md` or a zip of the skill folder. Ask the agent to install it. A skill with the same name replaces the previous one and its files. If you have to [ask for a skill by name](#why-didnt-the-agent-choose-my-skill), its replacement must keep that restriction.

To remove a skill, select the bin beside its name and confirm. You can do this even with **Skills** off. Removing a skill permanently deletes its folder and files.

## Find a skill

With the [**Skills** switch](#choose-what-the-agent-can-use) on, start a message with `/` to see the agent’s skills below the commands. Choose a skill to put its name in your message.

Type a word after `/` to filter the names and descriptions in the list. If **Show more** appears, the list is incomplete. Choose it to see more matches, or type the full name after `/` to find a skill anywhere in the list.

You can also browse the **Skills** tab in the agent’s details, even with the switch off.

If the skills don’t load in the `/` menu, choose **Try again** or press Escape to close it. Both keep your draft.

## Why didn’t the agent choose my skill?

For some skills, you need to ask by name. Choose the skill from the `/` menu or type its name in your message. The agent can choose other skills on its own.

When the agent edits a skill you have to ask for by name, it keeps that rule. If you install a replacement file, the app checks that the rule is still there. Keep `disable-model-invocation: true` in `SKILL.md` or include `agents/openai.yaml` with `allow_implicit_invocation: false` in a zip of the skill folder.

## Review changes to memory and skills

When the agent saves a change, a line in chat tells you what changed. For example, you might see **Memory updated** after asking the agent to remember something, or **Assistant updated its memory** after automatic learning. Choose **Show changes** beside the line to compare versions. **Change history** in the agent’s details lists up to 50 changes from the past 30 days, including changes the agent made on its own.

Choose **Undo change…** and confirm to restore the previous versions and remove any skills or files the change added. If that would overwrite a later edit, nothing changes. Ask the agent in chat to make the correction.

Undo leaves earlier messages in place. Until the agent summarises a chat or thread, it may still use the change you undid. This includes routine threads. If a correction matters for the next reply or scheduled run, tell the agent in that conversation.
