import type { Thread } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { canMarkUnread, cardOutcome, describeThread } from "./Threads.tsx";

const now = new Date(2026, 11, 7, 12, 0).getTime();

const thread = (change: Partial<Thread> = {}): Thread => ({
  id: "t1",
  title: "Office lease",
  agentId: "a1",
  modelId: "m1",
  pinned: false,
  archived: false,
  activeTurnId: null,
  openCards: 0,
  openQuestions: 0,
  runningTasks: 0,
  lastMessage: { author: "agent", text: "Signed." },
  createdAt: 1,
  lastActivityAt: new Date(2026, 11, 6, 9, 0).getTime(),
  parent: { threadId: "chat-a1", itemId: "m1" },
  replies: 4,
  repliers: ["agent", "member"],
  unreadFrom: null,
  hasReply: false,
  failed: false,
  failedThreads: 0,
  ...change,
});

// Review of the Threads tab: the row's name said one status by priority, though the row shows the
// error mark, the turning ring, the background count and the card badge together.
test("a thread's row is named with every live state and count it shows", () => {
  expect(
    describeThread(
      thread({
        failed: true,
        activeTurnId: "u1",
        runningTasks: 2,
        openCards: 3,
        openQuestions: 1,
        unreadFrom: "u0",
      }),
      now,
    ),
  ).toBe(
    "Office lease, Failed, Working…, 2 in background, 3 waiting on you, Unread replies, 4 replies, Yesterday, Signed.",
  );
  expect(describeThread(thread(), now)).toBe(
    "Office lease, 4 replies, Yesterday, Signed.",
  );
});

// Re-review of the Threads tab: the menu took the agent among the repliers for a reply to mark, so
// it offered a stopped reply the host refuses and hid a silent turn's posted result the host marks.
test("Mark as unread is offered exactly while the host has a reply row to mark and none is unread", () => {
  expect(canMarkUnread(thread({ hasReply: true }))).toBe(true);
  // A silent turn that posted its result to the chat: no reply of the agent's in the thread.
  expect(
    canMarkUnread(thread({ hasReply: true, repliers: ["member"], replies: 1 })),
  ).toBe(true);
  // A reply the member stopped: the agent replied, but Activity has no row for it.
  expect(canMarkUnread(thread({ hasReply: false }))).toBe(false);
  expect(canMarkUnread(thread({ hasReply: true, unreadFrom: "u3" }))).toBe(
    false,
  );
});

// The line said only an answered card's outcome, so a skipped question or a declined connection
// left it with the usual reply details while Activity and the transcript said who settled it.
test("a thread's line says how its newest card was settled and by whom, skipped and declined included", () => {
  const card = (change: Partial<NonNullable<Thread["card"]>>) =>
    cardOutcome({
      kind: "question",
      status: "answered",
      answer: null,
      ...change,
    });
  expect(card({ answer: "Friday", by: "Sarah" })).toBe(
    "✓ Friday · Answered by Sarah",
  );
  expect(card({ by: "Sarah" })).toBe("✓ Answered by Sarah");
  expect(card({ status: "closed", by: "Sarah" })).toBe("Skipped by Sarah");
  expect(card({ kind: "connect", status: "closed" })).toBe("Declined");
  expect(card({ status: "open" })).toBeNull();
  expect(card({ status: "withdrawn" })).toBeNull();
  expect(cardOutcome(undefined)).toBeNull();
});
