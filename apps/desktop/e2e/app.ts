// What every flow needs: the built app launched on a profile of its own, and the agent host it uses.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  test as base,
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { config, configuredModels } from "../../runner/src/config.ts";
import type { ConfiguredModel } from "../../runner/src/counting.ts";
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
import type { RunnerBridge } from "../src/preload/bridge.ts";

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
  constructor(model: ModelServer) {
    this.model = model;
  }
  private host: Runner | null = null;
  /** The host's port, which a restarted host listens on again. */
  private hostPort = 0;
  private app: ElectronApplication | null = null;
  /** On Linux, the profile's own virtual screen (`startScreen`), started at the first launch. */
  private screen: { process: ChildProcess; display: string } | null = null;
  /** Apps that have quit, closed for Playwright at the end (dispose). */
  private quitApps: ElectronApplication[] = [];
  readonly root = mkdtempSync(join(tmpdir(), "yourterms-e2e-"));
  /** The host's agents' computers: one folder per agent, named by its ID (local-computers.ts). */
  readonly computers = join(this.root, "computers");

  /**
   * Starts the app on the agent host `host` (from `startHost`) and waits for it to be Connected;
   * with null, the app starts with no address, on its first screen. From now on the model sends
   * its whole reply at once, or `msPerWord` a word for a flow that must act while the reply still
   * streams.
   */
  async launch({
    msPerWord = 0,
    host,
  }: {
    msPerWord?: number;
    host: string | null;
  }): Promise<Page> {
    this.model.msPerWord = msPerWord;
    if (process.platform === "linux") this.screen ??= await startScreen();
    this.app = await electron.launch({
      executablePath: electronPath,
      args: [
        `--user-data-dir=${join(this.root, "app")}`,
        ...(host === null ? [] : [`--host=${host}`]),
        appFolder,
      ],
      env: {
        ...process.env,
        // Chromium's own caches and settings, on Linux.
        XDG_CONFIG_HOME: join(this.root, "config"),
        XDG_CACHE_HOME: join(this.root, "cache"),
        ...(this.screen && { DISPLAY: this.screen.display }),
      },
    });
    const window = await this.app.firstWindow();
    if (host !== null) await connected(window);
    return window;
  }

  /**
   * Quits the app as Quit in its menu does (closing the last window does not quit on macOS). It
   * waits for the app's process to exit rather than calling `close()`.
   */
  async quit(): Promise<void> {
    const app = this.app;
    if (app === null) return;
    this.app = null;
    const exited = new Promise((resolve) =>
      app.process().once("exit", resolve),
    );
    await app.evaluate(({ app }) => app.quit());
    await exited;
    this.quitApps.push(app);
  }

  /**
   * Starts an agent host in the test's own process, as `just up` would on this profile: its
   * computers are plain processes in `computers`, its model is the profile's `model`, and its web
   * search goes nowhere. Resolves the address to launch the app with. After `stopHost` it starts
   * the same host again, on the same port, as a restart does. `budget` gives every model a
   * smaller window, as a developer sets one by hand to see chats compact.
   */
  async startHost(
    budget?: Pick<ConfiguredModel, "contextWindow" | "maxTokens">,
  ): Promise<string> {
    const models = configuredModels({
      [config.baseURLVariable]: this.model.url,
      [config.endpoints.proxy.apiKeyVariable]: "e2e",
    });
    this.host = await startRunner({
      home: join(this.root, "host"),
      models: {
        ...models,
        list: models.list.map((model) => ({ ...model, ...budget })),
      },
      promptSlots: config.promptSlots,
      idleTimeoutMs: null,
      host: {
        listen: { port: this.hostPort, addresses: ["127.0.0.1"] },
        computers: localComputers(this.computers),
        searchUrl: "http://127.0.0.1:9/",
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
   * The application menu's item `label`: with `click`, chosen as a click on it chooses it.
   * Resolves whether it is ticked and enabled then.
   */
  async menuItem(
    label: string,
    click = false,
  ): Promise<{ checked: boolean; enabled: boolean }> {
    const state = await this.app?.evaluate(
      ({ Menu }, [label, click]) => {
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
        if (click) item.click();
        return { checked: item.checked, enabled: item.enabled };
      },
      [label, click] as const,
    );
    if (state === undefined) throw new Error("the app is not running");
    return state;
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

  /** Opens a second window, which takes the input focus as another app's window does. */
  async takeFocus(): Promise<void> {
    await this.app?.evaluate(({ BrowserWindow }) => {
      new BrowserWindow({ width: 320, height: 240 });
    });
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

  /**
   * Makes `folder` the system's Downloads folder and records each file the app shows in its folder
   * instead of showing it, as the system would; `opened` lists them too.
   */
  async answerShow(folder: string): Promise<void> {
    await this.app?.evaluate(({ app, shell }, folder) => {
      app.setPath("downloads", folder);
      const opened: string[] = [];
      Object.assign(globalThis, { opened });
      shell.showItemInFolder = (path) => {
        opened.push(path);
      };
    }, folder);
  }

  /** The files the app opened since `answerOpen`, or showed since `answerShow`. */
  async opened(): Promise<string[]> {
    return (
      (await this.app?.evaluate(
        () => (globalThis as unknown as { opened: string[] }).opened,
      )) ?? []
    );
  }

  /**
   * Ends the flow, passed or failed. A host leaves its agents' commands running when it closes,
   * for the next host to pick up, so the flow's own are stopped after it.
   */
  async dispose(): Promise<void> {
    try {
      await this.quit();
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
  profile: async ({}, use) => {
    const profile = new Profile(await startModelServer());
    await use(profile);
    await profile.dispose();
  },
});

export { expect };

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
    stop: chat.getByRole("button", { name: "Stop", exact: true }),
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
 * The text of each word the chat's search marks, the current one's or the others': in the chat
 * (`find`) or in the thread pane beside it (`find-pane`).
 */
export function marked(
  window: Page,
  which: "find" | "find-current" | "find-pane" | "find-pane-current",
): Promise<string[]> {
  return window.evaluate(
    (name) => [...(CSS.highlights.get(name) ?? [])].map(String),
    which,
  );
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

/** The host process the window's link is Ready with now, or null while it is not Ready. */
export function hostProcess(window: Page): Promise<string | null> {
  return window.evaluate(
    () =>
      new Promise<string | null>((resolve) => {
        const { host } = globalThis as unknown as { host: RunnerBridge };
        const stop = host.onConnection((connection) => {
          stop();
          resolve(
            connection.state === "ready" ? connection.runner.processId : null,
          );
        });
      }),
  );
}

/** The host's first agent, as `agent/list` lists it: the one the host created when it started with none. */
export async function firstAgent(client: Client) {
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("no first agent");
  return agent;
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
  const [sent] = (await client.endedTurn(turnId)).items;
  if (sent === undefined) throw new Error("no message");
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
    projectId: null,
    agentId: agent.id,
    text,
    parent: { threadId: agent.chatId, itemId },
  });
  return threadId;
}

/** A request the agent host sent the stand-in model (`profile.model.requests`), in the Chat Completions format. */
export type ModelRequest = {
  model: string;
  prompt_cache_key?: string;
  messages: { role: string; content: unknown }[];
};

/** The pale amber a jump washes the row it lands on in, at its peak or held whole with reduced motion. */
export const arrival = "rgba(230, 181, 93, 0.2)";

/** The row of the agent `name` in the list of agents; its first button opens the agent's chat. */
export function agentRow(window: Page, name: string): Locator {
  return window
    .getByRole("navigation", { name: "Agents" })
    .getByRole("listitem")
    .filter({ hasText: name });
}

/** Creates the agent `name` from New agent, whose chat then opens with its message box focused. */
export async function createAgent(window: Page, name: string): Promise<void> {
  await parts(window)
    .sidebar.getByRole("button", { name: "New agent" })
    .click();
  await window.getByRole("textbox", { name: "Name" }).fill(name);
  await window.getByRole("button", { name: "Create agent" }).click();
  await expect(parts(window).title).toHaveText(name);
  // Its chat's message box takes focus, as Slack opens a new channel.
  await expect(parts(window).editor).toBeFocused();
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

/** The last sentence of the test model's reply (apps/runner/src/fixtures/model-server.ts). */
const replyEnd = "That is the whole reply.";

/** Adds `files` through Add files, the system's picker. */
export async function pick(
  window: Page,
  files: { name: string; mimeType: string; buffer: Buffer }[],
): Promise<void> {
  const chooser = window.waitForEvent("filechooser");
  await window.getByRole("button", { name: "Add files" }).click();
  await (await chooser).setFiles(files);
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

/** Waits until the open chat's last turn has completed with the whole reply. */
export async function expectReplyComplete(window: Page): Promise<void> {
  const { transcript, send } = parts(window);
  await expect(transcript).toContainText(replyEnd);
  await expect(send).toBeVisible();
  await expect(
    window.getByRole("status").filter({ hasText: "Reply complete" }),
  ).toBeAttached();
}

/** `target` has focus and shows it (see showsFocus). */
export async function expectFocusVisible(target: Locator): Promise<void> {
  await expect(target).toBeFocused();
  expect(await target.evaluate(showsFocus)).toBe(true);
}

/** Presses Tab until `target` has focus, checking that each control on the way shows it. */
export async function tabTo(window: Page, target: Locator): Promise<void> {
  const focused = window.locator(":focus");
  for (let step = 0; step < 20; step++) {
    await window.keyboard.press("Tab");
    expect(
      await focused.evaluate(showsFocus),
      `focus visible after ${step + 1} × Tab: ${await focused.evaluate((e) => e.outerHTML.slice(0, 200))}`,
    ).toBe(true);
    if (await target.evaluate((element) => element === document.activeElement))
      return;
  }
  throw new Error(`Tab did not reach ${target}`);
}

// Runs in the window. A text field shows focus with its caret and a menu item with its highlighted
// background, as menus do; any other control needs the outline or ring the app draws on
// :focus-visible.
function showsFocus(element: Element): boolean {
  if (!element.matches(":focus-visible")) return false;
  if (element.matches("input, textarea")) return true;
  const style = getComputedStyle(element);
  if (element.matches("[role=menuitem]"))
    return style.backgroundColor !== "rgba(0, 0, 0, 0)";
  return style.outlineStyle !== "none" || style.boxShadow !== "none";
}
