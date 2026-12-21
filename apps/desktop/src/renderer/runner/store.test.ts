import {
  type Activity,
  type Agent,
  type ClientMethod,
  DEFAULT_AGENT_FEATURES,
  errorCodes,
  type FollowUpItem,
  type ForwardedMessage,
  MAX_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  type RequestItem,
  type Routine,
  type RunnerNotification,
  type Thread,
  type ThreadEvent,
  type ThreadSnapshot,
  type Turn,
} from "@yourterms/protocol";
import { expect, test, vi } from "vitest";
import type {
  Connection,
  RunnerBridge,
  RunnerReply,
} from "../../preload/bridge.ts";
import { type OpenThread, shownTurn } from "./projection.ts";
import { pendingSend, type Submission, unsentSends } from "./sends.ts";
import { createRunnerStore, languageKey, type RunnerStore } from "./store.ts";

type Sent = {
  method: ClientMethod;
  params: unknown;
  answer: (reply: RunnerReply<ClientMethod>) => void;
};

// The window's animation frames, run by `nextFrame`: a store tells the window of streamed deltas
// at the next one.
const frames: FrameRequestCallback[] = [];
vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
  frames.push(callback),
);
function nextFrame(): void {
  for (const callback of frames.splice(0)) callback(0);
}

// The window's localStorage, which outlives a store as it outlives the window.
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

// Stands in for window.host: records each request and lets the test answer it and push
// connection changes and runner notifications. A store on the same `storage` is the app after a
// restart.
function fakeRunner(storage = memoryStorage()) {
  const sent: Sent[] = [];
  let connect: (connection: Connection) => void = () => {};
  let notify: (notification: RunnerNotification) => void = () => {};
  const bridge: RunnerBridge = {
    request: (method, params) =>
      new Promise((resolve) => {
        sent.push({ method, params, answer: resolve as Sent["answer"] });
      }),
    onConnection(listener) {
      connect = listener;
      return () => {};
    },
    onEvent(listener) {
      notify = listener;
      return () => {};
    },
    reconnect() {},
  };
  let ids = 0;
  const store = createRunnerStore(bridge, () => `s${++ids}`, storage);
  return {
    store,
    sent: (method: ClientMethod) => sent.filter((s) => s.method === method),
    ready: (runnerId = "r1", modelReady = true) =>
      connect({
        state: "ready",
        runner: {
          protocolVersion: 1,
          runnerVersion: "0.0.0",
          capabilities: [],
          runnerId,
          processId: "p1",
          modelReady,
        },
      }),
    lose: () =>
      connect({ state: "unavailable", reason: "noAnswer", retryAt: null }),
    /** The reply `i2` as event `seq` gives it whole. */
    reply: (seq: number, text: string) =>
      notify({
        method: "thread/event",
        params: {
          threadId: "t1",
          seq,
          event: {
            type: "item/completed",
            turnId: "u1",
            item: { type: "agentMessage", id: "i2", text },
          },
        },
      }),
    /** Text streamed into `itemId` (the reply `i2`) from `offset` on. */
    delta: (offset: number, delta: string, itemId = "i2") =>
      notify({
        method: "thread/delta",
        params: { threadId: "t1", turnId: "u1", itemId, offset, delta },
      }),
    emit: (seq: number, event: ThreadEvent) =>
      notify({
        method: "thread/event",
        params: { threadId: "t1", seq, event },
      }),
    notify: (notification: RunnerNotification) => notify(notification),
  };
}

const turn: Turn = {
  id: "u1",
  submissionId: "earlier",
  modelId: "m1",
  status: "inProgress",
  startedAt: 1,
  items: [
    { type: "userMessage", id: "i1", text: "Hello" },
    { type: "agentMessage", id: "i2", text: "" },
  ],
};

const snapshot: ThreadSnapshot = {
  thread: {
    id: "t1",
    title: "Hello",
    agentId: "a1",
    modelId: "m1",
    pinned: false,
    archived: false,
    activeTurnId: "u1",
    openCards: 0,
    openQuestions: 0,
    runningTasks: 0,
    lastMessage: null,
    createdAt: 1,
    lastActivityAt: 1,
    parent: null,
    replies: 0,
    repliers: [],
    unreadFrom: null,
    hasReply: false,
    failed: false,
    failedThreads: 0,
  },
  turns: [turn],
  earlier: null,
  live: [],
  asOfSeq: 2,
  threads: [],
  parent: null,
};

const agent = (id: string): Agent => ({
  id,
  name: `Agent ${id}`,
  color: "amber",
  chatId: `chat-${id}`,
  modelId: "m1",
  compactAt: null,
  features: DEFAULT_AGENT_FEATURES,
  primary: false,
  pinned: false,
  hidden: false,
  archived: false,
  unread: 0,
  failed: false,
  signIns: 0,
  createdAt: 1,
});

// Lets the store's awaited replies run; no timers.
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Thread t1 at seq 6 with its first turn completed: ready for the next message. */
const idleSnapshot: ThreadSnapshot = {
  thread: { ...snapshot.thread, activeTurnId: null },
  turns: [
    {
      ...turn,
      status: "completed",
      completedAt: 2,
      items: [
        { type: "userMessage", id: "i1", text: "Hello" },
        { type: "agentMessage", id: "i2", text: "Hi" },
      ],
    },
  ],
  earlier: null,
  live: [],
  asOfSeq: 6,
  threads: [],
  parent: null,
};

/** A ready runner with thread t1 open, by default at seq 2 with its reply empty so far. */
async function openThread(opened = snapshot, storage = memoryStorage()) {
  const runner = fakeRunner(storage);
  runner.ready();
  runner.store.openThread("t1");
  runner
    .sent("thread/subscribe")[0]
    ?.answer({ outcome: "result", result: { snapshot: opened } });
  await settle();
  return runner;
}

/** The reply's text as the window shows it, streamed text included. */
function replyText(runner: ReturnType<typeof fakeRunner>): string | undefined {
  const open = runner.store.getState().open.t1;
  const turn = open?.turns[0];
  const item = turn && shownTurn(open.streamed, turn).items[1];
  return item?.type === "agentMessage" ? item.text : undefined;
}

// The runner keeps the member's language per connection.
test("every Ready tells the runner the saved language, and a change is told at once when Ready", () => {
  const storage = memoryStorage();
  const fake = fakeRunner(storage);
  const told = () =>
    fake.sent("runner/setLanguage").map(({ params }) => params);
  fake.ready();
  expect(told()).toEqual([{ language: null }]);

  storage.setItem(languageKey, "fr");
  fake.store.languageChanged();
  expect(told()).toEqual([{ language: null }, { language: "fr" }]);

  // Not Ready: the change waits for the next Ready, which sends it.
  fake.lose();
  storage.setItem(languageKey, "nl");
  fake.store.languageChanged();
  expect(told()).toHaveLength(2);
  fake.ready();
  expect(told().at(-1)).toEqual({ language: "nl" });

  // Automatic is saved as no language.
  storage.setItem(languageKey, "");
  fake.store.languageChanged();
  expect(told().at(-1)).toEqual({ language: null });
});

test("events apply in sequence and a repeated or older seq is ignored", async () => {
  const runner = await openThread();

  runner.reply(3, "Hel");
  runner.reply(3, "Repeated");
  runner.reply(2, "Stale");
  runner.reply(4, "Hello");

  expect(replyText(runner)).toBe("Hello");
  expect(runner.store.getState().open.t1?.lastSeq).toBe(4);
});

test("a turn's end keeps the items its events brought, since it carries none", async () => {
  const runner = await openThread();

  runner.reply(3, "Hello");
  runner.emit(4, {
    type: "turn/completed",
    turn: {
      id: "u1",
      submissionId: "earlier",
      modelId: "m1",
      startedAt: 1,
      status: "completed",
      completedAt: 2,
    },
  });

  expect(runner.store.getState().open.t1?.turns[0]).toMatchObject({
    status: "completed",
    items: [{ text: "Hello" }, { text: "Hello" }],
  });
});

// Rendering the window once per delta fell behind a fast reply, holding its text back.
test("a burst of deltas tells the window once, at the next frame, with all of them", async () => {
  const runner = await openThread();
  let told = 0;
  runner.store.subscribe(() => told++);

  runner.delta(0, "Hel");
  runner.delta(3, "lo");
  expect(told).toBe(0);
  nextFrame();

  expect(told).toBe(1);
  expect(replyText(runner)).toBe("Hello");
});

test("a gap keeps the last state and catches up once, after the last applied seq, syncing until the replay's last event", async () => {
  const runner = await openThread();
  runner.reply(3, "A");

  runner.reply(5, "ABC");
  runner.reply(6, "ABCD");

  expect(replyText(runner)).toBe("A");
  expect(runner.store.getState().open.t1?.syncing).toBe(true);
  expect(runner.sent("thread/subscribe").map((s) => s.params)).toEqual([
    { threadId: "t1", afterSeq: null },
    { threadId: "t1", afterSeq: 3 },
  ]);

  runner.sent("thread/subscribe")[1]?.answer({
    outcome: "result",
    result: { snapshot: null, lastSeq: 6 },
  });
  await settle();
  // The reply comes before its replay, so the thread is not caught up until event 6.
  expect(runner.store.getState().open.t1?.syncing).toBe(true);
  runner.reply(4, "AB");
  runner.reply(5, "ABC");
  expect(runner.store.getState().open.t1?.syncing).toBe(true);
  runner.reply(6, "ABCD");
  runner.reply(5, "ABC");

  expect(replyText(runner)).toBe("ABCD");
  expect(runner.store.getState().open.t1?.syncing).toBe(false);
});

test("after a reconnect the open thread subscribes again after its last applied seq", async () => {
  const runner = await openThread();
  runner.reply(3, "Hi");

  runner.lose();
  expect(runner.store.getState().open.t1?.syncing).toBe(true);
  runner.ready();

  expect(runner.sent("thread/subscribe").at(-1)?.params).toEqual({
    threadId: "t1",
    afterSeq: 3,
  });
});

// A runner restart used to flash Updating chat… and hold Send while the open chat caught up,
// although the link had kept the loss out of sight.
test("after a loss the window never saw, the open thread catches up without syncing", async () => {
  const runner = await openThread();
  runner.reply(3, "Hi");

  runner.ready();
  expect(runner.store.getState().open.t1?.syncing).toBe(false);
  expect(runner.sent("thread/subscribe").at(-1)?.params).toEqual({
    threadId: "t1",
    afterSeq: 3,
  });
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({
      outcome: "result",
      result: { snapshot: null, lastSeq: 3 },
    });
  await settle();
  runner.delta(2, " there");
  nextFrame();

  expect(replyText(runner)).toBe("Hi there");
  expect(runner.store.getState().open.t1?.syncing).toBe(false);
});

test("a reconnect's baseline gives back the text the window missed, though it missed no event, and live deltas go on from it", async () => {
  const runner = await openThread();
  runner.delta(0, "Hel");

  runner.lose();
  runner.ready();
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 2 } });
  await settle();
  runner.delta(0, "Hello, wor");
  runner.delta(10, "ld");
  nextFrame();

  expect(replyText(runner)).toBe("Hello, world");
  expect(runner.store.getState().open.t1?.lastSeq).toBe(2);
});

test("a snapshot holds the text so far, the next delta goes on from it, and one past the text's end changes nothing", async () => {
  const runner = await openThread({
    ...snapshot,
    turns: [
      {
        ...turn,
        items: [
          { type: "userMessage", id: "i1", text: "Hello" },
          { type: "agentMessage", id: "i2", text: "Hel" },
        ],
      },
    ],
  });

  runner.delta(3, "lo");
  runner.delta(9, " there");
  nextFrame();

  expect(replyText(runner)).toBe("Hello");
});

test("a chat opened again catches up from its cursor, and a delta applies while it does", async () => {
  const runner = await openThread();
  runner.delta(0, "Hi");
  runner.store.openThread("t2");
  runner.store.openThread("t1");

  expect(runner.store.getState().open.t1?.syncing).toBe(true);
  expect(runner.sent("thread/subscribe").at(-1)?.params).toEqual({
    threadId: "t1",
    afterSeq: 2,
  });
  runner.delta(2, " there");
  nextFrame();
  expect(replyText(runner)).toBe("Hi there");
});

test("a surrogate pair split across two deltas makes one character", async () => {
  const runner = await openThread();

  runner.delta(0, "Smile \ud83d");
  runner.delta(7, "\ude00");
  nextFrame();

  expect(replyText(runner)).toBe("Smile 😀");
});

// A runner that crashed kept none of the text it streamed into an unfinished reply.
test("a window that showed text a crashed runner lost shows the reply as the restarted runner settled it", async () => {
  const runner = await openThread();
  runner.delta(0, "Partial");

  runner.ready();
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 4 } });
  await settle();
  runner.reply(3, "");
  runner.emit(4, {
    type: "turn/completed",
    turn: {
      id: "u1",
      submissionId: "earlier",
      modelId: "m1",
      startedAt: 1,
      status: "interrupted",
      reason: "process_lost",
      completedAt: 2,
    },
  });

  expect(replyText(runner)).toBe("");
  expect(runner.store.getState().open.t1?.turns[0]?.status).toBe("interrupted");
});

test("an unanswered send is checked after reconnecting, and Retry delivery repeats it with the same ID until it is accepted", async () => {
  const runner = await openThread(idleSnapshot);
  const pending = () => pendingSend(runner.store.getState(), "t1")?.state;

  const first = runner.store.sendMessage({
    threadId: "t1",
    text: "Go on",
  });
  expect(pending()).toBe("sending");
  runner.sent("turn/start")[0]?.answer({ outcome: "noReply" });
  runner.lose();
  await settle();
  expect(pending()).toBe("checking");

  // Back, and the thread caught up without the turn: only a repeat can tell.
  runner.ready();
  expect(pending()).toBe("checking");
  runner
    .sent("thread/subscribe")[1]
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 6 } });
  await settle();
  expect(pending()).toBe("unconfirmed");

  runner.store.retryDelivery(first);
  runner.sent("turn/start")[1]?.answer({
    outcome: "result",
    result: { threadId: "t1", turnId: "u2" },
  });
  await settle();
  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    state: "starting",
    turnId: "u2",
  });
  runner.emit(7, {
    type: "turn/started",
    turn: {
      id: "u2",
      submissionId: first,
      modelId: "m1",
      status: "inProgress",
      startedAt: 3,
      items: [{ type: "userMessage", id: "i3", text: "Go on" }],
    },
  });
  expect(pending()).toBeUndefined();

  const second = runner.store.sendMessage({
    threadId: "t1",
    text: "Go on",
  });
  expect(runner.sent("turn/start").map((s) => s.params)).toEqual([
    { submissionId: first, threadId: "t1", text: "Go on" },
    { submissionId: first, threadId: "t1", text: "Go on" },
    { submissionId: second, threadId: "t1", text: "Go on" },
  ]);
});

// The turn's event came before the answer was lost, and the reconnect replayed nothing: the
// visible turn's send stayed unconfirmed and blocked the composer.
test("a send whose turn/started arrives before its answer is lost stays accepted", async () => {
  const runner = await openThread(idleSnapshot);
  const id = runner.store.sendMessage({
    threadId: "t1",
    text: "Go on",
  });

  runner.emit(7, {
    type: "turn/started",
    turn: {
      id: "u2",
      submissionId: id,
      modelId: "m1",
      status: "inProgress",
      startedAt: 3,
      items: [{ type: "userMessage", id: "i3", text: "Go on" }],
    },
  });
  runner.sent("turn/start")[0]?.answer({ outcome: "noReply" });
  runner.lose();
  await settle();
  runner.ready();
  runner
    .sent("thread/subscribe")[1]
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 7 } });
  await settle();

  // Settled, so the window lets go of it.
  expect(runner.store.getState().submissions[id]).toBeUndefined();
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
});

// Every accepted send kept its frozen text for the window's whole session (performance review,
// Astra's finding 11).
test("once a chat shows a send's turn, the window lets go of it, keeps the chat's refused earlier send until removed, and keeps the other chats' unsettled ones", async () => {
  const runner = await openThread(idleSnapshot);
  const elsewhere = runner.store.sendMessage({
    threadId: "t9",
    text: "Other chat",
  });
  const refused = runner.store.sendMessage({
    threadId: "t1",
    text: "First",
  });
  runner.sent("turn/start")[1]?.answer({
    outcome: "error",
    error: { code: errorCodes.thread_busy, message: "Busy." },
  });
  await settle();
  const id = runner.store.sendMessage({
    threadId: "t1",
    text: "Again",
  });
  runner.sent("turn/start")[2]?.answer({
    outcome: "result",
    result: { threadId: "t1", turnId: "u2" },
  });
  await settle();
  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    submissionId: id,
    state: "starting",
  });

  runner.emit(7, {
    type: "turn/started",
    turn: { ...turn, id: "u2", submissionId: id, startedAt: 3 },
  });

  expect(Object.keys(runner.store.getState().submissions)).toEqual([
    elsewhere,
    refused,
  ]);
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  runner.store.removeSend(refused);
  expect(Object.keys(runner.store.getState().submissions)).toEqual([elsewhere]);
});

test("two drafts at one message accept independently in either order and neither is a chat send", async () => {
  const runner = await openThread(idleSnapshot);
  const parent = { threadId: "t1", itemId: "i1" };
  const first = runner.store.startThread("t1", "first", {
    agentId: "a1",
    text: "Compare the vans",
    parent,
  });
  runner.store.startThread("t1", "second", {
    agentId: "a1",
    text: "Compare the movers",
    parent,
  });
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  runner
    .sent("thread/start")[1]
    ?.answer({ outcome: "result", result: { threadId: "t3", turnId: "u3" } });
  await settle();
  expect(runner.store.getState().started).toEqual({
    second: { chatId: "t1", threadId: "t3" },
  });
  expect(pendingSend(runner.store.getState(), "first")?.submissionId).toBe(
    first,
  );
  runner.store.takeStarted("second");
  runner
    .sent("thread/start")[0]
    ?.answer({ outcome: "result", result: { threadId: "t2", turnId: "u2" } });
  await settle();
  expect(runner.store.getState().started).toEqual({
    first: { chatId: "t1", threadId: "t2" },
  });
  expect(pendingSend(runner.store.getState(), "first")).toBeNull();
});

test.each([
  [errorCodes.invalid_params, 16, "thread.cannotContinue"],
  [errorCodes.not_found, 16, "thread.cannotContinue"],
  [errorCodes.thread_archived, 16, "error.threadArchived"],
  [errorCodes.invalid_params, MAX_TEXT_LENGTH + 1, "error.messageTooLong"],
] as const)(
  "a rejected continuation (%i, %i characters) gives the reason %s",
  async (code, length, reason) => {
    const runner = await openThread(idleSnapshot);
    runner.store.startThread("t1", "draft", {
      agentId: "a1",
      parent: { threadId: "t1", itemId: "i1" },
      text: "x".repeat(length),
    });
    runner.sent("thread/start")[0]?.answer({
      outcome: "error",
      error: { code, message: "Refused." },
    });
    await settle();
    expect(pendingSend(runner.store.getState(), "draft")).toMatchObject({
      state: "notSent",
      reason,
    });
  },
);

test.each([
  {
    state: "rejected",
    reply: {
      outcome: "error",
      error: { code: errorCodes.thread_archived, message: "Archived." },
    },
  },
  {
    state: "withdrawn",
    reply: {
      outcome: "error",
      error: { code: errorCodes.submission_withdrawn, message: "Withdrawn." },
    },
  },
  { state: "notSent", reply: { outcome: "notSent" } },
] as const)(
  "a $state first send still in the journal follows the accepted thread across a restart until removed",
  async ({ state, reply }) => {
    const storage = memoryStorage();
    const runner = fakeRunner(storage);
    runner.ready();
    const refused = runner.store.startThread("chat", "draft", {
      agentId: "a1",
      text: "First version",
    });
    runner.sent("thread/start")[0]?.answer(reply);
    await settle();
    runner.store.startThread("chat", "draft", {
      agentId: "a1",
      text: "Second version",
    });
    runner.sent("thread/start")[1]?.answer({
      outcome: "result",
      result: { threadId: "t9", turnId: "u9" },
    });
    await settle();
    expect(unsentSends(runner.store.getState(), "draft")).toEqual([]);
    expect(unsentSends(runner.store.getState(), "t9")).toMatchObject([
      { id: refused },
    ]);
    const after = fakeRunner(storage);
    after.ready();
    expect(pendingSend(after.store.getState(), "t9")).toBeNull();
    expect(unsentSends(after.store.getState(), "t9")).toMatchObject([
      {
        id: refused,
        status: { state },
        request: { params: { text: "First version" } },
      },
    ]);
    after.store.removeSend(refused);
    expect(storage.getItem("submissions:r1")).toBeNull();
  },
);

test("resetting a chat drops its unconfirmed thread starts from the journal, leaving the other chats alone", async () => {
  const storage = memoryStorage();
  const runner = fakeRunner(storage);
  runner.ready();
  runner.store.startThread("t1", "first", { agentId: "a1", text: "First" });
  runner.store.startThread("t2", "other", { agentId: "a2", text: "Other" });
  runner.notify({
    method: "thread/deleted",
    params: { threadId: "t1", parent: null },
  });
  const after = fakeRunner(storage);
  after.ready();
  expect(pendingSend(after.store.getState(), "first")).toBeNull();
  expect(pendingSend(after.store.getState(), "other")?.text).toBe("Other");
});

test("a fresh thread uses its first line for a long message sent as a file, and restores a refusal only in its own draft", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  runner.sent("thread/list")[0]?.answer({
    outcome: "result",
    result: { threads: [{ ...snapshot.thread, agentId: "a1" }] },
  });
  await settle();
  const long = `    Compare the vans\n${"    Long notes.\n".repeat(20)}`;

  runner.store.startThread("t1", "new", {
    agentId: "a1",
    text: long,
  });
  runner.sent("thread/start")[0]?.answer(tooLong);
  await settle();
  runner.sent("file/upload")[0]?.answer({
    outcome: "result",
    result: {
      file: {
        id: "f1",
        name: "message.txt",
        path: "/workspace/attachments/f1/message.txt",
        size: long.length,
        mediaType: "text/plain",
      },
    },
  });
  await settle();
  expect(runner.sent("thread/start")[1]?.params).toHaveProperty(
    "text",
    expect.stringMatching(
      /^Compare the vans\n\nMy message is in the attached file message\.txt/,
    ),
  );
  runner.sent("thread/start")[1]?.answer({
    outcome: "error",
    error: { code: errorCodes.thread_archived, message: "Archived." },
  });
  await settle();

  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  const refused = pendingSend(runner.store.getState(), "new");
  expect(refused).toMatchObject({
    state: "notSent",
    text: long,
    draft: long,
  });
});

// Retry delivery was offered after a reconnect, but Stop was not.
test("a send whose answer was lost can still be stopped by its submission ID", async () => {
  const runner = await openThread(idleSnapshot);
  runner.store.sendMessage({ threadId: "t1", text: "Go on" });
  runner.sent("turn/start")[0]?.answer({ outcome: "noReply" });
  await settle();

  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    state: "unconfirmed",
    stoppable: true,
  });
});

// The send lived only in memory, so quitting before the runner answered lost the message and
// its Retry delivery.
test("a message without an answer comes back after a restart, unconfirmed and unsent, until Retry delivery repeats it", async () => {
  const storage = memoryStorage();
  const before = fakeRunner(storage);
  before.ready();
  const id = before.store.sendMessage({
    threadId: "t1",
    text: "Hello",
  });

  const after = fakeRunner(storage);
  after.ready();
  expect(pendingSend(after.store.getState(), "t1")).toMatchObject({
    submissionId: id,
    text: "Hello",
    state: "unconfirmed",
    stoppable: true,
  });
  expect(after.sent("turn/start")).toEqual([]);

  after.store.retryDelivery(id);
  expect(after.sent("turn/start").map((s) => s.params)).toEqual([
    { submissionId: id, threadId: "t1", text: "Hello" },
  ]);
});

// The card shows from the window's copy until the turn holds the runner's.
test("a forward without an answer comes back after a restart with its card, and Retry delivery forwards it again", async () => {
  const storage = memoryStorage();
  const before = fakeRunner(storage);
  before.ready();
  const card: ForwardedMessage = {
    sender: "agent",
    author: { name: "Bea", color: "teal" },
    agent: { id: "a2", name: "Bea", color: "teal" },
    threadId: "t2",
    turnId: "u9",
    itemId: "i9",
    inThread: false,
    text: "Here is the plan.",
    at: 1,
  };
  const forward = {
    threadId: "t2",
    itemId: "i9",
    member: { name: "", color: "stone" as const },
  };
  const id = before.store.sendMessage(
    { threadId: "t1", text: "", forward },
    [],
    card,
  );

  const after = fakeRunner(storage);
  after.ready();
  expect(pendingSend(after.store.getState(), "t1")).toMatchObject({
    submissionId: id,
    text: "",
    state: "unconfirmed",
    forwarded: card,
  });
  after.store.retryDelivery(id);
  expect(after.sent("turn/start").map((s) => s.params)).toEqual([
    {
      submissionId: id,
      threadId: "t1",
      text: "",
      forward,
    },
  ]);
});

// A forward has no files of its own, so a note and quote too long for the model are refused as
// they are, never sent again as an uploaded file the host would refuse beside the forward.
test("a forward refused as too long stays refused, uploading nothing", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  // The chat is an agent's, where a plain message too long would go as a file.
  runner.sent("thread/list")[0]?.answer({
    outcome: "result",
    result: { threads: [{ ...snapshot.thread, agentId: "a1" }] },
  });
  await settle();
  const id = runner.store.sendMessage({
    threadId: "t1",
    text: "Look",
    forward: {
      threadId: "t2",
      itemId: "i9",
      member: { name: "", color: "stone" },
    },
  });
  runner.sent("turn/start")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.text_too_long, message: "Too long." },
  });
  await settle();
  expect(runner.store.getState().submissions[id]?.status).toMatchObject({
    state: "rejected",
    error: { code: errorCodes.text_too_long },
  });
  expect(runner.sent("file/upload")).toEqual([]);
  expect(runner.sent("turn/start")).toHaveLength(1);
});

// A released thread pane kept its text by the message it hung on, including before its first send.
const replyThread = {
  ...idleSnapshot.thread,
  id: "branch",
  ownerChatId: "t1",
  parent: { threadId: "t1", itemId: "i1" },
};

test("a saved thread takes the old reply box and both kinds of recovery copy, even when opened before its source", async () => {
  const storage = memoryStorage();
  storage.setItem("draft:r1:reply:i1", "Next message");
  storage.setItem("recovery-copy:draft:r1:reply:i1", '"Newest"');
  storage.setItem("recovery-copies:draft:r1:reply:i1", '["Earlier"]');
  const runner = fakeRunner(storage);
  runner.ready();
  runner.store.openThread("branch");
  runner.sent("thread/subscribe")[0]?.answer({
    outcome: "result",
    result: { snapshot: { ...idleSnapshot, thread: replyThread, turns: [] } },
  });
  await settle();
  runner.sent("thread/headers")[0]?.answer({
    outcome: "result",
    result: { threads: [replyThread] },
  });
  await settle();
  expect(storage.getItem("draft:r1:branch")).toBe("Next message");
  expect(storage.getItem("recovery-copy:draft:r1:branch")).toBe('"Newest"');
  expect(storage.getItem("recovery-copies:draft:r1:branch")).toBe(
    '["Earlier"]',
  );
  expect(storage.getItem("draft:r1:reply:i1")).toBeNull();
});

test.each([
  { reason: "no matching thread", threads: [] },
  {
    reason: "several matching threads",
    threads: [replyThread, { ...replyThread, id: "second" }],
  },
  {
    reason: "a newer draft",
    threads: [replyThread],
    initial: { "draft:r1:branch": "Keep me" },
  },
])(
  "an old recovery copy stays a separate draft across reloads with $reason",
  async ({ threads, initial }) => {
    const storage = memoryStorage(initial);
    const newer = storage.getItem("draft:r1:branch");
    storage.setItem("recovery-copy:draft:r1:reply:i1", '"Earlier"');
    await openThread({ ...idleSnapshot, threads }, storage);
    // Another window has since left just one thread on the same message.
    await openThread({ ...idleSnapshot, threads: [replyThread] }, storage);
    const drafts = JSON.parse(storage.getItem("thread-drafts:r1:t1") ?? "[]");
    expect(drafts).toMatchObject([
      { chatId: "t1", parentRef: replyThread.parent },
    ]);
    expect(storage.getItem(`recovery-copy:draft:r1:${drafts[0].id}`)).toBe(
      '"Earlier"',
    );
    expect(storage.getItem("draft:r1:branch")).toBe(newer);
    expect(storage.getItem("recovery-copy:draft:r1:branch")).toBeNull();
  },
);

test("a first send saved without a draft ID reopens with its next message and retries only on request, unchanged", async () => {
  const storage = memoryStorage();
  const params = {
    submissionId: "first",
    agentId: "a1",
    text: "Make it shorter",
    parent: replyThread.parent,
    alsoToChat: true,
  };
  storage.setItem(
    "submissions:r1",
    JSON.stringify([
      {
        id: "first",
        request: { method: "thread/start", params },
        status: { state: "sending" },
        stopping: false,
      },
    ]),
  );
  storage.setItem("draft:r1:reply:i1", "After that");
  const runner = await openThread(
    { ...idleSnapshot, threads: [replyThread] },
    storage,
  );
  const drafts = JSON.parse(storage.getItem("thread-drafts:r1:t1") ?? "[]");
  expect(drafts).toMatchObject([{ chatId: "t1", parentRef: params.parent }]);
  const id = drafts[0].id;
  expect(storage.getItem(`draft:r1:${id}`)).toBe("After that");
  expect(pendingSend(runner.store.getState(), id)).toMatchObject({
    submissionId: "first",
    state: "unconfirmed",
  });
  expect(runner.sent("thread/start")).toHaveLength(0);
  runner.store.retryDelivery("first");
  expect(runner.sent("thread/start").map((send) => send.params)).toEqual([
    params,
  ]);
  runner.sent("thread/start")[0]?.answer({
    outcome: "result",
    result: { threadId: "branch", turnId: "u2" },
  });
  await settle();
  expect(runner.store.getState().started[id]).toEqual({
    chatId: "t1",
    threadId: "branch",
  });
  expect(storage.getItem("submissions:r1")).toBeNull();
});

test("an old Start a thread accepted in the chat settles its own draft into the thread the chat message names", async () => {
  const storage = memoryStorage();
  const params = {
    agentId: "a1",
    chat: "t1",
    text: "Hello",
    submissionId: "earlier",
  };
  storage.setItem(
    "submissions:r1",
    JSON.stringify([
      {
        id: "earlier",
        request: { method: "thread/start", params },
        status: { state: "uncertain" },
        stopping: false,
      },
    ]),
  );
  const runner = await openThread(
    {
      ...idleSnapshot,
      turns: [
        {
          ...turn,
          status: "completed",
          completedAt: 2,
          items: [
            {
              type: "userMessage",
              id: "i1",
              text: "Hello",
              startedThread: "branch",
            },
          ],
        },
      ],
    },
    storage,
  );
  expect(Object.values(runner.store.getState().started)).toEqual([
    { chatId: "t1", threadId: "branch" },
  ]);
  expect(storage.getItem("submissions:r1")).toBeNull();
});

test("a thread's first reply without an answer comes back after a restart at its message's place", async () => {
  const storage = memoryStorage();
  const before = fakeRunner(storage);
  before.ready();
  const id = before.store.startThread("chat-a1", "new", {
    agentId: "a1",
    text: "Make it shorter",
    parent: { threadId: "chat-a1", itemId: "i2" },
  });

  const after = fakeRunner(storage);
  after.ready();
  expect(pendingSend(after.store.getState(), "new")).toMatchObject({
    submissionId: id,
    text: "Make it shorter",
    state: "unconfirmed",
  });
  after.store.retryDelivery(id);
  expect(after.sent("thread/start").map((s) => s.params)).toMatchObject([
    { submissionId: id, text: "Make it shorter" },
  ]);
});

// With the window's storage full, Send threw before anything left and the window said nothing.
test("a send the window cannot save sends nothing and changes nothing, and the same text sends once there is room", async () => {
  const storage = memoryStorage();
  let full = true;
  const runner = await openThread(idleSnapshot, {
    ...storage,
    setItem(key, value) {
      if (full)
        throw new DOMException("Storage is full.", "QuotaExceededError");
      storage.setItem(key, value);
    },
  });
  const send = () =>
    runner.store.sendMessage({ threadId: "t1", text: "Go on" });

  expect(send).toThrow("Storage is full.");
  expect(runner.sent("turn/start")).toEqual([]);
  expect(runner.store.getState().submissions).toEqual({});
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();

  full = false;
  const id = send();
  expect(runner.sent("turn/start").map((s) => s.params)).toEqual([
    { submissionId: id, threadId: "t1", text: "Go on" },
  ]);
  expect(storage.getItem("submissions:r1")).toContain(id);
});

// A change to a send already on its way that did not fit left it Sending… for good.
test("a send whose later change cannot be saved still settles", async () => {
  const storage = memoryStorage();
  let full = false;
  const runner = await openThread(idleSnapshot, {
    ...storage,
    setItem(key, value) {
      if (full)
        throw new DOMException("Storage is full.", "QuotaExceededError");
      storage.setItem(key, value);
    },
  });
  runner.store.sendMessage({ threadId: "t1", text: "Go on" });

  full = true;
  runner.sent("turn/start")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.invalid_params, message: "A longer reason." },
  });
  await settle();

  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    state: "notSent",
    reason: "error.sendInvalid",
  });
});

test("a saved send is accepted after a restart once its chat shows its turn", async () => {
  const storage = memoryStorage();
  const before = await openThread(idleSnapshot, storage);
  const id = before.store.sendMessage({
    threadId: "t1",
    text: "Go on",
  });

  const after = await openThread(
    {
      ...idleSnapshot,
      turns: [
        ...idleSnapshot.turns,
        { ...turn, id: "u2", submissionId: id, startedAt: 3 },
      ],
      asOfSeq: 8,
      threads: [],
      parent: null,
    },
    storage,
  );

  expect(after.store.getState().submissions[id]).toBeUndefined();
  expect(pendingSend(after.store.getState(), "t1")).toBeNull();
  expect(after.sent("turn/start")).toEqual([]);
});

/** Thread t1 later, when another client's turn has pushed the earlier ones onto an earlier page. */
const newerPage: ThreadSnapshot = {
  ...idleSnapshot,
  turns: [
    {
      ...turn,
      id: "u3",
      submissionId: "elsewhere",
      status: "completed",
      startedAt: 5,
      completedAt: 6,
    },
  ],
  earlier: "c1",
  asOfSeq: 20,
  threads: [],
  parent: null,
};

// A send accepted here showed as Starting…, with Stop, once a newer page no longer held its
// turn, also long after that turn ended.
test.each([
  { case: "whose turn ended here", turnShown: true },
  { case: "whose turn never showed here", turnShown: false },
])(
  "an accepted send $case is not pending when its chat reopens on a newer page",
  async ({ turnShown }) => {
    const runner = await openThread(idleSnapshot);
    const id = runner.store.sendMessage({
      threadId: "t1",
      text: "Go on",
    });
    runner.sent("turn/start")[0]?.answer({
      outcome: "result",
      result: { threadId: "t1", turnId: "u2" },
    });
    await settle();
    expect(pendingSend(runner.store.getState(), "t1")?.state).toBe("starting");
    if (turnShown) {
      const started: Turn = {
        id: "u2",
        submissionId: id,
        modelId: "m1",
        status: "inProgress",
        startedAt: 3,
        items: [{ type: "userMessage", id: "i3", text: "Go on" }],
      };
      runner.emit(7, { type: "turn/started", turn: started });
      const { items: _, ...ended } = started;
      runner.emit(8, {
        type: "turn/completed",
        turn: { ...ended, status: "completed", completedAt: 4 },
      });
    }

    runner.store.closeThread("t1");
    runner.store.openThread("t1");
    // Too far behind to catch up: the runner sends its latest page instead.
    runner.sent("thread/subscribe")[1]?.answer({
      outcome: "error",
      error: { code: errorCodes.invalid_params, message: "Too old." },
    });
    await settle();
    runner.sent("thread/subscribe")[2]?.answer({
      outcome: "result",
      result: { snapshot: newerPage },
    });
    await settle();

    expect(runner.store.getState().open.t1?.turns.map(({ id }) => id)).toEqual([
      "u3",
    ]);
    expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  },
);

test("a Stop whose answer was lost is sent again after reconnecting, and holds until the thread shows the turn ended", async () => {
  const runner = await openThread();

  runner.store.stop("t1", "u1");
  runner.sent("turn/interrupt")[0]?.answer({ outcome: "noReply" });
  runner.lose();
  await settle();
  runner.ready();

  expect(runner.sent("turn/interrupt").map((s) => s.params)).toEqual([
    { threadId: "t1", turnId: "u1" },
    { threadId: "t1", turnId: "u1" },
  ]);
  expect(runner.store.getState().stopping).toEqual({ u1: "t1" });

  runner.emit(3, {
    type: "thread/updated",
    thread: { ...snapshot.thread, activeTurnId: null },
  });
  expect(runner.store.getState().stopping).toEqual({});
});

test("a Stop of a message whose send went unanswered withdraws it once the runner is back, so nothing can deliver it", async () => {
  const runner = fakeRunner();
  runner.ready();
  const id = runner.store.sendMessage({
    threadId: "t1",
    text: "Hello",
  });
  runner.sent("turn/start")[0]?.answer({ outcome: "noReply" });
  runner.lose();
  await settle();
  runner.ready();

  runner.store.stopSubmission(id);
  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    stopping: true,
  });
  // That answer is lost too: the Stop is sent again after the next reconnect.
  runner.sent("turn/interrupt")[0]?.answer({ outcome: "noReply" });
  runner.lose();
  await settle();
  runner.ready();
  runner.sent("turn/interrupt")[1]?.answer({
    outcome: "result",
    result: { outcome: "withdrawn" },
  });
  await settle();
  runner.store.retryDelivery(id);

  expect(runner.sent("turn/interrupt").map((s) => s.params)).toEqual([
    { submissionId: id },
    { submissionId: id },
  ]);
  expect(runner.store.getState().submissions[id]).toMatchObject({
    status: { state: "withdrawn" },
    stopping: false,
  });
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  expect(runner.sent("turn/start")).toHaveLength(1);
});

test("a Stop pressed while a message is sending stops its turn once the runner names it", async () => {
  const runner = fakeRunner();
  runner.ready();
  const id = runner.store.sendMessage({
    threadId: "t1",
    text: "Hello",
  });

  runner.store.stopSubmission(id);
  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    state: "sending",
    stopping: true,
  });
  // On one connection the send is answered first: the runner accepted it before the Stop.
  runner.sent("turn/start")[0]?.answer({
    outcome: "result",
    result: { threadId: "t1", turnId: "u1" },
  });
  runner.sent("turn/interrupt")[0]?.answer({
    outcome: "result",
    result: { outcome: "stopping", threadId: "t1", turnId: "u1" },
  });
  await settle();

  expect(runner.sent("turn/interrupt").map((s) => s.params)).toEqual([
    { submissionId: id },
  ]);
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  expect(runner.store.getState().stopping).toEqual({ u1: "t1" });
});

// Otherwise Stopping… would stay until some later change to the thread.
test("a Stop by submission that lands after its turn ended leaves nothing stopping", async () => {
  const runner = fakeRunner();
  runner.ready();
  const id = runner.store.sendMessage({
    threadId: "t1",
    text: "Hello",
  });
  runner.sent("turn/start")[0]?.answer({ outcome: "noReply" });
  await settle();
  runner.emit(5, {
    type: "thread/updated",
    thread: { ...snapshot.thread, activeTurnId: null },
  });

  runner.store.stopSubmission(id);
  runner.sent("turn/interrupt")[0]?.answer({
    outcome: "result",
    result: { outcome: "stopping", threadId: "t1", turnId: "u1" },
  });
  await settle();

  expect(runner.store.getState().stopping).toEqual({});
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
});

test("the model list and aliases count as last known from a disconnect until the runner confirms them again", async () => {
  const runner = fakeRunner();
  const alias = { id: "a1", name: "Quick", description: "", modelId: "m1" };
  const models = {
    models: [
      {
        id: "m1",
        displayName: "M1",
        contextWindow: 200_000,
        contextLimit: 150_000,
        provider: { id: "test", name: "Test" },
        readsImages: true,
        retiresOn: null,
        shown: true,
        forAgents: true,
      },
    ],
    defaultModelId: "m1",
    providers: [],
  };
  const verified = () => runner.store.getState().modelsVerified;
  // Answers the model list loaded on each Ready.
  const answerModels = (load: number, aliases: (typeof alias)[]) =>
    runner
      .sent("model/list")
      [load]?.answer({ outcome: "result", result: { ...models, aliases } });
  runner.ready();
  answerModels(0, [alias]);
  await settle();
  expect(verified()).toBe(true);

  runner.lose();
  expect(verified()).toBe(false);
  expect(runner.store.getState().models).toEqual(models.models);
  expect(runner.store.getState().aliases).toEqual([alias]);
  runner.ready();
  expect(verified()).toBe(false);
  answerModels(1, []);
  await settle();

  expect(verified()).toBe(true);
  expect(runner.store.getState().aliases).toEqual([]);
  runner.notify({
    method: "model/listChanged",
    params: { ...models, aliases: [alias], modelReady: true },
  });
  expect(runner.store.getState().aliases).toEqual([alias]);
});

const entry = (id: string, shown: boolean) => ({
  id,
  displayName: id,
  contextWindow: 200_000,
  contextLimit: 150_000,
  provider: { id: "test", name: "Test" },
  readsImages: true,
  retiresOn: null,
  shown,
  forAgents: true,
});

// A model switched on or off, here or in another window, takes its place in the list, once:
// from model/updated, which the host sends before its reply.
test("models switched on or off replace their entries in the list from model/updated, not from the reply", async () => {
  const runner = fakeRunner();
  runner.ready();
  runner.sent("model/list")[0]?.answer({
    outcome: "result",
    result: {
      models: [entry("a", true), entry("b", false)],
      defaultModelId: "a",
      providers: [],
      aliases: [],
    },
  });
  await settle();
  const shown = () =>
    runner.store.getState().models.map(({ id, shown }) => [id, shown]);

  const done = runner.store.setModelsShown(["b"], true);
  expect(runner.sent("model/setShown")[0]?.params).toEqual({
    modelIds: ["b"],
    shown: true,
  });
  runner.notify({
    method: "model/updated",
    params: { models: [entry("b", true), entry("a", false)] },
  });
  expect(shown()).toEqual([
    ["a", false],
    ["b", true],
  ]);
  runner.sent("model/setShown")[0]?.answer({
    outcome: "result",
    result: { models: [entry("b", true), entry("a", false)] },
  });
  expect(await done).toBeNull();
  expect(shown()).toEqual([
    ["a", false],
    ["b", true],
  ]);
});

// A key saved here or in another window brings the whole list anew, since a provider's models come
// and go with its key, and whether a model can run, which the composer and New agent wait on.
test("a key saved or removed replaces the models, default and providers, and whether a model can run, from model/listChanged", () => {
  const runner = fakeRunner();
  runner.ready("r1", false);
  const model = {
    id: "claude",
    displayName: "Claude",
    contextWindow: 200_000,
    contextLimit: 150_000,
    provider: { id: "anthropic", name: "Anthropic" },
    readsImages: true,
    retiresOn: null,
    shown: true,
    forAgents: true,
  };
  const providers = [
    {
      id: "anthropic",
      name: "Anthropic",
      key: "saved" as const,
      environmentKey: false,
    },
  ];
  runner.notify({
    method: "model/listChanged",
    params: {
      models: [model],
      defaultModelId: "claude",
      providers,
      aliases: [],
      modelReady: true,
    },
  });
  const state = runner.store.getState();
  expect(state).toMatchObject({
    models: [model],
    defaultModelId: "claude",
    providers,
  });
  expect(
    state.connection.state === "ready" && state.connection.runner.modelReady,
  ).toBe(true);
});

// A reload whose replies never came showed a host with no agents: an empty list and "Create an
// agent to start a chat", though the host had every agent.
test("the agents are unknown, not none, until the host lists them: an agent announced meanwhile waits for the list, and one that failed waits for the next Ready", async () => {
  const runner = fakeRunner();
  runner.ready();
  expect(runner.store.getState().agents).toBeNull();

  runner.notify({ method: "agent/updated", params: { agent: agent("a2") } });
  runner.sent("agent/list")[0]?.answer({ outcome: "noReply" });
  await settle();
  expect(runner.store.getState().agents).toBeNull();

  runner.ready();
  runner
    .sent("agent/list")[1]
    ?.answer({ outcome: "result", result: { agents: [] } });
  await settle();
  expect(runner.store.getState().agents).toEqual([]);
});

// The lists applied together once every reply was in, wiping the rename and the new agent.
test("a notification that arrives after its list's reply survives the rest of the reload", async () => {
  const runner = fakeRunner();
  runner.ready();
  const before = { ...snapshot.thread, title: "Before", activeTurnId: null };
  const [active, archived] = runner.sent("thread/list");
  active?.answer({ outcome: "result", result: { threads: [before] } });
  runner
    .sent("agent/list")[0]
    ?.answer({ outcome: "result", result: { agents: [] } });
  await settle();

  runner.emit(9, {
    type: "thread/updated",
    thread: { ...before, title: "Arrived live" },
  });
  runner.notify({ method: "agent/updated", params: { agent: agent("a1") } });
  archived?.answer({ outcome: "result", result: { threads: [] } });
  runner.sent("model/list")[0]?.answer({
    outcome: "result",
    result: { models: [], defaultModelId: null, providers: [], aliases: [] },
  });
  await settle();

  expect(runner.store.getState().threads.map((t) => t.title)).toEqual([
    "Arrived live",
  ]);
  expect(runner.store.getState().agents).toEqual([agent("a1")]);
});

const olderTurn: Turn = {
  ...turn,
  id: "u0",
  submissionId: "oldest",
  status: "completed",
  completedAt: 1,
};

test("Load earlier puts the page before the first turn in front, and the cursor moves on", async () => {
  const runner = await openThread({ ...idleSnapshot, earlier: "c1" });

  runner.store.loadEarlier("t1");
  expect(runner.store.getState().open.t1?.loadingEarlier).toBe(true);
  runner.sent("thread/turns")[0]?.answer({
    outcome: "result",
    result: { turns: [olderTurn], earlier: null, threads: [] },
  });
  await settle();

  expect(runner.sent("thread/turns").map((s) => s.params)).toEqual([
    { threadId: "t1", before: "c1" },
  ]);
  expect(runner.store.getState().open.t1).toMatchObject({
    turns: [{ id: "u0" }, { id: "u1" }],
    earlier: null,
    loadingEarlier: false,
  });
});

test("a failed earlier page keeps the cursor and says why, and loading again clears the reason", async () => {
  const runner = await openThread({ ...idleSnapshot, earlier: "c1" });

  runner.store.loadEarlier("t1");
  runner.sent("thread/turns")[0]?.answer({ outcome: "noReply" });
  await settle();
  expect(runner.store.getState().open.t1).toMatchObject({
    turns: [{ id: "u1" }],
    earlier: "c1",
    loadingEarlier: false,
    earlierError: "host.noAnswer",
  });

  runner.store.loadEarlier("t1");
  expect(runner.store.getState().open.t1?.earlierError).toBeNull();
  runner.sent("thread/turns")[1]?.answer({
    outcome: "result",
    result: { turns: [olderTurn], earlier: null, threads: [] },
  });
  await settle();
  expect(runner.store.getState().open.t1?.turns).toMatchObject([
    { id: "u0" },
    { id: "u1" },
  ]);
});

// Coming back to a chat dropped the earlier pages loaded in it, so the reader lost their place.
test("a chat opened again keeps the earlier turns loaded in it and catches up after its last applied seq", async () => {
  const runner = await openThread({ ...idleSnapshot, earlier: "c1" });
  runner.store.loadEarlier("t1");
  runner.sent("thread/turns")[0]?.answer({
    outcome: "result",
    result: { turns: [olderTurn], earlier: null, threads: [] },
  });
  await settle();

  runner.store.openThread("t2");
  runner.store.openThread("t1");

  expect(runner.store.getState().open.t1).toMatchObject({
    turns: [{ id: "u0" }, { id: "u1" }],
    earlier: null,
    syncing: true,
  });
  expect(runner.sent("thread/subscribe").at(-1)?.params).toEqual({
    threadId: "t1",
    afterSeq: 6,
  });
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({
      outcome: "result",
      result: { snapshot: null, lastSeq: 6 },
    });
  await settle();
  expect(runner.store.getState().open.t1).toMatchObject({
    turns: [{ id: "u0" }, { id: "u1" }],
    syncing: false,
  });
});

// A chat missed by more than the runner replays (2,000 events or 4 MiB) catches up with a fresh
// snapshot instead, which replaces what the window kept, earlier pages included.
test("a catch-up the runner answers with a snapshot replaces the chat's turns and cursor", async () => {
  const runner = await openThread({ ...idleSnapshot, earlier: "c1" });
  runner.store.loadEarlier("t1");
  runner.sent("thread/turns")[0]?.answer({
    outcome: "result",
    result: { turns: [olderTurn], earlier: null, threads: [] },
  });
  await settle();
  runner.store.openThread("t2");
  runner.store.openThread("t1");

  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({
      outcome: "result",
      result: { snapshot: { ...newerPage, earlier: "c9", asOfSeq: 4000 } },
    });
  await settle();

  expect(runner.store.getState().open.t1).toMatchObject({
    turns: [{ id: "u3" }],
    earlier: "c9",
    lastSeq: 4000,
    syncing: false,
  });
});

// Every chat the member visited kept all its loaded turns for the window's session (performance
// review, Astra's finding 6).
test("past the budget for chats left, the one left longest ago opens with a fresh snapshot", async () => {
  const runner = fakeRunner();
  runner.ready();
  // Two of these fit in the 32 MiB budget, three do not.
  const big = (id: string): ThreadSnapshot => ({
    ...idleSnapshot,
    thread: { ...idleSnapshot.thread, id },
    turns: [
      {
        ...turn,
        status: "completed",
        completedAt: 2,
        items: [{ type: "agentMessage", id: "i2", text: "x".repeat(12e6) }],
      },
    ],
  });
  for (const id of ["t1", "t2", "t3"]) {
    runner.store.openThread(id);
    runner
      .sent("thread/subscribe")
      .at(-1)
      ?.answer({ outcome: "result", result: { snapshot: big(id) } });
    await settle();
  }

  runner.store.openThread("t2");
  runner.store.openThread("t1");

  expect(
    runner
      .sent("thread/subscribe")
      .slice(-2)
      .map((s) => s.params),
  ).toEqual([
    { threadId: "t2", afterSeq: 6 },
    { threadId: "t1", afterSeq: null },
  ]);
});

// Code review: a chat left mid-reply kept the text streamed since its last event beside its turns,
// and the budget counted the turns alone, so the chats left held more than 32 MiB.
test("a chat left mid-reply counts the text streamed into it against the budget for chats left", async () => {
  const budget = 32 * 1024 * 1024;
  const settled = (text: string): Turn => ({
    ...turn,
    id: "u0",
    status: "completed",
    completedAt: 2,
    items: [{ type: "agentMessage", id: "i0", text }],
  });
  const running = (text: string): Turn => ({
    ...turn,
    items: [
      { type: "userMessage", id: "i1", text: "Hello" },
      { type: "agentMessage", id: "i2", text },
    ],
  });
  // With its first character the reply fits 1,000 under the budget; 3,000 more pass it.
  const overhead = JSON.stringify([settled(""), running("a")]).length;
  const runner = await openThread({
    ...snapshot,
    turns: [settled("x".repeat(budget - 1000 - overhead)), running("")],
  });
  runner.delta(0, "a");
  runner.delta(1, "b".repeat(3000));

  runner.store.openThread("t2");
  runner.store.openThread("t1");
  expect(runner.sent("thread/subscribe").at(-1)?.params).toEqual({
    threadId: "t1",
    afterSeq: null,
  });
});

test("a deleted chat leaves the list and closes", async () => {
  const runner = await openThread(idleSnapshot);
  runner.sent("thread/list")[0]?.answer({
    outcome: "result",
    result: {
      threads: [
        idleSnapshot.thread,
        { ...idleSnapshot.thread, id: "t2" },
        { ...idleSnapshot.thread, id: "t3" },
      ],
    },
  });
  await settle();

  runner.notify({
    method: "thread/deleted",
    params: { threadId: "t1", parent: null },
  });
  expect(runner.store.getState().open).toEqual({});
  runner.notify({
    method: "thread/deleted",
    params: { threadId: "t2", parent: null },
  });

  expect(runner.store.getState().threads.map(({ id }) => id)).toEqual(["t3"]);
});

test("Compact sends thread/compact, and says why it did not start: a turn runs, or the latest message is too long for the model", async () => {
  const runner = await openThread(idleSnapshot);

  const started = runner.store.compactThread("t1");
  runner.sent("thread/compact")[0]?.answer({
    outcome: "result",
    result: { threadId: "t1", turnId: "u2" },
  });
  const refused = runner.store.compactThread("t1");
  runner.sent("thread/compact")[1]?.answer({
    outcome: "error",
    error: { code: errorCodes.thread_busy, message: "Busy." },
  });

  // After a switch to a model that reads less at once than the latest message holds.
  const tooLong = runner.store.compactThread("t1");
  runner.sent("thread/compact")[2]?.answer({
    outcome: "error",
    error: { code: errorCodes.text_too_long, message: "Long." },
  });

  expect(runner.sent("thread/compact")[0]?.params).toEqual({ threadId: "t1" });
  expect(await started).toBeNull();
  expect(await refused).toBe("context.busy");
  expect(await tooLong).toBe("context.latestTooLong");
});

test("an empty Send sends turn/resume once while it is on its way, and again after its answer", async () => {
  const runner = await openThread(idleSnapshot);
  const first = runner.store.resumeTurn("t1");
  // A second press while the first is on its way.
  expect(await runner.store.resumeTurn("t1")).toBeNull();
  expect(runner.sent("turn/resume")).toHaveLength(1);
  expect(runner.sent("turn/resume")[0]?.params).toEqual({ threadId: "t1" });
  runner.sent("turn/resume")[0]?.answer({
    outcome: "result",
    result: { threadId: "t1", turnId: "u2" },
  });
  expect(await first).toBeNull();
  const refused = runner.store.resumeTurn("t1");
  runner.sent("turn/resume")[1]?.answer({
    outcome: "error",
    error: { code: errorCodes.thread_busy, message: "Busy." },
  });
  expect(await refused).toBe("context.busy");
});

// After a gap the runner sends a fresh latest page; an older page asked for before it would
// leave a hole between the two.
test("an earlier page that arrives after a fresh snapshot replaced the turns is dropped", async () => {
  const runner = await openThread({ ...idleSnapshot, earlier: "c1" });
  runner.store.loadEarlier("t1");

  runner.reply(9, "Gap");
  runner.sent("thread/subscribe")[1]?.answer({
    outcome: "error",
    error: { code: errorCodes.invalid_params, message: "Too old." },
  });
  await settle();
  runner.sent("thread/subscribe")[2]?.answer({
    outcome: "result",
    result: { snapshot: { ...idleSnapshot, earlier: "c2", asOfSeq: 9 } },
  });
  await settle();
  runner.sent("thread/turns")[0]?.answer({
    outcome: "result",
    result: { turns: [olderTurn], earlier: null, threads: [] },
  });
  await settle();

  expect(runner.store.getState().open.t1).toMatchObject({
    turns: [{ id: "u1" }],
    earlier: "c2",
    loadingEarlier: false,
  });
});

test("a host loads its agents and its chats, archived ones too, and a deleted agent takes its chats and closes the open one", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  // An archived agent's row shows its chat's last message.
  expect(runner.sent("thread/list").map((s) => s.params)).toEqual([
    { archived: false },
    { archived: true },
  ]);
  runner.sent("agent/list")[0]?.answer({
    outcome: "result",
    result: { agents: [agent("a1")] },
  });
  runner.notify({
    method: "agent/updated",
    params: { agent: agent("a2") },
  });
  const ofAgent = (id: string, agentId: string) => ({
    ...snapshot.thread,
    id,
    agentId,
  });
  runner.sent("thread/list")[0]?.answer({
    outcome: "result",
    result: { threads: [ofAgent("t1", "a2"), ofAgent("t2", "a1")] },
  });
  runner.store.openThread("t1");
  runner.sent("thread/subscribe")[0]?.answer({
    outcome: "result",
    result: { snapshot: { ...snapshot, thread: ofAgent("t1", "a2") } },
  });
  await settle();

  runner.notify({ method: "agent/deleted", params: { agentId: "a2" } });

  const state = runner.store.getState();
  expect(state.agents?.map(({ id }) => id)).toEqual(["a1"]);
  expect(state.threads.map(({ id }) => id)).toEqual(["t2"]);
  expect(state.open).toEqual({});
});

test("deltas grow reasoning text and a tool call's output, and one for an item the thread does not hold changes nothing", async () => {
  const runner = await openThread({
    ...snapshot,
    turns: [
      {
        ...turn,
        items: [
          { type: "userMessage", id: "i1", text: "Hello" },
          { type: "reasoning", id: "i2", text: "" },
          {
            type: "toolCall",
            id: "i3",
            tool: "shell",
            title: "List the files",
            input: { command: "ls" },
            status: "running",
            output: "",
            result: null,
            error: null,
          },
        ],
      },
    ],
  });

  runner.delta(0, "Let me look");
  runner.delta(0, "a.txt\n", "i3");
  const before = runner.store.getState().open.t1;
  runner.delta(0, "Lost", "i4");
  runner.notify({
    method: "thread/delta",
    params: {
      threadId: "t2",
      turnId: "u1",
      itemId: "i2",
      offset: 0,
      delta: "Other",
    },
  });
  nextFrame();

  expect(runner.store.getState().open.t1).toBe(before);
  const [, reasoning, call] = before?.turns[0]?.items ?? [];
  expect(reasoning).toMatchObject({ text: "Let me look" });
  expect(call).toMatchObject({ output: "a.txt\n" });
});

const tooLong = {
  outcome: "error",
  error: { code: errorCodes.text_too_long, message: "long" },
} as const;

// The app sends a message too long for the model as a file with a line saying so; when that
// send does not leave, the member gets back what they typed, not the line.
test("a long message sent as a file that does not leave comes back as the member typed it", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  const long = "Long notes. ".repeat(20);

  runner.sent("thread/list")[0]?.answer({
    outcome: "result",
    result: { threads: [{ ...snapshot.thread, agentId: "a1" }] },
  });
  await settle();

  runner.store.sendMessage({ threadId: "t1", text: long });
  runner.sent("turn/start")[0]?.answer(tooLong);
  await settle();
  runner.sent("file/upload")[0]?.answer({
    outcome: "result",
    result: {
      file: {
        id: "f1",
        name: "message.txt",
        path: "/workspace/attachments/f1/message.txt",
        size: long.length,
        mediaType: "text/plain",
      },
    },
  });
  await settle();
  runner.sent("turn/start")[1]?.answer({ outcome: "notSent" });
  await settle();

  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    state: "notSent",
    text: long,
  });
});

// A message has at most 10 files.
test("a message too long for the model with 10 files is refused as it was, with no file made", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  runner.sent("thread/list")[0]?.answer({
    outcome: "result",
    result: { threads: [{ ...snapshot.thread, agentId: "a1" }] },
  });
  await settle();

  runner.store.sendMessage({
    threadId: "t1",
    text: "Long",
    attachments: ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10"],
  });
  runner.sent("turn/start")[0]?.answer(tooLong);
  await settle();

  expect(runner.sent("file/upload")).toEqual([]);
  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    state: "notSent",
    text: "Long",
    reason: "host.textTooLong",
  });
});

test("an agent the host will not delete while it works says why", async () => {
  const runner = fakeRunner();
  runner.ready("h1");

  const deleting = runner.store.deleteAgent("a1");
  runner.sent("agent/delete")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.thread_busy, message: "busy" },
  });

  expect(await deleting).toBe("agent.deleteBusy");
});

// The same host code covers a changed alias, a withdrawn effort and a model turned off.
// The catalogue can change in another window while these requests are on the way.
test("a refused model change uses the latest catalogue to explain why", async () => {
  const host = fakeRunner();
  host.ready();
  const selection = { modelId: "small", effort: "high" as const };
  const agentChange = host.store.updateAgent("a1", {
    selection: { ...selection, aliasId: "reports" },
  });
  const threadChange = host.store.setThreadModel("t1", selection);
  const aliasChange = host.store.alias("model/createAlias", {
    name: "Drafts",
    description: "",
    modelId: "large",
  });
  host.notify({
    method: "model/listChanged",
    params: {
      models: [entry("small", true), entry("large", false)],
      defaultModelId: "small",
      providers: [],
      aliases: [],
      modelReady: true,
    },
  });
  const refused = {
    outcome: "error",
    error: { code: errorCodes.model_unavailable, message: "refused" },
  } as const;
  host.sent("agent/update")[0]?.answer(refused);
  host.sent("thread/setModel")[0]?.answer(refused);
  host.sent("model/createAlias")[0]?.answer(refused);
  expect(await agentChange).toBe("alias.reselect");
  expect(await threadChange).toBe("modelPicker.unavailableEffort");
  expect(await aliasChange).toBe("settings.modelOff");
});

test.each([
  [errorCodes.alias_busy, "alias.busy"],
  [errorCodes.submission_conflict, "alias.reviewAgain"],
] as const)(
  "a refused alias upgrade distinguishes a busy host from a stale review (%i)",
  async (code, key) => {
    const host = fakeRunner();
    host.ready();
    const change = host.store.alias("model/upgradeAlias", {
      alias: { id: "a1", name: "Drafts", description: "", modelId: "m1" },
      revision: "a".repeat(64),
    });
    host.sent("model/upgradeAlias")[0]?.answer({
      outcome: "error",
      error: { code, message: "refused" },
    });
    expect(await change).toBe(key);
  },
);

test.each([
  [errorCodes.model_unavailable, "alias.unavailable", "alias.unavailable"],
  [
    errorCodes.text_too_long,
    "settings.modelReadsLess",
    "settings.modelReadsLess",
  ],
  [errorCodes.thread_archived, "error.modelArchived", "error.changeArchived"],
] as const)(
  "a new model the host refuses with %i says why",
  async (code, key, threadKey) => {
    const host = fakeRunner();
    host.ready("h1");
    const changing = host.store.updateAgent("a1", {
      selection: { modelId: "small" },
    });
    host.sent("agent/update")[0]?.answer({
      outcome: "error",
      error: { code, message: "refused" },
    });
    expect(await changing).toBe(key);
    const switchThread = host.store.setThreadModel("t1", { modelId: "small" });
    host.sent("thread/setModel")[0]?.answer({
      outcome: "error",
      error: { code, message: "refused" },
    });
    expect(await switchThread).toBe(threadKey);
  },
);

// The app gave the local view's reasons, which sent the member looking at the chat service on
// this computer, or a project, when the agent host or the agent is the cause.
test.each([
  [{ outcome: "notSent" }, "host.notConnected"],
  [{ outcome: "noReply" }, "host.noAnswer"],
  [
    {
      outcome: "error",
      error: { code: errorCodes.not_found, message: "gone" },
    },
    "host.notFound",
  ],
  [
    {
      outcome: "error",
      error: { code: errorCodes.internal_error, message: "failed" },
    },
    "host.error",
  ],
] as const)(
  "a change that fails as %o names the agent host",
  async (reply, key) => {
    const host = fakeRunner();
    host.ready("h1");
    const renaming = host.store.updateAgent("a1", { name: "Analyst" });
    host.sent("agent/update")[0]?.answer(reply);
    expect(await renaming).toBe(key);
  },
);

// New agent names no model, so a refusal is either no model switched on, which Settings › Models
// fixes, or none at all, as on a host restarted without keys, where Settings has none to turn on.
test.each([
  [true, "newAgent.modelOff"],
  [false, "runner.modelNotReady"],
] as const)(
  "a new agent the host refuses for its model, with modelReady %s, says %s",
  async (modelReady, key) => {
    const host = fakeRunner();
    host.ready("h1", modelReady);
    const creating = host.store.createAgent({ name: "Analyst" });
    host.sent("agent/create")[0]?.answer({
      outcome: "error",
      error: { code: errorCodes.model_unavailable, message: "refused" },
    });
    expect(await creating).toBe(key);
  },
);

test("an agent is created with its looks and changed with what changes, and the reply applies at once", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  runner.sent("agent/list")[0]?.answer({
    outcome: "result",
    result: { agents: [] },
  });

  const created = runner.store.createAgent({
    name: "Analyst",
    color: "olive",
  });
  runner.sent("agent/create")[0]?.answer({
    outcome: "result",
    result: { agent: agent("a1") },
  });
  await created;
  const pinned = runner.store.updateAgent("a1", { pinned: true });
  runner.sent("agent/update")[0]?.answer({
    outcome: "result",
    result: { agent: { ...agent("a1"), pinned: true } },
  });

  expect(runner.sent("agent/create")[0]?.params).toEqual({
    name: "Analyst",
    color: "olive",
  });
  expect(runner.sent("agent/update")[0]?.params).toEqual({
    agentId: "a1",
    pinned: true,
  });
  expect(await pinned).toMatchObject({ pinned: true });
  expect(runner.store.getState().agents).toEqual([
    { ...agent("a1"), pinned: true },
  ]);
});

test.each([
  [
    "agent/create",
    (store: RunnerStore) => store.createAgent({ name: "Analyst" }),
  ],
  [
    "agent/update",
    (store: RunnerStore) =>
      store.updateAgent("a1", { instructions: "New job" }),
  ],
  ["agent/open", (store: RunnerStore) => store.openAgent("a1")],
  ["agent/resetChat", (store: RunnerStore) => store.resetChat("a1")],
] as const)(
  "a late %s reply leaves newer settings in place",
  async (method, send) => {
    const runner = fakeRunner();
    runner.ready();
    const initial = agent("a1");
    runner.sent("agent/list")[0]?.answer({
      outcome: "result",
      result: { agents: method === "agent/create" ? [] : [initial] },
    });
    await settle();
    const pending = send(runner.store);
    const latest = {
      ...initial,
      features: { ...initial.features, memory: false },
    };
    runner.notify({ method: "agent/updated", params: { agent: latest } });
    runner.sent(method)[0]?.answer({
      outcome: "result",
      result: { agent: initial },
    });
    await pending;
    expect(runner.store.getState().agents).toEqual([latest]);
  },
);

test("a late creation reply leaves an agent deleted from another client out of the list", async () => {
  const runner = fakeRunner();
  runner.ready();
  runner.sent("agent/list")[0]?.answer({
    outcome: "result",
    result: { agents: [] },
  });
  await settle();
  const created = agent("a1");
  const pending = runner.store.createAgent({ name: created.name });
  runner.notify({ method: "agent/updated", params: { agent: created } });
  runner.notify({ method: "agent/deleted", params: { agentId: created.id } });
  runner.sent("agent/create")[0]?.answer({
    outcome: "result",
    result: { agent: created },
  });
  await pending;
  expect(runner.store.getState().agents).toEqual([]);
});

test("the Background work tab's reads pass task/list and task/output through", async () => {
  const runner = fakeRunner();
  runner.ready("h1");

  const listed = runner.store.listTasks("t1", "k0");
  const read = runner.store.readTaskOutput("t1", "k1");
  runner.sent("task/list")[0]?.answer({
    outcome: "result",
    result: { tasks: [], next: null },
  });
  runner.sent("task/output")[0]?.answer({
    outcome: "result",
    result: { output: "done\n" },
  });

  expect(runner.sent("task/list")[0]?.params).toEqual({
    threadId: "t1",
    after: "k0",
  });
  expect(runner.sent("task/output")[0]?.params).toEqual({
    threadId: "t1",
    taskId: "k1",
  });
  expect(await listed).toMatchObject({ result: { tasks: [] } });
  expect(await read).toMatchObject({ result: { output: "done\n" } });
});

/** Thread t1 on a host, with the agent's question to the member open in its last turn. */
const question: RequestItem = {
  type: "request",
  id: "q1",
  request: {
    kind: "question",
    question: "Which label?",
    options: [
      { id: "o1", label: "Amber" },
      { id: "o2", label: "Blue" },
    ],
  },
  status: "open",
  answer: null,
};
const askedSnapshot: ThreadSnapshot = {
  thread: {
    ...idleSnapshot.thread,
    agentId: "a1",
    openCards: 1,
  },
  turns: [
    {
      ...turn,
      status: "completed",
      completedAt: 2,
      items: [{ type: "userMessage", id: "i1", text: "Ask me" }, question],
    },
  ],
  earlier: null,
  live: [{ turnId: "u1", item: question }],
  asOfSeq: 6,
  threads: [],
  parent: null,
};

async function openAsked(storage = memoryStorage()) {
  const runner = fakeRunner(storage);
  runner.ready("h1");
  runner.store.openThread("t1");
  runner
    .sent("thread/subscribe")[0]
    ?.answer({ outcome: "result", result: { snapshot: askedSnapshot } });
  await settle();
  return runner;
}

test("an answer is on its way until its request shows answered in the turn that asked", async () => {
  const runner = await openAsked();

  runner.store.answerRequest("t1", "q1", { type: "option", optionId: "o2" });

  expect(runner.sent("request/answer")[0]?.params).toMatchObject({
    threadId: "t1",
    requestId: "q1",
    answer: { type: "option", optionId: "o2" },
  });
  expect(runner.store.getState().answers.q1?.state).toBe("sending");
  runner.emit(7, {
    type: "item/updated",
    turnId: "u1",
    item: {
      ...question,
      status: "answered",
      answer: { type: "option", optionId: "o2" },
    },
  });

  const state = runner.store.getState();
  expect(state.answers.q1).toBeUndefined();
  expect(state.open.t1?.turns[0]?.items[1]).toMatchObject({
    status: "answered",
    answer: { optionId: "o2" },
  });
});

// Design review: Collapse, Previous and Next and leaving the Questions tab dropped what the member
// had put into a card; the store keeps one draft per open card until the card settles.
test("a card's draft stays until its card settles", async () => {
  const runner = await openAsked();
  runner.store.setCardDraft("q1", { type: "question", text: "Green" });
  runner.store.setCardDraft("q9", { type: "question", text: "Blue" });
  expect(runner.store.getState().cardDrafts).toEqual({
    q1: { type: "question", text: "Green" },
    q9: { type: "question", text: "Blue" },
  });
  runner.emit(7, {
    type: "item/updated",
    turnId: "u1",
    item: { ...question, status: "closed" },
  });
  expect(runner.store.getState().cardDrafts).toEqual({
    q9: { type: "question", text: "Blue" },
  });
});

// Code review: an answer given from the Questions tab in a thread the window does not follow never
// heard its card settle, so its state stayed; it settles as the host takes it.
test("an answer to a card of a thread the window does not follow settles as the host takes it", async () => {
  const runner = await openAsked();
  runner.store.setCardDraft("q7", { type: "question", text: "Red" });
  runner.store.answerRequest("t7", "q7", { type: "text", text: "Red" });
  expect(runner.store.getState().answers.q7?.state).toBe("sending");
  runner.sent("request/answer")[0]?.answer({ outcome: "result", result: {} });
  await settle();
  expect(runner.store.getState().answers.q7).toBeUndefined();
  expect(runner.store.getState().cardDrafts.q7).toBeUndefined();
});

// The snapshot holds only the latest page of turns; a card stays open while other turns follow it.
test("a card before the latest page is live from the snapshot, and leaves once its item settles", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  runner.store.openThread("t1");
  runner.sent("thread/subscribe")[0]?.answer({
    outcome: "result",
    result: {
      snapshot: { ...askedSnapshot, turns: newerPage.turns, earlier: "c1" },
    },
  });
  await settle();
  expect(runner.store.getState().open.t1?.live).toEqual([
    { turnId: "u1", item: question },
  ]);

  runner.emit(7, {
    type: "item/updated",
    turnId: "u1",
    item: { ...question, status: "closed" },
  });
  expect(runner.store.getState().open.t1?.live).toEqual([]);
  // A new card is live from its item event.
  const asked = { ...question, id: "q2" };
  runner.emit(8, { type: "item/completed", turnId: "u3", item: asked });
  expect(runner.store.getState().open.t1?.live).toEqual([
    { turnId: "u3", item: asked },
  ]);
});

// A card asked in a turn before the loaded page has no row of its own in the transcript; the
// request box, which reads the live items, holds it from the start, also after its page loads,
// when it is a row of its run.
test("a card whose turn is before the loaded page is among the live items the request box reads, before and after that page loads", async () => {
  const runner = fakeRunner();
  runner.ready("h1");
  runner.store.openThread("t1");
  runner.sent("thread/subscribe")[0]?.answer({
    outcome: "result",
    result: {
      snapshot: { ...askedSnapshot, turns: newerPage.turns, earlier: "c1" },
    },
  });
  await settle();
  const open = () => runner.store.getState().open.t1 as OpenThread;
  expect(open().turns.map(({ id }) => id)).toEqual(["u3"]);
  expect(open().live).toEqual([{ turnId: "u1", item: question }]);

  runner.store.loadEarlier("t1");
  runner.sent("thread/turns")[0]?.answer({
    outcome: "result",
    result: { turns: askedSnapshot.turns, earlier: null, threads: [] },
  });
  await settle();
  expect(open().turns.map(({ id }) => id)).toEqual(["u1", "u3"]);
  expect(open().live).toEqual([{ turnId: "u1", item: question }]);
});

// The card offers its answers again with the reason, rather than waiting for an answer that never
// arrives.
test.each([
  [
    {
      outcome: "error",
      error: { code: errorCodes.request_closed, message: "closed" },
    },
    "request.closed",
  ],
  [
    {
      outcome: "error",
      error: { code: errorCodes.model_unavailable, message: "no model" },
    },
    "error.modelUnavailable",
  ],
  // Longer than the model reads at once: on a host the long part can go in a file.
  [
    {
      outcome: "error",
      error: { code: errorCodes.text_too_long, message: "long" },
    },
    "host.textTooLong",
  ],
  [{ outcome: "notSent" }, "host.notConnected"],
  [{ outcome: "noReply" }, "host.noAnswer"],
] as const)("an answer that fails as %o says why", async (reply, reason) => {
  const runner = await openAsked();

  runner.store.answerRequest("t1", "q1", { type: "text", text: "Green" });
  runner.sent("request/answer")[0]?.answer(reply);
  await settle();

  expect(runner.store.getState().answers.q1).toEqual({
    state: "failed",
    answer: { type: "text", text: "Green" },
    error: reason,
  });
});

test("closing a card is on its way until its request shows closed, and a close that fails says why", async () => {
  const runner = await openAsked();

  runner.store.answerRequest("t1", "q1", null);
  expect(runner.sent("request/close")[0]?.params).toEqual({
    threadId: "t1",
    requestId: "q1",
  });
  expect(runner.store.getState().answers.q1).toEqual({
    state: "sending",
    answer: null,
  });
  runner.sent("request/close")[0]?.answer({ outcome: "notSent" });
  await settle();
  expect(runner.store.getState().answers.q1).toEqual({
    state: "failed",
    answer: null,
    error: "host.notConnected",
  });

  runner.store.answerRequest("t1", "q1", null);
  runner.emit(7, {
    type: "item/updated",
    turnId: "u1",
    item: { ...question, status: "closed" },
  });
  expect(runner.store.getState().answers.q1).toBeUndefined();
  expect(runner.store.getState().open.t1?.live).toEqual([]);
});

// A name Settings takes, 64 graphemes of many accents each, passed the protocol's bound in code
// units, so every answer and close was refused before it was sent.
test("a profile name past the protocol's bound settles cards with its graphemes that fit", async () => {
  const storage = memoryStorage();
  const grapheme = `a${"\u0301".repeat(15)}`;
  storage.setItem("profileName", grapheme.repeat(64));
  const runner = await openAsked(storage);
  const kept = grapheme.repeat(Math.floor(MAX_TITLE_LENGTH / grapheme.length));

  runner.store.answerRequest("t1", "q1", { type: "text", text: "Red" });
  runner.store.answerRequest("t1", "q2", null);
  void runner.store.closeAllRequests([{ threadId: "t1", requestId: "q3" }]);
  for (const method of [
    "request/answer",
    "request/close",
    "request/closeAll",
  ] as const)
    expect(runner.sent(method)[0]?.params).toMatchObject({ by: kept });
});

test("Close all closes the cards it was given, and resolves with why it did not", async () => {
  const runner = await openAsked();

  const closing = runner.store.closeAllRequests([
    { threadId: "t1", requestId: "r1" },
  ]);
  expect(runner.sent("request/closeAll")[0]?.params).toEqual({
    requests: [{ threadId: "t1", requestId: "r1" }],
  });
  runner.sent("request/closeAll")[0]?.answer({ outcome: "noReply" });
  expect(await closing).toBe("host.noAnswer");
});

// A background task is live while it runs, wherever its turn lies, and its line follows its
// `item/updated` in an ended turn.
test("a background task is live while it runs and leaves once it ends; Stop and Stop all send their methods and say why they did not stop", async () => {
  const runner = await openAsked();
  const task = {
    type: "task" as const,
    id: "k1",
    kind: "command" as const,
    title: "Export the invoices",
    log: "/workspace/outputs/k1.log",
    status: "running" as const,
    stoppedBy: null,
    exitCode: null,
    startedAt: 1,
    endedAt: null,
  };
  runner.emit(7, { type: "item/completed", turnId: "u1", item: task });
  expect(runner.store.getState().open.t1?.live).toEqual([
    { turnId: "u1", item: question },
    { turnId: "u1", item: task },
  ]);

  const stopping = runner.store.stopTasks("t1", "k1");
  expect(runner.sent("task/stop")[0]?.params).toEqual({
    threadId: "t1",
    taskId: "k1",
  });
  runner.sent("task/stop")[0]?.answer({ outcome: "result", result: {} });
  expect(await stopping).toBeNull();
  const stopped = {
    ...task,
    status: "stopped" as const,
    stoppedBy: "user" as const,
    endedAt: 2,
  };
  runner.emit(8, { type: "item/updated", turnId: "u1", item: stopped });
  const open = runner.store.getState().open.t1;
  expect(open?.live).toEqual([{ turnId: "u1", item: question }]);
  expect(open?.turns[0]?.items.at(-1)).toEqual(stopped);

  const all = runner.store.stopTasks("t1", null);
  expect(runner.sent("task/stopAll")[0]?.params).toEqual({ threadId: "t1" });
  runner.sent("task/stopAll")[0]?.answer({ outcome: "noReply" });
  expect(await all).toBe("host.noAnswer");
});

test("a background review's line joins the turn it reviewed after that turn completed", async () => {
  const runner = await openThread(idleSnapshot);

  runner.emit(7, {
    type: "item/started",
    turnId: "u1",
    item: { type: "memoryChanged", id: "m1" },
  });
  runner.emit(8, {
    type: "item/completed",
    turnId: "u1",
    item: { type: "memoryChanged", id: "m1" },
  });

  const items = runner.store.getState().open.t1?.turns[0]?.items ?? [];
  expect(items.map(({ type }) => type)).toEqual([
    "userMessage",
    "agentMessage",
    "memoryChanged",
  ]);
});

/** The follow-up the runner keeps of the send `s1`, waiting in the running turn u1. */
const steer: FollowUpItem = {
  type: "followUp",
  id: "f1",
  submissionId: "s1",
  mode: "steer",
  language: null,
  text: "Use 2026",
  status: "waiting",
};

// A message sent during a reply names the reply the member saw and waits above the input
// field, never as a send in the transcript, and the composer stays on Stop for the running turn.
test("a message sent while the reply runs is a follow-up of that reply: no pending send shows, and it waits in live once the runner has it", async () => {
  const runner = await openThread();
  runner.store.sendMessage({
    threadId: "t1",
    text: "Use 2026",
    turnId: "u1",
    queue: true,
  });
  expect(runner.sent("turn/start")[0]?.params).toMatchObject({
    submissionId: "s1",
    turnId: "u1",
    queue: true,
  });
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();

  runner.emit(3, {
    type: "item/completed",
    turnId: "u1",
    item: { ...steer, mode: "queue" },
  });
  runner
    .sent("turn/start")[0]
    ?.answer({ outcome: "result", result: { threadId: "t1", turnId: "u1" } });
  await settle();
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  expect(runner.store.getState().open.t1?.live).toEqual([
    { turnId: "u1", item: { ...steer, mode: "queue" } },
  ]);
  runner.emit(4, {
    type: "item/updated",
    turnId: "u1",
    item: { ...steer, status: "sent" },
  });
  expect(runner.store.getState().open.t1?.live).toEqual([]);
});

// Its answer lost, the send would block the composer until Retry delivery; its follow-up showing
// in the thread says the runner has it, as a turn does for a send.
test("a follow-up whose send got no answer is accepted once it shows in the thread", async () => {
  const runner = await openThread();
  runner.store.sendMessage({
    threadId: "t1",
    text: "Use 2026",
    turnId: "u1",
  });
  runner.sent("turn/start")[0]?.answer({ outcome: "noReply" });
  await settle();
  expect(pendingSend(runner.store.getState(), "t1")?.state).toBe("unconfirmed");
  runner.emit(3, { type: "item/completed", turnId: "u1", item: steer });
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
});

// Each send settles by its own ID: two that overlap and both fail each stay recoverable, the latest
// in the transcript and the other above the input field, also once a later send is accepted, until
// the member removes them.
test("two overlapping sends that both fail each stay recoverable, also after a later send is accepted, until removed", async () => {
  const runner = await openThread();
  const follow = (text: string) =>
    runner.store.sendMessage({
      threadId: "t1",
      text,
      turnId: "u1",
    });
  const texts = (submissions: Submission[]) =>
    submissions.map(({ request }) => request.params.text);
  const first = follow("First");
  const second = follow("Second");
  for (const index of [0, 1])
    runner.sent("turn/start")[index]?.answer({
      outcome: "error",
      error: { code: errorCodes.follow_ups_full, message: "Full." },
    });
  await settle();
  expect(pendingSend(runner.store.getState(), "t1")).toMatchObject({
    submissionId: second,
    state: "notSent",
    reason: "error.followUpsFull",
  });
  expect(texts(unsentSends(runner.store.getState(), "t1"))).toEqual(["First"]);

  follow("Third");
  runner.sent("turn/start")[2]?.answer({
    outcome: "result",
    result: { threadId: "t1", turnId: "u1" },
  });
  await settle();
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
  expect(texts(unsentSends(runner.store.getState(), "t1"))).toEqual([
    "First",
    "Second",
  ]);
  runner.store.removeSend(first);
  expect(texts(Object.values(runner.store.getState().submissions))).toEqual([
    "Second",
  ]);
});

// A follow-up applied long ago shows only in its turn: a fresh snapshot must still settle its send,
// or the composer would wait on it until Retry delivery.
test("a fresh snapshot accepts a follow-up's send from its item in a loaded turn, also once it was sent", async () => {
  const runner = fakeRunner();
  runner.ready();
  runner.store.sendMessage({
    threadId: "t1",
    text: "Use 2026",
    turnId: "u1",
  });
  runner.sent("turn/start")[0]?.answer({ outcome: "noReply" });
  await settle();
  runner.store.openThread("t1");
  runner.sent("thread/subscribe")[0]?.answer({
    outcome: "result",
    result: {
      snapshot: {
        ...idleSnapshot,
        turns: idleSnapshot.turns.map((done) => ({
          ...done,
          items: [...done.items, { ...steer, status: "sent" as const }],
        })),
      },
    },
  });
  await settle();
  expect(pendingSend(runner.store.getState(), "t1")).toBeNull();
});

// A message whose files were still uploading when the member stopped its reply stays in the
// draft, also when they opened another chat meanwhile.
test("a Stop pressed in this window is remembered for its turn after the chat closes", async () => {
  const runner = await openThread();
  expect(runner.store.stoppedByMember("u1")).toBe(false);
  runner.store.stop("t1", "u1");
  runner.store.closeThread("t1");
  expect(runner.store.stoppedByMember("u1")).toBe(true);
});

test("Edit asks the runner to offer the message back, and says why when it was already sent", async () => {
  const runner = await openThread();
  const edit = runner.store.returnFollowUp("t1", "f1");
  expect(runner.sent("followUp/return")[0]?.params).toEqual({
    threadId: "t1",
    itemId: "f1",
  });
  runner.sent("followUp/return")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.not_waiting, message: "Sent." },
  });
  expect(await edit).toBe("followUp.gone");
});

test("Send now and Withdraw name the item and resolve null once the runner did it, and say why when it was already sent", async () => {
  const runner = await openThread();
  const sendNow = runner.store.steerFollowUp("t1", "f1", "u1");
  expect(runner.sent("followUp/steer")[0]?.params).toEqual({
    threadId: "t1",
    itemId: "f1",
    turnId: "u1",
  });
  runner.sent("followUp/steer")[0]?.answer({ outcome: "result", result: {} });
  expect(await sendNow).toBeNull();

  const withdraw = runner.store.withdrawFollowUp("t1", "f1");
  runner.sent("followUp/withdraw")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.not_waiting, message: "Sent." },
  });
  expect(await withdraw).toBe("followUp.gone");
});

// A thread opens in a pane beside its chat, so both stay open and live; another chat closes both.
test("a thread opens beside its chat and both stay open; opening another chat closes them", async () => {
  const runner = await openThread(idleSnapshot);
  runner.store.openThread("t2", "t1");
  runner.store.openThread("t1", "t2");
  expect(Object.keys(runner.store.getState().open).toSorted()).toEqual([
    "t1",
    "t2",
  ]);
  expect(runner.sent("thread/unsubscribe")).toEqual([]);

  runner.store.openThread("t3");
  expect(Object.keys(runner.store.getState().open)).toEqual(["t3"]);
  expect(runner.sent("thread/unsubscribe").map(({ params }) => params)).toEqual(
    [{ threadId: "t1" }, { threadId: "t2" }],
  );
});

// The Activity tab: what arrives in a conversation the window shows is read as it comes,
// that row alone; a row a reconnect brings stays unread; opening reads up to the newest row held;
// and the rows the window keeps stay bounded.
const activityRow = (
  id: number,
  threadId: string,
  read = false,
  agentId = "a1",
): Activity => ({
  id,
  kind: "reply",
  agentId,
  threadId,
  turnId: `u${id}`,
  itemId: `i${id}`,
  thread: null,
  text: `Reply ${id}`,
  status: null,
  at: id,
  read,
});

test("Activity: the first page after each Ready, a row of a shown conversation read as it arrives, reads up to the newest row, pages, and rows going with their thread", async () => {
  const row = activityRow;
  const runner = await openThread(idleSnapshot);
  runner.store.showing(["t1"]);
  const list = () => runner.sent("activity/list");
  const reads = () => runner.sent("activity/read").map(({ params }) => params);
  expect(list().map(({ params }) => params)).toEqual([{ limit: 50 }]);
  list()[0]?.answer({
    outcome: "result",
    result: {
      activities: [row(8, "t9"), row(7, "t1", true)],
      next: 7,
      unread: 1,
    },
  });
  await settle();
  const activity = () => runner.store.getState().activity;
  expect(activity()).toMatchObject({ loaded: true, unread: 1, next: 7 });

  // Elsewhere, a row arrives unread; in the shown thread t1, read at once, and the host is told of
  // that row alone.
  runner.notify({
    method: "activity/updated",
    params: { unread: 2, added: row(9, "t9") },
  });
  runner.notify({
    method: "activity/updated",
    params: { unread: 3, added: row(10, "t1") },
  });
  expect(activity().unread).toBe(2);
  expect(activity().rows.map(({ id, read }) => [id, read])).toEqual([
    [10, true],
    [9, false],
    [8, false],
    [7, true],
  ]);
  expect(reads()).toEqual([{ id: 10 }]);

  // A card's row comes again once the card is settled, and replaces the one held.
  runner.notify({
    method: "activity/updated",
    params: {
      unread: 2,
      changed: { ...row(8, "t9"), kind: "question", status: "answered" },
    },
  });
  expect(activity().rows.find(({ id }) => id === 8)).toMatchObject({
    kind: "question",
    status: "answered",
    read: false,
  });
  // Mark as unread on a thread in the Threads tab: its newest reply's row comes again unread, and
  // replaces the one the window had read.
  runner.notify({
    method: "activity/updated",
    params: { unread: 3, changed: { ...row(10, "t1"), read: false } },
  });
  expect(activity().rows.find(({ id }) => id === 10)?.read).toBe(false);
  runner.notify({
    method: "activity/updated",
    params: { unread: 2, changed: { ...row(10, "t1"), read: true } },
  });

  // Opened, a thread's rows are read up to the newest the window holds.
  runner.store.readActivity("t9");
  expect(reads()[1]).toEqual({ threadId: "t9", through: 10 });
  runner.notify({
    method: "activity/updated",
    params: { unread: 1, read: { threadId: "t9", through: 8 } },
  });
  expect(activity().rows.map(({ read }) => read)).toEqual([
    true,
    false,
    true,
    true,
  ]);

  // The next page joins the rows.
  runner.store.loadMoreActivity();
  expect(list()[1]?.params).toEqual({ limit: 50, before: 7 });
  list()[1]?.answer({
    outcome: "result",
    result: { activities: [row(3, "t9")], next: null, unread: 1 },
  });
  await settle();
  expect(activity().rows.map(({ id }) => id)).toEqual([10, 9, 8, 7, 3]);
  runner.notify({
    method: "thread/deleted",
    params: { threadId: "t9", parent: null },
  });
  expect(activity().rows.map(({ id }) => id)).toEqual([10, 7]);

  // While the connection is lost, the open thread catches up: a row for it stays unread, and
  // Ready loads the first page again. Once caught up, a new row there is read alone: the one
  // the reconnect brought stays unread.
  runner.lose();
  runner.ready();
  runner.notify({
    method: "activity/updated",
    params: { unread: 1, added: row(11, "t1") },
  });
  expect(activity().rows[0]).toMatchObject({ id: 11, read: false });
  expect(activity().unread).toBe(1);
  expect(list()).toHaveLength(3);
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 6 } });
  await settle();
  runner.notify({
    method: "activity/updated",
    params: { unread: 2, added: row(12, "t1") },
  });
  expect(reads().at(-1)).toEqual({ id: 12 });
  expect(
    activity()
      .rows.slice(0, 2)
      .map(({ id, read }) => [id, read]),
  ).toEqual([
    [12, true],
    [11, false],
  ]);

  // A thread just opened, before its snapshot, will show what the row says: read, and the host
  // told. In a narrow window its pane covers the chat, whose new row stays unread.
  runner.store.openThread("t5", "t1");
  runner.store.showing(["t5"]);
  runner.notify({
    method: "activity/updated",
    params: { unread: 2, added: row(13, "t5") },
  });
  runner.notify({
    method: "activity/updated",
    params: { unread: 3, added: row(14, "t1") },
  });
  expect(
    activity()
      .rows.slice(0, 2)
      .map(({ id, read }) => [id, read]),
  ).toEqual([
    [14, false],
    [13, true],
  ]);
  expect(reads().at(-1)).toEqual({ id: 13 });
});

// A sign-in's or a run failure's row, kept in the shown chat, opens the agent's
// details, so arriving while the chat shows, it stays unread.
test("Activity: a row that opens the agent's details stays unread as it arrives in a shown conversation", async () => {
  const runner = await openThread(idleSnapshot);
  runner.store.showing(["t1"]);
  runner.sent("activity/list")[0]?.answer({
    outcome: "result",
    result: { activities: [], next: null, unread: 0 },
  });
  await settle();
  runner.notify({
    method: "activity/updated",
    params: {
      unread: 1,
      added: {
        ...activityRow(11, "t1"),
        kind: "signIn",
        turnId: null,
        itemId: null,
      },
    },
  });
  expect(runner.store.getState().activity.rows[0]).toMatchObject({
    id: 11,
    read: false,
  });
  expect(runner.sent("activity/read")).toEqual([]);
});

// The menu only watches a few agents. Failure rows must follow another window's changes
// even while the member is chatting with a different agent.
test("Activity: Pause follows the same failing routine and never returns for an earlier streak", async () => {
  const runner = await openThread(idleSnapshot);
  const routine: Routine = {
    id: "stock",
    agentId: "a2",
    threadId: null,
    name: "Stock",
    instruction: "Check supplies.",
    when: "Every five minutes",
    schedule: "*/5 * * * *",
    timeZone: "UTC",
    report: "attention",
    paused: false,
    createdAt: 1,
    nextRunAt: 100,
    lastRun: null,
    failing: 3,
  };
  const failed = (id: number, inRow: number): Activity => ({
    ...activityRow(id, "t2", false, "a2"),
    kind: "run",
    itemId: null,
    turnId: null,
    text: "Stock sheet missing",
    routine: { id: routine.id, name: routine.name, inRow },
  });
  const update = (change: Partial<Routine>) =>
    runner.notify({
      method: "routine/updated",
      params: { routine: { ...routine, ...change } },
    });
  const states = () =>
    runner.store.getState().activity.rows.map((row) => row.routine?.inactive);
  runner.sent("activity/list")[0]?.answer({
    outcome: "result",
    result: {
      activities: [failed(4, 4), failed(3, 3), failed(2, 2)],
      next: null,
      unread: 3,
    },
  });
  await settle();
  update({ id: "other", paused: true, nextRunAt: null });
  expect(states()).toEqual([undefined, undefined, undefined]);
  update({ paused: true, nextRunAt: null });
  expect(states()).toEqual(["paused", "paused", undefined]);
  update({});
  expect(states()).toEqual([undefined, undefined, undefined]);
  // The last run of a one-time schedule can become part of a recurring schedule again.
  update({ nextRunAt: null });
  expect(states()).toEqual(["ended", "ended", undefined]);
  update({});
  expect(states()).toEqual([undefined, undefined, undefined]);
  update({ failing: undefined });
  update({ failing: 3 });
  runner.notify({
    method: "activity/updated",
    params: { unread: 4, added: failed(7, 3) },
  });
  expect(states()).toEqual([undefined, "past", "past", undefined]);
  runner.notify({
    method: "routine/deleted",
    params: { agentId: "a2", routineId: "stock" },
  });
  update({ id: "replacement" });
  expect(states()).toEqual(["deleted", "deleted", "deleted", "deleted"]);
});

test("Activity: arrivals keep at most two pages of rows and the cursor reaches the rest; leaving the tab keeps one; an agent's deletion takes its rows", async () => {
  const runner = await openThread(idleSnapshot);
  runner.sent("activity/list")[0]?.answer({
    outcome: "result",
    result: { activities: [], next: null, unread: 0 },
  });
  await settle();
  const activity = () => runner.store.getState().activity;
  for (let id = 1; id <= 120; id++)
    runner.notify({
      method: "activity/updated",
      params: {
        unread: 100,
        added: activityRow(id, `t${id}`, false, id % 2 ? "a1" : "a2"),
      },
    });
  expect(activity().rows).toHaveLength(100);
  expect([activity().rows[0]?.id, activity().next]).toEqual([120, 21]);
  runner.store.trimActivity();
  expect(activity().rows).toHaveLength(50);
  expect(activity().next).toBe(71);
  // Rows of threads the window never listed go with their agent.
  runner.notify({ method: "agent/deleted", params: { agentId: "a2" } });
  expect(activity().rows.every(({ agentId }) => agentId === "a1")).toBe(true);
  expect(activity().rows).toHaveLength(25);
});

// Deleting a message: every window hears it, so an open thread whose parent it was
// shows it deleted and a search lets go of it; and an Activity row names its thread by the title it
// has now.
test("a deleted message reaches an open thread's parent and the deleted set, and Activity rows take their thread's new title", async () => {
  const runner = await openThread({
    ...idleSnapshot,
    parent: { type: "userMessage", id: "p1", text: "Plan the move" },
  });
  runner.sent("activity/list")[0]?.answer({
    outcome: "result",
    result: {
      activities: [{ ...activityRow(5, "t5"), thread: "Plan the move" }],
      next: null,
      unread: 1,
    },
  });
  await settle();

  runner.notify({
    method: "message/deleted",
    params: { messages: [{ threadId: "chat", itemId: "p1" }] },
  });
  const state = () => runner.store.getState();
  expect(state().open.t1?.parent).toEqual({
    type: "userMessage",
    id: "p1",
    text: "",
    deleted: true,
  });
  expect(state().deleted).toEqual({ p1: true });

  // A row names its thread by its title: a new title, a made one, a rename or the one a
  // deleted first message leaves, reaches the rows as it comes, also for a thread the window does
  // not hold.
  runner.notify({
    method: "thread/event",
    params: {
      threadId: "t5",
      seq: 9,
      event: {
        type: "thread/updated",
        thread: { ...idleSnapshot.thread, id: "t5", title: "Sign it as Margo" },
      },
    },
  });
  expect(state().activity.rows.map(({ thread }) => thread)).toEqual([
    "Sign it as Margo",
  ]);
});

// QA of 8 Dec: a routine's run summary took its result in the chat while the thread on it kept its
// first form on top. A message a thread hangs on reaches the thread as it changes, whether or not
// its chat is open.
test("a changed message a thread hangs on reaches the open thread's parent", async () => {
  const runner = await openThread({
    ...idleSnapshot,
    parent: {
      type: "agentMessage",
      id: "p1",
      text: "Waiting for your answer.",
      routine: { id: "r1", runId: "run1", name: "Open invoices" },
    },
  });
  runner.notify({
    method: "thread/event",
    params: {
      threadId: "chat",
      seq: 7,
      event: {
        type: "item/updated",
        turnId: "u1",
        item: {
          type: "agentMessage",
          id: "p1",
          text: "Sent the reminder.",
          routine: { id: "r1", runId: "run1", name: "Open invoices" },
        },
      },
    },
  });
  expect(runner.store.getState().open.t1?.parent).toMatchObject({
    text: "Sent the reminder.",
  });
});

// Threads on a chat's messages: the window lists them while busy, keeps a left chat's
// lines current, and lets go of one the host no longer has.
const child = (id: string, change: Partial<ThreadSnapshot["thread"]> = {}) => ({
  ...idleSnapshot.thread,
  id,
  agentId: "a1",
  ownerChatId: "t1",
  parent: { threadId: "t1", itemId: `m-${id}` },
  ...change,
});

function threadUpdated(
  runner: ReturnType<typeof fakeRunner>,
  thread: ThreadSnapshot["thread"],
  seq = 1,
) {
  runner.notify({
    method: "thread/event",
    params: {
      threadId: thread.id,
      seq,
      event: { type: "thread/updated", thread },
    },
  });
}

// Code review of the integration: a thread's reply, or another app's read of it, while the window
// was away moved only that thread's header, which the window holds without a subscription, so the
// line's unread dot stayed as it was.
test("after a reconnect the headers of the chat's threads are read again, and one left out is gone", async () => {
  const runner = await openThread({
    ...idleSnapshot,
    threads: [child("c1", { unreadFrom: "u5" }), child("c2")],
  });
  runner.lose();
  runner.ready();
  const asked = runner.sent("thread/headers");
  expect(asked.map(({ params }) => params)).toEqual([
    { threadIds: ["c1", "c2"] },
  ]);
  // c1's reply was read in another app; c2 was deleted.
  asked[0]?.answer({
    outcome: "result",
    result: { threads: [child("c1", { unreadFrom: null })] },
  });
  await settle();
  expect(runner.store.getState().open.t1?.threads).toEqual([
    child("c1", { unreadFrom: null }),
  ]);
});

// QA of 8 Dec: a routine's run the host started as it came back put its message in the chat and a
// thread on it before the window was connected again, so the window never heard the thread's header
// and the message showed no line until a reload. A chat that catches up reads its newest threads.
test("after a reconnect a chat that catches up takes the threads started on its messages meanwhile", async () => {
  const runner = await openThread(idleSnapshot);
  runner.lose();
  runner.ready();
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({
      outcome: "result",
      result: { snapshot: null, lastSeq: 7 },
    });
  await settle();
  // The replay brings the run's message; the chat's threads are read after it.
  runner.notify({
    method: "thread/event",
    params: {
      threadId: "t1",
      seq: 7,
      event: {
        type: "item/started",
        turnId: "u1",
        item: { type: "agentMessage", id: "m-run", text: "" },
      },
    },
  });
  const asked = runner.sent("thread/headers");
  expect(asked.map(({ params }) => params)).toEqual([
    { itemIds: ["i1", "i2", "m-run"] },
  ]);
  const started = child("c3", { parent: { threadId: "t1", itemId: "m-run" } });
  asked[0]?.answer({
    outcome: "result",
    result: { threads: [started] },
  });
  await settle();
  expect(runner.store.getState().open.t1?.threads).toEqual([started]);
});

test("live branches in a nested conversation keep the three newest links per message", async () => {
  const runner = await openThread({
    ...idleSnapshot,
    thread: { ...idleSnapshot.thread, ownerChatId: "main" },
  });
  for (const at of [1, 3, 5, 2, 4])
    threadUpdated(
      runner,
      child(String(at), {
        ownerChatId: "main",
        parent: { threadId: "t1", itemId: "i2" },
        lastActivityAt: at,
      }),
    );
  expect(
    runner.store
      .getState()
      .open.t1?.threads.map(({ id }) => id)
      .toSorted(),
  ).toEqual(["3", "4", "5"]);
});

test("removing a source conversation clears its quoted text and keeps the child open", async () => {
  const runner = await openThread({
    ...idleSnapshot,
    thread: {
      ...idleSnapshot.thread,
      ownerChatId: "main",
      parent: { threadId: "source", itemId: "m" },
    },
    parent: { id: "m", type: "userMessage", text: "Brief" },
  });
  runner.notify({
    method: "thread/deleted",
    params: { threadId: "source", parent: null },
  });
  expect(runner.store.getState().open.t1).toMatchObject({
    parent: null,
    thread: { id: "t1", parent: null },
  });
});

// Review of the Threads tab: its rows took new headers only for threads whose message the chat had
// loaded, so a row further back kept its old title after its own Rename thread….
test("each thread's header reaches what holds a copy of it once it applies, whether or not a chat has loaded its message", async () => {
  const runner = await openThread(idleSnapshot);
  const heard: string[] = [];
  runner.store.onHeader(({ id, title }) => heard.push(`${id}: ${title}`));
  threadUpdated(runner, child("c9", { title: "Office lease" }));
  // The open chat's own header applies once; its duplicate and one past a gap do not.
  const chat = { ...idleSnapshot.thread, title: "Chat" };
  runner.emit(7, { type: "thread/updated", thread: chat });
  runner.emit(7, { type: "thread/updated", thread: chat });
  runner.emit(9, { type: "thread/updated", thread: chat });
  expect(heard).toEqual(["c9: Office lease", "t1: Chat"]);
});

// Review of the Threads tab: the host refuses Mark as unread for a thread with no reply of its
// agent's, and the tab says so.
test("Mark as unread the host refuses for want of a reply says so", async () => {
  const runner = fakeRunner();
  runner.ready();
  const marked = runner.store.updateThread("c1", { unread: true });
  runner.sent("thread/update")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.invalid_params, message: "no reply" },
  });
  expect(await marked).toBe("thread.markUnreadNone");
});

test("a thread on a message stays in the thread list while busy and leaves it once idle", async () => {
  const runner = await openThread(idleSnapshot);
  const listed = () => runner.store.getState().threads.map(({ id }) => id);
  threadUpdated(runner, child("c1", { runningTasks: 1 }));
  threadUpdated(runner, child("c2", { openCards: 1 }));
  threadUpdated(runner, child("c3"));
  // The open chat is listed from its snapshot.
  expect(listed()).toEqual(["t1", "c1", "c2"]);
  threadUpdated(runner, child("c1"), 2);
  expect(listed()).toEqual(["t1", "c2"]);

  // An agent's deletion closes its idle thread open in the pane too, which the list lacks.
  runner.store.openThread("c3", "t1");
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({
      outcome: "result",
      result: { snapshot: { ...idleSnapshot, thread: child("c3") } },
    });
  await settle();
  runner.notify({ method: "agent/deleted", params: { agentId: "a1" } });
  expect(runner.store.getState().open.c3).toBeUndefined();
  expect(runner.store.getState().gone.c3).toBe(true);
});

test("a chat left keeps its lines current: a thread deleted meanwhile has none when it opens again, and a moved one shows as it is", async () => {
  const runner = await openThread({
    ...idleSnapshot,
    threads: [child("c1"), child("c2")],
  });
  runner.store.openThread("t2");
  runner.notify({
    method: "thread/deleted",
    params: { threadId: "c1", parent: null },
  });
  threadUpdated(runner, child("c2", { replies: 4 }));

  runner.store.openThread("t1");
  expect(runner.store.getState().open.t1?.threads).toEqual([
    child("c2", { replies: 4 }),
  ]);
});

test("a thread the host no longer has is gone, as one deleted while the window ran", async () => {
  const runner = await openThread(idleSnapshot);
  runner.store.openThread("c1", "t1");
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({
      outcome: "error",
      error: { code: errorCodes.not_found, message: "No thread with that ID." },
    });
  await settle();
  const state = runner.store.getState();
  expect(Object.keys(state.open)).toEqual(["t1"]);
  expect(state.gone).toEqual({ c1: true });
});

// The host keeps a thread's failed mark; the window keeps its thread list as thread/list gives it,
// sees a failure that happens live while the thread shows, never one a replay or a later header
// brings, and tells the host when the member opens a thread it does not hold as not failed, also
// again while it shows.
test("a thread that is only failed leaves the thread list as thread/list leaves it out, a failure seen as it happens is opened at once, and opening a failed thread tells the host", async () => {
  const runner = await openThread(idleSnapshot);
  const onMessage = (id: string, failed: boolean) => ({
    ...idleSnapshot.thread,
    id,
    ownerChatId: "chat",
    parent: { threadId: "chat", itemId: `m-${id}` },
    failed,
  });
  const updated = (id: string, seq: number, failed: boolean) =>
    runner.notify({
      method: "thread/event",
      params: {
        threadId: id,
        seq,
        event: { type: "thread/updated", thread: onMessage(id, failed) },
      },
    });
  const opens = () => runner.sent("thread/open").map(({ params }) => params);
  const listedIds = () => runner.store.getState().threads.map(({ id }) => id);

  // Away from view, a failure stays for the member, and the list holds only what works or asks:
  // the chat counts the failed thread (`failedThreads`).
  updated("t9", 1, true);
  expect(listedIds()).not.toContain("t9");
  expect(opens()).toEqual([]);
  // Opened by the member, also again: the host is told each time it still holds it failed.
  runner.store.acknowledgeThread("t9");
  runner.store.acknowledgeThread("t9");
  expect(opens()).toEqual([{ threadId: "t9" }, { threadId: "t9" }]);
  updated("t9", 2, false);
  // A thread the window holds as not failed tells the host nothing.
  runner.store.acknowledgeThread("t1");
  expect(opens()).toHaveLength(2);

  // In view as it fails: seen at once, as an Activity row arriving there is read.
  runner.store.showing(["t1"]);
  runner.emit(7, {
    type: "thread/updated",
    thread: { ...onMessage("t1", true) },
  });
  expect(opens()).toEqual([
    { threadId: "t9" },
    { threadId: "t9" },
    { threadId: "t1" },
  ]);
  // A later header that still carries the failure, such as a wake's, is no new failure seen.
  runner.emit(8, {
    type: "thread/updated",
    thread: { ...onMessage("t1", true), activeTurnId: "u9" },
  });
  runner.emit(9, { type: "thread/updated", thread: onMessage("t1", false) });
  expect(opens()).toHaveLength(3);

  // A quiet reconnect replays a failure that happened while the window was away: it stays for
  // the member to open, though the thread shows.
  runner.ready();
  const again = runner.sent("thread/subscribe").at(-1);
  expect(again?.params).toMatchObject({ threadId: "t1", afterSeq: 9 });
  again?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 10 } });
  await settle();
  runner.emit(10, { type: "thread/updated", thread: onMessage("t1", true) });
  expect(opens()).toHaveLength(3);
  expect(runner.store.getState().open.t1?.thread?.failed).toBe(true);
});

// Code review of the tabs: a quiet reconnect left the Threads page as it was; each Ready the
// window hears counts, so what reads apart from the store reads again.
test("each Ready counts, also one after a loss the window never saw", async () => {
  const runner = fakeRunner();
  runner.ready();
  const first = runner.store.getState().readies;
  runner.ready();
  expect(runner.store.getState().readies).toBe(first + 1);
  runner.lose();
  runner.ready();
  expect(runner.store.getState().readies).toBe(first + 2);
});

// A copy from Also send to the chat can arrive while a different turn is writing the reply.
// Only the turn with the reply can read the chat, even if it is no longer the last turn.
test("a member's copy leaves Mark as unread alone and the live reply still counts", async () => {
  const runner = await openThread();
  runner.reply(3, "Ready.");
  const copy = { id: "copy", submissionId: "s2", modelId: "m1", startedAt: 2 };
  runner.emit(4, {
    type: "turn/started",
    turn: {
      ...copy,
      status: "inProgress",
      items: [
        {
          type: "userMessage",
          id: "i3",
          text: "Check the date",
          fromThread: { threadId: "p1", itemId: "p2" },
        },
      ],
    },
  });
  runner.emit(5, {
    type: "turn/completed",
    turn: { ...copy, status: "completed", completedAt: 2 },
  });
  expect(runner.store.getState().endedLive).toEqual({});
  runner.emit(6, {
    type: "turn/completed",
    turn: {
      id: "u1",
      submissionId: "earlier",
      modelId: "m1",
      startedAt: 1,
      status: "completed",
      completedAt: 3,
    },
  });
  expect(runner.store.getState().endedLive).toEqual({ t1: "u1" });
});

// An end that creates no unread message left the window waiting for the next manual mark.
test.each([
  ["a silent wake", [], { status: "completed", silent: true }, {}],
  [
    "a routine's own line",
    [{ type: "routine", id: "r", routineId: "r1" }],
    { status: "completed" },
    {},
  ],
  [
    "a blank reply",
    [{ type: "agentMessage", id: "i2", text: "  " }],
    { status: "completed" },
    {},
  ],
  [
    "a reply the member stopped",
    [{ type: "agentMessage", id: "i2", text: "One" }],
    { status: "interrupted", reason: "user_cancelled" },
    {},
  ],
  [
    "an interruption before a reply",
    [],
    { status: "interrupted", reason: "time_limit" },
    {},
  ],
  [
    "a failure before a reply",
    [],
    {
      status: "failed",
      error: { code: "provider_error", message: "Unavailable" },
    },
    { t1: "u1" },
  ],
  [
    "an interrupted reply",
    [{ type: "agentMessage", id: "i2", text: "One" }],
    { status: "interrupted", reason: "time_limit" },
    { t1: "u1" },
  ],
] as const)(
  "the live endings that can read the chat after %s",
  async (_, items, ending, expected) => {
    const runner = await openThread({
      ...snapshot,
      turns: [{ ...turn, items: [...items] }],
    });
    const { items: _items, ...header } = turn;
    runner.emit(3, {
      type: "turn/completed",
      turn: { ...header, ...ending, completedAt: 2 },
    });
    expect(runner.store.getState().endedLive).toEqual(expected);
  },
);

// A quiet reconnect can replay the end of a reply the member never saw.
test("a routine's post heard live is kept for the read, and one a replay brings is not", async () => {
  const runner = await openThread(idleSnapshot);
  const post = (seq: number, id: string) => {
    const header = {
      id,
      submissionId: `s-${id}`,
      modelId: "m1",
      startedAt: seq,
    };
    const item = {
      type: "agentMessage" as const,
      id: `i-${id}`,
      text: "Finished.",
      routine: { id: "r1", name: "Invoices", runId: `run-${id}` },
    };
    runner.emit(seq, {
      type: "turn/started",
      turn: { ...header, status: "inProgress", items: [] },
    });
    runner.emit(seq + 1, { type: "item/started", turnId: id, item });
    runner.emit(seq + 2, { type: "item/completed", turnId: id, item });
    runner.emit(seq + 3, {
      type: "turn/completed",
      turn: { ...header, status: "completed", completedAt: seq + 3 },
    });
  };
  post(7, "u2");
  expect(runner.store.getState().endedLive).toEqual({ t1: "u2" });
  runner.ready();
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 14 } });
  await settle();
  post(11, "u3");
  expect(runner.store.getState().endedLive).toEqual({ t1: "u2" });
  post(15, "u4");
  expect(runner.store.getState().endedLive).toEqual({ t1: "u4" });
});

// Practices review: the chat's line, the Activity rows and the copies of a thread's message took a
// thread event before its sequence was checked, so a duplicate, or an event past a gap, rewrote
// them while the thread's own projection kept the last state.
test("a duplicate or an event past a gap changes no copy of what it carries until it applies: the chat's line, Activity rows and a thread's message", async () => {
  const runner = await openThread({
    ...idleSnapshot,
    threads: [
      child("c1", { title: "Reply", parent: { threadId: "t1", itemId: "i2" } }),
    ],
  });
  runner.sent("activity/list")[0]?.answer({
    outcome: "result",
    result: {
      activities: [{ ...activityRow(5, "c1"), thread: "Reply" }],
      next: null,
      unread: 1,
    },
  });
  runner.store.openThread("c1", "t1");
  const hi = { type: "agentMessage" as const, id: "i2", text: "Hi" };
  runner
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({
      outcome: "result",
      result: {
        snapshot: {
          ...idleSnapshot,
          thread: child("c1", {
            title: "Reply",
            parent: { threadId: "t1", itemId: "i2" },
          }),
          asOfSeq: 7,
          parent: hi,
        },
      },
    });
  await settle();
  const state = () => runner.store.getState();
  const titles = () => ({
    open: state().open.c1?.thread?.title,
    line: state().open.t1?.threads.find(({ id }) => id === "c1")?.title,
    activity: state().activity.rows[0]?.thread,
  });
  const titled = (title: string) =>
    child("c1", { title, parent: { threadId: "t1", itemId: "i2" } });
  const each = (title: string) => ({
    open: title,
    line: title,
    activity: title,
  });

  threadUpdated(runner, titled("New"), 8);
  expect(titles()).toEqual(each("New"));
  // A replay of an event already applied, then one past a gap.
  threadUpdated(runner, titled("Reply"), 7);
  expect(titles()).toEqual(each("New"));
  threadUpdated(runner, titled("Gap"), 10);
  expect(titles()).toEqual(each("New"));
  expect(state().open.c1?.syncing).toBe(true);

  // The same for the chat's message the thread hangs on.
  const edited = (text: string): ThreadEvent => ({
    type: "item/updated",
    turnId: "u1",
    item: { ...hi, text },
  });
  runner.emit(7, edited("Edited"));
  expect(state().open.c1?.parent).toEqual({ ...hi, text: "Edited" });
  runner.emit(7, edited("Again"));
  runner.emit(9, edited("Gap"));
  expect(state().open.c1?.parent).toEqual({ ...hi, text: "Edited" });

  // The thread's catch-up applies the events it held back, to every copy.
  runner
    .sent("thread/subscribe")
    .findLast(
      ({ params }) => (params as { threadId: string }).threadId === "c1",
    )
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 10 } });
  await settle();
  threadUpdated(runner, titled("Nine"), 9);
  threadUpdated(runner, titled("Gap"), 10);
  expect(titles()).toEqual(each("Gap"));
  expect(state().open.c1?.syncing).toBe(false);
});

// Practices review: whether the window follows a chat live, catches up after a reconnect or opens
// it afresh, it shows the same chat for the same history. A thread started on a message the chat
// holds, by another app while the window was away, changes no event of the chat's, so a catch-up
// that replayed nothing never read it and its message showed no line until the chat opened afresh.
test("live, a catch-up after a reconnect and a fresh open show the same chat for the same events, a thread started meanwhile on its message included", async () => {
  const reaction = { itemId: "i1", emoji: "👍", agentId: "a1", at: 3 };
  const started = child("c1", { parent: { threadId: "t1", itemId: "i2" } });
  const replied = { ...started, replies: 1, lastActivityAt: 4 };
  const renamed = { ...idleSnapshot.thread, title: "Moving" };
  const chatEvents: [number, ThreadEvent][] = [
    [7, { type: "reaction/added", turnId: "u1", reaction }],
    [8, { type: "thread/updated", thread: renamed }],
  ];
  // What the chat holds after them, written out on its own, so two routes wrong the same way fail.
  const expected = {
    thread: renamed,
    turns: [{ ...(idleSnapshot.turns[0] as Turn), reactions: [reaction] }],
    live: [],
    earlier: null,
    threads: [replied],
    parent: null,
    lastSeq: 8,
    syncing: false,
  };
  const shown = (open: OpenThread | undefined) => ({
    thread: open?.thread,
    turns: open?.turns,
    live: open?.live,
    earlier: open?.earlier,
    threads: open?.threads,
    parent: open?.parent,
    lastSeq: open?.lastSeq,
    syncing: open?.syncing,
  });

  // Live: the window hears each event as it happens.
  const live = await openThread(idleSnapshot);
  threadUpdated(live, started, 1);
  threadUpdated(live, replied, 2);
  for (const [seq, event] of chatEvents) live.emit(seq, event);
  expect(shown(live.store.getState().open.t1)).toEqual(expected);

  // Catch-up: the window was away for all of it, and the chat replays its own events.
  const away = await openThread(idleSnapshot);
  away.lose();
  away.ready();
  away
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 8 } });
  await settle();
  for (const [seq, event] of chatEvents) away.emit(seq, event);
  away
    .sent("thread/headers")
    .at(-1)
    ?.answer({ outcome: "result", result: { threads: [replied] } });
  await settle();
  expect(shown(away.store.getState().open.t1)).toEqual(expected);

  // The same with nothing of the chat's own to replay: the thread on its message still comes.
  const quiet = await openThread(idleSnapshot);
  quiet.lose();
  quiet.ready();
  quiet
    .sent("thread/subscribe")
    .at(-1)
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 6 } });
  await settle();
  quiet
    .sent("thread/headers")
    .at(-1)
    ?.answer({ outcome: "result", result: { threads: [replied] } });
  await settle();
  expect(shown(quiet.store.getState().open.t1)).toEqual({
    ...expected,
    thread: idleSnapshot.thread,
    turns: idleSnapshot.turns,
    lastSeq: 6,
  });

  // Fresh: the snapshot the runner gives after the same events.
  const fresh = await openThread({
    ...idleSnapshot,
    thread: renamed,
    turns: expected.turns,
    asOfSeq: 8,
    threads: [replied],
  });
  expect(shown(fresh.store.getState().open.t1)).toEqual(expected);
});

// Code review: a child thread reopened from the cache took a snapshot past the replay limit, which
// stood for a rename the window had held back past a gap; the pane showed the new title while the
// chat's line and the Activity row kept the old one.
test("a snapshot reaches every copy its events would have: the chat's line, Activity rows, the header's listeners and the threads on its messages", async () => {
  const hi = { type: "agentMessage" as const, id: "i2", text: "Hi" };
  const titled = (title: string) =>
    child("c1", { title, parent: { threadId: "t1", itemId: "i2" } });
  const runner = await openThread({
    ...idleSnapshot,
    threads: [titled("Before")],
  });
  runner.sent("activity/list")[0]?.answer({
    outcome: "result",
    result: {
      activities: [{ ...activityRow(5, "c1"), thread: "Before" }],
      next: null,
      unread: 1,
    },
  });
  const childSnapshot = (title: string, asOfSeq: number) => ({
    outcome: "result" as const,
    result: {
      snapshot: { ...idleSnapshot, thread: titled(title), asOfSeq, parent: hi },
    },
  });
  runner.store.openThread("c1", "t1");
  runner.sent("thread/subscribe").at(-1)?.answer(childSnapshot("Before", 7));
  await settle();
  runner.store.closeThread("c1");
  const heard: string[] = [];
  runner.store.onHeader(({ title }) => heard.push(title));

  // Opened again from the cache, at seq 7: the rename comes past a gap, then the snapshot.
  runner.store.openThread("c1", "t1");
  threadUpdated(runner, titled("After"), 2009);
  runner.sent("thread/subscribe").at(-1)?.answer(childSnapshot("After", 2009));
  await settle();
  const state = () => runner.store.getState();
  expect({
    open: state().open.c1?.thread?.title,
    line: state().open.t1?.threads[0]?.title,
    activity: state().activity.rows[0]?.thread,
    heard,
  }).toEqual({
    open: "After",
    line: "After",
    activity: "After",
    heard: ["After"],
  });

  // The chat's own snapshot, as after a catch-up too long to replay, reaches the thread on its
  // message.
  runner.lose();
  runner.ready();
  const edited = { ...hi, text: "Edited" };
  runner
    .sent("thread/subscribe")
    .find(
      ({ params }) =>
        (params as { threadId: string }).threadId === "t1" &&
        (params as { afterSeq: number | null }).afterSeq === 6,
    )
    ?.answer({
      outcome: "result",
      result: {
        snapshot: {
          ...idleSnapshot,
          turns: [{ ...(idleSnapshot.turns[0] as Turn), items: [edited] }],
          asOfSeq: 2100,
        },
      },
    });
  await settle();
  expect(state().open.c1?.parent).toEqual(edited);
});

// Code review: a catch-up read only the first page of the chat's threads, so of 51 threads started
// on its messages while the window was away the oldest showed no line; cycle 2: stopping at a thread
// the window held missed them too after a read cut off, or a header read again before the chat
// opened. A catch-up reads the links of every loaded message.
const messages = Array.from({ length: 52 }, (_, i) => `m${i}`);
const onMessage = (itemId: string, lastActivityAt: number) =>
  child(`c-${itemId}`, { parent: { threadId: "t1", itemId }, lastActivityAt });
const heldChild = onMessage("m0", 1);
// 51 threads started while away, newest first.
const startedAway = messages.slice(1).map((id, i) => onMessage(id, 100 - i));
const chatOfMessages = {
  ...idleSnapshot,
  turns: [
    {
      ...(idleSnapshot.turns[0] as Turn),
      items: messages.map((id) => ({
        type: "agentMessage" as const,
        id,
        text: id,
      })),
    },
  ],
  threads: [heldChild],
};

/** The chat's catch-up after a reconnect, with nothing to replay; `reopen` opens it again first. */
async function catchUp(
  runner: ReturnType<typeof fakeRunner>,
  pages: { threads: Thread[] }[],
  pageReply: (page: number) => "result" | "noReply" = () => "result",
) {
  runner
    .sent("thread/subscribe")
    .findLast(
      ({ params }) => (params as { threadId: string }).threadId === "t1",
    )
    ?.answer({ outcome: "result", result: { snapshot: null, lastSeq: 6 } });
  await settle();
  for (const [page, result] of pages.entries()) {
    const outcome = pageReply(page);
    runner
      .sent("thread/headers")
      .at(-1)
      ?.answer(
        outcome === "result" ? { outcome, result } : { outcome: "noReply" },
      );
    await settle();
  }
}

const fullPages = [
  { threads: [heldChild, ...startedAway.slice(0, 49)] },
  { threads: startedAway.slice(49) },
];

test.each([
  {
    away: "with nothing in between",
    run: async (runner: ReturnType<typeof fakeRunner>) => {
      runner.lose();
      runner.ready();
      await catchUp(runner, fullPages);
    },
  },
  {
    away: "after a catch-up cut off before its last page",
    run: async (runner: ReturnType<typeof fakeRunner>) => {
      runner.lose();
      runner.ready();
      await catchUp(runner, fullPages, (page) =>
        page === 1 ? "noReply" : "result",
      );
      runner.lose();
      runner.ready();
      await catchUp(runner, fullPages);
    },
  },
  {
    away: "with a header of the chat's thread read again before the chat opened",
    run: async (runner: ReturnType<typeof fakeRunner>) => {
      const newest = onMessage("m0", 200);
      runner.store.openThread("t2");
      runner.lose();
      runner.ready();
      runner
        .sent("thread/headers")
        .at(-1)
        ?.answer({ outcome: "result", result: { threads: [newest] } });
      await settle();
      runner.store.openThread("t1");
      await catchUp(runner, [
        { threads: [newest, ...startedAway.slice(0, 49)] },
        { threads: startedAway.slice(49) },
      ]);
    },
  },
])(
  "a catch-up reads recent branches for all loaded messages, $away",
  async ({ run }) => {
    const runner = await openThread(chatOfMessages);
    await run(runner);
    expect(runner.sent("thread/headers").at(-1)?.params).toEqual({
      itemIds: ["m50", "m51"],
    });
    expect(
      runner.store
        .getState()
        .open.t1?.threads.map(({ id }) => id)
        .toSorted(),
    ).toEqual([heldChild, ...startedAway].map(({ id }) => id).toSorted());
  },
);

// Code review, cycle 2: the pane closed before the snapshot of a child reopened from the cache
// came, so the rename it stood for, held back past a gap, reached neither the chat's line nor the
// Activity row.
test("a snapshot that comes after its thread closed still reaches the chat's line, Activity rows and the header's listeners", async () => {
  const titled = (title: string) =>
    child("c1", { title, parent: { threadId: "t1", itemId: "i2" } });
  const runner = await openThread({
    ...idleSnapshot,
    threads: [titled("Before")],
  });
  runner.sent("activity/list")[0]?.answer({
    outcome: "result",
    result: {
      activities: [{ ...activityRow(5, "c1"), thread: "Before" }],
      next: null,
      unread: 1,
    },
  });
  const childSnapshot = (title: string, asOfSeq: number) => ({
    outcome: "result" as const,
    result: { snapshot: { ...idleSnapshot, thread: titled(title), asOfSeq } },
  });
  runner.store.openThread("c1", "t1");
  runner.sent("thread/subscribe").at(-1)?.answer(childSnapshot("Before", 7));
  await settle();
  runner.store.closeThread("c1");
  threadUpdated(runner, titled("Before"), 2008);
  const heard: string[] = [];
  runner.store.onHeader(({ title }) => heard.push(title));

  // Opened again from the cache at seq 7: the rename comes past a gap; the pane closes; then the
  // snapshot.
  runner.store.openThread("c1", "t1");
  threadUpdated(runner, titled("After"), 2009);
  runner.store.closeThread("c1");
  runner.sent("thread/subscribe").at(-1)?.answer(childSnapshot("After", 2009));
  await settle();
  const state = runner.store.getState();
  expect({
    open: state.open.c1,
    line: state.open.t1?.threads[0]?.title,
    activity: state.activity.rows[0]?.thread,
    heard,
  }).toEqual({
    open: undefined,
    line: "After",
    activity: "After",
    heard: ["After"],
  });
});

// Code review, cycle 2: the same for the thread list, with the child's last card closed: the list
// kept it busy, waiting on the member.
test("a snapshot that comes after its thread closed takes the thread off the thread list once idle", async () => {
  const waiting = child("c1", { openCards: 1, openQuestions: 1 });
  const answered = child("c1");
  const runner = await openThread({ ...idleSnapshot, threads: [waiting] });
  runner.sent("thread/list")[0]?.answer({
    outcome: "result",
    result: { threads: [idleSnapshot.thread, waiting] },
  });
  await settle();
  const snapshotOf = (thread: typeof waiting, asOfSeq: number) => ({
    outcome: "result" as const,
    result: { snapshot: { ...idleSnapshot, thread, asOfSeq } },
  });
  runner.store.openThread("c1", "t1");
  runner.sent("thread/subscribe").at(-1)?.answer(snapshotOf(waiting, 7));
  await settle();
  runner.store.closeThread("c1");
  expect(runner.store.getState().threads.map(({ id }) => id)).toContain("c1");

  runner.store.openThread("c1", "t1");
  threadUpdated(runner, answered, 2009);
  runner.store.closeThread("c1");
  runner.sent("thread/subscribe").at(-1)?.answer(snapshotOf(answered, 2009));
  await settle();

  expect(runner.store.getState().threads.map(({ id }) => id)).not.toContain(
    "c1",
  );
});

// Final review: a catch-up's pages of a chat's threads moved the chat's lines one thread at a
// time, each a pass over the lines and a change the window heard, so reopening a chat with 5,000
// threads made 5,000 changes. Each page now changes the chat's lines once.
test.each([100, 1000])(
  "a catch-up's pages of %i threads change the chat's lines once a page",
  async (count) => {
    const items = Array.from({ length: count }, (_, i) => `m${i}`);
    const held = items.map((itemId, i) =>
      child(`c-${itemId}`, {
        parent: { threadId: "t1", itemId },
        lastActivityAt: count - i,
      }),
    );
    const runner = await openThread({
      ...idleSnapshot,
      turns: [
        {
          ...(idleSnapshot.turns[0] as Turn),
          items: items.map((id) => ({
            type: "agentMessage" as const,
            id,
            text: id,
          })),
        },
      ],
      threads: held,
    });
    runner.lose();
    runner.ready();
    // The same threads again, one header request per page of messages.
    const pages = Array.from({ length: count / 50 }, (_, page) => ({
      threads: held.slice(page * 50, page * 50 + 50),
    }));
    let changes = 0;
    runner.store.subscribe(() => changes++);
    await catchUp(runner, pages);

    expect(
      runner
        .sent("thread/headers")
        .filter(({ params }) => "itemIds" in (params as object)),
    ).toHaveLength(pages.length);
    expect(changes).toBeLessThanOrEqual(pages.length + 1);
    expect(runner.store.getState().open.t1?.threads).toEqual(held);
  },
);

// Final review, cycle 2: a live header of a thread the chat's lines held read every loaded message
// before it found the thread held, so a model change's 500 headers took half a second. A thread
// the lines hold reads no message.
test.each([100, 5000])(
  "a live header of a thread the chat's lines hold reads none of the chat's %i loaded messages",
  async (count) => {
    let reads = 0;
    const items = Array.from({ length: count }, (_, i) => ({
      type: "agentMessage" as const,
      get id() {
        reads++;
        return `m${i}`;
      },
      text: "Hi",
    }));
    const held = child("c1", { parent: { threadId: "t1", itemId: "m0" } });
    const runner = await openThread({
      ...idleSnapshot,
      turns: [{ ...(idleSnapshot.turns[0] as Turn), items }],
      threads: [held],
    });
    reads = 0;
    threadUpdated(runner, { ...held, title: "New model" }, 2);
    expect(reads).toBe(0);
    expect(runner.store.getState().open.t1?.threads[0]?.title).toBe(
      "New model",
    );
  },
);
