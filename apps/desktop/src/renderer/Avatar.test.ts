import { expect, test } from "vitest";
import { initialsOf, nameProblem } from "./Avatar.tsx";

// The first letter or digit of the first and the last word, one for a single word, words
// without either passed over, and the first grapheme as it is when the name has none.
test.each([
  ["Assistant", "A"],
  ["Meeting notes", "MN"],
  ["Notes for the board", "NB"],
  ["2026 taxes", "2T"],
  ["  anna   de  vries ", "AV"],
  ["👩‍💼 Office", "O"],
  ["(draft) plan", "DP"],
  ["Émile Zola", "ÉZ"],
  ["ßtraße", "ß"],
  ["🙂 🎉", "🙂"],
  ["", ""],
])("%j gives %j", (name, initials) => {
  expect(initialsOf(name, "en")).toBe(initials);
});

test("initials are upper-cased in the member's locale", () => {
  expect(initialsOf("istanbul ilçesi", "tr")).toBe("İİ");
  expect(initialsOf("istanbul ilçesi", "en")).toBe("II");
});

// Design review: a cleared name greyed Create or Save with only the length hint.
test("a name's problem: over its limit, or cleared once edited, never a name not touched yet", () => {
  expect(
    [
      [65, true],
      [0, true],
      [0, false],
      [12, true],
    ].map(([length, edited]) =>
      nameProblem(Number(length), 64, Boolean(edited)),
    ),
  ).toEqual(["long", "blank", null, null]);
});
