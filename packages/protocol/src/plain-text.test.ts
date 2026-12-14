import { expect, test } from "vitest";
import { plainText } from "./plain-text.ts";

// A list shows a message's text, never its Markdown marks.
test.each([
  ["## Plan for **Friday**", "Plan for Friday"],
  [
    "A plan for the **move**: book the _movers_.",
    "A plan for the move: book the movers.",
  ],
  ["*one* _two_ ~~three~~ & four", "one two three & four"],
  ["See [the invoice](https://example.com/1) now", "See the invoice now"],
  ["Run `npm test` first", "Run npm test first"],
  ["```ts\nconst a = 1;\nconst b = 2;\n```\nAfter", "const a = 1; After"],
  ["- milk\n- eggs\n\n1. one\n2. two", "milk eggs one two"],
  ["![A chart of sales](chart.png)", "A chart of sales"],
  ["| A | B |\n|---|---|\n| 1 | 2 |", "A B 1 2"],
  ["Hello <b>there</b>", "Hello there"],
  ["<div>\nBlock html\n</div>", "Block html"],
  ["> quoted\n\n---\n\nline one  \nline two", "quoted line one line two"],
])("%j is %j", (markdown, plain) => {
  expect(plainText(markdown)).toBe(plain);
});
