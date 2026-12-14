import type { Thread } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  busyOf,
  replaced,
  tabThreads,
  waitingIn,
  waitsOnYou,
  withHeader,
} from "./waiting.ts";

const thread = (id: string, change: Partial<Thread> = {}): Thread => ({
  id,
  title: `Thread ${id}`,
  projectId: null,
  agentId: "a1",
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
  parent: { threadId: "chat-a1", itemId: `m-${id}` },
  replies: 1,
  repliers: ["member"],
  unreadFrom: null,
  hasReply: false,
  failed: false,
  failedThreads: 0,
  ...change,
});

const ids = (list: Thread[]) => list.map(({ id }) => id);

// The host's failed mark and an open card make a thread wait; an archived thread waits on no
// one, as its cards cannot be answered until its agent is restored.
test("a thread waits on the member while it has an open card or is failed, unless archived", () => {
  expect(waitsOnYou(thread("t"))).toBe(false);
  expect(waitsOnYou(thread("t", { openCards: 1 }))).toBe(true);
  expect(waitsOnYou(thread("t", { failed: true }))).toBe(true);
  expect(waitsOnYou(thread("t", { openCards: 1, archived: true }))).toBe(false);
});

// One list of the busy threads and the pages, newest activity first, each once;
// Waiting for you holds the threads that wait, busy or from any page.
test("the Threads tab lists the busy threads and the pages newest activity first, and the ones that wait apart", () => {
  const busy = [
    thread("asking", { openCards: 1, openQuestions: 1, lastActivityAt: 5 }),
    thread("replying", { activeTurnId: "u9", lastActivityAt: 4 }),
    thread("failed", { failed: true, lastActivityAt: 7 }),
    thread("asking-busy", {
      openCards: 1,
      activeTurnId: "u8",
      lastActivityAt: 3,
    }),
    thread("exporting", { runningTasks: 2, lastActivityAt: 8 }),
    thread("archived", { openCards: 1, archived: true, lastActivityAt: 2 }),
  ];
  const listed = [
    thread("idle-old", { lastActivityAt: 1 }),
    thread("idle-new", { lastActivityAt: 6 }),
    thread("asking", { openCards: 1, openQuestions: 1, lastActivityAt: 5 }),
    // A failed thread Show more threads brought before its failed page: it waits all the same.
    thread("older-failed", { failed: true, lastActivityAt: 0 }),
  ];
  const { threads, waiting } = tabThreads(listed, {
    busy,
    mark: { waiting: 4, background: true },
  });
  expect(ids(threads)).toEqual([
    "exporting",
    "failed",
    "idle-new",
    "asking",
    "replying",
    "asking-busy",
    "archived",
    "idle-old",
    "older-failed",
  ]);
  expect(threads.find(({ id }) => id === "asking")?.openCards).toBe(1);
  expect(ids(waiting ?? [])).toEqual([
    "failed",
    "asking",
    "asking-busy",
    "older-failed",
  ]);
});

// Review of the Threads tab: a row whose message the chat had not loaded kept its page's title and
// unread mark after its own Rename and Mark as unread, as only the chat's lines took new headers.
test("a Threads tab row takes each header the host sends for it, and a thread it lacks joins once its activity places it among the rows", () => {
  const rows = [
    thread("new", { lastActivityAt: 5 }),
    thread("renamed", { title: "Thread renamed", lastActivityAt: 3 }),
  ];
  const renamed = thread("renamed", {
    title: "Office lease",
    unreadFrom: "u4",
    lastActivityAt: 3,
  });
  expect(withHeader(rows, renamed, [])).toEqual([rows[0], renamed]);
  // Past the pages' cursor and idle: it comes with its page.
  const older = thread("older", { title: "Other", lastActivityAt: 2 });
  expect(withHeader(rows, older, [])).toEqual(rows);
  // A reply moved it up past the cursor: it joins.
  const replied = thread("older", { lastActivityAt: 6 });
  expect(withHeader(rows, replied, [])).toEqual([...rows, replied]);
});

// Review of the Threads tab: an older thread the tab showed only from the host's busy threads
// left the list as its turn ended.
test("a thread the Threads tab shows only from the busy threads stays, idle, once its turn ends", () => {
  const rows = [thread("new", { lastActivityAt: 5 })];
  const working = thread("old", { activeTurnId: "u1", lastActivityAt: 1 });
  const none = { waiting: 0, background: false };
  expect(
    ids(tabThreads(rows, { busy: [working], mark: none }).threads),
  ).toEqual(["new", "old"]);
  // The host's header comes while the tab still shows it busy; then the busy threads let it go.
  const settled = { ...working, activeTurnId: null };
  const held = withHeader(rows, settled, [working]);
  expect(tabThreads(held, { busy: [], mark: none }).threads).toEqual([
    rows[0],
    settled,
  ]);
});

// Review of the Threads tab: a failed row read from its page kept Waiting for you showing, with a
// count of 0, after the member saw the failure.
test("once the last thread that waits is seen, its row waits no more and Waiting for you goes", () => {
  const chat = thread("chat-a1", { parent: null, failedThreads: 1 });
  const failed = [thread("t1", { failed: true })];
  const before = busyOf([chat], "chat-a1");
  expect(tabThreads([], before, failed).waiting).toEqual(failed);
  // Opened in another app: the chat's count first, then the thread's header.
  const after = busyOf([{ ...chat, failedThreads: 0 }], "chat-a1");
  expect(tabThreads([], after, failed).waiting).toBeNull();
  const seen = replaced(failed, thread("t1"));
  expect(tabThreads([], after, seen)).toEqual({
    threads: [thread("t1")],
    waiting: null,
  });
});

// The tab's count is the threads with a card the host lists as busy, and the failed ones
// the chat counts without the window holding each; Waiting for you lists the busy ones and the
// failed pages read, so with every page read the two agree.
test("the Threads tab counts the chat's threads with a card and its failed ones, as Waiting for you lists them, and marks background work", () => {
  const elsewhere = thread("other", {
    openCards: 1,
    parent: { threadId: "chat-a2", itemId: "m" },
  });
  const chat = thread("chat-a1", { parent: null, failedThreads: 2 });
  const all = [
    chat,
    thread("t1", { openCards: 3, openQuestions: 2, failed: true }),
    thread("t2", { runningTasks: 1 }),
    thread("t3", { activeTurnId: "u1" }),
    thread("t5", { openCards: 1, archived: true }),
    thread("t6", { openCards: 1 }),
    elsewhere,
  ];
  const { busy, mark } = busyOf(all, "chat-a1");
  expect(mark).toEqual({ waiting: 3, background: true });
  // The failed pages: t1 again, which the busy list holds, and t4, which only fails.
  const failed = [
    thread("t1", { openCards: 3, failed: true }),
    thread("t4", { failed: true }),
  ];
  const { waiting } = tabThreads([], { busy, mark }, failed);
  expect(ids(waiting ?? []).toSorted()).toEqual(["t1", "t4", "t6"]);
  expect(waiting).toHaveLength(mark.waiting);
  expect(busyOf([], "chat-a1").mark).toEqual({ waiting: 0, background: false });
});

// Codex review of the polish branch: the host moves the chat's count after a thread's failed mark
// comes and before it goes, so a thread whose card stays open across its failure and its reading
// counts once at every step, never 0 or 2 on the way.
test("a thread with an open card counts once while it fails and is read, in the order the host tells it", () => {
  const chat = thread("chat-a1", { parent: null });
  const asking = thread("t1", { openCards: 1, openQuestions: 1 });
  const steps: Thread[][] = [
    [chat, asking],
    // It fails: the thread's header first, then the chat's count.
    [chat, { ...asking, failed: true }],
    [
      { ...chat, failedThreads: 1 },
      { ...asking, failed: true },
    ],
    // The member opens it: the chat's count first, then the thread's header.
    [chat, { ...asking, failed: true }],
    [chat, asking],
  ];
  expect(steps.map((list) => waitingIn(chat, list).threads)).toEqual([
    1, 1, 1, 1, 1,
  ]);
});

// Codex review of the polish branch: the Messages tab counts from the thread list, as the row
// and the rail do, so a chat reopened while its cached header still holds a settled card agrees.
test("the Messages tab's count is the thread list's, whatever header the open chat holds", () => {
  const listed = thread("chat-a1", { parent: null, openCards: 0 });
  expect(busyOf([listed], "chat-a1").messages).toBe(0);
  expect(busyOf([{ ...listed, openCards: 2 }], "chat-a1").messages).toBe(2);
  expect(
    busyOf([{ ...listed, openCards: 2, archived: true }], "chat-a1").messages,
  ).toBe(0);
});
