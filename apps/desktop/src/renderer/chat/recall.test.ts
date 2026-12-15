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

const texts = (turns: Turn[]) => earlierMessages(turns).map(({ text }) => text);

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

// Each send of a long message saves a file of its own, so the files' IDs differ for the same text;
// the preview and the size tell a repeat.
test.each([
  { size: 33_027, found: ["January agenda…"] },
  { size: 33_100, found: ["January agenda…", "January agenda…"] },
])(
  "a long message sent again with the same preview is one step only at the same size ($size)",
  ({ size, found }) => {
    const turns = [
      turn("t1", [
        said("u1", "January agenda…", { file: { id: "f1", size: 33_027 } }),
      ]),
      turn("t2", [said("u2", "January agenda…", { file: { id: "f2", size } })]),
    ];
    expect(texts(turns)).toEqual(found);
  },
);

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

// The list is read again at each press; a message sent or the one shown gone ends the stepping, so
// no place from before is reused.
test.each([
  { shown: null, up: true, to: 0 },
  { shown: { id: "u2", newest: "u3" }, up: true, to: 2 },
  { shown: { id: "u2", newest: "u3" }, up: false, to: 0 },
  { shown: { id: "u3", newest: "u3" }, up: false, to: -1 },
  { shown: { id: "gone", newest: "u3" }, up: true, to: null },
  { shown: { id: "u2", newest: "u0" }, up: false, to: null },
])("a press from $shown (Up $up) goes to $to", ({ shown, up, to }) => {
  const list = earlierMessages([
    turn("t1", [said("u1", "Plan the trip")]),
    turn("t2", [said("u2", "Book the hotel")]),
    turn("t3", [said("u3", "Pack light")]),
  ]);
  expect(stepTo(list, shown, up)).toBe(to);
});

test("Up in an empty conversation goes nowhere", () => {
  expect(stepTo([], null, true)).toBeNull();
});
