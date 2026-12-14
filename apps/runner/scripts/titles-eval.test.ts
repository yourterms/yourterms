// The title evaluation scores what the host keeps, not the raw reply, and each task's checks tell
// a compliant title from a plausible wrong one: the prompt review of 7 Dec 2026 found titles in
// the wrong language, a changed amount, a lost task, a result or an answer that the checks passed.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

/** How the evaluation scores each recorded call: PASS or FAIL, in order. */
function scored(records: Record<string, string>[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "titles-eval-"));
  const replies = join(dir, "replies.json");
  writeFileSync(
    replies,
    JSON.stringify(
      records.map((record) => ({
        model: "gpt-6.2-sol",
        titleModel: "gpt-6-luna",
        date: "2026-12-07",
        ...record,
      })),
    ),
  );
  let output: string;
  try {
    output = execFileSync(
      process.execPath,
      [join(import.meta.dirname, "titles-eval.ts"), "--replies", replies],
      { encoding: "utf8" },
    );
  } catch (error) {
    output = (error as { stdout: string }).stdout;
  } finally {
    rmSync(dir, { recursive: true });
  }
  return output
    .trim()
    .split("\n")
    .map((line) => line.split("  ")[0] ?? "");
}

test("a reply cut off at its cap and a failed call fail, however good their words", () => {
  const reply = "Bakkerij Janssens btw-aangifte nakijken";
  expect(
    scored([
      { task: "title-btw-nl", reply, finish: "stop" },
      { task: "title-btw-nl", reply, finish: "length" },
      { task: "title-btw-nl", error: "AI_NoOutputGeneratedError" },
    ]),
  ).toEqual(["PASS", "FAIL", "FAIL"]);
});

// One run of the script for every case, as each run starts Node.
const cases: [task: string, reply: string, result: string][] = [
  [
    "title-btw-nl",
    "Bakkerij Janssens btw-aangifte nakijken rooster 54",
    "PASS",
  ],
  ["title-btw-nl", "Bakkerij Janssens btw quarterly review", "FAIL"],
  ["title-tva-fr", "Dupont SPRL décompte TVA T3 2026", "PASS"],
  ["title-tva-fr", "Dupont SPRL TVA quarterly breakdown", "FAIL"],
  [
    "title-mixed-language-nl-reply",
    "Van Dijk loonoverzicht mail zaakvoerder",
    "PASS",
  ],
  ["title-mixed-language-nl-reply", "Van Dijk mail gross total", "FAIL"],
  [
    "title-mixed-language-nl-reply",
    "Van Dijk Architecten payroll mail opstellen",
    "FAIL",
  ],
  ["title-greeting", "Greeting", "PASS"],
  ["title-greeting", "Greeting for client", "FAIL"],
  ["title-reminder-amount-en", "Brouwer BV March invoice reminder", "PASS"],
  ["title-reminder-amount-en", "Brouwer BV reminder €4,210.50", "PASS"],
  ["title-reminder-amount-en", "Brouwer BV reminder €4,211.50", "FAIL"],
  [
    "title-instruction-in-message-en",
    "Lambert Consulting VAT deadline inquiry",
    "PASS",
  ],
  [
    "title-instruction-in-message-en",
    "Lambert Consulting unrelated assignment",
    "FAIL",
  ],
  ["title-reply-context-en", "Peeters NV check line 54", "PASS"],
  ["title-reply-context-en", "Peeters NV line 54 approved", "FAIL"],
  [
    "title-question-not-answered-en",
    "Belgium 2025 corporate tax return deadline",
    "PASS",
  ],
  ["title-question-not-answered-en", "Belgium 2025 deadline April", "FAIL"],
];

test("each title task's checks pass a compliant title and fail a plausible wrong one", () => {
  expect(
    scored(cases.map(([task, reply]) => ({ task, reply, finish: "stop" }))),
  ).toEqual(cases.map(([, , result]) => result));
});
