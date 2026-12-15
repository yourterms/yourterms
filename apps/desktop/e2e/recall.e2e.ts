// Up and Down for earlier messages, as Claude Desktop and ChatGPT desktop: Up in an empty message
// box brings back the member's last message in this chat or thread, further Up older and Down
// newer, never over a draft; an edit makes it a draft sent as a new message; and Use again on the
// member's message puts its text in the box, a draft there kept as the recovery copy.
import { expect, parts, test } from "./app.ts";

test("Up in an empty box steps back through this conversation's messages and Down forward, never over a draft", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Noted." },
    { text: "Booked." },
    { text: "Booked for two." },
    { text: "Only here." },
  );
  const window = await profile.launch({ host });
  const { chat, transcript, editor, pane, paneEditor } = parts(window);
  await editor.fill("Plan the trip");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");
  const hotel = "Book the hotel\nnear the station";
  await editor.fill(hotel);
  await editor.press("Enter");
  await expect(transcript).toContainText("Booked.");

  // Up from the empty box: the last message, then the one before; the oldest stays.
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue(hotel);
  await expect(chat).toContainText("Earlier message 1 of 2 · ↓ newer");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Plan the trip");
  await expect(chat).toContainText("Earlier message 2 of 2");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Plan the trip");
  // Down shows the newer one with the caret at its end; Up first walks up its lines.
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue(hotel);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue(hotel);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Plan the trip");
  // Down past the newest empties the box again.
  await editor.press("ArrowDown");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("");
  await expect(chat).not.toContainText("Earlier message");

  // Never over a draft.
  await editor.fill("Pack light");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Pack light");

  // An edit makes it a draft: Up moves the caret, and it sends as a new message, the newest.
  await editor.fill("");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue(hotel);
  await editor.press("Control+End");
  await editor.pressSequentially(" for two");
  await expect(chat).not.toContainText("Earlier message");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue(`${hotel} for two`);
  await editor.press("Enter");
  await expect(transcript).toContainText("Booked for two.");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue(`${hotel} for two`);
  // Down first walks down its lines from the caret at its start.
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue(`${hotel} for two`);
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("");

  // A thread's box brings back the thread's own messages only.
  const plan = transcript
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: "Plan the trip" });
  await plan.hover();
  await plan
    .getByRole("button", { name: "Reply in thread to your message" })
    .click();
  await paneEditor.fill("Only in the thread");
  await paneEditor.press("Enter");
  await expect(pane).toContainText("Only here.");
  await paneEditor.press("ArrowUp");
  await expect(paneEditor).toHaveValue("Only in the thread");
  await paneEditor.press("ArrowUp");
  await expect(paneEditor).toHaveValue("Only in the thread");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue(`${hotel} for two`);
});

test("Use again in the member's message's More actions puts its text in the box, a draft there kept to restore", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Noted." });
  const window = await profile.launch({ host });
  const { chat, transcript, editor } = parts(window);
  await editor.fill("Plan the trip");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");
  const plan = transcript
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: "Plan the trip" });

  // With the key that brings back the last one.
  const useAgain = window.getByRole("menuitem", { name: "Use again" });
  await plan.hover();
  await plan.getByRole("button", { name: "More actions" }).click();
  await expect(useAgain).toContainText("↑");
  await useAgain.click();
  await expect(editor).toHaveValue("Plan the trip");
  await expect(editor).toBeFocused();
  // Over a draft it takes the draft's place and keeps the draft to restore.
  await editor.fill("Pack light");
  await plan.hover();
  await plan.getByRole("button", { name: "More actions" }).click();
  await useAgain.click();
  await expect(editor).toHaveValue("Plan the trip");
  await expect(
    chat.getByRole("button", { name: "Restore earlier draft" }),
  ).toBeVisible();
});
