import type { RequestItem } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { currentCard, waitingWords } from "./RequestBox.tsx";

// Stepping through the box: the oldest first; a card joining or an earlier one going never changes
// the card shown; once the shown card is answered, the next in the order shown takes its place, the
// nearest before it when it was the last (code review: the box went back to the first).
test("the request box shows the chosen card while it is open, else the next still open in the order it showed", () => {
  expect(currentCard([], null, [])).toBe(-1);
  expect(currentCard(["a", "b"], null, [])).toBe(0);
  expect(currentCard(["b", "c"], "c", ["a", "b", "c"])).toBe(1);
  expect(currentCard(["a", "c", "d"], "b", ["a", "b", "c", "d"])).toBe(1);
  expect(currentCard(["a", "d"], "b", ["a", "b", "c", "d"])).toBe(1);
  expect(currentCard(["a", "b"], "c", ["a", "b", "c"])).toBe(1);
});

const card = (id: string, request: RequestItem["request"]): RequestItem => ({
  type: "request",
  id,
  request,
  status: "open",
  answer: null,
});
const question = card("q1", {
  kind: "question",
  question: "Which day?",
  options: [],
});
const several = card("q2", {
  kind: "questions",
  questions: ["Day", "Firm", "Van"].map((header) => ({
    header,
    question: `${header}?`,
    options: [],
    multiSelect: false,
  })),
});
const connect = card("c1", {
  kind: "connect",
  server: {
    name: "notes",
    transport: { type: "http", url: "https://example.com/mcp" },
  },
});

// The folded box's heading still says what waits, a card of several counting each question.
test("the folded request box says how many questions and connections wait", () => {
  expect(waitingWords([question])).toBe("1 question");
  expect(waitingWords([question, several])).toBe("4 questions");
  expect(waitingWords([connect])).toBe("1 connection");
  expect(waitingWords([question, connect, connect])).toBe(
    "1 question · 2 connections",
  );
});
