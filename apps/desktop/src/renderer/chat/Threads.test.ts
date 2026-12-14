import type { Thread } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { canMarkUnread, describeThread } from "./Threads.tsx";

const now = new Date(2026, 11, 7, 12, 0).getTime();

const thread = (change: Partial<Thread> = {}): Thread => ({
  id: "t1",
  title: "Office lease",
  projectId: null,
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
