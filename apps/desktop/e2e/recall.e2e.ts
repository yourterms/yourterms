// Up and Down for earlier messages, as a shell's history: Up in the message box brings back the
// member's last message in this chat or thread, further Up older and Down newer, a draft kept aside
// until Down past the newest brings it back, or as the recovery copy once the message shown is sent
// or edited; an edit makes it a draft sent as a new message; and Use again on the member's message
// puts its text in the box, a draft there kept as the recovery copy.
import type { Locator, Page } from "@playwright/test";
import {
  agentRow,
  deliver,
  expect,
  type Profile,
  parts,
  sendFrom,
  test,
  threadFrom,
  toolbarOf,
} from "./app.ts";

// Past the longest text a message holds, so the host keeps it as a file.
const long = `January agenda ${"apple ".repeat(5500)}closing line`;

/** A file to drop on the message box. */
const notes = {
  name: "notes.txt",
  mimeType: "text/plain",
  bytes: [...Buffer.from("x")],
};

/**
 * The first agent's chat with `texts` sent to it by another app, each answered, beside the agents
 * `others`; the window open on the chat, and that app still connected, to act meanwhile.
 */
async function chatWith(
  profile: Profile,
  texts: string[],
  others: string[] = [],
) {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  for (const name of others) await client.request("agent/create", { name });
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const ids: string[] = [];
  for (const text of texts) {
    profile.model.replies.push({ text: "Noted." });
    ids.push(await sendFrom(client, agent.chatId, text));
  }
  const window = await profile.launch({ host });
  const view = parts(window);
  await expect(
    mine(window, (texts.at(-1) ?? "").slice(0, 14)).last(),
  ).toBeVisible();
  return { window, client, agent, ids, ...view };
}

/** The member's message in the open chat that holds `text`. */
function mine(window: Page, text: string): Locator {
  return parts(window)
    .transcript.getByRole("group", { name: "Message from You" })
    .filter({ hasText: text });
}

/**
 * Chooses Use again in the message's More actions, opened with its key M: the bar's button, pinned
 * inside a tall message, moves under a click.
 */
async function useAgainOn(window: Page, message: Locator) {
  await message.focus();
  await message.press("m");
  await window.getByRole("menuitem", { name: "Use again" }).click();
  await expect(window.getByRole("menu")).toHaveCount(0);
}

/** Opens Bea's chat, then the first agent's again, as the member leaving the chat and coming back. */
async function awayAndBack(window: Page) {
  const { title } = parts(window);
  await agentRow(window, "Bea").getByRole("button").first().click();
  await expect(title).toContainText("Bea");
  await agentRow(window, "Assistant").getByRole("button").first().click();
  await expect(title).toContainText("Assistant");
}

/** The status row's Restore earlier draft, which offers the newest recovery copy. */
function restoreDraft(window: Page): Locator {
  return parts(window).chat.getByRole("button", {
    name: "Restore earlier draft",
  });
}

test("Up in an empty box steps back through this conversation's messages and Down forward", async ({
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
  // Down past the newest empties the box again, with no draft kept.
  await editor.press("ArrowDown");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("");
  await expect(chat).not.toContainText("Earlier message");
  await expect(restoreDraft(window)).toHaveCount(0);

  // An edit makes it a draft: Up moves the caret, and it sends as a new message, the newest.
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
  await (await toolbarOf(plan))
    .getByRole("button", { name: "Continue in thread from your message" })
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

  // A message deleted while Up shows another is passed over by the next Up.
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Keep this");
  await (await toolbarOf(message("Remove this")))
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
  await (await toolbarOf(message("/th")))
    .getByRole("button", { name: "More actions" })
    .click();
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
  await useAgainOn(window, message("Keep this"));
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
  await (await toolbarOf(message("Keep this")))
    .getByRole("button", { name: "Continue in thread from your message" })
    .click();
  const parent = pane
    .getByRole("group", { name: "Message from You" })
    .filter({ hasText: "Keep this" });
  await useAgainOn(window, parent);
  await expect(paneEditor).toHaveValue("Keep this");
});

test("Up over a draft keeps it aside, and Down past the newest brings it back as it was, its files too, the caret at its end", async ({
  profile,
}) => {
  const { window, client, chat, editor } = await chatWith(profile, [
    "Oldest",
    "Latest",
  ]);
  const chip = chat.getByRole("button", { name: "Remove notes.txt" });
  await editor.fill("My draft");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Latest");
  await expect(chat).toContainText("Earlier message 1 of 2");
  await expect(restoreDraft(window)).toHaveCount(0);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Oldest");
  await editor.press("ArrowDown");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("My draft");
  await expect(chat).not.toContainText("Earlier message");
  await expect(restoreDraft(window)).toHaveCount(0);
  await editor.pressSequentially("!");
  await expect(editor).toHaveValue("My draft!");

  // With a file: it goes aside with the text and comes back with it.
  await deliver(editor, "drop", [notes]);
  await expect(chip).toBeVisible();
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Latest");
  await expect(chip).toHaveCount(0);
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("My draft!");
  await expect(chip).toBeVisible();
  await editor.pressSequentially("?");
  await expect(editor).toHaveValue("My draft!?");
  await client.close();
});

test("Up over a draft, then the message shown sent, keeps the draft as the recovery copy", async ({
  profile,
}) => {
  const { window, client, transcript, editor } = await chatWith(profile, [
    "Latest",
  ]);
  await editor.fill("My draft");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Latest");
  profile.model.replies.push({ text: "Sent again." });
  await editor.press("Enter");
  await expect(transcript).toContainText("Sent again.");
  await expect(editor).toHaveValue("");
  await restoreDraft(window).click();
  await expect(editor).toHaveValue("My draft");
  await client.close();
});

test("Up over a draft, then the message shown edited, keeps the draft as the recovery copy", async ({
  profile,
}) => {
  const { window, client, chat, editor } = await chatWith(profile, [
    "Oldest",
    "Latest",
  ]);
  await editor.fill("My draft");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Latest");
  await editor.press("End");
  await editor.pressSequentially(" now");
  await expect(chat).not.toContainText("Earlier message");
  // The edit is an ordinary draft: Down leaves it, and the draft kept aside waits to be restored.
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("Latest now");
  await restoreDraft(window).click();
  await window
    .getByRole("menuitem", { name: /^Replace draft with earlier draft/ })
    .click();
  await expect(editor).toHaveValue("My draft");
  await client.close();
});

// Only the newest recovery copy kept its files: a draft kept on top of an older one lost them.
test("each recovery copy keeps its own files under newer ones, and they come back with it", async ({
  profile,
}) => {
  const { window, client, chat, transcript, editor } = await chatWith(profile, [
    "Latest",
  ]);
  const chip = (name: string) =>
    chat.getByRole("button", { name: `Remove ${name}` });
  // Restore earlier draft over the draft, once the menu of the one before has closed.
  async function replaceWithEarlier() {
    await restoreDraft(window).click();
    await window
      .getByRole("menuitem", { name: /^Replace draft with earlier draft/ })
      .click();
    await expect(window.getByRole("menu")).toHaveCount(0);
  }
  await editor.fill("My draft");
  await deliver(editor, "drop", [notes]);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Latest");
  profile.model.replies.push({ text: "Sent again." });
  await editor.press("Enter");
  await expect(transcript).toContainText("Sent again.");

  await editor.fill("Second draft");
  await deliver(editor, "drop", [{ ...notes, name: "second.txt" }]);
  await expect(chip("second.txt")).toBeVisible();
  await useAgainOn(window, mine(window, "Latest").first());
  await expect(editor).toHaveValue("Latest");
  await expect(chip("second.txt")).toHaveCount(0);

  // The newest copy back, then, past the one its restoring kept, the older one with its file.
  await replaceWithEarlier();
  await expect(editor).toHaveValue("Second draft");
  await expect(chip("second.txt")).toBeVisible();
  await chat.getByRole("button", { name: "Dismiss earlier draft" }).click();
  await replaceWithEarlier();
  await expect(editor).toHaveValue("My draft");
  await expect(chip("notes.txt")).toBeVisible();
  await expect(chip("second.txt")).toHaveCount(0);
  await replaceWithEarlier();
  await expect(editor).toHaveValue("Second draft");
  await expect(chip("second.txt")).toBeVisible();
  await expect(chip("notes.txt")).toHaveCount(0);
  await client.close();
});

// Up during an upload moved the uploading file aside: the message left without it.
test("Up while the draft's files upload leaves the box alone, and the message leaves with them", async ({
  profile,
}) => {
  const { window, client, transcript, editor } = await chatWith(profile, [
    "Latest",
  ]);
  const upload = await profile.holdReplies(["file/upload"]);
  await editor.fill("Read this");
  await deliver(editor, "drop", [notes]);
  profile.model.replies.push({ text: "Got the notes." });
  await editor.press("Enter");
  await expect.poll(upload.held).toBe(1);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Read this");
  await upload.release();
  await expect(transcript).toContainText("Got the notes.");
  await expect(mine(window, "Read this")).toContainText("notes.txt");
  await expect(editor).toHaveValue("");
  await client.close();
});

// The pane's draft is kept by its parent message, which the deleted thread's ID did not reach.
test("a deleted thread takes its pane's draft kept aside, and its file, with it", async ({
  profile,
}) => {
  const { window, client, agent, ids, pane, paneEditor } = await chatWith(
    profile,
    ["Latest"],
  );
  profile.model.replies.push({ text: "Only here." });
  const threadId = await threadFrom(
    client,
    agent,
    ids[0] ?? "",
    "In the thread",
  );
  const latest = mine(window, "Latest");
  await latest.getByRole("button", { name: /In the thread/ }).click();
  await expect(pane).toContainText("Only here.");
  await paneEditor.fill("Old draft");
  await deliver(paneEditor, "drop", [notes]);
  await paneEditor.press("ArrowUp");
  await expect(paneEditor).toHaveValue("In the thread");

  await client.request("thread/delete", { threadId });
  await expect(pane).toHaveCount(0);
  await (await toolbarOf(latest))
    .getByRole("button", { name: "Continue in thread from your message" })
    .click();
  await expect(paneEditor).toHaveValue("");
  await expect(
    pane.getByRole("button", { name: "Restore earlier draft" }),
  ).toHaveCount(0);
  await expect(
    pane.getByRole("button", { name: "Remove notes.txt" }),
  ).toHaveCount(0);
  await client.close();
});

// Use again's second caret placement, a frame later, landed in the message Up wrote meanwhile.
test("Use again's caret placement after the menu closes leaves a message Up showed since alone", async ({
  profile,
}) => {
  const { window, client, editor } = await chatWith(profile, [
    "Old",
    "Latest longer",
  ]);
  await holdFrames(window);
  await useAgainOn(window, mine(window, "Old"));
  await expect(editor).toHaveValue("Old");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Latest longer");
  await runFrames(window);
  await editor.pressSequentially("!");
  await expect(editor).toHaveValue("!Latest longer");
  await client.close();
});

// The caret's offsets were read against the draft, which keeps Windows line breaks the editor
// shows as one character, so Down past the newest never came.
test("Down past a message with Windows line breaks brings the draft back", async ({
  profile,
}) => {
  const { client, agent, transcript, editor } = await chatWith(profile, [
    "Earlier",
  ]);
  profile.model.replies.push({ text: "Lines noted." });
  await sendFrom(client, agent.chatId, "One\r\nTwo\r\n3");
  await expect(transcript).toContainText("Lines noted.");
  await editor.fill("Aside");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("One\nTwo\n3");
  await editor.press("Control+End");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("Aside");
  await client.close();
});

// The `/` menu let Up through while it matched nothing, which put an earlier message over the query.
test("Up while the `/` menu is open, also with nothing to choose, brings back no earlier message", async ({
  profile,
}) => {
  const { client, chat, editor } = await chatWith(profile, ["Latest"]);
  await editor.pressSequentially("/nothingmatches");
  await expect(editor).toHaveAttribute("aria-expanded", "true");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("/nothingmatches");
  await expect(chat).not.toContainText("Earlier message");
  await client.close();
});

/** Makes the window's next frames wait until `runFrames` runs them. */
async function holdFrames(window: Page) {
  await window.evaluate(() => {
    const waiting: FrameRequestCallback[] = [];
    Object.assign(globalThis, { waitingFrames: waiting });
    globalThis.requestAnimationFrame = (callback) => waiting.push(callback);
  });
}

async function runFrames(window: Page) {
  await window.evaluate(() => {
    const { waitingFrames } = globalThis as unknown as {
      waitingFrames: FrameRequestCallback[];
    };
    for (const callback of waitingFrames.splice(0)) callback(0);
  });
}

/** Fills the window's storage until it takes no more, as a full one. */
async function fillStorage(window: Page) {
  await window.evaluate(() => {
    let size = 1 << 20;
    let at = 0;
    while (size > 0)
      try {
        localStorage.setItem(`filler-${at++}`, "x".repeat(size));
      } catch {
        size = Math.floor(size / 2);
      }
  });
}

test("when a draft fits in the new thread but its send does not, the pane with the text shows the error", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, pane, paneEditor } = parts(window);
  const text = "Check the invoice ".repeat(100).trim();
  await window.evaluate(() => localStorage.setItem("room", "x".repeat(2400)));
  await fillStorage(window);
  await window.evaluate(() => localStorage.removeItem("room"));
  await editor.fill(text);
  await editor.press("ControlOrMeta+Alt+Enter");
  await expect(paneEditor).toHaveValue(text);
  await expect(pane).toContainText("Message not sent");
  await expect(chat).not.toContainText("Message not sent");
  await window.reload();
  await chat.getByRole("tab", { name: /^Threads/ }).click();
  await chat.getByRole("button", { name: /^Check the invoice/ }).click();
  await expect(paneEditor).toHaveValue(text);
});

// A Restore whose copy the storage refused stayed pending, so the next Up could overwrite the
// only saved copy; now nothing is displaced without a saved copy.
test("with the storage full, Up over a draft and Use again do nothing and say so", async ({
  profile,
}) => {
  const { window, client, chat, editor } = await chatWith(profile, [
    "Old",
    "Latest",
  ]);
  await editor.fill("My draft");
  await fillStorage(window);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("My draft");
  await expect(chat).toContainText("Not enough space to keep your draft");
  await expect(chat).not.toContainText("Earlier message");
  await editor.pressSequentially("!");
  await expect(chat).not.toContainText("Not enough space");
  await useAgainOn(window, mine(window, "Old"));
  await expect(editor).toHaveValue("My draft!");
  await expect(chat).toContainText("Not enough space to keep your draft");
  await client.close();
});

// A refused save threw out of the effect that leaves a chat, which replaced the window with Reload.
test("with the storage full, leaving a chat keeps its draft in the window", async ({
  profile,
}) => {
  const { window, client, editor } = await chatWith(
    profile,
    ["Latest"],
    ["Bea"],
  );
  await fillStorage(window);
  await editor.fill("Kept in memory");
  await awayAndBack(window);
  await expect(editor).toHaveValue("Kept in memory");
  await client.close();
});

// Use again and Restore during an upload moved its file into a copy: the message left without it.
test("while a message's files upload, Use again, Restore earlier draft and New skill are not offered", async ({
  profile,
}) => {
  const { window, client, transcript, editor } = await chatWith(profile, [
    "Old",
    "Latest",
  ]);
  await editor.fill("Earlier draft");
  await useAgainOn(window, mine(window, "Old"));
  await expect(restoreDraft(window)).toBeVisible();
  const upload = await profile.holdReplies(["file/upload"]);
  await editor.fill("Read this");
  await deliver(editor, "drop", [notes]);
  profile.model.replies.push({ text: "Got the notes." });
  await editor.press("Enter");
  await expect.poll(upload.held).toBe(1);
  await expect(restoreDraft(window)).toHaveCount(0);
  const latest = mine(window, "Latest");
  await latest.focus();
  await latest.press("m");
  await expect(
    window.getByRole("menuitem", { name: "Delete message…" }),
  ).toBeVisible();
  await expect(window.getByRole("menuitem", { name: "Use again" })).toHaveCount(
    0,
  );
  await window.keyboard.press("Escape");
  await parts(window).title.getByRole("button").click();
  await window.getByRole("tab", { name: "Skills" }).click();
  const create = window.getByRole("button", { name: "New skill" });
  await expect(create).toHaveCount(0);
  await upload.release();
  await expect(create).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(transcript).toContainText("Got the notes.");
  await expect(mine(window, "Read this")).toContainText("notes.txt");
  await restoreDraft(window).click();
  await expect(editor).toHaveValue("Earlier draft");
  await client.close();
});

// With the uploading file removed, Up went through mid-send and took the file added since.
test("while a message is on its way, Up does nothing, also after its file is removed and another added", async ({
  profile,
}) => {
  const { client, chat, transcript, editor } = await chatWith(profile, [
    "Latest",
  ]);
  const upload = await profile.holdReplies(["file/upload"]);
  await editor.fill("Read this");
  await deliver(editor, "drop", [notes]);
  profile.model.replies.push({ text: "Got it." });
  await editor.press("Enter");
  await expect.poll(upload.held).toBe(1);
  await chat.getByRole("button", { name: "Remove notes.txt" }).click();
  await deliver(editor, "drop", [{ ...notes, name: "next.txt" }]);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Read this");
  await upload.release();
  await expect(transcript).toContainText("Got it.");
  await expect(editor).toHaveValue("");
  await expect(
    chat.getByRole("button", { name: "Remove next.txt" }),
  ).toBeVisible();
  await client.close();
});

// The pane's draft was found by the thread's parent in the lists, which an idle thread with its
// pane closed had left; the deletion itself names the parent.
test("a thread deleted after its pane closed takes the pane's draft kept aside with it", async ({
  profile,
}) => {
  const { window, client, agent, ids, pane, paneEditor } = await chatWith(
    profile,
    ["Latest"],
  );
  profile.model.replies.push({ text: "Only here." });
  const threadId = await threadFrom(
    client,
    agent,
    ids[0] ?? "",
    "In the thread",
  );
  const latest = mine(window, "Latest");
  await latest.getByRole("button", { name: /In the thread/ }).click();
  await expect(pane).toContainText("Only here.");
  await paneEditor.fill("Old draft");
  await deliver(paneEditor, "drop", [notes]);
  await paneEditor.press("ArrowUp");
  await expect(paneEditor).toHaveValue("In the thread");
  await pane.getByRole("button", { name: "Close thread" }).click();
  await expect(pane).toHaveCount(0);

  await client.request("thread/delete", { threadId });
  await (await toolbarOf(latest))
    .getByRole("button", { name: "Continue in thread from your message" })
    .click();
  await expect(paneEditor).toHaveValue("");
  await expect(
    pane.getByRole("button", { name: "Restore earlier draft" }),
  ).toHaveCount(0);
  await client.close();
});

// The later placement checked the old chat's draft, which another chat's Up does not change.
test("Use again's caret placement after the menu closes leaves another chat's box alone", async ({
  profile,
}) => {
  const { window, client, editor, title } = await chatWith(
    profile,
    ["Old"],
    ["Bea"],
  );
  const bea = (await client.request("agent/list", {})).agents.find(
    ({ name }) => name === "Bea",
  );
  if (bea === undefined) throw new Error("no Bea");
  await client.request("thread/subscribe", {
    threadId: bea.chatId,
    afterSeq: null,
  });
  profile.model.replies.push({ text: "Noted there." });
  await sendFrom(client, bea.chatId, "Elsewhere");
  await holdFrames(window);
  await useAgainOn(window, mine(window, "Old"));
  await expect(editor).toHaveValue("Old");
  await agentRow(window, "Bea").getByRole("button").first().click();
  await expect(title).toContainText("Bea");
  await expect(mine(window, "Elsewhere")).toBeVisible();
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Elsewhere");
  await runFrames(window);
  await editor.pressSequentially("!");
  await expect(editor).toHaveValue("!Elsewhere");
  await client.close();
});

// Putting back a withdrawn send with Replace added its files before its text, which the full
// storage then refused: half the action happened.
test("with the storage full, putting back a withdrawn send over a draft does nothing, not even its files", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const { chat, editor, send, stop } = parts(window);
  await profile.holdSends();
  await editor.fill("Check the accounts");
  await deliver(editor, "drop", [notes]);
  await send.click();
  await expect(
    chat.getByRole("button", { name: "Remove notes.txt" }),
  ).toHaveCount(0);
  await editor.fill("My draft");
  await stop.click();
  await expect(chat).toContainText("Send cancelled");
  await expect(editor).toHaveValue("My draft");
  await fillStorage(window);
  await chat.getByRole("button", { name: "Put back in message box" }).click();
  await window
    .getByRole("menuitem", { name: /^Replace draft with earlier message/ })
    .click();
  await expect(chat).toContainText("Not enough space to keep your draft");
  await expect(editor).toHaveValue("My draft");
  await expect(
    chat.getByRole("button", { name: "Remove notes.txt" }),
  ).toHaveCount(0);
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
  await (await toolbarOf(mine))
    .getByRole("button", { name: "More actions" })
    .click();
  await expect(
    window.getByRole("menuitem", { name: "Delete message…" }),
  ).toBeVisible();
  await expect(window.getByRole("menuitem", { name: "Use again" })).toHaveCount(
    0,
  );
});

// The flows below each keep a step, a choice or a send's clearing from outliving the draft or
// message it was made for.

test("once the message Up shows is deleted, Down moves the caret and no place is said", async ({
  profile,
}) => {
  const { client, agent, ids, chat, transcript, editor } = await chatWith(
    profile,
    ["Oldest", "Middle", "Latest"],
  );
  await editor.press("ArrowUp");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Middle");
  await expect(chat).toContainText("Earlier message 2 of 3");
  await client.request("message/delete", {
    threadId: agent.chatId,
    itemId: ids[1] ?? "",
  });
  await expect(transcript).not.toContainText("Middle");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("Middle");
  await expect(chat).not.toContainText("Earlier message");
  await client.close();
});

test("Use again of another message with the same words ends Up's place, so Down leaves the text", async ({
  profile,
}) => {
  const { window, client, chat, editor } = await chatWith(profile, [
    "Same",
    "Different",
    "Same",
  ]);
  await editor.press("ArrowUp");
  await expect(chat).toContainText("Earlier message 1 of 3");
  await useAgainOn(window, mine(window, "Same").first());
  await expect(editor).toHaveValue("Same");
  await expect(chat).not.toContainText("Earlier message");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("Same");
  await client.close();
});

test("Use again of a `/` message opens no `/` menu, also once the member left the chat and came back, so Enter sends it as it is", async ({
  profile,
}) => {
  const { window, client, transcript, editor } = await chatWith(
    profile,
    ["/th"],
    ["Bea"],
  );
  await useAgainOn(window, mine(window, "/th"));
  await expect(editor).toHaveValue("/th");
  await awayAndBack(window);
  await editor.focus();
  await expect(editor).toHaveAttribute("aria-expanded", "false");
  profile.model.replies.push({ text: "Sent again." });
  await editor.press("Enter");
  await expect(transcript).toContainText("Sent again.");
  await expect(editor).toHaveValue("");
  await client.close();
});

test("a long message kept as a file is passed over by Up and offers no Use again", async ({
  profile,
}) => {
  const { window, client, chat, editor } = await chatWith(profile, [
    "Older text",
    long,
  ]);
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Older text");
  await expect(chat).toContainText("Earlier message 1 of 1");
  const message = mine(window, "January agenda");
  await message.focus();
  await message.press("m");
  await expect(
    window.getByRole("menuitem", { name: "Delete message…" }),
  ).toBeVisible();
  await expect(window.getByRole("menuitem", { name: "Use again" })).toHaveCount(
    0,
  );
  await client.close();
});

test("a file added while Up shows a message ends its place for good, also once removed", async ({
  profile,
}) => {
  const { client, chat, editor } = await chatWith(profile, [
    "Oldest",
    "Latest",
  ]);
  await editor.press("ArrowUp");
  await expect(chat).toContainText("Earlier message 1 of 2");
  await deliver(editor, "drop", [notes]);
  await chat.getByRole("button", { name: "Remove notes.txt" }).click();
  await expect(
    chat.getByRole("button", { name: "Remove notes.txt" }),
  ).toHaveCount(0);
  await expect(chat).not.toContainText("Earlier message");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("Latest");
  await client.close();
});

test("a send whose files upload clears the draft only while it is the one sent, not other text with its words", async ({
  profile,
}) => {
  const { client, transcript, editor } = await chatWith(profile, ["Same"]);
  const upload = await profile.holdReplies(["file/upload"]);
  await editor.fill("Same");
  await deliver(editor, "drop", [notes]);
  profile.model.replies.push({ text: "Got the notes." });
  await editor.press("Enter");
  await expect.poll(upload.held).toBe(1);
  // Written again while the files upload (Use again is not offered meanwhile): the same words, a
  // new revision.
  await editor.fill("");
  await editor.pressSequentially("Same");
  await upload.release();
  await expect(transcript).toContainText("Got the notes.");
  await expect(editor).toHaveValue("Same");
  await client.close();
});

test("a message deleted elsewhere keeps Up's place, by the message shown, and its count", async ({
  profile,
}) => {
  const { client, agent, ids, chat, transcript, editor } = await chatWith(
    profile,
    ["Oldest", "Middle", "Latest"],
  );
  await editor.press("ArrowUp");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Middle");
  await client.request("message/delete", {
    threadId: agent.chatId,
    itemId: ids[2] ?? "",
  });
  await expect(transcript).not.toContainText("Latest");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("Oldest");
  await expect(chat).toContainText("Earlier message 2 of 2");
  await client.close();
});

test("a turn sent to the conversation ends Up's place, also once its message is deleted", async ({
  profile,
}) => {
  const { window, client, agent, chat, transcript, editor } = await chatWith(
    profile,
    ["Oldest", "Latest"],
  );
  await editor.press("ArrowUp");
  await expect(chat).toContainText("Earlier message 1 of 2");
  profile.model.replies.push({ text: "Extra noted." });
  const extra = await sendFrom(client, agent.chatId, "Extra");
  await client.request("message/delete", {
    threadId: agent.chatId,
    itemId: extra,
  });
  await expect(transcript).toContainText("Extra noted.");
  await expect(mine(window, "Extra")).toHaveCount(0);
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("Latest");
  await expect(chat).not.toContainText("Earlier message");
  await client.close();
});

test("Use again takes the place of the whole draft, its files too, and Restore earlier draft brings both back", async ({
  profile,
}) => {
  const { window, client, chat, editor } = await chatWith(profile, ["Latest"]);
  const chip = chat.getByRole("button", { name: "Remove notes.txt" });
  await editor.fill("Original");
  await deliver(editor, "drop", [notes]);
  await expect(chip).toBeVisible();
  await useAgainOn(window, mine(window, "Latest"));
  await expect(editor).toHaveValue("Latest");
  await expect(chip).toHaveCount(0);
  await chat.getByRole("button", { name: "Restore earlier draft" }).click();
  await window
    .getByRole("menuitem", { name: /^Replace draft with earlier draft/ })
    .click();
  await expect(editor).toHaveValue("Original");
  await expect(chip).toBeVisible();
  await client.close();
});

test("New message, also back on the same recipient, ends Up's place and the `/` menu of what the member typed before", async ({
  profile,
}) => {
  const { window, client, chat, editor } = await chatWith(profile, [
    "Oldest",
    "Latest",
  ]);
  const find = window.getByRole("combobox", { name: "Find an agent" });
  const chip = window.getByRole("button", { name: "Remove Assistant" });
  await holdFrames(window);
  async function sameRecipientAgain() {
    await window.keyboard.press("Control+n");
    // The opening frame used to take focus back from To: between the two Backspaces.
    await expect(chip).toBeVisible();
    await find.press("Backspace");
    await runFrames(window);
    await expect(find).toBeFocused();
    await window.keyboard.press("Backspace");
    await expect(chip).toHaveCount(0);
    await find.fill("Assistant");
    await find.press("Enter");
    await expect(chip).toBeVisible();
  }

  await editor.press("ArrowUp");
  await expect(chat).toContainText("Earlier message 1 of 2");
  await sameRecipientAgain();
  await expect(chat).not.toContainText("Earlier message");
  await window.getByRole("button", { name: "Close new message" }).click();
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("Latest");

  await editor.fill("/mem");
  await expect(editor).toHaveAttribute("aria-expanded", "true");
  await sameRecipientAgain();
  await editor.focus();
  await expect(editor).toHaveAttribute("aria-expanded", "false");
  await client.close();
});

test("after Escape closes the `/` menu, the member's next keystroke opens it again, also on text Use again put there", async ({
  profile,
}) => {
  const { window, client, editor } = await chatWith(profile, ["/me"]);
  await editor.pressSequentially("/th");
  await expect(editor).toHaveAttribute("aria-expanded", "true");
  await editor.press("Escape");
  await expect(editor).toHaveAttribute("aria-expanded", "false");
  await useAgainOn(window, mine(window, "/me"));
  await expect(editor).toHaveValue("/me");
  await editor.pressSequentially("m");
  await expect(editor).toHaveValue("/mem");
  await expect(editor).toHaveAttribute("aria-expanded", "true");
  await client.close();
});

test("Use again of the words already in the box leaves the caret at their end and nothing selected", async ({
  profile,
}) => {
  const { window, client, editor } = await chatWith(profile, ["Same"]);
  await editor.fill("Same");
  await editor.selectText();
  await useAgainOn(window, mine(window, "Same"));
  await editor.pressSequentially("!");
  await expect(editor).toHaveValue("Same!");
  await client.close();
});
