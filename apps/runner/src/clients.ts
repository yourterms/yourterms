// The clients' connections: what is sent to them, the events of the threads each subscribes to,
// and the answer to each request line from its method's handler.

import type { Socket } from "node:net";
import {
  type ClientMethod,
  type ClientParams,
  type ClientResult,
  clientRequests,
  decodeMessage,
  encodeMessage,
  errorResponse,
  type Language,
  LineSplitter,
  MAX_LINE_BYTES,
  type Message,
  type Request,
  type Response,
  type RunnerNotification,
  type ThreadDeltaParams,
  type ThreadEventParams,
} from "@yourterms/protocol";
import type { Meters } from "./background-work.ts";
import { RequestError } from "./request-error.ts";
import type { Core } from "./runner.ts";

export type Connection = {
  socket: Socket;
  subscriptions: Set<string>;
  /** The language the member of this connection fixed (`runner/setLanguage`); null lets the agent choose. */
  language: Language | null;
};

/** Each method's handler, answered in one step or, for a method that waits, as a promise. */
export type Handlers = {
  [M in ClientMethod]: (
    params: ClientParams<M>,
    connection: Connection,
  ) => ClientResult<M> | Promise<ClientResult<M>>;
};

export type Broadcasting = ReturnType<typeof broadcasting>;

/**
 * The most bytes a connection may have waiting to be sent: four of the longest lines the protocol
 * allows, so only a client that stopped reading reaches it.
 */
const QUEUED_BYTES = 4 * MAX_LINE_BYTES;

/**
 * Sends a message; a connection whose client lets more than `QUEUED_BYTES` wait unread is closed,
 * so the runner never holds an unbounded backlog for it. Its client catches up when it reconnects,
 * by sequence number or from a snapshot.
 */
export function send(connection: Connection, message: Message): void {
  const { socket } = connection;
  socket.write(encodeMessage(message));
  if (socket.writableLength > QUEUED_BYTES) socket.destroy();
}

/** What goes to every client, or to those that show a thread. */
export function broadcasting(connections: Set<Connection>) {
  /** Each event goes to the thread's subscribers; `thread/updated` goes to every client. */
  function broadcast(params: ThreadEventParams): void {
    for (const connection of connections) {
      if (
        params.event.type === "thread/updated" ||
        connection.subscriptions.has(params.threadId)
      ) {
        send(connection, { jsonrpc: "2.0", method: "thread/event", params });
      }
    }
  }

  /** Each delta goes to the thread's subscribers only. */
  function broadcastDelta(params: ThreadDeltaParams): void {
    for (const connection of connections)
      if (connection.subscriptions.has(params.threadId))
        send(connection, { jsonrpc: "2.0", method: "thread/delta", params });
  }

  function notifyAll(notification: RunnerNotification): void {
    for (const connection of connections)
      send(connection, { jsonrpc: "2.0", ...notification });
  }

  /** Whether a client shows the thread: a connection subscribes to it. */
  function shown(threadId: string): boolean {
    for (const connection of connections)
      if (connection.subscriptions.has(threadId)) return true;
    return false;
  }
  return { broadcast, broadcastDelta, notifyAll, shown };
}

/** Takes each client that connects, and answers its requests with `handlers`. */
export function requestAnswering({
  store,
  stayAwake,
  sleepWhenIdle,
  countMeter,
  accepted,
  connections,
  handlers,
}: Pick<Core, "store" | "stayAwake" | "sleepWhenIdle"> &
  Pick<Meters, "countMeter"> & {
    /** The requests whose handlers wait, such as deleting an agent, until they have answered. */ accepted: Set<
      Promise<Response>
    >;
    connections: Set<Connection>;
    handlers: Handlers;
  }) {
  /**
   * Sends the events after `replayFrom`, if given, then the reconnect baseline; then the live
   * events and deltas: no gap and no repeat at the handoff. A snapshot holds the baseline's text
   * already.
   */
  function subscribe(
    connection: Connection,
    threadId: string,
    replayFrom: number | null,
  ): void {
    if (replayFrom !== null) {
      for (const params of store.eventsAfter(threadId, replayFrom)) {
        send(connection, { jsonrpc: "2.0", method: "thread/event", params });
      }
      sendBaseline(connection, threadId);
    }
    connection.subscriptions.add(threadId);
    // Counted after the answer and its replay, and heard as any later event.
    if (store.thread(threadId)?.context === undefined) countMeter(threadId);
  }

  /**
   * The text streamed so far into the running turn's open items, which no event holds, as one
   * delta from offset 0 each, so a client that missed deltas holds the text again.
   */
  function sendBaseline(connection: Connection, threadId: string): void {
    const turnId = store.thread(threadId)?.activeTurnId;
    if (turnId == null) return;
    for (const item of store.openInProcess(turnId)) {
      const text =
        item.type === "toolCall"
          ? item.output
          : item.type === "agentMessage" || item.type === "reasoning"
            ? item.text
            : "";
      if (text === "") continue;
      send(connection, {
        jsonrpc: "2.0",
        method: "thread/delta",
        params: { threadId, turnId, itemId: item.id, offset: 0, delta: text },
      });
    }
  }

  function handleLine(connection: Connection, line: string): void {
    const decoded = decodeMessage(line);
    if (!decoded.ok) {
      send(connection, decoded.error);
      return;
    }
    const message = decoded.message;
    // Only requests need an answer; the runner sends no requests whose responses it would read.
    if (!("method" in message) || !("id" in message)) return;
    const response = respond(connection, message);
    if (response instanceof Promise) {
      void response.then((answer) => send(connection, answer));
      return;
    }
    send(connection, response);
    // The subscribe result goes out before any event of that subscription; a snapshot holds
    // everything up to its `asOfSeq`, so nothing is replayed after one.
    if (message.method === "thread/subscribe" && "result" in response) {
      const { threadId, afterSeq } = clientRequests[
        "thread/subscribe"
      ].params.parse(message.params);
      const { snapshot } = response.result as ClientResult<"thread/subscribe">;
      subscribe(connection, threadId, snapshot === null ? afterSeq : null);
    }
  }

  function respond(
    connection: Connection,
    request: Request,
  ): Response | Promise<Response> {
    const { id, method } = request;
    const name = method as ClientMethod;
    const entry = Object.hasOwn(clientRequests, method)
      ? clientRequests[name]
      : undefined;
    if (entry === undefined)
      return errorResponse(id, "method_not_found", `No method ${method}.`);
    const params = entry.params.safeParse(request.params);
    if (!params.success) {
      return errorResponse(
        id,
        "invalid_params",
        "The params do not fit the method.",
      );
    }
    // The params passed the method's schema; TypeScript cannot tie `name` to its handler's type.
    const handler = handlers[name] as (
      params: unknown,
      connection: Connection,
    ) => unknown;
    const failed = (error: unknown): Response => {
      if (error instanceof RequestError)
        return errorResponse(id, error.code, error.message);
      console.error(`${method} failed:`, error);
      return errorResponse(
        id,
        "internal_error",
        "Something went wrong in the runner.",
      );
    };
    try {
      const result = handler(params.data, connection);
      if (!(result instanceof Promise)) return { jsonrpc: "2.0", id, result };
      const answered: Promise<Response> = result.then(
        (value) => ({ jsonrpc: "2.0", id, result: value }),
        failed,
      );
      accepted.add(answered);
      void answered.then(() => accepted.delete(answered));
      return answered;
    } catch (error) {
      return failed(error);
    }
  }

  function attach(socket: Socket): void {
    const connection: Connection = {
      socket,
      subscriptions: new Set(),
      language: null,
    };
    const splitter = new LineSplitter();
    connections.add(connection);
    stayAwake();
    socket.on("data", (chunk) => {
      try {
        for (const line of splitter.push(chunk)) handleLine(connection, line);
      } catch {
        socket.destroy(); // a line too long or not UTF-8: the protocol closes the connection
      }
    });
    socket.on("error", () => {}); // a client that vanishes closes; nothing else to do
    // A client that hangs up causes "end" before the runner's side closes, so by the time the
    // client sees the connection closed, the runner already counts it gone.
    const leave = () => {
      connections.delete(connection);
      sleepWhenIdle();
    };
    socket.on("end", leave);
    socket.on("close", leave);
  }
  return { attach };
}
