// Routines, as Grok Bot's: an instruction the agent runs on a schedule. The agent saves one with
// its tools, in any turn, since approvals and the hourly caps, not who started the turn, keep a
// routine safe. Each routine is one thread on its own line in the agent's chat (`routineThread`,
// turns.ts), and every run is a turn there; a run with words for the member is quoted in the chat
// once it ends (`turnEnded`), so the chat stays a list of results. The scheduler keeps one timer,
// set for the soonest next run of all routines (`routines_due`), so its work does not grow with
// the routines or their history. A time the host was off at, or that came while the routine's run
// before was still going, is missed and not run late, so the member decides whether it is still
// worth running; past the hourly caps a run fails and is not retried. Each time's line in the
// history is written in the transaction that moves the routine past it.

import { randomUUID } from "node:crypto";
import {
  type EndedTurn,
  type Item,
  MAX_ROUTINES,
  type MessageRef,
  plainText,
  ROUTINE_RUNS_PAGE,
  type Routine,
  type RoutineRun,
  type RunnerNotification,
  type Thread,
} from "@yourterms/protocol";
import { config } from "./config.ts";
import { errorText, RequestError } from "./request-error.ts";
import type { Clock } from "./runner.ts";
import { nextTime, nextTimes, runsOnce, scheduleOf } from "./schedule.ts";
import { lastMessage, type Store } from "./store.ts";

/** Why a routine cannot be deleted while a run of it runs. */
const STILL_RUNNING =
  "A run of this routine is still going. Delete it once the run ends.";

/** How many runs an hour one routine, and all routines together, may start, as Grok Bot's. */
export type RoutineCaps = { perRoutine: number; all: number };

/** The least time between two scheduled runs of a routine, as Grok Bot allows. */
const MIN_GAP_MS = 5 * 60_000;
/** How many next times a schedule is checked over for that gap. */
const GAP_CHECKS = 50;
/** A scheduled time passed by more than this when the host gets to it was missed. */
const LATE_MS = 60_000;
/**
 * A time this long or less before the host started still runs, once, as n8n and Hermes allow, so
 * an update's restart does not swallow it; an older one was missed.
 */
export const GRACE_MS = 5 * 60_000;
/** Why a routine whose stored schedule no longer reads cannot be resumed. */
const UNREADABLE =
  "This routine's schedule can't be read any more. Ask the agent in chat to set it again.";
/** Why Test or Run now waits while a run of the routine waits on a card. */
const STILL_WAITING =
  "Answer or close each request in the routine’s thread before another run can start.";
/**
 * The longest the scheduler's timer is set for; it then looks again. A minute, as croner's own
 * timer re-checks every 30 seconds: Node's timers on Linux do not count time the host was
 * suspended, so a longer one would wake that much later after a sleep.
 */
const MAX_TIMER_MS = 60_000;
/** The longest a run goes on before the scheduler stops it, as OpenClaw's watchdog does. */
export const RUN_LIMIT_MS = 60 * 60_000;
/**
 * The most lines the times missed in one go take, the newest a line each and one for the rest, so a
 * long time off never pushes runs out of the history.
 */
const MISSED_LINES = ROUTINE_RUNS_PAGE;
/** How many due routines one pass takes; the next pass takes the rest at once. */
const DUE_BATCH = 50;
const HOUR_MS = 60 * 60_000;
/** Five fields of a cron expression, and nothing else, such as a date croner would also take. */
const FIVE_FIELDS = /^[0-9A-Za-z*,/?#LW-]+( [0-9A-Za-z*,/?#LW-]+){4}$/;

/** The host's time zone, which a routine saved now runs in. */
const hostTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A routine as the agent saves it with `save_routine`. */
export type RoutineInput = Pick<
  Routine,
  "name" | "instruction" | "when" | "schedule" | "report"
> & { id?: string };

/**
 * What a routine's run needs from the runner (`routineRuns` in turns.ts): its turn in the routine's
 * thread, started in one transaction with `commit`, which keeps the run's line with that turn.
 */
export type StartRun = (
  routine: Routine,
  run: Pick<RoutineRun, "id" | "routineId" | "at" | "manual">,
  commit: (run: RoutineRun, turnId: string) => void,
  /** For Run now: the line of the time that did not run, which the run is for. */
  missed?: RoutineRun,
) => RoutineRun;

/**
 * Sends a run's result to its agent's chat as a quote: a copy of the run's turn `turnId` in the
 * routine's thread, its work and its reply without its cards, as one turn of the chat whose reply
 * carries `routine`, naming that turn and its reply; null where it cannot post, such as an archived
 * agent's chat. Call inside a transaction.
 */
export type PostRun = (
  routine: NonNullable<Extract<Item, { type: "agentMessage" }>["routine"]>,
  agentId: string,
  turnId: string,
) => MessageRef | null;

/**
 * Why `schedule` cannot be a routine's, for the agent to fix; null when it can: one of its three
 * forms, a cron expression of five fields, "once" or "every N weeks", with a next time, and at
 * least `MIN_GAP_MS` between its runs.
 */
export function checkSchedule(
  schedule: string,
  timeZone: string,
  now: number,
): string | null {
  const notCron =
    "The schedule is not a cron expression of five fields (minute, hour, day of the month, month, day of the week), “once YYYY-MM-DD HH:MM” or “every N weeks from YYYY-MM-DD HH:MM”";
  const cron = !/^(once|every) /.test(schedule);
  if (cron && !FIVE_FIELDS.test(schedule)) return `${notCron}.`;
  let times: number[];
  try {
    times = nextTimes(schedule, timeZone, now, GAP_CHECKS);
  } catch (error) {
    return cron
      ? (badField(schedule, timeZone, now) ?? `${notCron}.`)
      : `${notCron}: ${errorText(error)}.`;
  }
  if (times.length === 0) return "The schedule has no next time.";
  for (let index = 1; index < times.length; index++)
    if ((times[index] ?? 0) - (times[index - 1] ?? 0) < MIN_GAP_MS)
      return "The schedule runs more often than every 5 minutes, the most often a routine can run.";
  return null;
}
/** A schedule's five fields, by name, with what each takes. */
const CRON_FIELDS = [
  ["minute", "0–59"],
  ["hour", "0–23"],
  ["day of the month", "1–31"],
  ["month", "1–12 or JAN–DEC"],
  ["day of the week", "0–7, Sunday being 0 or 7, or SUN–SAT"],
] as const;

/**
 * Which field of a five-field `schedule` the parser refuses, tried one at a time with every other
 * field `*`, and what that field takes; undefined when each passes alone. The runner's own words,
 * read unwrapped, so they never repeat the value given.
 */
function badField(
  schedule: string,
  timeZone: string,
  now: number,
): string | undefined {
  const fields = schedule.split(" ");
  const index = CRON_FIELDS.findIndex((_, field) => {
    try {
      nextTimes(
        fields.map((value, at) => (at === field ? value : "*")).join(" "),
        timeZone,
        now,
        1,
      );
      return false;
    } catch {
      return true;
    }
  });
  const found = CRON_FIELDS[index];
  if (found === undefined) return undefined;
  const [name, takes] = found;
  return `The schedule's ${name} field is not valid: it takes ${takes}, alone or in lists, ranges and steps.`;
}

/** A time as the agent reads it in `timeZone`: "2026-11-30, Monday 09:00". */
export function timeOf(time: number, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "long",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(time)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}, ${parts.weekday} ${parts.hour}:${parts.minute}`;
}

/** How a run stands, the facts its line keeps. */
type RunState = Pick<
  RoutineRun,
  "status" | "result" | "quiet" | "asked" | "end"
>;

/** A finished run as the agent reads it in the routine tools and its next run's notice. */
export function runResult(run: Omit<RunState, "status">): string {
  if (run.result !== null) return run.result;
  if (run.asked) return "It asked the user on a card in its thread.";
  if (run.quiet) return "It found nothing the user needed to know.";
  switch (run.end) {
    case "stopped":
      return "The user stopped it.";
    case "timeLimit":
      return "It was stopped after an hour, the most a run may take.";
    case "hostStopped":
      return "The host stopped before it finished.";
    case "stepLimit":
      return "It stopped at the most steps a turn may take, before it finished.";
    case "outputLimit":
      return "It was cut off at the model's output limit, before it finished.";
    default:
      return "It finished without a reply.";
  }
}

/** The first line of the agent's reply, as plain text on one line, for a run's result. */
export function resultOf(reply: string): string | null {
  const line = reply.split("\n").find((each) => plainText(each) !== "");
  return lastMessage("agent", line ?? "")?.text ?? null;
}

export function routineLife({
  store,
  clock,
  caps = config.routineCaps,
  timeZone = hostTimeZone(),
  notifyAll,
  startRun,
  postRun,
  routineThread,
  dropThreads,
  stopTurn,
}: {
  store: Store;
  clock: Clock;
  /** `config.routineCaps` when absent. */
  caps?: RoutineCaps;
  /** The time zone a routine saved now takes; the host's when absent. */
  timeZone?: string | undefined;
  notifyAll: (notification: RunnerNotification) => void;
  startRun: StartRun;
  postRun: PostRun;
  /**
   * Gives the routine its thread on its own line in its agent's chat when it has none there, and
   * titles it anew when the routine was `renamed`; call inside a transaction.
   */
  routineThread: (routine: Routine, renamed?: boolean) => Thread;
  /** Deletes a deleted routine's thread, once idle. */
  dropThreads: (threadIds: string[]) => void;
  /** Stops the turn `turnId` of a run past its hour, which ends `time_limit`. */
  stopTurn: (turnId: string) => void;
}) {
  let cancelTimer: (() => void) | null = null;
  const cancel = (): void => {
    cancelTimer?.();
    cancelTimer = null;
  };
  let stopped = true;
  /** While the host drains, no routine starts a run, and the runs still stop at their hour. */
  let draining = false;
  /**
   * When this host started: a scheduled time more than `GRACE_MS` before it was missed, never run
   * late.
   */
  let startedAt = Number.POSITIVE_INFINITY;
  /**
   * The routines whose time could not even be recorded, with when the scheduler takes each again:
   * held back alone, so the others and the runs' hours keep their times.
   */
  const held = new Map<string, number>();
  /** The runs this host stopped at their hour, whose hour is then no longer a time to stop them. */
  const timedOut = new Set<string>();

  const view = routineView({ store, clock, caps, notifyAll });
  const { capOf, routineOf, requireRoutine, notify, missedUntil } = view;
  const { refused, turnEnded, reconcile } = runOutcomes({
    store,
    postRun,
    timedOut,
    view,
    dropThreads,
    resumeHeld: (routineId) => {
      const routine = store.routine(routineId);
      if (routine !== undefined) resumeHeld(routine);
    },
  });

  /**
   * When each run going on reaches its hour, counted from the start of its turn; none for one
   * already stopped, or whose turn is gone, which a restart settles.
   */
  const deadlines = () =>
    store
      .runningRuns()
      .flatMap(({ run, turnId, startedAt }) =>
        turnId === null || startedAt === null || timedOut.has(run.id)
          ? []
          : [{ turnId, runId: run.id, at: startedAt + RUN_LIMIT_MS }],
      );

  /** Sets the timer `wait` ahead, replacing the one set. */
  const later = (wait: number): void => {
    cancel();
    if (!stopped) cancelTimer = clock.setTimeout(due, wait);
  };

  /**
   * Sets the timer for the soonest of the routines' next times, the runs' hours and the held
   * routines' next tries, at most a minute ahead; none while there is none of them.
   */
  function arm(): void {
    if (stopped) return;
    const soonest = Math.min(
      ...deadlines().map(({ at }) => at),
      ...(draining
        ? []
        : [store.nextDue([...held.keys()]) ?? Infinity, ...held.values()]),
    );
    if (soonest === Infinity) cancel();
    else later(Math.min(Math.max(soonest - clock.now(), 0), MAX_TIMER_MS));
  }

  /**
   * Stops each run at its hour, then takes each routine whose time came, each on its own
   * (`settle`), so one that fails never stops the others or the scheduler: one whose time could
   * not even be recorded is held back alone and taken again a minute later. Then sets the timer;
   * a pass that failed whole, such as on a full disk, looks again in a minute.
   */
  function due(): void {
    cancel();
    try {
      const now = clock.now();
      for (const { turnId, runId, at } of deadlines())
        if (at <= now) {
          timedOut.add(runId);
          stopTurn(turnId);
        }
      if (!draining) takeDue(now);
      arm();
    } catch (error) {
      console.error("routines: the scheduler's pass failed:", error);
      later(MAX_TIMER_MS);
    }
  }

  /** Takes each routine whose time came, except those held back until later. */
  function takeDue(now: number): void {
    const waiting = [...held].flatMap(([id, at]) => (at > now ? [id] : []));
    for (const routine of store.dueRoutines(now, DUE_BATCH, waiting))
      if (settle(routine, now)) held.delete(routine.id);
      else held.set(routine.id, now + MAX_TIMER_MS);
  }

  /** Takes the time or records its failure. If neither could be stored it stays due. */
  function settle(routine: Routine, now: number): boolean {
    try {
      take(routine, now);
    } catch (error) {
      try {
        broken(routine, error);
      } catch (failure) {
        console.error(`routines: routine ${routine.id} failed:`, failure);
        return false;
      }
    }
    return true;
  }

  /**
   * Runs the routine whose time came, or records the time missed: when the host got to it too
   * late, or when it came before the host started (`catchUp`).
   */
  function take(routine: Routine, now: number): void {
    const at = routine.nextRunAt ?? now;
    if (at < startedAt) catchUp(routine, now);
    else if (now - at > LATE_MS) missedUntil(routine, now);
    else begin(routine, at);
  }

  /**
   * A routine whose time came before this host started: its newest time up to now runs, once, when
   * it is at most `GRACE_MS` before the start, the older ones missed; otherwise every time up to
   * now is missed.
   */
  function catchUp(routine: Routine, now: number): void {
    const newest = scheduleOf(routine.schedule, routine.timeZone)
      .previousRuns(1, new Date(now + 1))[0]
      ?.getTime();
    const at = routine.nextRunAt ?? now;
    if (newest === undefined || newest < at || startedAt - newest > GRACE_MS)
      missedUntil(routine, now);
    else {
      // The run's line takes one of the lines, so the line for the older times stays.
      if (newest > at) missedUntil(routine, newest - 1, MISSED_LINES - 1);
      begin({ ...routine, nextRunAt: newest }, newest);
    }
  }

  /**
   * Starts the routine's run for its time `at`, or records the time missed while its run before,
   * or another turn of its thread, still runs, while a card the member has not answered waits in
   * its thread, which holds it so a second run does not ask the same question again, or while a
   * connection of its agent needs the member to sign in again.
   */
  function begin(routine: Routine, at: number): void {
    const busy = holdOf(store, routine);
    if (busy === null) {
      run(routine, at, undefined, movedPast(routine, at));
      return;
    }
    const line = missedRun(routine, at, busy);
    store.transaction(() => {
      store.saveRun(line);
      store.saveRoutine(movedPast(routine, at));
    });
    notify(routine.id, line);
  }

  /**
   * A routine whose time could not be taken: that time recorded failed with why, and the routine
   * moved past now, in one transaction. A stored schedule that no longer reads leaves it with no
   * next time until it is saved again, so it fails once, not at every pass.
   */
  function broken(routine: Routine, error: unknown): void {
    const now = clock.now();
    let next: number | null = null;
    let reason = `Not run: ${errorText(error)}`;
    try {
      next = nextTime(routine.schedule, routine.timeZone, now);
    } catch (refusal) {
      reason = `Not run: its schedule ${JSON.stringify(routine.schedule)} no longer reads (${errorText(refusal)}). Ask the agent to set it again.`;
    }
    refused(routine, routine.nextRunAt ?? now, reason, {
      moved: { ...routine, nextRunAt: next },
    });
  }

  /**
   * Starts a run now, counted for the hourly caps in its own transaction, with `moved`, the routine
   * past this time; past the caps, or when a scheduled run cannot start, it is refused.
   */
  function run(
    routine: Routine,
    at: number,
    manual: RoutineRun["manual"],
    moved?: Routine,
    missed?: RoutineRun,
  ): RoutineRun {
    const now = clock.now();
    const cap = capOf(routine.id, now);
    if (cap !== null)
      return refused(routine, at, cap, { manual, capped: true, moved });
    const begun = { id: randomUUID(), routineId: routine.id, at };
    try {
      const started = startRun(
        routine,
        { ...begun, ...(manual !== undefined && { manual }) },
        (line, turnId) => {
          store.saveRun(line, turnId);
          store.recordStart(routine.id, now, now - HOUR_MS);
          if (moved !== undefined) store.saveRoutine(moved);
          // A missed time run with Run now names its run, and is not run again from its line.
          if (missed !== undefined)
            store.saveRun({ ...missed, rerun: begun.id });
        },
        missed,
      );
      // The run first, then its time's line naming it, so a window that sees the line's Run now
      // go already shows the run, whose line takes the focus Run now held.
      notify(routine.id, started);
      if (missed !== undefined)
        notify(routine.id, { ...missed, rerun: begun.id });
      // The timer also watches the run's hour, when no routine is due sooner.
      arm();
      return started;
    } catch (error) {
      // Test and Run now tell the member at once; a scheduled run fails with why.
      if (manual !== undefined || !(error instanceof RequestError)) throw error;
      return refused(routine, at, error.message, { moved });
    }
  }

  /**
   * Runs the time the routine held for a sign-in, named by its line, as soon as nothing holds it: no
   * sign-in needed, no run or turn going in its thread, no card open there. It is taken from its
   * line as Run now takes a missed time, so the line names the run and is not run again; while
   * something holds it, it waits for the next chance (signing in again, or a turn of its thread
   * ending).
   */
  function resumeHeld(routine: Routine): void {
    if (draining) return;
    const [line] = store.runs(routine.id, 1).runs;
    if (
      routine.paused ||
      line?.missed !== "signIn" ||
      line.rerun !== undefined ||
      holdOf(store, routine) !== null
    )
      return;
    run(routine, line.at, undefined, undefined, line);
  }

  /** The agent's routines as clients get them (`routineOf`). */
  const list = (agentId: string): Routine[] =>
    store.routines(agentId).map((routine) => routineOf(routine.id) ?? routine);

  /** Deletes the routine and its history, with its thread, and tells every client. */
  function remove(routineId: string): Routine {
    const routine = requireRoutine(routineId);
    store.transaction(() => store.deleteRoutine(routineId));
    if (routine.threadId !== null) dropThreads([routine.threadId]);
    arm();
    notifyAll({
      method: "routine/deleted",
      params: { agentId: routine.agentId, routineId },
    });
    return routine;
  }

  return {
    /**
     * Ends the runs a host before this one left running, gives each time that passed while no host
     * ran its "didn't run" line, then sets the timer. Call once lost turns are settled.
     */
    start(): void {
      stopped = false;
      startedAt = clock.now();
      reconcile();
      due();
    },
    /** Starts no run any more, and still stops each running one at its hour, until `close`. */
    drain(): void {
      draining = true;
      arm();
    },
    close(): void {
      stopped = true;
      cancel();
    },
    /**
     * For trying routines (`kill -USR2`, main.ts): active agents' scheduled routines are due now, so the
     * scheduler runs each as its schedule would, and moves it on to its next time after now.
     */
    dueNow(): void {
      if (draining) return;
      store.transaction(() => store.dueNow(clock.now()));
      due();
    },
    turnEnded,
    requireRoutine,
    notify,
    /** The agent's connection signed in again: its routines run the times held for it. */
    signedIn(agentId: string): void {
      for (const routine of list(agentId)) resumeHeld(routine);
    },
    list,
    /** A page of the routine's history: `ROUTINE_RUNS_PAGE` runs after `before`. */
    runs: (routineId: string, before?: string) => {
      requireRoutine(routineId);
      return store.runs(routineId, ROUTINE_RUNS_PAGE, before);
    },
    /**
     * Restoring an agent records the times missed while it was archived. A failed archive
     * leaves those times due as usual. Both need the timer set again because the scheduler
     * can see no work while the host waits for background tasks to stop.
     */
    restored(agentId: string, after: "archive" | "failedArchive"): void {
      const now = clock.now();
      // Else a time held for a sign-in before the archive, still the newest line, runs as on
      // Reconnect.
      for (const routine of store.routines(agentId))
        if (
          after === "archive" &&
          routine.nextRunAt !== null &&
          routine.nextRunAt <= now
        )
          missedUntil(routine, now, MISSED_LINES, "archived");
        else resumeHeld(routine);
      arm();
    },
    /** Pause or Resume: a resumed routine waits for its next time, as a new one does. */
    pause(routineId: string, paused: boolean): Routine {
      const routine = requireRoutine(routineId);
      const changed = paused
        ? { ...routine, paused, nextRunAt: null }
        : resumed(routine, clock.now());
      store.transaction(() => store.saveRoutine(changed));
      arm();
      notify(routineId);
      return requireRoutine(routineId);
    },
    /**
     * The routine's next three times, for the agent to check against the member's words: from its
     * next time, or while it has none, such as while paused, from now, as it would run once
     * resumed; why not when its schedule does not read.
     */
    upcoming(routine: Routine): number[] | string {
      try {
        return nextTimes(
          routine.schedule,
          routine.timeZone,
          routine.nextRunAt === null ? clock.now() : routine.nextRunAt - 1,
          3,
        );
      } catch (error) {
        return errorText(error);
      }
    },
    /** Test and Run now: a real run now, as Grok Bot's, one at a time. */
    runNow(routineId: string, missedRunId?: string): RoutineRun {
      const routine = requireRoutine(routineId);
      const missed = runNowMissed(store, routineId, missedRunId);
      return run(
        routine,
        clock.now(),
        missed === undefined ? "test" : "runNow",
        undefined,
        missed,
      );
    },
    /** Delete; refused while a run runs, whose line the run's end still writes. */
    remove(routineId: string): Routine {
      if (store.routineRunning(routineId))
        throw new RequestError("thread_busy", STILL_RUNNING);
      return remove(routineId);
    },
    /**
     * Creates or changes the agent's routine (`save_routine`), with its thread on its own line in
     * the agent's chat; an error the agent can fix comes back as a string. A new or changed routine
     * runs in the host's time zone now and waits for its next time (Grok Bot's rule).
     */
    save(agentId: string, input: RoutineInput): Routine | string {
      const routine = savedRoutine(
        store,
        agentId,
        input,
        timeZone,
        clock.now(),
      );
      if (typeof routine === "string") return routine;
      const before = store.routine(routine.id)?.name;
      store.transaction(() => {
        store.saveRoutine(routine);
        routineThread(routine, before !== routine.name);
      });
      arm();
      notify(routine.id);
      return requireRoutine(routine.id);
    },
    /**
     * `delete_routine`: the agent's own routine deleted; undefined when it has none with that ID,
     * or why not.
     */
    removeOwned(
      agentId: string,
      routineId: string,
    ): Routine | string | undefined {
      if (store.routine(routineId)?.agentId !== agentId) return undefined;
      if (store.routineRunning(routineId)) return STILL_RUNNING;
      return remove(routineId);
    },
  };
}

export type Routines = ReturnType<typeof routineLife>;

/**
 * How clients see a routine: marked while an hourly cap refuses its runs, while its runs fail in a
 * row, once a schedule that runs once has run, and while a card waits in its thread, and told each
 * time it changes, its missed times' lines included (`missedUntil`).
 */
function routineView({
  store,
  clock,
  caps,
  notifyAll,
}: {
  store: Store;
  clock: Clock;
  caps: RoutineCaps;
  notifyAll: (notification: RunnerNotification) => void;
}) {
  /** Why the routine cannot start a run now, past an hourly cap; null while it can. */
  function capOf(routineId: string, now = clock.now()): string | null {
    if (
      store.startsSince(routineId, now - HOUR_MS, caps.perRoutine) >=
      caps.perRoutine
    )
      return `Not run: this routine reached its limit of ${caps.perRoutine} runs an hour`;
    if (store.startsSince(null, now - HOUR_MS, caps.all) >= caps.all)
      return `Not run: the routines reached their limit of ${caps.all} runs an hour together`;
    return null;
  }

  /**
   * The routine as clients get it, marked while an hourly cap refuses its runs, with its failures
   * in a row, once it has run its one time, and while a card in its thread holds it.
   */
  function routineOf(routineId: string): Routine | undefined {
    const routine = store.routine(routineId);
    if (routine === undefined) return undefined;
    const failing = store.failuresInRow(routineId);
    return {
      ...routine,
      ...(capOf(routineId) !== null && { capped: true as const }),
      ...(failing > 0 && { failing }),
      ...(!routine.paused &&
        routine.nextRunAt === null &&
        routine.lastRun?.status !== "running" &&
        runsOnce(routine.schedule) && { finished: true as const }),
      ...(store.routineWaiting(routineId) && { waiting: true as const }),
    };
  }

  /** The routine `routineId`, or `not_found`. */
  function requireRoutine(routineId: string): Routine {
    const routine = routineOf(routineId);
    if (routine === undefined)
      throw new RequestError("not_found", "That routine no longer exists.");
    return routine;
  }

  /** Tells every client the routine changed, with `runs` when they are what changed. */
  function notify(routineId: string, ...runs: RoutineRun[]): void {
    const routine = routineOf(routineId);
    if (routine === undefined) return;
    if (runs.length === 0)
      notifyAll({ method: "routine/updated", params: { routine } });
    for (const run of runs)
      notifyAll({ method: "routine/updated", params: { routine, run } });
  }

  /**
   * Records every time from the routine's next one up to `now` as missed, for why (`missed`), and
   * moves it past `now`, in one transaction, in at most `room` lines: a line each for the newest,
   * and when there were more, one line before them that stands for the older ones.
   */
  function missedUntil(
    routine: Routine,
    now: number,
    room = MISSED_LINES,
    missed: NonNullable<RoutineRun["missed"]> = "off",
  ): void {
    const lines = missedLines(routine, now, room, missed);
    store.transaction(() => {
      for (const line of lines) store.saveRun(line);
      store.saveRoutine(movedPast(routine, now));
    });
    notify(routine.id, ...lines);
  }

  return { capOf, routineOf, requireRoutine, notify, missedUntil };
}

/**
 * How a routine's runs end: one that could not start, recorded failed, and one whose turn ended,
 * its line taking the turn's outcome and its quote sent to the chat when it has words for the
 * member. `timedOut` holds the runs the scheduler stopped at their hour; `resumeHeld` runs a time
 * the routine held for a sign-in once nothing holds it.
 */
function runOutcomes({
  store,
  postRun,
  timedOut,
  view: { notify },
  dropThreads,
  resumeHeld,
}: {
  store: Store;
  postRun: PostRun;
  timedOut: Set<string>;
  view: ReturnType<typeof routineView>;
  dropThreads: (threadIds: string[]) => void;
  resumeHeld: (routineId: string) => void;
}) {
  /**
   * A run that did not start, with why, recorded failed with `moved`, the routine past this time,
   * in one transaction: a failure like any run's, one line and one Activity row.
   */
  function refused(
    routine: Routine,
    at: number,
    reason: string,
    {
      manual,
      capped = false,
      moved,
    }: {
      manual?: RoutineRun["manual"];
      capped?: boolean;
      moved?: Routine;
    } = {},
  ): RoutineRun {
    const failed: RoutineRun = {
      id: randomUUID(),
      routineId: routine.id,
      at,
      ...(manual !== undefined && { manual }),
      status: "failed",
      ...(capped && { capped: true }),
      result: lastMessage("agent", reason)?.text ?? null,
      threadId: null,
      turnId: null,
      message: null,
    };
    store.transaction(() => {
      store.saveRun(failed);
      if (moved !== undefined) store.saveRoutine(moved);
    });
    notify(routine.id, failed);
    return failed;
  }

  /**
   * After a turn of a routine's thread ended: a run's own turn gives the run how it ended, its line
   * takes it, and it sends its quote when it has words for the member (`postsNow`). Every other
   * turn of the thread, the member's and the wakes a card's answer or a task's end starts, is a
   * turn of the thread like any and changes no run; a card open in the thread holds the routine
   * (`Store.routineWaiting`).
   */
  function turnEnded(threadId: string, turnId: string): void {
    const thread = store.thread(threadId);
    const turn = store.turnHeader(turnId)?.turn as EndedTurn | undefined;
    const run = store.runOfTurn(turnId);
    if (thread?.routineId === undefined || turn === undefined) return;
    // The routine was deleted while this turn ran. Only its own thread goes with it.
    // Threads of individual runs kept through an update stay with their original messages.
    if (store.routine(thread.routineId) === undefined) {
      const { parent } = thread;
      if (
        parent !== null &&
        store.message(parent.threadId, parent.itemId)?.item.type === "routine"
      )
        dropThreads([threadId]);
      return;
    }
    // Any other turn may have opened or settled a card, which holds the routine: clients hear it,
    // and a time held for a sign-in runs once nothing holds it.
    if (run?.status !== "running") {
      notify(thread.routineId);
      resumeHeld(thread.routineId);
      return;
    }
    timedOut.delete(run.id);
    const outcome = outcomeOf(
      turn,
      store.finalReply(turn.id),
      thread.openCards,
    );
    const saved = store.transaction((): RoutineRun => {
      const message = postsNow(outcome) ? postFor(run, thread, turnId) : null;
      const next: RoutineRun = { ...run, ...outcome, message };
      store.saveRun(next);
      if (message !== null) store.saveShown(run.routineId, next);
      return next;
    });
    notify(saved.routineId, saved);
    resumeHeld(saved.routineId);
  }

  /**
   * Whether a run sends its quote now that it ended: only words the agent wrote for the member,
   * never a failure, which is an Activity row and the routine's failing on the Routines tab, a quiet
   * run, which stays in the routine's thread, or a run with no reply, whose card waits in the
   * thread. What reaches the chat is the agent's call, with the routine's report setting in its
   * text (`routineLead` in chat-request.ts).
   */
  function postsNow(state: RunState): boolean {
    return (
      state.status !== "failed" && state.quiet !== true && state.result !== null
    );
  }

  /** The run's quote: its turn `turnId`, copied to its agent's chat under the routine's name now. */
  function postFor(
    run: RoutineRun,
    thread: Thread,
    turnId: string,
  ): MessageRef | null {
    return postRun(
      {
        id: run.routineId,
        runId: run.id,
        name: store.routine(run.routineId)?.name ?? thread.title,
        threadId: thread.id,
        turnId,
        ...(run.manual !== undefined && { manual: run.manual }),
      },
      thread.agentId,
      turnId,
    );
  }

  /**
   * Ends each run a host before this one left running: its turn ended, but the process stopped
   * before the run took its result, or the turn is gone.
   */
  function reconcile(): void {
    for (const { run: left, turnId } of store.runningRuns()) {
      const header = turnId === null ? undefined : store.turnHeader(turnId);
      if (header !== undefined && left.threadId !== null && turnId !== null) {
        if (header.turn.status !== "inProgress")
          turnEnded(left.threadId, turnId);
        continue;
      }
      const lost: RoutineRun = {
        ...left,
        status: "failed",
        result: null,
        end: "hostStopped",
      };
      store.transaction(() => store.saveRun(lost));
      notify(left.routineId, lost);
    }
  }

  return { refused, turnEnded, reconcile };
}

/** The routine moved to its next time after `after`, in its own time zone. */
const movedPast = (routine: Routine, after: number): Routine => ({
  ...routine,
  nextRunAt: nextTime(routine.schedule, routine.timeZone, after),
});

/** Resume from now, refusing a stored schedule that a newer croner can no longer read. */
function resumed(routine: Routine, now: number): Routine {
  try {
    return movedPast({ ...routine, paused: false }, now);
  } catch {
    throw new RequestError("invalid_params", UNREADABLE);
  }
}

/** A line of the routine's history for its time `at` missed, standing for those up to `until`. */
const missedRun = (
  routine: Routine,
  at: number,
  missed: NonNullable<RoutineRun["missed"]> = "off",
  until?: number,
): RoutineRun => ({
  id: randomUUID(),
  routineId: routine.id,
  at,
  ...(until !== undefined && { until }),
  status: "missed",
  missed,
  result: null,
  threadId: null,
  turnId: null,
  message: null,
});

/**
 * What holds the routine's run now, which misses its time: its run before, or another turn of its
 * thread, still going (`busy`); a card waiting for the member's answer in its thread (`waiting`),
 * so a second run does not ask the same question again; or a connection of its agent that needs the
 * member to sign in again (`signIn`); its agent archived (`archived`); null when nothing does.
 */
function holdOf(
  store: Store,
  routine: Routine,
): "busy" | "waiting" | "signIn" | "archived" | null {
  const agent = store.agent(routine.agentId);
  if (agent?.archived) return "archived";
  const thread =
    routine.threadId === null ? undefined : store.thread(routine.threadId);
  if (store.routineRunning(routine.id) || thread?.activeTurnId != null)
    return "busy";
  if (store.routineWaiting(routine.id)) return "waiting";
  return (agent?.signIns ?? 0) > 0 ? "signIn" : null;
}

/**
 * The lines of every time from the routine's next one up to `now`, missed for why (`missed`), in at
 * most `room` lines: a line each for the newest, and when there were more, one line before them
 * that stands for the older ones.
 */
function missedLines(
  routine: Routine,
  now: number,
  room: number,
  missed: NonNullable<RoutineRun["missed"]>,
): RoutineRun[] {
  const from = routine.nextRunAt ?? now;
  const times = scheduleOf(routine.schedule, routine.timeZone);
  const newest = times
    .previousRuns(room, new Date(now + 1))
    .map((time) => time.getTime())
    .filter((time) => time >= from)
    .reverse();
  const oldest = newest[0] ?? from;
  const before = times.previousRuns(1, new Date(oldest))[0]?.getTime();
  if (before !== undefined && before >= from)
    return [
      missedRun(routine, from, missed, oldest),
      ...newest.slice(1).map((at) => missedRun(routine, at, missed)),
    ];
  return newest.length === 0
    ? [missedRun(routine, from, missed)]
    : newest.map((at) => missedRun(routine, at, missed));
}

/**
 * The missed time a Run now runs (`missedRunId`), or none for a Test; throws when the routine
 * cannot run now: that time is no longer one to run, or a run of it still goes or waits on a card.
 */
function runNowMissed(
  store: Store,
  routineId: string,
  missedRunId: string | undefined,
): RoutineRun | undefined {
  const missed =
    missedRunId === undefined ? undefined : store.runById(missedRunId);
  if (
    missedRunId !== undefined &&
    (missed?.routineId !== routineId ||
      missed.status !== "missed" ||
      missed.rerun !== undefined)
  )
    throw new RequestError(
      "not_found",
      "That time is no longer one to run now.",
    );
  if (store.routineRunning(routineId))
    throw new RequestError(
      "thread_busy",
      "A run of this routine is still going. Wait for it to finish, then try again.",
    );
  if (store.routineWaiting(routineId))
    throw new RequestError("thread_busy", STILL_WAITING);
  return missed;
}

/**
 * The agent's routine as `save_routine` saves it, new or changed, in the time zone `timeZone` and
 * waiting for its next time after `now`; an error the agent can fix as a string.
 */
function savedRoutine(
  store: Store,
  agentId: string,
  input: RoutineInput,
  timeZone: string,
  now: number,
): Routine | string {
  const before = input.id === undefined ? undefined : store.routine(input.id);
  if (input.id !== undefined && before?.agentId !== agentId)
    return "You have no routine with that ID; list_routines lists yours.";
  const fields = {
    name: input.name.trim(),
    instruction: input.instruction.trim(),
    when: input.when.trim(),
    schedule: input.schedule.trim().replace(/\s+/g, " "),
    report: input.report,
  };
  const others = store
    .routines(agentId)
    .filter((other) => other.id !== input.id);
  const problem = problemOf(
    fields,
    others,
    before === undefined,
    timeZone,
    now,
  );
  if (problem !== null) return problem;
  const paused = before?.paused ?? false;
  const routine: Routine = {
    id: before?.id ?? randomUUID(),
    agentId,
    threadId: before?.threadId ?? null,
    selection: before?.selection,
    ...fields,
    timeZone,
    paused,
    createdAt: before?.createdAt ?? now,
    nextRunAt: paused ? null : nextTime(fields.schedule, timeZone, now),
    lastRun: null,
  };
  return routine;
}

/**
 * Why the routine `fields` cannot be saved beside the agent's `others`, for the model to fix; null
 * when it can.
 */
function problemOf(
  fields: Omit<RoutineInput, "id">,
  others: Routine[],
  isNew: boolean,
  timeZone: string,
  now: number,
): string | null {
  if (fields.name === "" || fields.instruction === "" || fields.when === "")
    return "The name, the instruction and when it runs must not be empty.";
  if (others.some((other) => other.name === fields.name))
    return "You already have a routine with that name. Give this one another name, or change that one with its ID.";
  if (isNew && others.length >= MAX_ROUTINES)
    return `You have ${MAX_ROUTINES} routines, the most you can have. Delete one you no longer need first.`;
  return checkSchedule(fields.schedule, timeZone, now);
}

/**
 * How a run's turn ended, from the turn itself, as codes the app words: failed when the turn
 * failed, was stopped or ended before the model finished (`endedEarly`), or when the agent's reply
 * starts with `FAILED_RUN`; otherwise completed, with the first line of its reply as its result,
 * `quiet` when the agent marked it as needing nobody or replied nothing on purpose, `asked` when it
 * left a card open, and `noReply` when it ended without a reply otherwise.
 */
function outcomeOf(
  turn: EndedTurn,
  reply: string | undefined,
  openCards: number,
): RunState {
  const early = endedEarly(turn);
  if (early !== undefined) return { status: "failed", ...early };

  const result = reply === undefined ? null : resultOf(reply);
  if (turn.status === "completed" && turn.runFailed)
    return {
      status: "failed",
      result,
      ...(result === null && { end: "noReply" as const }),
    };
  const quiet =
    turn.status === "completed" &&
    (turn.quiet === true || turn.silent === true);
  // A card left open is the run's request to the member, which it asked whether or not it also
  // marked its reply quiet: a fact of how it ended.
  const asked = openCards > 0;
  return {
    status: "completed",
    result,
    ...(quiet && { quiet: true as const }),
    ...(asked && { asked: true as const }),
    ...(reply === undefined && !quiet && !asked && { end: "noReply" as const }),
  };
}

/** How a turn that did not finish ended: its error's first line, or why it stopped. */
function endedEarly(
  turn: EndedTurn,
): Pick<RoutineRun, "result" | "end"> | undefined {
  if (turn.status === "failed") return { result: resultOf(turn.error.message) };
  if (turn.status === "interrupted")
    return {
      result: null,
      end:
        turn.reason === "user_cancelled"
          ? "stopped"
          : turn.reason === "time_limit"
            ? "timeLimit"
            : "hostStopped",
    };
  if (turn.incomplete !== undefined)
    return {
      result: null,
      end:
        turn.incomplete.reason === "step_limit" ? "stepLimit" : "outputLimit",
    };
  return undefined;
}
