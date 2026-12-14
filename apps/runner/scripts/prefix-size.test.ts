// The budget check reads what prefixSize measures (scripts/checks/prefix_budget.py), so a part of
// the host's system text the measure left out could grow past the budget unseen (code review of
// the light harness: only the automatic language part was measured). The prompt files here are
// written for the test, so each case's longest system text is known: the base prompt (1,000
// characters), a language part and the computer text (300), joined by blank lines.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { loadPrompts } from "../src/prompt.ts";
import { prefixSize } from "./prefix-size.ts";

test.each([
  // The automatic part is the longest.
  [
    "a".repeat(700),
    `${"f".repeat(200)}{{language}}`,
    1_000 + 2 + 700 + 2 + 300,
  ],
  // The fixed part is, with its longest language: "English", quoted, is 9 characters.
  [
    "a".repeat(100),
    `${"f".repeat(4_000)}{{language}}`,
    1_000 + 2 + 4_009 + 2 + 300,
  ],
])(
  "the measured system text is the longest a host sends, whichever language part makes it",
  (auto, fixed, longest) => {
    const folder = mkdtempSync(join(tmpdir(), "prefix-size-"));
    try {
      writeFileSync(join(folder, "base.en.md"), "b".repeat(1_000));
      writeFileSync(join(folder, "computer.en.md"), "c".repeat(300));
      writeFileSync(join(folder, "language.en.md"), auto);
      writeFileSync(join(folder, "language-fixed.en.md"), fixed);
      const prompts = loadPrompts({}, pathToFileURL(`${folder}/`));
      expect(prefixSize(prompts).system).toBe(longest);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
