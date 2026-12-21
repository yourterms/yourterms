// The app's own update (docs/releasing.md#the-windows-app) through the built app, on a stand-in for
// GitHub's releases (releases.ts) and for the installer's hand-off (src/main/update-stand-in.ts),
// which runs the installer once the app has quit and opens the app again, as the installer does on
// Windows: the rail's icon in each state, the question before a restart that would remove attached
// files, the restart and what comes back after it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { AppUpdates } from "../src/preload/bridge.ts";
import {
  agentRow,
  test as base,
  expect,
  expectBusyIcon,
  freePort,
  parts,
  pick,
  pressEscapeOnOpen,
} from "./app.ts";
import {
  NEWER,
  RELEASED,
  type Releases,
  RUNNING,
  startReleases,
} from "./releases.ts";

/** Releases newer than the app on a stand-in, and how to launch the app on them. */
const test = base.extend<{
  update: (options?: { installs?: boolean; automatic?: boolean }) => Promise<{
    releases: Releases;
    /** Chromium's debugging port of the app the hand-off opens again (`profile.reopened`). */
    port: number;
    launch: () => Promise<Page>;
  }>;
}>({
  update: async ({ profile }, use) => {
    let releases: Releases | null = null;
    await use(async ({ installs = true, automatic = false } = {}) => {
      const started = await startReleases(profile.root, { installs });
      releases = started;
      const host = await profile.startHost();
      const port = await freePort();
      const userData = join(profile.root, "app");
      mkdirSync(userData, { recursive: true });
      writeFileSync(
        join(userData, "updates.json"),
        JSON.stringify({ channel: "stable", automatic, unresolved: [] }),
      );
      const env = started.env(profile.reopenCommand(host, port));
      return {
        releases: started,
        port,
        launch: () => profile.launch({ host, env }),
      };
    });
    await (releases as Releases | null)?.close();
  },
});

/** The update's icon at the rail's foot, by its accessible name in each state. */
function icon(window: Page) {
  const rail = window.getByRole("navigation", { name: "Main" });
  return {
    downloading: rail.getByRole("progressbar", { name: "Downloading update" }),
    checking: rail.getByRole("button", { name: "Checking for updates…" }),
    restarting: rail.getByRole("img", { name: "Restarting to update…" }),
    ready: rail.getByRole("button", {
      name: `Restart to update to ${RELEASED}`,
    }),
    failed: rail.getByRole("button", {
      name: `Couldn’t update to ${RELEASED}. Click to try again.`,
    }),
  };
}

/** The version the app runs as, as Settings › Updates shows it. */
function version(window: Page): Promise<string> {
  return window.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const { updates: bridge } = globalThis as unknown as {
          updates: AppUpdates;
        };
        const stop = bridge.onChange((updates) => {
          stop();
          resolve(updates.version);
        });
      }),
  );
}

test("an update downloads by itself, its ring following the bytes; the app stays open once it is ready; one click restarts it on the new version with the same agent open and the window where it was", async ({
  profile,
  update,
}) => {
  const { releases, port, launch } = await update();
  const client = await profile.hostClient();
  await client.request("agent/create", { name: "Researcher" });
  await client.close();
  const letGo = releases.hold();
  const window = await launch();
  await agentRow(window, "Researcher").click();
  await expect(parts(window).title).toHaveText("Researcher");
  const place = { x: 40, y: 30, width: 1100, height: 760 };
  await profile.placeWindow(place);

  const { downloading, ready } = icon(window);
  await expect(downloading).toHaveAttribute("aria-valuenow", "50");
  await downloading.hover();
  await expect(window.getByRole("tooltip")).toHaveText(
    "Downloading update, 50%",
  );
  letGo();
  await expect(ready).toBeVisible();
  await ready.hover();
  await expect(window.getByRole("tooltip")).toHaveText(
    `Restart to update to ${RELEASED}`,
  );
  // The hand-off would have quit the app by now: the download's end restarts nothing.
  await expect(parts(window).title).toHaveText("Researcher");

  await ready.click();
  const reopened = await profile.reopened(port);
  await expect(parts(reopened).title).toHaveText("Researcher");
  expect(await version(reopened)).toBe(RELEASED);
  await expect(icon(reopened).ready).toHaveCount(0);
  expect(
    await reopened.evaluate(() => ({
      x: screenX,
      y: screenY,
      width: outerWidth,
      height: outerHeight,
    })),
  ).toEqual(place);
});

test("a failed install opens the old version again with the failed icon, and one click downloads the update once more", async ({
  profile,
  update,
}) => {
  const { releases, port, launch } = await update({ installs: false });
  const window = await launch();
  await icon(window).ready.click();

  const reopened = await profile.reopened(port);
  const { failed, checking, ready } = icon(reopened);
  await expect(failed).toBeVisible();
  expect(await version(reopened)).toBe(RUNNING);
  const letGo = releases.hold("check");
  await failed.click();
  await expectBusyIcon(checking);
  letGo();
  await expect(ready).toBeVisible();
  expect(releases.downloads()).toBe(2);
});

test("Restart to update asks first while a message not sent has files attached: Cancel keeps the app, Restart restarts it", async ({
  profile,
  update,
}) => {
  const { port, launch } = await update();
  const window = await launch();
  await pick(window, [
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("Plan") },
  ]);
  await expect(parts(window).chat).toContainText("plan.txt");
  // A 640 × 480 window at 200% zoom puts the rail in a short drawer.
  await window.setViewportSize({ width: 320, height: 240 });
  await window.getByRole("button", { name: "Open sidebar" }).click();
  const { ready } = icon(window);
  const ask = window.getByRole("dialog", { name: "Restart to update?" });

  await expect(ready).toBeVisible();
  await window.getByRole("button", { name: "Activity" }).focus();
  await window.keyboard.press("Tab");
  await expect(ready).toBeFocused();
  await expect(ready).toBeInViewport({ ratio: 1 });
  await window.keyboard.press("Enter");
  await expect(ask).toContainText(
    "Files attached to messages you haven’t sent will be removed.",
  );
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toBeHidden();
  await expect(ready).toBeFocused();

  await ready.click();
  await ask.getByRole("button", { name: "Restart", exact: true }).click();
  await profile.reopened(port);
});

// The question belongs to the offer it was asked for: a newer release ends it, and the new offer
// needs a click of its own, which asks again.
test("a question asked for one version closes when a newer version replaces it, which asks again", async ({
  update,
}) => {
  const { releases, launch } = await update();
  const window = await launch();
  await pick(window, [
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("Plan") },
  ]);
  await expect(parts(window).chat).toContainText("plan.txt");
  const ask = window.getByRole("dialog", { name: "Restart to update?" });
  await icon(window).ready.click();
  await expect(ask).toBeVisible();

  releases.publish();
  // As waking from sleep checks.
  await window.evaluate(() =>
    (globalThis as unknown as { updates: AppUpdates }).updates.check(),
  );
  await expect(ask).toBeHidden();
  const newer = window
    .getByRole("navigation", { name: "Main" })
    .getByRole("button", { name: `Restart to update to ${NEWER}` });
  await newer.click();
  await expect(ask).toBeVisible();
});

// The updater decides from what it knows of the files when the click comes, not from what the
// window last heard from it.
test("a click before the window has heard of an attached file asks first, and restarts nothing", async ({
  profile,
  update,
}) => {
  const { launch } = await update();
  const window = await launch();
  const { ready } = icon(window);
  await expect(ready).toBeVisible();
  const letGo = await profile.holdUpdates();
  await pick(window, [
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("Plan") },
  ]);
  await expect(parts(window).chat).toContainText("plan.txt");
  await ready.click();
  await letGo();
  // Shown once the window hears the question: the app did not restart.
  await expect(
    window.getByRole("dialog", { name: "Restart to update?" }),
  ).toBeVisible();
});

// A plain Restart to update accepts no loss of files: one attached while the installer starts
// stops it at take-over, and the updater asks.
test("a file attached while the installer starts stops the restart and asks, with the restarting spinner shown meanwhile", async ({
  profile,
  update,
}) => {
  const { releases, port, launch } = await update();
  const window = await launch();
  const letGo = releases.holdTakeOver();
  await icon(window).ready.click();
  await expectBusyIcon(icon(window).restarting);
  await pick(window, [
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("Plan") },
  ]);
  await expect(parts(window).chat).toContainText("plan.txt");
  letGo();
  const ask = window.getByRole("dialog", { name: "Restart to update?" });
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Restart", exact: true }).click();
  await profile.reopened(port);
});

// Focus comes back to the Restart to update that is on screen once the question closes.
test("Cancel or Escape on the question asked from Settings gives focus back to its Restart to update", async ({
  update,
}) => {
  const { launch } = await update();
  const window = await launch();
  await expect(icon(window).ready).toBeVisible();
  await pick(window, [
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("Plan") },
  ]);
  await expect(parts(window).chat).toContainText("plan.txt");
  await window.keyboard.press("Control+,");
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Updates" }).click();
  const restart = settings.getByRole("button", { name: "Restart to update" });
  const ask = window.getByRole("dialog", { name: "Restart to update?" });
  await restart.focus();
  await window.keyboard.press("Enter");
  // The question takes focus, on the action that keeps things as they are.
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(ask).toBeHidden();
  await expect(restart).toBeFocused();
  await window.keyboard.press("Enter");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(restart).toBeFocused();
  await pressEscapeOnOpen(restart, "Restart to update?");
  await expect(ask).toBeHidden();
  await expect(restart).toBeFocused();
});

// Below 760 px the rail is in the drawer; what the update does is still said with it closed.
test("in a narrow window with its drawer closed, the update's change is announced", async ({
  profile,
  update,
}) => {
  const { releases, launch } = await update();
  const letGo = releases.hold();
  const window = await launch();
  await profile.placeWindow({ x: 0, y: 0, width: 620, height: 760 });
  await expect(
    window.getByRole("button", { name: "Open sidebar" }),
  ).toBeVisible();
  letGo();
  await expect(
    window
      .getByRole("status")
      .filter({ hasText: `Restart to update to ${RELEASED}` }),
  ).toHaveCount(1);
});

// The updater looks every 30 seconds whether the member is away; a change of Automatic updates
// looks at once, so the flow need not wait for the half minute.
test("with Automatic updates on, a ready update restarts the app once the member has been away 10 minutes, and not before", async ({
  profile,
  update,
}) => {
  const { releases, port, launch } = await update({ automatic: true });
  const letGo = releases.hold();
  const window = await launch();
  await profile.away(10 * 60 - 1);
  letGo();
  await expect(icon(window).ready).toBeVisible();

  await window.keyboard.press("Control+,");
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Updates" }).click();
  await expect(settings.getByRole("status")).toContainText(
    "it installs once you’ve been away from the computer for 10 minutes",
  );
  const automatic = settings.getByRole("switch", { name: "Automatic updates" });
  await automatic.click();
  await expect(automatic).not.toBeChecked();
  await automatic.click();
  await expect(automatic).toBeChecked();
  // An install would have said Restarting by now.
  await expect(settings.getByRole("status")).toContainText(
    `YourTerms ${RELEASED} is ready.`,
  );

  await profile.away(10 * 60);
  await automatic.click();
  await expect(automatic).not.toBeChecked();
  await automatic.click();
  await profile.reopened(port);
});

test("Settings › Updates says each state of the update with the icon's action", async ({
  update,
}) => {
  const { releases, launch } = await update();
  const letGo = releases.hold();
  const window = await launch();
  await expect(icon(window).downloading).toBeVisible();
  await window.keyboard.press("Control+,");
  const settings = window.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Updates" }).click();
  const status = settings.getByRole("status");

  await expect(status).toHaveText(
    `Downloading YourTerms ${RELEASED} and checking it… 50%`,
  );
  letGo();
  await expect(status).toHaveText(
    `YourTerms ${RELEASED} is ready. Select Restart to update to install it; your agents keep working on the agent host meanwhile.`,
  );
  await expect(
    settings.getByRole("button", { name: "Restart to update" }),
  ).toBeVisible();
});

// What tells the member what happened or what to do can be selected and copied, as a member
// pastes it into a message (theme.css): a triple click selects its line.
for (const { place, section, line } of [
  {
    place: "the app's version",
    section: "Updates",
    line: `YourTerms ${RUNNING}`,
  },
  {
    place: "the update's status",
    section: "Updates",
    line: `YourTerms ${RELEASED} is ready.`,
  },
  {
    place: "the agent host's connection",
    section: "Agent host",
    line: "Connected",
  },
])
  test(`Settings › ${section}: ${place} can be selected with the mouse`, async ({
    update,
  }) => {
    const { launch } = await update();
    const window = await launch();
    await expect(icon(window).ready).toBeVisible();
    await window.keyboard.press("Control+,");
    const settings = window.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: section }).click();
    await settings.getByText(line).first().click({ clickCount: 3 });
    expect(await window.evaluate(() => getSelection()?.toString())).toContain(
      line,
    );
  });
