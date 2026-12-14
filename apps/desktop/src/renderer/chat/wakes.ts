// Where an event woke the agent, as a system line in the transcript: Claude Code's notice
// line, Codex's and OpenClaw's activity row ("Export invoices finished", with the clock time as
// Slack's system lines show it), the reply under it. Several events that woke one turn are one
// line with a count that opens to the list, as OpenClaw's "Resumed · … · 3 sessions";
// consecutive wakes that ended silent and show nothing fold into one, as Claude Code folds empty
// wakes. A silent wake's line, left alone, is the trace that the silence was meant. A card the
// member answered or closed has no line: its row in the run that asked it says how it ended.
import { type Item, isThreadParent, type Turn } from "@yourterms/protocol";
import { t } from "../messages.ts";
import { sameDay } from "./grouping.ts";
import { taskState } from "./toolRows.ts";

type Task = Extract<Item, { type: "task" }>;

/** One marker: the events it stands for, and when its (first) wake started. */
export type WakeMark = {
  events: Task[];
  /** Events whose items the window does not hold, as on an older page not loaded. */
  missing: number;
  at: number;
  /**
   * The item a thread on the line hangs on: the wake item of its last wake, so the thread
   * starts after every event the line shows; none while that wake runs.
   */
  anchor?: Extract<Item, { type: "wake" }>;
};

/** Whether a turn shows nothing at all: a silent turn without the member's message or work. */
function showsNothing(turn: Turn): boolean {
  return (
    turn.status === "completed" &&
    turn.silent === true &&
    turn.items.every(
      (item) =>
        item.type === "followUp" ||
        item.type === "wake" ||
        (item.type === "agentMessage" && item.text === ""),
    )
  );
}

/**
 * For each turn, the marker above it: a wake's, with consecutive wakes that show nothing folded
 * into the first of them, which leaves the later ones none; null for every other turn. A marker
 * whose anchor is taken (`isTaken`: a thread hangs on it, or the pane is open on it) is a line of
 * its own, so its thread keeps its point in the chat. Reads
 * the woken items from the turns given, at their latest state. A card the window holds is no event
 * of a marker, since its own line shows how it ended: a wake by cards alone has none, and one that
 * also shows nothing is passed over, so the wakes around it still fold together.
 */
export function wakeMarks(
  turns: Turn[],
  isTaken: (itemId: string) => boolean,
): (WakeMark | null)[] {
  if (!turns.some((turn) => turn.woke !== undefined))
    return turns.map(() => null);
  const byId = new Map(turns.map((turn) => [turn.id, turn]));
  let folding: WakeMark | null = null;
  return turns.map((turn) => {
    const next = markOf(turn, folding, byId, isTaken);
    folding = next.folding;
    return next.mark;
  });
}

/**
 * A turn's marker, or null, and the marker the next wake that shows nothing may fold into. A wake
 * whose anchor is taken (a thread hangs on it, or the pane is open on it) is a line of its own with
 * its own events: it folds into no earlier wake and takes no later one, so neither a page of older
 * wakes loading nor a new wake moves it or changes what it says, and one a loaded page shows to be
 * a card's alone stays, so the thread never loses its line.
 */
function markOf(
  turn: Turn,
  folding: WakeMark | null,
  byId: Map<string, Turn>,
  isTaken: (itemId: string) => boolean,
): { mark: WakeMark | null; folding: WakeMark | null } {
  if (turn.woke === undefined) return { mark: null, folding: null };
  const empty = showsNothing(turn);
  const { events, missing } = eventsOf(turn, byId);
  const anchor = anchorOf(turn);
  const taken = anchor !== undefined && isTaken(anchor.id);
  if (events.length === 0 && missing === 0 && !taken)
    return { mark: null, folding: empty ? folding : null };
  const into = empty && !taken ? foldInto(folding, turn) : null;
  const mark: WakeMark = into ?? { events: [], missing: 0, at: turn.startedAt };
  mark.events.push(...events);
  mark.missing += missing;
  mark.anchor = anchor;
  return {
    mark: into ? null : mark,
    folding: empty && !taken ? mark : null,
  };
}

/** The marker a wake that shows nothing folds into: the fold's, within its local day. */
function foldInto(folding: WakeMark | null, turn: Turn): WakeMark | null {
  return folding !== null && sameDay(folding.at, turn.startedAt)
    ? folding
    : null;
}

/** The wake item a thread on the wake's line hangs on, once the protocol allows one. */
function anchorOf(turn: Turn): WakeMark["anchor"] {
  const wake = turn.items.find((item) => item.type === "wake");
  return wake && isThreadParent(wake, turn) ? wake : undefined;
}

/** A wake's events for its marker: its tasks, and those it does not hold; a card it holds is none. */
function eventsOf(turn: Turn, byId: Map<string, Turn>): Omit<WakeMark, "at"> {
  const events: Task[] = [];
  let missing = 0;
  for (const { turnId, itemId } of turn.woke ?? []) {
    const item = byId.get(turnId)?.items.find((each) => each.id === itemId);
    if (item?.type === "task") events.push(item);
    else if (item?.type !== "request") missing++;
  }
  return { events, missing };
}

/** A marker's words: those that name what came, and the rest of the line. */
type WakeWords = {
  lead: string;
  rest: string;
};

/**
 * A marker's words, after OpenClaw's activity row: one task, its title and how it ended in its
 * row's words (`taskState`), "<title> Finished" or "<title> Failed · exit code 3"; several, their count ("3 background tasks finished", "3 updates arrived"),
 * which opens to the list. The line's clock time follows them.
 */
export function wakeWords(mark: WakeMark): WakeWords {
  const tasks = mark.events;
  const failed = tasks.some((item) => item.status !== "completed");
  const count = tasks.length + mark.missing;
  const [only] = tasks;
  if (count === 1 && only !== undefined)
    return {
      lead: only.title,
      rest: t(taskState(only), { code: String(only.exitCode) }),
    };
  const n = { n: String(count) };
  // None known is a card's wake kept for its thread (`markOf`): an update.
  if (count === 0) return { lead: t("wake.update"), rest: t("wake.arrived") };
  if (tasks.length === count)
    return {
      lead: t("wake.tasks", n),
      rest: t(failed ? "wake.ended" : "wake.finished"),
    };
  return {
    lead: count === 1 ? t("wake.update") : t("wake.updates", n),
    rest: t("wake.arrived"),
  };
}
