// A routine's schedule read with croner: its next times and, for storage step 53, a next time saved
// under croner's earlier daylight-saving rule chosen again. Apart from routines.ts, which the store
// would otherwise import back, as the store's own function for that step needs it.
import { Cron } from "croner";

// A list or range of hours counts as fixed times, not an interval, so a time an autumn change
// repeats runs once and one a spring change skips runs after the gap, as a single time does.
export const cronOf = (schedule: string, timeZone: string) =>
  new Cron(schedule, {
    mode: "5-part",
    timezone: timeZone,
    fixedTimeRule: "no-wildcard",
  });

/**
 * The schedule's next time after `after` in `timeZone`; null when it has none. A time a spring
 * change skips runs at the first minute after the gap, and one an autumn change repeats runs once,
 * at its first instance, also within a list or range of hours (croner's rule, with
 * `fixedTimeRule: "no-wildcard"`).
 */
export function nextTime(
  schedule: string,
  timeZone: string,
  after: number,
): number | null {
  return cronOf(schedule, timeZone).nextRun(new Date(after))?.getTime() ?? null;
}

/**
 * A next time saved before lists and ranges of hours counted as fixed times, chosen again at `now`
 * (storage step 53): when still ahead, the first time after `now`, which is after the routine's
 * last save or resume; one already passed stays, as the start's rule takes it. Unchanged when the
 * schedule does not read: the scheduler fails that routine, saying so.
 */
export function reconciledNext(
  schedule: string,
  timeZone: string,
  nextAt: number,
  now: number,
): number | null {
  if (nextAt <= now) return nextAt;
  try {
    return nextTime(schedule, timeZone, now);
  } catch {
    return nextAt;
  }
}

/** The schedule's next `count` times after `after` in `timeZone`, for the agent to check. */
export function nextTimes(
  schedule: string,
  timeZone: string,
  after: number,
  count: number,
): number[] {
  return cronOf(schedule, timeZone)
    .nextRuns(count, new Date(after))
    .map((time) => time.getTime());
}
