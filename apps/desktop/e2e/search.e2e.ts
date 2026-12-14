// Search: Ctrl+F in an agent's chat, which jumps between the matches, loads older messages for one
// far back, shows a long message whole and opens a thread for its match; and Ctrl+K across agents,
// which finds an agent and a message in another agent's chat or a thread and opens it there; each
// also from its control in the window.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import {
  agentRow,
  createAgent,
  expect,
  firstAgent,
  marked,
  parts,
  sendFrom,
  test,
  threadFrom,
} from "./app.ts";

/** Whether the current match lies inside the transcript's view. */
function currentInView(window: Page) {
  return window.evaluate(() => {
    const [range] = CSS.highlights.get("find-current") ?? [];
    const view = document
      .querySelector('[aria-label="Conversation"]')
      ?.getBoundingClientRect();
    if (!(range instanceof Range) || view === undefined) return false;
    const at = range.getBoundingClientRect();
    return at.top >= view.top && at.bottom <= view.bottom;
  });
}

/**
 * Whether the message of the current match and Jump to newest message, floating over the
 * transcript, overlap.
 */
function matchUnderJump(window: Page) {
  return window.evaluate(() => {
    const [range] = CSS.highlights.get("find-current") ?? [];
    const jump = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Jump to newest message"),
    );
    const message = (range?.startContainer.parentElement ?? null)?.closest(
      "[data-item]",
    );
    if (!message || jump === undefined) return null;
    const at = message.getBoundingClientRect();
    const over = jump.getBoundingClientRect();
    return !(
      at.bottom <= over.top ||
      at.top >= over.bottom ||
      at.right <= over.left ||
      at.left >= over.right
    );
  });
}

/** Replies in a thread on the chat's latest reply with `text`, waits for `reply`, and closes it. */
async function threadOnLatest(window: Page, text: string, reply: string) {
  const { transcript, pane, paneEditor } = parts(window);
  await transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .last()
    .press("Enter");
  await paneEditor.fill(text);
  await paneEditor.press("Enter");
  await expect(pane).toContainText(reply);
  return pane;
}

test("Ctrl+F jumps between the chat's matches, loading the older messages one is in, shows a long message whole, and moves between a thread and the chat with one match marked at a time", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // A control character JSON escapes as six bytes, so this reply fills a page of turns on its own
  // (4 MiB) and the turn before it is on an earlier page.
  profile.model.replies.push(
    { text: "Here are the shipments." },
    { text: "Tracking it." },
    { text: "Noted." },
    { text: "The zanzibar file is in the archive." },
    { text: "\u0001".repeat(700_000) },
    { text: "Going on from here." },
  );
  let window = await profile.launch({ host });
  let chat = parts(window);
  await chat.editor.fill("List the okapi shipments");
  await chat.send.click();
  await expect(chat.transcript).toContainText("Here are the shipments.");
  const thread = await threadOnLatest(
    window,
    "Track the okapi shipment",
    "Tracking it.",
  );
  await thread.getByRole("button", { name: "Close thread" }).click();
  await expect(thread).toBeHidden();
  // Longer than the 32,768 characters a message shows before Show the whole message.
  await chat.editor.fill(
    `${"Notes on the quarter. ".repeat(1000)}The walrus figures are late. ${"More notes follow. ".repeat(1000)}`,
  );
  await chat.send.click();
  await expect(chat.transcript).toContainText("Noted.");
  await chat.editor.fill("Where is the zanzibar file?");
  await chat.send.click();
  await expect(chat.transcript).toContainText("in the archive.");
  await chat.editor.fill("Zanzibar again, with the whole log");
  await chat.send.click();
  await expect(chat.transcript).toContainText("Zanzibar again");
  await expect(chat.stop).toHaveCount(0);

  // Opened again, the chat shows only its latest page.
  await profile.quit();
  window = await profile.launch({ host });
  chat = parts(window);
  await expect(chat.userMessages).toHaveCount(1);

  await chat.transcript.click();
  await window.keyboard.press("Control+f");
  const field = window.getByRole("searchbox", {
    name: "Search chat and threads",
  });
  await expect(field).toBeFocused();
  await field.fill("ZANZ");
  const count = window.getByRole("status").filter({ hasText: / of / });
  await expect(count).toHaveText("1 of 3");
  await expect.poll(() => marked(window, "find-current")).toEqual(["Zanzibar"]);

  // Enter goes to the older match: the one page that ends with its turn shows in place of the
  // latest, and the match scrolls into view, the other match shown there marked too.
  await field.press("Enter");
  await expect(count).toHaveText("2 of 3");
  await expect(chat.transcript).toContainText(
    "The zanzibar file is in the archive.",
  );
  await expect(chat.transcript).not.toContainText("Zanzibar again");
  await expect.poll(() => marked(window, "find-current")).toEqual(["zanzibar"]);
  await expect.poll(() => currentInView(window)).toBe(true);
  expect(await marked(window, "find")).toEqual(["zanzibar"]);

  await field.press("Enter");
  await expect(count).toHaveText("3 of 3");
  await expect(
    window.getByRole("button", { name: "Older match" }),
  ).toBeDisabled();
  await field.press("Shift+Enter");
  await expect(count).toHaveText("2 of 3");

  // Escape, also from the bar's buttons, closes the search, takes its marks away and gives focus
  // back to the transcript it was opened from.
  await window.getByRole("button", { name: "Newer match" }).focus();
  await window.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
  await expect(chat.transcript).toBeFocused();
  await expect.poll(() => marked(window, "find")).toEqual([]);

  // An empty Send goes back to the latest turns, as a send and Jump to newest message do, and
  // follows the turn it starts (code review).
  await chat.send.click();
  await expect(chat.transcript).toContainText("Zanzibar again");
  await expect(chat.transcript).toContainText("Going on from here.");

  // The header's button opens it too.
  await window
    .getByRole("button", { name: /^Search chat and threads/ })
    .click();
  await expect(field).toBeFocused();
  await field.fill("archive");
  await expect(count).toHaveText("1 of 1");
  await expect(
    window.getByRole("button", { name: "Newer match" }),
  ).toBeDisabled();

  // A match past a long message's preview shows the whole message, the match marked.
  await field.fill("walrus");
  await expect.poll(() => marked(window, "find-current")).toEqual(["walrus"]);
  await expect(
    chat.transcript.getByRole("button", { name: /Show the whole message/ }),
  ).toHaveCount(0);
  await expect.poll(() => currentInView(window)).toBe(true);

  // A match in a thread opens it in the pane beside the chat; the member's typing stays in the
  // search.
  await field.fill("okapi");
  await expect(count).toHaveText("1 of 2");
  const { pane } = chat;
  await expect(pane).toContainText("Track the okapi shipment");
  await expect(field).toBeFocused();
  await expect(chat.title).toHaveText("Assistant");
  await expect
    .poll(() => marked(window, "find-pane-current"))
    .toEqual(["okapi"]);

  // The older match is in the chat, which closes the pane and its marks; back in the thread, the
  // chat lets go of its own; closing the search takes the pane's away and leaves it open.
  await field.press("Enter");
  await expect(count).toHaveText("2 of 2");
  await expect(pane).toBeHidden();
  await expect.poll(() => marked(window, "find-current")).toEqual(["okapi"]);
  expect(await marked(window, "find-pane-current")).toEqual([]);
  await field.press("Shift+Enter");
  await expect(count).toHaveText("1 of 2");
  await expect
    .poll(() => marked(window, "find-pane-current"))
    .toEqual(["okapi"]);
  expect(await marked(window, "find-current")).toEqual([]);
  await field.press("Escape");
  await expect(pane).toBeVisible();
  await expect.poll(() => marked(window, "find-pane-current")).toEqual([]);
});

// Code review: a match's page of one turn sits against the composer and cannot scroll, so Jump to
// newest message, floating over the transcript's foot, must keep clear of it, also in a narrow
// window.
test("a match on a page too short to scroll stays clear of Jump to newest message in a narrow window", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // The second reply fills a page on its own, so the first turn is a page by itself.
  profile.model.replies.push(
    { text: "The walrus file is in the archive, under the walrus tab." },
    { text: "\u0001".repeat(700_000) },
  );
  let window = await profile.launch({ host });
  let chat = parts(window);
  await chat.editor.fill("Where is the walrus file?");
  await chat.send.click();
  await expect(chat.transcript).toContainText("under the walrus tab.");
  await chat.editor.fill("Send the whole log");
  await chat.send.click();
  await expect(chat.transcript).toContainText("Send the whole log");
  await expect(chat.stop).toHaveCount(0);
  await profile.quit();
  window = await profile.launch({ host });
  chat = parts(window);
  await expect(chat.userMessages).toHaveCount(1);
  await window.setViewportSize({ width: 480, height: 700 });

  await chat.transcript.click();
  await window.keyboard.press("Control+f");
  const field = window.getByRole("searchbox", {
    name: "Search chat and threads",
  });
  await field.fill("walrus");
  const count = window.getByRole("status").filter({ hasText: / of / });
  await expect(count).toHaveText("1 of 2");
  await expect(
    window.getByRole("button", { name: "Jump to newest message" }),
  ).toBeVisible();
  for (const at of ["1 of 2", "2 of 2"]) {
    await expect(count).toHaveText(at);
    await expect.poll(() => currentInView(window)).toBe(true);
    await expect.poll(() => matchUnderJump(window)).toBe(false);
    await field.press("Enter");
  }
});

test("Ctrl+K finds an agent and a message in another agent's chat or a thread, opens each by key or click, and in a narrow window shows the chat for a match in it while the chat's search stays in view", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here are the shipments." },
    { text: "Tracking it." },
  );
  const window = await profile.launch({ host });
  const { editor, send, title, transcript } = parts(window);
  await editor.fill("List the shipments");
  await send.click();
  await expect(transcript).toContainText("Here are the shipments.");
  const pane = await threadOnLatest(
    window,
    "Track the okapi shipment",
    "Tracking it.",
  );
  await pane.getByRole("button", { name: "Close thread" }).click();
  await expect(pane).toBeHidden();

  await createAgent(window, "Ledger");
  await editor.fill("Book the quokka invoice for March");
  await send.click();
  await expect(transcript).toContainText("That is the whole reply.");
  await agentRow(window, "Assistant").getByRole("button").first().click();
  await expect(title).toHaveText("Assistant");

  // The top bar's search field opens it; an agent found by the start of its name opens its
  // chat.
  await window
    .getByRole("banner")
    .getByRole("button", { name: "Search agents, threads and messages" })
    .click();
  const field = window.getByRole("combobox", {
    name: "Search agents, threads and messages",
  });
  await expect(field).toBeFocused();
  await field.fill("led");
  const results = window.getByRole("listbox", {
    name: "Search agents, threads and messages",
  });
  const agents = results
    .getByRole("group", { name: "Agents" })
    .getByRole("option");
  await expect(agents).toHaveCount(1);
  await expect(agents).toHaveAccessibleName("Ledger");
  // A result shows the hand, as every control does.
  expect(
    await agents.evaluate((option) => getComputedStyle(option).cursor),
  ).toBe("pointer");
  await field.press("Enter");
  await expect(field).toHaveCount(0);
  await expect(title).toHaveText("Ledger");
  await expect(title).toBeFocused();

  // Ctrl+K from another agent's chat finds the message and opens it there, its words marked.
  await agentRow(window, "Assistant").getByRole("button").first().click();
  await expect(title).toHaveText("Assistant");
  await editor.focus();
  await window.keyboard.press("Control+k");
  await field.fill("quokka march");
  const message = results
    .getByRole("group", { name: "Messages" })
    .getByRole("option");
  await expect(message).toHaveCount(1);
  // Where it is, then its sender, the member's own name while none is set.
  await expect(message).toHaveAccessibleName(
    /^You, in Ledger, .+: Book the quokka invoice for March$/,
  );
  await expect(message.locator("mark")).toHaveText(["quokka", "March"]);
  await message.click();
  await expect(field).toHaveCount(0);
  await expect(title).toHaveText("Ledger");
  await expect
    .poll(() => marked(window, "find-current"))
    .toEqual(["quokka", "March"]);

  // The chat took the match: shown again, it does not go back to it. A send goes back to the latest
  // turns and lets go of a match, its marks too.
  await agentRow(window, "Assistant").getByRole("button").first().click();
  await expect(title).toHaveText("Assistant");
  await expect.poll(() => marked(window, "find-current")).toEqual([]);
  await agentRow(window, "Ledger").getByRole("button").first().click();
  await expect(title).toHaveText("Ledger");
  await expect(transcript).toContainText("That is the whole reply.");
  expect(await marked(window, "find-current")).toEqual([]);
  await window.keyboard.press("Control+k");
  await field.fill("quokka march");
  await expect(message).toHaveCount(1);
  await field.press("Enter");
  await expect
    .poll(() => marked(window, "find-current"))
    .toEqual(["quokka", "March"]);
  await editor.fill("And the April one");
  await send.click();
  await expect.poll(() => marked(window, "find-current")).toEqual([]);

  // Escape closes it, focus back where it was.
  await editor.focus();
  await window.keyboard.press("Control+k");
  await expect(field).toBeFocused();
  await field.press("Escape");
  await expect(field).toHaveCount(0);
  await expect(editor).toBeFocused();

  // Nothing found says so.
  await window.keyboard.press("Control+k");
  await field.fill("xylophone");
  await expect(window.getByRole("dialog")).toContainText(
    "No agents, threads or messages match.",
  );

  // The thread's title matches too, so the thread comes first, by its title. A match
  // in a thread of an agent says so, and opens its chat with the thread in the pane beside it.
  await field.fill("okapi");
  const titled = results
    .getByRole("group", { name: "Threads" })
    .getByRole("option");
  await expect(titled).toHaveAccessibleName(
    /^Thread Track the okapi shipment, in Assistant, /,
  );
  await expect(message).toHaveCount(1);
  await expect(message).toHaveAccessibleName(
    /^You, in Thread in Assistant: Track the okapi shipment, /,
  );
  await field.press("ArrowDown");
  await field.press("Enter");
  await expect(title).toHaveText("Assistant");
  await expect(pane).toContainText("Track the okapi shipment");
  await expect
    .poll(() => marked(window, "find-pane-current"))
    .toEqual(["okapi"]);

  // An open search asks again when a thread is deleted, here by another app, so its match goes.
  await window.keyboard.press("Control+k");
  await field.fill("okapi");
  await expect(message).toHaveCount(1);
  const other = await profile.hostClient();
  const agent = await firstAgent(other);
  const [thread] = (
    await other.request("thread/onChat", { chatId: agent.chatId, after: null })
  ).threads;
  if (thread === undefined) throw new Error("no thread");
  await other.request("thread/delete", { threadId: thread.id });
  await expect(message).toHaveCount(0);
  await expect(titled).toHaveCount(0);
  await other.close();
  await field.press("Escape");

  // In a narrow window the thread pane takes the chat's place; a match in the chat, and New message
  // on the same agent, show the chat, closing the pane first.
  await window.setViewportSize({ width: 1000, height: 800 });
  profile.model.replies.push(
    { text: "The gnu invoice is booked." },
    { text: "Tracking it." },
  );
  await editor.fill("Book the gnu invoice");
  await editor.press("Enter");
  await expect(transcript).toContainText("The gnu invoice is booked.");
  await threadOnLatest(window, "Track the gnu parcel", "Tracking it.");
  await expect(transcript).toBeHidden();
  // The chat's search bar shows over whichever of the two shows its match.
  await window.keyboard.press("Control+f");
  const find = window.getByRole("searchbox", {
    name: "Search chat and threads",
  });
  await find.fill("gnu");
  const count = window.getByRole("status").filter({ hasText: / of / });
  await expect(count).toHaveText("1 of 3");
  await expect(pane).toBeVisible();
  await expect(find).toBeFocused();
  await find.press("Enter");
  await expect(count).toHaveText("2 of 3");
  await expect(transcript).toBeVisible();
  await expect(find).toBeFocused();
  await find.press("Shift+Enter");
  await expect(count).toHaveText("1 of 3");
  await expect(pane).toBeVisible();
  await expect(find).toBeFocused();
  await find.press("Escape");
  await expect(find).toHaveCount(0);

  await window.keyboard.press("Control+k");
  await field.fill("gnu booked");
  await expect(message).toHaveCount(1);
  await field.press("Enter");
  await expect(pane).toBeHidden();
  await expect(transcript).toBeVisible();
  await expect
    .poll(() => marked(window, "find-current"))
    .toEqual(["gnu", "booked"]);

  await transcript.getByRole("button", { name: /2 replies/ }).click();
  await expect(transcript).toBeHidden();
  await window.keyboard.press("Control+n");
  await expect(pane).toBeHidden();
  await expect(transcript).toBeVisible();
});

// The Threads tab has no search of its own; the app's search finds a thread by the title the host
// made for it, which no message holds, five at a time with Show more threads, keeps each title as
// it is now while it shows, and opens one beside its agent's chat. Re-review of search: a title
// that came to match stayed out of an open search, and one changed while the window was away
// stayed stale.
test("Ctrl+K finds threads by the title the host made, shows more of them, keeps their titles and which match current, also across a reconnect, and opens one beside its chat", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here are the shipments." },
    { text: "It left Antwerp this morning." },
  );
  profile.model.titles.push({ text: "Okapi shipment status" });
  const window = await profile.launch({ host });
  const { editor, send, transcript } = parts(window);
  await editor.fill("List the shipments");
  await send.click();
  await expect(transcript).toContainText("Here are the shipments.");
  const pane = await threadOnLatest(
    window,
    "Where is the one for the zoo?",
    "It left Antwerp this morning.",
  );
  const heading = pane.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText("Okapi shipment status");
  await pane.getByRole("button", { name: "Close thread" }).click();

  // Five newer threads the host titles the same, started by another app.
  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const started: string[] = [];
  for (let crate = 1; crate <= 5; crate++) {
    profile.model.titles.push({ text: "Okapi shipment status" });
    const sent = await sendFrom(client, agent.chatId, `Crate ${crate}`);
    started.push(
      await threadFrom(client, agent, sent, `Where is crate ${crate}?`),
    );
  }
  await expect
    .poll(async () =>
      (
        await client.request("thread/headers", { threadIds: started })
      ).threads.map(({ title }) => title),
    )
    .toEqual(Array(5).fill("Okapi shipment status"));

  await window.keyboard.press("Control+k");
  const field = window.getByRole("combobox", {
    name: "Search agents, threads and messages",
  });
  await field.fill("okapi status");
  const results = window.getByRole("listbox", {
    name: "Search agents, threads and messages",
  });
  const threads = results
    .getByRole("group", { name: "Threads" })
    .getByRole("option");
  await expect(threads).toHaveCount(5);
  await expect(threads.first()).toHaveAccessibleName(
    /^Thread Okapi shipment status, in Assistant, /,
  );
  await expect(threads.first().locator("mark")).toHaveText(["Okapi", "status"]);
  await expect(results.getByRole("group", { name: "Messages" })).toHaveCount(0);

  // A title changed while the window is away shows once it is back: each Ready asks again.
  await client.close();
  await profile.stopHost();
  const db = new DatabaseSync(join(profile.root, "host", "runner.db"));
  db.prepare(
    "UPDATE threads SET thread = json_set(thread, '$.title', ?) WHERE id = ?",
  ).run("Okapi status while away", started[4] ?? "");
  db.close();
  await profile.startHost();
  await expect(threads.first()).toHaveAccessibleName(
    /^Thread Okapi status while away, in Assistant, /,
  );
  const other = await profile.hostClient();

  const more = window.getByRole("button", { name: "Show more threads" });
  await more.click();
  await expect(threads).toHaveCount(6);
  await expect(more).toHaveCount(0);

  // Renamed while the results show: one shows its new title, one whose title lost the words goes,
  // and comes back at its place once its title has them again.
  await other.request("thread/update", {
    threadId: started[0] ?? "",
    title: "Okapi crate status",
  });
  await expect(threads.nth(4)).toHaveAccessibleName(
    /^Thread Okapi crate status, in Assistant, /,
  );
  await other.request("thread/update", {
    threadId: started[1] ?? "",
    title: "Zebra crate",
  });
  await expect(threads).toHaveCount(5);
  await expect(results).not.toContainText("Zebra crate");
  await other.request("thread/update", {
    threadId: started[1] ?? "",
    title: "Zebra crate status for the okapi",
  });
  await expect(threads).toHaveCount(6);
  await expect(threads.nth(3)).toHaveAccessibleName(
    /^Thread Zebra crate status for the okapi, in Assistant, /,
  );

  // The oldest, the sixth, opens beside its chat.
  await threads.last().click();
  await expect(field).toHaveCount(0);
  await expect(heading).toHaveText("Okapi shipment status");
  await expect(pane).toContainText("It left Antwerp this morning.");
});
