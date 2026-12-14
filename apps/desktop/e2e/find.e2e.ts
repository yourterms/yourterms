// Find in an agent's chat (Ctrl+F), which asks the host for the matches and steps through them.
import { expect, parts, test } from "./app.ts";

test("Ctrl+F finds the chat's matches newest first, and Enter goes on to the older one", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "The zanzibar file is in the archive." },
    { text: "Noted." },
  );
  const window = await profile.launch({ host });
  const { editor, transcript } = parts(window);
  await editor.fill("Where is the zanzibar file?");
  await editor.press("Enter");
  await expect(transcript).toContainText("in the archive.");
  await editor.fill("Zanzibar again");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");

  await window.keyboard.press("Control+f");
  const field = window.getByRole("searchbox", {
    name: "Search chat and threads",
  });
  await expect(field).toBeFocused();
  await field.fill("zanzibar");
  const count = window.getByRole("status").filter({ hasText: / of / });
  await expect(count).toHaveText("1 of 3");
  await field.press("Enter");
  await expect(count).toHaveText("2 of 3");
});
