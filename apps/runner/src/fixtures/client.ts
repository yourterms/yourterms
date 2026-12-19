// What the runner's tests drive it with: a protocol client over the runner's real socket, which
// checks every message the runner sends against the protocol's schemas, and a clock the test
// moves by hand.
import { connect, type Socket } from "node:net";
import {
  type Agent,
  type ClientMethod,
  type ClientParams,
  type ClientResult,
  clientRequests,
  decodeMessage,
  encodeMessage,
  LineSplitter,
  type MessageRef,
  type Model,
  type Routine,
  type RoutineRun,
  type RunnerNotificationParams,
  runnerNotifications,
  type ThreadDeltaParams,
  type ThreadEventParams,
  type Turn,
} from "@yourterms/protocol";
import type { Clock } from "../runner.ts";

export const NOW = Date.UTC(2026, 10, 26, 10, 0, 0); // Thursday 26 November 2026

/** A clock the test moves by hand. */
export function manualClock() {
  let now = NOW;
  let timers: { at: number; callback: () => void }[] = [];
  const clock: Clock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const timer = { at: now + ms, callback };
      timers.push(timer);
      return () => {
        timers = timers.filter((other) => other !== timer);
      };
    },
  };
  return {
    clock,
    /** How long until each timer set and not yet run or cancelled, in milliseconds. */
    pending: () => timers.map((timer) => timer.at - now),
    /**
     * Moves the time on by `ms` while every timer keeps the wait it had left, as Node's timers on
     * Linux do not count the time the host was suspended.
     */
    suspend(ms: number) {
      now += ms;
      for (const timer of timers) timer.at += ms;
    },
    advance(ms: number) {
      now += ms;
      const due = timers.filter((timer) => timer.at <= now);
      timers = timers.filter((timer) => timer.at > now);
      for (const timer of due) timer.callback();
    },
  };
}

export class RequestFailed extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** A thread's event or delta, as the wire brought it. */
export type Streamed =
  | { method: "thread/event"; params: ThreadEventParams }
  | { method: "thread/delta"; params: ThreadDeltaParams };

/** A protocol client: requests with their results, and every notification it receives. */
export class Client {
  /** Every line the runner sent, as it came. */
  readonly received: string[] = [];
  readonly events: ThreadEventParams[] = [];
  readonly deltas: ThreadDeltaParams[] = [];
  /** Every `thread/event` and `thread/delta`, in the order they arrived. */
  readonly wire: Streamed[] = [];
  /** Every `agent/updated`, in order. */
  readonly agents: Agent[] = [];
  /** Every `model/updated`'s models, in order. */
  readonly models: Model[][] = [];
  /** Every `model/listChanged`, in order. */
  readonly modelLists: RunnerNotificationParams<"model/listChanged">[] = [];
  /** Every `agent/deleted`, in order. */
  readonly deletedAgents: string[] = [];
  /** Every `thread/deleted`, in order. */
  readonly deletedThreads: string[] = [];
  /** Every `message/deleted`'s places, in order. */
  readonly deletedMessages: MessageRef[][] = [];
  /** Every `activity/updated`, in order. */
  readonly activity: RunnerNotificationParams<"activity/updated">[] = [];
  /** Each routine as `routine/updated` gave it, in order. */
  readonly routines: Routine[] = [];
  /** Each run `routine/updated` named as changed, in order. */
  readonly routineRuns: RoutineRun[] = [];
  /** The runs `routine/updated` named as dropped from their history, in order. */
  readonly droppedRuns: string[] = [];
  /** The routines `routine/deleted` named, in order. */
  readonly deletedRoutines: string[] = [];
  readonly #socket: Socket;
  readonly #pending = new Map<
    number,
    (message: {
      result?: unknown;
      error?: { code: number; message: string };
    }) => void
  >();
  #waiters: (() => void)[] = [];
  #nextId = 1;

  private constructor(socket: Socket) {
    this.#socket = socket;
    const splitter = new LineSplitter();
    socket.on("data", (chunk) => {
      for (const line of splitter.push(chunk)) this.#receive(line);
    });
  }

  /** Connects to a socket path, or to the agent host's TCP port. */
  static connect(
    target: string | { host: string; port: number },
  ): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket =
        typeof target === "string" ? connect(target) : connect(target);
      socket.once("connect", () => resolve(new Client(socket)));
      socket.once("error", reject);
    });
  }

  #receive(line: string): void {
    this.received.push(line);
    const decoded = decodeMessage(line);
    if (!decoded.ok) throw new Error(`runner sent a bad line: ${line}`);
    const message = decoded.message;
    if (!("method" in message)) {
      this.#pending.get(message.id as number)?.(message);
      return;
    }
    if (message.method === "agent/updated") {
      const { agent } = runnerNotifications["agent/updated"].parse(
        message.params,
      );
      this.agents.push(agent);
    } else if (message.method === "model/updated") {
      const { models } = runnerNotifications["model/updated"].parse(
        message.params,
      );
      this.models.push(models);
    } else if (message.method === "model/listChanged") {
      this.modelLists.push(
        runnerNotifications["model/listChanged"].parse(message.params),
      );
    } else if (message.method === "agent/deleted") {
      const { agentId } = runnerNotifications["agent/deleted"].parse(
        message.params,
      );
      this.deletedAgents.push(agentId);
    } else if (message.method === "thread/deleted") {
      const { threadId } = runnerNotifications["thread/deleted"].parse(
        message.params,
      );
      this.deletedThreads.push(threadId);
    } else if (message.method === "message/deleted") {
      const { messages } = runnerNotifications["message/deleted"].parse(
        message.params,
      );
      this.deletedMessages.push(messages);
    } else if (message.method === "activity/updated") {
      this.activity.push(
        runnerNotifications["activity/updated"].parse(message.params),
      );
    } else if (message.method.startsWith("routine/")) {
      this.#routine(message.method, message.params);
    } else if (message.method === "thread/event") {
      const params = runnerNotifications["thread/event"].parse(message.params);
      this.events.push(params);
      this.wire.push({ method: "thread/event", params });
    } else if (message.method === "thread/delta") {
      const params = runnerNotifications["thread/delta"].parse(message.params);
      this.deltas.push(params);
      this.wire.push({ method: "thread/delta", params });
    } else {
      throw new Error(`runner sent an unknown notification: ${line}`);
    }
    for (const wake of this.#waiters) wake();
    this.#waiters = [];
  }

  #routine(method: string, params: unknown): void {
    if (method === "routine/updated") {
      const { routine, run, dropped } =
        runnerNotifications["routine/updated"].parse(params);
      this.routines.push(routine);
      if (run !== undefined) this.routineRuns.push(run);
      if (dropped !== undefined) this.droppedRuns.push(dropped);
    } else {
      const { routineId } =
        runnerNotifications["routine/deleted"].parse(params);
      this.deletedRoutines.push(routineId);
    }
  }

  request<M extends ClientMethod>(
    method: M,
    params: ClientParams<M>,
  ): Promise<ClientResult<M>> {
    const id = this.#nextId++;
    this.#socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    return new Promise((resolve, reject) => {
      this.#pending.set(id, (message) => {
        if (message.error)
          reject(new RequestFailed(message.error.code, message.error.message));
        else
          resolve(
            clientRequests[method].result.parse(
              message.result,
            ) as ClientResult<M>,
          );
      });
    });
  }

  /** The first notification's value that `find` returns, now or later. */
  async until<T>(find: () => T | undefined): Promise<T> {
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  /** The first delta received, now or later, that matches, or the first one at all. */
  delta(
    matches: (params: ThreadDeltaParams) => boolean = () => true,
  ): Promise<ThreadDeltaParams> {
    return this.until(() => this.deltas.find(matches));
  }

  /** The first event received, now or later, that matches. */
  event(
    matches: (params: ThreadEventParams) => boolean,
  ): Promise<ThreadEventParams> {
    return this.until(() => this.events.find(matches));
  }

  turnCompleted(turnId: string) {
    return this.event(
      ({ event }) =>
        event.type === "turn/completed" && event.turn.id === turnId,
    );
  }

  /** The IDs of the turns started in a thread so far, in order, from its `turn/started` events. */
  startedTurns(threadId: string): string[] {
    return this.events.flatMap(({ threadId: id, event }) =>
      id === threadId && event.type === "turn/started" ? [event.turn.id] : [],
    );
  }

  /**
   * The ID of a turn of the thread that starts, now or later, other than those `known`: one the
   * runner started without a message, such as a wake.
   */
  otherTurn(threadId: string, known: string[]): Promise<string> {
    return this.until(() =>
      this.startedTurns(threadId).find((id) => !known.includes(id)),
    );
  }

  /**
   * The turn once it ended, with its items. `turn/completed` carries none, so they come from a
   * fresh snapshot of its thread, which also subscribes this connection to it.
   */
  async endedTurn(turnId: string): Promise<Turn> {
    const { threadId } = await this.turnCompleted(turnId);
    const { snapshot } = await this.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const turn = snapshot?.turns.find(({ id }) => id === turnId);
    if (turn === undefined) throw new Error(`no turn ${turnId}`);
    return turn;
  }

  /** Closes the connection; at once when it is closed already, such as by the runner's close. */
  close(): Promise<void> {
    if (this.#socket.closed) return Promise.resolve();
    return new Promise((resolve) => {
      this.#socket.once("close", () => resolve());
      this.#socket.end();
    });
  }
}
