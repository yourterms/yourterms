// The only bridge between the window and the main process. It runs sandboxed with context
// isolation, so the page sees nothing but what is typed in bridge.ts: `window.host`, the link to
// the agent host (requests, its notifications and the connection state), with its address and the
// MCP sign-in; `window.files`, which opens an agent's file in the system's app or shows it in its folder; `window.appMenu`,
// the application menu the top bar's menu button opens, and its commands; `window.build`, which
// tells whether the main process runs this page's build, and restarts the app; and `window.updates`,
// the app's own updater. Sockets stay in the main process (src/main/runner-link.ts).

import buildStamp from "virtual:build-stamp";
import { contextBridge, ipcRenderer } from "electron";
import type {
  AppBuild,
  AppMenu,
  AppUpdates,
  Connection,
  FileOpener,
  HostBridge,
  MainMessage,
  MenuCommand,
  RunnerBridge,
  RunnerReply,
  Updates,
} from "./bridge.ts";

/** The bridge to the host's link, on its IPC channels (`host`, as in src/main/main.ts). */
function hostLink(): RunnerBridge {
  const waiting = new Map<number, (reply: RunnerReply<never>) => void>();
  const connectionListeners = new Set<(connection: Connection) => void>();
  const eventListeners = new Set<Parameters<RunnerBridge["onEvent"]>[0]>();
  // This page load, named in each request: the main process may still answer a request of the
  // page before a reload, and such a reply must not answer this page's request of the same number.
  const page = crypto.randomUUID();
  let nextId = 1;
  // The connection the main process last told, shown as unavailable while the link is broken: a
  // reply that names no page load, or a request this page never made, means this preload and the
  // main process no longer match, and the window's requests may go unanswered.
  let told: Connection = { state: "starting" };
  let broken = false;
  function tell(): void {
    const shown: Connection = broken
      ? { state: "unavailable", reason: "noAnswer", retryAt: null }
      : told;
    for (const listener of connectionListeners) listener(shown);
  }

  ipcRenderer.on("host", (_event, message: MainMessage) => {
    switch (message.type) {
      case "connection":
        told = message.connection;
        tell();
        break;
      case "event":
        for (const listener of eventListeners) listener(message.event);
        break;
      case "reply":
        receive(message);
        break;
    }
  });

  function receive(message: Extract<MainMessage, { type: "reply" }>): void {
    const answer = message.page === page ? waiting.get(message.id) : undefined;
    if (answer) {
      waiting.delete(message.id);
      answer(message.reply as RunnerReply<never>);
      setBroken(false);
      return;
    }
    // A reply to the page before a reload is expected; it is logged all the same.
    const before = typeof message.page === "string" && message.page !== page;
    console.error(
      `host: dropped the reply to request ${message.id}, ${before ? "made before the page reloaded" : "which this page never made"}`,
    );
    if (!before) setBroken(true);
  }

  function setBroken(next: boolean): void {
    if (next === broken) return;
    broken = next;
    tell();
  }

  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        ipcRenderer.send("host:request", page, id, method, params);
      });
    },
    onConnection(listener) {
      connectionListeners.add(listener);
      ipcRenderer.send("host:connection");
      return () => {
        connectionListeners.delete(listener);
      };
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    reconnect() {
      ipcRenderer.send("host:reconnect");
    },
  };
}

const host: HostBridge = {
  ...hostLink(),
  address: () => ipcRenderer.invoke("host:address"),
  setAddress: (address) => ipcRenderer.invoke("host:setAddress", address),
  // The outcome crosses IPC as a value, because Electron rewrites a rejection's message.
  async startMcpSignIn(agentId, serverId) {
    const outcome: string = await ipcRenderer.invoke(
      "host:startMcpSignIn",
      agentId,
      serverId,
    );
    if (outcome !== "signedIn") throw new Error(outcome);
  },
};
contextBridge.exposeInMainWorld("host", host);

const files: FileOpener = {
  open: (name, bytes) => ipcRenderer.invoke("files:open", name, bytes),
  show: (name, bytes) => ipcRenderer.invoke("files:show", name, bytes),
};
contextBridge.exposeInMainWorld("files", files);

const appMenu: AppMenu = {
  open: (x, y) => ipcRenderer.invoke("menu:open", x, y),
  onCommand(listener) {
    const relay = (_event: unknown, command: MenuCommand) => listener(command);
    ipcRenderer.on("menu", relay);
    return () => {
      ipcRenderer.off("menu", relay);
    };
  },
  setItem: (item, state) => ipcRenderer.send("menu:item", item, state),
  suspend: (on) => ipcRenderer.send("menu:suspend", on),
};
contextBridge.exposeInMainWorld("appMenu", appMenu);

const build: AppBuild = {
  // A main process from before the stamp answers nothing, which is another build too.
  current: () =>
    ipcRenderer.invoke("app:build").then(
      (stamp) => stamp === buildStamp,
      () => false,
    ),
  restart: () => ipcRenderer.send("app:restart"),
};
contextBridge.exposeInMainWorld("build", build);

const updates: AppUpdates = {
  onChange(listener) {
    const relay = (_event: unknown, state: Updates) => listener(state);
    ipcRenderer.on("updates", relay);
    ipcRenderer.send("updates:get");
    return () => {
      ipcRenderer.off("updates", relay);
    };
  },
  setChannel: (channel) => ipcRenderer.send("updates:setChannel", channel),
  setAutomatic: (on) => ipcRenderer.send("updates:setAutomatic", on),
  check: () => ipcRenderer.send("updates:check"),
  install: (version, action) =>
    ipcRenderer.send("updates:install", version, action),
  setFilesHeld: (held) => ipcRenderer.send("updates:setFilesHeld", held),
  cancel: (version, action) =>
    ipcRenderer.send("updates:cancel", version, action),
};
contextBridge.exposeInMainWorld("updates", updates);
