// A routine's schedule read with croner: its next time, and its next few for the agent to check
// (routines.ts).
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
