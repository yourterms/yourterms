// Routines: a run waiting on its card holds its routine.
import { expect, parts, test } from "./app.ts";

// A run that waits on its card holds its routine, so the next run cannot ask the same thing again.
// The routine's row and details say so and hold Test.
test("a run waiting on its card holds its routine and its Test in the agent's details", async ({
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
  await expect(test).toHaveAccessibleDescription(
    "A run of this routine waits for your answer to its card. No run starts until you answer or close it.",
  );
  await expect(test).toHaveAttribute("aria-disabled", "true");
});
