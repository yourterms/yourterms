// Routines, as Grok Bot's: the agent saves one when asked in chat, the agent's details list it with
// its next run, Test runs it now as one summary message in the chat with its work in a thread, the
// history opens that thread, Edit starts a message to the agent keeping the draft there, and a time
// the host was off at shows as a "didn't run" line whose Run now runs it; a run waiting on its card
// holds its routine.

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { connected, expect, hostProcess, parts, test } from "./app.ts";

test("a routine set up in chat shows in the agent's details, runs from there into the chat, opens its thread, and Edit keeps the draft", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "save_routine",
          arguments: {
            name: "Open invoices",
            instruction:
              "List the open invoices with their amounts and days overdue.",
            when: "Every Monday at 9:00",
            schedule: "0 9 * * 1",
            report: "every",
          },
        },
      ],
    },
    { text: "Every Monday at 9:00 I'll post the open invoices here." },
    { text: "2 invoices are open, € 1.670,00 in total.\n\n- 2026-071" },
    {
      text: "1 invoice is open now: 2026-074 for Example Bakery, € 1.250,00, due on 30 November 2026 and 7 days overdue, with no reminder sent yet.",
    },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, title, pane } = parts(window);
  await editor.fill("Every Monday at 9, list the open invoices here.");
  await editor.press("Enter");
  await expect(transcript).toContainText(
    "Every Monday at 9:00 I'll post the open invoices here.",
  );

  // From the keyboard: the Routines tab after Settings, the routine's row opening its details.
  await title.getByRole("button").click();
  const details = window.getByRole("dialog");
  const settings = details.getByRole("tab", { name: "Settings" });
  await settings.focus();
  await window.keyboard.press("ArrowRight");
  const routinesTab = details.getByRole("tab", { name: "Routines" });
  await expect(routinesTab).toBeFocused();
  await expect(routinesTab).toHaveAttribute("aria-selected", "true");
  const row = details.getByRole("button", { name: /^Open invoices/ });
  await expect(row).toContainText("Every Monday at 9:00 · Next Mon");
  await expect(
    details.getByRole("switch", { name: "Open invoices runs on its schedule" }),
  ).toBeChecked();
  await row.focus();
  await window.keyboard.press("Enter");
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(details).toContainText(
    "List the open invoices with their amounts and days overdue.",
  );
  await expect(details).toContainText("No runs yet. The first is Mon");

  // Test is a real run now: the history says how it ended, and opens the run's thread beside the
  // chat with focus there; the chat's message, headed by the routine, has the reply's first line.
  await details.getByRole("button", { name: "Test", exact: true }).click();
  const history = details.getByRole("region", { name: "Run history" });
  await expect(history).toContainText("Completed");
  await expect(history).toContainText(
    "2 invoices are open, € 1.670,00 in total.",
  );
  await history.getByRole("button", { name: "Open the run’s thread" }).click();
  await expect(details).toBeHidden();
  await expect(pane).toContainText("2026-071");
  await expect(pane.getByRole("heading", { level: 1 })).toBeFocused();
  const summary = transcript
    .locator("[data-message]")
    .filter({ hasText: "Open invoices" })
    .last();
  await expect(summary).toContainText(
    "2 invoices are open, € 1.670,00 in total.",
  );
  await expect(summary).not.toContainText("2026-071");
  await expect(summary.getByRole("button", { name: /1 reply/ })).toBeVisible();

  // Edit starts the message with its prefix, the draft there kept to restore.
  await pane.getByRole("button", { name: "Close thread" }).click();
  await editor.fill("Unsent note");
  await title.getByRole("button").click();
  await details.getByRole("tab", { name: "Routines" }).click();
  await details.getByRole("button", { name: /^Open invoices/ }).click();
  await details.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(details).toBeHidden();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("Edit your routine: “Open invoices” ");
  await expect(
    window.getByRole("button", { name: /Restore earlier draft/ }),
  ).toBeVisible();

  // A time the host was off at: not run late; Run now on its line runs it.
  const before = await hostProcess(window);
  await profile.stopHost();
  const db = new DatabaseSync(join(profile.root, "host", "runner.db"));
  db.prepare("UPDATE routines SET next_at = ?").run(Date.now() - 60 * 60_000);
  db.close();
  await profile.startHost();
  await connected(window, before ?? undefined);
  await title.getByRole("button").click();
  await details.getByRole("tab", { name: "Routines" }).click();
  await details.getByRole("button", { name: /^Open invoices/ }).click();
  await expect(history).toContainText("Didn’t run");
  await expect(history).toContainText("the host was off at its time");
  // The tab fits the dialog with a Didn't run line and its Run now, with no sideways scroll.
  const panel = details.getByRole("tabpanel");
  const fits = () =>
    panel.evaluate((element) => element.scrollWidth <= element.clientWidth);
  expect(await fits()).toBe(true);
  await history.getByRole("button", { name: "Run now" }).click();
  await expect(history).toContainText("1 invoice is open now");
  // The time it ran has been run, and its run says how it started.
  await expect(history.getByRole("button", { name: "Run now" })).toHaveCount(0);
  await expect(history).toContainText("· Run now");
  // Focus moved from the button that went to the line of the run it started.
  await expect(history.getByRole("listitem").first()).toBeFocused();
  expect(await fits()).toBe(true);

  // A time 2 minutes before the host came back runs as it starts, inside the 5-minute grace that
  // keeps a restart such as a nightly update from swallowing a run, and its message in the chat
  // shows its thread's line as any run's does, with no reload.
  profile.model.replies.push({ text: "No invoice is open now." });
  await details.getByRole("button", { name: "Close", exact: true }).click();
  const away = await hostProcess(window);
  await profile.stopHost();
  const late = new DatabaseSync(join(profile.root, "host", "runner.db"));
  late
    .prepare(
      "UPDATE routines SET next_at = ?, routine = json_set(routine, '$.schedule', ?)",
    )
    .run(...graceSlot());
  late.close();
  await profile.startHost();
  await connected(window, away ?? undefined);
  const caughtUp = transcript
    .locator("[data-message]")
    .filter({ hasText: "No invoice is open now." });
  await expect(caughtUp).toBeVisible();
  await expect(caughtUp.getByRole("button", { name: /1 reply/ })).toBeVisible();
});

/** A daily schedule's time 2 minutes ago, to the minute, and that schedule, in the host's zone. */
function graceSlot(): [number, string] {
  const at = new Date(Date.now() - 2 * 60_000);
  at.setSeconds(0, 0);
  return [at.getTime(), `${at.getMinutes()} ${at.getHours()} * * *`];
}

// A run that waits on its card holds its routine, so the next run cannot ask the same thing again.
// The routine's row and details say so and hold Test, until the member answers the card in the
// run's thread.
test("a run waiting on its card holds its routine in the agent's details until the card is answered", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "save_routine",
          arguments: {
            name: "Reminders",
            instruction:
              "Ask me before sending a reminder for each overdue invoice.",
            when: "Every Monday at 9:00",
            schedule: "0 9 * * 1",
            report: "every",
          },
        },
      ],
    },
    { text: "Every Monday at 9:00 I'll ask about reminders here." },
    {
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Reminder",
                question: "Send the reminder to Café Example?",
                options: ["Send it", "Don't send it"],
              },
            ],
          },
        },
      ],
    },
    { text: "Waiting for your answer on the reminder to Café Example." },
    { text: "Sent the reminder to Café Example." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, title } = parts(window);
  await editor.fill("Every Monday at 9, ask me about reminders.");
  await editor.press("Enter");
  await expect(transcript).toContainText("I'll ask about reminders here.");

  await title.getByRole("button").click();
  const details = window.getByRole("dialog");
  await details.getByRole("tab", { name: "Routines" }).click();
  const row = details.getByRole("button", { name: /^Reminders/ });
  await row.click();
  const test = details.getByRole("button", { name: "Test", exact: true });
  await test.click();
  const history = details.getByRole("region", { name: "Run history" });
  await expect(history).toContainText("Waiting for your answer");
  await expect(row).toContainText(
    "Every Monday at 9:00 · Waiting for your answer",
  );
  await expect(details).toContainText(
    "A run of this routine waits for your answer to its card. No run starts until you answer or close it.",
  );
  await expect(test).toHaveAttribute("aria-disabled", "true");

  // Answered in the run's thread, the card lets the routine go.
  await history.getByRole("button", { name: "Open the run’s thread" }).click();
  const card = window.getByRole("region", { name: "Question from the agent" });
  await card.getByRole("button", { name: "Send it", exact: true }).click();
  await expect(card).toHaveCount(0);
  await title.getByRole("button").click();
  await details.getByRole("tab", { name: "Routines" }).click();
  await details.getByRole("button", { name: /^Reminders/ }).click();
  await expect(history).toContainText("Sent the reminder to Café Example.");
  await expect(
    details.getByRole("button", { name: /^Reminders/ }),
  ).toContainText("Every Monday at 9:00 · Next Mon");
  await expect(test).toHaveAttribute("aria-disabled", "false");
});
