import type { Thread, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { applyEvent, opening, syncedHeader } from "./projection.ts";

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
