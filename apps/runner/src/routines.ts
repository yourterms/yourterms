// Routines, as Grok Bot's: an instruction the agent runs on a schedule. The agent saves one with
// its tools, in any turn, since approvals and the hourly caps, not who started the turn, keep a
// routine safe; each run posts one summary message to the agent's chat, so the chat stays a list of
// results, and works in a thread on it (`startRun`, turns.ts). The scheduler keeps one timer, set
// for the soonest next run of all routines (`routines_due`), so its work does not grow with the
// routines or their history. A time the host was off at, or that came while the routine's run
// before was still going, is missed and not run late, so the member decides whether it is still
// worth running; past the hourly caps a run fails and is not retried. Each time's line in the
// history is written in the transaction that moves the routine past it.

import { randomUUID } from "node:crypto";
import {
  type EndedTurn,
  type Item,
  MAX_ROUTINE_RUNS,
  MAX_ROUTINES,
  type MessageRef,
  plainText,
  type Routine,
  type RoutineRun,
  type RunnerNotification,
  type Thread,
} from "@yourterms/protocol";
import { config } from "./config.ts";
import { errorText, RequestError } from "./request-error.ts";
import type { Clock } from "./runner.ts";
import { cronOf, nextTime, nextTimes } from "./schedule.ts";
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
  "A run of this routine waits for your answer to its card. Answer or close the card, then try again.";
/**
 * The longest the scheduler's timer is set for; it then looks again. A minute, as croner's own
 * timer re-checks every 30 seconds: Node's timers on Linux do not count time the host was
 * suspended, so a longer one would wake that much later after a sleep.
 */
const MAX_TIMER_MS = 60_000;
/** The longest a run goes on before the scheduler stops it, as OpenClaw's watchdog does. */
export const RUN_LIMIT_MS = 60 * 60_000;
/** Why a run the scheduler stopped at its limit failed. */
const TIMED_OUT = "Stopped after an hour, the most a run may take.";
/** Why a run whose host stopped before it ended failed. */
const HOST_STOPPED = "The host stopped before the run finished.";
/** A run's result while a card it left open waits for the member. */
const WAITING = "Waiting for your answer.";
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
 * What a routine's run needs from the runner (`routineRuns` in turns.ts): its message in the chat and its thread,
 * started in one transaction with `commit`'s writes.
 */
export type StartRun = (
  routine: Routine,
  run: Pick<RoutineRun, "id" | "routineId" | "at" | "manual">,
  commit: () => void,
) => RoutineRun;

/**
 * Posts a run's summary `text` as the routine's message in the agent `agentId`'s chat, a new one:
 * why a run did not start, or what a quiet run's thread (`routine.threadId`) now needs; null where
 * it cannot post, such as an archived agent's chat. Call inside a transaction.
 */
export type PostSummary = (
  routine: NonNullable<Extract<Item, { type: "agentMessage" }>["routine"]>,
  agentId: string,
  text: string,
) => MessageRef | null;

/**
 * Why the cron expression `schedule` cannot be a routine's, for the agent to fix; null when it can:
 * five fields, a next time, and at least `MIN_GAP_MS` between its runs.
 */
export function checkSchedule(
  schedule: string,
  timeZone: string,
  now: number,
): string | null {
  const notCron =
    "The schedule is not a cron expression of five fields (minute, hour, day of the month, month, day of the week)";
  if (!FIVE_FIELDS.test(schedule)) return `${notCron}.`;
  let times: number[];
  try {
    times = nextTimes(schedule, timeZone, now, GAP_CHECKS);
  } catch {
    return badField(schedule, timeZone, now) ?? `${notCron}.`;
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
  postSummary,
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
  postSummary: PostSummary;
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
  const { capOf, routineOf, notify } = view;
  const { refused, turnEnded, reconcile } = runOutcomes({
    store,
    postSummary,
    notifyAll,
    timedOut,
    view,
  });

  /**
   * When each run going on reaches its hour, counted from its first turn's start; none for one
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
    cancelTimer = null;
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

  /**
   * Takes the routine's time (`take`), or records it failed (`broken`); false when neither could
   * be stored, which leaves the routine due.
   */
  /** Takes each routine whose time came, except those held back until later. */
  function takeDue(now: number): void {
    const waiting = [...held].flatMap(([id, at]) => (at > now ? [id] : []));
    for (const routine of store.dueRoutines(now, DUE_BATCH, waiting))
      if (settle(routine, now)) held.delete(routine.id);
      else held.set(routine.id, now + MAX_TIMER_MS);
  }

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
    const newest = cronOf(routine.schedule, routine.timeZone)
      .previousRuns(1, new Date(now + 1))[0]
      ?.getTime();
    const at = routine.nextRunAt ?? now;
    if (newest === undefined || newest < at || startedAt - newest > GRACE_MS)
      missedUntil(routine, now);
    else {
      // The run's line takes one of the history's lines, so the line for the older times stays.
      if (newest > at) missedUntil(routine, newest - 1, MAX_ROUTINE_RUNS - 1);
      begin({ ...routine, nextRunAt: newest }, newest);
    }
  }

  /**
   * Starts the routine's run for its time `at`, or records the time missed while its run before
   * still runs, or waits on a card the member has not answered, which holds it so a second run
   * does not ask the same question again.
   */
  function begin(routine: Routine, at: number): void {
    const busy = store.routineRunning(routine.id)
      ? "busy"
      : store.routineWaiting(routine.id)
        ? "waiting"
        : null;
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
   * next time until it is saved again, so it fails once, not at every pass, and says so in a line
   * of its own, even after other failures, as only the agent can repair it.
   */
  function broken(routine: Routine, error: unknown): void {
    const now = clock.now();
    let next: number | null = null;
    let reason = `Not run: ${errorText(error)}`;
    let unreadable = false;
    try {
      next = nextTime(routine.schedule, routine.timeZone, now);
    } catch (refusal) {
      unreadable = true;
      reason = `Not run: its schedule ${JSON.stringify(routine.schedule)} no longer reads (${errorText(refusal)}). Ask the agent to set it again.`;
    }
    refused(routine, routine.nextRunAt ?? now, reason, {
      moved: { ...routine, nextRunAt: next },
      ownLine: unreadable,
    });
  }

  /**
   * Records every time from the routine's next one up to `now` as missed and moves it past `now`,
   * in one transaction, in at most `room` lines: a line each for the newest, and when there were
   * more, one line before them that stands for the older ones.
   */
  function missedUntil(
    routine: Routine,
    now: number,
    room = MAX_ROUTINE_RUNS,
  ): void {
    const from = routine.nextRunAt ?? now;
    const cron = cronOf(routine.schedule, routine.timeZone);
    const newest = cron
      .previousRuns(room, new Date(now + 1))
      .map((time) => time.getTime())
      .filter((time) => time >= from)
      .reverse();
    const oldest = newest[0] ?? from;
    const before = cron.previousRuns(1, new Date(oldest))[0]?.getTime();
    const lines =
      before !== undefined && before >= from
        ? [
            missedRun(routine, from, "off", oldest),
            ...newest.slice(1).map((at) => missedRun(routine, at)),
          ]
        : newest.length === 0
          ? [missedRun(routine, from)]
          : newest.map((at) => missedRun(routine, at));
    store.transaction(() => {
      for (const line of lines) store.saveRun(line);
      store.saveRoutine(movedPast(routine, now));
    });
    notify(routine.id, ...lines);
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
        () => {
          store.recordStart(routine.id, now, now - HOUR_MS);
          if (moved !== undefined) store.saveRoutine(moved);
          // A missed time run with Run now names its run, and is not run again from its line.
          if (missed !== undefined)
            store.saveRun({ ...missed, rerun: begun.id });
        },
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
      // Test and Run now tell the member at once; a scheduled run says so in the chat.
      if (manual !== undefined || !(error instanceof RequestError)) throw error;
      return refused(routine, at, error.message, { moved });
    }
  }

  /** The routine `routineId`, or `not_found`. */
  function requireRoutine(routineId: string): Routine {
    const routine = routineOf(routineId);
    if (routine === undefined)
      throw new RequestError("not_found", "That routine no longer exists.");
    return routine;
  }

  /**
   * The routine resumed, moved to its next time from now; refused, saying how to repair it, when its
   * stored schedule no longer reads, such as after a croner update.
   */
  function resumed(routine: Routine): Routine {
    try {
      return movedPast(routine, clock.now());
    } catch {
      throw new RequestError("invalid_params", UNREADABLE);
    }
  }

  /** The agent's routines as clients get them (`routineOf`). */
  const list = (agentId: string): Routine[] =>
    store.routines(agentId).map((routine) => routineOf(routine.id) ?? routine);

  /** Deletes the routine and its history, and tells every client. */
  function remove(routineId: string): Routine {
    const routine = requireRoutine(routineId);
    store.transaction(() => store.deleteRoutine(routineId));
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
    turnEnded,
    list,
    runs: (routineId: string) => {
      requireRoutine(routineId);
      return store.runs(routineId);
    },
    /** Pause or Resume: a resumed routine waits for its next time, as a new one does. */
    pause(routineId: string, paused: boolean): Routine {
      const routine = requireRoutine(routineId);
      const changed = paused
        ? { ...routine, paused, nextRunAt: null }
        : resumed({ ...routine, paused });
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
    /** Test and Run now: a real run now, as Grok Bot's, one at a time, always shown in the chat. */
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
    /** Delete; refused while a run runs, whose message the run's end still writes. */
    remove(routineId: string): Routine {
      if (store.routineRunning(routineId))
        throw new RequestError("thread_busy", STILL_RUNNING);
      return remove(routineId);
    },
    /**
     * Creates or changes the agent's routine (`save_routine`); an error the agent can fix comes
     * back as a string. A new or changed routine runs in the host's time zone now and waits for its
     * next time (Grok Bot's rule).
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
      store.transaction(() => store.saveRoutine(routine));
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
 * How clients see a routine: marked while an hourly cap refuses its runs or a run of it waits on a
 * card, and told each time it changes.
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
   * The routine as clients get it, marked while an hourly cap refuses its runs and while a run of
   * it waits on a card, which holds it.
   */
  function routineOf(routineId: string): Routine | undefined {
    const routine = store.routine(routineId);
    return (
      routine && {
        ...routine,
        ...(capOf(routineId) !== null && { capped: true as const }),
        ...(store.routineWaiting(routineId) && { waiting: true as const }),
      }
    );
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

  return { capOf, routineOf, notify };
}

/**
 * How a routine's runs end: one that could not start, recorded failed, and one whose turn ended,
 * its line and its summary message taking the turn's outcome. `timedOut` holds the runs the
 * scheduler stopped at their hour.
 */
function runOutcomes({
  store,
  postSummary,
  notifyAll,
  timedOut,
  view: { routineOf, notify },
}: {
  store: Store;
  postSummary: PostSummary;
  notifyAll: (notification: RunnerNotification) => void;
  timedOut: Set<string>;
  view: ReturnType<typeof routineView>;
}) {
  /**
   * A run that did not start, with why, recorded failed with `moved`, the routine past this time,
   * in one transaction. A scheduled one while the routine's failures run in a row (`Store.streak`; missed
   * times, failed Tests and Run nows and the history's limit end none) folds into the line that began them (`until`) and posts nothing, unless it needs a line of its
   * own (`ownLine`), so repeated refusals neither flood the chat nor push runs out of the history;
   * otherwise it is posted as the routine's message in its chat.
   */
  function refused(
    routine: Routine,
    at: number,
    reason: string,
    {
      manual,
      capped = false,
      moved,
      ownLine = false,
    }: {
      manual?: RoutineRun["manual"];
      capped?: boolean;
      moved?: Routine;
      ownLine?: boolean;
    } = {},
  ): RoutineRun {
    const result = lastMessage("agent", reason)?.text ?? null;
    const last =
      manual === undefined && !ownLine
        ? (store.streak(routine.id) ?? null)
        : null;
    const id = randomUUID();
    const run = store.transaction((): RoutineRun => {
      const failed: RoutineRun =
        last !== null
          ? { ...last, until: at }
          : {
              id,
              routineId: routine.id,
              at,
              ...(manual !== undefined && { manual }),
              status: "failed",
              ...(capped && { capped: true }),
              result,
              threadId: null,
              message: postSummary(
                {
                  id: routine.id,
                  runId: id,
                  name: routine.name,
                  ...(manual !== undefined && { manual }),
                },
                routine.agentId,
                reason,
              ),
            };
      store.saveRun(failed);
      if (last === null && failed.message !== null)
        store.saveShown(routine.id, at, failed.result ?? "");
      if (moved !== undefined) store.saveRoutine(moved);
      return failed;
    });
    notify(routine.id, run);
    return run;
  }

  /**
   * After a turn of a routine's run thread ended: its first turn ends the run, whose result is how
   * the turn ended and its summary message takes it; a quiet run, which has no summary, posts one
   * the first time it needs the member, at its first turn's end or any later one, saying what does.
   */
  function turnEnded(threadId: string, turnId: string): void {
    const thread = store.thread(threadId);
    const turn = store.turnHeader(turnId)?.turn as EndedTurn | undefined;
    const ofRun = store.runThread(threadId);
    if (thread === undefined || turn === undefined || ofRun === undefined)
      return;
    const first = runStartedBy(threadId, turnId);
    const outcome = endOf(first, turn, thread);
    if (folded(thread, first, outcome)) return;
    // The run's line and message follow its first turn, and later turns while a card it left
    // open waits; a quiet run posts a message the first time it needs the member.
    const follows = first !== undefined || ofRun.waiting;
    const posts =
      thread.quiet === true && ofRun.summaryId === null
        ? attentionOf(first !== undefined, outcome, thread)
        : null;
    if (!follows && posts === null) return;
    const ended = store.transaction(() => {
      const posted = posts === null ? null : postAttention(thread, posts);
      if (posted !== null && thread.run !== undefined)
        store.saveShown(thread.run.routineId, thread.run.at, posts ?? "");
      store.saveRunState(
        threadId,
        posted?.itemId ?? null,
        thread.openCards > 0,
      );
      return follows
        ? follow(thread, first ?? store.runById(ofRun.runId), outcome, posted)
        : undefined;
    });
    if (ended !== undefined) notify(ended.routineId, ended);
  }

  /** How the turn ended, for the run it started. */
  function endOf(
    run: RoutineRun | undefined,
    turn: EndedTurn,
    thread: Thread,
  ): ReturnType<typeof outcomeOf> {
    if (run !== undefined) timedOut.delete(run.id);
    return outcomeOf(turn, store.lastReply(turn.id), thread.openCards);
  }

  /**
   * A quiet scheduled run that failed while the routine's failures run in a row (`Store.streak`) posts
   * nothing, as the failure that began them already told the member: its line folds into that
   * one's, which runs `until` its time. True when it did.
   */
  function folded(
    thread: Thread,
    run: RoutineRun | undefined,
    outcome: ReturnType<typeof outcomeOf>,
  ): boolean {
    if (
      run === undefined ||
      thread.quiet !== true ||
      outcome.status !== "failed" ||
      run.manual !== undefined
    )
      return false;
    const last = store.streak(run.routineId) ?? null;
    if (last === null) return false;
    const line = { ...last, until: run.at };
    store.transaction(() => {
      store.saveRun(line);
      store.deleteRun(run.id);
    });
    const routine = routineOf(run.routineId);
    if (routine !== undefined)
      notifyAll({
        method: "routine/updated",
        params: { routine, run: line, dropped: run.id },
      });
    return true;
  }

  /**
   * The run's message in the chat and its line take the outcome of the turn they follow, unless a
   * message was just posted with it.
   */
  function follow(
    thread: Thread,
    known: RoutineRun | undefined,
    outcome: ReturnType<typeof outcomeOf>,
    posted: MessageRef | null,
  ): RoutineRun | undefined {
    const summary =
      thread.parent ??
      summaryOf(thread, store.runThread(thread.id)?.summaryId ?? undefined);
    if (summary !== undefined && posted === null) {
      summarise(summary, outcome.result ?? "");
      if (thread.run !== undefined)
        store.saveShown(
          thread.run.routineId,
          thread.run.at,
          outcome.result ?? "",
        );
    }
    if (known === undefined) return undefined;
    const run: RoutineRun = {
      ...known,
      status: outcome.status,
      result: outcome.result,
      message: known.message ?? posted,
    };
    store.saveRun(run);
    return run;
  }

  /** A quiet run's summary, posted to the chat as it first needs the member, naming its thread. */
  function postAttention(thread: Thread, text: string): MessageRef | null {
    const ofRun = store.runThread(thread.id);
    if (ofRun === undefined) return null;
    return postSummary(
      {
        id: ofRun.routineId,
        runId: ofRun.runId,
        name: thread.title,
        threadId: thread.id,
        ...(thread.run?.manual !== undefined && { manual: thread.run.manual }),
      },
      thread.agentId,
      text,
    );
  }

  /** Where a quiet run's posted summary is: in its agent's chat. */
  function summaryOf(
    thread: Thread,
    itemId: string | undefined,
  ): MessageRef | undefined {
    const chatId = store.agent(thread.agentId)?.chatId;
    return itemId === undefined || chatId === undefined
      ? undefined
      : { threadId: chatId, itemId };
  }

  /** The run still running whose first turn is `turnId`, if a routine's run made the thread. */
  function runStartedBy(
    threadId: string,
    turnId: string,
  ): RoutineRun | undefined {
    const found = store.runOfThread(threadId);
    return found?.run.status === "running" && found.turnId === turnId
      ? found.run
      : undefined;
  }

  /**
   * The run's summary message takes its result; while it is the chat's last message, the chat's
   * preview says it too.
   */
  function summarise(ref: MessageRef, text: string): void {
    const found = store.message(ref.threadId, ref.itemId);
    const chat = store.thread(ref.threadId);
    if (found?.item.type !== "agentMessage" || chat === undefined) return;
    const item = { ...found.item, text };
    store.append(ref.threadId, {
      type: "item/updated",
      turnId: found.turnId,
      item,
    });
    store.indexText(ref.threadId, item.id, text);
    if (store.previewSource(ref.threadId) !== item.id) return;
    store.textsFrom({ preview: item.id });
    store.append(ref.threadId, {
      type: "thread/updated",
      thread: {
        ...chat,
        lastMessage: lastMessage(
          "agent",
          `${item.routine?.name ?? chat.title}: ${text}`,
        ),
      },
    });
  }

  /**
   * Ends each run a host before this one left running: its first turn ended, but the process
   * stopped before the run took its result, or the turn is gone.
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
        result: HOST_STOPPED,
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
  message: null,
});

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
 * What a quiet run's summary says once it needs the member, or null while it does not: at its
 * first turn's end the run's result unless it was silent with no card open; at a later turn's end
 * a failure, a card left open, or its thread's background work failing on its own.
 */
function attentionOf(
  first: boolean,
  outcome: ReturnType<typeof outcomeOf>,
  thread: Thread,
): string | null {
  if (first) return outcome.needsYou ? (outcome.result ?? "") : null;
  if (outcome.status === "failed") return outcome.result ?? "";
  if (thread.openCards > 0) return WAITING;
  if (thread.failed) return "Its background work failed.";
  return null;
}

/**
 * How a run's first turn ended, from the turn itself: failed when the turn failed, was stopped or
 * ended before the model finished (its step or output limit); otherwise completed, with the first
 * line of its reply, "Waiting for your answer." for a card it left open without one, "Nothing
 * needed your attention." only for an explicit silent turn, and "Finished without a reply." else.
 * It needs the member unless it was that silent turn with no card open.
 */
function outcomeOf(
  turn: EndedTurn,
  reply: string | undefined,
  openCards: number,
): {
  status: "completed" | "failed";
  result: string | null;
  needsYou: boolean;
} {
  const failed = (result: string | null) => ({
    status: "failed" as const,
    result,
    needsYou: true,
  });
  if (turn.status === "failed") return failed(resultOf(turn.error.message));
  if (turn.status === "interrupted")
    return failed(
      turn.reason === "user_cancelled"
        ? "Stopped."
        : turn.reason === "time_limit"
          ? TIMED_OUT
          : HOST_STOPPED,
    );
  if (turn.incomplete !== undefined)
    return failed(
      turn.incomplete.reason === "step_limit"
        ? "Stopped at the most steps a turn may take, before it finished."
        : "Cut off at the model's output limit, before it finished.",
    );
  const done = (result: string | null, needsYou = true) => ({
    status: "completed" as const,
    result,
    needsYou,
  });
  if (reply !== undefined) return done(resultOf(reply));
  if (openCards > 0) return done(WAITING);
  if (turn.silent === true)
    return done("Nothing needed your attention.", false);
  return done("Finished without a reply.");
}
