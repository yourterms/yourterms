// Routines: a run's news quoted in the chat beside its card, which waits in the routine's thread on
// its own line and holds the routine until it is answered there.
import { agentRow, expect, parts, settled, test } from "./app.ts";

// A run that waits on its card holds its routine, so the next run cannot ask the same thing again.
// The routine's row and details say so and hold Test; the run's news reaches the chat as a quote
// while the card stays in the routine's thread, whose line in the chat says it waits and then the
// answer given.
test("a run waiting on its card holds its routine and its Test until the card is answered in the routine's thread", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "call_tool",
          arguments: {
            id: "save_routine",
            input: {
              name: "Reminders",
              instruction:
                "Ask me before sending a reminder for each overdue invoice.",
              when: "Every Monday at 9:00",
              schedule: "0 9 * * 1",
              report: "every",
            },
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
  const schedule = details.getByRole("button", { name: "1 routine on" });
  const waiting = details.getByRole("button", { name: "1 routine waiting" });
  await schedule.click();
  const row = details.getByRole("button", { name: /^Reminders/ });
  await row.click();
  // This picker is in a scrolling panel beside a scrolling list. At high zoom
  // both become strips above it. Keeping the selection visible in either strip
  // must leave the picker in view.
  const choice = details.getByRole("button", { name: /^Model/ });
  await choice.click();
  const picker = window.getByRole("dialog", { name: "Choose a model" });
  await expect(picker).toBeVisible();
  await window.setViewportSize({ width: 192, height: 192 });
  await expect(picker).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Escape");
  await expect(choice).toBeInViewport({ ratio: 1 });
  await window.setViewportSize({ width: 1280, height: 820 });
  const test = details.getByRole("button", { name: "Test", exact: true });
  await test.click();
  const history = details.getByRole("region", { name: "Run history" });
  await expect(history).toContainText("Asked for your input");
  await expect(row.getByText("Waiting for you", { exact: true })).toBeVisible();
  await expect(row).toHaveAccessibleName(
    "Reminders Every Monday at 9:00 · Waiting for your answer",
  );
  await expect(test).toHaveAccessibleDescription(
    "Answer or close each request in the routine’s thread before another run can start.",
  );
  await expect(test).toHaveAttribute("aria-disabled", "true");
  // The card is the run's, inside the routine's thread alone: with the thread closed, the chat
  // shows none.
  const card = window.getByRole("region", { name: "Question from the agent" });
  await expect(card).toHaveCount(0);
  // The run's news is quoted in the chat beside its card, marked with the routine, and the thread
  // line under the routine's own line says it waits.
  await details.getByRole("button", { name: "Close", exact: true }).click();
  const quote = transcript
    .getByRole("group", { name: /^Message from Assistant/ })
    .filter({ hasText: "Waiting for your answer on the reminder" });
  await expect(quote).toContainText("Reminders");
  await expect(quote).toContainText("Test");
  const line = transcript.getByRole("group", { name: "Event in the chat" });
  const actions = line
    .or(quote)
    .getByRole("group", { name: "Message actions" });
  await expect(
    actions.getByRole("button", { name: "View thread" }),
  ).toHaveCount(2);
  // A routine's quote belongs to its own thread, even from the message menu.
  await settled(transcript);
  await quote.click({ button: "right" });
  await expect(window.getByRole("menuitem")).toHaveText([
    "View thread",
    "Forward message…",
  ]);
  await window.getByRole("menuitem", { name: "View thread" }).click();
  await expect(card).toBeVisible();
  await window.getByRole("button", { name: "Close thread" }).click();
  await expect(
    line.getByRole("button", { name: /Waiting for you/ }),
  ).toBeVisible();

  // Answered in the routine's thread, the card lets the routine go; what the agent replies then is
  // in the thread, the run keeps its answer, and the line says the answer given.
  await window.setViewportSize({ width: 400, height: 700 });
  await window.getByRole("button", { name: "Open sidebar" }).click();
  await agentRow(window, "Assistant").click({ button: "right" });
  await window.getByRole("menuitem", { name: "Routines…" }).click();
  await waiting.click();
  await history
    .getByRole("button", { name: /^Open the routine’s thread at this run/ })
    .click();
  await expect(card).toBeVisible();
  await window.setViewportSize({ width: 1200, height: 800 });
  await card.getByRole("button", { name: "Send it", exact: true }).click();
  await expect(card).toHaveCount(0);
  const pane = window.getByRole("complementary", { name: "Thread" });
  await expect(pane).toContainText("Sent the reminder to Café Example.");
  await expect(line.getByRole("button", { name: /✓ Send it/ })).toBeVisible();
  await title.getByRole("button").click();
  await expect(waiting).toHaveCount(0);
  await schedule.click();
  // The run's line says how it ended, asking, with its first answer.
  await expect(history).toContainText("Asked for your input");
  await expect(history).toContainText(
    "Waiting for your answer on the reminder to Café Example.",
  );
  await expect(row.getByText("Mon 9:00", { exact: true })).toBeVisible();
  await expect(row).toHaveAccessibleName(/Every Monday at 9:00 · Next Mon/);
  await expect(test).toHaveAttribute("aria-disabled", "false");

  const enabled = details.getByRole("switch", {
    name: "Reminders runs on its schedule",
  });
  await enabled.click();
  await expect(
    details.getByRole("button", { name: "1 routine off" }),
  ).toBeVisible();
  await expect(row.getByText("Off", { exact: true })).toBeVisible();
  await enabled.click();
  await expect(schedule).toBeVisible();

  // Deletion keeps the report and the routine's line, without their thread actions.
  await details
    .getByRole("button", { name: "More actions for Reminders" })
    .click();
  await window.getByRole("menuitem", { name: "Delete routine" }).click();
  await window
    .getByRole("button", { name: "Delete routine", exact: true })
    .click();
  await details.getByRole("button", { name: "Close", exact: true }).click();
  await expect(line).toContainText("This routine was deleted");
  await expect(actions.getByRole("button", { name: "Copy text" })).toHaveCount(
    2,
  );
  await expect(
    actions.getByRole("button", { name: /Continue in thread|View thread/ }),
  ).toHaveCount(0);
});

test("removing the selected routine does not switch its controls to another schedule", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const save = (name: string) => ({
    name: "call_tool",
    arguments: {
      id: "save_routine",
      input: {
        name,
        instruction: `Check ${name}.`,
        when: "Every Monday at 9:00",
        schedule: "0 9 * * 1",
        report: "every",
      },
    },
  });
  profile.model.replies.push(
    { toolCalls: [save("Invoices"), save("Stock"), save("Labels")] },
    { text: "Scheduled all three checks." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, title } = parts(window);
  await editor.fill(
    "Check invoices, stock and labels separately every Monday at 9.",
  );
  await editor.press("Enter");
  await expect(transcript).toContainText("Scheduled all three checks.");
  await title.getByRole("button").click();
  const details = window.getByRole("dialog");
  await details.getByRole("tab", { name: "Routines" }).click();
  const other = await profile.hostClient();
  const [agent] = (await other.request("agent/list", {})).agents;
  const { routines } = await other.request("routine/list", {
    agentId: agent?.id ?? "",
  });
  const [first, second, third] = routines;
  if (!first || !second || !third) throw new Error("Missing routine");
  // The first routine opens automatically. The member chooses the others.
  for (const [current, next] of [
    [first, second],
    [second, third],
  ] as const) {
    await expect(details).toContainText(current.instruction);
    await other.request("routine/delete", { routineId: current.id });
    await expect(details).toContainText("This routine was deleted");
    await expect(
      details.getByRole("button", { name: "Test", exact: true }),
    ).toHaveCount(0);
    await details.getByRole("button", { name: next.name }).click();
  }
  await expect(details).toContainText(third.instruction);
  await other.close();
});
