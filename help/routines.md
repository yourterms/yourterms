# Routines

Ask an agent in chat to do something on a schedule. For example, “Every Monday at 9:00, check the invoice list and tell me which invoices are overdue.”

Check the time zone in the reply. The routine keeps the agent host’s time zone from when the agent set it up. That may differ from yours.

To manage routines this way, keep **Manage routines in chat** on in the agent’s [advanced settings](agent-settings.md#choose-what-the-agent-can-use).

You can ask for a report in the chat after every run or only when something is new or needs your attention.

## Find a run and follow up

Each routine runs in its own [thread](threads.md). Point to a report in the chat and choose **View thread**. There you can see what the agent did, answer questions and follow up.

To find a particular run, select the agent’s name above the chat and open **Routines**. The list shows which routines need an answer or a sign-in and how many scheduled runs have failed in a row.

Choose a routine, then select the run in **Run history**. If you deleted the thread, the entry stays but no longer opens.

## Manage a routine

In **Routines**, select a routine to check its instructions, time zone and [model](model-keys.md#change-a-model).

- Choose **Edit in chat** to start a message. Say what you want to change and send it. If the button is missing, turn on **Manage routines in chat**.
- Check **Instruction** before choosing **Test**. A test does real work and can change files or use services listed under **Connections**.
- Switch the routine **Off** to stop scheduled runs and **On** to resume them. You can also choose **Pause** or **Resume** in the ⋯ menu. Both keep the thread and run history.
- Choose **Delete routine** from the same menu to permanently delete the schedule, run history and thread, including your replies. Reports already in the chat stay there.

## Why didn’t I get a report?

Check **Run history**. **Nothing needed you** means the run finished without posting a report. **Asked for your input** means the agent left a request in the thread.

Failed runs send no report. Look under **Failed** for the cause. **Activity** may suggest what to do next.

You can [pause a routine](#manage-a-routine) at any time. After three scheduled runs fail in a row, **Activity** also offers **Pause routine**.

**Routine paused** means no new scheduled run will start. Pausing lets a run in progress finish. To stop that run too, open its [thread](#find-a-run-and-follow-up) and choose **Stop reply**. To restart the schedule, go to **Routines** and choose **Resume** from the routine’s ⋯ menu.

Once a run succeeds, earlier failures no longer offer **Pause routine**. Runs you stop yourself have no **Activity** entry.

## Why didn’t it run?

Find the reason under **Didn’t run** in **Run history**. For example, the agent host may have been off or the agent may have been busy in the thread. Choose **Run now** beside a missed run if the work still makes sense. The button disappears once the agent starts that run.

**Limit reached** means this routine or the agent host has reached its hourly limit. The host counts runs across all agents. Look under **Failed** for scheduled runs that hit the limit. Later scheduled runs resume automatically. For **Test** or **Run now**, try again in an hour.

For a routine scheduled to run once, **Schedule ended** means its time has passed. Check **Run history** to see whether it ran.

## Waiting for your answer

An open question or proposed connection in a routine’s thread blocks that routine alone. Answer or close each request there. Until then, the routine skips scheduled runs and you can’t use **Test** or **Run now**. The routine resumes at its next scheduled time and leaves any missed runs for you to start.

## Waiting for you to sign in

All the agent’s scheduled runs wait for you to sign in. In **Activity**, choose **Reconnect** for each request and sign in.

If you no longer use a service, you can remove it under **Connections** in the agent’s details.

Once you resolve every request, each unpaused routine catches up automatically if it missed its latest run for that reason. It waits for work and open requests in its thread to finish. Earlier runs stay missed.
