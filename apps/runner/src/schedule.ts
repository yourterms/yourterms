// A routine's schedule read with croner, or by its own rule for a date and time: its next time, and its next few for the agent to check
// (routines.ts). One field holds three forms: a cron expression of five fields, "once YYYY-MM-DD
// HH:MM", and "every N weeks from YYYY-MM-DD HH:MM", each time in the routine's own time zone.
import { Cron } from "croner";

/** A schedule's times around a moment, croner's two reads, which each form gives. */
export type Times = {
  nextRuns(count: number, after: Date): Date[];
  previousRuns(count: number, before: Date): Date[];
};

const ONCE = /^once (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/;
const WEEKS = /^every (\d{1,2}) weeks? from (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Whether the schedule runs once and then ends. */
export const runsOnce = (schedule: string) => ONCE.test(schedule);

/**
 * The schedule's times in `timeZone`, in any of its three forms; throws when it does not read,
 * also a schedule that starts as "once" or "every" without being one of those forms whole, so
 * cron never reads it.
 */
export function scheduleOf(schedule: string, timeZone: string): Times {
  const once = ONCE.exec(schedule);
  if (once !== null) {
    const at = localTime(...calendar(once[1] ?? "", once[2] ?? ""), timeZone);
    return {
      nextRuns: (count, after) =>
        count > 0 && at > after.getTime() ? [new Date(at)] : [],
      previousRuns: (count, before) =>
        count > 0 && at < before.getTime() ? [new Date(at)] : [],
    };
  }
  const weeks = WEEKS.exec(schedule);
  if (weeks !== null) {
    const every = Number(weeks[1]);
    if (every < 1 || every > 52)
      throw new Error("every N weeks takes N from 1 to 52");
    const [from, time] = calendar(weeks[2] ?? "", weeks[3] ?? "");
    return everyWeeks(every, from, time, timeZone);
  }
  if (/^(once|every)\b/.test(schedule))
    throw new Error(
      "write it as “once YYYY-MM-DD HH:MM” or “every N weeks from YYYY-MM-DD HH:MM”",
    );
  return cronOf(schedule, timeZone);
}

/**
 * The date and time as given, once they name a day of the calendar and a time of day, so that
 * 2027-02-31 or 25:00 is refused rather than moved to another day.
 */
function calendar(date: string, time: string): [string, string] {
  const [year = 0, month = 0, day = 0] = date.split("-").map(Number);
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  const real = new Date(Date.UTC(year, month - 1, day));
  if (
    real.getUTCMonth() !== month - 1 ||
    real.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59
  )
    throw new Error(`${date} ${time} is not a date and time of the calendar`);
  return [date, time];
}

/** The wall-clock time an instant shows in `timeZone`, as milliseconds of the same fields in UTC. */
function wallOf(at: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, Number(value)]),
  );
  return Date.UTC(
    parts.year ?? 0,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
  );
}

/**
 * The instant of the local date and time `date` `time` in `timeZone`, by croner's rule for a fixed
 * time: one an autumn change repeats is its first instance, and one a spring change skips is the
 * first minute after the gap (02:30 in Brussels on 28 March 2027 is 03:00).
 */
function localTime(date: string, time: string, timeZone: string): number {
  const wall = Date.parse(`${date}T${time}:00Z`);
  // The zone's offsets a day either side, so the change, if any, lies between them.
  const offsets = [wall - DAY_MS, wall + DAY_MS].map(
    (around) => wallOf(around, timeZone) - around,
  );
  const candidates = offsets.map((offset) => wall - offset);
  const shown = candidates.filter((at) => wallOf(at, timeZone) === wall);
  if (shown.length > 0) return Math.min(...shown);
  // Skipped: the first minute after the gap, between the two candidates.
  let low = Math.min(...candidates);
  let high = Math.max(...candidates);
  while (high - low > MINUTE_MS) {
    const middle = low + Math.floor((high - low) / 2 / MINUTE_MS) * MINUTE_MS;
    if (wallOf(middle, timeZone) >= wall) high = middle;
    else low = middle;
  }
  return high;
}

/**
 * Every `every` weeks from the local date and time `from`, counted from that first date, so it
 * never drifts: the k-th time is the same wall-clock time `every` × 7 × k days later.
 */
function everyWeeks(
  every: number,
  from: string,
  time: string,
  timeZone: string,
): Times {
  const [year = 0, month = 1, day = 1] = from.split("-").map(Number);
  const nth = (k: number): number => {
    const date = new Date(Date.UTC(year, month - 1, day + every * 7 * k));
    return localTime(date.toISOString().slice(0, 10), time, timeZone);
  };
  const first = nth(0);
  const period = every * 7 * DAY_MS;
  // Within a day of the count, as a daylight-saving change moves a time by an hour.
  const near = (at: number) => Math.floor((at - first) / period);
  return {
    nextRuns(count, after) {
      let k = Math.max(0, near(after.getTime()) - 1);
      while (nth(k) <= after.getTime()) k++;
      return Array.from({ length: count }, (_, n) => new Date(nth(k + n)));
    },
    previousRuns(count, before) {
      let k = near(before.getTime()) + 1;
      while (k >= 0 && nth(k) >= before.getTime()) k--;
      const times: Date[] = [];
      for (; k >= 0 && times.length < count; k--) times.push(new Date(nth(k)));
      return times;
    },
  };
}

// A list or range of hours counts as fixed times, not an interval, so a time an autumn change
// repeats runs once and one a spring change skips runs after the gap, as a single time does.
const cronOf = (schedule: string, timeZone: string) =>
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
  return (
    scheduleOf(schedule, timeZone).nextRuns(1, new Date(after))[0]?.getTime() ??
    null
  );
}

/** The schedule's next `count` times after `after` in `timeZone`, for the agent to check. */
export function nextTimes(
  schedule: string,
  timeZone: string,
  after: number,
  count: number,
): number[] {
  return scheduleOf(schedule, timeZone)
    .nextRuns(count, new Date(after))
    .map((time) => time.getTime());
}
