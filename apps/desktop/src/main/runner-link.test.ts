import net from "node:net";
import {
  type ClientMethod,
  errorCodes,
  MAX_TEXT_LENGTH,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "@yourterms/protocol";
import { afterEach, expect, test, vi } from "vitest";
import type { Connection, RunnerReply } from "../preload/bridge.ts";
import { createRunnerLink } from "./runner-link.ts";

// A send over the protocol's limit used to throw here, so the window's request never settled
// and the composer stayed at Sending… for good.
test("a request that fails the protocol's schema is answered with invalid_params", () => {
  const link = createRunnerLink({
    appVersion: "0.0.0",
    endpoint: () => null,
    onConnection: () => {},
    onEvent: () => {},
  });
  const replies: RunnerReply<"turn/start">[] = [];
  link.request(
    "turn/start",
    {
      submissionId: "s1",
      threadId: "t1",
      text: "x".repeat(MAX_TEXT_LENGTH + 1),
    },
    (reply) => replies.push(reply as RunnerReply<"turn/start">),
  );
  expect(replies).toEqual([
    {
      outcome: "error",
      error: {
        code: errorCodes.invalid_params,
        message: "invalid params for turn/start",
      },
    },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The link's timers run on a fake clock; sockets settle on the real event loop (`settle`). */
function fakeClock(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

type Received = { socket: number; method: string; id: number; params: unknown };

/**
 * Stands in for the runner's end of each connection the link opens. A connection opened while
 * `mode` is `up` opens and has `runner/status` answered with `status`, unless the test made its
 * socket silent;
 * one opened while it is `refuse` is refused at once, and while `hang` never opens. `received`
 * lists every request the link wrote, by socket.
 */
function fakeRunner() {
  const runner = {
    mode: "up" as "up" | "refuse" | "hang",
    sockets: [] as net.Socket[],
    received: [] as Received[],
    silent: new Set<net.Socket>(),
    /** The answer to `runner/status`: its result, or an error. */
    status: { result: status } as
      | { result: unknown }
      | { error: { code: number; message: string } },
    /** Answers the request with `id` on the latest socket. */
    answer(id: number, result: unknown): void {
      const socket = runner.sockets.at(-1);
      socket?.emit(
        "data",
        Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`),
      );
    },
    /** What the link wrote on the latest socket. */
    latest(): [string, unknown][] {
      const socket = runner.sockets.length - 1;
      return runner.received
        .filter((message) => message.socket === socket)
        .map(({ method, params }) => [method, params]);
    },
  };
  vi.spyOn(net, "createConnection").mockImplementation(() => {
    const socket = new net.Socket();
    const index = runner.sockets.push(socket) - 1;
    socket.write = ((line: string) => {
      const message = JSON.parse(line);
      runner.received.push({ socket: index, ...message });
      if (message.method === "runner/status" && !runner.silent.has(socket))
        queueMicrotask(() =>
          socket.emit(
            "data",
            Buffer.from(
              `${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...runner.status })}\n`,
            ),
          ),
        );
      return true;
    }) as typeof socket.write;
    const mode = runner.mode;
    if (mode === "up") queueMicrotask(() => socket.emit("connect"));
    if (mode === "refuse")
      queueMicrotask(() => socket.destroy(new Error("connect ECONNREFUSED")));
    return socket;
  });
  return runner;
}

const status = {
  protocolVersion: PROTOCOL_VERSION,
  runnerVersion: "0.0.0",
  capabilities: [],
  runnerId: "r1",
  processId: "p1",
  modelReady: true,
};

function startLink() {
  const states: Connection[] = [];
  const replies: RunnerReply<ClientMethod>[] = [];
  const link = createRunnerLink({
    appVersion: "0.0.0",
    endpoint: () => ({ host: "devbox", port: 4711 }),
    onConnection: (connection) => states.push(connection),
    onEvent: () => {},
  });
  link.start();
  return {
    link,
    states,
    replies,
    request: (method: ClientMethod, params: unknown) =>
      link.request(method, params, (reply) => replies.push(reply)),
  };
}

const message = {
  submissionId: "s1",
  threadId: "t1",
  text: "Hello",
};

// From the first release app and host update apart, so a newer host must not be refused, and the
// side outside the other's window is named, because only updating that side helps.
test.each([
  {
    host: "newer, with a capability this app does not know",
    status: {
      result: {
        ...status,
        protocolVersion: PROTOCOL_VERSION + 1,
        capabilities: ["later"],
      },
    },
    connection: { state: "ready", runner: { capabilities: ["later"] } },
  },
  {
    host: "just below the protocol window",
    status: {
      result: { ...status, protocolVersion: MIN_PROTOCOL_VERSION - 1 },
    },
    connection: { state: "unavailable", reason: "hostOutdated", retryAt: null },
  },
  {
    host: "of protocol 52, with a separate thread for each run",
    status: { result: { ...status, protocolVersion: 52 } },
    connection: { state: "unavailable", reason: "hostOutdated", retryAt: null },
  },
  {
    // The reply of the host before the window, word for word: it had no `capabilities`.
    host: "of protocol 50, before the window",
    status: {
      result: {
        protocolVersion: 50,
        runnerVersion: "0.1.0",
        runnerId: "r1",
        processId: "p1",
        modelReady: true,
      },
    },
    connection: { state: "unavailable", reason: "hostOutdated", retryAt: null },
  },
  {
    host: "refusing this app as too old",
    status: {
      error: { code: errorCodes.app_outdated, message: "Update the app." },
    },
    connection: { state: "unavailable", reason: "appOutdated", retryAt: null },
  },
])(
  "a host $host: the link tells the window, and retries only a host it accepted",
  async ({ status, connection }) => {
    fakeClock();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const runner = fakeRunner();
    runner.status = status;
    const { states } = startLink();
    await settle();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(states.at(-1)).toMatchObject(connection);
    expect(runner.sockets.length).toBe(1);
  },
);

// A host address that drops connections silently used to wait out the operating system's
// connect timeout on every attempt (minutes) before the agents view offered Change address.
test("a host that never accepts the connection is unavailable after the app's own deadline, and the link keeps trying", async () => {
  fakeClock();
  const runner = fakeRunner();
  runner.mode = "hang";
  const { states } = startLink();

  await vi.advanceTimersByTimeAsync(15_000);
  expect(states.at(-1)).toMatchObject({
    state: "unavailable",
    reason: "noAnswer",
  });

  const attempts = runner.sockets.length;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(runner.sockets.length).toBeGreaterThan(attempts + 10);
});

// A host restart under `just up` used to show Reconnecting… in the chat, and a send made
// meanwhile came back Not sent.
test("a runner that restarts stays out of the window's sight: a request made meanwhile waits for it, and a send in flight goes again with its submission ID", async () => {
  fakeClock();
  const runner = fakeRunner();
  const { states, replies, request } = startLink();
  await settle();
  request("turn/start", message);
  await settle();

  runner.mode = "refuse";
  runner.sockets.at(-1)?.destroy();
  await settle();
  request("thread/list", { archived: false });
  runner.mode = "up";
  await vi.advanceTimersByTimeAsync(1000);
  await settle();

  expect(states.map(({ state }) => state)).toEqual([
    "starting",
    "connecting",
    "ready",
    "ready",
  ]);
  expect(runner.latest()).toEqual([
    [
      "runner/status",
      { appVersion: "0.0.0", protocolVersion: PROTOCOL_VERSION },
    ],
    ["turn/start", message],
    ["thread/list", { archived: false }],
  ]);
  const resent = runner.received.at(-2);
  runner.answer(Number(resent?.id), { threadId: "t1", turnId: "u1" });
  expect(replies).toEqual([
    { outcome: "result", result: { threadId: "t1", turnId: "u1" } },
  ]);
});

// A request whose handler stalled kept its page's reply waiting in the link after the window
// reloaded, for as long as the runner stayed connected.
test("the requests of a page that has gone are forgotten, apart from a send, which still goes when the runner is back", async () => {
  fakeClock();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const runner = fakeRunner();
  const { link, replies } = startLink();
  const ask = (page: string, method: ClientMethod, params: unknown) =>
    link.request(method, params, (reply) => replies.push(reply), page);
  await settle();

  // On its way when the page goes: its answer reaches no one.
  ask("page-1", "agent/list", {});
  await settle();
  link.forget("page-1");
  runner.answer(Number(runner.received.at(-1)?.id), { agents: [] });
  expect(replies).toEqual([]);

  // Waiting for a restarting runner when the page goes: only the send goes.
  ask("page-2", "turn/start", message);
  await settle();
  runner.mode = "refuse";
  runner.sockets.at(-1)?.destroy();
  await settle();
  ask("page-2", "thread/list", { archived: false });
  link.forget("page-2");
  runner.mode = "up";
  await vi.advanceTimersByTimeAsync(1000);
  await settle();
  expect(runner.latest()).toEqual([
    [
      "runner/status",
      { appVersion: "0.0.0", protocolVersion: PROTOCOL_VERSION },
    ],
    ["turn/start", message],
  ]);
});

test("a runner away for 15 seconds is unavailable, what waited is answered, and the link keeps trying until it is back", async () => {
  fakeClock();
  const runner = fakeRunner();
  const { states, replies, request } = startLink();
  await settle();
  request("turn/start", message);
  await settle();

  runner.mode = "refuse";
  runner.sockets.at(-1)?.destroy();
  await settle();
  request("thread/list", { archived: false });
  await vi.advanceTimersByTimeAsync(14_999);
  expect(states.at(-1)?.state).toBe("ready");
  expect(replies).toEqual([]);

  await vi.advanceTimersByTimeAsync(1);
  expect(states.at(-1)).toMatchObject({
    state: "unavailable",
    reason: "noAnswer",
  });
  // The send may have run; the list never left.
  expect(replies).toEqual([{ outcome: "noReply" }, { outcome: "notSent" }]);

  await vi.advanceTimersByTimeAsync(10 * 60_000);
  runner.mode = "up";
  await vi.advanceTimersByTimeAsync(30_000);
  await settle();
  expect(states.at(-1)?.state).toBe("ready");
});

// The connection banner says when the next attempt is.
test("an unavailable runner's connection says when the link tries again, and that it is trying meanwhile", async () => {
  fakeClock();
  vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const runner = fakeRunner();
  runner.mode = "refuse";
  const { states } = startLink();
  // Attempts at 0, 1, 3, 7 and 15 seconds; at 15 seconds the window hears, during an attempt.
  await vi.advanceTimersByTimeAsync(15_000);
  await settle();
  const shown = states.filter(({ state }) => state === "unavailable");
  expect(shown.at(-1)).toEqual({
    state: "unavailable",
    reason: "noAnswer",
    retryAt: 1_000_000 + 15_000,
  });

  // The next attempt is under way, then waits the longest wait.
  await vi.advanceTimersByTimeAsync(15_000);
  await settle();
  expect(states.slice(-2)).toEqual([
    { state: "unavailable", reason: "noAnswer", retryAt: null },
    { state: "unavailable", reason: "noAnswer", retryAt: 1_000_000 + 30_000 },
  ]);
});

// Try again used to show Starting… again, so the banner went while the runner was still away.
test("Try again keeps an unavailable runner unavailable, trying, until it is back", async () => {
  fakeClock();
  vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const runner = fakeRunner();
  runner.mode = "refuse";
  const { link, states } = startLink();
  await vi.advanceTimersByTimeAsync(15_000);
  await settle();

  const before = states.length;
  link.reconnect();
  await settle();
  expect(states.slice(before)).toEqual([
    { state: "unavailable", reason: "noAnswer", retryAt: null },
    { state: "unavailable", reason: "noAnswer", retryAt: 1_000_000 + 1000 },
  ]);

  runner.mode = "up";
  link.reconnect();
  await settle();
  expect(states.at(-1)?.state).toBe("ready");
});

// TCP alone never notices a path that died without a word, such as to a machine on the tailnet
// that went to sleep: the app stayed Connected while nothing arrived.
test("a connection that stops answering is replaced out of sight after an unanswered ping", async () => {
  fakeClock();
  const runner = fakeRunner();
  const { states } = startLink();
  await settle();
  const first = runner.sockets[0] as net.Socket;
  runner.silent.add(first);

  await vi.advanceTimersByTimeAsync(20_000);
  await settle();

  expect(first.destroyed).toBe(true);
  expect(runner.sockets).toHaveLength(2);
  expect(states.map(({ state }) => state)).toEqual([
    "starting",
    "connecting",
    "ready",
    "ready",
  ]);
});
