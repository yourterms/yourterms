import { expect, test } from "vitest";
import { matchOffsets } from "./parts.tsx";

// Found by review: lower-casing `İ` gives two characters, so a match after it was placed one
// character too far in the text, or past its end.
test.each([
  ["Input VAT and input vat", "input", [0, 14]],
  ["İ x", "x", [2]],
  ["Straße STRASSE", "straße", [0]],
  ["aaaa", "aa", [0, 2]],
  ["anything", "", []],
])("%j finds %j at %j", (text, query, offsets) => {
  expect(matchOffsets(text, query)).toEqual(offsets);
});
