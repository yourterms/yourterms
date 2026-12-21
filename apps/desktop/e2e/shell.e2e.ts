// The window's link to the host through the main process and preload: the first screen's address,
// and replies that cross a reload or come from another build. The top bar's Menu and F10 pop up the
// application menu, whose commands reach the window. The thread pane beside the chat leaves it 300 px.
import type { Locator } from "@playwright/test";
import type { RunnerBridge, RunnerReply } from "../src/preload/bridge.ts";
import { agentRow, expect, parts, test } from "./app.ts";

test("the first screen keeps the top bar with its menu button, and the address entered there connects", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host: null });
  const bar = window.getByRole("banner");
  await expect(bar.getByRole("button", { name: "Menu" })).toBeVisible();
  await window.getByRole("textbox", { name: "Host address" }).fill(host);
  await window.getByRole("button", { name: "Connect" }).click();
  await expect(agentRow(window, "Assistant")).toBeVisible();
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

test("the menu button and F10 pop up the application menu, whose New agent… opens New agent and Collapse agents list collapses the list to its strip and back", async ({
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
  await profile.menuPopups(true);
  // Focus comes back to the button once the menu has closed.
  await expect(button).toBeFocused();
  await parts(window).editor.focus();
  await window.keyboard.press("F10");
  await expect.poll(() => profile.menuPopups()).toBe(2);
  await profile.menuPopups(true);
  await expect(button).toBeFocused();

  await profile.chooseMenuItem("New agent…");
  const dialog = window.getByRole("dialog", { name: "New agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // The strip's tiles have no Actions button of their own; the list's rows do.
  const actions = window
    .getByRole("navigation", { name: "Agents" })
    .getByRole("button", { name: "Actions for Assistant" });
  await expect(actions).toHaveCount(1);
  await profile.chooseMenuItem("Collapse agents list");
  await expect(actions).toHaveCount(0);
  await profile.chooseMenuItem("Collapse agents list");
  await expect(actions).toHaveCount(1);
});

test("Shift+Tab stays in the narrow drawer when a deleted agent takes its confirmation with it", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Bea" });
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 700, height: 800 });
  await window.getByRole("button", { name: "Open sidebar" }).click();
  const drawer = window.getByRole("dialog", { name: "Agents" });
  await drawer.getByRole("button", { name: "Actions for Bea" }).press("Enter");
  await window.getByRole("menuitem", { name: "Delete agent…" }).press("Enter");
  // The event removes the row and dialog while the reply is still on its way.
  const answer = await profile.holdReplies(["agent/delete"]);
  await window
    .getByRole("button", { name: "Delete agent", exact: true })
    .press("Enter");
  await expect(drawer).toBeVisible();
  await expect(agentRow(window, "Bea")).toHaveCount(0);
  await window.keyboard.press("Shift+Tab");
  await expect(
    drawer.getByRole("button", { name: "Close", exact: true }),
  ).toBeFocused();
  await answer.release();
});

test("the narrow drawer scrolls to the profile and Settings keeps Back and Close clear of the window controls", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  // The 480 × 480 window at 250% zoom, in CSS pixels.
  await window.setViewportSize({ width: 192, height: 192 });
  await window.getByRole("button", { name: "Open sidebar" }).click();
  const rail = window.getByRole("navigation", { name: "Main" });
  const activity = rail.getByRole("button", { name: "Activity" });
  await activity.focus();
  await expect(activity).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Tab");
  const member = rail.getByRole("button", { name: /profile and settings/ });
  await expect(member).toBeFocused();
  await expect(member).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Enter");
  const settings = window.getByRole("menuitem", { name: "Settings…" });
  await expect(settings).toBeInViewport({ ratio: 1 });
  await settings.click();

  // Playwright's click bypasses Electron's native hit test. The draggable 40 px
  // title bar and its system buttons would swallow these clicks.
  await window.setViewportSize({ width: 480, height: 480 });
  const back = window.getByRole("button", { name: "Back to settings" });
  const close = window.getByRole("button", { name: "Close settings" });
  await expect(back).toBeFocused();
  expect((await back.boundingBox())?.y).toBeGreaterThanOrEqual(40);
  expect((await close.boundingBox())?.y).toBeGreaterThanOrEqual(40);
  await back.click();
  await expect(window.getByRole("tab", { name: "Profile" })).toBeFocused();
  await close.click();
  await expect(member).toBeFocused();
});

test("zoomed menus, popovers and agent forms stay in reach below the title bar", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 192, height: 192 });
  await window.getByRole("button", { name: /Search agents/ }).click();
  const query = window.getByRole("combobox", { name: /Search agents/ });
  await expect(query).toBeFocused();
  expect((await query.boundingBox())?.y).toBeGreaterThanOrEqual(40);
  await window.keyboard.press("Escape");

  await window.setViewportSize({ width: 274, height: 274 });
  await window.getByRole("button", { name: /^Context,/ }).click();
  const context = window.getByRole("dialog", { name: "Context" });
  await expect(context).toBeInViewport({ ratio: 1 });
  await window.setViewportSize({ width: 192, height: 192 });
  await expect(context).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Escape");
  await window.setViewportSize({ width: 274, height: 274 });
  await window.getByRole("button", { name: "Open sidebar" }).click();
  await window
    .getByRole("button", { name: "Actions for Assistant" })
    .press("Enter");
  const menu = window.getByRole("menu");
  await expect(menu).toBeInViewport({ ratio: 1 });
  expect((await menu.boundingBox())?.y).toBeGreaterThanOrEqual(40);
  await window.keyboard.press("End");
  await expect(
    menu.getByRole("menuitem", { name: "Delete agent…" }),
  ).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Home");
  await menu.getByRole("menuitem", { name: "Agent settings…" }).click();
  await window.getByRole("button", { name: "Model", exact: true }).click();
  const search = window.getByRole("combobox", { name: "Search models" });
  await expect(search).toBeInViewport({ ratio: 1 });
  expect((await search.boundingBox())?.y).toBeGreaterThanOrEqual(40);
  await window.keyboard.press("Escape");
  await window.keyboard.press("Escape");
  await window.getByRole("button", { name: "New agent" }).click();
  const dialog = window.getByRole("dialog", { name: "New agent" });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  expect((await dialog.boundingBox())?.y).toBeGreaterThanOrEqual(40);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
});

test("the thread pane widens until the chat keeps 300 px, and as the window narrows the pane gives way first, then the agents list", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const window = await profile.launch({ host });
  await window.setViewportSize({ width: 1440, height: 800 });
  const { chat, editor, transcript, pane, paneEditor, paneTranscript } =
    parts(window);
  const listHandle = window.getByRole("separator", {
    name: "Resize the agents list",
  });
  const paneHandle = window.getByRole("separator", {
    name: "Resize the thread",
  });
  const value = async (handle: Locator, name = "aria-valuenow") =>
    Number(await handle.getAttribute(name));
  const chatWidth = async () =>
    Math.round((await chat.boundingBox())?.width ?? 0);
  // The list at its widest, so it has room to give.
  await listHandle.focus();
  await window.keyboard.press("End");
  const listWidth = await value(listHandle);

  await editor.fill("Plan the move");
  await editor.press("Enter");
  await expect(transcript).toContainText("That is the whole reply.");
  await chat
    .getByRole("button", { name: "Continue in thread", exact: true })
    .press("Enter");
  await paneHandle.focus();
  await window.keyboard.press("End");
  await expect.poll(chatWidth).toBe(300);
  const paneWidth = await value(paneHandle);

  await window.setViewportSize({ width: 1300, height: 800 });
  await expect.poll(() => value(paneHandle)).toBeLessThan(paneWidth);
  expect(await value(listHandle)).toBe(listWidth);
  expect(await chatWidth()).toBe(300);

  await window.setViewportSize({ width: 1100, height: 800 });
  await expect.poll(() => value(listHandle)).toBeLessThan(listWidth);
  expect(await value(paneHandle)).toBe(
    await value(paneHandle, "aria-valuemin"),
  );
  expect(await chatWidth()).toBeGreaterThanOrEqual(300);

  // At minimum width the placeholder wraps and the queue shortcut needs a line above
  // Also send to the chat. The first keystroke must leave the editor in place.
  const reply = profile.model.stream();
  await paneEditor.fill("Book the movers");
  await paneEditor.press("Enter");
  await reply.write("Checking availability");
  await expect(paneTranscript).toContainText("Checking availability");
  const shortcut = pane.getByText(/sends after this reply/);
  await expect(shortcut).toBeHidden();
  const box = await paneEditor.boundingBox();
  await paneEditor.press("a");
  await expect(shortcut).toBeVisible();
  expect(await paneEditor.boundingBox()).toEqual(box);
  await reply.close();
});

// The app restarts to install an update without waiting for the agents (docs/releasing.md,
// "Installing an update"), because a reply runs on the agent host: an app that quits and starts
// again mid-reply shows what streamed meanwhile, then the rest, from the same model call.
test("a reply streaming while the app quits and starts again goes on on the host: the window shows it so far, then the rest", async ({
  profile,
}) => {
  const host = await profile.startHost();
  const reply = profile.model.stream();
  const first = parts(await profile.launch({ host }));
  await first.editor.fill("When do the movers come?");
  await first.editor.press("Enter");
  await reply.write("The movers come");
  await expect(first.transcript).toContainText("The movers come");

  await profile.quit();
  await reply.write(" on Friday");
  const again = parts(await profile.launch({ host }));
  await expect(again.transcript).toContainText("The movers come on Friday");
  await expect(again.stop).toBeVisible();
  await reply.write(" at nine.");
  await reply.close();
  await expect(again.transcript).toContainText(
    "The movers come on Friday at nine.",
  );
  await expect(again.stop).toBeHidden();
  expect(profile.model.requests).toHaveLength(1);
});
