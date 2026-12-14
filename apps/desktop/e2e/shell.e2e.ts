// The window's frame: the rail and the list beside it, the list's width and its collapsed form,
// Settings and the connection banner.
import type { Locator, Page } from "@playwright/test";
import type { RunnerBridge, RunnerReply } from "../src/preload/bridge.ts";
import { windowLabel } from "../src/renderer/chat/context.ts";
import { agentRow, expect, expectFocusVisible, parts, test } from "./app.ts";

/**
 * Presses on a splitter's `handle` and moves it `by` px (toward the window's trailing edge when
 * positive), the button still held.
 */
async function drag(window: Page, handle: Locator, by: number) {
  const at = await handle.boundingBox();
  if (at === null) throw new Error("no handle");
  await window.mouse.move(at.x + 4, at.y + 200);
  await window.mouse.down();
  await expect(handle).toHaveAttribute("data-dragging", "true");
  await window.mouse.move(at.x + 4 + by, at.y + 200, { steps: 4 });
}

test("the agents list resizes by dragging its border or from the keyboard, and keeps its width across launches", async ({
  profile,
}) => {
  const host = await profile.startHost();
  let window = await profile.launch({ host });
  const handle = window.getByRole("separator", {
    name: "Resize the agents list",
  });
  const list = window.getByRole("navigation", { name: "Agents" });
  await expect(handle).toHaveAttribute("aria-valuenow", "248");

  // It names the column it resizes. The arrows move it 10 px, Shift 48; End goes to the widest;
  // Enter collapses it to its strip and brings it back to its width before, focus staying on the
  // handle, and a double-click goes back to 248.
  const controlled = await handle.getAttribute("aria-controls");
  await expect(
    window
      .locator(`#${controlled}`)
      .getByRole("navigation", { name: "Agents" }),
  ).toBeVisible();
  await handle.focus();
  await window.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "258");
  await window.keyboard.press("Shift+ArrowLeft");
  await expect(handle).toHaveAttribute("aria-valuenow", "210");
  await window.keyboard.press("End");
  await expect(handle).toHaveAttribute("aria-valuenow", "450");
  await window.keyboard.press("Enter");
  await expect(handle).toHaveAttribute("aria-valuenow", "57");
  await expect(handle).toBeFocused();
  await window.keyboard.press("Enter");
  await expect(handle).toHaveAttribute("aria-valuenow", "450");
  await expect(handle).toBeFocused();
  // Enter is the top bar's toggle: in a window that shows the list narrower it collapses and
  // expands it without saving the narrower width, which comes back as the window widens.
  await window.setViewportSize({ width: 800, height: 800 });
  await expect(handle).toHaveAttribute("aria-valuenow", "295");
  await window.keyboard.press("Enter");
  await expect(handle).toHaveAttribute("aria-valuenow", "57");
  await window.keyboard.press("Enter");
  await expect(handle).toHaveAttribute("aria-valuenow", "295");
  // → there is already the widest the window allows, so it saves nothing either.
  await window.keyboard.press("ArrowRight");
  await window.setViewportSize({ width: 1280, height: 800 });
  await expect(handle).toHaveAttribute("aria-valuenow", "450");
  await handle.dblclick();
  await expect(handle).toHaveAttribute("aria-valuenow", "248");

  // A drag resizes it, and Escape during a drag puts it back.
  await drag(window, handle, 60);
  await expect(handle).toHaveAttribute("aria-valuenow", "308");
  await window.keyboard.press("Escape");
  await expect(handle).toHaveAttribute("aria-valuenow", "248");
  await window.mouse.up();
  // Let go at once, the drag keeps its last move.
  await drag(window, handle, 32);
  await window.mouse.up();
  await expect(handle).not.toHaveAttribute("data-dragging");
  await expect(handle).toHaveAttribute("aria-valuenow", "280");
  // The width holds the list and its 1 px border.
  expect((await list.boundingBox())?.width).toBe(279);
  // A drag the window loses, as when another window takes the focus, ends where it was.
  await drag(window, handle, 20);
  await expect(handle).toHaveAttribute("aria-valuenow", "300");
  await profile.takeFocus();
  await expect(handle).not.toHaveAttribute("data-dragging");
  await expect(handle).toHaveAttribute("aria-valuenow", "300");
  await window.mouse.up();

  // The width it was left at comes back with the next launch.
  await profile.quit();
  window = await profile.launch({ host });
  await expect(
    window.getByRole("separator", { name: "Resize the agents list" }),
  ).toHaveAttribute("aria-valuenow", "300");
  await expect(agentRow(window, "Assistant")).toBeVisible();
});

test("the agents list collapses to a strip of avatars from the top bar or the View menu, Activity stays whole, and the choice is kept", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Researcher" });
  await client.close();
  let window = await profile.launch({ host });
  const bar = window.getByRole("banner");
  const list = window.getByRole("navigation", { name: "Agents" });
  const rail = window.getByRole("navigation", { name: "Main" });
  const title = window.getByRole("main").getByRole("heading", { level: 1 });

  await bar.getByRole("button", { name: "Collapse the agents list" }).click();
  // One tile per agent, named as its row, then New agent, with New message above them, and the
  // handle at the strip's width.
  const tiles = list.getByRole("listitem");
  await expect(tiles).toHaveCount(3);
  await expect(tiles.nth(2).getByRole("button")).toHaveAccessibleName(
    "New agent",
  );
  await expect(tiles.nth(0).getByRole("button")).toHaveAccessibleName(
    /^Assistant, Primary agent, /,
  );
  await expect(list.getByRole("button", { name: "New message" })).toBeVisible();
  await expect(
    window.getByRole("separator", { name: "Resize the agents list" }),
  ).toHaveAttribute("aria-valuenow", "57");
  expect((await list.boundingBox())?.width).toBe(56);
  expect(await profile.menuItem("Collapse agents list")).toEqual({
    checked: true,
    enabled: true,
  });
  await tiles.nth(1).getByRole("button").click();
  await expect(title).toHaveText("Researcher");
  await expect(tiles.nth(1).getByRole("button")).toHaveAttribute(
    "aria-current",
    "page",
  );

  // Activity's rows are text, so it shows whole, and the toggle and its menu item wait meanwhile;
  // back on Agents the strip comes back.
  await rail.getByRole("button", { name: /^Activity/ }).click();
  await expect(
    window.getByRole("navigation", { name: "Activity" }),
  ).toBeVisible();
  await expect(
    bar.getByRole("button", { name: "Expand the agents list" }),
  ).toBeDisabled();
  await expect
    .poll(() => profile.menuItem("Collapse agents list"))
    .toEqual({ checked: true, enabled: false });
  await rail.getByRole("button", { name: /^Agents/ }).click();
  await expect(tiles).toHaveCount(3);

  // It stays collapsed across launches, and View › Collapse agents list expands it.
  await profile.quit();
  window = await profile.launch({ host });
  await expect(
    window
      .getByRole("banner")
      .getByRole("button", { name: "Expand the agents list" }),
  ).toBeVisible();
  await profile.menuItem("Collapse agents list", true);
  await expect(
    window
      .getByRole("navigation", { name: "Agents" })
      .getByRole("button", { name: "New agent" }),
  ).toBeVisible();
  expect((await profile.menuItem("Collapse agents list")).checked).toBe(false);
});

test("the rail holds only its destinations and the member's picture: New agent ends the list and its strip and is under File › New agent, and Ctrl+N starts New message from every view", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const rail = window.getByRole("navigation", { name: "Main" });
  const list = window.getByRole("navigation", { name: "Agents" });
  const dialog = window.getByRole("dialog", { name: "New agent" });
  const title = window.getByRole("main").getByRole("heading", { level: 1 });

  // No Create button: Agents, Activity and the member's picture.
  const buttons = rail.getByRole("button");
  await expect(buttons).toHaveCount(3);
  await expect(buttons.nth(0)).toHaveAccessibleName(/^Agents/);
  await expect(buttons.nth(1)).toHaveAccessibleName(/^Activity/);
  await expect(buttons.nth(2)).toHaveAccessibleName(/profile and settings$/);

  // The strip's + tile opens New agent, which gives focus back to it when cancelled.
  await window
    .getByRole("banner")
    .getByRole("button", { name: "Collapse the agents list" })
    .click();
  const tile = list.getByRole("button", { name: "New agent" });
  await tile.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(tile).toBeFocused();

  // File › New agent opens the same dialog, and the agent made opens its chat.
  await profile.menuItem("New agent…", true);
  await dialog.getByRole("textbox", { name: "Name" }).fill("Ledger");
  await dialog.getByRole("button", { name: "Create agent" }).click();
  await expect(title).toHaveText("Ledger");

  // Ctrl+N from Activity opens the To: field on the primary agent, the message box focused.
  await rail.getByRole("button", { name: /^Activity/ }).click();
  await window.keyboard.press("Control+n");
  await expect(window.getByRole("group", { name: "To:" })).toContainText(
    "Assistant",
  );
  await expect(
    window.getByRole("main").getByRole("combobox", { name: "Message" }),
  ).toBeFocused();
});

// The focus ring is the keyboard's, as Slack's. Chromium also shows it where a dialog opened with
// the mouse moves focus to its first tab, so the window shows it only after a key; a heading,
// focused so a screen reader starts there, never shows it.
test("a dialog opened with the pointer shows no focus ring, one opened from the keyboard does, and a heading never does", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const settings = window.getByRole("dialog", { name: "Settings" });
  const profileTab = settings.getByRole("tab", { name: "Profile" });
  await window
    .getByRole("button", { name: "You, profile and settings" })
    .click();
  await window.getByRole("menuitem", { name: "Settings…" }).click();
  await expect(profileTab).toBeFocused();
  await expect(profileTab).toHaveCSS("outline-style", "none");
  await window.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await window.keyboard.press("Control+,");
  await expectFocusVisible(profileTab);
  // A screen reader's activation reaches the window as a pointerdown without pressure, as
  // Chromium's accessibility click builds it; it is no pointer, so the ring stays.
  await profileTab.evaluate((tab) =>
    tab.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerType: "mouse",
        isPrimary: true,
        buttons: 1,
      }),
    ),
  );
  await expectFocusVisible(profileTab);
  await window.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  // Chosen in the application menu opened by its key, Settings is the keyboard's too, also after a
  // click.
  expect(await profile.menuPopups()).toBe(0);
  await parts(window).editor.click();
  await window.keyboard.press("F10");
  await expect.poll(() => profile.menuPopups()).toBe(1);
  await profile.menuPopups(true);
  await profile.menuItem("Settings…", true);
  await expectFocusVisible(profileTab);
  await window.keyboard.press("Escape");
  const title = parts(window).title;
  await title.focus();
  await expect(title).toBeFocused();
  await expect(title).toHaveCSS("outline-style", "none");
});

test("Settings opens from the member's picture, File › Settings and Ctrl+,: the profile names the member, also on their messages, and every agent's model changes at once or one by one", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Researcher" });
  const { agent: old } = await client.request("agent/create", {
    name: "Old notes",
  });
  await client.request("agent/update", { agentId: old.id, archived: true });
  const models = (await client.request("model/list", {})).models;
  const [first, second] = models;
  if (first === undefined || second === undefined)
    throw new Error("the host offers fewer than two models");
  const window = await profile.launch({ host });
  const rail = window.getByRole("navigation", { name: "Main" });
  const settings = window.getByRole("dialog", { name: "Settings" });
  const picture = rail.getByRole("button", {
    name: "You, profile and settings",
  });
  const { editor, transcript } = parts(window);
  await editor.fill("Plan the move");
  await editor.press("Enter");
  await expect(transcript).toContainText("That is the whole reply.");
  await expect(transcript.getByRole("heading", { name: "You" })).toHaveCount(1);

  // The picture's menu: the member, then Profile and Settings….
  await picture.click();
  await expect(window.getByRole("menu")).toContainText("You");
  await window.getByRole("menuitem", { name: "Profile" }).click();
  await expect(settings.getByRole("tab", { name: "Profile" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // A name and a colour, saved, name the member's picture and their search results.
  await settings.getByRole("textbox", { name: "Your name" }).fill("Lena Maes");
  await settings.getByTitle("Iris").click();
  await expect(settings.getByRole("radio", { name: "Iris" })).toBeChecked();
  await settings.getByRole("button", { name: "Save" }).click();
  await expect(settings.getByRole("button", { name: "Save" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );

  // Agents: the arrow keys reach it; every agent not archived has its model as text.
  await settings.getByRole("tab", { name: "Profile" }).focus();
  await window.keyboard.press("ArrowDown");
  await window.keyboard.press("ArrowDown");
  await expect(settings.getByRole("tab", { name: "Agents" })).toBeFocused();
  const row = (name: string) =>
    settings.getByRole("listitem").filter({ hasText: name });
  // The model reads its window after its name.
  const named = (model: typeof first) =>
    `${model.displayName} · ${windowLabel(model.contextWindow)}`;
  await expect(row("Assistant")).toContainText(named(first));
  await expect(row("Researcher")).toContainText(named(first));
  await expect(row("Old notes")).toHaveCount(0);

  // Change model… waits for a selection: activated with none, the picker stays closed. With
  // several, the picker says a pick saves for them, and Change models asks first.
  const change = settings.getByRole("button", { name: "Change model…" });
  const selectAll = settings.getByRole("checkbox", { name: "Select all" });
  const picker = window.getByRole("dialog", { name: "Choose a model" });
  const option = (model: typeof first) =>
    picker.getByRole("option", { name: `${named(model)},` });
  await expect(change).toHaveAttribute("aria-disabled", "true");
  await change.focus();
  await window.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  await selectAll.check();
  await expect(settings.getByText("2 selected")).toBeVisible();
  await change.click();
  await expect(picker).toContainText(
    "2 agents selected. Choosing a model saves it for these agents.",
  );
  await option(second).click();
  const ask = window.getByRole("dialog", {
    name: `Change 2 agents to ${second.displayName}?`,
  });
  await expect(ask).toContainText(second.provider.name);
  await ask.getByRole("button", { name: "Change models" }).click();
  await expect(ask).toHaveCount(0);
  await expect(row("Assistant")).toContainText(named(second));
  await expect(row("Researcher")).toContainText(named(second));
  await expect(selectAll).not.toBeChecked();

  // One agent selected: only its model changes; the archived agent keeps its own.
  await settings.getByRole("checkbox", { name: "Researcher" }).check();
  await change.click();
  await option(first).click();
  await expect(row("Researcher")).toContainText(named(first));
  await expect(row("Assistant")).toContainText(named(second));
  await expect(change).toBeFocused();
  const byName = new Map(
    (await client.request("agent/list", {})).agents.map((agent) => [
      agent.name,
      agent.modelId,
    ]),
  );
  expect(Object.fromEntries(byName)).toEqual({
    Assistant: second.id,
    Researcher: first.id,
    "Old notes": first.id,
  });

  // Models: a model turned off there leaves the picker; Manage models… in it opens the page.
  await settings.getByRole("checkbox", { name: "Researcher" }).check();
  await change.click();
  await picker.getByRole("button", { name: "Manage models…" }).click();
  await expect(
    settings.getByRole("heading", { name: "Models", exact: true }),
  ).toBeFocused();
  await expect(settings.getByRole("tab", { name: "Models" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const switchOf = (model: typeof first) =>
    settings.getByRole("switch", { name: model.displayName, exact: true });
  await expect(switchOf(second)).toHaveAttribute("aria-checked", "true");
  await switchOf(second).click();
  await expect(switchOf(second)).toHaveAttribute("aria-checked", "false");
  expect(
    (await client.request("model/list", {})).models.find(
      ({ id }) => id === second.id,
    )?.shown,
  ).toBe(false);
  await settings.getByRole("tab", { name: "Agents" }).click();
  await settings.getByRole("checkbox", { name: "Researcher" }).check();
  await change.click();
  await expect(option(first)).toBeVisible();
  await expect(option(second)).toHaveCount(0);
  await window.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);

  // Escape closes it, focus back on the picture that opened it; Ctrl+, opens it on the section
  // shown last, and so does File › Settings….
  await window.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(
    rail.getByRole("button", { name: "Lena Maes, profile and settings" }),
  ).toBeFocused();
  // The member's message is headed by their name now.
  await expect(
    transcript.getByRole("heading", { name: "Lena Maes" }),
  ).toHaveCount(1);
  await window.keyboard.press("Control+,");
  await expect(settings.getByRole("tab", { name: "Agents" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await settings.getByRole("tab", { name: "Agent host" }).click();
  await expect(settings).toContainText(host);
  await expect(settings.getByRole("status")).toHaveText("Connected");
  await settings.getByRole("button", { name: "Change address" }).click();
  await settings.getByRole("textbox", { name: "Host address" }).fill("nope");
  await settings.getByRole("button", { name: "Connect" }).click();
  await expect(settings.getByRole("alert")).toContainText("host:port");
  await settings.getByRole("button", { name: "Cancel" }).click();
  await expect(settings).toContainText(host);
  await window.keyboard.press("Escape");
  await profile.menuItem("Settings…", true);
  await expect(
    settings.getByRole("tab", { name: "Agent host" }),
  ).toHaveAttribute("aria-selected", "true");
  await client.close();
});

test("a host away past 15 seconds shows the connection banner across the window, with Try again and Open settings, until it is back", async ({
  profile,
}) => {
  test.setTimeout(90_000);
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const banner = window.getByRole("region", { name: "Connection" });

  await profile.stopHost();
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect(banner).toContainText("The agent host didn’t respond.");
  // In the narrowest window the reason wraps rather than being cut, beside both actions.
  await window.setViewportSize({ width: 480, height: 700 });
  const reason = banner.getByText(/didn’t respond/);
  expect(
    await reason.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
  await expect(
    banner.getByRole("button", { name: "Open settings" }),
  ).toBeInViewport();
  await window.setViewportSize({ width: 1280, height: 800 });
  // File › New agent… waits as the rail's does.
  expect((await profile.menuItem("New agent…")).enabled).toBe(false);
  // When the link tries again, counting down; the alert says it once, without the count.
  await expect(banner).toContainText(/Trying again in \d+ s\./);
  await expect(
    window.getByRole("alert").filter({ hasText: "Disconnected" }),
  ).toHaveText("Disconnected. The agent host didn’t respond.");
  // One notice for the window: the chat has none of its own.
  await expect(window.getByRole("main").getByRole("alert")).toHaveCount(0);
  await expect(window.getByRole("main")).not.toContainText("Updating chat");

  // Open settings shows the host's section, saying why, with Try again.
  await banner.getByRole("button", { name: "Open settings" }).click();
  const settings = window.getByRole("dialog", { name: "Settings" });
  await expect(
    settings.getByRole("tab", { name: "Agent host" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(settings.getByRole("status")).toHaveText(
    "The agent host didn’t respond.",
  );
  await window.keyboard.press("Escape");

  // Try again keeps the banner while the host is still away, trying.
  await banner.getByRole("button", { name: "Try again" }).click();
  await expect(banner).toContainText(/Trying again/);
  await expect(banner.getByRole("button", { name: "Try again" })).toBeFocused();

  // Back, the banner goes and says so once.
  await profile.startHost();
  await banner.getByRole("button", { name: "Try again" }).click();
  await expect(banner).toHaveCount(0, { timeout: 30_000 });
  await expect(
    window.getByRole("alert").filter({ hasText: "Connected again" }),
  ).toBeAttached();
});

// A live reload while the host restarted once handed the old page's replies to the new page's
// requests of the same number: the agents list got another method's result and the window went
// blank.
test("a reply that reaches the window after it reloaded answers none of the reloaded page's requests", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  // Methods the window never asks by itself, so the flow counts only its own requests.
  const { held, release } = await profile.holdReplies([
    "runner/status",
    "message/search",
  ]);

  await window.evaluate(() => {
    const { host } = globalThis as unknown as { host: RunnerBridge };
    Array.from({ length: 100 }, () => host.request("runner/status", {}));
  });
  await expect.poll(held).toBe(100);
  await window.reload();
  // The reloaded page numbers its requests from its start again; their replies wait behind the
  // old page's.
  await window.evaluate(() => {
    const { host } = globalThis as unknown as { host: RunnerBridge };
    Object.assign(globalThis, {
      searches: Promise.all(
        Array.from({ length: 200 }, () =>
          host.request("message/search", { query: "plan", limit: 1 }),
        ),
      ),
    });
  });
  await expect.poll(held).toBe(300);
  await release();

  const others = await window.evaluate(async () => {
    const { searches } = globalThis as unknown as {
      searches: Promise<RunnerReply<"message/search">[]>;
    };
    return (await searches).filter(
      (reply) => reply.outcome !== "result" || !("matches" in reply.result),
    ).length;
  });
  expect(others).toBe(0);
  await expect(agentRow(window, "Assistant")).toBeVisible();
  await expect(parts(window).editor).toBeVisible();
});

// A live reload ran a new preload against a main process that had not restarted: every reply was
// dropped without a word, and the window showed a host without agents.
test("replies the window cannot match are logged and show the host lost, and a main process of another build offers Restart", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const logged: string[] = [];
  window.on("console", (message) => {
    if (message.type() === "error") logged.push(message.text());
  });

  await profile.actAsOlderMain("replies");
  await window.reload();
  const banner = window.getByRole("region", { name: "Connection" });
  await expect(banner).toContainText("The agent host didn’t respond.");
  await expect(
    window.getByRole("navigation", { name: "Agents" }),
  ).toContainText("Loading agents…");
  expect(logged).toContainEqual(
    expect.stringMatching(
      /^host: dropped the reply to request \d+, which this page never made$/,
    ),
  );

  await profile.actAsOlderMain("stamp");
  await window.reload();
  const notice = window.getByRole("alert");
  await expect(notice).toContainText("The app was updated");
  await expect(notice).toContainText("Restart to finish.");
  await expect(notice.getByRole("button", { name: "Restart" })).toBeVisible();
});

test("the first screen keeps the top bar with its menu button, and the address entered there connects", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host: null });
  const bar = window.getByRole("banner");
  await expect(bar.getByRole("button", { name: "Menu" })).toBeVisible();
  // The bar is the window's title bar: it drags the window, its buttons do not.
  expect(
    await bar.evaluate((element) =>
      getComputedStyle(element).getPropertyValue("app-region"),
    ),
  ).toBe("drag");
  await window.getByRole("textbox", { name: "Host address" }).fill(host);
  await window.getByRole("button", { name: "Connect" }).click();
  await expect(agentRow(window, "Assistant")).toBeVisible();
});

test("in a narrow window Settings opens on the section asked for, with Back to settings to the list", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 700, height: 700 });
  await window
    .getByRole("banner")
    .getByRole("button", { name: "Open sidebar" })
    .click();
  await window
    .getByRole("button", { name: "You, profile and settings" })
    .click();
  await window.getByRole("menuitem", { name: "Profile" }).click();
  const settings = window.getByRole("dialog", { name: "Settings" });
  await expect(
    settings.getByRole("textbox", { name: "Your name" }),
  ).toBeVisible();
  await settings.getByRole("button", { name: "Back to settings" }).click();
  await settings.getByRole("tab", { name: "Agent host" }).click();
  await expect(settings.getByRole("status")).toHaveText("Connected");
});

test("dragging the agents list's border past half its least width collapses it to its strip, dragging the strip's border out brings it back, from the keyboard too, and the top bar's toggle follows", async ({
  profile,
}) => {
  const host = await profile.startHost();
  let window = await profile.launch({ host });
  await window.setViewportSize({ width: 1280, height: 800 });
  const handle = window.getByRole("separator", {
    name: "Resize the agents list",
  });
  const list = window.getByRole("navigation", { name: "Agents" });
  const newAgent = list.getByRole("button", { name: "New agent" });
  await expect(handle).toHaveAttribute("aria-valuenow", "248");
  await expect(handle).toHaveAttribute("aria-valuemin", "57");

  // Dragged narrower the list stops at its least 180 px, and past half of it (90 px) it shows as
  // the strip of avatars before the button is let go.
  const at = await handle.boundingBox();
  if (at === null) throw new Error("no handle");
  const y = at.y + 200;
  await drag(window, handle, -100);
  await expect(handle).toHaveAttribute("aria-valuenow", "180");
  expect((await list.boundingBox())?.width).toBe(179);
  const bar = window.getByRole("banner");
  const toggle = bar.getByRole("button", { name: /the agents list$/ });
  await window.mouse.move(at.x + 4 - 170, y, { steps: 4 });
  await expect(handle).toHaveAttribute("aria-valuenow", "57");
  await expect(agentRow(window, "Assistant")).toHaveCount(0);
  await expect(newAgent).toBeVisible();
  // The top bar's toggle says what shows while the button is still held.
  await expect(toggle).toHaveAccessibleName("Expand the agents list");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  // Escape puts the list back, the toggle with it.
  await window.keyboard.press("Escape");
  await window.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "248");
  await expect(toggle).toHaveAccessibleName("Collapse the agents list");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await drag(window, handle, -100);
  await window.mouse.move(at.x + 4 - 170, y, { steps: 4 });
  await expect(handle).toHaveAttribute("aria-valuenow", "57");
  // Back past the snap it is the full list again; let go on the strip, it stays collapsed, and the
  // top bar's toggle and View › Collapse agents list say so.
  await window.mouse.move(at.x + 4 - 140, y, { steps: 2 });
  await expect(agentRow(window, "Assistant")).toBeVisible();
  await expect(toggle).toHaveAccessibleName("Collapse the agents list");
  await window.mouse.move(at.x + 4 - 200, y, { steps: 2 });
  await window.mouse.up();
  await expect(handle).not.toHaveAttribute("data-dragging");
  await expect(handle).toHaveAttribute("aria-valuenow", "57");
  expect((await list.boundingBox())?.width).toBe(56);
  await expect(toggle).toHaveAccessibleName("Expand the agents list");
  expect((await profile.menuItem("Collapse agents list")).checked).toBe(true);
  // A double-click on the strip's border brings the list back at 248 px.
  await handle.dblclick();
  await expect(handle).toHaveAttribute("aria-valuenow", "248");
  await expect(toggle).toHaveAccessibleName("Collapse the agents list");

  // A drag whose handle goes, as the window narrows into the drawer's range with the button held,
  // ends as cancelled: widened again, the list is as it was and the toggle and keys work.
  await drag(window, handle, -200);
  await expect(handle).toHaveAttribute("aria-valuenow", "57");
  await window.setViewportSize({ width: 700, height: 800 });
  await expect(handle).toHaveCount(0);
  await window.mouse.up();
  await window.setViewportSize({ width: 1280, height: 800 });
  await expect(handle).toHaveAttribute("aria-valuenow", "248");
  await expect(toggle).toHaveAccessibleName("Collapse the agents list");
  await handle.focus();
  await window.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "258");

  // Collapsed by a drag that ends on the strip, it stays so.
  await drag(window, handle, -220);
  await window.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "57");

  // The strip stays across launches; → brings the list back at its least, and Home collapses it.
  await profile.quit();
  window = await profile.launch({ host });
  const again = window.getByRole("separator", {
    name: "Resize the agents list",
  });
  await expect(again).toHaveAttribute("aria-valuenow", "57");
  await again.focus();
  await window.keyboard.press("ArrowRight");
  await expect(again).toHaveAttribute("aria-valuenow", "180");
  await expect(agentRow(window, "Assistant")).toBeVisible();
  await window.keyboard.press("ArrowLeft");
  await expect(again).toHaveAttribute("aria-valuenow", "57");
  await window.keyboard.press("ArrowRight");
  await window.keyboard.press("Home");
  await expect(again).toHaveAttribute("aria-valuenow", "57");

  // Dragging the strip's border out brings the list back at the width the drag ends on, which
  // the toggle then collapses from and expands to.
  await drag(window, again, 40);
  await expect(again).toHaveAttribute("aria-valuenow", "180");
  const from = await again.boundingBox();
  if (from === null) throw new Error("no handle");
  await window.mouse.move(from.x + 4 + 100, from.y + 200, { steps: 2 });
  await window.mouse.up();
  await expect(again).toHaveAttribute("aria-valuenow", "280");
  const topBar = window.getByRole("banner");
  await topBar
    .getByRole("button", { name: "Collapse the agents list" })
    .click();
  await expect(again).toHaveAttribute("aria-valuenow", "57");
  await topBar.getByRole("button", { name: "Expand the agents list" }).click();
  await expect(again).toHaveAttribute("aria-valuenow", "280");
});

test("a thread can take most of the window: its pane widens until the chat has 300 px, as in Slack, narrows first as the window does, and keeps its width across launches", async ({
  profile,
}) => {
  const host = await profile.startHost();
  let window = await profile.launch({ host });
  await window.setViewportSize({ width: 1200, height: 800 });
  const { editor, transcript } = parts(window);
  const handle = window.getByRole("separator", {
    name: "Resize the agents list",
  });
  await handle.focus();
  await window.keyboard.press("End");
  await expect(handle).toHaveAttribute("aria-valuenow", "450");

  await editor.fill("Plan the move");
  await editor.press("Enter");
  await expect(transcript).toContainText("That is the whole reply.");
  const openThread = (window: Page) =>
    window
      .getByRole("main")
      .getByRole("button", { name: "Reply in thread", exact: true })
      .press("Enter");
  await openThread(window);
  const { pane } = parts(window);
  await expect(pane).toBeVisible();
  const paneHandle = window.getByRole("separator", {
    name: "Resize the thread",
  });
  const chatWidth = async () =>
    (await window.getByRole("main").boundingBox())?.width ?? 0;
  // 1200 less the rail, the panel's border, the list's 450 and the chat's 300: the pane gives way
  // first, from its 400.
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "385");
  await expect(handle).toHaveAttribute("aria-valuenow", "450");
  expect(await chatWidth()).toBeGreaterThanOrEqual(300);
  // At its least 320 the list gives way too.
  await window.setViewportSize({ width: 1100, height: 800 });
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "320");
  await expect(handle).toHaveAttribute("aria-valuenow", "415");
  expect(await chatWidth()).toBeGreaterThanOrEqual(300);

  // With room, the pane is back at its width, and a drag cancelled with Escape leaves the
  // member's 450 px list.
  await window.setViewportSize({ width: 1440, height: 800 });
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "400");
  await expect(handle).toHaveAttribute("aria-valuenow", "450");
  await drag(window, handle, -64);
  await expect(handle).toHaveAttribute("aria-valuenow", "386");
  await window.keyboard.press("Escape");
  await window.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "450");

  // Dragged far, as in Slack, the pane stops where the chat keeps 300 px: 1440 less the rail, the
  // border, the list and the chat. ← widens it from the keyboard and → narrows it.
  await drag(window, paneHandle, -600);
  await window.mouse.up();
  await expect(paneHandle).not.toHaveAttribute("data-dragging");
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "625");
  expect(Math.round(await chatWidth())).toBe(300);
  await paneHandle.focus();
  await window.keyboard.press("ArrowRight");
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "615");
  // With the list collapsed to its strip the thread can take three quarters of the panel.
  await window
    .getByRole("banner")
    .getByRole("button", { name: "Collapse the agents list" })
    .click();
  await expect(paneHandle).toHaveAttribute("aria-valuemax", "1018");
  await paneHandle.focus();
  await window.keyboard.press("End");
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "1018");
  expect(Math.round(await chatWidth())).toBe(300);
  await expect(paneHandle).toHaveAttribute(
    "aria-controls",
    (await pane.evaluate((aside) => aside.closest("[id]")?.id)) ?? "",
  );

  // With the list expanded the window keeps the pane at 625 px; a click on its border, without a
  // move, leaves the member's 1018.
  const bar = window.getByRole("banner");
  await bar.getByRole("button", { name: "Expand the agents list" }).click();
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "625");
  await paneHandle.click();
  // Nor does a drag further into that bound, which leaves the pane as it was.
  await drag(window, paneHandle, -100);
  await window.mouse.up();
  await expect(paneHandle).not.toHaveAttribute("data-dragging");
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "625");
  await bar.getByRole("button", { name: "Collapse the agents list" }).click();
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "1018");

  // A drag whose handle goes, as the window narrows past 1,100 px with the button held, ends as
  // cancelled: widened again, the pane keeps the member's width and takes keys.
  await drag(window, paneHandle, 200);
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "818");
  await window.setViewportSize({ width: 1000, height: 800 });
  await expect(paneHandle).toHaveCount(0);
  await window.mouse.up();
  await window.setViewportSize({ width: 1440, height: 800 });
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "1018");
  await paneHandle.focus();
  await window.keyboard.press("ArrowRight");
  await window.keyboard.press("ArrowLeft");
  await expect(paneHandle).toHaveAttribute("aria-valuenow", "1018");

  // The width comes back with the next launch.
  await profile.quit();
  window = await profile.launch({ host });
  await window.setViewportSize({ width: 1440, height: 800 });
  await openThread(window);
  await expect(
    window.getByRole("separator", { name: "Resize the thread" }),
  ).toHaveAttribute("aria-valuenow", "1018");
  await parts(window)
    .pane.getByRole("button", { name: "Close thread" })
    .click();
  await expect(
    window.getByRole("separator", { name: "Resize the thread" }),
  ).toHaveCount(0);
});

test("the menu button and F10 pop up the application menu, pressed while it is open, and focus comes back to the button", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  const button = window
    .getByRole("banner")
    .getByRole("button", { name: "Menu" });
  expect(await profile.menuPopups()).toBe(0);

  await button.click();
  await expect.poll(() => profile.menuPopups()).toBe(1);
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await profile.menuPopups(true);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(button).toBeFocused();

  await window
    .getByRole("main")
    .getByRole("combobox", { name: "Message" })
    .focus();
  await window.keyboard.press("F10");
  await expect.poll(() => profile.menuPopups()).toBe(2);
  await profile.menuPopups(true);
  await expect(button).toBeFocused();
});

test("enabled controls show the hand and disabled ones the arrow, and of the text only messages and fields can be selected", async ({
  profile,
}) => {
  const host = await profile.startHost();
  profile.model.replies.push({ text: "Run `ls` here:\n\n```sh\nls -la\n```" });
  const window = await profile.launch({ host: null });
  const style = (locator: Locator, property: string) =>
    locator.evaluate(
      (element, name) => getComputedStyle(element).getPropertyValue(name),
      property,
    );
  const connect = window.getByRole("button", { name: "Connect" });
  // Disabled while the field is empty.
  expect(await style(connect, "cursor")).toBe("default");
  await window.getByRole("textbox", { name: "Host address" }).fill(host);
  expect(await style(connect, "cursor")).toBe("pointer");
  await connect.click();

  const { title, transcript, editor, userMessages } = parts(window);
  /** Drags the mouse across the middle of one-line `target`, as when selecting its text. */
  const dragAcross = async (target: Locator) => {
    const box = await target.boundingBox();
    if (box === null) throw new Error("not shown");
    const y = box.y + box.height / 2;
    await window.mouse.move(box.x + 2, y);
    await window.mouse.down();
    await window.mouse.move(box.x + box.width - 2, y, { steps: 4 });
    await window.mouse.up();
  };
  const row = agentRow(window, "Assistant").getByRole("button").first();
  expect(await style(row, "cursor")).toBe("pointer");
  expect(await style(row, "user-select")).toBe("none");
  expect(await style(title, "user-select")).toBe("none");

  // A field selects by drag too.
  await editor.fill("Show me the files");
  await dragAcross(editor);
  expect(
    await editor.evaluate(
      (element: HTMLTextAreaElement) =>
        element.selectionEnd - element.selectionStart,
    ),
  ).toBeGreaterThan(0);
  await editor.press("Enter");
  await expect(transcript.locator("pre")).toHaveText("ls -la");
  expect(await style(transcript.locator("pre"), "user-select")).toBe("text");
  expect(await style(userMessages.first(), "user-select")).toBe("none");
  // Selection starts at the content, so the labels around it in a message stay out of it.
  expect(
    await style(
      transcript.getByRole("group", { name: "Message from You" }).first(),
      "user-select",
    ),
  ).toBe("none");
  // A drag across the member's message selects its words, without the name above them.
  const words = transcript.getByText("Show me the files", { exact: true });
  expect(await style(words, "user-select")).toBe("text");
  await dragAcross(words);
  expect(await window.evaluate(() => String(getSelection()))).toBe(
    "Show me the files",
  );
});
