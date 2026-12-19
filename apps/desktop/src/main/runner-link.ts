// The main process's connection to the agent host over TCP. It validates every message from the
// runner and every request from the window with the protocol's schemas, and reconnects after a
// lost connection out of the window's sight unless the runner stays away.
import net from "node:net";
import {
  type ClientMethod,
  clientRequests,
  decodeMessage,
  encodeMessage,
  errorCodes,
  errorResponse,
  LineSplitter,
  type Message,
  MIN_PROTOCOL_VERSION,
  type Notification,
  PROTOCOL_VERSION,
  type Request,
  type Response,
  type RunnerNotification,
  type RunnerNotificationMethod,
  runnerNotifications,
} from "@yourterms/protocol";
import type {
  Connection,
  RunnerReply,
  UnavailableReason,
} from "../preload/bridge.ts";

type Reply = (reply: RunnerReply<ClientMethod>) => void;

/**
 * A request from the window, with whether it has been handed to a connection and the page load
 * that made it (none for the main process's own).
 */
type Waiting = {
  method: ClientMethod;
  params: unknown;
  reply: Reply;
  sent: boolean;
  page?: string;
};

/**
 * The waits between failed attempts: 1, 2, 4 and 8 seconds, then slower; the last repeats for as
 * long as the runner stays away.
 */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];
/**
 * How long the runner may stay away before the window hears of it: the length of the first,
 * quick retries (1 + 2 + 4 + 8 seconds). A shorter loss, such as a runner restart, keeps the
 * window Ready, and its requests wait for the next connection.
 */
const QUIET_MS = 15_000;
/**
 * How long a runner has to accept the connection and answer `runner/status`, so a host address
 * that drops connections silently fails in this time, not the operating system's connect timeout.
 */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/**
 * How often a ready link asks the runner for `runner/status`; a ping still unanswered at the next
 * one closes the connection. A network path that dies without a word, as over Tailscale when the
 * other machine sleeps or changes network, otherwise leaves the connection open for many minutes.
 */
const PING_MS = 10_000;

export function createRunnerLink(handlers: {
  /** This app's release version, `0.0.0` in a checkout, which the host checks. */
  appVersion: string;
  /**
   * Where to connect, asked before each attempt; null when there is nowhere to connect yet (no
   * host address).
   */
  endpoint: () => { host: string; port: number } | null;
  onConnection: (connection: Connection) => void;
  onEvent: (event: RunnerNotification) => void;
}) {
  /** What the window is told; it stays Ready through a quiet loss. */
  let connection: Connection = { state: "starting" };
  let socket: net.Socket | null = null;
  /** The socket answered `runner/status`, inside our protocol window. */
  let live = false;
  let pending = new Map<number, Waiting>();
  /** Requests from the window while a quiet loss lasts, sent once the runner is back. */
  let held: Waiting[] = [];
  let nextId = 1;
  let retries = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  /** When `retryTimer` fires (ms since the epoch); null while no attempt waits. */
  let retryAt: number | null = null;
  /** Ends the quiet time: the window then hears the runner is unavailable. */
  let quietTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let lastReason: UnavailableReason = "noAnswer";
  /** Why the last attempt's runner is outside the window, which retrying cannot fix. */
  let outdated: Outdated | null = null;

  function setConnection(next: Connection): void {
    connection = next;
    handlers.onConnection(next);
  }

  /** A fresh series of attempts, shown as Starting until one succeeds or the quiet time ends. */
  function begin(): void {
    setConnection({ state: "starting" });
    retries = 0;
    outdated = null;
    clearTimeout(retryTimer);
    clearTimeout(quietTimer);
    quietTimer = setTimeout(unavailable, QUIET_MS);
    connect();
  }

  // Every request that waited is answered: one never handed to a connection was not sent, and one
  // that was may have run.
  function unavailable(reason = lastReason): void {
    clearTimeout(quietTimer);
    setConnection({ state: "unavailable", reason, retryAt });
    for (const { sent, reply } of held.splice(0))
      reply({ outcome: sent ? "noReply" : "notSent" });
  }

  function connect(): void {
    clearTimeout(retryTimer);
    retryAt = null;
    // An unavailable runner's window shows the attempt under way rather than a time.
    if (connection.state === "unavailable" && connection.retryAt !== null)
      setConnection({ ...connection, retryAt });
    // The window sees each attempt only while it is shown Starting or Connecting; through a quiet
    // loss, and once the runner is unavailable, the link keeps trying out of sight.
    if (connection.state === "connecting") setConnection({ state: "starting" });
    const endpoint = handlers.endpoint();
    if (endpoint === null) {
      unavailable("noAddress");
      return;
    }
    if (connection.state === "starting") setConnection({ state: "connecting" });

    const current = net.createConnection({ ...endpoint, noDelay: true });
    socket = current;
    const lines = new LineSplitter();
    const deadline = setTimeout(() => current.destroy(), HANDSHAKE_TIMEOUT_MS);
    current.on("connect", () => handshake(current, deadline));
    current.on("data", (chunk) => {
      try {
        for (const line of lines.push(chunk)) receive(line);
      } catch (error) {
        console.error("runner: unreadable stream:", (error as Error).message);
        current.destroy();
      }
    });
    current.on("error", (error) => console.error("runner:", error.message));
    current.on("close", () => {
      clearTimeout(deadline);
      if (socket === current) closed();
    });
  }

  function closed(): void {
    clearInterval(pingTimer);
    socket = null;
    const wasLive = live;
    live = false;
    const quiet = connection.state === "ready";
    const lost = pending;
    pending = new Map();
    for (const waiting of lost.values()) {
      // A send or a Stop carries its submission ID, and the runner answers a repeat with its
      // first answer, so it goes again with the held requests.
      if (quiet && isSubmission(waiting.params)) held.push(waiting);
      else waiting.reply({ outcome: "noReply" });
    }
    if (quiet && wasLive) {
      // A ready runner went away: try again at once, out of the window's sight.
      retries = 0;
      quietTimer = setTimeout(unavailable, QUIET_MS);
      connect();
    } else {
      failed(outdated ?? "noAnswer");
    }
  }

  function failed(reason: UnavailableReason): void {
    lastReason = reason;
    if (reason === "appOutdated" || reason === "hostOutdated") {
      unavailable(reason);
      return;
    }
    const delay =
      RETRY_DELAYS_MS[Math.min(retries, RETRY_DELAYS_MS.length - 1)] ?? 0;
    retries++;
    retryTimer = setTimeout(connect, delay);
    retryAt = Date.now() + delay;
    if (connection.state === "unavailable")
      setConnection({ state: "unavailable", reason, retryAt });
  }

  function handshake(current: net.Socket, deadline: NodeJS.Timeout): void {
    const app = {
      appVersion: handlers.appVersion,
      protocolVersion: PROTOCOL_VERSION,
    };
    send("runner/status", app, (reply) => {
      clearTimeout(deadline);
      // The protocol says to send nothing else to a runner outside the window, and retrying
      // cannot help: the older side has to update.
      if (
        reply.outcome === "error" &&
        reply.error.code === errorCodes.app_outdated
      ) {
        console.error(`runner: refuses this app (${reply.error.message})`);
        outdated = "appOutdated";
      } else if (
        reply.outcome === "result" &&
        reply.result.protocolVersion < MIN_PROTOCOL_VERSION
      ) {
        console.error(
          `runner: protocol ${reply.result.protocolVersion}, this app speaks ${MIN_PROTOCOL_VERSION} to ${PROTOCOL_VERSION}`,
        );
        outdated = "hostOutdated";
      }
      if (reply.outcome !== "result" || outdated !== null) {
        current.destroy();
        return;
      }
      const runner = reply.result;
      live = true;
      retries = 0;
      lastReason = "noAnswer";
      clearTimeout(quietTimer);
      let answered = true;
      pingTimer = setInterval(() => {
        if (!answered) {
          console.error("runner: no answer to a ping; reconnecting");
          current.destroy();
          return;
        }
        answered = false;
        send("runner/status", {}, () => {
          answered = true;
        });
      }, PING_MS);
      for (const waiting of held.splice(0))
        send(waiting.method, waiting.params, waiting.reply, waiting.page);
      // Ready again after a quiet loss tells the window to reload and catch up.
      setConnection({ state: "ready", runner });
    });
  }

  function send<M extends ClientMethod>(
    method: M,
    params: unknown,
    reply: (reply: RunnerReply<M>) => void,
    page?: string,
  ): void {
    const id = nextId++;
    pending.set(id, {
      method,
      params,
      reply: reply as Reply,
      sent: true,
      page,
    });
    socket?.write(
      encodeMessage({ jsonrpc: "2.0", id, method, params } as Message),
    );
  }

  // Message bodies stay out of the log: they hold the user's chats.
  function receive(line: string): void {
    const decoded = decodeMessage(line);
    if (!decoded.ok) {
      console.error("runner: dropped a message that is not JSON-RPC 2.0");
      return;
    }
    const message = decoded.message;
    if ("method" in message) receiveCall(message);
    else receiveResponse(message);
  }

  function receiveCall(message: Request | Notification): void {
    if ("id" in message) {
      // The runner sends no requests (questions are request items in the chat); one fails closed.
      socket?.write(
        encodeMessage(
          errorResponse(
            message.id,
            "method_not_found",
            "This app answers no runner requests.",
          ),
        ),
      );
      return;
    }
    if (!Object.hasOwn(runnerNotifications, message.method)) {
      console.error(
        `runner: dropped an unknown ${message.method} notification`,
      );
      return;
    }
    const method = message.method as RunnerNotificationMethod;
    const params = runnerNotifications[method].safeParse(message.params);
    if (!params.success) {
      console.error(`runner: dropped an invalid ${method} notification`);
      return;
    }
    // The params passed the method's schema; TypeScript cannot tie `method` to its params' type.
    const notification = { method, params: params.data } as RunnerNotification;
    // A key saved or removed changes whether a model can run: a window that opens or reloads later
    // starts from the status as it is now; the open windows take it from the notification.
    if (
      notification.method === "model/listChanged" &&
      connection.state === "ready"
    ) {
      const { modelReady } = notification.params;
      connection = {
        ...connection,
        runner: { ...connection.runner, modelReady },
      };
    }
    handlers.onEvent(notification);
  }

  function receiveResponse(message: Response): void {
    const id = typeof message.id === "number" ? message.id : 0;
    const waiting = pending.get(id);
    if (!waiting) {
      console.error("runner: dropped a response to no request");
      return;
    }
    pending.delete(id);
    if ("error" in message) {
      const { code, message: text } = message.error;
      waiting.reply({ outcome: "error", error: { code, message: text } });
      return;
    }
    const result = clientRequests[waiting.method].result.safeParse(
      message.result,
    );
    if (!result.success) {
      console.error(`runner: dropped an invalid ${waiting.method} result`);
      waiting.reply({ outcome: "noReply" });
      return;
    }
    waiting.reply({ outcome: "result", result: result.data });
  }

  return {
    start(): void {
      begin();
    },

    connection(): Connection {
      return connection;
    },

    /**
     * Sends a request from the window's page load `page`, or holds it while a quiet loss lasts.
     * One that fails the protocol's schema is answered here as the runner would answer it (such as
     * a message over the protocol's length limit).
     */
    request(
      method: unknown,
      params: unknown,
      reply: Reply,
      page?: string,
    ): void {
      if (
        typeof method !== "string" ||
        !Object.hasOwn(clientRequests, method)
      ) {
        const code = errorCodes.method_not_found;
        reply({
          outcome: "error",
          error: { code, message: "not a runner method" },
        });
        return;
      }
      const known = method as ClientMethod;
      const parsed = clientRequests[known].params.safeParse(params);
      if (!parsed.success) {
        const code = errorCodes.invalid_params;
        const message = `invalid params for ${known}`;
        reply({ outcome: "error", error: { code, message } });
        return;
      }
      if (live) send(known, parsed.data, reply, page);
      else if (connection.state === "ready")
        held.push({
          method: known,
          params: parsed.data,
          reply,
          sent: false,
          page,
        });
      else reply({ outcome: "notSent" });
    },

    /**
     * Forgets the requests of the page load `page`, which has gone (the window reloaded or
     * closed): their replies could reach no one, and one held never goes. A send or a Stop still
     * goes, so the member's message is not lost; its submission ID makes the repeat safe.
     */
    forget(page: string): void {
      const gone = (waiting: Waiting) =>
        waiting.page === page && !isSubmission(waiting.params);
      for (const [id, waiting] of pending)
        if (gone(waiting)) pending.delete(id);
      held = held.filter((waiting) => !gone(waiting));
    },

    /**
     * Try again once the runner was unavailable: an attempt now, and the series from its start. The
     * window stays unavailable, trying, until one succeeds, so the outage does not leave its sight
     * while the runner is still away.
     */
    reconnect(): void {
      if (connection.state !== "unavailable") return;
      retries = 0;
      outdated = null;
      connect();
    },

    /**
     * Drops the connection and connects again from the start, for a new endpoint (another host
     * address). Requests that were sent are answered `noReply`, and those held `notSent`.
     */
    retarget(): void {
      const old = socket;
      socket = null;
      live = false;
      clearInterval(pingTimer);
      const lost = [...pending.values(), ...held];
      pending = new Map();
      held = [];
      for (const { sent, reply } of lost)
        reply({ outcome: sent ? "noReply" : "notSent" });
      old?.destroy();
      begin();
    },
  };
}

type Outdated = Extract<UnavailableReason, "appOutdated" | "hostOutdated">;

/** Carries a submission ID, which makes a repeat safe (protocol: Submissions and retries). */
function isSubmission(params: unknown): boolean {
  return (
    typeof params === "object" && params !== null && "submissionId" in params
  );
}

/**
 * Asks the agent host at `endpoint`, on a connection of its own, whether it runs work now
 * (`working` in `runner/status`), as the updater does before it restarts the app: true or false
 * from the host's answer, or null when there is no answer within the handshake's 10 seconds, the
 * answer cannot be read, or the host is older than the field. The request carries no versions, so
 * a host that refuses this app as too old still answers it.
 */
export function askHostWorking(
  endpoint: { host: string; port: number } | null,
): Promise<boolean | null> {
  if (endpoint === null) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = net.createConnection({ ...endpoint, noDelay: true });
    const lines = new LineSplitter();
    const done = (answer: boolean | null) => {
      clearTimeout(deadline);
      socket.destroy();
      resolve(answer);
    };
    const deadline = setTimeout(() => done(null), HANDSHAKE_TIMEOUT_MS);
    socket.on("connect", () =>
      socket.write(
        encodeMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "runner/status",
          params: {},
        }),
      ),
    );
    socket.on("data", (chunk) => {
      try {
        const [line] = lines.push(chunk);
        if (line !== undefined) done(workingIn(line));
      } catch {
        done(null);
      }
    });
    socket.on("error", () => done(null));
    socket.on("close", () => done(null));
  });
}

/** `working` from the line answering `askHostWorking`'s request; null for anything else. */
function workingIn(line: string): boolean | null {
  const decoded = decodeMessage(line);
  if (!decoded.ok || !("result" in decoded.message)) return null;
  if (decoded.message.id !== 1) return null;
  const status = clientRequests["runner/status"].result.safeParse(
    decoded.message.result,
  );
  return status.success ? (status.data.working ?? null) : null;
}
