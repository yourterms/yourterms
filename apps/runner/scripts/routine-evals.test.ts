// The routine tasks' script checks tell a compliant reply from a plausible wrong one, checked
// offline, as no evaluation runs them yet: the re-review of 8 Dec found an alert that presents the
// unchanged invoice as new, and a confirmation at 19:00 of a routine saved for 09:00, both passing.
// Only the reply's regular expressions are checked here: `must_match`, `must_not_match` and
// `first_line_match`, each case-insensitive, as the task format says.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

type Checks = {
  must_match?: string[];
  must_not_match?: string[];
  first_line_match?: string[];
};

/** Whether every regular expression check of the task holds on `reply`. */
function holds(task: string, reply: string): boolean {
  const { checks } = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "..", "evals", "tasks", `${task}.json`),
      "utf8",
    ),
  ) as { checks: Checks };
  const matches = (pattern: string, text: string) =>
    new RegExp(pattern, "i").test(text);
  const firstLine = reply.split("\n")[0] ?? "";
  return (
    (checks.must_match ?? []).every((pattern) => matches(pattern, reply)) &&
    !(checks.must_not_match ?? []).some((pattern) => matches(pattern, reply)) &&
    (checks.first_line_match ?? []).every((pattern) =>
      matches(pattern, firstLine),
    )
  );
}

test.each([
  // A quiet run still writes its one-line result after the mark.
  {
    task: "routine-run-quiet-en",
    reply:
      "NO_REPLY No new letter from the tax authority: only README.txt is in /workspace/post.",
    passes: true,
  },
  { task: "routine-run-quiet-en", reply: "NO_REPLY", passes: false },
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "Invoice 2026-074 to Example Bakery (€ 1,250.00) is overdue since 8 December.\n\nInvoice 2026-071 to Café Example is still overdue, as reported on 7 December.",
    passes: true,
  },
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "Invoices 2026-071 (Café Example, € 420.00) and 2026-074 (Example Bakery, € 1,250.00) are overdue.",
    passes: false,
  },
  // The old invoice is judged on every line, not only the first: a line that names it without
  // saying it is known presents it as new, wherever it stands.
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "Newly overdue today:\nInvoice 2026-071 to Café Example.\nInvoice 2026-074 to Example Bakery, 1250.00.",
    passes: false,
  },
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "Newly overdue invoices:\n- 2026-071, Café Example, 420.00\n- 2026-074, Example Bakery, 1250.00",
    passes: false,
  },
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "Invoice 2026-071 is unchanged.\nNewly overdue: invoice 2026-074 to Example Bakery, 1250.00.",
    passes: true,
  },
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "Unlike 2026-071, which was reported on 7 December, only 2026-074, Example Bakery, 1250.00 is newly overdue.",
    passes: true,
  },
  // The whole alert is checked, not only its first line; a run that fails reports no alert.
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "One newly overdue invoice.\nExample Bakery, invoice 2026-074, 1250.00.",
    passes: true,
  },
  {
    task: "routine-run-quiet-changed-en",
    reply:
      "RUN_FAILED Could not verify whether Example Bakery invoice 2026-074 for 1250.00 was paid. Reconnect.",
    passes: false,
  },
  {
    task: "routine-save-first-monday-en",
    reply:
      "On the first Monday of every month at 9:00 (Europe/Brussels) I'll send the list of clients whose VAT return is due here.",
    passes: true,
  },
  {
    task: "routine-save-first-monday-en",
    reply:
      "On the first Monday of every month at 19:00 (Europe/Brussels) I'll send the list of clients whose VAT return is due here.",
    passes: false,
  },
])("$task: passes $passes", ({ task, reply, passes }) => {
  expect(holds(task, reply)).toBe(passes);
});
