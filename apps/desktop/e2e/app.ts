// What every flow needs: the built app launched on a profile of its own, and the agent host it uses.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  type Browser,
  test as base,
  chromium,
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import type { Item } from "@yourterms/protocol";
import { config, configuredModels } from "../../runner/src/config.ts";
import { Client } from "../../runner/src/fixtures/client.ts";
import {
  localComputers,
  stopTasks,
} from "../../runner/src/fixtures/local-computers.ts";
import {
  type ModelServer,
  startModelServer,
} from "../../runner/src/fixtures/model-server.ts";
import { type Runner, startRunner } from "../../runner/src/runner.ts";
import type { MainMessage, RunnerBridge } from "../src/preload/bridge.ts";

/** apps/desktop, whose package.json points Electron at the build in .vite/build. */
const appFolder = fileURLToPath(new URL("..", import.meta.url));
/** The app's own Electron binary, downloaded on first use. */
const electronPath: string = createRequire(import.meta.url)("electron");

/**
 * One user's machine in a temporary folder: the app's user data and the agent host's home live
 * under it on every system, so a run never touches the real ones. The host (`startHost`) runs in
 * the test's own process, and its model provider is the test's own `model` server.
 */
export class Profile {
  /** The stand-in model; a flow queues scripted replies in its `replies`. */
  readonly model: ModelServer;
  /**
   * Where each app's Playwright trace is saved as it quits, or null to record none: in CI, the
   * test's output folder, which Playwright keeps only for a failed attempt (the config's
   * `preserveOutput`), so a flaky flow's first failure can be seen afterwards.
   */
  private readonly traces: string | null;
  private traced = 0;
  constructor(model: ModelServer, traces: string | null) {
    this.model = model;
    this.traces = traces;
  }
  private host: Runner | null = null;
  /** The host's port, which a restarted host listens on again. */
  private hostPort = 0;
  private app: ElectronApplication | null = null;
  /** On Linux, the profile's own virtual screen (`startScreen`), started at the first launch. */
  private screen: { process: ChildProcess; display: string } | null = null;
  /** Apps that have quit, closed for Playwright at the end (dispose). */
  private quitApps: ElectronApplication[] = [];
  /** The app an update's hand-off opened again (`reopened`), which the flow does not own. */
  private reopenedApp: Browser | null = null;
  readonly root = mkdtempSync(join(tmpdir(), "yourterms-e2e-"));
  /** The host's agents' computers: one folder per agent, named by its ID (local-computers.ts). */
  readonly computers = join(this.root, "computers");

  /**
   * Starts the app on the agent host `host` (from `startHost`) and waits for it to be Connected;
   * with null, the app starts with no address, on its first screen.
   */
  async launch({
    host,
    env = {},
  }: {
    host: string | null;
    /** More environment, such as a stand-in for the releases (releases.ts). */
    env?: Record<string, string>;
  }): Promise<Page> {
    if (process.platform === "linux") this.screen ??= await startScreen();
    this.app = await electron.launch({
      executablePath: electronPath,
      args: this.appArgs(host),
      env: {
        ...process.env,
        // Chromium's own caches and settings, on Linux.
        XDG_CONFIG_HOME: join(this.root, "config"),
        XDG_CACHE_HOME: join(this.root, "cache"),
        ...(this.screen && { DISPLAY: this.screen.display }),
        ...env,
      },
    });
    if (this.traces !== null)
      await this.app.context().tracing.start({ snapshots: true });
    const window = await this.app.firstWindow();
    if (host !== null) await connected(window);
    return window;
  }

  private appArgs(host: string | null): string[] {
    return [
      `--user-data-dir=${join(this.root, "app")}`,
      ...(host === null ? [] : [`--host=${host}`]),
      appFolder,
    ];
  }

  /**
   * The command line with which an update's hand-off opens the app again (src/main/update-stand-in.ts),
   * on this profile and `host`, as the app does once its installer has run: the same app, with
   * Chromium's debugging port on `port`, through a shell that notes its process, which `reopened`
   * reaches.
   */
  reopenCommand(host: string, port: number): string[] {
    return [
      "sh",
      "-c",
      'echo $$ > "$0"; exec "$@"',
      join(this.root, "reopened.pid"),
      electronPath,
      `--remote-debugging-port=${port}`,
      ...this.appArgs(host),
    ];
  }

  /**
   * Waits for the app to quit by itself, as for an update, and for the hand-off to open it again
   * with `reopenCommand`'s `port`; resolves its window once loaded.
   */
  async reopened(port: number): Promise<Page> {
    const app = this.app;
    if (app === null) throw new Error("the app is not running");
    if (app.process().exitCode === null) await once(app.process(), "exit");
    this.app = null;
    this.quitApps.push(app);
    let browser: Browser | null = null;
    await expect
      .poll(
        async () => {
          browser = await chromium
            .connectOverCDP(`http://127.0.0.1:${port}`)
            .catch(() => null);
          return browser !== null;
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    if (browser === null) throw new Error("the app did not open again");
    this.reopenedApp = browser;
    const [context] = (browser as Browser).contexts();
    if (context === undefined) throw new Error("no window");
    const window = context.pages()[0] ?? (await context.waitForEvent("page"));
    await window.waitForLoadState();
    return window;
  }
  async quit(): Promise<void> {
    const app = this.app;
    if (app === null) return;
    this.app = null;
    if (this.traces !== null)
      await app.context().tracing.stop({
        path: join(this.traces, `trace-${++this.traced}.zip`),
      });
    const exited = new Promise((resolve) =>
      app.process().once("exit", resolve),
    );
    await app.evaluate(({ app }) => app.quit());
    await exited;
    this.quitApps.push(app);
  }

  /**
   * Starts an agent host in the test's own process, as `just up` would on this profile: its
   * computers are plain processes in `computers`, its model is the profile's `model`, reached with
   * the proxy's key from the environment or, with `modelKey` false, only with the keys saved in the
   * app, as an installed host, and its web search goes nowhere. Resolves the address to launch the
   * app with. After `stopHost` it starts the same host again, on the same port, as a restart does.
   */
  async startHost({ modelKey = true } = {}): Promise<string> {
    this.host = await startRunner({
      home: join(this.root, "host"),
      models: (savedKey) =>
        configuredModels(
          {
            [config.baseURLVariable]: this.model.url,
            ...(modelKey && { [config.endpoints.proxy.apiKeyVariable]: "e2e" }),
          },
          savedKey,
        ),
      promptSlots: config.promptSlots,
      idleTimeoutMs: null,
      host: {
        listen: { port: this.hostPort, addresses: ["127.0.0.1"] },
        computers: localComputers(this.computers),
        searchUrl: "http://127.0.0.1:9/",
        // Routines in UTC, whose days have every hour, so a flow's times are the same any day.
        timeZone: "UTC",
      },
    });
    this.hostPort = Number(this.host.port);
    return `127.0.0.1:${this.hostPort}`;
  }

  /**
   * A protocol client on the agent host, for what the app cannot do yet, such as starting a thread
   * of an agent beside its chat.
   */
  hostClient(): Promise<Client> {
    return Client.connect({ host: "127.0.0.1", port: this.hostPort });
  }

  /** Stops the agent host, as a restart of `just up` does, closing its connections. */
  async stopHost(): Promise<void> {
    await this.host?.close();
  }

  /**
   * How many times the application menu has popped up, counted from the first call; with
   * `close`, it also closes the one open, as Escape in it would.
   */
  async menuPopups(close = false): Promise<number> {
    const count = await this.app?.evaluate(({ Menu }, close) => {
      const menu = Menu.getApplicationMenu();
      const seen = globalThis as unknown as { menuPopups?: number };
      if (seen.menuPopups === undefined) {
        seen.menuPopups = 0;
        menu?.on("menu-will-show", () => {
          seen.menuPopups = (seen.menuPopups ?? 0) + 1;
        });
      }
      if (close) menu?.closePopup();
      return seen.menuPopups;
    }, close);
    if (count === undefined) throw new Error("the app is not running");
    return count;
  }

  /** Chooses the application menu's item `label`, as a click on it does. */
  async chooseMenuItem(label: string): Promise<void> {
    const app = this.app;
    if (app === null) throw new Error("the app is not running");
    await app.evaluate(({ Menu }, label) => {
      const find = (
        items: Electron.MenuItem[],
      ): Electron.MenuItem | undefined =>
        items
          .map((item) =>
            item.label === label ? item : find(item.submenu?.items ?? []),
          )
          .find((item) => item !== undefined);
      const item = find(Menu.getApplicationMenu()?.items ?? []);
      if (item === undefined) throw new Error(`no menu item ${label}`);
      item.click();
    }, label);
  }

  /**
   * Each menu the main process popped up other than the application menu, such as the menu on
   * text (`textMenu` in main.ts), as its items' labels (a separator as ""), from the first call;
   * none of them shows.
   */
  async contextMenus(): Promise<string[][]> {
    const menus = await this.app?.evaluate(({ Menu }) => {
      const seen = globalThis as unknown as { contextMenus?: string[][] };
      if (seen.contextMenus === undefined) {
        const shown: string[][] = [];
        seen.contextMenus = shown;
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function (this: Electron.Menu, options) {
          if (this === Menu.getApplicationMenu())
            return popup.call(this, options);
          shown.push(
            this.items.map((item) =>
              item.type === "separator" ? "" : item.label,
            ),
          );
        };
      }
      return seen.contextMenus;
    });
    if (menus === undefined) throw new Error("the app is not running");
    return menus;
  }

  /**
   * Holds the window's requests of `method` (sends, `turn/start`, unless given) in the main
   * process, before they reach the host, until the returned function lets them go, so a flow can
   * see a message or a request still on its way.
   */
  async holdSends(method = "turn/start"): Promise<() => Promise<void>> {
    const app = this.app;
    if (app === null) throw new Error("the app is not running");
    await app.evaluate(({ ipcMain }, method) => {
      const channel = "host:request";
      const [deliver] = ipcMain.listeners(channel) as ((
        ...args: unknown[]
      ) => void)[];
      if (deliver === undefined) throw new Error("no host:request handler");
      const held: unknown[][] = [];
      const hold = (...args: unknown[]) => {
        // The listener's arguments: the event, the page load, the request's ID and method.
        if (args[3] === method) held.push(args);
        else deliver(...args);
      };
      ipcMain.removeListener(channel, deliver);
      ipcMain.on(channel, hold);
      Object.assign(globalThis, {
        releaseSends() {
          ipcMain.removeListener(channel, hold);
          ipcMain.on(channel, deliver);
          for (const args of held) deliver(...args);
        },
      });
    }, method);
    return async () => {
      await app.evaluate(() =>
        (globalThis as unknown as { releaseSends: () => void }).releaseSends(),
      );
    };
  }

  /**
   * Holds the main process's replies to the window's requests of `methods`, after the host has
   * answered them, until `release` sends them on in order, so a flow can have a reply arrive late
   * or not at all. `held` counts those held so far.
   */
  async holdReplies(methods: string[]): Promise<{
    held: () => Promise<number>;
    release: () => Promise<void>;
  }> {
    const app = this.app;
    if (app === null) throw new Error("the app is not running");
    await app.evaluate(({ BrowserWindow, ipcMain }, methods) => {
      const [window] = BrowserWindow.getAllWindows();
      if (window === undefined) throw new Error("no window");
      // Each request of `methods` by its page load and ID, which its reply names.
      const asked = new Set<string>();
      const record = (_event: unknown, ...args: unknown[]) => {
        const [page, id, method] = args;
        if (methods.includes(method as string)) asked.add(`${page} ${id}`);
      };
      ipcMain.prependListener("host:request", record);
      const contents = window.webContents;
      const send = contents.send.bind(contents);
      const held: unknown[][] = [];
      contents.send = (channel: string, ...args: unknown[]) => {
        const [message] = args as [
          { type: string; page?: string; id?: number },
        ];
        if (
          message.type === "reply" &&
          asked.has(`${message.page} ${message.id}`)
        )
          held.push([channel, ...args]);
        else send(channel, ...args);
      };
      Object.assign(globalThis, {
        heldReplies: held,
        releaseReplies() {
          ipcMain.removeListener("host:request", record);
          contents.send = send;
          for (const [channel, ...args] of held)
            send(channel as string, ...args);
        },
      });
    }, methods);
    return {
      held: () =>
        app.evaluate(
          () =>
            (globalThis as unknown as { heldReplies: unknown[] }).heldReplies
              .length,
        ),
      release: () =>
        app.evaluate(() =>
          (
            globalThis as unknown as { releaseReplies: () => void }
          ).releaseReplies(),
        ),
    };
  }

  /**
   * Holds the host's notifications to the window until the function it resolves sends them on in
   * order, so a flow can have what happened meanwhile reach the window at once, as a catch-up does.
   * With `fromItem`, delivery continues until the first item of that kind starts.
   */
  async holdEvents(fromItem?: Item["type"]): Promise<() => Promise<void>> {
    const app = this.app;
    if (app === null) throw new Error("the app is not running");
    await app.evaluate(({ BrowserWindow }, fromItem) => {
      const [window] = BrowserWindow.getAllWindows();
      if (window === undefined) throw new Error("no window");
      const contents = window.webContents;
      const send = contents.send.bind(contents);
      const held: unknown[][] = [];
      contents.send = (channel: string, ...args: unknown[]) => {
        const [message] = args as [MainMessage];
        if (
          message.type === "event" &&
          (fromItem === undefined ||
            held.length > 0 ||
            (message.event.method === "thread/event" &&
              message.event.params.event.type === "item/started" &&
              message.event.params.event.item.type === fromItem))
        )
          held.push([channel, ...args]);
        else send(channel, ...args);
      };
      Object.assign(globalThis, {
        releaseEvents() {
          contents.send = send;
          for (const [channel, ...args] of held)
            send(channel as string, ...args);
        },
      });
    }, fromItem);
    return () =>
      app.evaluate(() =>
        (
          globalThis as unknown as { releaseEvents: () => void }
        ).releaseEvents(),
      );
  }

  /**
   * Gives the window the host's next two notifications of `method` in the reverse of the order the
   * host sent them, as a host released before it changed that order sends them; the others pass.
   */
  async swapNextEvents(method: string): Promise<void> {
    const app = this.app;
    if (app === null) throw new Error("the app is not running");
    await app.evaluate(({ BrowserWindow }, method) => {
      const [window] = BrowserWindow.getAllWindows();
      if (window === undefined) throw new Error("no window");
      const contents = window.webContents;
      const send = contents.send.bind(contents);
      let first: unknown[] | null = null;
      contents.send = (channel: string, ...args: unknown[]) => {
        const [message] = args as [MainMessage];
        if (message.type !== "event" || message.event.method !== method)
          return send(channel, ...args);
        if (first === null) {
          first = [channel, ...args];
          return;
        }
        contents.send = send;
        send(channel, ...args);
        send(...(first as [string, ...unknown[]]));
      };
    }, method);
  }

  /**
   * Makes one part of the main process act as one from before this build, as one still running
   * after a live reload or an update loaded a newer preload: it answers no build stamp, or its
   * replies name no page load.
   */
  async actAsOlderMain(part: "stamp" | "replies"): Promise<void> {
    await this.app?.evaluate(({ BrowserWindow, ipcMain }, part) => {
      if (part === "stamp") {
        ipcMain.removeHandler("app:build");
        return;
      }
      const [window] = BrowserWindow.getAllWindows();
      if (window === undefined) throw new Error("no window");
      const contents = window.webContents;
      const send = contents.send.bind(contents);
      contents.send = (channel: string, ...args: unknown[]) => {
        const [message] = args as [{ type: string; page?: string }];
        if (message.type === "reply") delete message.page;
        send(channel, ...args);
      };
    }, part);
  }

  /**
   * Holds what the updater tells the window (the `updates` channel) until the returned function
   * sends it on, so a flow can act on what the window showed before, as a click on its way does.
   */
  async holdUpdates(): Promise<() => Promise<void>> {
    const app = this.app;
    if (app === null) throw new Error("the app is not running");
    await app.evaluate(({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows();
      if (window === undefined) throw new Error("no window");
      const contents = window.webContents;
      const send = contents.send.bind(contents);
      const held: unknown[][] = [];
      contents.send = (channel: string, ...args: unknown[]) => {
        if (channel === "updates") held.push(args);
        else send(channel, ...args);
      };
      Object.assign(globalThis, {
        releaseUpdates() {
          contents.send = send;
          for (const args of held) send("updates", ...args);
        },
      });
    });
    return () =>
      app.evaluate(() =>
        (
          globalThis as unknown as { releaseUpdates: () => void }
        ).releaseUpdates(),
      );
  }

  /** Moves and sizes the window, as the member's drag would. */
  async placeWindow(bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<void> {
    await this.app?.evaluate(({ BrowserWindow }, bounds) => {
      BrowserWindow.getAllWindows()[0]?.setBounds(bounds);
    }, bounds);
  }

  /** Has the system say the member has been away from the computer for `seconds`. */
  async away(seconds: number): Promise<void> {
    await this.app?.evaluate(({ powerMonitor }, seconds) => {
      powerMonitor.getSystemIdleTime = () => seconds;
    }, seconds);
  }

  /** Saves the next download at `path` instead of asking where, as the system's dialog would. */
  async answerDownload(path: string): Promise<void> {
    await this.app?.evaluate(({ session }, path) => {
      session.defaultSession.once("will-download", (_event, item) =>
        item.setSavePath(path),
      );
    }, path);
  }

  /**
   * Records each file the app opens in the system's app instead of opening it, as the system
   * would; `opened` lists them.
   */
  async answerOpen(): Promise<void> {
    await this.app?.evaluate(({ shell }) => {
      const opened: string[] = [];
      Object.assign(globalThis, { opened });
      shell.openPath = async (path) => {
        opened.push(path);
        return "";
      };
    });
  }

  /** The files the app opened since `answerOpen`. */
  async opened(): Promise<string[]> {
    return (
      (await this.app?.evaluate(
        () => (globalThis as unknown as { opened: string[] }).opened,
      )) ?? []
    );
  }

  /** Quits the app the hand-off opened again, and waits for its process to end. */
  private async closeReopened(): Promise<void> {
    const reopened = this.reopenedApp;
    const pidFile = join(this.root, "reopened.pid");
    this.reopenedApp = null;
    await reopened?.close();
    if (!existsSync(pidFile)) return;
    const pid = Number(readFileSync(pidFile, "utf8"));
    try {
      process.kill(pid);
    } catch {
      return;
    }
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  }

  /**
   * Ends the flow, passed or failed. A host leaves its agents' commands running when it closes,
   * for the next host to pick up, so the flow's own are stopped after it.
   */
  async dispose(): Promise<void> {
    try {
      await this.quit();
      // First, as it may hold the output pipes of the app it replaced, whose close waits for them.
      await this.closeReopened();
      await Promise.all(this.quitApps.map((app) => app.close()));
      await this.host?.close();
      await this.model.close();
    } finally {
      this.screen?.process.kill();
      await stopTasks(this.computers);
      rmSync(this.root, { recursive: true, force: true });
    }
  }
}

/** A free port on the loopback address, as for Chromium's debugging port. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * A virtual screen of its own (Xvfb, on a free display number it reports on fd 3). The flows run
 * side by side, and on one shared screen the window of a flow that starts takes the input focus:
 * the window already there loses its pointer capture mid-drag, the row under its pointer and its
 * open menu.
 */
async function startScreen(): Promise<{
  process: ChildProcess;
  display: string;
}> {
  const screen = spawn(
    "Xvfb",
    ["-displayfd", "3", "-screen", "0", "1440x900x24"],
    { stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  await once(screen, "spawn");
  const [number] = await once(screen.stdio[3] as Readable, "data");
  return { process: screen, display: `:${String(number).trim()}` };
}

export const test = base.extend<{ profile: Profile }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern
  profile: async ({}, use, testInfo) => {
    const profile = new Profile(
      await startModelServer(),
      process.env.CI ? testInfo.outputDir : null,
    );
    await use(profile);
    await profile.dispose();
  },
});

export { expect };

/** An icon on its own must be visible even before the spinner starts moving. */
export async function expectBusyIcon(control: Locator): Promise<void> {
  const visible = await control.evaluate((element) => {
    const icon = element.querySelector("svg");
    if (!icon) return false;
    for (const animation of icon.getAnimations()) {
      animation.pause();
      animation.currentTime = 0;
    }
    return icon.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    });
  });
  // Let the flow release the waiting operation even when the icon was blank.
  expect.soft(visible, "busy icon visible from the first frame").toBe(true);
}

/** The parts of the window the flows use, found by role and accessible name. */
export function parts(window: Page) {
  // The chat is the window's main part; a thread opens beside it, in the pane.
  const chat = window.getByRole("main");
  const transcript = chat.getByRole("region", { name: "Conversation" });
  const pane = window.getByRole("complementary", { name: "Thread" });
  return {
    sidebar: window.getByRole("navigation", { name: "Agents" }),
    chat,
    title: chat.getByRole("heading", { level: 1 }),
    transcript,
    /** One heading per user message in the open chat. */
    userMessages: transcript.getByRole("heading", { name: "You", exact: true }),
    editor: editorIn(chat),
    send: chat.getByRole("button", { name: "Send", exact: true }),
    stop: chat.getByRole("button", { name: "Stop reply", exact: true }),
    pane,
    paneTranscript: pane.getByRole("region", { name: "Thread replies" }),
    paneEditor: editorIn(pane),
  };
}

/** The message box of the chat or the thread pane `root`: the `/` picker's combobox in an agent's chat. */
function editorIn(root: Locator): Locator {
  return root
    .getByRole("textbox", { name: "Message" })
    .or(root.getByRole("combobox", { name: "Message" }));
}

/**
 * Waits until the window's link to the agent host is ready, with a host process other than
 * `previous` when given (the link stays Ready through a short loss, so only the process tells a
 * host restart has reached the window); resolves that process's ID. Nothing on screen says so, as
 * in Slack: Connected shows only in Settings › Agent host, and the banner only while the
 * host is lost.
 */
export async function connected(
  window: Page,
  previous?: string,
): Promise<string> {
  return window.evaluate(
    (before) =>
      new Promise<string>((resolve) => {
        const { host } = globalThis as unknown as { host: RunnerBridge };
        // The main process answers with the current state, so `stop` is set by then.
        const stop = host.onConnection((connection) => {
          if (connection.state !== "ready") return;
          if (connection.runner.processId === before) return;
          stop();
          resolve(connection.runner.processId);
        });
      }),
    previous,
  );
}

/**
 * Waits until every reply and event the host has sent the window so far has reached it, and what
 * they set has run: a reply's next frame, and a closed dialog's focus. The window's own request
 * goes after them, its reply on the same channel, in order.
 */
export async function caughtUp(window: Page): Promise<void> {
  await window.evaluate(async () => {
    const { host } = globalThis as unknown as { host: RunnerBridge };
    await host.request("agent/list", {});
    await new Promise((resolve) => setTimeout(resolve));
    await new Promise(requestAnimationFrame);
  });
}

/**
 * Sends `text` to the conversation `threadId` through `client`, as another app would; resolves the
 * ID of the message's item once its turn has ended.
 */
export async function sendFrom(
  client: Client,
  threadId: string,
  text: string,
): Promise<string> {
  const { turnId } = await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    text,
  });
  // The start already carried the message. Taking a fresh snapshot after each send would
  // read the whole chat again for every turn a flow sets up.
  await client.turnCompleted(turnId);
  const started = client.events.findLast(
    ({ event }) => event.type === "turn/started" && event.turn.id === turnId,
  )?.event;
  const sent = started?.type === "turn/started" && started.turn.items[0];
  if (!sent) throw new Error("no message");
  return sent.id;
}

/**
 * Starts a thread of `agent` on the item `itemId` of its chat through `client`, as another app
 * would; resolves the thread's ID.
 */
export async function threadFrom(
  client: Client,
  agent: { id: string; chatId: string },
  itemId: string,
  text: string,
): Promise<string> {
  const { threadId } = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId: agent.id,
    text,
    parent: { threadId: agent.chatId, itemId },
  });
  return threadId;
}

/** The row of the agent `name` in the list of agents; its first button opens the agent's chat. */
export function agentRow(window: Page, name: string): Locator {
  return window
    .getByRole("navigation", { name: "Agents" })
    .getByRole("listitem")
    .filter({ hasText: name });
}

/** Point once the row takes the pointer, even if reaching it first scrolled the view. */
export async function toolbarOf(row: Locator): Promise<Locator> {
  const toolbar = row.getByRole("group", { name: "Message actions" });
  await row.scrollIntoViewIfNeeded();
  await settled(parts(row.page()).transcript);
  await row.page().mouse.move(0, 0);
  await row.hover();
  await expect(toolbar).toHaveCSS("opacity", "1");
  return toolbar;
}

/**
 * Starts recording what the window shows that would tell the user the connection was lost: a
 * connection state other than Connected, the connection banner (which has the words of every such
 * state), a recovery notice, a chat loading again, or a send not going out or not confirmed. Resolves a function that lists every such text
 * seen since.
 */
export async function watchForFlashes(
  window: Page,
): Promise<() => Promise<string[]>> {
  await window.evaluate((pattern) => {
    const seen: string[] = [];
    const check = () => {
      // biome-ignore lint/performance/useDomNodeTextContent: only what is shown counts
      const text = document.body.innerText;
      const flash = text.match(new RegExp(pattern))?.[0];
      if (flash) seen.push(flash);
    };
    new MutationObserver(check).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    Object.assign(globalThis, { flashes: seen });
  }, flashes);
  return () =>
    window.evaluate(
      () => (globalThis as unknown as { flashes: string[] }).flashes,
    );
}

const flashes = [
  "Starting…",
  "Connecting…",
  "Reconnecting",
  "Connection lost",
  "unavailable",
  "Loading chat…",
  "Updating chat…",
  "Confirming send…",
  "not confirmed",
  "Message not sent",
  "Disconnected",
].join("|");

/** Adds `files` through Add files, the system's picker. */
export async function pick(
  window: Page,
  files: { name: string; mimeType: string; buffer: Buffer }[],
): Promise<void> {
  const chooser = window.waitForEvent("filechooser");
  await window.getByRole("button", { name: "Add files" }).click();
  await (await chooser).setFiles(files);
}

/** A tooltip gets the first Escape even when its button also opens a menu. */
export async function dismissTooltip(window: Page, name: string) {
  const tooltip = window.getByRole("tooltip", { name });
  await expect(tooltip).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
}

/** Send Escape as soon as the dialog takes focus. A round trip through Playwright
 * misses the moment when the previous dialog can still take the key. */
export async function pressEscapeOnOpen(
  opener: Locator,
  dialog: string,
  open = () => opener.click(),
): Promise<void> {
  await opener.focus();
  const result = await opener.evaluateHandle(() => {
    const focus = Promise.withResolvers<FocusEvent>();
    document.addEventListener("focusin", focus.resolve, { once: true });
    const name = focus.promise.then(({ target }) => {
      if (!(target instanceof Element) || target !== document.activeElement)
        return;
      const panel = target.closest('[role="dialog"]');
      const id = panel?.getAttribute("aria-labelledby");
      const title = id
        ? document.getElementById(id)?.textContent
        : panel?.getAttribute("aria-label");
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      return title;
    });
    return { name };
  });
  await open();
  expect(await result.evaluate(({ name }) => name)).toBe(dialog);
  await result.dispose();
}

/** Gives `target` files as a paste or a drop from another app would, by the DOM event `type`. */
export async function deliver(
  target: Locator,
  type: "paste" | "drop",
  files: { name: string; mimeType: string; bytes: number[] }[],
) {
  await target.evaluate(
    (element, { type, files }) => {
      const data = new DataTransfer();
      for (const file of files)
        data.items.add(
          new File([new Uint8Array(file.bytes)], file.name, {
            type: file.mimeType,
          }),
        );
      const init = { bubbles: true, cancelable: true };
      if (type === "paste")
        element.dispatchEvent(
          new ClipboardEvent("paste", { ...init, clipboardData: data }),
        );
      else {
        element.dispatchEvent(
          new DragEvent("dragover", { ...init, dataTransfer: data }),
        );
        element.dispatchEvent(
          new DragEvent("drop", { ...init, dataTransfer: data }),
        );
      }
    },
    { type, files },
  );
}

/**
 * The scroll position of `view`, a transcript, once it has held for a few frames and its rows take
 * the pointer again: the virtualized list turns their pointer events off while the view scrolls,
 * until 150 ms after the last scroll, so a hover or click there goes to the content beneath, and
 * Playwright's retries scroll again. The rows mark the one pointed at only as the pointer moves, so
 * a hover made while the view still moves is lost.
 */
export function settled(view: Locator): Promise<number> {
  return view.evaluate(
    (element) =>
      new Promise<number>((resolve, reject) => {
        let last = element.scrollTop;
        let held = 0;
        const start = performance.now();
        const step = () => {
          held = element.scrollTop === last ? held + 1 : 0;
          last = element.scrollTop;
          const pointer = getComputedStyle(
            element.querySelector("[data-row]") ?? element,
          ).pointerEvents;
          if (held >= 5 && pointer !== "none") return resolve(last);
          // Ten seconds, as an expectation waits, so a view that never holds fails saying so.
          if (performance.now() - start > 10_000)
            return reject(
              new Error(
                `the view did not settle: held ${held} frames at ${last}, rows' pointer events ${pointer}`,
              ),
            );
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}
