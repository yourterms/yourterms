// Threads on the messages of an agent's chat: Reply in thread opens the thread in a pane beside the
// chat with its message on top, the message shows the thread's line, a reply can go to the chat as
// well and the thread's agent can post a result there, the agent's Threads list marks what needs
// the member, a thread has its own model, and a thread and the whole chat can be deleted.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Locator, Page } from "@playwright/test";
import {
  agentRow,
  expect,
  firstAgent,
  type ModelRequest,
  parts,
  sendFrom,
  tabTo,
  test,
  threadFrom,
} from "./app.ts";

/** The chat and the thread pane beside it, each with its transcript and message box. */
function sides(window: Page) {
  const p = parts(window);
  return {
    chat: { root: p.chat, transcript: p.transcript, editor: p.editor },
    pane: { root: p.pane, transcript: p.paneTranscript, editor: p.paneEditor },
  };
}

test("Reply in thread opens the thread beside the chat with its message on top, the message shows its line, and a reply sent to the chat as well shows there", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the moving plan." },
    { text: "Shorter now." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("Plan the move");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Here is the moving plan.");

  // Tab reaches the toolbar's Reply in thread from the transcript, which shows it.
  await chat.transcript.focus();
  await tabTo(
    window,
    chat.transcript.getByRole("button", {
      name: "Reply in thread",
      exact: true,
    }),
  );
  await window.keyboard.press("Enter");
  await expect(pane.root).toContainText("Here is the moving plan.");
  await expect(pane.editor).toBeFocused();
  await pane.editor.fill("Make it shorter");
  await pane.root
    .getByRole("checkbox", { name: "Also send to the chat" })
    .check();
  await pane.editor.press("Enter");
  await expect(pane.transcript).toContainText("Shorter now.");
  await expect(pane.transcript).toContainText("Also sent to the chat");

  // Under the agent's message, its thread's line; and the reply in the chat too, marked.
  const line = chat.transcript.getByRole("button", { name: /2 replies/ });
  await expect(line).toBeVisible();
  await expect(chat.transcript).toContainText("Make it shorter");
  await expect(chat.transcript).toContainText("Replied to a thread:");
  await expect(
    chat.transcript.getByRole("button", {
      name: "Reply in thread",
      exact: true,
    }),
  ).toHaveCount(0);

  // The thread's first request repeats the chat's, on the chat's cache key, then its notice.
  const sent = profile.model.requests as ModelRequest[];
  const [first, fork] = sent;
  expect(fork?.prompt_cache_key).toBe(first?.prompt_cache_key);
  expect(JSON.stringify(fork?.messages.slice(0, first?.messages.length))).toBe(
    JSON.stringify(first?.messages),
  );
  expect(JSON.stringify(fork?.messages)).toContain(
    "this is a thread, which the user started",
  );

  // Closed, it opens again from its line, clicked at its trailing end with the toolbar shown.
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await expect(pane.root).toBeHidden();
  await clickTrailingEnd(line);
  await expect(pane.transcript).toContainText("Shorter now.");
});

// The Threads tab is one list by latest activity under day headings, each thread by its title: its
// first line at once, then the one the host makes; its menu shows the thread in the chat, marks it
// unread, renames it for good and deletes it.
test("the Threads tab lists threads by title, newest activity first, and its menu shows one in the chat, marks it unread, renames and deletes it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the moving plan." },
    { text: "Friday it is." },
    { text: "Here are the invoices." },
    { text: "Two are open." },
  );
  // The first thread gets a title; the second's call gives none, so it keeps its first line.
  profile.model.titles.push({ text: "Office move to Friday" });
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  const heading = pane.root.getByRole("heading", { level: 1 });
  async function thread(
    ask: string,
    said: string,
    text: string,
    reply: string,
  ) {
    await chat.editor.fill(ask);
    await chat.editor.press("Enter");
    await expect(chat.transcript).toContainText(said);
    await chat.transcript
      .getByRole("button", { name: "Reply in thread", exact: true })
      .last()
      .press("Enter");
    await pane.editor.fill(text);
    await pane.editor.press("Enter");
    await expect(pane.transcript).toContainText(reply);
  }
  await thread(
    "Plan the move",
    "Here is the moving plan.",
    "Move it to Friday please",
    "Friday it is.",
  );
  // The pane's header names the thread: its first line, then the title made for it.
  await expect(heading).toHaveText("Office move to Friday");
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await thread(
    "List the invoices",
    "Here are the invoices.",
    "Which are open?",
    "Two are open.",
  );
  await pane.root.getByRole("button", { name: "Close thread" }).click();

  await chat.root.getByRole("tab", { name: /^Threads/ }).click();
  const page = chat.root.getByRole("region", { name: "Threads" });
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const rows = page.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Which are open?");
  await expect(rows.nth(0)).toContainText("Two are open.");
  await expect(rows.nth(1)).toContainText("Office move to Friday");
  const moved = page.getByRole("button", { name: /^Office move to Friday,/ });
  await expect(moved).not.toHaveAccessibleName(/Unread replies/);

  // Mark as unread, from the row's ⋯ that hovering shows.
  await moved.hover();
  await page
    .getByRole("button", { name: "Actions for Office move to Friday" })
    .click();
  await window.getByRole("menuitem", { name: "Mark as unread" }).click();
  await expect(moved).toHaveAccessibleName(/Unread replies/);
  await expect(window.getByRole("menu")).toHaveCount(0);

  // Rename thread…, from right-click: the member's title stays. Saved unchanged, it is still sent,
  // as the member's own title the host keeps.
  const open = page.getByRole("button", { name: /^Which are open\?,/ });
  const dialog = window.getByRole("dialog", { name: "Rename thread" });
  const field = dialog.getByRole("textbox", { name: "Title" });
  const replies = await profile.holdReplies(["thread/update"]);
  await open.click({ button: "right" });
  await window.getByRole("menuitem", { name: "Rename thread…" }).click();
  await expect(field).toHaveValue("Which are open?");
  await field.press("Enter");
  await expect.poll(replies.held).toBe(1);
  await replies.release();
  await expect(dialog).toHaveCount(0);
  await open.click({ button: "right" });
  await window.getByRole("menuitem", { name: "Rename thread…" }).click();
  await field.fill("Open invoices");
  await field.press("Enter");
  await expect(dialog).toHaveCount(0);
  const renamed = page.getByRole("button", { name: /^Open invoices,/ });
  await expect(renamed).toBeVisible();
  await expect(window.getByRole("menu")).toHaveCount(0);

  // Show in chat: Messages, at the message the thread hangs on.
  await renamed.click({ button: "right" });
  await window.getByRole("menuitem", { name: "Show in chat" }).click();
  await expect(
    chat.root.getByRole("tab", { name: "Messages" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    chat.transcript.getByText("Here are the invoices."),
  ).toBeInViewport();

  // Delete thread… asks first; focus goes to the row before the last one deleted, then to the tab
  // once no row is left.
  const tab = chat.root.getByRole("tab", { name: /^Threads/ });
  await tab.click();
  async function remove(row: Locator) {
    await row.click({ button: "right" });
    await window.getByRole("menuitem", { name: "Delete thread…" }).click();
    await window
      .getByRole("dialog", { name: "Delete this thread?" })
      .getByRole("button", { name: "Delete thread" })
      .click();
    await expect(row).toHaveCount(0);
  }
  await remove(moved);
  await expect(rows).toHaveCount(1);
  await expect(renamed).toBeFocused();
  await remove(renamed);
  await expect(tab).toBeFocused();
});

// A message belongs where it gets answered.
test("Start a thread makes the message a thread's top: no chat turn, a line that says the agent is replying and then 1 reply, the pane open with focus in its box and Thread started said, and a record for the chat's agent", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here are three firms with a van free on Friday." },
    { text: "Not yet." },
  );
  const window = await profile.launch({ host, msPerWord: 150 });
  const { chat, pane } = sides(window);
  // A message that starts with /thread goes only as a thread, so the menu offers only that; Escape
  // gives focus back to the arrow.
  const moreWays = chat.root.getByRole("button", { name: "More ways to send" });
  await chat.editor.fill("/thread Compare vans");
  await moreWays.click();
  await expect(window.getByRole("menu").getByRole("menuitem")).toHaveText([
    /^Start a thread/,
  ]);
  await window.keyboard.press("Escape");
  await expect(moreWays).toBeFocused();
  await chat.editor.fill("Compare three van rental firms for Friday");
  await chat.editor.press("Control+Alt+Enter");

  const line = chat.transcript.getByRole("button", { name: /is replying…/ });
  await expect(line).toBeVisible();
  await expect(line).not.toContainText(/\d+ repl/);
  // The chat itself does not work on it.
  await expect(chat.root.getByText(/is working…/)).toHaveCount(0);
  await expect(pane.editor).toBeFocused();
  await expect(
    window.getByRole("status").getByText("Thread started"),
  ).toHaveCount(1);
  await expect(pane.root).toContainText(
    "Compare three van rental firms for Friday",
  );
  await expect(chat.editor).toHaveValue("");
  await expect(pane.transcript).toContainText("Here are three firms");
  await expect(
    chat.transcript.getByRole("button", { name: /^1 reply/ }),
  ).toBeVisible();
  // Nothing in the chat answers it, so no agent's message follows it there.
  await expect(
    chat.transcript.getByText("The reply came back empty."),
  ).toHaveCount(0);
  // Only the thread's agent answered it: one model call so far.
  expect(profile.model.requests).toHaveLength(1);

  await chat.editor.fill("Which firm did we pick?");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Not yet.");
  const sent = profile.model.requests as ModelRequest[];
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent[1]?.messages.at(-2))).toContain(
    "The user started a thread with this message, as a record of that thread",
  );
  // Closing the pane takes the announcement with it.
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await expect(
    window.getByRole("status").getByText("Thread started"),
  ).toHaveCount(0);
});

// In the pane the replies divider under the message on top stands for the first day divider, so
// no two dividers stack. And two of the member's messages in a row that each have a thread show
// their full headers, as Slack repeats the sender's picture on thread parents.
test("a started thread's pane has one divider under its message, and consecutive messages with threads each show their header", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "First answer." },
    { text: "Second answer." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("test");
  await chat.editor.press("Control+Alt+Enter");
  await expect(pane.transcript).toContainText("First answer.");
  await expect(pane.root.getByText("Today", { exact: true })).toHaveCount(0);
  await expect(pane.root.getByText("New", { exact: true })).toHaveCount(0);
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await chat.editor.fill("hi");
  await chat.editor.press("Control+Alt+Enter");
  await expect(pane.transcript).toContainText("Second answer.");
  // Neither is grouped, whose name would be for screen readers only, in a box of 1 px.
  await expect(
    chat.transcript.getByRole("heading", { name: "You", exact: true }),
  ).toHaveCount(2);
  expect(
    await chat.transcript
      .getByRole("heading", { level: 2 })
      .evaluateAll((headings) =>
        headings.every((heading) => heading.getBoundingClientRect().width > 1),
      ),
  ).toBe(true);
});

test("the thread's agent asks the member and posts its result to the chat, the Threads list marks what needs the member, and a thread has a model of its own", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Friday or Monday both work." },
    {
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Question",
                question: "Which day?",
                options: ["Friday", "Monday"],
              },
            ],
          },
        },
      ],
    },
    { text: "I'll wait for your choice." },
    {
      toolCalls: [
        {
          name: "post_to_chat",
          // Long enough that its line is cut and its chevron sits at the column's trailing end.
          arguments: {
            text: `We move on Friday. ${"The movers come at nine. ".repeat(12)}`,
          },
        },
      ],
    },
    { text: "Posted it to the chat." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("When can we move?");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Friday or Monday");
  await chat.transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await pane.editor.fill("Pick one with me");
  await pane.editor.press("Enter");
  // The pane has its own request box for its thread's cards.
  const card = pane.root.getByRole("region", {
    name: "Question from the agent",
  });
  await expect(card).toContainText("Which day?");
  await expect(pane.transcript).toContainText("I'll wait for your choice.");

  // Closed, the thread's line and the Threads list say it needs the member.
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await expect(
    chat.transcript.getByRole("button", { name: /Question to answer/ }),
  ).toBeVisible();
  await chat.root.getByRole("tab", { name: /^Threads/ }).click();
  const listed = chat.root
    .getByRole("region", { name: "Threads" })
    .getByRole("button", { name: /^Pick one with me/ });
  await expect(listed).toHaveAccessibleName(/1 waiting on you/);
  await listed.click();
  await card.getByRole("button", { name: "Friday" }).click();
  await expect(pane.transcript).toContainText("Posted it to the chat.");
  // The Threads page beside the thread keeps its row live: answered, it needs the member no more.
  await expect(listed).not.toHaveAccessibleName(/waiting on you/);
  await expect(listed).toContainText("Posted it to the chat.");

  // The posted result is a quiet line in the agent's message in the chat, which opens to the
  // result and View thread. The Threads tab stays beside the thread it opened, until Messages.
  await chat.root.getByRole("tab", { name: "Messages" }).click();
  const posted = chat.transcript.getByRole("button", {
    name: /Posted from a thread/,
  });
  await expect(posted).toContainText("We move on Friday.");
  await expect(posted).toHaveAttribute("aria-expanded", "false");
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await expect(pane.root).toBeHidden();
  // The result's body shows only once opened.
  const body = chat.transcript
    .getByRole("paragraph")
    .filter({ hasText: "We move on Friday." });
  await expect(body).toBeHidden();
  // A click on its chevron, at the line's trailing end with the toolbar shown, reaches it.
  await clickTrailingEnd(posted);
  await expect(posted).toHaveAttribute("aria-expanded", "true");
  await expect(body).toBeVisible();
  await chat.transcript
    .getByRole("button", { name: "View thread", exact: true })
    .last()
    .click();
  await expect(pane.transcript).toContainText("Posted it to the chat.");

  // Neither message box chooses a model: it is the agent's setting.
  await expect(window.getByRole("button", { name: /^Model:/ })).toHaveCount(0);
});

// Two apps on one message: the pane keeps one draft for its message, so it keeps what the member
// typed when the other app starts the thread there first.
test("a reply pane keeps its draft when another app starts the thread on its message", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: "Noted from the other app." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("Plan the move");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Here is the plan.");
  await chat.transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await pane.editor.fill("Movers come at nine");

  const other = await profile.hostClient();
  const agent = await firstAgent(other);
  const itemId = await chat.transcript
    .locator("[data-item]")
    .filter({ hasText: "Here is the plan." })
    .getAttribute("data-item");
  if (itemId === null) throw new Error("no reply");
  await threadFrom(other, agent, itemId, "Start it from here");
  await expect(pane.transcript).toContainText("Noted from the other app.");
  await expect(pane.editor).toHaveValue("Movers come at nine");
  await other.close();
});

// Background work in a thread the member closed: its line and the Threads list say it runs, so it
// can be found and stopped without opening each thread.
test("background work in a closed thread shows on its line and in the Threads list, and the thread's own Background work stops it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here are the invoices." },
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: "for i in $(seq 600); do sleep 0.1; done",
            description: "Export the invoices",
            run_in_background: true,
          },
        },
      ],
    },
    { text: "The export runs." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("List the invoices");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Here are the invoices.");
  await chat.transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await pane.editor.fill("Export them");
  await pane.editor.press("Enter");
  await expect(pane.transcript).toContainText("The export runs.");
  await pane.root.getByRole("button", { name: "Close thread" }).click();

  await expect(
    chat.transcript.getByRole("button", { name: /Background work running/ }),
  ).toBeVisible();
  // The Threads tab marks it, and its page lists the thread as running background work.
  const threads = chat.root.getByRole("tab", { name: /^Threads/ });
  await expect(threads).toHaveAccessibleName("Threads Background work running");
  await threads.click();
  const listed = chat.root
    .getByRole("region", { name: "Threads" })
    .getByRole("button", { name: /^Export them/ });
  await expect(listed).toHaveAccessibleName(/1 in background/);
  await listed.click();
  // The task is a row of its run.
  await pane.transcript.getByRole("button", { name: /^Worked for/ }).click();
  await expect(pane.transcript).toContainText("Running in the background");

  // The thread has its own Background work, with Stop all for its work (code review).
  await pane.root.getByRole("tab", { name: /^Background work/ }).click();
  const work = pane.root.getByRole("region", { name: "Background work" });
  await expect(
    work.getByRole("button", { name: /^Export the invoices/ }),
  ).toContainText("Running in the background");
  await work.getByRole("button", { name: "Stop all" }).click();
  await expect(
    work.getByRole("button", { name: /^Export the invoices/ }),
  ).toContainText("Stopped");
  // Closing the thread from there gives focus to the chat's selected tab, Threads, whose page
  // covers the message box.
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await expect(threads).toBeFocused();
});

// A thread whose background work failed on its own waits on the member, in the Threads tab's
// Waiting for you, until the member opens it.
test("a thread whose background work failed waits on the member until it is opened", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // The work fails once the test lets it go, after the member has closed the thread.
  const go = join(profile.root, "go");
  profile.model.replies.push(
    { text: "Here are the invoices." },
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: `until [ -e '${go}' ]; do sleep 0.1; done; exit 3`,
            description: "Export the invoices",
            run_in_background: true,
          },
        },
      ],
    },
    { text: "The export runs." },
    { text: "The export failed." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("List the invoices");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Here are the invoices.");
  await chat.transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await pane.editor.fill("Export them");
  await pane.editor.press("Enter");
  await expect(pane.transcript).toContainText("The export runs.");
  // Closed before the work fails, so its failure is not seen as it happens.
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  writeFileSync(go, "");

  const threads = chat.root.getByRole("tab", { name: /^Threads/ });
  await expect(threads).toHaveAccessibleName("Threads Waiting for you 1");
  await threads.click();
  const page = chat.root.getByRole("region", { name: "Threads" });
  const listed = page.getByRole("button", { name: /^Export them/ });
  await expect(listed).toHaveAccessibleName(/Failed/);
  await expect(page).toContainText("Waiting for you");
  await listed.click();
  await expect(pane.transcript).toContainText("Export the invoices");
  await expect(page).not.toContainText("Waiting for you");
  await expect(threads).toHaveAccessibleName("Threads");
});

// What waits on the member shows in Waiting for you, as many as the tab counts, though 50 newer
// threads fill the list's first page; a failed reply waits too, until the member opens its thread.
test("Waiting for you shows as many threads as the tab counts though newer threads fill the first page, and a failed reply waits until its thread is opened", async ({
  profile,
}) => {
  test.setTimeout(120_000);
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const idle = (threadId: string) =>
    client.events.some(
      ({ threadId: id, event }) =>
        id === threadId &&
        event.type === "thread/updated" &&
        event.thread.activeTurnId === null,
    ) || undefined;
  const message = (text: string) => sendFrom(client, agent.chatId, text);
  async function thread(itemId: string, text: string): Promise<void> {
    const threadId = await threadFrom(client, agent, itemId, text);
    await client.until(() => idle(threadId));
  }
  // The oldest thread asks; 50 newer ones follow, the newest with a reply that failed.
  const first = await message("Plan the move");
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Question",
                question: "Which van?",
                options: ["Small", "Large"],
              },
            ],
          },
        },
      ],
    },
    { text: "Tell me which van." },
  );
  await thread(first, "Book a van");
  for (let step = 1; step < 50; step++)
    await thread(await message(`Step ${step}`), `More on step ${step}`);
  const last = await message("Check the invoices");
  profile.model.replies.push({
    error: { status: 401, body: '{"error":{"message":"bad key"}}' },
  });
  await thread(last, "Import them");

  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  const threads = chat.root.getByRole("tab", { name: /^Threads/ });
  await expect(threads).toHaveAccessibleName("Threads Waiting for you 2");
  await threads.click();
  const page = chat.root.getByRole("region", { name: "Threads" });
  await expect(
    page.getByRole("button", { name: "Show more threads" }),
  ).toBeVisible();
  // Waiting for you shows both, though the oldest is past the first page of the list.
  const waiting = page.getByRole("button", { name: /^Waiting for you/ });
  await expect(waiting).toHaveText("Waiting for you2");
  await waiting.click();
  const asking = page.getByRole("button", { name: /^Book a van/ });
  const failed = page.getByRole("button", { name: /^Import them/ });
  await expect(
    page.getByRole("button", { name: /^(Book|Import)/ }),
  ).toHaveCount(2);
  await expect(asking).toHaveAccessibleName(/1 waiting on you/);
  await expect(failed).toHaveAccessibleName(/Failed/);
  await expect(
    page.getByRole("button", { name: "Show more threads" }),
  ).toHaveCount(0);
  // Opening the failed thread sees its failure: it leaves Waiting for you, and the count drops.
  await failed.click();
  await expect(pane.root).toBeVisible();
  await expect(threads).toHaveAccessibleName("Threads Waiting for you 1");
  await expect(waiting).toHaveText("Waiting for you1");
  await expect(failed).toHaveCount(0);
  // Back to the whole list, newest first, the opened thread first under Today.
  await waiting.click();
  await expect(failed).not.toHaveAccessibleName(/Failed/);
});

// Code review of the tabs: a quiet reconnect (the host back within the link's quiet time, so the
// window stays Ready) left a held Threads page as it was; each Ready the window hears reads it
// again. A thread the host gained meanwhile that no event names shows only through that read.
test("a held Threads page is read again on a Ready that follows a quiet loss", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: "Booked for Friday." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("Plan the move");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Here is the plan.");
  await chat.transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await pane.editor.fill("Book the movers");
  await pane.editor.press("Enter");
  await expect(pane.transcript).toContainText("Booked for Friday.");
  await pane.root.getByRole("button", { name: "Close thread" }).click();
  await chat.root.getByRole("tab", { name: /^Threads/ }).click();
  const page = chat.root.getByRole("region", { name: "Threads" });
  await expect(
    page.getByRole("button", { name: /^Book the movers/ }),
  ).toBeVisible();

  // While the host is down, its store gains a thread on the chat that no event announces.
  await profile.stopHost();
  const db = new DatabaseSync(join(profile.root, "host", "runner.db"));
  const { thread } = db
    .prepare(
      "SELECT thread FROM threads WHERE thread ->> '$.parent' IS NOT NULL LIMIT 1",
    )
    .get() as { thread: string };
  const header = JSON.parse(thread) as {
    title: string;
    lastActivityAt: number;
    parent: { itemId: string };
  };
  db.prepare("INSERT INTO threads (id, last_seq, thread) VALUES (?, 0, ?)").run(
    "planted",
    JSON.stringify({
      ...header,
      id: "planted",
      title: "Pack the archive",
      lastActivityAt: header.lastActivityAt + 1,
      parent: { ...header.parent, itemId: "planted-message" },
    }),
  );
  db.close();
  await profile.startHost();
  await expect(
    page.getByRole("button", { name: /^Pack the archive/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Book the movers/ }),
  ).toBeVisible();
});

test("deleting a thread takes its line and leaves what it sent to the chat, and resetting the chat empties it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: "Noted in the thread." },
  );
  const window = await profile.launch({ host });
  const { chat, pane } = sides(window);
  await chat.editor.fill("Plan the move");
  await chat.editor.press("Enter");
  await expect(chat.transcript).toContainText("Here is the plan.");
  await chat.transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await pane.editor.fill("Movers come at nine");
  await pane.root
    .getByRole("checkbox", { name: "Also send to the chat" })
    .check();
  await pane.editor.press("Enter");
  await expect(pane.transcript).toContainText("Noted in the thread.");

  await pane.root.getByRole("button", { name: "Thread actions" }).click();
  await window.getByRole("menuitem", { name: "Delete thread…" }).click();
  const confirm = window.getByRole("dialog", { name: "Delete this thread?" });
  await expect(confirm).toContainText("What it sent to the chat stays");
  await confirm.getByRole("button", { name: "Delete thread" }).click();
  await expect(pane.root).toBeHidden();
  await expect(
    chat.transcript.getByRole("button", { name: /replies/ }),
  ).toHaveCount(0);
  await expect(chat.transcript).toContainText("Movers come at nine");
  await expect(
    chat.transcript.getByRole("button", { name: "View thread" }),
  ).toHaveCount(0);

  const row = agentRow(window, "Assistant");
  await row.hover();
  await row.getByRole("button", { name: "Actions for Assistant" }).click();
  await window.getByRole("menuitem", { name: "Reset chat…" }).click();
  const reset = window.getByRole("dialog", {
    name: "Reset the chat with Assistant?",
  });
  await expect(reset).toContainText("keeps its memory");
  await reset.getByRole("button", { name: "Reset chat" }).click();
  await expect(chat.root).toContainText("What should Assistant help you with?");
  await expect(chat.transcript).not.toContainText("Plan the move");
});

/**
 * Clicks `target` with the mouse 4 px inside its trailing end, where its chevron sits, which
 * points at its message and shows that message's floating toolbar.
 */
async function clickTrailingEnd(target: Locator): Promise<void> {
  const box = await target.boundingBox();
  if (box === null) throw new Error("not shown");
  await target.click({ position: { x: box.width - 4, y: box.height / 2 } });
}
