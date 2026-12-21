import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import buildStamp from "virtual:build-stamp";
import {
  app,
  autoUpdater,
  BrowserWindow,
  type ContextMenuParams,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  net,
  powerMonitor,
  type Rectangle,
  screen,
  session,
  shell,
  type WebContents,
} from "electron";
import {
  type MainMessage,
  type MenuCommand,
  opensAsProgram,
  type RunnerReply,
} from "../preload/bridge.ts";
import { copyName, inFolder, saveCopy } from "./files.ts";
import {
  formatHostAddress,
  type HostAddress,
  initialHostAddress,
  parseHostAddress,
  saveHostAddress,
} from "./host.ts";
import { isWebLink } from "./links.ts";
import {
  bundleOf,
  type MacSupport,
  mac,
  macSupport,
  signatureOf,
} from "./mac-update.ts";
import { mcpSignIn } from "./mcp-sign-in.ts";
import { createRunnerLink } from "./runner-link.ts";
import { isRelease } from "./update-core.ts";
import { updateStandIn } from "./update-stand-in.ts";
import { type BuiltIn, createUpdater, RELEASES, windows } from "./updates.ts";
import { fitInto } from "./window-place.ts";

// Set by Forge's Vite plugin: the dev server URL under `electron-forge start`, undefined when packaged.
declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;
/** Set by vite.node.config.ts: `<branch> @ <commit>` in a debug build (`just desktop-debug`), else null. */
declare const YOURTERMS_DEBUG_BUILD: string | null;

/**
 * The switch with which Squirrel's install, update or uninstall runs this version once on Windows
 * and waits for it (docs/releasing.md#the-windows-app), or null for any other start. That run makes
 * or removes the Start menu and desktop shortcuts, as Electron Forge's electron-squirrel-startup
 * does, gives the uninstall entry the app's icon, and quits: it opens no window, takes no profile,
 * connects to no host and writes no update record, so a running app is left alone.
 */
const squirrelEvent =
  process.platform === "win32" &&
  /^--squirrel-(install|updated|uninstall|obsolete)$/.test(
    process.argv[1] ?? "",
  )
    ? process.argv[1]
    : null;
if (squirrelEvent === "--squirrel-obsolete") app.exit();
else if (squirrelEvent) {
  const root = path.resolve(path.dirname(process.execPath), "..");
  const exe = path.basename(process.execPath);
  const runs =
    squirrelEvent === "--squirrel-uninstall"
      ? [[path.join(root, "Update.exe"), `--removeShortcut=${exe}`]]
      : [
          [path.join(root, "Update.exe"), `--createShortcut=${exe}`],
          [
            "reg",
            "add",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\YourTerms",
            "/v",
            "DisplayIcon",
            "/d",
            path.join(root, exe),
            "/f",
          ],
        ];
  let left = runs.length;
  for (const [program, ...args] of runs)
    spawn(program as string, args, { detached: true }).on("close", () => {
      if (--left === 0) app.exit();
    });
}

// A debug build keeps its user data beside a release's, under its own name, unless a
// --user-data-dir says where.
if (
  YOURTERMS_DEBUG_BUILD !== null &&
  !app.commandLine.hasSwitch("user-data-dir")
) {
  app.setPath("userData", path.join(app.getPath("appData"), "YourTerms Debug"));
}

/** The agent host the agents view uses; see host.ts. */
let hostAddress: HostAddress | null = null;

/** The app's own page: the development server's, or the bundled index.html when packaged. */
const appPage = MAIN_WINDOW_VITE_DEV_SERVER_URL
  ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).href
  : pathToFileURL(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
    ).href;

function isAppPage(url: string | undefined): boolean {
  const page = url === undefined ? null : URL.parse(url);
  if (!page) return false;
  page.search = "";
  page.hash = "";
  return page.href === appPage;
}

// Every renderer runs in Chromium's sandbox, whatever a window asks for.
app.enableSandbox();

/**
 * Whether this app updates itself (updates.ts): a release on Windows, installed by its Setup, or on
 * macOS, signed with a certificate and where it can replace itself, else why not (mac-update.ts); a
 * checkout's version is 0.0.0, which no release carries.
 */
function updatesSupport(): boolean | Exclude<MacSupport, true> {
  if (!isRelease(app.getVersion())) return false;
  if (process.platform === "win32") return true;
  if (process.platform !== "darwin") return false;
  const bundle = bundleOf(process.execPath);
  return macSupport(bundle, app.getPath("home"), signatureOf(bundle));
}
const updatesSupported = updatesSupport();

// An installed release runs once per profile, as Slack's does: starting it again brings the open
// window forward. So one process owns the profile, and with it the updater's download folder.
if (
  !squirrelEvent &&
  updatesSupported === true &&
  !app.requestSingleInstanceLock()
)
  app.exit();
// The taskbar groups the window with the shortcuts Squirrel made, which carry this id.
if (updatesSupported === true && process.platform === "win32")
  app.setAppUserModelId("com.squirrel.YourTerms.YourTerms");
app.on("second-instance", () => {
  const [window] = BrowserWindow.getAllWindows();
  if (window?.isMinimized()) window.restore();
  window?.focus();
});

// The window shows only the app's own page: no new windows, no navigation away and no embedded
// web views. A link from a reply opens in the system browser, if it is http or https.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (isWebLink(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  // The page may reload itself. The development server reloads it on start (Vite hands Forge's
  // reload after the preload build to the first page that connects); refusing that reload
  // mid-load stopped the page before its scripts ran, leaving a blank window.
  contents.on("will-navigate", (event) => {
    if (!isAppPage(event.url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
});

/** The one browser permission: the app's own page may write to the clipboard (the copy buttons). */
function permitted(permission: string, url: string | undefined): boolean {
  return permission === "clipboard-sanitized-write" && isAppPage(url);
}

/** Where the window was when it last closed, so it opens there again, as after an update. */
const windowFile = () => path.join(app.getPath("userData"), "window.json");

/**
 * The window's last place and size, fitted into the work area of the display nearest it
 * (window-place.ts), and whether it was maximized; null when none was saved or the file is not
 * ours.
 */
function savedWindow(): { bounds: Rectangle; maximized: boolean } | null {
  let saved: { bounds?: Partial<Rectangle>; maximized?: unknown };
  try {
    saved = JSON.parse(readFileSync(windowFile(), "utf8"));
  } catch {
    return null;
  }
  const { x, y, width, height } = saved?.bounds ?? {};
  if (![x, y, width, height].every(Number.isSafeInteger)) return null;
  const bounds = { x, y, width, height } as Rectangle;
  const area = screen.getDisplayMatching(bounds).workArea;
  return { bounds: fitInto(bounds, area), maximized: saved.maximized === true };
}

function createWindow(): void {
  // 1280 px holds the layout's rail, conversation and docked panel (248 + 440 + 360 px) with room
  // to spare. The first window opens centred on the primary screen, shrunk to fit a smaller one;
  // later ones where the last one closed, as Slack's does.
  const area = screen.getPrimaryDisplay().workAreaSize;
  const saved = savedWindow();
  const window = new BrowserWindow({
    width: Math.min(1280, area.width),
    height: Math.min(820, area.height),
    ...saved?.bounds,
    // Below 760 px the chats move into a drawer; at 480 px the conversation and composer still
    // fit with their labels whole.
    minWidth: 480,
    minHeight: 480,
    show: false,
    // The app draws its own 40 px top bar with the menu button, in place of Electron's menu bar,
    // which appeared on Alt and shifted the layout: the system keeps only its window controls,
    // drawn over the bar's trailing end on Windows and Linux, and the traffic lights on macOS,
    // where the menu bar stays the system's.
    titleBarStyle: "hidden",
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarOverlay: titleBarColors() }),
    // Matches the top bar's ground, so the first frame does not flash.
    backgroundColor: titleBarColors().color,
    // The window's icon in the title bar, taskbar and window switcher; macOS takes it from the app.
    ...(!isMac && {
      icon: path.join(
        iconFolder,
        process.platform === "win32" ? "icon.ico" : "png/256.png",
      ),
    }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools,
    },
  });
  window.once("ready-to-show", () => {
    if (saved?.maximized) window.maximize();
    window.show();
  });
  window.on("close", () => {
    const state = {
      bounds: window.getNormalBounds(),
      maximized: window.isMaximized(),
    };
    try {
      writeFileSync(windowFile(), JSON.stringify(state));
    } catch (error) {
      console.error("could not save the window's place", error);
    }
  });
  // Right-click where the window opens no menu of its own: text's.
  window.webContents.on("context-menu", (_event, params) => {
    const items = textMenu(window.webContents, params);
    if (items.length > 0) Menu.buildFromTemplate(items).popup({ window });
  });
  if (!isMac) {
    // The application menu stays set for its accelerators, but opens only from the menu button.
    window.setMenuBarVisibility(false);
    const recolor = () => window.setTitleBarOverlay(titleBarColors());
    nativeTheme.on("updated", recolor);
    window.once("closed", () => nativeTheme.off("updated", recolor));
  }
  if (YOURTERMS_DEBUG_BUILD !== null) {
    // A debug build's title says what it is, which host it uses and what it was built from.
    window.on("page-title-updated", (event) => event.preventDefault());
    window.setTitle(debugTitle());
  }

  void window.loadURL(appPage);
}

function debugTitle(): string {
  const host = hostAddress ? formatHostAddress(hostAddress) : "no host";
  return `YourTerms Debug · ${host} · ${YOURTERMS_DEBUG_BUILD}`;
}

const isMac = process.platform === "darwin";

/** DevTools in the workspace build and a debug build; a release has none. */
const devTools = !app.isPackaged || YOURTERMS_DEBUG_BUILD !== null;

/** The app icon's files (apps/desktop/icon), which a packaged app carries in its resources. */
const iconFolder = app.isPackaged
  ? process.resourcesPath
  : path.join(app.getAppPath(), "icon");

/**
 * The window controls' ground and symbols: the top bar's `surface-2` and `fg-2` of the theme in
 * use (theme.css); Linux works out its own symbol colour.
 */
function titleBarColors() {
  return nativeTheme.shouldUseDarkColors
    ? { height: 40, color: "#2a2a27", symbolColor: "#b9b9b1" }
    : { height: 40, color: "#e9e9e5", symbolColor: "#474742" };
}

/**
 * The menu right-click opens on text, as desktop users expect from apps such as VS Code; Electron
 * gives none: in a field, its spelling suggestions (the message box spellchecks), then Cut, Copy,
 * Paste and Select all; on text selected elsewhere, Copy. The window opens its objects' own menus
 * itself (`ContextMenuOn`), and Chromium asks here only where none did.
 */
function textMenu(
  contents: WebContents,
  params: ContextMenuParams,
): MenuItemConstructorOptions[] {
  const { editFlags } = params;
  if (params.isEditable)
    return [
      ...params.dictionarySuggestions.map((word) => ({
        label: word,
        click: () => contents.replaceMisspelling(word),
      })),
      ...(params.dictionarySuggestions.length > 0
        ? [{ type: "separator" } as const]
        : []),
      { role: "cut", label: "Cut", enabled: editFlags.canCut },
      { role: "copy", label: "Copy", enabled: editFlags.canCopy },
      { role: "paste", label: "Paste", enabled: editFlags.canPaste },
      { type: "separator" },
      {
        role: "selectAll",
        label: "Select all",
        enabled: editFlags.canSelectAll,
      },
    ];
  return params.selectionText.trim() === ""
    ? []
    : [{ role: "copy", label: "Copy", enabled: editFlags.canCopy }];
}

/** A built-in item's label in sentence case on Windows and Linux; macOS keeps its system labels. */
const sentence = (label: string) => (isMac ? {} : { label });

// The application menu, which the top bar's menu button pops up on Windows and Linux, as
// Slack's ☰ does, and macOS shows in its menu bar. The commands the window carries out reach it
// as a `menu` message; their shortcuts are the window's own (`isShortcut` in Shell.tsx), so the
// menu shows them without registering them. On Windows and Linux every label is in sentence case,
// Electron's built-in items given ours. It stays Electron's native menu: it is the least used,
// and one drawn in the window would be a second menu bar to build and keep.
function setMenu(): void {
  const send = (command: MenuCommand) => () => {
    for (const window of BrowserWindow.getAllWindows())
      window.webContents.send("menu", command);
  };
  const settings: MenuItemConstructorOptions = {
    id: "settings",
    label: "Settings…",
    accelerator: "CmdOrCtrl+,",
    registerAccelerator: false,
    click: send("settings"),
  };
  // On macOS, Settings sits in the app menu after About, where Mac users look for it (Apple's
  // Human Interface Guidelines, "The menu bar"); elsewhere it ends the File menu.
  const appMenu: MenuItemConstructorOptions = {
    role: "appMenu",
    submenu: [
      { role: "about" },
      { type: "separator" },
      settings,
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  };
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [appMenu] : []),
    {
      label: "&File",
      submenu: [
        {
          id: "newMessage",
          label: "New message",
          accelerator: "CmdOrCtrl+N",
          registerAccelerator: false,
          click: send("newMessage"),
        },
        { id: "newAgent", label: "New agent…", click: send("newAgent") },
        ...(isMac
          ? []
          : [
              { type: "separator" } as const,
              settings,
              { type: "separator" } as const,
              { role: "quit" } as const,
            ]),
      ],
    },
    isMac
      ? { role: "editMenu" }
      : {
          label: "&Edit",
          submenu: [
            { role: "undo" },
            { role: "redo" },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "delete" },
            { type: "separator" },
            { role: "selectAll", label: "Select all" },
          ],
        },
    {
      label: "&View",
      submenu: [
        {
          id: "listCollapsed",
          label: "Collapse agents list",
          type: "checkbox",
          click: send("toggleList"),
        },
        { type: "separator" },
        { role: "resetZoom", ...sentence("Actual size") },
        { role: "zoomIn", ...sentence("Zoom in") },
        { role: "zoomOut", ...sentence("Zoom out") },
        { type: "separator" },
        { role: "togglefullscreen", ...sentence("Toggle full screen") },
        { type: "separator" },
        { role: "reload" },
        ...(devTools
          ? [
              {
                role: "toggleDevTools",
                ...sentence("Toggle developer tools"),
              } as const,
            ]
          : []),
      ],
    },
    ...(isMac ? [{ role: "windowMenu" } as const] : []),
    {
      role: "help",
      submenu: [{ role: "about", ...sentence("About YourTerms") }],
    },
  ];
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);

  // The menu button asks for the menu at its bottom-leading corner, in the page's CSS px; it
  // resolves once the menu closes, so the button can take focus back.
  ipcMain.handle("menu:open", (event, x: unknown, y: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || typeof x !== "number" || typeof y !== "number") return;
    const zoom = event.sender.getZoomFactor();
    return new Promise<void>((resolve) =>
      menu.popup({
        window,
        x: Math.round(x * zoom),
        y: Math.round(y * zoom),
        callback: () => resolve(),
      }),
    );
  });
  // The items whose commands the window carries out: each as the window last set it, and while
  // the window has suspended them (its file viewer is open, so nothing may change behind it), all
  // disabled, then put back as set.
  const commands = ["newMessage", "newAgent", "settings", "listCollapsed"];
  const wanted = new Map<string, boolean>(commands.map((id) => [id, true]));
  let suspended = false;
  const apply = () => {
    for (const id of commands) {
      const item = menu.getMenuItemById(id);
      if (item) item.enabled = !suspended && wanted.get(id) !== false;
    }
  };
  ipcMain.on("menu:item", (_event, id: unknown, state: unknown) => {
    if (id !== "listCollapsed" && id !== "newAgent") return;
    const item = menu.getMenuItemById(id);
    if (!item || typeof state !== "object" || state === null) return;
    const { enabled, checked } = state as Record<string, unknown>;
    wanted.set(id, enabled === true);
    if (typeof checked === "boolean") item.checked = checked;
    apply();
  });
  ipcMain.on("menu:suspend", (_event, on: unknown) => {
    suspended = on === true;
    apply();
  });
}

// The main process owns the connection to the agent host and relays between it and every window,
// over the bridge in src/preload/preload.ts, on the `host` IPC channels; the window never sees a
// socket.
function linkHost(): void {
  hostAddress = initialHostAddress();
  const broadcast = (message: MainMessage) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("host", message);
    }
  };
  const link = createRunnerLink({
    appVersion: app.getVersion(),
    endpoint: () => hostAddress,
    onConnection: (connection) => broadcast({ type: "connection", connection }),
    onEvent: (event) => broadcast({ type: "event", event }),
  });

  // The page load each window shows. A request from another means the one before has gone (the
  // window reloaded), so the link forgets that page's requests, as it does a closed window's.
  const pages = new Map<WebContents, string>();
  ipcMain.on(
    "host:request",
    (event, page: unknown, id: unknown, method: unknown, params: unknown) => {
      if (typeof page !== "string" || typeof id !== "number") return;
      const sender = event.sender;
      const before = pages.get(sender);
      if (before === undefined)
        sender.once("destroyed", () => {
          link.forget(pages.get(sender) ?? page);
          pages.delete(sender);
        });
      else if (before !== page) link.forget(before);
      pages.set(sender, page);
      const answer = (message: MainMessage) => {
        if (!sender.isDestroyed()) sender.send("host", message);
      };
      link.request(
        method,
        params,
        (reply) => answer({ type: "reply", page, id, reply }),
        page,
      );
    },
  );
  ipcMain.on("host:connection", (event) => {
    const message: MainMessage = {
      type: "connection",
      connection: link.connection(),
    };
    event.sender.send("host", message);
  });
  ipcMain.on("host:reconnect", () => link.reconnect());

  link.start();
  const startMcpSignIn = mcpSignIn({
    request: (method, params) =>
      new Promise((resolve) =>
        link.request(method, params, (reply) =>
          resolve(reply as RunnerReply<typeof method>),
        ),
      ),
    openBrowser: (url) => shell.openExternal(url),
  });
  ipcMain.handle(
    "host:startMcpSignIn",
    (event, agentId: unknown, serverId: unknown) => {
      if (!isAppPage(event.senderFrame?.url)) return "notSent";
      if (typeof agentId !== "string" || typeof serverId !== "string")
        return "notSent";
      return startMcpSignIn(agentId, serverId);
    },
  );
  ipcMain.handle("host:address", () =>
    hostAddress ? formatHostAddress(hostAddress) : null,
  );
  ipcMain.handle("host:setAddress", (_event, text: unknown) => {
    const address = typeof text === "string" ? parseHostAddress(text) : null;
    if (!address) return false;
    saveHostAddress(address);
    hostAddress = address;
    link.retarget();
    if (YOURTERMS_DEBUG_BUILD !== null) {
      for (const window of BrowserWindow.getAllWindows())
        window.setTitle(debugTitle());
    }
    return true;
  });
}

// Open with your default app and Show in folder, from the file viewer: the window hands over the
// file's name and bytes (files.ts). Open saves them in a folder of their own under `Opened files` in
// the app's user data, whose copies of earlier sessions go as the app starts (performance review,
// Astra's finding 2), and opens the copy in the system's app for its type, never a program, script
// or shortcut (`opensAsProgram`), which that would run. Show in folder saves them in the system's
// Downloads folder, as a browser's download does, under a free name, and shows the file there; a
// file there with the same name and bytes is shown instead, so a second Show makes no second copy.
function openFiles(): void {
  const opened = path.join(app.getPath("userData"), "Opened files");
  // A copy still open in another app may refuse; it goes at a later start.
  const cleared = rm(opened, { recursive: true, force: true }).catch(() => {});
  ipcMain.handle("files:open", async (event, name: unknown, bytes: unknown) => {
    const base = fileName(event, name, bytes);
    if (base === null || opensAsProgram(base)) return false;
    await cleared;
    await mkdir(opened, { recursive: true });
    const file = path.join(await mkdtemp(path.join(opened, "file-")), base);
    await saveCopy(file, bytes as Uint8Array, process.platform);
    return (await shell.openPath(file)) === "";
  });
  ipcMain.handle("files:show", async (event, name: unknown, bytes: unknown) => {
    const base = fileName(event, name, bytes);
    if (base === null) return false;
    const folder = app.getPath("downloads");
    await mkdir(folder, { recursive: true });
    const file = await inFolder(
      folder,
      base,
      bytes as Uint8Array,
      process.platform,
    );
    if (file === null) return false;
    shell.showItemInFolder(file);
    return true;
  });
}

/** The file's name for a copy on this system, from the app's own page, or null. */
function fileName(
  event: IpcMainInvokeEvent,
  name: unknown,
  bytes: unknown,
): string | null {
  if (!isAppPage(event.senderFrame?.url)) return null;
  if (typeof name !== "string" || !(bytes instanceof Uint8Array)) return null;
  return copyName(name, process.platform);
}

void app.whenReady().then(() => {
  if (squirrelEvent) return;
  session.defaultSession.setPermissionRequestHandler(
    (_contents, permission, callback, details) =>
      callback(permitted(permission, details.requestingUrl)),
  );
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, _origin, details) =>
      permitted(permission, details.requestingUrl),
  );

  // The workspace build runs Electron's own app bundle, so the dock would show Electron's icon.
  if (isMac && !app.isPackaged)
    app.dock?.setIcon(path.join(iconFolder, "png/mac-512.png"));
  linkHost();
  openFiles();
  setMenu();
  stampBuild();
  updateApp();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// The window asks for the main process's build stamp, and a page whose preload carries another
// shows Restart, which starts the app again from the build on disk (README: The build stamp).
// Under `electron-forge start`, which serves the window and ends with the app, Restart writes the
// file `just desktop` names in YOURTERMS_RESTART_FILE and quits, and the recipe starts Forge again.
function stampBuild(): void {
  ipcMain.handle("app:build", () => buildStamp);
  ipcMain.on("app:restart", () => {
    if (!MAIN_WINDOW_VITE_DEV_SERVER_URL) app.relaunch();
    else if (process.env.YOURTERMS_RESTART_FILE)
      writeFileSync(process.env.YOURTERMS_RESTART_FILE, "");
    app.quit();
  });
}

// The app's own updater (updates.ts), where `updatesSupported`, or on a stand-in's releases
// (update-stand-in.ts) in a build that is not packaged. The window shows its state and takes the
// member's choices and clicks on the `updates` IPC channels.
function updateApp(): void {
  const standIn = updateStandIn(app.isPackaged, () => app.quit());
  const updater = createUpdater({
    version: standIn?.version ?? app.getVersion(),
    supported: standIn !== null || updatesSupported === true,
    settingsFile: path.join(app.getPath("userData"), "updates.json"),
    folder: path.join(app.getPath("userData"), "Updates"),
    releases: standIn?.releases ?? RELEASES,
    keys: standIn?.keys,
    fetch: (url, init) => net.fetch(url, init),
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
    platform: process.platform === "darwin" ? mac : windows,
    builtIn: standIn?.builtIn ?? builtInUpdater(),
    onChange: (updates) => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.webContents.isDestroyed())
          window.webContents.send("updates", updates);
    },
  });
  ipcMain.on("updates:get", (event) =>
    event.sender.send("updates", updater.state()),
  );
  ipcMain.on("updates:setChannel", (_event, channel: unknown) => {
    if (channel === "stable" || channel === "latest")
      updater.setChannel(channel);
  });
  ipcMain.on("updates:setAutomatic", (_event, on: unknown) =>
    updater.setAutomatic(on === true),
  );
  ipcMain.on("updates:check", () => updater.check());
  ipcMain.on("updates:install", (_event, version: unknown, action: unknown) => {
    if (typeof version === "string" && typeof action === "number")
      updater.install(version, action);
  });
  ipcMain.on("updates:cancel", (_event, version: unknown, action: unknown) => {
    if (typeof version === "string" && typeof action === "number")
      updater.cancel(version, action);
  });
  ipcMain.on("updates:setFilesHeld", (_event, held: unknown) =>
    updater.setFilesHeld(held === true),
  );
  void updater.start();
  // A computer that slept may have missed releases; checking at once on waking, as VS Code does.
  powerMonitor.on("resume", () => updater.check());
}

// Electron's autoUpdater, one feed at a time (updates.ts): getting an update ready ends with its
// `update-downloaded`, or with its `error`, or with `update-not-available` when the feed offers
// nothing newer than what it installed; restarting into it is `quitAndInstall`, which tells of
// having nothing to restart into only by an `error` event, at once.
function builtInUpdater(): BuiltIn {
  return {
    prepare: (url) =>
      new Promise((resolve, reject) => {
        const settle = (error?: Error) => {
          autoUpdater.off("update-downloaded", ready);
          autoUpdater.off("update-not-available", none);
          autoUpdater.off("error", settle);
          if (error) reject(error);
          else resolve();
        };
        const ready = () => settle();
        const none = () => settle(new Error("the feed offers no update"));
        autoUpdater.on("update-downloaded", ready);
        autoUpdater.on("update-not-available", none);
        autoUpdater.on("error", settle);
        try {
          autoUpdater.setFeedURL({ url });
          void autoUpdater.checkForUpdates();
        } catch (error) {
          settle(error as Error);
        }
      }),
    restart: () => {
      let refused: Error | undefined;
      const refuse = (error: Error) => {
        refused = error;
      };
      autoUpdater.once("error", refuse);
      autoUpdater.quitAndInstall();
      autoUpdater.off("error", refuse);
      if (refused) throw refused;
    },
  };
}

app.on("window-all-closed", () => {
  if (!isMac) app.quit();
});
