import type { Item, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { wakeMarks, wakeWords } from "./wakes.ts";

const MIN = 60_000;

const task = (
  id: string,
  title: string,
  status: "completed" | "failed" | "stopped" | "lost" = "completed",
): Item => ({
  type: "task",
  id,
  kind: "command",
  title,
  log: `/workspace/outputs/${id}.log`,
  status,
  stoppedBy: status === "stopped" ? "time_limit" : null,
  exitCode: status === "failed" ? 1 : 0,
  startedAt: 0,
  endedAt: 1000,
});

const question: Item = {
  type: "request",
  id: "q",
  request: {
    kind: "question",
    question: "Which account?",
    options: [{ id: "o1", label: "Office supplies" }],
  },
  status: "answered",
  answer: { type: "option", optionId: "o1" },
};

const turn = (
  id: string,
  startedAt: number,
  items: Item[],
  change: Partial<Turn> = {},
): Turn =>
  ({
    id,
    submissionId: `s-${id}`,
    modelId: "m1",
    startedAt,
    status: "completed",
    completedAt: startedAt + 1000,
    items,
    ...change,
  }) as Turn;

const reply: Item = { type: "agentMessage", id: "r", text: "Done." };
const woke = (...itemIds: string[]) =>
  itemIds.map((itemId) => ({ turnId: "t0", itemId }));

// Design review: a fold stays within the local day, so the later wake's marker shows under its own
// day's divider, where its event arrived.
test("silent wakes on either side of midnight fold apart", () => {
  const evening = new Date(2026, 11, 4, 23, 50).getTime();
  const started = turn("t0", evening - 10 * MIN, [
    task("a", "Export invoices"),
    task("b", "Check bank feed"),
    task("c", "Sync receipts"),
  ]);
  const marks = wakeMarks(
    [
      started,
      turn("t1", evening, [], { woke: woke("a"), silent: true }),
      turn("t2", evening + 5 * MIN, [], { woke: woke("b"), silent: true }),
      turn("t3", evening + 20 * MIN, [], { woke: woke("c"), silent: true }),
    ],
    () => false,
  );
  expect(marks.map((mark) => mark?.events.map(({ id }) => id) ?? null)).toEqual(
    [null, ["a", "b"], null, ["c"]],
  );
});

// One marker per wake, the reply under it; consecutive silent wakes fold into one, as Claude
// Code folds empty wakes, and a wake that says or does anything ends the fold.
test("each wake has a marker, and consecutive silent wakes that show nothing fold into the first", () => {
  const started = turn("t0", 0, [
    task("a", "Export invoices"),
    task("b", "Check bank feed"),
    task("c", "Sync receipts", "failed"),
    task("d", "Archive logs"),
    task("e", "Count receipts"),
  ]);
  const marks = wakeMarks(
    [
      started,
      turn("t1", 3 * MIN, [reply], { woke: woke("a") }),
      turn("t2", 4 * MIN, [], { woke: woke("b"), silent: true }),
      turn("t3", 5 * MIN, [], { woke: woke("c"), silent: true }),
      turn("t4", 6 * MIN, [reply], { woke: woke("d") }),
      turn("t5", 7 * MIN, [], { woke: woke("e", "gone"), silent: true }),
    ],
    () => false,
  );

  expect(
    marks.map((mark) =>
      mark === null ? null : [mark.events.map(({ id }) => id), mark.missing],
    ),
  ).toEqual([null, [["a"], 0], [["b", "c"], 0], null, [["d"], 0], [["e"], 1]]);
});

// The line names what came, and its clock time (the wake's start) follows the words;
// one task in its row's own words and order.
test("a marker names one event as its task's row does, or counts several, in OpenClaw's words", () => {
  const one = (item: Item) =>
    wakeWords({ events: [item as never], missing: 0, at: 3 * MIN });
  expect(one(task("a", "Export invoices"))).toEqual({
    lead: "Export invoices",
    rest: "Finished",
  });
  expect(one(task("c", "Sync receipts", "failed"))).toEqual({
    lead: "Sync receipts",
    rest: "Failed · exit code 1",
  });
  // Lost and its stop confirmed, by a host that restarted or one that lost touch with it and ran
  // on: the words claim only what the task's record says.
  expect(one(task("l", "Watch the inbox", "lost"))).toMatchObject({
    rest: "Stopped when the host lost touch with it",
  });
  const tasks = ["Jan", "Feb", "Mar"].map(
    (title) => task(title, title) as never,
  );
  expect(wakeWords({ events: tasks, missing: 0, at: 5 * MIN })).toEqual({
    lead: "3 background tasks",
    rest: "finished",
  });
  expect(
    wakeWords({ events: [tasks[0] as never], missing: 1, at: 5 * MIN }),
  ).toEqual({ lead: "2 updates", rest: "arrived" });
  expect(wakeWords({ events: [], missing: 1, at: 5 * MIN })).toEqual({
    lead: "An update",
    rest: "arrived",
  });
});

// A card's row in the run that asked it says how it ended, so no marker says it again; a card
// on a page not loaded still counts, and a wake by a card that shows nothing leaves the silent
// wakes around it folded.
test("a card the window holds wakes without a marker, and a silent one leaves the fold alone", () => {
  const started = turn("t0", 0, [
    task("a", "Export invoices"),
    question,
    { ...question, id: "q2", status: "closed", answer: null } as Item,
    task("b", "Check bank feed"),
  ]);
  const marks = wakeMarks(
    [
      started,
      turn("t1", 1 * MIN, [reply], { woke: woke("q") }),
      turn("t2", 2 * MIN, [], { woke: woke("a"), silent: true }),
      turn("t3", 3 * MIN, [], { woke: woke("q2"), silent: true }),
      turn("t4", 4 * MIN, [], { woke: woke("b"), silent: true }),
      turn("t5", 5 * MIN, [reply], { woke: woke("q", "gone") }),
    ],
    () => false,
  );
  expect(
    marks.map((mark) =>
      mark === null ? null : [mark.events.map(({ id }) => id), mark.missing],
    ),
  ).toEqual([null, null, [["a", "b"], 0], null, null, [[], 1]]);
});

// A marker's thread hangs on the wake item of its last wake, and a marker with a thread
// takes no later wake, so its anchor and what the thread starts from never move.
test("a marker's anchor is its last wake's item, and a wake whose anchor is taken is a line of its own", () => {
  const started = turn("t0", 0, [
    task("a", "Export invoices"),
    task("b", "Check bank feed"),
    task("c", "Sync receipts"),
  ]);
  const wake = (id: string) => ({ type: "wake" as const, id });
  const turns = [
    started,
    turn("t1", 3 * MIN, [wake("w1")], { woke: woke("a"), silent: true }),
    turn("t2", 4 * MIN, [wake("w2")], { woke: woke("b"), silent: true }),
    turn("t3", 5 * MIN, [wake("w3")], { woke: woke("c"), silent: true }),
  ];
  const shown = (threads: string[]) =>
    wakeMarks(turns, (id) => threads.includes(id)).map((mark) =>
      mark === null
        ? null
        : [mark.events.map(({ id }) => id), mark.anchor?.id ?? null],
    );
  expect(shown([])).toEqual([null, [["a", "b", "c"], "w3"], null, null]);
  // A thread on the second wake: it is a line of its own, between the first and the third, so
  // neither an older wake nor a newer one changes it.
  expect(shown(["w2"])).toEqual([
    null,
    [["a"], "w1"],
    [["b"], "w2"],
    [["c"], "w3"],
  ]);
  // A page of older silent wakes loading before a taken one leaves its line.
  const lines = (loaded: Turn[]) =>
    wakeMarks(loaded, (id) => id === "w2")
      .slice(-2)
      .map((mark) => mark?.events.map(({ id }) => id) ?? null);
  const [, older, ...newer] = turns;
  expect(older).toBeDefined();
  expect(lines(turns)).toEqual(lines([started, ...newer]));
  expect(lines(turns)).toEqual([["b"], ["c"]]);
  // A wake still running offers no thread yet.
  const running = { ...turns[3], status: "inProgress" } as Turn;
  expect(wakeMarks([started, running], () => false)[1]?.anchor).toBeUndefined();
});

// A line whose anchor is taken keeps it, also when the page holding what woke it loads and shows a
// card's alone, so its thread never loses its line; and the pane open on a line before its thread
// exists holds its anchor as a thread does.
test("a wake whose anchor is taken keeps its marker once its source shows a card alone, as an update", () => {
  const wake = { type: "wake" as const, id: "w1" };
  const woken = turn("t1", 3 * MIN, [wake], {
    woke: [{ turnId: "t0", itemId: "q" }],
    silent: true,
  });
  const source = turn("t0", 0, [question]);
  // Before its page loads, the event is not known: one update arrived.
  expect(wakeMarks([woken], () => true)[0]).toMatchObject({
    missing: 1,
    anchor: wake,
  });
  // Loaded, it is a card's: no marker, unless its anchor is taken.
  expect(wakeMarks([source, woken], () => false)[1]).toBeNull();
  const kept = wakeMarks([source, woken], (id) => id === "w1")[1];
  expect(kept).toMatchObject({ events: [], missing: 0, anchor: wake });
  expect(kept && wakeWords(kept)).toEqual({
    lead: "An update",
    rest: "arrived",
  });
});
