// Up and Down for earlier messages, as Claude Desktop and ChatGPT desktop: Up in an empty message
// box brings back the member's last message in this chat or thread, further Up older and Down
// newer, never over a draft; an edit makes it a draft sent as a new message; and Use again on the
// member's message puts its text in the box, a draft there kept as the recovery copy.
import { expect, parts, sendFrom, test } from "./app.ts";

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

test("Use again puts a message's text in the box to send as it is, Up reads the messages as they are at each press, and only the box's own changes keep its place", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  profile.model.replies.push(
    { text: "Noted." },
    { text: "Removed." },
    { text: "Kept." },
    { text: "Sent again." },
  );
  // A message that starts with a `/` word, which the `/` menu would take.
  await sendFrom(client, agent.chatId, "/th");
  await sendFrom(client, agent.chatId, "Remove this");
  await sendFrom(client, agent.chatId, "Keep this");
  await client.close();
  const window = await profile.launch({ host });
  const { chat, transcript, editor, pane, paneEditor } = parts(window);
  await expect(transcript).toContainText("Kept.");
  const message = (text: string) =>
    transcript
      .getByRole("group", { name: "Message from You" })
      .filter({ hasText: text });
  const useAgain = window.getByRole("menuitem", { name: "Use again" });
  async function chooseUseAgain(text: string) {
    await message(text).hover();
    await message(text).getByRole("button", { name: "More actions" }).click();
    await useAgain.click();
  }

  // A message deleted while Up shows another is passed over by the next Up.
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Keep this");
  await message("Remove this").hover();
  await message("Remove this")
    .getByRole("button", { name: "More actions" })
    .click();
  await window.getByRole("menuitem", { name: "Delete message…" }).click();
  await window
    .getByRole("dialog", { name: "Delete this message?" })
    .getByRole("button", { name: "Delete message" })
    .click();
  await expect(transcript).not.toContainText("Remove this");
  await editor.focus();
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("/th");
  await expect(chat).toContainText("Earlier message 2 of 2");
  await editor.fill("");

  // Use again, with the key that brings back the last one, puts the text in the box with focus
  // there; one that starts with a `/` word opens no `/` menu, so Enter sends it as it is.
  await message("/th").hover();
  await message("/th").getByRole("button", { name: "More actions" }).click();
  await expect(useAgain).toContainText("↑");
  await useAgain.click();
  await expect(editor).toHaveValue("/th");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveAttribute("aria-expanded", "false");
  await editor.press("Enter");
  await expect(transcript).toContainText("Sent again.");
  await expect(editor).toHaveValue("");

  // Over a draft, even one Up brought back, it takes the draft's place and keeps the draft to
  // restore; that draft restored is an ordinary draft, which Down leaves alone.
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("/th");
  await chooseUseAgain("Keep this");
  await expect(editor).toHaveValue("Keep this");
  await expect(chat).not.toContainText("Earlier message");
  await chat.getByRole("button", { name: "Restore earlier draft" }).click();
  await window
    .getByRole("menuitem", { name: /^Replace draft with earlier draft/ })
    .click();
  await expect(editor).toHaveValue("/th");
  await expect(chat).not.toContainText("Earlier message");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("/th");

  // The member's message on top of its thread offers Use again too, into the thread's box.
  await message("Keep this").hover();
  await message("Keep this")
    .getByRole("button", { name: "Reply in thread to your message" })
    .click();
  const parent = pane
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: "Keep this" });
  await parent.hover();
  await parent.getByRole("button", { name: "More actions" }).click();
  await useAgain.click();
  await expect(paneEditor).toHaveValue("Keep this");
});

test("Use again and Up read a long message whole, keep a draft typed meanwhile, and a read that failed says so only until the box changes", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  profile.model.replies.push({ text: "Noted." }, { text: "Read it." });
  await sendFrom(client, agent.chatId, "Older text");
  // Past the longest text a message holds, so the host keeps it as a file.
  const long = `January agenda ${"apple ".repeat(5500)}closing line`;
  const longId = await sendFrom(client, agent.chatId, long);
  const window = await profile.launch({ host });
  const { chat, transcript, editor } = parts(window);
  await expect(transcript).toContainText("Read it.");
  const mine = transcript
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: "January agenda" });

  // A draft typed while Use again reads the file is kept as the recovery copy. M on the message
  // opens its More actions, as the bar's button pinned inside so tall a message moves under a click.
  const read = await profile.holdReplies(["file/read"]);
  await mine.focus();
  await mine.press("m");
  await window.getByRole("menuitem", { name: "Use again" }).click();
  await expect.poll(read.held).toBe(1);
  await editor.fill("Draft while waiting");
  await read.release();
  await expect(editor).toHaveValue(long);
  await chat.getByRole("button", { name: "Restore earlier draft" }).click();
  await window
    .getByRole("menuitem", { name: /^Replace draft with earlier draft/ })
    .click();
  await expect(editor).toHaveValue("Draft while waiting");
  await editor.fill("");

  // Its file deleted before the window hears of it: Up says why, until Up shows another message.
  const release = await profile.holdEvents();
  const other = await profile.hostClient();
  await other.request("message/delete", {
    threadId: agent.chatId,
    itemId: longId,
  });
  await other.close();
  await editor.press("ArrowUp");
  await expect(chat).toContainText("This file is no longer on the agent host.");
  await expect(editor).toHaveValue("");
  await release();
  await expect(transcript).not.toContainText("January agenda");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Older text");
  await expect(chat).toContainText("Earlier message 1 of 1 · ↓ newer");
  await expect(chat).not.toContainText("no longer on the agent host");
  await client.close();
});

test("an archived chat's messages offer no Use again, as it has no message box", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const { agent } = await client.request("agent/create", { name: "Bea" });
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  profile.model.replies.push({ text: "Noted." });
  await sendFrom(client, agent.chatId, "Archive example");
  await client.request("agent/update", { agentId: agent.id, archived: true });
  await client.close();
  const window = await profile.launch({ host });
  await window.getByRole("button", { name: /^Archived/ }).click();
  await window.getByRole("button", { name: /^Bea/ }).first().click();
  const { chat, transcript } = parts(window);
  await expect(
    chat.getByRole("button", { name: "Restore agent" }),
  ).toBeVisible();
  const mine = transcript.getByRole("group", { name: "Message from You" });
  await mine.hover();
  await mine.getByRole("button", { name: "More actions" }).click();
  await expect(
    window.getByRole("menuitem", { name: "Delete message…" }),
  ).toBeVisible();
  await expect(window.getByRole("menuitem", { name: "Use again" })).toHaveCount(
    0,
  );
});
