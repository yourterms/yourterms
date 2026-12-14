import { expect, test } from "vitest";
import {
  insertSkill,
  matchEntries,
  removeToken,
  slashToken,
  threadMessage,
} from "./slashPicker.ts";

// The caret is where `|` is.
function at(marked: string): [string, number] {
  return [marked.replace("|", ""), marked.indexOf("|")];
}

test.each([
  ["/|", { end: 1, query: "" }],
  ["/dra|", { end: 4, query: "dra" }],
  ["/dr|aft the letter", { end: 6, query: "draft" }],
  ["|/draft", { end: 6, query: "draft" }],
  // Only a `/` that starts the message opens the menu: one later on is text.
  ["Please /dra|", null],
  ["Please\n/dra|", null],
  ["and/or|", null],
  ["/draft then|", null],
  ["|", null],
])("in %j the menu's word is %o", (marked, token) => {
  expect(slashToken(...at(marked))).toEqual(token);
});

const skills = [
  { name: "client-letters", description: "Drafts letters to clients" },
  { name: "drafting", description: "House style for drafts" },
  { name: "review", description: "Reviews a contract" },
];

test("entries match by name or description, ignoring case, names that start with the query first", () => {
  expect(matchEntries(skills, "DRAFT").map(({ name }) => name)).toEqual([
    "drafting",
    "client-letters",
  ]);
  expect(matchEntries(skills, "").map(({ name }) => name)).toEqual([
    "client-letters",
    "drafting",
    "review",
  ]);
  expect(matchEntries(skills, "invoice")).toEqual([]);
});

test.each([
  ["/dra|", "/drafting ", 10],
  ["/dr|aft the letter", "/drafting the letter", 10],
])(
  "choosing drafting in %j gives %j with the caret at %i",
  (marked, text, caret) => {
    const [before, position] = at(marked);
    const token = slashToken(before, position);
    expect(token && insertSkill(before, token, "drafting")).toEqual({
      text,
      caret,
    });
  },
);

test.each([
  ["/comp|", ""],
  ["/comp| the rest stays", "the rest stays"],
])("a command chosen in %j leaves %j", (marked, text) => {
  const [before, position] = at(marked);
  const token = slashToken(before, position);
  expect(token && removeToken(before, token)).toBe(text);
});

// A message that starts with /thread starts a thread with the rest; any other is sent as it is.
// A send that did not get through comes back with `/thread ` before it, and goes again unchanged,
// indentation included (second code review of hb-send).
test.each([
  ["/thread Compare the vans", "Compare the vans"],
  ["/thread\nFirst line\nSecond", "First line\nSecond"],
  ["/thread     line one\n    line two", "    line one\n    line two"],
  ["/thread", ""],
  ["/threads to read", null],
  ["Start a /thread", null],
])("%j starts a thread with %j", (text, message) => {
  expect(threadMessage(text)).toBe(message);
});
