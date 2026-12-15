// Deleting a message takes its More actions with it, so focus must land somewhere the member can
// go on from: the transcript it was in.
import { expect, parts, test, toolbarOf } from "./app.ts";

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
