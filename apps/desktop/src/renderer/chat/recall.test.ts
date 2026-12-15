import type { Item, Turn } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { earlierMessages } from "./recall.ts";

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

test("Up reaches back 50 messages at most, the newest ones", () => {
  const turns = Array.from({ length: 60 }, (_, index) =>
    turn(`t${index}`, [said(`u${index}`, `Message ${index}`)]),
  );
  const found = texts(turns);
  expect(found).toHaveLength(50);
  expect(found[0]).toBe("Message 59");
  expect(found.at(-1)).toBe("Message 10");
});
