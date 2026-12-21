// Deleting a message takes its More actions with it, so focus must land somewhere the member can
// go on from: the transcript it was in, unless the member put it somewhere before the host answered.
import { agentRow, expect, parts, test, toolbarOf } from "./app.ts";

test("after a message is deleted, focus stays in the transcript it was in", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Noted." });
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("My card PIN is 9921");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");

  const mine = transcript.getByRole("group", { name: "Message from You" });
  await (await toolbarOf(mine))
    .getByRole("button", { name: "More actions" })
    .click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  await window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" })
    .click();
  await expect(transcript).not.toContainText("9921");
  await expect(transcript).toBeFocused();
});

// The message, and the dialog with it, go as its deletion's event arrives; the host answers once it
// has removed the message's files, which can take seconds. Focus moved on that answer took the
// member's keys from the message box they had clicked meanwhile.
test("focus the member puts in the message box before the host answers a deletion stays there", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Noted." });
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("My card PIN is 9921");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");

  const mine = transcript.getByRole("group", { name: "Message from You" });
  await (await toolbarOf(mine))
    .getByRole("button", { name: "More actions" })
    .click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  const answer = await profile.holdReplies(["message/delete"]);
  await window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" })
    .click();
  await expect(transcript).not.toContainText("9921");
  await editor.click();
  await answer.release();
  // Replies and events reach the window on one channel, in order: once another app's new agent
  // shows, the answer released before it has arrived too, and a frame later any focus it moves.
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  await expect(agentRow(window, "Bea")).toBeVisible();
  await window.evaluate(() => new Promise(requestAnimationFrame));
  await expect(editor).toBeFocused();
});
