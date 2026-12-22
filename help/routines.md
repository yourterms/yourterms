# Routines

Ask an agent in chat to do something on a schedule. For example, “Every Monday at 9:00, check the invoice list and tell me which invoices are overdue.” Check the time zone in the reply. The schedule uses the agent host’s time zone, which may differ from yours.

You can ask for a report in the chat after every run or only when something needs you.

## Find a run or follow up in the thread

Each routine has a thread. In the chat, point to the line under a report or the routine’s name and choose **View thread**. There you can see what the agent did, answer questions and follow up.

To find a particular run, select the agent’s name above the chat and open **Routines**. Choose the routine, then select the run in **Run history** to open the thread at that point.

## Manage a routine

Choose the agent’s name above the chat and open **Routines**. Select a routine to see the instructions, time zone and these controls above **Run history**.

- **Edit** starts a message to the agent. Say what you want to change and send it.
- **Test** starts a real run. It can change files and use services listed under **Connections**. Check **Instruction** first.
- **Pause** stops scheduled runs until you choose **Resume**. It keeps the thread and the run history.
- **Delete routine** permanently deletes the schedule, run history and thread, including your replies. Reports already in the chat stay there.

## Why didn’t I get a report?

Check **Run history**. **Nothing needed you** means the run finished without posting a report. **Asked for your input** means the agent left a request in the thread.

Failed runs send no report. Look under **Failed** for the cause. **Activity** may suggest what to do next.

After three scheduled runs fail in a row, **Activity** also offers **Pause routine**. Runs you stop yourself have no **Activity** entry.

## Why didn’t it run?

Find the reason under **Didn’t run** in **Run history**. For example, the agent host may have been off or the agent may have been busy in the thread. Choose **Run now** beside a missed run if the work still makes sense. The button disappears once the agent starts that run.

## Waiting for your answer

An open question or proposed connection in a routine’s thread blocks that routine alone. Answer or close each request there. Until then, the routine skips scheduled runs and you can’t use **Test** or **Run now**. The routine resumes at its next scheduled time and leaves any missed runs for you to start.

## Waiting for you to sign in

When an agent needs you to sign in, none of its routines can start a scheduled run. In **Activity**, choose **Reconnect** for each request and sign in.

If you no longer use a service, you can remove it under **Connections** in the agent’s details.

After you resolve all the sign-in requests, each unpaused routine automatically catches up if it missed its most recent run for that reason. It waits for any work or open requests in its thread to finish. Earlier runs stay missed.
