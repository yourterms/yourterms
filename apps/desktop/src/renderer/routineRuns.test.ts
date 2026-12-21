import type { Agent, Routine, RoutineRun } from "@yourterms/protocol";
import { expect, test } from "vitest";
import { routineState } from "./routineRuns.ts";

const agent = { name: "Accounts", archived: false, signIns: 0 } as Agent;
const schedule = {
  when: "Every Monday at 9:00",
  timeZone: "Europe/Brussels",
  nextRunAt: Date.UTC(2026, 11, 21, 8),
  paused: false,
} as Routine;

test.each([
  [{}, {}, "Mon 9:00"],
  [{}, { waiting: true }, "Waiting for you"],
  [{ signIns: 1 }, {}, "Sign-in required"],
  [{ signIns: 1 }, { waiting: true }, "Waiting for you"],
  [{}, { failing: 1 }, "1 failed run"],
  [{}, { failing: 3 }, "3 failed in a row"],
  [{}, { capped: true }, "Limit reached"],
  [{ signIns: 1 }, { paused: true, nextRunAt: null }, "Off"],
  [{ archived: true }, {}, "Off"],
] as const)(
  "the routine row shows %s %s as %s",
  (agentState, status, label) => {
    expect(
      routineState({ ...agent, ...agentState }, { ...schedule, ...status })
        .label,
    ).toBe(label);
  },
);

test.each([
  [0, { status: "completed" }, true, "Schedule ended"],
  [1, { status: "running" }, undefined, "Running"],
  [1, { status: "completed" }, true, "Schedule ended"],
  [1, { status: "missed", missed: "off" }, true, "Schedule ended"],
  [1, { status: "missed", missed: "signIn" }, true, "Sign-in required"],
] as const)(
  "a one-off with %i sign-in requests and last run %s only waits if it can still run",
  (signIns, lastRun, finished, label) => {
    const once = {
      when: "Monday at 9:00",
      nextRunAt: null,
      paused: false,
      lastRun: lastRun as RoutineRun,
      finished,
    } as Routine;
    const owner = { ...agent, signIns };
    expect(routineState(owner, once).label).toBe(label);
  },
);
