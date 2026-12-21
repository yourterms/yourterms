// The composer's slash menu and the window's menus for messages and selected text.
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import {
  agentRow,
  expect,
  type Profile,
  parts,
  pick,
  pressEscapeOnOpen,
  settled,
  test,
  toolbarOf,
} from "./app.ts";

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

async function skillChat(profile: Profile) {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  await client.close();
  if (!agent) throw new Error("no first agent");
  const home = join(profile.computers, agent.id, "home/box");
  writeSkills(join(home, "skills"));
  const window = await profile.launch({ host });
  const { editor } = parts(window);
  const more = window.getByRole("option", { name: "Show more" });
  const weekly = window.getByRole("option", { name: "/weekly" });
  // The host cannot open this agent's computer until its home is a directory again.
  function unavailable() {
    renameSync(home, `${home}-away`);
    writeFileSync(home, "");
  }
  function restore() {
    unlinkSync(home);
    renameSync(`${home}-away`, home);
  }
  function addInvalidPage() {
    // All 64 folders sort between the early skills and weekly. None has a header.
    for (let i = 0; i < 64; i++)
      mkdirSync(join(home, "skills", `invalid-${i}`));
  }
  return { window, editor, more, weekly, unavailable, restore, addInvalidPage };
}

test("the slash menu and Skills reach a late skill by keyboard", async ({
  profile,
}) => {
  const { window, editor, more, weekly, unavailable, restore, addInvalidPage } =
    await skillChat(profile);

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

  await parts(window).title.getByRole("button").click();
  await window.getByRole("tab", { name: "Skills" }).click();
  const next = window.getByRole("button", { name: "Show more" });
  await expect(next).toBeVisible();
  unavailable();
  await next.press("Enter");
  await expect(window.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(next).toBeFocused();
  await expect(next).toBeInViewport({ ratio: 1 });
  restore();
  addInvalidPage();
  const oldButton = await next.elementHandle();
  await window.keyboard.press("Enter");
  await oldButton.waitForElementState("hidden");
  await expect(next).toBeFocused();
  await window.keyboard.press("Enter");
  const openWeekly = window.getByRole("button", { name: "Open weekly" });
  await expect(openWeekly).toBeFocused();
  await expect(openWeekly).toBeInViewport({ ratio: 1 });
});

test("a failed skill list, name lookup or next page can be retried without sending the draft", async ({
  profile,
}) => {
  const { window, editor, more, weekly, unavailable, restore } =
    await skillChat(profile);
  const retry = window.getByRole("option", { name: "Try again" });

  unavailable();
  await editor.fill("/WEEK");
  await expect(retry).toHaveAttribute("aria-selected", "true");
  await expect(window.getByText("Couldn’t load skills")).toBeVisible();
  restore();
  const loading = await profile.holdReplies(["skill/list"]);
  await editor.press("Enter");
  await expect.poll(loading.held).toBe(1);
  await expect(window.getByText("Loading skills…")).toBeVisible();
  await editor.press("Enter");
  await expect(editor).toHaveValue("/WEEK");
  await loading.release();
  await expect(more).toHaveAttribute("aria-selected", "true");

  unavailable();
  await editor.fill("/WEEKLY");
  await expect(retry).toHaveAttribute("aria-selected", "true");
  restore();
  await editor.press("Tab");
  await expect(weekly).toHaveAttribute("aria-selected", "true");
  await expect(editor).toHaveValue("/WEEKLY");

  await editor.fill("/INVOICE");
  await expect(more).toHaveAttribute("aria-selected", "true");
  unavailable();
  await editor.press("Enter");
  await expect(retry).toHaveAttribute("aria-selected", "true");
  restore();
  await retry.click();
  await expect(weekly).toHaveAttribute("aria-selected", "true");
  await editor.press("Enter");
  await expect(editor).toHaveValue("/weekly ");

  // The last page is cached, but a new opening still needs the host's answer.
  const refresh = await profile.holdReplies(["skill/list"]);
  await editor.fill("/unknown");
  await expect.poll(refresh.held).toBe(1);
  await editor.press("Enter");
  await expect(editor).toHaveValue("/unknown");
  await refresh.release();
  await expect(more).toHaveAttribute("aria-selected", "true");
});

test("memory and skills open in the viewer and start unsent requests without taking the previous draft's files", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  const [agent] = (await client.request("agent/list", {})).agents;
  if (!agent) throw new Error("no first agent");
  await client.request("agent/create", { name: "Reporter" });
  const home = join(profile.computers, agent.id, "home/box");
  mkdirSync(join(home, "memory"), { recursive: true });
  writeFileSync(join(home, "memory/MEMORY.md"), "Use euros.");
  mkdirSync(join(home, "skills/weekly"), { recursive: true });
  writeFileSync(
    join(home, "skills/weekly/SKILL.md"),
    "---\nname: weekly\ndescription: Check invoices.\n---\nGroup by customer.",
  );
  const window = await profile.launch({ host });
  const { chat, editor, title } = parts(window);
  const details = title.getByRole("button");
  const memory = window.getByRole("tab", { name: "Memory" });
  const skills = window.getByRole("tab", { name: "Skills" });
  const openMemory = window.getByRole("button", {
    name: "What Assistant remembers",
  });
  const openSkill = window.getByRole("button", { name: "Open weekly" });
  const create = window.getByRole("button", { name: "New skill" });
  const files = chat.getByRole("list", { name: "Files to send" });
  await editor.fill("Draft for tomorrow");
  await pick(window, [
    {
      name: "agenda.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Budget"),
    },
  ]);
  await chat.getByRole("tab", { name: "Threads" }).click();
  await details.click();
  await memory.click();
  await pressEscapeOnOpen(openMemory, "MEMORY.md");
  await expect(openMemory).toBeFocused();
  await openMemory.click();
  const viewer = window.getByRole("dialog", { name: "MEMORY.md" });
  await expect(viewer.getByRole("document")).toContainText("Use euros.");
  const download = viewer.getByRole("button", { name: "Download" });
  await expect(download).toBeEnabled();
  await expect(viewer.getByRole("button", { name: "Share file…" })).toHaveCount(
    0,
  );
  await window.keyboard.press("Escape");
  await expect(openMemory).toBeFocused();
  await window.getByRole("button", { name: "Ask Assistant…" }).click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("Update your memory to ");
  await expect(files).toHaveCount(0);
  await chat.getByRole("button", { name: "Restore earlier draft" }).click();
  await window
    .getByRole("menuitem", { name: /^Replace draft with earlier draft/ })
    .click();
  await expect(editor).toHaveValue("Draft for tomorrow");
  await expect(files).toContainText("agenda.txt");

  await details.click();
  await skills.click();
  await window.setViewportSize({ width: 192, height: 192 });
  await openSkill.scrollIntoViewIfNeeded();
  await expect(openSkill).toBeInViewport({ ratio: 1 });
  await window.setViewportSize({ width: 1280, height: 820 });
  await openSkill.click();
  await expect(
    window.getByRole("dialog", { name: "SKILL.md" }).getByRole("document"),
  ).toContainText("Group by customer.");
  await window.keyboard.press("Escape");
  await expect(openSkill).toBeFocused();
  await window
    .getByRole("button", { name: "Ask Assistant to update weekly…" })
    .click();
  await expect(editor).toHaveValue("Update your “weekly” skill to ");

  // From the sidebar, the request goes to the agent whose details are open.
  await window.setViewportSize({ width: 400, height: 700 });
  const sidebar = window.getByRole("button", { name: "Open sidebar" });
  await sidebar.click();
  await agentRow(window, "Reporter").click({ button: "right" });
  await window.getByRole("menuitem", { name: "Skills…" }).click();
  await create.click();
  await expect(title).toContainText("Reporter");
  await expect(editor).toHaveValue("Create a skill for ");
  await expect(editor).toBeFocused();
  await sidebar.click();
  await agentRow(window, "Assistant").click();
  await expect(editor).toHaveValue("Update your “weekly” skill to ");
  expect(profile.model.requests).toHaveLength(0);

  await client.request("agent/update", {
    agentId: agent.id,
    features: { memory: false, skills: false },
  });
  await client.close();
  await details.click();
  await skills.click();
  await expect(openSkill).toBeEnabled();
  await expect(create).toHaveCount(0);
  await expect(
    window.getByRole("button", { name: "Remove weekly" }),
  ).toBeVisible();
  // The list can still be refreshing. Remove the file between the click and the host's read.
  const releaseRead = await profile.holdSends("skill/read");
  await openSkill.click();
  unlinkSync(join(home, "skills/weekly/SKILL.md"));
  await releaseRead();
  const missing = window.getByRole("dialog", { name: "SKILL.md" });
  await expect(missing).toContainText("This skill is no longer available.");
  await expect(missing.getByRole("button", { name: "Try again" })).toHaveCount(
    0,
  );
  await window.keyboard.press("Escape");
  await memory.click();
  await expect(openMemory).toBeEnabled();
  await expect(
    window.getByRole("button", { name: /^Ask Assistant/ }),
  ).toHaveCount(0);

  // An external edit can exceed the host's read limit. Never export a partial file.
  writeFileSync(
    join(home, "memory/MEMORY.md"),
    `Use pounds.${"\n".repeat(1_000_000)}`,
  );
  await openMemory.click();
  await expect(viewer.getByRole("document")).toContainText("Use pounds.");
  await expect(viewer.getByText(/first million characters/)).toBeVisible();
  await expect(download).toHaveCount(0);
  await expect(
    viewer.getByRole("button", { name: "More actions" }),
  ).toHaveCount(0);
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
