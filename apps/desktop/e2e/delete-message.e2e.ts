// Deleting a message takes its More actions with it, so focus must land somewhere the member can
// go on from: the transcript it was in.
import { expect, parts, test, toolbarOf } from "./app.ts";

test("after a message is deleted, focus stays in the transcript it was in", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Noted." },
    { text: "Next steps. ".repeat(60) },
  );
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("My card PIN is 9921");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");
  await editor.fill("What next?");
  await editor.press("Enter");
  await expect(transcript).toContainText("Next steps.");

  const mine = transcript
    .getByRole("group", { name: "Message from You" })
    .first();
  await (await toolbarOf(mine))
    .getByRole("button", { name: "More actions" })
    .click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  const dialog = window.getByRole("dialog", { name: "Delete this message?" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeFocused();
  await cancel.blur();
  await window.setViewportSize({ width: 320, height: 450 });
  await expect(window.getByText("Noted.")).not.toBeInViewport();
  await dialog.getByRole("button", { name: "Delete message" }).click();
  await expect(transcript).toBeFocused();
  // With the dialog closed, the list can let the offscreen row go.
  await expect(window.getByText("Noted.")).toHaveCount(0);
  await window.setViewportSize({ width: 1280, height: 820 });
  await expect(transcript).toContainText("Noted.");
  await expect(transcript).not.toContainText("9921");
});
