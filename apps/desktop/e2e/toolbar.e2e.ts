// A message's floating toolbar as Slack's: across the row's top edge at its trailing side, in
// Slack's order, each action with its key; the same toolbar on a system line, whose Reply in thread
// starts a thread on it; and a stopped reply, which says no outcome and goes on with Send in an
// empty box, as Codex's.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { expect, firstAgent, parts, pick, tabTo, test } from "./app.ts";

/** The toolbar of the row holding `content`, and that row's box. */
async function toolbarOf(row: Locator) {
  await row.hover();
  const toolbar = row.locator("[data-toolbar]");
  await expect(toolbar).toHaveCSS("opacity", "1");
  return toolbar;
}

/** A row of the transcript with a toolbar: the box the toolbar is placed against, holding `text`. */
function rowWith(transcript: Locator, text: string): Locator {
  return transcript
    .getByRole("group")
    .filter({
      has: transcript.page().getByRole("group", { name: "Message actions" }),
    })
    .filter({ hasText: text })
    .last();
}

/** Whether anything in `root` is filled in the app-error crimson. */
function crimsonIn(root: Locator): Promise<boolean> {
  return root.evaluate((element) =>
    [...element.querySelectorAll("svg *")].some(
      (shape) => getComputedStyle(shape).fill === "rgb(163, 18, 42)",
    ),
  );
}

async function names(toolbar: Locator): Promise<string[]> {
  return toolbar
    .getByRole("button")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? ""),
    );
}

test("the toolbar floats across the hovered message's top edge at its trailing side, in Slack's order and size, and each action has its key", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Here is the moving plan." });
  const window = await profile.launch({ host });
  const { transcript, editor } = parts(window);
  await editor.fill("Plan the move");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is the moving plan.");

  const mine = rowWith(transcript, "Plan the move");
  const toolbar = await toolbarOf(mine);
  // Slack's `top: -16px; right: 17px` against the row.
  const row = await mine.boundingBox();
  const bar = await toolbar.boundingBox();
  if (row === null || bar === null) throw new Error("not laid out");
  expect(Math.round(bar.y - row.y)).toBe(-16);
  expect(Math.round(row.x + row.width - (bar.x + bar.width))).toBe(17);
  // 32 px buttons in 4 px of padding inside a 1 px border.
  expect(Math.round(bar.height)).toBe(42);
  const reply = toolbar.getByRole("button", {
    name: "Reply in thread to your message",
  });
  expect((await reply.boundingBox())?.height).toBe(32);
  expect(await names(toolbar)).toEqual([
    "Reply in thread to your message",
    "Forward message…",
    "Copy text",
    "More actions",
  ]);
  const keys = await toolbar
    .getByRole("button")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-keyshortcuts")),
    );
  expect(keys[0]).toBe("T");
  expect(keys[1]).toBe("F");
  expect(["Control+C", "Meta+C"]).toContain(keys[2]);
  expect(keys[3]).toBe("M");
  // The tooltip names the action with its key.
  await reply.hover();
  await expect(window.getByRole("tooltip")).toContainText(
    "Reply in thread to your messageT",
  );
  // The agent's message has the same actions, its More actions holding Forward message… alone.
  expect(
    await names(
      await toolbarOf(rowWith(transcript, "Here is the moving plan.")),
    ),
  ).toEqual([
    "Reply in thread",
    "Forward message…",
    "Copy text",
    "More actions",
  ]);

  // Keyboard: Tab stops on the message, a group named for its sender, whose toolbar then shows
  // and is named; M opens More actions, where T is the menu's own key and opens no thread; once
  // the menu closes, T replies in thread.
  await window.mouse.move(0, 0);
  await expect(toolbar).toHaveCSS("opacity", "0");
  await transcript.focus();
  const message = transcript.getByRole("group", { name: "Message from You" });
  await tabTo(window, message);
  await expect(toolbar).toHaveCSS("opacity", "1");
  await expect(
    message.getByRole("group", { name: "Message actions" }),
  ).toBeVisible();
  await window.keyboard.press("m");
  const menu = window.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toContainText([
    "Forward message…",
    "Delete message…",
  ]);
  await window.keyboard.press("t");
  await expect(parts(window).pane).toHaveCount(0);
  // The toolbar stays while its menu is open, with the pointer elsewhere.
  await expect(toolbar).toHaveCSS("opacity", "1");
  await window.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await window.keyboard.press("t");
  await expect(parts(window).pane).toContainText("Plan the move");
});

// As Slack's: on a message scrolled past its top, the toolbar stays at the top of what shows of the
// message, never out of view.
test("on a message taller than the view, the toolbar stays at the top of what shows of it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({
    text: Array.from(
      { length: 60 },
      (_, n) => `Line ${n + 1} of the long reply.`,
    ).join("\n\n"),
  });
  const window = await profile.launch({ host });
  const { transcript, editor } = parts(window);
  await editor.fill("Write it all");
  await editor.press("Enter");
  await expect(transcript).toContainText("Line 60 of the long reply.");
  const line = transcript.getByText("Line 30 of the long reply.");
  await line.scrollIntoViewIfNeeded();
  await line.hover();
  const toolbar = rowWith(transcript, "Line 30 of the long reply.").locator(
    "[data-toolbar]",
  );
  await expect(toolbar).toHaveCSS("opacity", "1");
  // From the top of the transcript's view: 4 px under it, not above it.
  const below = await toolbar.evaluate((bar) => {
    let view = bar.parentElement;
    while (view && getComputedStyle(view).overflowY !== "auto")
      view = view.parentElement;
    if (!view) throw new Error("no scrolling view");
    return bar.getBoundingClientRect().top - view.getBoundingClientRect().top;
  });
  expect(Math.round(below)).toBe(4);
});

// Codex review of the polish branch: the bar pinned at the top of a tall message lets a code
// block's Copy code under it take the pointer, in the chat and in the thread pane.
test("a code block's Copy code under the pinned toolbar stays clickable, in the chat and the thread pane", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const lines = (from: number) =>
    Array.from({ length: 30 }, (_, n) => `Line ${from + n} of the long reply.`);
  profile.model.replies.push(
    {
      text: [...lines(1), "```text\nthe code to copy\n```", ...lines(31)].join(
        "\n\n",
      ),
    },
    { text: "Noted." },
  );
  const window = await profile.launch({ host });
  const { transcript, editor } = parts(window);
  await editor.fill("Write it all");
  await editor.press("Enter");
  await expect(transcript).toContainText("Line 60 of the long reply.");

  // Scrolls the code block's header to the top of its view, under the pinned bar, and copies.
  async function copyUnderBar(where: Locator) {
    // The innermost box holding both the code and its Copy code.
    const block = where
      .locator("div", {
        hasText: "the code to copy",
        has: window.getByRole("button", { name: "Copy code" }),
      })
      .last();
    // Twice, as a pane that just opened may still move its view once; the pointer waits for the
    // scroll to end, as Chromium updates no hover during one.
    for (let step = 0; step < 2; step++) {
      await block.evaluate((element) => {
        let view = element.parentElement;
        while (view && getComputedStyle(view).overflowY !== "auto")
          view = view.parentElement;
        if (!view) throw new Error("no scrolling view");
        view.scrollTop +=
          element.getBoundingClientRect().top -
          view.getBoundingClientRect().top;
      });
      await window.waitForTimeout(300);
    }
    const copy = block.getByRole("button", { name: "Copy code" });
    await copy.hover({ force: true });
    // The pinned bar shows over the button, which it lets the pointer through to.
    await expect(
      where.locator("[data-toolbar]").and(where.locator("[data-yield]")),
    ).toHaveCSS("opacity", "1");
    await copy.click();
    await expect(block.getByRole("status")).toHaveText("Copied");
  }
  await copyUnderBar(transcript);

  const message = transcript
    .getByRole("group", { name: /^Message from Assistant/ })
    .last();
  await message.getByText("Line 1 of the long reply.").hover();
  await message.getByRole("button", { name: "Reply in thread" }).click();
  await copyUnderBar(parts(window).pane);
});

test("a system line takes the hover toolbar, and its Reply in thread starts a thread on it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push(
    { text: "Noted." },
    { text: "The summary covers the greeting." },
  );
  const window = await profile.launch({ host });
  const { transcript, editor } = parts(window);
  await editor.fill("Hello");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");
  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  await client.request("thread/compact", { threadId: agent.chatId });
  await client.close();
  const words = /Nothing to summarise yet|Earlier messages summarised/;
  await expect(transcript).toContainText(words);

  const line = rowWith(transcript, "summari");
  const toolbar = await toolbarOf(line);
  expect(await names(toolbar)).toEqual(["Reply in thread", "Copy text"]);
  await toolbar.getByRole("button", { name: "Reply in thread" }).click();
  const { pane: thread, paneEditor } = parts(window);
  await expect(thread).toContainText(words);
  await paneEditor.fill("What did it keep?");
  await paneEditor.press("Enter");
  await expect(thread).toContainText("The summary covers the greeting.");
  // The line shows its thread under it, as a message does, and View thread opens it.
  await expect(line).toContainText("2 replies");
  expect(await names(await toolbarOf(line))).toEqual([
    "View thread",
    "Copy text",
  ]);
});

// A wake's line takes Reply in thread as any message, its thread starting from the event the line
// shows; and a task that failed on its own is a step the agent dealt with, so the line and its row
// keep their own icon, grey, with no crimson.
test("a wake's line takes a thread that starts from its event, and a failed task's line keeps its own icon in grey", async ({
  profile,
}) => {
  const host = await profile.startHost();
  // The task fails once the test lets it go, after the turn that started it has ended.
  const go = join(profile.root, "go");
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: `until [ -e '${go}' ]; do sleep 0.1; done; exit 3`,
            description: "Export invoices",
            run_in_background: true,
          },
        },
      ],
    },
    { text: "The export runs." },
    { text: "The export failed; I will look into it." },
    { text: "It ended with exit code 3." },
  );
  const window = await profile.launch({ host });
  const { transcript, editor, stop } = parts(window);
  await editor.fill("Export the invoices");
  await editor.press("Enter");
  await expect(transcript).toContainText("The export runs.");
  await expect(stop).toBeHidden();
  writeFileSync(go, "");
  await expect(transcript).toContainText("The export failed");
  const line = transcript
    .getByRole("group", { name: "Event in the chat" })
    .filter({ hasText: "Export invoices" });
  await expect(line).toBeVisible();
  expect(await crimsonIn(transcript)).toBe(false);
  await transcript
    .getByRole("button", { name: /^Worked for/ })
    .first()
    .click();
  expect(await crimsonIn(transcript)).toBe(false);

  const toolbar = await toolbarOf(line);
  expect(await names(toolbar)).toEqual(["Reply in thread", "Copy text"]);
  await toolbar.getByRole("button", { name: "Reply in thread" }).click();
  const { pane: thread, paneEditor } = parts(window);
  await expect(thread).toContainText(/Export invoices\s*Failed · exit code/);
  const before = profile.model.requests.length;
  await paneEditor.fill("Why did it fail?");
  await paneEditor.press("Enter");
  await expect(thread).toContainText("It ended with exit code 3.");
  // The thread reads the chat up to the task's notice, not the wake's reply after it.
  const sent = JSON.stringify(profile.model.requests.at(before));
  expect(sent).toContain("failed with exit code 3");
  expect(sent).not.toContain("I will look into it.");
  await expect(line).toContainText("2 replies");
});

// A background review's line takes a thread too; no message of the chat holds its change, so the
// thread's agent is told what the line names.
test("a review's line takes a thread whose agent is told the line's change", async ({
  profile,
}) => {
  const host = await profile.startHost();
  for (let i = 0; i < 10; i++)
    profile.model.replies.push({ text: `Answer ${i}.` });
  profile.model.replies.push(
    {
      toolCalls: [
        {
          name: "memory",
          arguments: { operations: [{ op: "add", line: "Likes tables." }] },
        },
      ],
    },
    { text: "NO_CHANGE" },
    { text: "I saved that you like tables." },
  );
  const window = await profile.launch({ host });
  const { transcript, editor } = parts(window);
  // Ten of the member's messages make a review due.
  for (let i = 0; i < 10; i++) {
    await editor.fill(`Message ${i}`);
    await editor.press("Enter");
    await expect(transcript).toContainText(`Answer ${i}.`);
  }
  const line = transcript
    .getByRole("group", { name: "Event in the chat" })
    .filter({ hasText: "updated its memory" });
  const toolbar = await toolbarOf(line);
  expect(await names(toolbar)).toEqual(["Reply in thread", "Copy text"]);
  await toolbar.getByRole("button", { name: "Reply in thread" }).click();
  const { pane: thread, paneEditor } = parts(window);
  await expect(thread).toContainText("updated its memory");
  await paneEditor.fill("What did you save?");
  await paneEditor.press("Enter");
  await expect(thread).toContainText("I saved that you like tables.");
  const sent = JSON.stringify(profile.model.requests.at(-1));
  expect(sent).toContain("Answer 9.");
  expect(sent).toContain("- Memory updated");
});

// Files alone send as a message, as Slack's.
test("files with no text send as the member's message", async ({ profile }) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "I have the notes." });
  const window = await profile.launch({ host });
  const { transcript, send } = parts(window);
  await pick(window, [
    {
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Call the bank."),
    },
  ]);
  await expect(
    window.getByRole("list", { name: "Files to send" }),
  ).toContainText("notes.txt");
  await expect(send).toHaveAttribute("aria-disabled", "false");
  await send.click();
  await expect(
    transcript.getByRole("list", { name: "Files sent" }),
  ).toContainText("notes.txt");
  await expect(transcript).toContainText("I have the notes.");
  await expect(parts(window).userMessages).toHaveCount(1);
  expect(JSON.stringify(profile.model.requests.at(-1))).toContain(
    "Files sent with this message, now in your computer",
  );
});

test("a stopped reply says no outcome, and Send with an empty box continues it in a turn without a message", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({
    text: "First I list the rooms, then the boxes each one needs, then the order to pack them in, then the day.",
  });
  const window = await profile.launch({ host, msPerWord: 300 });
  const { transcript, editor, stop, send } = parts(window);
  // Send stays clickable in an empty box whenever the agent is idle.
  await expect(send).toHaveAttribute("aria-disabled", "false");
  await editor.fill("Plan the move");
  await editor.press("Enter");
  await expect(transcript).toContainText("First I list");
  await stop.click();
  await expect(stop).toHaveCount(0);
  // No Stopped line, and no Resume of its own: the reply's toolbar is a message's.
  await expect(transcript.getByText("Stopped", { exact: true })).toHaveCount(0);
  await expect(transcript.getByRole("button", { name: "Resume" })).toHaveCount(
    0,
  );
  const toolbar = await toolbarOf(rowWith(transcript, "First I list"));
  expect(await names(toolbar)).toEqual([
    "Reply in thread",
    "Forward message…",
    "Copy text",
    "More actions",
  ]);
  await expect(editor).toHaveValue("");
  await expect(send).toHaveAttribute("aria-disabled", "false");

  profile.model.msPerWord = 0;
  profile.model.replies.push({ text: "Then the day: Saturday." });
  const before = profile.model.requests.length;
  // A double click starts one turn: the second press while the first is on its way sends nothing,
  // and the second press of a double click is ignored, so none starts once the first ended.
  await send.dblclick();
  await expect(transcript).toContainText("Then the day: Saturday.");
  await expect(stop).toHaveCount(0);
  await expect(
    window.getByRole("status").getByText(/started working/),
  ).toHaveCount(0);
  // No member message is sent: the model reads the notice that the member stopped the reply and
  // pressed Send with the box empty, after the partial reply.
  await expect(parts(window).userMessages).toHaveCount(1);
  expect(profile.model.requests).toHaveLength(before + 1);
  const sent = profile.model.requests.at(before) as {
    messages: { role: string; content: unknown }[];
  };
  const last = sent.messages.at(-1);
  expect(last?.role).toBe("user");
  expect(JSON.stringify(last?.content)).toContain(
    "stopped your previous turn before it was finished, then pressed Send with the message box empty",
  );
  expect(JSON.stringify(sent.messages.at(-2)?.content)).toContain(
    "First I list",
  );

  // After a reply that ended by itself, an empty Send asks the agent to continue.
  profile.model.replies.push({ text: "Nothing else is left to plan." });
  await send.click();
  await expect(transcript).toContainText("Nothing else is left to plan.");
  const again = profile.model.requests.at(-1) as {
    messages: { role: string; content: unknown }[];
  };
  expect(JSON.stringify(again.messages.at(-1)?.content)).toContain(
    "the user pressed Send with the message box empty, to ask you to continue.",
  );

  // Enter in the empty box starts nothing, nor does a held Enter's repeat or an input
  // method's confirming Enter; Send pressed from the keyboard continues.
  const count = profile.model.requests.length;
  await editor.focus();
  await editor.press("Enter");
  await editor.dispatchEvent("keydown", {
    key: "Enter",
    isComposing: true,
    bubbles: true,
  });
  await editor.dispatchEvent("keydown", {
    key: "Enter",
    repeat: true,
    bubbles: true,
  });
  await expect(stop).toHaveCount(0);
  expect(profile.model.requests).toHaveLength(count);
  profile.model.replies.push({ text: "Still nothing left." });
  await send.focus();
  await window.keyboard.press("Enter");
  await expect(transcript).toContainText("Still nothing left.");
  await expect(stop).toHaveCount(0);
  expect(profile.model.requests).toHaveLength(count + 1);
});

// The bar reaches over the first line of a message grouped under the one before and over the end
// of that one: only its buttons take the pointer, and not over a link, so trailing links in both
// stay clickable while it shows; and a link's own keys stay the link's.
test("links under the toolbar of a grouped reply and of the reply before it stay clickable, and keep their keys", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const long = (words: string, href: string) =>
    `[${`${words} `.repeat(14).trim()}](${href})`;
  profile.model.replies.push({
    text: `${long("every room and every box", "https://example.com/plan")} ${"then the day. ".repeat(60)}`,
  });
  const window = await profile.launch({ host, msPerWord: 15 });
  const { transcript, editor, stop } = parts(window);
  await editor.fill("Plan the move");
  await editor.press("Enter");
  const before = transcript.getByRole("link", { name: /^every room/ });
  await expect(before).toBeVisible();
  await stop.click();
  await expect(stop).toHaveCount(0);
  profile.model.msPerWord = 0;
  profile.model.replies.push({
    text: long("the rest of the plan", "https://example.com/rest"),
  });
  await parts(window).send.click();
  const after = transcript.getByRole("link", { name: /^the rest/ });
  await expect(after).toBeVisible();
  await window.evaluate(() => {
    const clicked: string[] = [];
    (globalThis as unknown as { clicked: string[] }).clicked = clicked;
    document.addEventListener(
      "click",
      (event) => {
        const link = (event.target as Element).closest("a");
        if (link === null) return;
        event.preventDefault();
        clicked.push(link.href);
      },
      true,
    );
  });
  const clicked = () =>
    window.evaluate(
      () => (globalThis as unknown as { clicked: string[] }).clicked,
    );

  /**
   * Hovers `row`, then clicks `link` where its `line` lies under the first button of the row's
   * bar, which must overlap it, and checks that the link took the click.
   */
  const clickUnderBar = async (
    row: Locator,
    link: Locator,
    line: "first" | "last",
    href: string,
  ) => {
    const toolbar = await toolbarOf(row);
    const button = await toolbar.getByRole("button").first().boundingBox();
    if (button === null) throw new Error("no button");
    const rects = await link.evaluate((element) =>
      [...element.getClientRects()].map(({ left, right, top, bottom }) => ({
        left,
        right,
        top,
        bottom,
      })),
    );
    const rect = line === "first" ? rects[0] : rects.at(-1);
    if (rect === undefined) throw new Error("no line");
    const left = Math.max(rect.left, button.x);
    const right = Math.min(rect.right, button.x + button.width);
    const top = Math.max(rect.top, button.y);
    const bottom = Math.min(rect.bottom, button.y + button.height);
    expect(right - left, "the link's line is under the button").toBeGreaterThan(
      2,
    );
    expect(bottom - top, "the link's line is under the button").toBeGreaterThan(
      1,
    );
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    await window.mouse.move(x, y, { steps: 4 });
    await window.mouse.click(x, y);
    expect(await clicked()).toContain(href);
  };
  // The grouped reply's first line, under its own bar.
  await clickUnderBar(
    rowWith(transcript, "the rest of the plan"),
    after,
    "first",
    "https://example.com/rest",
  );
  // The reply's last line, under the bar of the message after it.
  await editor.fill("Thanks");
  await editor.press("Enter");
  await expect(transcript.getByText("Thanks", { exact: true })).toBeVisible();
  await clickUnderBar(
    rowWith(transcript, "Thanks"),
    after,
    "last",
    "https://example.com/rest",
  );
  expect(await clicked()).toHaveLength(2);

  // T on a focused link in the message is the link's, not Reply in thread.
  await after.focus();
  await window.keyboard.press("t");
  await expect(parts(window).pane).toHaveCount(0);
});
