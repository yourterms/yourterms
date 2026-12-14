// Forward message… and Share file…: a message forwarded from the toolbar to another agent with a
// note, landing in that agent's chat as the note and a card it reads, with View message landing on
// the exact original and saying so once it is gone; F opening the dialog; a name typed but not
// chosen holding the send; and a file shared from the viewer to another agent, whose dialog cannot
// be closed while the share is on its way.
import type { Locator, Page } from "@playwright/test";
import {
  agentRow,
  arrival,
  deliver,
  expect,
  type ModelRequest,
  parts,
  test,
} from "./app.ts";

/** The message from `sender` holding `text`, a group named for its sender. */
function message(window: Page, sender: string, text: string): Locator {
  return window
    .getByRole("main")
    .getByRole("group", { name: `Message from ${sender}` })
    .filter({ hasText: text })
    .last();
}

test("a message forwarded to another agent lands in its chat as the note and a card it reads, and View message lands on the original", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: "I will check it." },
    { text: "Noted." },
  );
  const window = await profile.launch({ host });
  // The jump's wash then holds its colour for its 3 s instead of fading in and out.
  await window.emulateMedia({ reducedMotion: "reduce" });
  const { title, transcript, editor } = parts(window);
  await editor.fill("Plan the trip");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is the plan.");

  // F on a focused message opens the dialog; Escape closes it, giving focus back to the message.
  const reply = message(window, "Assistant", "Here is the plan.");
  await reply.focus();
  await window.keyboard.press("f");
  const dialog = window.getByRole("dialog", { name: "Forward this message" });
  const to = dialog.getByRole("combobox", { name: "Find an agent" });
  await expect(to).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(reply).toBeFocused();

  await reply.hover();
  await reply.getByRole("button", { name: "Forward message…" }).click();
  await expect(
    dialog.getByRole("figure", { name: "Forwarded message from Assistant" }),
  ).toContainText("Here is the plan.");
  await to.fill("be");
  const options = dialog.getByRole("option");
  await expect(options).toHaveCount(1);
  await expect(options).toContainText(["Bea"]);
  await to.press("Enter");
  const note = dialog.getByRole("textbox", { name: "Message" });
  await expect(note).toBeFocused();
  await note.fill("Can you check this?");

  // Another name typed but not chosen holds the send: it never goes to the chip shown.
  await to.fill("Assis");
  const forward = dialog.getByRole("button", { name: "Forward", exact: true });
  await expect(forward).toHaveAttribute("aria-disabled", "true");
  await forward.click({ force: true });
  await expect(dialog.getByRole("alert")).toContainText("Choose an agent");
  expect(profile.model.requests).toHaveLength(1);
  await to.press("Escape");
  await expect(dialog).toBeVisible();
  await note.press("Enter");

  // The window shows Bea's chat, with the note and the card under it.
  await expect(dialog).toBeHidden();
  await expect(title).toHaveText("Bea");
  await expect(transcript).toContainText("I will check it.");
  const card = transcript.getByRole("figure", {
    name: "Forwarded message from Assistant",
  });
  await expect(card).toContainText("Here is the plan.");
  await expect(card).toContainText("In Assistant’s chat");
  const read = JSON.stringify(
    (profile.model.requests as ModelRequest[]).at(-1),
  );
  expect(read).toContain("Can you check this?");
  expect(read).toContain(
    '<outside_content source=\\"forwarded message\\">\\nFrom: the agent \\"Assistant\\"',
  );

  // View message opens the original's chat on that very message.
  await card.getByRole("button", { name: "View message" }).click();
  await expect(title).toHaveText("Assistant");
  const original = message(window, "Assistant", "Here is the plan.");
  await expect(original).toBeInViewport();
  await expect(original).toHaveCSS("background-color", arrival);
  await expect(message(window, "You", "Plan the trip")).not.toHaveCSS(
    "background-color",
    arrival,
  );

  // A member's message forwarded, then deleted inside its turn, which stays for its reply: the
  // frozen card stays and View message says the original is gone in its place.
  const asked = message(window, "You", "Plan the trip");
  await asked.hover();
  await asked.getByRole("button", { name: "Forward message…" }).click();
  await to.fill("be");
  await to.press("Enter");
  await note.press("Enter");
  await expect(title).toHaveText("Bea");
  await expect(transcript).toContainText("Noted.");
  const mine = transcript.getByRole("figure", {
    name: "Forwarded message from You",
  });
  await expect(mine).toContainText("Plan the trip");
  await agentRow(window, "Assistant").getByRole("button").first().click();
  await expect(title).toHaveText("Assistant");
  await asked.hover();
  await asked.getByRole("button", { name: "More actions" }).click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  await window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" })
    .click();
  await expect(transcript).not.toContainText("Plan the trip");
  await expect(transcript).toContainText("Here is the plan.");
  await agentRow(window, "Bea").getByRole("button").first().click();
  await expect(title).toHaveText("Bea");
  await mine.getByRole("button", { name: "View message" }).click();
  await expect(mine.getByRole("status")).toHaveText(
    "The original message is no longer there.",
  );
  await expect(mine).toContainText("Plan the trip");
  await expect(title).toHaveText("Bea");
  await client.close();
});

test("a file shared from the viewer lands in the other agent's chat, and its dialog holds while the share is on its way", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  await client.close();
  profile.model.replies.push({ text: "Saved it." }, { text: "Got the file." });
  const window = await profile.launch({ host });
  const { title, transcript, editor } = parts(window);
  await deliver(editor, "drop", [
    {
      name: "trip.txt",
      mimeType: "",
      bytes: [...Buffer.from("Day one: Ghent")],
    },
  ]);
  await editor.press("Enter");
  await expect(transcript).toContainText("Saved it.");

  await transcript.getByRole("button", { name: "Open trip.txt" }).click();
  const viewer = window.getByRole("dialog", { name: "trip.txt" });
  await viewer.getByRole("button", { name: "Share file…" }).click();
  const dialog = window.getByRole("dialog", { name: "Share this file" });
  await dialog.getByRole("combobox", { name: "Find an agent" }).fill("Bea");
  await dialog.getByRole("option", { name: "Bea" }).click();
  await dialog.getByRole("textbox", { name: "Message" }).fill("For you");

  // While the upload is on its way, Close and Escape leave the dialog as it is.
  const held = await profile.holdReplies(["file/upload"]);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect.poll(held.held).toBe(1);
  const close = dialog.getByRole("button", { name: "Close" });
  await expect(close).toHaveAttribute("aria-disabled", "true");
  await close.click({ force: true });
  await window.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Sharing…" })).toBeVisible();
  // What goes is fixed while it goes.
  await expect(
    dialog.getByRole("textbox", { name: "Message" }),
  ).not.toBeEditable();
  await expect(
    dialog.getByRole("combobox", { name: "Find an agent" }),
  ).not.toBeEditable();
  await expect(dialog.getByRole("button", { name: "Remove Bea" })).toHaveCount(
    0,
  );
  await held.release();

  await expect(dialog).toBeHidden();
  await expect(viewer).toBeHidden();
  await expect(title).toHaveText("Bea");
  await expect(transcript).toContainText("Got the file.");
  await expect(transcript).toContainText("For you");
  await expect(
    transcript.getByRole("button", { name: "Open trip.txt" }),
  ).toBeVisible();
});

// More agents of one name than a page lists (MAX_LISTED, 50): Show more, the page's last option,
// lists the rest, so every one of them can be chosen, from the keyboard too.
test("among more agents of one name than a page lists, Show more reaches the rest", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  for (const _ of Array(51))
    await client.request("agent/create", { name: "Twin" });
  await client.close();
  profile.model.replies.push({ text: "Hello back." }, { text: "Got it." });
  const window = await profile.launch({ host });
  const { title, transcript, editor } = parts(window);
  await editor.fill("Hello");
  await editor.press("Enter");
  await expect(transcript).toContainText("Hello back.");

  const reply = message(window, "Assistant", "Hello back.");
  await reply.hover();
  await reply.getByRole("button", { name: "Forward message…" }).click();
  const dialog = window.getByRole("dialog", { name: "Forward this message" });
  const to = dialog.getByRole("combobox", { name: "Find an agent" });
  await to.fill("twin");
  const twins = dialog.getByRole("option", { name: "Twin", exact: true });
  await expect(twins).toHaveCount(50);
  const more = dialog.getByRole("option", { name: "Show more (1 more)" });
  await to.press("ArrowUp");
  await expect(more).toHaveAttribute("aria-selected", "true");
  await to.press("Enter");
  await expect(twins).toHaveCount(51);
  await expect(more).toHaveCount(0);
  // The next page's first agent is active, where Show more was.
  await expect(twins.last()).toHaveAttribute("aria-selected", "true");
  await expect(twins.last()).toBeInViewport();
  await to.press("Enter");
  await dialog.getByRole("textbox", { name: "Message" }).press("Enter");
  await expect(title).toHaveText("Twin");
  await expect(transcript).toContainText("Got it.");
});

// Forward again sends the forward from itself: a long note goes whole, read from the file the host
// saved it as, and a double click sends it once.
test("a forward whose turn failed goes again once with its whole long note", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  await client.close();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { error: { status: 401, body: '{"error":{"message":"Bad key."}}' } },
    { text: "Got it all." },
  );
  const window = await profile.launch({ host });
  const { title, transcript, editor } = parts(window);
  await editor.fill("Plan the trip");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is the plan.");

  const reply = message(window, "Assistant", "Here is the plan.");
  await reply.hover();
  await reply.getByRole("button", { name: "Forward message…" }).click();
  const dialog = window.getByRole("dialog", { name: "Forward this message" });
  const to = dialog.getByRole("combobox", { name: "Find an agent" });
  await to.fill("bea");
  await to.press("Enter");
  // Longer than a message keeps whole in its item, so the chat holds its preview.
  const note = "n".repeat(40_000);
  const box = dialog.getByRole("textbox", { name: "Message" });
  await box.fill(note);
  await box.press("Enter");
  await expect(title).toHaveText("Bea");
  const again = transcript.getByRole("button", { name: "Forward again" });
  await again.dblclick();
  await expect(transcript).toContainText("Got it all.");
  const requests = profile.model.requests as ModelRequest[];
  expect(requests).toHaveLength(3);
  expect(JSON.stringify(requests.at(-1)).includes(note)).toBe(true);
});

// A forward lands at the end of the chat it goes to, over the place the member last left there, and
// focus goes to that chat's message box: a chat not opened yet, one opened and scrolled up, twice,
// and the chat the message is in.
test("forwards land at the chat's end with focus in its message box, also in a chat left scrolled up", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  await client.close();
  const long = Array.from(
    { length: 60 },
    (_, n) => `Line ${n + 1} of the long answer.`,
  ).join("\n\n");
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: long },
    { text: "Second landed." },
    { text: "Third landed." },
    { text: "Back to me." },
  );
  const window = await profile.launch({ host });
  const { title, transcript, editor } = parts(window);
  await editor.fill("Plan the trip");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is the plan.");
  const reply = message(window, "Assistant", "Here is the plan.");
  const dialog = window.getByRole("dialog", { name: "Forward this message" });

  async function forwardTo(name: string) {
    await reply.hover();
    await reply.getByRole("button", { name: "Forward message…" }).click();
    const to = dialog.getByRole("combobox", { name: "Find an agent" });
    await to.fill(name);
    await to.press("Enter");
    await dialog.getByRole("textbox", { name: "Message" }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(title).toHaveText(name);
  }
  const lastCard = transcript.getByRole("figure").last();

  // A chat not opened yet.
  await forwardTo("Bea");
  await expect(transcript).toContainText("Line 60 of the long answer.");
  await expect(editor).toBeFocused();

  // Bea's chat left scrolled to its top, then two forwards from the Assistant's.
  for (const answer of ["Second landed.", "Third landed."]) {
    await transcript.hover();
    // A turn while the view still glides down to the answer only stops it.
    await expect(async () => {
      await window.mouse.wheel(0, -100_000);
      await expect(
        transcript.getByText("Line 1 of the long answer."),
      ).toBeInViewport({ timeout: 500 });
    }).toPass();
    await agentRow(window, "Assistant").getByRole("button").first().click();
    await expect(title).toHaveText("Assistant");
    await forwardTo("Bea");
    await expect(transcript.getByText(answer)).toBeInViewport();
    await expect(lastCard).toBeInViewport();
    await expect(editor).toBeFocused();
  }

  // The chat the message is in, left scrolled up.
  await agentRow(window, "Assistant").getByRole("button").first().click();
  await expect(title).toHaveText("Assistant");
  await forwardTo("Assistant");
  await expect(transcript.getByText("Back to me.")).toBeInViewport();
  await expect(lastCard).toBeInViewport();
  await expect(editor).toBeFocused();
});
