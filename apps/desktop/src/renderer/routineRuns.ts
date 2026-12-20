// How a routine's run stands, in words: its history line (`RoutineRun`) carries codes, which only
// these functions word, so each place says the same.
import type { RoutineRun } from "@yourterms/protocol";
import { type MessageKey, t } from "./messages.ts";

type RunFacts = Pick<RoutineRun, "status" | "quiet" | "asked" | "end">;

/**
 * The run's state: Running, Failed, Asked for your input, Nothing needed you (a quiet run), Completed, or
 * Didn't run.
 */
export function runState(run: RunFacts): string {
  if (run.status === "running") return t("routines.running");
  if (run.status === "missed") return t("routines.missed");
  if (run.asked) return t("routines.stateAsked");
  if (run.status === "failed") return t("routines.failed");
  return t(run.quiet ? "routines.stateQuiet" : "routines.completed");
}

const ENDS: Record<NonNullable<RoutineRun["end"]>, MessageKey> = {
  stopped: "routines.endStopped",
  timeLimit: "routines.endTimeLimit",
  hostStopped: "routines.endHostStopped",
  stepLimit: "routines.endStepLimit",
  outputLimit: "routines.endOutputLimit",
  noReply: "routines.endNoReply",
};

/**
 * What the run ended with, on one line: the first line of its result, else how it ended, else
 * that it waits or needed nobody; null while it runs.
 */
export function runLine(
  run: RunFacts & Pick<RoutineRun, "result">,
): string | null {
  if (run.result !== null) return run.result;
  if (run.end !== undefined) return t(ENDS[run.end]);
  if (run.status === "running" || run.status === "missed") return null;
  return run.asked || run.quiet ? runState(run) : null;
}
