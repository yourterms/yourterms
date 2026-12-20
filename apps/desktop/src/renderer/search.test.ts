import type { MessageMatch, Thread } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  matchesAll,
  matchRanges,
  messageWords,
  retitled,
  searchWords,
  titleResults,
} from "./search.ts";

test("a query's words are its runs of letters and digits, without case, accents or repeats", () => {
  expect(searchWords('  Café "INVOICE"* 2026, café ')).toEqual([
    "cafe",
    "invoice",
    "2026",
  ]);
  expect(searchWords("?! *")).toEqual([]);
});

test("messages are searched for the words of 2 characters or more, as the host looks for them", () => {
  expect(messageWords("a Q3 report")).toEqual(["q3", "report"]);
  expect(messageWords("a b")).toEqual([]);
});

test("each matched word is marked whole, wherever a query word starts it, and nowhere inside a word", () => {
  const text = "Zébras crossed; the zebra-crossing, not a bizebra.";
  expect(
    matchRanges(text, ["zebra"]).map(([start, end]) => text.slice(start, end)),
  ).toEqual(["Zébras", "zebra"]);
  expect(matchRanges(text, [])).toEqual([]);
});

test("a name matches when every word starts one of its words", () => {
  expect(matchesAll("Research Lab", searchWords("lab res"))).toBe(true);
  expect(matchesAll("Research Lab", searchWords("search"))).toBe(false);
  expect(matchesAll("Research Lab", [])).toBe(false);
});

/** A thread on a message of the chat `chat-a1`, made at `createdAt`. */
const thread = (
  id: string,
  title: string,
  createdAt: number,
  change: Partial<Thread> = {},
): Thread => ({
  id,
  title,
  agentId: "a1",
  modelId: "m1",
  pinned: false,
  archived: false,
  activeTurnId: null,
  openCards: 0,
  openQuestions: 0,
  runningTasks: 0,
  lastMessage: null,
  createdAt,
  lastActivityAt: createdAt,
  ownerChatId: change.parent === null ? undefined : "chat-a1",
  parent: { threadId: "chat-a1", itemId: `m-${id}` },
  replies: 1,
  repliers: ["agent"],
  unreadFrom: null,
  hasReply: true,
  failed: false,
  failedThreads: 0,
  ...change,
});

// Re-review of search: an open query missed a title that came to match, and held every header the
// window heard, copying the growing map on each one.
test("an open title search takes the headers of what it shows and of titles that now match, and holds no other", () => {
  const words = messageWords("vat");
  const shown = [thread("t3", "VAT on rent", 30), thread("t1", "VAT 2026", 10)];
  // Renamed into the query: it joins at its place, newest thread first.
  expect(
    titleResults(shown, null, thread("t2", "March VAT return", 20), words).map(
      ({ title }) => title,
    ),
  ).toEqual(["VAT on rent", "March VAT return", "VAT 2026"]);
  // Older than every thread read while a page follows: that page brings it.
  expect(titleResults(shown, "n1", thread("t0", "VAT", 5), words)).toBe(shown);
  expect(
    titleResults(shown, null, thread("t0", "VAT", 5), words).map(
      ({ id }) => id,
    ),
  ).toEqual(["t3", "t1", "t0"]);
  // Renamed out of it: it leaves; renamed within it: it shows the new title.
  expect(
    titleResults(shown, null, thread("t3", "Rent", 30), words).map(
      ({ id }) => id,
    ),
  ).toEqual(["t1"]);
  expect(
    titleResults(shown, null, thread("t3", "VAT on the rent", 30), words).map(
      ({ title }) => title,
    ),
  ).toEqual(["VAT on the rent", "VAT 2026"]);
  // A thread that does not match, and a chat, whose title the search never finds, change nothing.
  expect(
    titleResults(shown, null, thread("t2", "March plans", 20), words),
  ).toBe(shown);
  expect(
    titleResults(shown, null, thread("c1", "VAT", 40, { parent: null }), words),
  ).toBe(shown);
});

test("message matches show the title their thread has now, and an unrelated header changes nothing", () => {
  const match = (threadId: string, title: string | null): MessageMatch => ({
    agentId: "a1",
    threadId,
    turnId: `u-${threadId}`,
    itemId: `i-${threadId}`,
    author: "agent",
    thread: title,
    excerpt: "The VAT return is due.",
    at: 1,
  });
  const matches = [match("t1", "Plans"), match("chat-a1", null)];
  expect(retitled(matches, thread("t1", "March VAT return", 1))).toEqual([
    match("t1", "March VAT return"),
    match("chat-a1", null),
  ]);
  expect(retitled(matches, thread("t9", "Other", 1))).toBe(matches);
});
