// Forward message… and Share file…: Show more reaches agents past the picker's page, a name typed
// but not chosen holds the forward, Forward again pressed twice sends once, and the Share dialog
// cannot be closed while its upload is on its way.
import {
  agentRow,
  deliver,
  expect,
  parts,
  settled,
  test,
  toolbarOf,
} from "./app.ts";

test("Show more reaches every agent, a forward waits while another name is typed, Forward again sends once, and Share holds while its upload goes", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  // More agents of one name than the picker lists (MAX_LISTED, 50).
  for (const _ of Array(51))
    await client.request("agent/create", { name: "Twin" });
  await client.close();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { error: { status: 401, body: '{"error":{"message":"Bad key."}}' } },
    { text: "Got it all." },
    { text: "Got the file." },
  );
  const window = await profile.launch({ host });
  const { title, transcript, editor } = parts(window);
  await deliver(editor, "drop", [
    {
      name: "trip.txt",
      mimeType: "",
      bytes: [...Buffer.from("Day one: Ghent")],
    },
  ]);
  await editor.fill("Plan the trip");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is the plan.");

  // Another name typed but not chosen holds the forward: it never goes to the chip shown.
  const reply = transcript.getByRole("group", {
    name: "Message from Assistant",
  });
  await (await toolbarOf(reply))
    .getByRole("button", { name: "Forward message…" })
    .click();
  const forwarding = window.getByRole("dialog", {
    name: "Forward this message",
  });
  const to = forwarding.getByRole("combobox", { name: "Find an agent" });
  // Show more, the page's last option, lists the rest, from the keyboard too, with the next page's
  // first agent active where Show more was.
  await to.fill("twin");
  const twins = forwarding.getByRole("option", { name: "Twin", exact: true });
  await expect(twins).toHaveCount(50);
  await to.press("ArrowUp");
  await to.press("Enter");
  await expect(twins).toHaveCount(51);
  await expect(twins.last()).toHaveAttribute("aria-selected", "true");
  await to.fill("be");
  await to.press("Enter");
  await to.fill("Assis");
  // Forced, since Playwright waits for a button marked aria-disabled; the mouse still presses it.
  await forwarding
    .getByRole("button", { name: "Forward", exact: true })
    .click({ force: true });
  await expect(forwarding.getByRole("alert")).toContainText("Choose an agent");
  expect(profile.model.requests).toHaveLength(1);
  await to.press("Escape");
  // Longer than a message keeps whole in its item, so Forward again reads it back from the file
  // the host saved it as, and a second press comes while that read is on its way.
  const note = forwarding.getByRole("textbox", { name: "Message" });
  await note.fill("n".repeat(40_000));
  await note.press("Enter");

  // Bea's turn fails; Forward again, pressed twice, sends the forward once more.
  await expect(title).toHaveText("Bea");
  const again = transcript.getByRole("button", { name: "Forward again" });
  await expect(again).toBeVisible();
  const read = await profile.holdReplies(["file/read"]);
  await again.press("Enter");
  await expect.poll(read.held).toBe(1);
  await expect(again).toHaveAttribute("aria-disabled", "true");
  await again.press("Enter");
  await read.release();
  await expect(transcript).toContainText("Got it all.");

  // While the file's upload is on its way, Close and Escape leave the Share dialog as it is.
  await agentRow(window, "Assistant").getByRole("button").first().click();
  const open = transcript.getByRole("button", { name: "Open trip.txt" });
  await expect(open).toBeVisible();
  await settled(transcript);
  await open.click();
  const viewer = window.getByRole("dialog", { name: "trip.txt" });
  await viewer.getByRole("button", { name: "Share file…" }).click();
  const sharing = window.getByRole("dialog", { name: "Share this file" });
  await sharing.getByRole("combobox", { name: "Find an agent" }).fill("Bea");
  await sharing.getByRole("option", { name: "Bea" }).click();
  await sharing.getByRole("textbox", { name: "Message" }).fill("For you");
  const held = await profile.holdReplies(["file/upload"]);
  await sharing.getByRole("button", { name: "Share", exact: true }).click();
  await expect.poll(held.held).toBe(1);
  await sharing.getByRole("button", { name: "Close" }).click({ force: true });
  await window.keyboard.press("Escape");
  await expect(sharing).toBeVisible();
  await expect(sharing.getByRole("button", { name: "Sharing…" })).toBeVisible();
  await held.release();
  await expect(sharing).toBeHidden();
  await expect(title).toHaveText("Bea");
  await expect(transcript).toContainText("Got the file.");
  // The share's request comes after any second forward the double press sent: there is none.
  await expect
    .poll(() => JSON.stringify(profile.model.requests).includes("For you"))
    .toBe(true);
  expect(profile.model.requests).toHaveLength(4);
});
