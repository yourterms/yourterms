// The menu standard: one menu per object, opened from its ⋯ or ⋮, by right-click and by Shift+F10
// with the same items; destructive items last, in red, with a pale red highlight; 14 px text; and
// the window's own menu on text fields.
import type { Locator, Page } from "@playwright/test";
import { agentRow, expect, firstAgent, parts, test } from "./app.ts";

/** The open menu's items, as their text. */
function items(window: Page) {
  return window.getByRole("menu").getByRole("menuitem");
}

const researcherItems = [
  "Agent settings…",
  "Routines…",
  "Connections…",
  "Memory…",
  "Skills…",
  "Pin",
  "Mark as unread",
  "Make primary agent",
  "Hide from list",
  "Archive agent…",
  "Reset chat…",
  "Delete agent…",
];

async function closeMenu(window: Page): Promise<void> {
  await window.keyboard.press("Escape");
  await expect(window.getByRole("menu")).toHaveCount(0);
}

/** The computed colour, ground and size of a menu item, in `rgb()` and px. */
function looks(item: Locator) {
  return item.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      color: style.color,
      background: style.backgroundColor,
      size: style.fontSize,
    };
  });
}

test("an agent's menu is the same items in the same order from its row's ⋯, right-click, Shift+F10, its strip tile and its chat's More, with Reset chat and Delete last in red", async ({
  profile,
}) => {
  const address = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Researcher" });
  await client.close();
  const window = await profile.launch({ host: address });
  const row = agentRow(window, "Researcher");

  // From the row's ⋯: the details, the everyday actions, then the lifecycle, red last.
  await row.hover();
  await row.getByRole("button", { name: "Actions for Researcher" }).click();
  await expect(items(window)).toHaveText(researcherItems);
  const reset = window.getByRole("menuitem", { name: "Reset chat…" });
  const remove = window.getByRole("menuitem", { name: "Delete agent…" });
  const pin = window.getByRole("menuitem", { name: "Pin" });
  expect(await looks(pin)).toMatchObject({ size: "14px" });
  // Destructive: crimson at rest, the pale error ground under the highlight; others the grey.
  expect(await looks(remove)).toMatchObject({
    color: "rgb(163, 18, 42)",
    background: "rgba(0, 0, 0, 0)",
  });
  await remove.hover();
  expect(await looks(remove)).toMatchObject({
    color: "rgb(163, 18, 42)",
    background: "rgb(251, 233, 236)",
  });
  await reset.hover();
  expect(await looks(reset)).toMatchObject({
    color: "rgb(163, 18, 42)",
    background: "rgb(251, 233, 236)",
  });
  await pin.hover();
  expect(await looks(pin)).toMatchObject({ background: "rgb(233, 233, 229)" });
  await closeMenu(window);

  // Right-click on the row opens the same menu at the pointer, and Shift+F10 on it too.
  const rowButton = row.getByRole("button").first();
  await rowButton.click({ button: "right" });
  await expect(items(window)).toHaveText(researcherItems);
  await closeMenu(window);
  await rowButton.focus();
  await window.keyboard.press("Shift+F10");
  await expect(items(window)).toHaveText(researcherItems);
  // It takes the keyboard: the first item is focused, and Escape gives focus back.
  await expect(
    window.getByRole("menuitem", { name: "Agent settings…" }),
  ).toBeFocused();
  await closeMenu(window);
  await expect(rowButton).toBeFocused();

  // An item chosen from right-click acts as from ⋯: Pin.
  await rowButton.click({ button: "right" });
  await pin.click();
  await expect(rowButton).toHaveAccessibleName(/^Researcher, Pinned/);

  // Researcher's chat: its More is the same menu as its row's and its tile's, the same items in
  // the same order.
  const pinned = researcherItems.map((item) =>
    item === "Pin" ? "Unpin" : item,
  );
  await rowButton.click();
  await expect(parts(window).title).toHaveText("Researcher");
  const more = window
    .getByRole("main")
    .getByRole("button", { name: "More", exact: true });
  await more.click();
  await expect(items(window)).toHaveText(pinned);
  await closeMenu(window);
  await rowButton.click({ button: "right" });
  await expect(items(window)).toHaveText(pinned);
  await closeMenu(window);

  // Collapsed to the strip, a tile's right-click opens its agent's menu.
  const collapse = window.getByRole("button", {
    name: "Collapse the agents list",
  });
  await collapse.click();
  const tile = window
    .getByRole("navigation", { name: "Agents" })
    .getByRole("button", { name: /^Researcher/ });
  await tile.click({ button: "right" });
  await expect(items(window)).toHaveText(pinned);
  await closeMenu(window);

  // Delete agent from More: Cancel gives focus back to More; once deleted, the heading of the chat
  // that takes its place has it.
  await more.click();
  await window.getByRole("menuitem", { name: "Delete agent…" }).click();
  const confirm = window.getByRole("dialog");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(more).toBeFocused();
  await more.click();
  await window.getByRole("menuitem", { name: "Delete agent…" }).click();
  await confirm.getByRole("button", { name: "Delete agent" }).click();
  await expect(parts(window).title).toHaveText("Assistant");
  await expect(
    window.getByRole("main").getByRole("heading", { level: 1 }),
  ).toBeFocused();
});

test("a message of the member's opens its More actions on right-click and Shift+F10, a right-click on selected text keeps the window's Copy, and a text field gets Cut, Copy, Paste and Select all", async ({
  profile,
}) => {
  const address = await profile.startHost();
  profile.model.replies.push({ text: "Noted." }, { text: "Paid." });
  const window = await profile.launch({ host: address });
  const { editor, transcript } = parts(window);
  await editor.fill("Book the movers");
  await editor.press("Enter");
  await expect(transcript).toContainText("Noted.");
  await editor.fill("Pay the deposit");
  await editor.press("Enter");
  await expect(transcript).toContainText("Paid.");

  // The window's own menus, as the main process pops them up.
  const popups = () => profile.contextMenus();
  await popups();
  const message = (text: string) =>
    transcript
      .getByRole("group", { name: "Message from You" })
      .filter({ hasText: text });
  const book = message("Book the movers").getByText("Book the movers");
  const pay = message("Pay the deposit").getByText("Pay the deposit");

  // Right-click on the message: its More actions, Forward message… and Delete message… in red.
  await message("Book the movers").click({ button: "right" });
  await expect(items(window)).toHaveText([
    "Forward message…",
    "Delete message…",
  ]);
  await closeMenu(window);
  expect(await popups()).toEqual([]);

  // Text selected in one message: a right-click on it keeps the window's Copy, one on the other
  // message, outside the selection, opens that message's menu.
  // On the words themselves: a message's text spans the row, its words do not.
  const onWords = { button: "right", position: { x: 8, y: 8 } } as const;
  await book.selectText();
  await book.click(onWords);
  await expect.poll(popups).toEqual([["Copy"]]);
  await expect(window.getByRole("menu")).toHaveCount(0);
  await book.selectText();
  await pay.click({ button: "right" });
  await expect(items(window)).toHaveText([
    "Forward message…",
    "Delete message…",
  ]);
  await closeMenu(window);
  // A selection from one message into the next: Copy on the part in the second.
  await transcript.evaluate((root) => {
    const texts = [...root.querySelectorAll("[data-item]")].filter((each) =>
      /Book the movers|Pay the deposit/.test(each.textContent ?? ""),
    );
    const range = document.createRange();
    range.setStart(texts[0] as Node, 0);
    range.setEnd(texts.at(-1) as Node, 1);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  });
  await pay.click(onWords);
  await expect.poll(popups).toEqual([["Copy"], ["Copy"]]);
  await expect(window.getByRole("menu")).toHaveCount(0);

  // The keys open the message's menu whatever is selected or was right-clicked before.
  await message("Book the movers").hover();
  await message("Book the movers")
    .getByRole("button", { name: "Copy text" })
    .focus();
  await window.keyboard.press("Shift+F10");
  await expect(items(window)).toHaveText([
    "Forward message…",
    "Delete message…",
  ]);
  await closeMenu(window);

  // The message box: Cut, Copy, Paste and Select all.
  await editor.fill("Friday");
  await editor.click({ button: "right" });
  await expect
    .poll(popups)
    .toEqual([["Copy"], ["Copy"], ["Cut", "Copy", "Paste", "", "Select all"]]);
});

// The thread's and a connection's menus open by right-click and Shift+F10 too, a right-click
// on the connection's selected address keeping Copy.
test("a thread's header and a connection open their menus on right-click and Shift+F10", async ({
  profile,
}) => {
  const address = await profile.startHost();
  profile.model.replies.push(
    { text: "Here is the plan." },
    { text: "Shorter." },
  );
  const window = await profile.launch({ host: address });
  const { editor, transcript, pane, paneEditor } = parts(window);
  await editor.fill("Plan the move");
  await editor.press("Enter");
  await expect(transcript).toContainText("Here is the plan.");
  await transcript
    .getByRole("button", { name: "Reply in thread", exact: true })
    .press("Enter");
  await paneEditor.fill("Make it shorter");
  await paneEditor.press("Enter");
  await expect(pane).toContainText("Shorter.");
  // The header names the thread by its title, here its first line.
  const heading = pane.getByRole("heading", {
    name: "Make it shorter",
    level: 1,
  });
  await heading.click({ button: "right" });
  await expect(items(window)).toHaveText(["Rename thread…", "Delete thread…"]);
  await closeMenu(window);
  await pane.getByRole("button", { name: "Close thread" }).focus();
  await window.keyboard.press("Shift+F10");
  await expect(items(window)).toHaveText(["Rename thread…", "Delete thread…"]);
  await closeMenu(window);
  await pane.getByRole("button", { name: "Close thread" }).click();

  const client = await profile.hostClient();
  const agent = await firstAgent(client);
  await client.request("mcpServer/add", {
    agentId: agent.id,
    name: "notes",
    transport: {
      type: "http",
      url: "http://127.0.0.1:9/mcp",
      headers: {},
      oauthClient: null,
    },
  });
  await client.close();
  await window
    .getByRole("main")
    .getByRole("button", { name: "More", exact: true })
    .click();
  await window.getByRole("menuitem", { name: "Connections…" }).click();
  const connection = window.getByRole("dialog").getByRole("listitem").filter({
    hasText: "http://127.0.0.1:9/mcp",
  });
  await connection
    .getByText("notes", { exact: true })
    .click({ button: "right" });
  await expect(items(window)).toHaveText(["Remove connection…"]);
  await closeMenu(window);
  await connection
    .getByRole("button", { name: "More actions for notes" })
    .focus();
  await window.keyboard.press("Shift+F10");
  await expect(items(window)).toHaveText(["Remove connection…"]);
  await closeMenu(window);
  const popups = () => profile.contextMenus();
  await popups();
  const url = connection.getByText("http://127.0.0.1:9/mcp");
  await url.selectText();
  await url.click({ button: "right", position: { x: 8, y: 6 } });
  await expect.poll(popups).toEqual([["Copy"]]);
  await expect(window.getByRole("menu")).toHaveCount(0);
});

// QA of 8 Dec: the agent's details opened from its row's menus gave focus to the page as they
// closed. Each details item, from each way the row's menu opens, gives focus back where the menu
// was opened from: the ⋯ button for its own menu, the row for right-click and Shift+F10.
for (const { from, backTo } of [
  { from: "the row's ⋯", backTo: "⋯" },
  { from: "right-click", backTo: "row" },
  { from: "Shift+F10", backTo: "row" },
] as const)
  test(`the details opened from ${from} give focus back as they close`, async ({
    profile,
  }) => {
    const address = await profile.startHost();
    const client = await profile.hostClient();
    await client.request("agent/create", { name: "Researcher" });
    await client.close();
    const window = await profile.launch({ host: address });
    const row = agentRow(window, "Researcher");
    const rowButton = row.getByRole("button").first();
    const more = row.getByRole("button", { name: "Actions for Researcher" });
    const openMenu = {
      "the row's ⋯": async () => {
        await row.hover();
        await more.click();
      },
      "right-click": () => rowButton.click({ button: "right" }),
      "Shift+F10": async () => {
        await rowButton.focus();
        await window.keyboard.press("Shift+F10");
      },
    }[from];
    const details = window
      .getByRole("dialog")
      .filter({ has: window.getByRole("tab", { name: "Settings" }) });
    for (const item of [
      "Agent settings…",
      "Routines…",
      "Connections…",
      "Memory…",
      "Skills…",
    ]) {
      await openMenu?.();
      await window.getByRole("menuitem", { name: item }).click();
      await expect(details).toBeVisible();
      await window.keyboard.press("Escape");
      await expect(details).toBeHidden();
      await expect(backTo === "⋯" ? more : rowButton).toBeFocused();
    }
  });
