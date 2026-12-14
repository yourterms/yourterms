import { describe, expect, it } from "vitest";
import {
  blockTokens,
  settledBreaks,
  settleStreamingMarkdown,
} from "./streamingMarkdown.ts";

// A recognized code fence opens as a block while it streams; other incomplete syntax is held back
// until it closes, rather than shown as escaped text.
describe("settleStreamingMarkdown", () => {
  it.each([
    ["a finished last line", "Hello **world\n", "Hello **world\n"],
    [
      "closed constructs on the last line",
      "The **Veylora** — Silver",
      "The **Veylora** — Silver",
    ],
    ["a finished line before the last", "**open\nstill", "**open\nstill"],
    ["an open code fence", "```ts\nconst a = **b", "```ts\nconst a = **b"],
    ["a fence being opened", "Here:\n```py", "Here:\n```py"],
    ["markers inside a closed code span", "Use `a**b` now", "Use `a**b` now"],
    // Literal punctuation is no Markdown to hold back.
    ["a comparison", "2 < 3 and that is fine. ", "2 < 3 and that is fine. "],
    [
      "a multiplication",
      "Multiply 2 * 3 for the answer. ",
      "Multiply 2 * 3 for the answer. ",
    ],
    ["a product written close", "2*3 is six. ", "2*3 is six. "],
    ["a comparison written close", "x<y is true. ", "x<y is true. "],
    [
      "a word with underscores",
      "Use snake_case_names here",
      "Use snake_case_names here",
    ],
  ])("leaves %s as it is", (_case, text, expected) => {
    expect(settleStreamingMarkdown(text)).toBe(expected);
  });

  // As in Claude's desktop app: no raw mark shows and turns into something else.
  it.each([
    ["open strong emphasis", "Then **Ossiv", "Then "],
    ["an open code span", "Run `npm ins", "Run "],
    ["a link without its target", "See [the guide", "See "],
    [
      "a link whose target is still arriving",
      "See [the guide](https://exa",
      "See ",
    ],
    ["a bare URL still arriving", "Go to https://example.com/pa", "Go to "],
    ["a bare www. URL still arriving", "Read www.example.com/par", "Read "],
    [
      "only what follows a closed construct",
      "**Done** and _ital",
      "**Done** and ",
    ],
    [
      "the last line after a closed fence",
      "```\nx\n```\nnow **y",
      "```\nx\n```\nnow ",
    ],
    // Re-review: a prefix that may still become a tag or comment holds, and does not flash.
    ["a lone angle bracket", "Use <", "Use "],
    ["a tag being written", "Use <b", "Use "],
    ["a comment being written", "Use <!-- note", "Use "],
    ["an autolink being written", "See <https://exa", "See "],
    ["emphasis opened after punctuation", "Then (**bold", "Then ("],
  ])("holds back %s until it closes", (_case, text, expected) => {
    expect(settleStreamingMarkdown(text)).toBe(expected);
  });

  // Shown as text, such a line vanished a moment later as its list or heading began.
  it.each([
    ["a heading underline", "Title\n=", "Title\n"],
    [
      "a lone list marker, held until it can be told from text",
      "Intro\n-",
      "Intro\n",
    ],
    ["a digit that may start an ordered item", "Intro.\n\n1", "Intro.\n\n"],
    ["a hash that may start a heading", "Intro.\n\n#", "Intro.\n\n"],
  ])("holds back %s", (_case, text, expected) => {
    expect(settleStreamingMarkdown(text)).toBe(expected);
  });

  // After Slack: a list or a table never shows half-written.
  it.each([
    ["a list item still being written", "- one\n- **tw", "- one\n"],
    ["an ordered item", "Steps:\n1. Op", "Steps:\n"],
    ["a quoted item", "> - a\n> - b", "> - a\n"],
    [
      "a table row still being written",
      "| a | b |\n|---|---|\n| 1 | 2",
      "| a | b |\n|---|---|\n",
    ],
    [
      "a table's head before its delimiter row",
      "Costs:\n| a | b |\n",
      "Costs:\n",
    ],
    ["a table's head with its delimiter row coming", "| a | b |\n|--", ""],
  ])("holds back %s", (_case, text, expected) => {
    expect(settleStreamingMarkdown(text)).toBe(expected);
  });

  // Code review: rows without their pipes and a list item's next line streamed half-made.
  it.each([
    ["a row without pipes in a table", "a | b\n--|--\n1 | 2", "a | b\n--|--\n"],
    ["a list item's indented next line", "- one\n  and mo", "- one\n"],
    [
      "a list item's next line after an introduction",
      "Steps:\n- one\n  and mo",
      "Steps:\n- one\n",
    ],
    ["a reply's first list marker", "-", ""],
    ["a reply's first ordered marker", "1.", ""],
  ])("holds back %s", (_case, text, expected) => {
    expect(settleStreamingMarkdown(text)).toBe(expected);
  });

  // Code review: only what is unfinished is held, never complete text.
  it.each([
    ["a complete item", "- one\n- two\n"],
    ["a complete table", "| a |\n|---|\n"],
    ["a complete quoted table", "> | a | b |\n> |---|---|\n> | 1 | 2 |\n"],
    ["a line with one pipe", "| not a table\n"],
    ["text after a complete list", "- one\n\nThen th"],
    ["a heading right after a table", "a | b\n--|--\n# Next"],
  ])("shows %s", (_case, text) => {
    expect(settleStreamingMarkdown(text)).toBe(text);
  });
});

// A long reply re-lexed whole on every frame grew quadratically; its settled blocks render once
// instead.
describe("settledBreaks", () => {
  it.each([
    ["one paragraph still open", "Intro\n\nStill wri", []],
    ["paragraphs, the last line complete", "Intro\n\nNext\n", [7]],
    [
      "a list item after a blank line, which continues the list",
      "- a\n\n- b\n",
      [],
    ],
    ["an ordered item after a blank line", "1. a\n\n2. b\n", []],
    ["an indented paragraph of the item above", "- a\n\n  more\n", []],
    ["a blank line inside a code fence", "```\na\n\nb\n```\n", []],
    ["the block after a closed code fence", "```\na\n```\n\nNext\n", [11]],
    ["a heading after a paragraph", "Intro\n\n## Costs\n", [7]],
  ])("splits %s at %o", (_case, text, breaks) => {
    expect(settledBreaks(text, 0)).toEqual(breaks);
  });

  it("starts from a given block", () => {
    expect(settledBreaks("A\n\nB\n\nC\n", 3)).toEqual([6]);
  });
});

// A reply lexed block by block lost what one block needs from another.
describe("blockTokens", () => {
  it("resolves a reference link by its definition in a later block", () => {
    const [first, second] = blockTokens(
      "See [the docs][docs].\n\n[docs]: https://example.com",
      ["See [the docs][docs].\n\n", "[docs]: https://example.com"],
    );
    expect(first?.[0]).toMatchObject({
      type: "paragraph",
      tokens: [{}, { type: "link", href: "https://example.com" }, {}],
    });
    // A block of definitions alone shows nothing.
    expect(second).toBeNull();
  });

  // Second code review: marked counts \r\n as one character, so the blocks drifted apart from
  // their tokens and a finished code block and table moved to other blocks, which remounted them.
  it.each([
    ["\n", "Unix"],
    ["\r\n", "Windows"],
  ])(
    "puts each token on the block it streamed in, with %j line breaks (%s)",
    (eol) => {
      const text = [
        "Intro.",
        "",
        "```",
        "code",
        "```",
        "",
        "| a | b |",
        "|---|---|",
        "| 1 | 2 |",
        "",
        "Done.",
        "",
      ].join(eol);
      const starts = [0, ...settledBreaks(text, 0), text.length];
      const blocks = starts
        .slice(0, -1)
        .map((start, index) => text.slice(start, starts[index + 1]));
      expect(
        blockTokens(text, blocks).map(
          (group) =>
            group
              ?.filter(({ type }) => type !== "space")
              .map(({ type }) => type) ?? null,
        ),
      ).toEqual([["paragraph"], ["code"], ["table"], ["paragraph"]]);
    },
  );

  it("keeps raw HTML across a blank line on the block it starts in", () => {
    const groups = blockTokens("<pre>\na\n\nb\n</pre>\n\nAfter", [
      "<pre>\na\n\n",
      "b\n</pre>\n\n",
      "After",
    ]);
    expect(
      groups.map((group) => group?.map(({ type }) => type) ?? null),
    ).toEqual([["html"], null, ["paragraph"]]);
  });
});
