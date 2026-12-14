import type { Thread, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  applyDelta,
  applyEvent,
  type OpenThread,
  opening,
  shownTurn,
  syncedHeader,
} from "./projection.ts";

// The pane takes its New line from the thread's header once it has come in synced, and the
// window reads the thread's Activity rows only then, so the read cannot clear it first.
test("a thread's header counts once it has come in and the thread is not catching up", () => {
  const thread = { id: "t", unreadFrom: "u7" } as Thread;
  expect(syncedHeader(undefined)).toBeNull();
  expect(syncedHeader(opening("t"))).toBeNull();
  expect(syncedHeader({ ...opening("t"), thread })).toBeNull();
  expect(syncedHeader({ ...opening("t"), thread, syncing: false })).toBe(
    thread,
  );
});

// The agent's reaction often comes in the turn it ends, whose `turn/completed` carries no
// reactions, and may come on an earlier turn's message.
test("a reaction joins its message's turn and stays when that turn ends", () => {
  const turn = (id: string): Turn => ({
    id,
    submissionId: `s-${id}`,
    modelId: "m",
    startedAt: 1,
    status: "inProgress",
    items: [{ type: "userMessage", id: `m-${id}`, text: "Thanks!" }],
  });
  const heart = { itemId: "m-u2", emoji: "❤️", agentId: "a", at: 2 };
  let open = { ...opening("t"), turns: [turn("u1"), turn("u2")] };
  open = applyEvent(open, 1, {
    type: "reaction/added",
    turnId: "u2",
    reaction: heart,
  });
  open = applyEvent(open, 2, {
    type: "turn/completed",
    turn: {
      id: "u2",
      submissionId: "s-u2",
      modelId: "m",
      startedAt: 1,
      status: "completed",
      silent: true,
      completedAt: 3,
    },
  });
  expect(open.turns.map(({ reactions }) => reactions)).toEqual([
    undefined,
    [heart],
  ]);
  expect(open.turns[1]).toMatchObject({ status: "completed", silent: true });
});

// Practices review: each delta copied the whole turns array, so a long chat got slower with every
// page loaded, and everything the window works out from the turns was worked out again.
test("a delta reads no turn but its own and keeps the turns as they are, however many are loaded", () => {
  const settled = (id: string): Turn => ({
    id,
    submissionId: `s-${id}`,
    modelId: "m",
    startedAt: 1,
    status: "completed",
    completedAt: 2,
    items: [{ type: "agentMessage", id: `r-${id}`, text: "Done." }],
  });
  const running: Turn = {
    id: "u",
    submissionId: "s-u",
    modelId: "m",
    startedAt: 3,
    status: "inProgress",
    items: [
      { type: "userMessage", id: "m", text: "Go on." },
      { type: "agentMessage", id: "r", text: "" },
    ],
  };
  const reads = (loaded: number) => {
    const before = Array.from({ length: loaded }, (_, i) => settled(`t${i}`));
    let open: OpenThread = { ...opening("t"), turns: [...before, running] };
    // The first text changes what the turns say: the reply is no longer empty.
    open = applyDelta(open, {
      threadId: "t",
      turnId: "u",
      itemId: "r",
      offset: 0,
      delta: "A",
    });
    let read = 0;
    const turns = new Proxy(open.turns, {
      get(target, key, receiver) {
        read++;
        return Reflect.get(target, key, receiver);
      },
    });
    open = { ...open, turns };
    for (let at = 1; at < 100; at++)
      open = applyDelta(open, {
        threadId: "t",
        turnId: "u",
        itemId: "r",
        offset: at,
        delta: "A",
      });
    const counted = read;
    expect(open.turns).toBe(turns);
    const reply = shownTurn(open.streamed, running).items[1];
    expect(reply).toEqual({
      type: "agentMessage",
      id: "r",
      text: "A".repeat(100),
    });
    return counted;
  };
  // Finding the running turn from the end once, then none.
  expect(reads(10)).toBeLessThan(10);
  expect(reads(10_000)).toBe(reads(10));
});

test("the turns say whether a streamed text is empty, and the next event takes in the text streamed so far", () => {
  const running: Turn = {
    id: "u",
    submissionId: "s-u",
    modelId: "m",
    startedAt: 1,
    status: "inProgress",
    items: [
      { type: "agentMessage", id: "r", text: "" },
      { type: "reasoning", id: "k", text: "" },
    ],
  };
  const delta = (itemId: string, offset: number, text: string) => ({
    threadId: "t",
    turnId: "u",
    itemId,
    offset,
    delta: text,
  });
  let open: OpenThread = { ...opening("t"), turns: [running] };
  open = applyDelta(open, delta("r", 0, "Hel"));
  open = applyDelta(open, delta("r", 3, "lo"));
  expect(open.turns[0]?.items[0]).toEqual({
    type: "agentMessage",
    id: "r",
    text: "Hel",
  });
  open = applyDelta(open, delta("k", 0, "Thinking"));
  open = applyDelta(open, delta("k", 8, " more"));
  // What reads the turns alone sees each text there, not yet all of it.
  expect(open.turns[0]?.items).toEqual([
    { type: "agentMessage", id: "r", text: "Hello" },
    { type: "reasoning", id: "k", text: "Thinking" },
  ]);
  expect(shownTurn(open.streamed, running).items).toEqual([
    { type: "agentMessage", id: "r", text: "Hello" },
    { type: "reasoning", id: "k", text: "Thinking more" },
  ]);
  // A baseline at offset 0 that empties the text changes the turns too.
  open = applyDelta(open, delta("r", 0, ""));
  expect(open.turns[0]?.items[0]).toEqual({
    type: "agentMessage",
    id: "r",
    text: "",
  });
  open = applyDelta(open, delta("r", 0, "Hello"));
  open = applyDelta(open, delta("r", 5, ", you"));
  // An event for another item keeps the text streamed so far.
  open = applyEvent(open, 1, {
    type: "item/started",
    turnId: "u",
    item: { type: "agentMessage", id: "r2", text: "" },
  });
  expect(open.streamed).toEqual({});
  expect(open.turns[0]?.items).toEqual([
    { type: "agentMessage", id: "r", text: "Hello, you" },
    { type: "reasoning", id: "k", text: "Thinking more" },
    { type: "agentMessage", id: "r2", text: "" },
  ]);
});
