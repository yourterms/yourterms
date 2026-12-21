import type { Activity } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { actionOf, activityLines, openedNow } from "./Activity.tsx";

const base: Activity = {
  id: 1,
  kind: "reply",
  agentId: "a1",
  threadId: "t1",
  turnId: "u1",
  itemId: "i1",
  thread: "Make it shorter",
  text: "The movers confirmed Friday.",
  status: null,
  at: 0,
  read: false,
};

// What the agent did on top in the chat's words, the thread by its title, then the text; a settled
// card adds its outcome in words.
test.each<[Partial<Activity>, ReturnType<typeof activityLines>]>([
  [
    {},
    {
      what: "Thread reply",
      inThread: "in thread: Make it shorter",
      text: "The movers confirmed Friday.",
      settled: null,
    },
  ],
  [
    { kind: "question", thread: null, text: "Which day?" },
    {
      what: "Asked you a question",
      inThread: null,
      text: "Which day?",
      settled: null,
    },
  ],
  [
    { kind: "question", text: "Which day?" },
    {
      what: "Asked you a question",
      inThread: "in thread: Make it shorter",
      text: "Which day?",
      settled: null,
    },
  ],
  [
    {
      kind: "question",
      thread: null,
      text: "Which day? Which firm? Which van?",
      questions: 3,
    },
    {
      what: "Asked you 3 questions",
      inThread: null,
      text: "Which day? Which firm? Which van?",
      settled: null,
    },
  ],
  [
    { kind: "connect", text: "GitHub" },
    {
      what: "Proposed a connection",
      inThread: "in thread: Make it shorter",
      text: "GitHub",
      settled: null,
    },
  ],
  [
    {
      kind: "task",
      thread: null,
      text: "Export the 2026 invoices",
      status: "failed",
    },
    {
      what: "Background work",
      inThread: null,
      text: "Export the 2026 invoices · Failed",
      settled: null,
    },
  ],
  [
    { kind: "task", thread: null, text: "Export", status: "stopped" },
    {
      what: "Background work",
      inThread: null,
      text: "Export · Stopped at a limit",
      settled: null,
    },
  ],
  // A stop whose cause the runner no longer knows is no limit's (review of 9 Dec).
  [
    { kind: "task", thread: null, text: "Export", status: "interrupted" },
    {
      what: "Background work",
      inThread: null,
      text: "Export · Stopped",
      settled: null,
    },
  ],
  [
    { kind: "task", text: "Export the 2026 invoices", status: "lost" },
    {
      what: "Background work",
      inThread: "in thread: Make it shorter",
      text: "Export the 2026 invoices · Outcome unknown",
      settled: null,
    },
  ],
  [
    { kind: "question", thread: null, text: "Which day?", status: "answered" },
    {
      what: "Asked you a question",
      inThread: null,
      text: "Which day?",
      settled: "Answered",
    },
  ],
  [
    { kind: "question", thread: null, text: "Which day?", status: "closed" },
    {
      what: "Asked you a question",
      inThread: null,
      text: "Which day?",
      settled: "Skipped",
    },
  ],
  [
    { kind: "connect", thread: null, text: "GitHub", status: "closed" },
    {
      what: "Proposed a connection",
      inThread: null,
      text: "GitHub",
      settled: "Declined",
    },
  ],
  [
    { kind: "question", thread: null, text: "Which day?", status: "withdrawn" },
    {
      what: "Asked you a question",
      inThread: null,
      text: "Which day?",
      settled: "Withdrawn by the agent",
    },
  ],
])("%j", (change, lines) => {
  expect(activityLines({ ...base, ...change })).toEqual(lines);
});

// Code review of the integration: a pane open through a reconnect left the opened list while its
// replay ran and was read when it came back, though the member never opened it again.
test("a conversation is read as it comes into view, and stays opened while a reconnect takes it out of view", () => {
  // The chat shows; the pane just opened waits for its header.
  expect(openedNow([], ["chat", "pane"], ["chat"])).toEqual({
    read: ["chat"],
    opened: ["chat"],
  });
  // Its header is in: it is read.
  expect(openedNow(["chat"], ["chat", "pane"], ["chat", "pane"])).toEqual({
    read: ["pane"],
    opened: ["chat", "pane"],
  });
  // A reconnect's replay takes it out of view, and back: nothing is read again.
  const during = openedNow(["chat", "pane"], ["chat", "pane"], ["chat"]);
  expect(during).toEqual({ read: [], opened: ["chat", "pane"] });
  expect(openedNow(during.opened, ["chat", "pane"], ["chat", "pane"])).toEqual({
    read: [],
    opened: ["chat", "pane"],
  });
  // Closed, it is no longer opened, so opening it again reads it.
  expect(openedNow(["chat", "pane"], ["chat"], ["chat"]).opened).toEqual([
    "chat",
  ]);
});

// A sign-in and a run's failure name no message; the row says what needs doing,
// carries the one action that settles it, Reconnect while the sign-in is needed and Pause from a
// routine's third failure in a row, and a settled card says who settled it.
test("a sign-in's and a run's row say their cause, carry the action that settles it, and a settled card names who settled it", () => {
  const signIn: Activity = {
    ...base,
    kind: "signIn",
    turnId: null,
    itemId: null,
    thread: null,
    text: "Google Drive",
    serverId: "s1",
  };
  expect(activityLines(signIn)).toMatchObject({
    what: "Asked you to sign in",
    text: "Google Drive",
    settled: null,
  });
  expect(actionOf(signIn)).toBe("reconnect");
  const connected = { ...signIn, status: "answered" as const };
  expect(actionOf(connected)).toBeNull();
  expect(activityLines(connected).settled).toBe("Connected");
  expect(activityLines({ ...signIn, status: "closed" }).settled).toBe(
    "Connection removed",
  );

  const run = (inRow: number): Activity => ({
    ...base,
    kind: "run",
    turnId: null,
    itemId: null,
    text: "The invoices file is missing.",
    routine: { id: "r1", name: "Open invoices", inRow },
  });
  expect(activityLines(run(1))).toMatchObject({
    what: "Open invoices",
    text: "The invoices file is missing.",
  });
  expect(actionOf(run(2))).toBeNull();
  expect(actionOf(run(3))).toBe("pause");
  const paused: Activity = {
    ...run(3),
    routine: { id: "r1", name: "Open invoices", inRow: 3, inactive: "paused" },
  };
  expect(actionOf(paused)).toBeNull();
  expect(activityLines(paused).settled).toBe("Routine paused");
  const deleted: Activity = {
    ...run(3),
    routine: { id: "r1", name: "Open invoices", inRow: 3, inactive: "deleted" },
  };
  expect(actionOf(deleted)).toBeNull();
  expect(activityLines(deleted).settled).toBe("Routine deleted");
  expect(actionOf(base)).toBeNull();

  expect(
    activityLines({
      ...base,
      kind: "question",
      status: "closed",
      by: "Sarah",
    }).settled,
  ).toBe("Skipped by Sarah");
});
