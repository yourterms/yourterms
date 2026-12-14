import type { Agent, Thread, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  agentsMark,
  arrange,
  endedSilently,
  nextColor,
  primaryAgent,
  readNow,
  type Seen,
  type Shown,
  statusOf,
  statusWords,
  timeOf,
} from "./agents.ts";
import { busyOf, waitingIn } from "./chat/waiting.ts";
import { describeRow } from "./sidebar/AgentRow.tsx";

const agent = (id: string, change: Partial<Agent> = {}): Agent => ({
  id,
  name: `Agent ${id}`,
  color: "amber",
  chatId: `chat-${id}`,
  modelId: "m1",
  compactAt: null,
  primary: false,
  pinned: false,
  hidden: false,
  archived: false,
  unread: false,
  failed: false,
  createdAt: 1,
  ...change,
});

const chat = (agentId: string, change: Partial<Thread> = {}): Thread => ({
  id: `chat-${agentId}`,
  title: "Chat",
  projectId: null,
  agentId,
  modelId: "m1",
  pinned: false,
  archived: false,
  activeTurnId: null,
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
  ...change,
});

// Approvals, questions, a turn and background work are each their own status, from
// every thread of the agent that is not archived, and a failed chat turn from the agent.
test("an agent's statuses come apart from its threads and its failed mark", () => {
  const threads = [
    chat("a1", { activeTurnId: "u1", openCards: 3, openQuestions: 2 }),
    chat("a1", {
      id: "other",
      runningTasks: 2,
      openCards: 1,
      parent: { threadId: "chat-a1", itemId: "m1" },
    }),
    chat("a1", { id: "old", archived: true, openCards: 5, openQuestions: 5 }),
  ];

  expect(statusOf(agent("a1", { failed: true }), threads)).toEqual({
    waiting: 4,
    approvals: 2,
    questions: 2,
    failed: true,
    working: true,
    runningTasks: 2,
  });
  expect(
    arrange([agent("a1"), agent("a2")], threads).listed[1]?.status,
  ).toEqual({
    waiting: 0,
    approvals: 0,
    questions: 0,
    failed: false,
    working: false,
    runningTasks: 0,
  });
});

// Alone a status shows its words; several show compact labels, the actions owed a short word,
// working its icon alone and background work its count. One badge counts what waits; the tooltip
// splits approvals and questions again.
test("a row's words name every status apart", () => {
  const none = {
    waiting: 0,
    approvals: 0,
    questions: 0,
    failed: false,
    working: false,
    runningTasks: 0,
  };
  expect(statusWords(none)).toEqual([]);
  const all = {
    waiting: 4,
    approvals: 1,
    questions: 3,
    failed: true,
    working: true,
    runningTasks: 2,
  };
  expect(statusWords(all)).toEqual([
    "4 waiting on you",
    "Needs your approval",
    "3 questions for you",
    "Failed",
    "Working…",
    "2 in background",
  ]);
  expect(statusWords({ ...none, questions: 1 })).toEqual([
    "Asked you a question",
  ]);
});

// The primary agent first, then the pinned agents, then the others, each by the latest activity of
// its chat.
test("the list holds the primary agent first, then pinned agents, then the others, each by the most recent activity, with hidden and archived ones apart", () => {
  const agents = [
    agent("old", { primary: true }),
    agent("recent"),
    agent("pinned", { pinned: true }),
    agent("pinned later", { pinned: true }),
    agent("new", { createdAt: 50 }),
    agent("hidden", { hidden: true }),
    agent("archived", { archived: true, hidden: true }),
  ];
  const threads = [
    chat("old", { lastActivityAt: 10 }),
    chat("recent", { lastActivityAt: 100 }),
    chat("pinned", { lastActivityAt: 5 }),
    chat("pinned later", { lastActivityAt: 6 }),
  ];

  const { listed, hidden, archived } = arrange(agents, threads);

  expect(listed.map(({ agent }) => agent.id)).toEqual([
    "old",
    "pinned later",
    "pinned",
    "recent",
    "new",
  ]);
  expect(listed[3]?.chat?.id).toBe("chat-recent");
  expect(hidden.map(({ agent }) => agent.id)).toEqual(["hidden"]);
  expect(archived.map(({ agent }) => agent.id)).toEqual(["archived"]);
});

// A new message starts on the primary agent, which the host keeps off archived agents.
test("the primary agent is the host's unless it is archived, else the first in the list", () => {
  const threads = [chat("b", { lastActivityAt: 9 })];
  const choose = (agents: Agent[]) =>
    primaryAgent(agents, arrange(agents, threads))?.id ?? null;

  expect(choose([agent("a"), agent("b"), agent("c", { primary: true })])).toBe(
    "c",
  );
  expect(
    choose([
      agent("a"),
      agent("b"),
      agent("c", { primary: true, archived: true }),
    ]),
  ).toBe("b");
  expect(choose([agent("a", { archived: true })])).toBeNull();
});

// The shown conversations for `readNow`: the chat, idle or running `turn`, and a thread pane.
const inChat = (
  turnId: string | null = null,
  endedLive: string | null = null,
): Shown => ({ threadId: "c1", turnId, endedLive });
const inPane = (
  turnId: string | null = null,
  endedLive: string | null = null,
): Shown => ({ threadId: "p1", turnId, endedLive });
const start: Seen = { agentId: null, running: [], ended: false };

// The code review's case: another app marked the shown agent unread, and this app read it at once.
test("the shown agent is read when it is shown and when a turn the window saw running ends, never for a mark it did not see come", () => {
  const a1 = (unread: boolean) => ({ id: "a1", unread, failed: false });
  const shown = readNow(start, a1(true), [inChat()]);
  expect(shown.read).toBe("open");

  // Marked unread elsewhere, or after a reconnect: nothing the window showed ended.
  const marked = readNow(shown.seen, a1(true), [inChat()]);
  expect(marked.read).toBeNull();

  // A turn runs and ends; the host marks it unread after the thread's update arrives.
  const running = readNow(marked.seen, a1(true), [inChat("u1")]);
  expect(running.read).toBeNull();
  const ended = readNow(running.seen, a1(false), [inChat(null, "u1")]);
  expect(ended.read).toBeNull();
  const unread = readNow(ended.seen, a1(true), [inChat(null, "u1")]);
  expect(unread.read).toBe("read");
  // That turn is read now: a mark after it stays.
  expect(readNow(unread.seen, a1(true), [inChat(null, "u1")]).read).toBeNull();
});

// Only opening the agent acknowledges a failed turn, also one whose unread mark Mark as read
// cleared; a turn that ends while it shows only reads it.
test("a failed turn is acknowledged when the member opens the agent, not when its turn ends in view", () => {
  expect(
    readNow(start, { id: "a1", unread: false, failed: true }, [inChat()]).read,
  ).toBe("open");
  const shown = readNow(start, { id: "a2", unread: false, failed: false }, [
    inChat("u1"),
  ]);
  expect(shown.read).toBeNull();
  const failed = readNow(shown.seen, { id: "a2", unread: true, failed: true }, [
    inChat(null, "u1"),
  ]);
  expect(failed.read).toBe("read");
});

// Code review of the tabs (5 Dec 2026): a chat reply that ended while Threads was chosen read the
// agent, and so did closing a thread pane whose turn still ran; a turn counts only when its own
// conversation still shows as it ends.
test("a turn that ends out of view, or whose conversation stops showing before it ends, reads nothing", () => {
  const a1 = (unread: boolean) => ({ id: "a1", unread, failed: false });
  const shown = readNow(start, a1(false), [inChat("u1")]);
  // The member chooses Threads while the reply runs, then it ends there.
  const left = readNow(shown.seen, a1(false), []);
  expect(left.read).toBeNull();
  const endedUnseen = readNow(left.seen, a1(true), []);
  expect(endedUnseen.read).toBeNull();
  // A thread pane runs a turn and closes before it ends, while the chat's unread reply waits.
  const withPane = readNow(endedUnseen.seen, a1(true), [inPane("u2")]);
  expect(readNow(withPane.seen, a1(true), []).read).toBeNull();
  // A reply that runs and ends in view still reads the agent, beside a pane that keeps running.
  const again = readNow(endedUnseen.seen, a1(true), [
    inChat("u3"),
    inPane("u4"),
  ]);
  expect(
    readNow(again.seen, a1(true), [inChat(null, "u3"), inPane("u4")]).read,
  ).toBe("read");
});

// Code review of the tabs: after a quiet reconnect, a replay ended the chat's reply the member never
// saw, beside a pane still running; only an end heard live counts.
test("a turn whose end comes in a replay after a loss reads nothing, though its conversation shows", () => {
  const a1 = (unread: boolean) => ({ id: "a1", unread, failed: false });
  const shown = readNow(start, a1(false), [inChat("u1"), inPane("u2")]);
  // The replay brings the chat's next turn: u1 ended out of the window's hearing.
  const replayed = readNow(shown.seen, a1(true), [inChat("u5"), inPane("u2")]);
  expect(replayed.read).toBeNull();
  expect(
    readNow(replayed.seen, a1(true), [inChat(), inPane("u2")]).read,
  ).toBeNull();
});

// A silent wake left the window waiting for an unread mark it never brings, so a later Mark as
// unread was read at once.
test("a turn that ends silently reads nothing, and a later Mark as unread stays", () => {
  const a1 = (unread: boolean) => ({ id: "a1", unread, failed: false });
  const shown = readNow(start, a1(false), [inChat("u1")]);
  const silent = readNow(shown.seen, a1(false), [inChat(null, "u1")], true);
  expect(silent.read).toBeNull();
  expect(
    readNow(silent.seen, a1(true), [inChat(null, "u1")], true).read,
  ).toBeNull();
});

// Code review of 4 Dec 2026: a silent "thanks" in the chat made a reply that then ended in the
// thread beside it read as silent, so the window left that reply unread.
test("the turn that ended last decides whether the shown agent's turn ended silently", () => {
  const turn = (completedAt: number, silent: boolean): Turn => ({
    id: `t${completedAt}`,
    submissionId: `s${completedAt}`,
    modelId: "m",
    items: [],
    startedAt: 0,
    status: "completed",
    completedAt,
    ...(silent && { silent: true as const }),
  });
  expect(endedSilently([turn(1, true), turn(2, false)])).toBe(false);
  expect(endedSilently([turn(2, true), turn(1, false)])).toBe(true);
  expect(endedSilently([turn(1, true), undefined])).toBe(true);
  expect(
    endedSilently([
      turn(1, true),
      {
        id: "t3",
        submissionId: "s3",
        modelId: "m",
        items: [],
        startedAt: 2,
        status: "inProgress",
      },
    ]),
  ).toBe(true);
});

test("a list's time is the time today, Yesterday, the weekday this week, else the date", () => {
  const now = new Date(2026, 11, 2, 15, 0).getTime();
  const at = (...parts: [number, number, number, number?, number?]) =>
    new Date(...parts).getTime();
  expect(timeOf(at(2026, 11, 2, 9, 5), now, "en-GB")).toBe("9:05");
  expect(timeOf(at(2026, 11, 2, 15, 3), now, "en-US")).toBe("3:03 PM");
  expect(timeOf(at(2026, 11, 1, 23, 59), now, "en-GB")).toBe("Yesterday");
  expect(timeOf(at(2026, 10, 30, 9, 5), now, "en-GB")).toBe("Mon");
  expect(timeOf(at(2026, 10, 26, 9, 5), now, "en-GB")).toBe("Thu");
  expect(timeOf(at(2026, 10, 25, 9, 5), now, "en-GB")).toBe("25 Nov");
  expect(timeOf(at(2026, 9, 1), now, "en-GB")).toBe("1 Oct");
  expect(timeOf(at(2025, 9, 1), now, "en-GB")).toBe("1 Oct 2025");
});

// One count of what waits on the member, from one source (`waitingIn`). With a question in the
// chat and two threads waiting (one with two cards, one failed), the Messages tab says 1, the
// Threads tab 2, the row 3 and the rail the rows added up; an archived agent's chat counts nothing.
test("the row, the tabs and the rail count what waits on the member alike", () => {
  const threads = [
    chat("a", { openCards: 1, openQuestions: 1, failedThreads: 1 }),
    chat("a", {
      id: "asks",
      openCards: 2,
      openQuestions: 1,
      parent: { threadId: "chat-a", itemId: "m1" },
    }),
    chat("a", {
      id: "failed",
      failed: true,
      parent: { threadId: "chat-a", itemId: "m2" },
    }),
    chat("b", { openCards: 1 }),
    chat("c", { openCards: 1, archived: true }),
  ];
  const chatA = threads[0];
  if (chatA === undefined) throw new Error("no chat");
  expect(waitingIn(chatA, threads)).toEqual({ messages: 1, threads: 2 });
  expect(busyOf(threads, "chat-a").mark.waiting).toBe(2);
  const rows = arrange(
    [agent("a"), agent("b", { unread: true }), agent("c", { archived: true })],
    threads,
  );
  expect(rows.listed.map(({ status }) => status.waiting)).toEqual([3, 1]);
  expect(rows.archived[0]?.status.waiting).toBe(0);
  expect(agentsMark(rows.listed)).toEqual({ waiting: 4, unread: true });
  expect(agentsMark([])).toEqual({ waiting: 0, unread: false });
});

// Codex review of the polish branch: the row's and the strip tile's accessible name (`describeRow`)
// says the badge's count, also when only a failed thread on a message makes it.
test("a row's words say what its badge counts, a failed thread with no card included", () => {
  const threads = [chat("a", { failedThreads: 1 })];
  const [row] = arrange([agent("a")], threads).listed;
  if (row === undefined) throw new Error("no row");
  expect(row.status.waiting).toBe(1);
  expect(describeRow(row.agent, row.chat, row.status)).toContain(
    "1 waiting on you",
  );
});

// A new agent starts on the colour after the newest agent's, the first with none, wrapping.
test("a new agent's colour follows the newest agent's", () => {
  expect(nextColor([])).toBe("amber");
  expect(
    nextColor([
      agent("a", { color: "teal", createdAt: 2 }),
      agent("b", { color: "amber", createdAt: 1 }),
    ]),
  ).toBe("clay");
  expect(nextColor([agent("a", { color: "orchid" })])).toBe("amber");
});
