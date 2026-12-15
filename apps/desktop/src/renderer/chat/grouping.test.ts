import type { Item, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  byReview,
  compactLook,
  dayLabel,
  firstShownAt,
  isCompact,
  layoutOf,
  partGroups,
  placeReviews,
  repliesDay,
  speakersOf,
} from "./grouping.ts";

const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).getTime();
const now = at(4, 18);

const said = (id: string): Item => ({ type: "userMessage", id, text: "Hi" });
const reply = (id: string): Item => ({
  type: "agentMessage",
  id,
  text: "Hello",
});

const turn = (id: string, startedAt: number, items: Item[]): Turn => ({
  id,
  submissionId: `s-${id}`,
  modelId: "m1",
  startedAt,
  status: "completed",
  completedAt: startedAt + 1000,
  items,
});

// Slack's dividers between days, and a sender's message within 5 minutes grouped under their
// last one, without its header.
test("a turn groups under the one before when the same sender speaks within 5 minutes on the same day", () => {
  const turns = [
    turn("t1", at(3, 9), [said("u1"), reply("a1")]),
    // A wake: the agent goes on from its reply.
    turn("t2", at(3, 9, 4), [reply("a2")]),
    // A wake after 5 minutes takes its header again.
    turn("t3", at(3, 9, 10), [reply("a3")]),
    // The member speaks: another sender.
    turn("t4", at(3, 9, 11), [said("u4"), reply("a4")]),
    // Another day: a divider, and no grouping across it.
    turn("t5", at(4, 9), [reply("a5")]),
    // A silent wake shows nothing and leaves the grouping alone.
    { ...turn("t6", at(4, 9, 1), []), silent: true as const },
    turn("t7", at(4, 9, 2), [reply("a7")]),
  ];

  expect(layoutOf(turns, now, () => false, [], "en-GB")).toEqual([
    { day: "Yesterday", grouped: false },
    { day: null, grouped: true },
    { day: null, grouped: false },
    { day: null, grouped: false },
    { day: "Today", grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: true },
  ]);
});

// A wake's marker stands between the messages, so its reply takes its own header, and so
// does the message after a silent wake's marker. A wake without a marker, as by a card whose line
// says how it ended, goes on from the agent's message before it.
test("a wake's reply starts under its own header, as does the message after a marker alone", () => {
  const woke = [{ turnId: "t1", itemId: "task" }];
  const turns = [
    turn("t1", at(4, 9), [said("u1"), reply("a1")]),
    { ...turn("t2", at(4, 9, 1), [reply("a2")]), woke },
    { ...turn("t3", at(4, 9, 2), []), woke, silent: true as const },
    turn("t4", at(4, 9, 3), [reply("a4")]),
    { ...turn("t5", at(4, 9, 4), [reply("a5")]), woke },
  ];
  const mark = { events: [], missing: 1, at: at(4, 9, 1) };

  expect(
    layoutOf(turns, now, () => false, [null, mark, mark, null, null], "en-GB"),
  ).toEqual([
    { day: "Today", grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: true },
  ]);
});

// What a background review changed after a turn, as the host marks it (`review`, by
// the order of events, whatever its time says), is a system line after it, so the agent's next
// reply takes its own header; a change made during the turn, in the completion's millisecond too,
// is part of it; the member's Compact, as the host marks its turn, is a system line alone, and a
// wake that holds only an automatic compaction is not one (code review).
test("a background review's line and a Compact turn stand between messages, so the next one takes its header", () => {
  const ended = at(4, 9) + 1000;
  const reviewed = turn("t1", at(4, 9), [
    said("u1"),
    reply("a1"),
    { type: "memoryChanged", id: "m0", callId: "c0", at: ended },
    {
      type: "memoryChanged",
      id: "m1",
      at: ended,
      review: { after: "t1" },
    },
    {
      type: "skillChanged",
      id: "s1",
      name: "invoices",
      change: "created",
      review: { after: "t1" },
    },
  ]);
  const compaction: Item = { type: "compaction", id: "k", status: "completed" };
  const turns = [
    reviewed,
    turn("t2", at(4, 9, 1), [reply("a2")]),
    turn("t3", at(4, 9, 2), [reply("a3")]),
    { ...turn("t4", at(4, 9, 3), [compaction]), compact: true as const },
    turn("t5", at(4, 9, 4), [reply("a5")]),
    // A wake whose only item is the compaction a Stop cut short is the agent's turn.
    turn("t6", at(4, 9, 4), [compaction]),
    turn("t7", at(4, 9, 5), [reply("a7")]),
  ];
  expect(reviewed.items.map(byReview)).toEqual([
    false,
    false,
    false,
    true,
    true,
  ]);
  expect(turns.map(isCompact)).toEqual([
    false,
    false,
    false,
    true,
    false,
    false,
    false,
  ]);
  expect(layoutOf(turns, now, () => false, [], "en-GB")).toEqual([
    { day: "Today", grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: true },
    { day: null, grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: true },
    { day: null, grouped: true },
  ]);
});

// Code review: a review stands after the turn the host recorded it after, by the order of events,
// whatever the clocks say: after a thread's message sent to the chat before it saved, and before
// one sent in the same millisecond after it, which takes its own header; its day divider follows
// its own time, after midnight here; one whose time is unknown takes its turn's end.
test("a review's line is laid out in the host's order as a turn of its own, with its own day", () => {
  const late = at(3, 23, 59);
  const tie = at(4, 9, 5);
  const review = (id: string, after: string, savedAt?: number): Item => ({
    type: "memoryChanged",
    id,
    review: { after },
    ...(savedAt !== undefined && { at: savedAt }),
  });
  const turns = [
    turn("t1", late, [
      said("u1"),
      reply("a1"),
      review("m1", "t2", at(4, 0, 1)),
    ]),
    // A thread's message sent to the chat before the review saved.
    turn("t2", late + 30_000, [reply("posted")]),
    turn("t3", at(4, 9), [said("u3"), reply("a3"), review("m3", "t3")]),
    turn("t4", at(4, 9, 3), [reply("a4"), review("m4", "t4", tie)]),
    // Sent to the chat in the review's millisecond, after it.
    turn("t5", tie, [reply("posted again")]),
  ];
  const laid = placeReviews(turns);
  expect(
    laid.map(({ id, items }) => [id, items.map((item) => item.id)]),
  ).toEqual([
    ["t1", ["u1", "a1"]],
    ["t2", ["posted"]],
    ["t1:review", ["m1"]],
    ["t3", ["u3", "a3"]],
    ["t3:review", ["m3"]],
    ["t4", ["a4"]],
    ["t4:review", ["m4"]],
    ["t5", ["posted again"]],
  ]);
  expect(laid[4]?.startedAt).toBe(at(4, 9) + 1000);
  expect(layoutOf(laid, now, () => false, [], "en-GB")).toEqual([
    { day: "Yesterday", grouped: false },
    { day: null, grouped: true },
    { day: "Today", grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: false },
  ]);
});

// Code review: each streamed frame lays the turns out again, so a settled turn is read once, by its
// identity, never again for the next frame, with or without a review.
test("laying out reviews reads each settled turn's items once, whatever the frames", () => {
  let reads = 0;
  const counted = (settled: Turn) =>
    Object.defineProperty({ ...settled }, "items", {
      get: () => {
        reads += 1;
        return settled.items;
      },
      enumerable: true,
    }) as Turn;
  const plain = counted(turn("t1", at(4, 9), [said("u1"), reply("a1")]));
  const reviewed = counted(
    turn("t2", at(4, 9, 1), [
      reply("a2"),
      { type: "memoryChanged", id: "m", review: { after: "t2" } },
    ]),
  );
  const running = {
    ...turn("t3", at(4, 9, 2), []),
    status: "inProgress" as const,
  };
  const first = placeReviews([plain, reviewed, running]);
  const before = reads;
  const next = placeReviews([
    plain,
    reviewed,
    { ...running, items: [reply("a")] },
  ]);
  expect(reads).toBe(before);
  expect(next[1]).toBe(first[1]);
  expect(next[2]).toBe(first[2]);
});

// A Compact turn is one system line; a Stop the member asked for is neutral, one line and no error
// mark, and only a real failure shows its reason.
test("a Compact turn's line says it runs, then one outcome, a Stop neutral and a failure with its reason", () => {
  const compaction = (status: "running" | "completed" | "failed"): Item => ({
    type: "compaction",
    id: "k",
    status,
  });
  const base = turn("t", at(4, 9), [compaction("failed")]);
  const looks = [
    { ...base, status: "inProgress", items: [compaction("running")] },
    // Stopped, or lost, before its line started (code review).
    { ...base, status: "interrupted", reason: "user_cancelled", items: [] },
    { ...base, status: "interrupted", reason: "process_lost", items: [] },
    { ...base, status: "completed", items: [compaction("completed")] },
    {
      ...base,
      status: "completed",
      items: [{ ...compaction("completed"), nothingToSummarise: true }],
    },
    { ...base, status: "interrupted", reason: "user_cancelled" },
    { ...base, status: "interrupted", reason: "process_lost" },
    {
      ...base,
      status: "failed",
      error: { code: "provider_unreachable", message: "Unreachable" },
    },
  ] as Turn[];
  expect(looks.map(compactLook)).toEqual([
    { mark: "running", words: "line.compacting", reason: false },
    { mark: "cancelled", words: "line.compactionStopped", reason: false },
    { mark: "failed", words: "line.notCompacted", reason: true },
    { mark: "completed", words: "line.compacted", reason: false },
    { mark: "completed", words: "line.nothingToSummarise", reason: false },
    { mark: "cancelled", words: "line.compactionStopped", reason: false },
    { mark: "failed", words: "line.notCompacted", reason: true },
    { mark: "failed", words: "line.notCompacted", reason: true },
  ]);
});

// Code review: a card's wake from yesterday showed Today above nothing while it ran, then lost it
// as it ended silent; a turn shows no row until its first content, so it lays out nothing.
test("a turn still running with nothing to show takes no divider and leaves the grouping alone", () => {
  const woke = [{ turnId: "t1", itemId: "card" }];
  const running = (id: string, startedAt: number, items: Item[]): Turn => ({
    id,
    submissionId: `s-${id}`,
    modelId: "m1",
    startedAt,
    status: "inProgress",
    items,
  });
  const turns = [
    turn("t1", at(3, 9), [said("u1"), reply("a1")]),
    { ...running("t2", at(4, 9), []), woke },
  ];
  expect(layoutOf(turns, now, () => false, [null, null], "en-GB")).toEqual([
    { day: "Yesterday", grouped: false },
    { day: null, grouped: false },
  ]);
  // A message on its way lays out as its turn will: its own day, grouped under the member's
  // message before it when that one was left unanswered.
  const thanks = {
    ...turn("t1", at(3, 9), [said("u1")]),
    silent: true as const,
  };
  expect(
    layoutOf(
      [thanks, running("t3", at(3, 9, 2), [said("u3")])],
      now,
      () => false,
      [],
      "en-GB",
    ),
  ).toEqual([
    { day: "Yesterday", grouped: false },
    { day: null, grouped: true },
  ]);
  expect(
    layoutOf(
      [thanks, running("t3", at(4, 8), [said("u3")])],
      now,
      () => false,
      [],
      "en-GB",
    ),
  ).toEqual([
    { day: "Yesterday", grouped: false },
    { day: "Today", grouped: false },
  ]);
});

// Nothing in the chat answers either, so no agent's message closes its turn.
test.each([
  [
    "a member's reply sent to the chat from a thread",
    { fromThread: { threadId: "th", itemId: "x" } },
  ],
  ["a message that started a thread", { startedThread: "th" }],
])(
  "%s is the member's, and the member's next message groups under it",
  (_, mark) => {
    const message: Item = {
      type: "userMessage",
      id: "u2",
      text: "Also here",
      ...mark,
    };
    const turns = [
      turn("t1", at(4, 9), [said("u0"), reply("a0")]),
      turn("t2", at(4, 9, 1), [message]),
      turn("t3", at(4, 9, 2), [said("u3"), reply("a3")]),
    ];

    expect(
      layoutOf(turns, now, () => false, []).map(({ grouped }) => grouped),
    ).toEqual([false, false, true]);
  },
);

// Code review of 4 Dec 2026: a deleted message the transcript keeps for its thread grouped under
// the agent's reply before it and lost its sender.
test("a deleted message that keeps its thread is the member's and does not group under the agent", () => {
  const deleted: Item = {
    type: "userMessage",
    id: "u2",
    text: "",
    deleted: true,
  };
  const turns = [
    turn("t1", at(4, 9), [reply("a1")]),
    turn("t2", at(4, 9, 1), [deleted, reply("a2")]),
  ];

  expect(
    layoutOf(turns, now, (id) => id === "u2", []).map(({ grouped }) => grouped),
  ).toEqual([false, false]);
  // Without its thread it leaves, and the agent's reply goes on from the one before.
  expect(
    layoutOf(turns, now, () => false, []).map(({ grouped }) => grouped),
  ).toEqual([false, true]);
});

test("a day's divider says Today, Yesterday, else the weekday and date, with the year for another year", () => {
  expect(dayLabel(at(4, 8), now, "en-GB")).toBe("Today");
  expect(dayLabel(at(3, 23), now, "en-GB")).toBe("Yesterday");
  expect(dayLabel(at(1, 12), now, "en-GB")).toBe("Tuesday 1 December");
  expect(dayLabel(new Date(2025, 11, 1).getTime(), now, "en-GB")).toBe(
    "Monday, 1 December 2025",
  );
});

// A reaction can be the agent's whole response; its `react` call shows as the pill under the
// member's message, never as the agent's message, so the member's next message groups under theirs.
test("a turn that answered with a reaction alone lays out as the member's message", () => {
  const react: Item = {
    type: "toolCall",
    id: "c",
    tool: "react",
    title: "React with ❤️",
    input: { emoji: "❤️" },
    status: "completed",
    output: "",
    result: "Reacted with ❤️",
    error: null,
  };
  const turns = [
    { ...turn("t1", at(4, 9), [said("u1"), react]), silent: true as const },
    turn("t2", at(4, 9, 1), [said("u2"), reply("a2")]),
  ];
  expect(layoutOf(turns, now, () => false, [], "en-GB")).toEqual([
    { day: "Today", grouped: false },
    { day: null, grouped: true },
  ]);
});

// A message with a thread shows its full header, as Slack repeats the sender's picture on
// consecutive thread parents, and the message after one does too: the thread's line closes it.
test("a message with a thread shows its header, and so does the next message of the same sender", () => {
  // The agent ended each of the member's messages silent, so they follow one another.
  const member = (id: string, minute: number) => ({
    ...turn(id, at(3, 9, minute), [said(`u-${id}`)]),
    silent: true as const,
  });
  const turns = [
    member("t1", 0),
    member("t2", 1),
    member("t3", 2),
    member("t4", 3),
    // The agent's message hangs a thread on its last text.
    turn("t5", at(3, 9, 4), [reply("a5"), reply("a5b")]),
    turn("t6", at(3, 9, 4), [reply("a6")]),
  ];
  const threads = new Set(["u-t2", "a5b"]);
  expect(
    layoutOf(turns, now, (id) => threads.has(id), [], "en-GB").map(
      ({ grouped }) => grouped,
    ),
  ).toEqual([false, false, false, true, false, false]);
  // Without threads they all group under the first of their sender.
  expect(
    layoutOf(turns, now, () => false, [], "en-GB").map(
      ({ grouped }) => grouped,
    ),
  ).toEqual([false, true, true, true, false, true]);
});

// A thread's pane showed a double divider: the replies divider under the message on top
// stands for the first day divider, and says the first reply's day when it is another.
test("in a thread pane the first reply shows no day divider, and the replies divider says its day when it is another", () => {
  const turns = [
    turn("t1", at(4, 9), [said("u1"), reply("a1")]),
    turn("t2", at(5, 9), [said("u2"), reply("a2")]),
  ];
  expect(layoutOf(turns, at(5, 18), () => false, [], "en-GB", true)).toEqual([
    { day: null, grouped: false },
    { day: "Today", grouped: false },
  ]);
  expect(repliesDay(at(4, 8), at(4, 9), now, "en-GB")).toBeNull();
  expect(repliesDay(at(3, 8), at(4, 9), now, "en-GB")).toBe("Today");
  expect(repliesDay(at(3, 8), undefined, now, "en-GB")).toBeNull();
});

// The divider's day is the first shown reply's, never that of a turn before it that shows nothing,
// such as a silent one.
test("the replies divider dates the first reply the pane shows, past a turn that shows nothing", () => {
  const turns = [
    { ...turn("t1", at(3, 9), []), silent: true as const },
    turn("t2", at(4, 9), [reply("a2")]),
  ];
  const first = firstShownAt(turns, () => false, []);
  expect(first).toBe(at(4, 9));
  expect(repliesDay(at(3, 8), first, now, "en-GB")).toBe("Today");
  expect(
    layoutOf(turns, now, () => false, [], "en-GB", true).map(({ day }) => day),
  ).toEqual([null, null]);
});

// A routine's run is the agent's message from its start, "Working…" before its result, its
// thread hanging on it.
test("a routine's run speaks as the agent before its result", () => {
  const run: Item = {
    type: "agentMessage",
    id: "s1",
    text: "",
    routine: { id: "r1", runId: "run-s1", name: "Open invoices" },
  };
  expect(speakersOf(turn("t1", at(4, 9), [run]), () => false)).toEqual({
    first: "agent",
    last: "agent",
    firstId: "s1",
    lastId: "s1",
  });
});

// Slack groups at exactly 300 s and breaks at 301 s, measured from the message before.
test("a message exactly 5 minutes after the one before groups, and one a second later does not", () => {
  const turns = [
    turn("t1", at(3, 9), [reply("a1")]),
    turn("t2", at(3, 9, 5), [reply("a2")]),
    turn("t3", at(3, 9, 10) + 1000, [reply("a3")]),
  ];
  expect(layoutOf(turns, now, () => false, [], "en-GB")).toEqual([
    { day: "Yesterday", grouped: false },
    { day: null, grouped: true },
    { day: null, grouped: false },
  ]);
});

// The study's second difference: a routine's run post carries the run's thread and the routine's
// name, so in Slack it and the message after it show their headers, even before the thread's line
// is known.
test("a routine's run post right after the agent's message shows its header, and so does the message after it", () => {
  const post: Item = {
    type: "agentMessage",
    id: "p",
    text: "New sale: Initech, € 3,100.",
    routine: { id: "r", runId: "run", name: "New sales", threadId: "rt" },
  };
  const turns = [
    turn("t1", at(3, 9), [reply("a1")]),
    turn("t2", at(3, 9, 1), [post]),
    turn("t3", at(3, 9, 2), [reply("a3")]),
  ];
  expect(layoutOf(turns, now, () => false, [], "en-GB")).toEqual([
    { day: "Yesterday", grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: false },
  ]);
});

// The study's third difference: a message a thread sent to the chat is Slack's broadcast, which
// always shows its header; the message after it may group.
test("a message a thread sent to the chat shows its header, and the message after it may group", () => {
  const posted: Item = {
    type: "agentMessage",
    id: "f",
    text: "We move on Friday.",
    fromThread: { threadId: "th", itemId: "c" },
  };
  const turns = [
    turn("t1", at(3, 9), [reply("a1")]),
    turn("t2", at(3, 9, 1), [posted]),
    turn("t3", at(3, 9, 2), [reply("a3")]),
  ];
  expect(layoutOf(turns, now, () => false, [], "en-GB")).toEqual([
    { day: "Yesterday", grouped: false },
    { day: null, grouped: false },
    { day: null, grouped: true },
  ]);
});

// The study's fourth difference: the "New" line of unread replies in the thread pane breaks no
// group, as in Slack; the member's own message coming first does.
test.each([
  { first: true, said: false, grouped: true, groups: true },
  { first: true, said: true, grouped: true, groups: false },
  { first: false, said: false, grouped: true, groups: false },
  { first: true, said: false, grouped: false, groups: false },
])(
  "a turn's part groups only as its first, after no message of the member's, in a turn that groups: $groups",
  ({ first, said, grouped, groups }) => {
    expect(partGroups(first, said, grouped)).toBe(groups);
  },
);
