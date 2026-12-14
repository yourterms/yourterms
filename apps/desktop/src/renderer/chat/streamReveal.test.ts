import { describe, expect, it } from "vitest";
import { nextReveal } from "./streamReveal.ts";

const words = (count: number) => "word ".repeat(count);

// Whole words at an even pace, about 550 ms behind the model, as Claude's desktop app reveals a
// reply, never holding back a slow stream (code review of the paced reveal).
describe("nextReveal", () => {
  it.each<[string, string, number, number, number, number]>([
    // A backlog of 1,100 characters reveals 50 at a time, every 25 ms, to keep its lag.
    ["shows several words a step when far behind", words(220), 0, 30, 0, 50],
    ["waits for the next step when far behind", words(220), 0, 20, 0, 0],
    ["shows a short backlog a word a frame", "one two three ", 0, 25, 0, 3],
    ["waits for a word still being written", "Hello wor", 6, 1000, 0, 6],
    [
      "shows the word being written once the text pauses",
      "Hello wor",
      6,
      0,
      250,
      9,
    ],
    [
      "moves on through a script written without spaces",
      "今天天气很好我们去公园散步吧",
      0,
      25,
      0,
      2,
    ],
    ["shows a backlog too long to pace at once", words(301), 0, 0, 0, 1505],
    ["has nothing to do once all shows", "done", 4, 0, 0, 4],
  ])("%s", (_case, text, shown, elapsed, idle, expected) => {
    expect(nextReveal(text, shown, elapsed, idle)).toBe(expected);
  });
});
