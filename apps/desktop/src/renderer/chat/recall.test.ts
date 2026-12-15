import type { Item, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { earlierMessages, stepTo } from "./recall.ts";

const said = (id: string, text: string, change: object = {}): Item =>
  ({ type: "userMessage", id, text, ...change }) as Item;

const reply = (id: string): Item => ({
  type: "agentMessage",
  id,
  text: "Done.",
});

const turn = (id: string, items: Item[]): Turn =>
  ({
    id,
    submissionId: `s-${id}`,
    modelId: "m1",
    startedAt: 0,
    status: "completed",
    completedAt: 1000,
    items,
  }) as Turn;

const texts = (turns: Turn[]) =>
  earlierMessages(turns).list.map(({ text }) => text);

test("Up reaches the member's messages newest first, a message sent during a reply in its place", () => {
  const turns = [
    turn("t1", [said("u1", "Plan the trip"), reply("a1")]),
    turn("t2", [
      said("u2", "Make it cheaper"),
      reply("a2"),
      said("u3", "And faster", { steered: true }),
      reply("a3"),
    ]),
  ];
  expect(texts(turns)).toEqual([
    "And faster",
    "Make it cheaper",
    "Plan the trip",
  ]);
});

// Text only, so a deleted message and one of files alone have nothing to bring back.
test("deleted messages and messages without words are passed over", () => {
  const turns = [
    turn("t1", [said("u1", "Plan the trip")]),
    turn("t2", [said("u2", "", { deleted: true })]),
    turn("t3", [said("u3", "", { attachments: [{ id: "f1" }] })]),
  ];
  expect(texts(turns)).toEqual(["Plan the trip"]);
});

// As a shell's ignoredups: the same message sent twice in a row is one step, sent again later two.
test("a message repeating the one after it is kept once", () => {
  const turns = [
    turn("t1", [said("u1", "Status?")]),
    turn("t2", [said("u2", "Plan the trip")]),
    turn("t3", [said("u3", "Status?")]),
    turn("t4", [said("u4", "Status?")]),
  ];
  expect(texts(turns)).toEqual(["Status?", "Plan the trip", "Status?"]);
});

// Only text the window holds: a long message the host keeps as a file is passed over, and the one
// before it then counts as the next.
test("a long message kept as a file is passed over", () => {
  const turns = [
    turn("t1", [said("u1", "Status?")]),
    turn("t2", [said("u2", "January agenda…", { file: { id: "f1" } })]),
    turn("t3", [said("u3", "Status?")]),
  ];
  expect(texts(turns)).toEqual(["Status?"]);
});

test("Up reaches the latest 50 turns' messages, the newest ones", () => {
  const turns = Array.from({ length: 60 }, (_, index) =>
    turn(`t${index}`, [said(`u${index}`, `Message ${index}`)]),
  );
  const found = texts(turns);
  expect(found).toHaveLength(50);
  expect(found[0]).toBe("Message 59");
  expect(found.at(-1)).toBe("Message 10");
});

// A press costs the same however many turns are loaded: an earlier message past the latest 50 turns
// is not reached, even when those hold few messages to bring back.
test("Up reads the latest 50 turns only, whatever they hold", () => {
  const turns = [
    turn("t0", [said("u0", "Plan the trip")]),
    ...Array.from({ length: 50 }, (_, index) =>
      turn(`t${index + 1}`, [said(`u${index + 1}`, "Status?")]),
    ),
  ];
  expect(texts(turns)).toEqual(["Status?"]);
});

// The list is read again at each press; a turn sent or the message shown gone ends the stepping, so
// no place from before is reused, while a deletion elsewhere keeps it by the shown message's ID.
test.each([
  { shown: null, up: true, to: 0 },
  { shown: { id: "u2", newest: "t3" }, up: true, to: 2 },
  { shown: { id: "u2", newest: "t3" }, up: false, to: 0 },
  { shown: { id: "u3", newest: "t3" }, up: false, to: -1 },
  { shown: { id: "gone", newest: "t3" }, up: true, to: null },
  { shown: { id: "u2", newest: "t2" }, up: false, to: null },
])("a press from $shown (Up $up) goes to $to", ({ shown, up, to }) => {
  const now = earlierMessages([
    turn("t1", [said("u1", "Plan the trip")]),
    turn("t2", [said("u2", "Book the hotel")]),
    turn("t3", [said("u3", "Pack light")]),
  ]);
  expect(stepTo(now, shown, up)).toBe(to);
});

// The member's own message deleted is not a send: the newest turn stays, so Up goes on past it.
test("deleting the newest message keeps the stepping, by the newest turn", () => {
  const now = earlierMessages([
    turn("t1", [said("u1", "Oldest")]),
    turn("t2", [said("u2", "Middle")]),
    turn("t3", [said("u3", "", { deleted: true })]),
  ]);
  expect(stepTo(now, { id: "u2", newest: "t3" }, true)).toBe(1);
});

test("Up in an empty conversation goes nowhere", () => {
  expect(stepTo({ list: [], newest: null }, null, true)).toBeNull();
});
