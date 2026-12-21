// The routine list, details, history and chat share the words for a routine and its runs.
import type { Agent, Routine, RoutineRun } from "@yourterms/protocol";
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

/**
 * A routine's time, as its row and history say it, in the routine's own time zone: "Mon 30 Nov,
 * 9:00".
 */
export function whenOf(at: number, timeZone: string, short = false): string {
  const date = new Date(at);
  const day = date.toLocaleDateString("en-GB", {
    timeZone,
    weekday: "short",
    ...(!short && { day: "numeric", month: "short" }),
  });
  const time = date
    .toLocaleTimeString("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
    })
    .replace(/^0/, "");
  return `${day}${short ? " " : ", "}${time}`;
}

/** A one-off missed for sign-in can still run when the connection returns. */
function heldForSignIn(agent: Agent, routine: Routine): boolean {
  const last = routine.lastRun;
  return (
    agent.signIns > 0 &&
    (routine.nextRunAt !== null ||
      (last?.missed === "signIn" && last.rerun === undefined))
  );
}

/** The row and its full description must agree on which state takes priority over the next run. */
export function routineState(
  agent: Agent,
  routine: Routine,
): {
  label: string;
  detail: string;
  emphasis?: "waiting" | "error";
} {
  const { when, nextRunAt, timeZone, failing, lastRun } = routine;
  if (agent.archived)
    return {
      label: t("routines.off"),
      detail: t("routines.whenArchived", { when, name: agent.name }),
    };
  if (routine.paused)
    return {
      label: t("routines.off"),
      detail: t("routines.whenPaused", { when }),
    };
  if (routine.waiting)
    return {
      label: t("threads.waiting"),
      detail: t("routines.whenWaiting", { when }),
      emphasis: "waiting",
    };
  if (heldForSignIn(agent, routine))
    return {
      label: t("connections.needsSignIn"),
      detail: t("routines.whenSignIn", { when }),
      emphasis: "waiting",
    };
  if (failing === 1) {
    const label = t("routines.failedOnce");
    return { label, detail: `${when} · ${label}`, emphasis: "error" };
  }
  if (failing)
    return {
      label: t("routines.failedRuns", { count: failing }),
      detail: t("routines.whenFailing", { when, count: failing }),
      emphasis: "error",
    };
  // A one-off time may have been missed. Only the history says how the run ended.
  if (routine.finished)
    return {
      label: t("routines.ended"),
      detail: t("routines.whenFinished", { when }),
    };
  if (routine.capped)
    return {
      label: t("routines.limit"),
      detail: t("routines.whenCapped", { when }),
    };
  if (nextRunAt === null) {
    const label = t(
      lastRun?.status === "running" ? "routines.running" : "routines.on",
    );
    return { label, detail: `${when} · ${label}` };
  }
  return {
    label: whenOf(nextRunAt, timeZone, true),
    detail: t("routines.whenNext", { when, next: whenOf(nextRunAt, timeZone) }),
  };
}
