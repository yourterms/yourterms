// A member deletes their own message: Delete on pointing at it asks first and says what may live
// on, the message leaves the chat and what the agent is sent, and a deleted message with a thread
// shows "This message was deleted" above its thread's line, in the chat and on top of the thread,
// whose next request no longer carries it.
import type { Page } from "@playwright/test";
import { expect, type ModelRequest, parts, test } from "./app.ts";

/** The member's message holding `text`, with its actions. */
function message(window: Page, text: string) {
  return window
    .getByRole("main")
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: text });
}

test("deleting a message takes it out of the chat and the agent's next request, and a deleted parent keeps its thread", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Noted." },
    { text: "Here is the plan." },
    { text: "A cheaper plan." },
    { text: "A faster plan." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript, pane, paneEditor } = parts(window);
  await editor.fill("My card PIN is 9921-xylo");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");
  await editor.fill("Plan the trip");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is the plan.");

  // Delete asks first, saying what may live on.
  const pin = message(window, "My card PIN is 9921-xylo");
  await pin.hover();
  await pin.getByRole("button", { name: "More actions" }).click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  const confirm = window.getByRole("dialog", { name: "Delete this message?" });
  await expect(confirm).toContainText(
    "The agent may still remember it through earlier summaries, its replies or its memory; you can ask it to forget.",
  );
  await confirm.getByRole("button", { name: "Delete message" }).click();
  await expect(transcript).not.toContainText("9921-xylo");
  await expect(transcript).toContainText("Noted.");
  // Its More actions went with it: focus stays in the transcript it was in.
  await expect(transcript).toBeFocused();

  // A thread on the next message, then that message deleted: its thread stays.
  const plan = message(window, "Plan the trip");
  await plan.hover();
  await plan
    .getByRole("button", { name: "Reply in thread to your message" })
    .click();
  await paneEditor.fill("Make it cheaper");
  await paneEditor.press("Enter");
  await expect(pane).toContainText("A cheaper plan.");
  // Deleted from the top of its thread, as in a narrow window where the pane takes the chat's place.
  const parent = pane
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: "Plan the trip" });
  await parent.hover();
  await parent.getByRole("button", { name: "More actions" }).click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  await window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" })
    .click();
  await expect(transcript).toContainText("This message was deleted");
  await expect(transcript).not.toContainText("Plan the trip");
  await expect(
    transcript.getByRole("button", { name: /2 replies/ }),
  ).toBeVisible();
  await expect(pane).toContainText("This message was deleted");

  await paneEditor.fill("Make it faster");
  await paneEditor.press("Enter");
  await expect(pane).toContainText("A faster plan.");
  const last = JSON.stringify(
    (profile.model.requests as ModelRequest[]).at(-1)?.messages,
  );
  expect(last).not.toContain("9921-xylo");
  expect(last).not.toContain("Plan the trip");
  expect(last).toContain("(The user deleted this message.)");
});
