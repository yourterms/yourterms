import type { Item, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { paneLineCache } from "./usePane.ts";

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
