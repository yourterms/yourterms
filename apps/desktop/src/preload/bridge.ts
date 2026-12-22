// The types of the preload bridge, shared by the main process, the preload and the window.
// Types only: the window imports this file, so it must not pull in Electron or Node.js.
import type {
  ClientMethod,
  ClientParams,
  ClientResult,
  RunnerNotification,
  RunnerStatus,
} from "@yourterms/protocol";

/**
 * The link to the runner, one state per label of the runner status the window shows. A lost
 * connection stays `ready` while the link reconnects out of sight, until the runner has been away
 * too long (`src/main/runner-link.ts`).
 */
export type Connection =
  | { state: "starting" | "connecting" }
  /**
   * The runner stayed away; `reason` is why the last attempt failed. The link keeps trying, next at
   * `retryAt` (ms since the epoch); null while an attempt is under way, or when it does not try
   * (no address, a side outside the other's version window).
   */
  | { state: "unavailable"; reason: UnavailableReason; retryAt: number | null }
  /** Connected, to a runner inside our protocol window, which accepted this app. */
  | { state: "ready"; runner: RunnerStatus };

export type ConnectionState = Connection["state"];

/**
 * Why the agent host is unavailable: it did not answer, this app or the host is older than the
 * other accepts (which retrying cannot fix: that side has to update), or no address is set.
 */
export type UnavailableReason =
  | "noAnswer"
  | "appOutdated"
  | "hostOutdated"
  | "noAddress";

/** What became of one request. */
export type RunnerReply<M extends ClientMethod> =
  | { outcome: "result"; result: ClientResult<M> }
  /**
   * The runner refused it, passed on untouched, or the main process did, with the code the runner
   * would use, because it failed the protocol's schema: `code` is the protocol's error code, which
   * the window maps to its own catalogue's text; `message` is English for the log.
   */
  | { outcome: "error"; error: { code: number; message: string } }
  /** Never handed to the runner, because the connection was not ready. */
  | { outcome: "notSent" }
  /** Sent, but the connection closed before an answer (or the answer was malformed): it may have run. */
  | { outcome: "noReply" };

/** A link to a runner: the requests, notifications and connection `window.host` has. */
export type RunnerBridge = {
  request<M extends ClientMethod>(
    method: M,
    params: ClientParams<M>,
  ): Promise<RunnerReply<M>>;
  /** Calls `listener` with the current connection, then on every change. Returns an unsubscribe. */
  onConnection(listener: (connection: Connection) => void): () => void;
  /** Every runner notification (`thread/event`, `agent/updated`), in the order the runner sent them. */
  onEvent(listener: (event: RunnerNotification) => void): () => void;
  /** Starts a new connection attempt after the runner was unavailable. */
  reconnect(): void;
};

/**
 * `window.host` in the window: the link to the agent host, with its address. The address is
 * `<host>:<port>`, such as `devbox:4711` or `[fd7a::1]:4711`.
 */
export type HostBridge = RunnerBridge & {
  /** The address the link uses: `--host`, else the one saved; null when there is none. */
  address(): Promise<string | null>;
  /**
   * Saves `address` in the app's user data and connects to it, replacing the one in use. Resolves
   * to false, changing nothing, when it is not `<host>:<port>`.
   */
  setAddress(address: string): Promise<boolean>;
  /**
   * Signs the member in to one of the agent's MCP servers in the system browser, relayed to the
   * host (`src/main/mcp-sign-in.ts`). Resolves once the host has the tokens and has connected;
   * list the servers again for its state. Rejects with an Error whose message is a
   * `McpSignInFailure`. A new call ends the one in progress, which rejects with `notFinished`.
   */
  startMcpSignIn(agentId: string, serverId: string): Promise<void>;
};

/**
 * Why a sign-in did not finish: `notFinished`, the browser came back without a code (the member
 * cancelled or the provider refused) or not within 5 minutes, or a newer sign-in replaced it;
 * `noListener`, the app could not listen on its loopback port (for a member's own OAuth client, port
 * 47155, which may be taken); `badRedirect`, the host's address would not come back to the app, so
 * it was not opened; `notSent`, the host link was not ready or lost the answer; `refused:<code>`,
 * the host refused with that protocol error code, such as `sign_in_failed`'s.
 */
export type McpSignInFailure =
  | "notFinished"
  | "noListener"
  | "badRedirect"
  | "notSent"
  | `refused:${number}`;

/**
 * `window.files` in the window: the file viewer's Open with your default app and Show in folder.
 * Each resolves false when the main process could not do it, and rejects when the file could not
 * be saved.
 */
export type FileOpener = {
  /**
   * Saves the file in a temporary folder of its own and opens it in the system's app for its type;
   * false for a program (`opensAsProgram`), which it never opens.
   */
  open(name: string, bytes: Uint8Array): Promise<boolean>;
  /** Saves the file in the system's Downloads folder, unless it is there already, and shows it there. */
  show(name: string, bytes: Uint8Array): Promise<boolean>;
};

// Programs, scripts, installers and shortcuts on Windows, macOS and Linux: opening one in the
// system's app for its type would run it, so the viewer never offers that for them, and the main
// process refuses it (`files:open`).
const programs = new Set(
  (
    "exe com bat cmd msi msix msixbundle appx appxbundle msp scr pif cpl hta jar jnlp " +
    "ps1 psm1 psd1 vbs vbe js jse mjs cjs wsf wsh wsc lnk url scf inf reg application gadget " +
    "sh bash zsh csh ksh fish command tool terminal app dmg pkg mpkg workflow scpt applescript " +
    "desktop run bin appimage deb rpm snap flatpakref py pyw pl rb php"
  ).split(" "),
);

/**
 * Whether the file named `name` would run as a program if opened, which a name without an
 * extension may too.
 */
export function opensAsProgram(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || programs.has(name.slice(dot + 1).toLowerCase());
}

/** `window.build` in the window: the build the app runs (README: The build stamp). */
export type AppBuild = {
  /**
   * Resolves false when the main process runs another build than this page's preload, as after
   * an update on disk or a live reload of a main process that did not restart.
   */
  current(): Promise<boolean>;
  /** Starts the app again, from the build on disk. */
  restart(): void;
};

/**
 * Which releases the app updates to (docs/releasing.md#where-releases-live-and-the-channels):
 * Stable, the default, only the release GitHub marks latest; Latest every release, pre-releases
 * included.
 */
export type UpdateChannel = "stable" | "latest";

/**
 * Where the app's own update stands (src/main/updates.ts). `action` names the action the window
 * offers on it (Restart to update, Try again), which `install` sends back, so a click meant for what
 * the window showed earlier does nothing.
 */
export type UpdateStatus =
  /**
   * Nothing on offer: none checked yet, or the last check found no newer release whose signed list
   * the channel accepts.
   */
  | { state: "current" }
  /**
   * A newer release on the member's channel, downloading by itself and checked against the signed
   * list; `percent` is the whole percentage received, null until the installer's size is known.
   */
  | { state: "downloading"; version: string; percent: number | null }
  /**
   * Downloaded and checked, or installed already by the built-in updater: it installs on the
   * member's Restart to update, or, when `installsWhenAway`, once they have been away for 10
   * minutes: with Automatic updates on, for a version whose install was not tried before, or one
   * the built-in updater installed whose restart was held back, as only the restart is left.
   */
  | {
      state: "ready";
      version: string;
      action: number;
      installsWhenAway: boolean;
    }
  /**
   * Restart to update was clicked while an unsent message holds attached files, which a restart
   * removes: the window asks, and only Restart on `action` confirms; Cancel names it too.
   */
  | { state: "asking"; version: string; action: number }
  /** Electron's built-in updater gets the update ready, then the app restarts into it. */
  | { state: "installing"; version: string }
  /**
   * `check`: the release list or its signed list could not be read, and no newer version is known.
   * A release whose signed list its channel refuses is not offered. `unread`: the profile's
   * `updates.json` could not be read, so updates wait until it can be.
   */
  | { state: "failed"; version: null; reason: "check" | "unread" }
  /**
   * The update of `version` failed: `download` when its files could not be fetched, `verify`
   * when they do not match the signed list, so they are never installed, `install` when the
   * built-in updater could not get it ready or restart into it, `unrecorded` when the version could
   * not be written to the profile first, so nothing was handed over, `unfinished` when the app
   * decided to install it earlier and has not run it since, `notWritable` or `readOnly` when the
   * installation could no longer update itself at the hand-over, as `Unsupported` says. Try again
   * checks the release again first and downloads it once, or, for a version the built-in updater
   * installed, only shows it ready to restart again; a failure never restarts by itself.
   */
  | {
      state: "failed";
      version: string;
      reason:
        | "download"
        | "verify"
        | "install"
        | "unrecorded"
        | "unfinished"
        | "notWritable"
        | "readOnly";
      action: number;
    };

/**
 * Why a copy of the app cannot update itself, each with its words in Settings: `copy`, a build
 * that is not an installed release (a checkout says 0.0.0); on a Mac, `unsigned`, an app not
 * signed with a certificate, `notWritable`, an app in a folder the account cannot write, and
 * `readOnly`, an app running from a read-only place such as its disk image.
 */
export type Unsupported = "copy" | "unsigned" | "notWritable" | "readOnly";

/** The app's own updates, as the window shows them. */
export type Updates = {
  /** This app's version: a release's `YYYY.M.N`, or `0.0.0` from a checkout. */
  version: string;
  /** Why this app does not update itself, or null when it does. */
  unsupported: Unsupported | null;
  channel: UpdateChannel;
  /** Restart to install a ready update once the member has been away for 10 minutes. */
  automatic: boolean;
  /**
   * A check of the release list is under way: a ready update keeps its Restart to update
   * meanwhile, and no other action is offered.
   */
  checking: boolean;
  /**
   * A draft or a recovery copy in the window holds attached files, which a restart loses: an
   * automatic update waits, and Restart to update asks first.
   */
  filesHeld: boolean;
  status: UpdateStatus;
};

/** `window.updates` in the window: the app's own updater, in the main process. */
export type AppUpdates = {
  /** Calls `listener` with the updates' state, then on every change. Returns an unsubscribe. */
  onChange(listener: (updates: Updates) => void): () => void;
  /** Saves the channel and checks it at once. */
  setChannel(channel: UpdateChannel): void;
  /**
   * Saves the choice; turned on, a ready update installs once the member is away, unless the app
   * decided to install it earlier, which waits for the member (docs/releasing.md#what-the-updates-promise).
   */
  setAutomatic(on: boolean): void;
  /** Checks the release list now. */
  check(): void;
  /**
   * The member's click on `version` and `action`, the ones the window shows: Restart to update
   * installs the ready download at once; Try again checks the release again and downloads it once,
   * or only shows it ready to restart when the built-in updater installed it.
   * What may follow a failure is in docs/releasing.md#what-the-updates-promise. A click on an
   * action the window does not offer now changes nothing.
   */
  install(version: string, action: number): void;
  /** Cancel on the question whether to restart while files are held, for its `action`. */
  cancel(version: string, action: number): void;
  /**
   * Whether a draft holds attached files, which a restart loses, so an automatic update waits;
   * the window says so each time it changes.
   */
  setFilesHeld(held: boolean): void;
};

/** A command of the application menu that the window carries out. */
export type MenuCommand = "newMessage" | "newAgent" | "settings" | "toggleList";

/** The menu items whose state follows the window's. */
export type MenuItemId = "listCollapsed" | "newAgent";

/** `window.appMenu` in the window: the application menu, which the top bar's menu button opens. */
export type AppMenu = {
  /**
   * Pops the menu up with its top-leading corner at `x`, `y` (the page's CSS px from the window's
   * top-left corner); resolves once it closes.
   */
  open(x: number, y: number): Promise<void>;
  /** Calls `listener` with each menu command the window carries out. Returns an unsubscribe. */
  onCommand(listener: (command: MenuCommand) => void): () => void;
  /**
   * Shows the window's state on a menu item: View › Collapse agents list ticked while the list is
   * collapsed and enabled while it can collapse; File › New agent… enabled while the host is
   * connected.
   */
  setItem(
    item: MenuItemId,
    state: { enabled: boolean; checked?: boolean },
  ): void;
  /**
   * Disables the items whose commands the window carries out, or with false enables them again as
   * last set: while the file viewer is open nothing may change behind it.
   */
  suspend(on: boolean): void;
};

/**
 * The main process's messages to the window, all on one IPC channel (`host`), so replies and
 * events arrive in the order the runner sent them (the protocol sends a subscribe result before
 * its events).
 */
export type MainMessage =
  | { type: "connection"; connection: Connection }
  | { type: "event"; event: RunnerNotification }
  /** The reply to request `id` of the page load `page`. */
  | {
      type: "reply";
      page: string;
      id: number;
      reply: RunnerReply<ClientMethod>;
    };
