import type { Item, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import type { RunnerState } from "./runner/store.ts";
import { paneDraftId, paneLineCache } from "./usePane.ts";

const turn = (id: string, items: Item[]): Turn => ({
  id,
  submissionId: `s-${id}`,
  modelId: "m1",
  startedAt: 0,
  status: "completed",
  completedAt: 1,
  items,
});

// An open pane on a system line must not read the chat's loaded history again for every streamed
// frame of the chat, which replaces its list of turns.
test("the pane's system line is worked out again only when the chat's loaded turns change, not for a streamed frame", () => {
  const change: Item = {
    type: "memoryChanged",
    id: "change",
    review: { after: "t1" },
  };
  const reviewed = turn("t1", [change]);
  const lines = { byMessage: new Map(), byId: new Map() };
  const line = paneLineCache();
  const first = line(change, [reviewed], lines, "change", "Assistant");
  expect(first?.words).toBe("Assistant updated its memory.");
  // A streamed frame: a new list with the same turns loaded.
  expect(line(change, [reviewed], lines, "change", "Assistant")).toBe(first);
  // A turn more: worked out again.
  const next = line(
    change,
    [reviewed, turn("t2", [])],
    lines,
    "change",
    "Assistant",
  );
  expect(next).not.toBe(first);
  expect(next?.words).toBe(first?.words);
});

// Found by the old end-to-end flow: what the member typed in a reply pane went blank when another
// app started the thread on that message, as the pane, bound to the new thread, read another draft.
test("a reply pane keeps its draft once another app starts the thread, and a pane a search opens on that thread reads the same draft", () => {
  const state = {
    open: { th1: { thread: { parent: { itemId: "m1" } } } },
  } as unknown as RunnerState;
  const beforeThread = paneDraftId(state, {
    chatId: "c1",
    itemId: "m1",
    threadId: null,
    parent: null,
  });

  const boundToThread = paneDraftId(state, {
    chatId: "c1",
    itemId: "m1",
    threadId: "th1",
    parent: null,
  });
  const openedBySearch = paneDraftId(state, {
    chatId: "c1",
    itemId: null,
    threadId: "th1",
    parent: null,
  });

  expect(boundToThread).toBe(beforeThread);
  expect(openedBySearch).toBe(beforeThread);
});
