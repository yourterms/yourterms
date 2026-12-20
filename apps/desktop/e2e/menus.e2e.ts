// The composer's slash menu and the window's menus for messages and selected text.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, parts, settled, test, toolbarOf } from "./app.ts";

/** The open menu's items, as their text. */
function items(window: Page) {
  return window.getByRole("menu").getByRole("menuitem");
}

async function closeMenu(window: Page): Promise<void> {
  await window.keyboard.press("Escape");
  await expect(window.getByRole("menu")).toHaveCount(0);
}

function writeSkills(root: string) {
  const first = Array.from({ length: 64 }, (_, i) => `early-${i}`);
  for (const name of [...first, "weekly"]) {
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "SKILL.md"),
      `---\nname: ${name}\ndescription: Check ${name === "weekly" ? "invoices" : "totals"}.\ndisable-model-invocation: true\n---\n`,
    );
  }
}

test("the slash menu finds a late skill by name and pages to it by keyboard", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  await client.close();
  if (!agent) throw new Error("no first agent");
  writeSkills(join(profile.computers, agent.id, "home/box/skills"));
  const window = await profile.launch({ host });
  const { editor } = parts(window);
  const more = window.getByRole("option", { name: "Show more" });
  const weekly = window.getByRole("option", { name: "/weekly" });

  await editor.fill("/");
  await expect(more).toHaveCount(1);
  await expect(weekly).toHaveCount(0);
  await editor.fill("/WEEKLY");
  await expect(weekly).toHaveAttribute("aria-selected", "true");
  await editor.press("Tab");
  await expect(editor).toHaveValue("/weekly ");

  await editor.fill("/");
  await expect(more).toHaveCount(1);
  await editor.press("ArrowUp");
  await expect(more).toHaveAttribute("aria-selected", "true");
  await expect(more).toBeInViewport();
  await editor.press("Enter");
  await expect(weekly).toHaveAttribute("aria-selected", "true");
  await editor.fill("/INVOICE");
  await editor.press("Enter");
  await expect(editor).toHaveValue("/weekly ");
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

  // Right-click offers a branch, reuse with its key, forwarding and deletion.
  await settled(transcript);
  await message("Book the movers").click({ button: "right" });
  await expect(items(window)).toHaveText([
    "Continue in thread",
    "Use again↑",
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
    "Continue in thread",
    "Use again↑",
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
  await (await toolbarOf(message("Book the movers")))
    .getByRole("button", { name: "Copy text" })
    .focus();
  await window.keyboard.press("Shift+F10");
  await expect(items(window)).toHaveText([
    "Continue in thread",
    "Use again↑",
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
