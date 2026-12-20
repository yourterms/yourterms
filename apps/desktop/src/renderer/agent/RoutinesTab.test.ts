import type { Agent, Routine } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { routineLineWords } from "./RoutinesTab.tsx";

test("the routine distinguishes one failed run from repeated failures", () => {
  const agent = { archived: false, signIns: 0 } as Agent;
  const routine = {
    id: "r1",
    name: "Invoices",
    when: "Every Monday",
    failing: 1,
  } as Routine;
  expect(routineLineWords(agent, [routine], "r1")).toBe(
    "Invoices · Every Monday · 1 failed run",
  );
  expect(routineLineWords(agent, [{ ...routine, failing: 2 }], "r1")).toBe(
    "Invoices · Every Monday · Failing (2 in a row)",
  );
});
