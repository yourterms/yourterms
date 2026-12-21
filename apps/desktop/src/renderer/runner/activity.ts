// The Activity tab's rows: the pages loaded, the rows that arrive and what the member reads. Part
// of the runner store (store.ts), which gives it the state.
import {
  type Activity,
  type ActivityRead,
  MAX_ACTIVITY_PAGE,
  PAUSE_AFTER_FAILURES,
  type Routine,
  type RunnerNotificationParams,
  type Thread,
} from "@yourterms/protocol";
import type { RunnerBridge } from "../../preload/bridge.ts";
import { failure, type MessageKey } from "../messages.ts";
import type { RunnerState } from "./store.ts";

/**
 * At most this many Activity rows stay as rows arrive: older ones go, and the cursor reaches them
 * again (the member's Show earlier activity adds a page at a time).
 */
const ACTIVITY_WINDOW = 2 * MAX_ACTIVITY_PAGE;

/** The Activity tab: the rows loaded so far, newest first, and how many are unread. */
export type ActivityState = {
  rows: Activity[];
  /** Counted by the host up to `MAX_UNREAD_ACTIVITY`. */
  unread: number;
  /** False until the first page arrives after each (re)connect. */
  loaded: boolean;
  /** The cursor of the next page; null once the last is loaded. */
  next: number | null;
  loadingMore: boolean;
  /** Why the latest page did not load. */
  error: MessageKey | null;
};

/**
 * Whether a read the host announced covers `row`: one row, every row, or a conversation's rows
 * that open in it, not a sign-in's or a run's, which open the agent's details.
 */
function isRead(row: Activity, read: ActivityRead): boolean {
  if ("id" in read) return row.id === read.id;
  return (
    row.id <= read.through &&
    (read.threadId === null ||
      (row.threadId === read.threadId && row.turnId !== null))
  );
}

function inactiveReason(
  named: NonNullable<Activity["routine"]>,
  current: Routine | undefined,
) {
  if (!current) return "deleted";
  if (named.inRow < PAUSE_AFTER_FAILURES || named.inactive === "past")
    return named.inactive;
  if ((current.failing ?? 0) < PAUSE_AFTER_FAILURES) return "past";
  if (current.paused) return "paused";
  return current.nextRunAt === null ? "ended" : undefined;
}

/**
 * The store's Activity rows, on its state: `get` reads it and `update` changes it; `seesNow` says
 * whether the member is looking at a thread as what arrives now happens.
 */
export function createActivity(
  bridge: RunnerBridge,
  get: () => RunnerState,
  update: (change: Partial<RunnerState>) => void,
  seesNow: (threadId: string) => boolean,
) {
  function setActivity(change: Partial<ActivityState>): void {
    update({ activity: { ...get().activity, ...change } });
  }

  // The Activity tab's first page replaces the rows, after each Ready; a later page joins them.
  async function loadActivity(before: number | null): Promise<void> {
    if (before !== null) setActivity({ loadingMore: true, error: null });
    const reply = await bridge.request("activity/list", {
      limit: MAX_ACTIVITY_PAGE,
      ...(before !== null && { before }),
    });
    if (reply.outcome !== "result") {
      setActivity({ loadingMore: false, error: failure(reply) });
      return;
    }
    const { activities, next, unread } = reply.result;
    const known = new Set(activities.map(({ id }) => id));
    setActivity({
      rows:
        before === null
          ? activities
          : [
              ...get().activity.rows.filter(({ id }) => !known.has(id)),
              ...activities,
            ],
      next,
      unread,
      loaded: true,
      loadingMore: false,
      error: null,
    });
  }

  // A row of a conversation the window shows (`showing`) is one the member is looking at as it
  // happens: it joins read, and the host is told of that row alone. A thread still opening counts,
  // since its snapshot will hold what the row says (a new thread's first reply can end before it
  // opens); one catching up after a lost connection does not, as the agents' unread marks (README,
  // Activity). Arrivals keep the rows within `ACTIVITY_WINDOW`; older ones stay behind the cursor.
  function onActivity({
    unread,
    added,
    changed,
    read,
  }: RunnerNotificationParams<"activity/updated">): void {
    let rows = get().activity.rows;
    if (read)
      rows = rows.map((row) =>
        !row.read && isRead(row, read) ? { ...row, read: true } : row,
      );
    // A card's row says how it was settled, read; a reply's, unread again (Mark as unread).
    if (changed)
      rows = rows.map((row) => (row.id === changed.id ? changed : row));
    if (added && !rows.some(({ id }) => id === added.id)) {
      // A sign-in's or a run failure's row opens the agent's details, so a conversation in view
      // does not show it.
      const seen = added.turnId !== null && seesNow(added.threadId);
      const next = within([{ ...added, read: seen }, ...rows]);
      if (seen) {
        readActivity({ id: added.id });
        setActivity({ ...next, unread: Math.max(unread - 1, 0) });
        return;
      }
      setActivity({ ...next, unread });
      return;
    }
    setActivity({ rows, unread });
  }

  /** The newest `size` of `rows`, with the cursor moved to the last kept when some go. */
  function within(
    rows: Activity[],
    size = ACTIVITY_WINDOW,
  ): Pick<ActivityState, "rows" | "next"> {
    if (rows.length <= size) return { rows, next: get().activity.next };
    const kept = rows.slice(0, size);
    return { rows: kept, next: kept.at(-1)?.id ?? null };
  }

  // Marks rows read on the host: one row, or those of a thread or all up to `through`; the change
  // arrives as `activity/updated` to every app, this one too.
  function readActivity(read: ActivityRead): void {
    void bridge.request("activity/read", read).then((reply) => {
      if (reply.outcome === "result")
        setActivity({ unread: reply.result.unread });
    });
  }

  // Activity names a thread on a message by its title: the rows held take a new one as its
  // `thread/updated` comes, whether or not the window holds the thread; one a deleted first
  // message took comes so too.
  function retitleActivity({ id, title }: Thread): void {
    const named = (row: Activity) =>
      row.threadId === id && row.thread !== null && row.thread !== title;
    if (get().activity.rows.some(named))
      setActivity({
        rows: get().activity.rows.map((row) =>
          named(row) ? { ...row, thread: title } : row,
        ),
      });
  }

  // Failure counts describe the run. The offer to pause follows this routine even when
  // its settings are closed. A new string of failures cannot revive an earlier offer.
  function onRoutine(id: string, current?: Routine): void {
    const held = get().activity.rows;
    let rows: Activity[] | undefined;
    for (const [index, row] of held.entries()) {
      const named = row.routine;
      if (named?.id !== id) continue;
      const inactive = inactiveReason(named, current);
      if (inactive === named.inactive) continue;
      rows ??= held.slice();
      rows[index] = { ...row, routine: { ...named, inactive } };
    }
    if (rows) setActivity({ rows });
  }

  return {
    loadActivity,
    onActivity,
    onRoutine,
    retitleActivity,
    /** The rows `keep` keeps; the host sends the count after. */
    keepRows(keep: (row: Activity) => boolean): void {
      setActivity({ rows: get().activity.rows.filter(keep) });
    },
    actions: {
      /**
       * Marks read the Activity rows of the thread `threadId` the member opened, or with null every
       * row (Mark all as read), up to the newest row the window holds: one that arrives meanwhile
       * stays unread.
       */
      readActivity(threadId: string | null): void {
        const { activity } = get();
        const newest = activity.rows[0];
        if (activity.unread > 0 && newest)
          readActivity({ threadId, through: newest.id });
      },
      /** Marks read the one row `id`, which opens no conversation: a sign-in's or a run's. */
      readActivityRow(id: number): void {
        readActivity({ id });
      },
      /** Back to the newest page of rows, as the member leaves the Activity tab. */
      trimActivity(): void {
        const { rows, next } = within(get().activity.rows, MAX_ACTIVITY_PAGE);
        if (rows !== get().activity.rows) setActivity({ rows, next });
      },
      /** Loads the Activity tab's next page, or its first again after it failed. */
      loadMoreActivity(): void {
        const { next, loaded, loadingMore } = get().activity;
        if (loadingMore) return;
        if (!loaded) void loadActivity(null);
        else if (next !== null) void loadActivity(next);
      },
    },
  };
}
