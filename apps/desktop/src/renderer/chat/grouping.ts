// How the transcript lays out its messages as Slack does: a divider between days, and a message
// from the same sender within 5 minutes of the one before grouped under it, without its header.
import type { Item, Turn } from "@yourterms/protocol";
import { type MessageKey, t } from "../messages.ts";
import { type Change, isChange } from "./toolRows.ts";

/** Who wrote a message in a chat: the member or the chat's agent; or a system line. */
export type Speaker = "member" | "agent" | "system";

/** How long after a sender's message their next one still groups under it. */
const GROUP_MS = 5 * 60_000;

/**
 * Who speaks first and last in a turn, and the item a thread on that first and last message hangs
 * on (`firstId`, `lastId`): the member's message, the agent's message's last text, a system line's
 * item; none for what takes no thread, such as an agent's message without text.
 */
type Speakers = {
  first: Speaker;
  last: Speaker;
  firstId?: string;
  lastId?: string;
} | null;

/**
 * A line a background review added after its turn had ended, as the host marks it from the
 * order of events (`review`): a system line in time, never part of the turn.
 */
export function byReview(item: Item): item is Change {
  return isChange(item) && item.review !== undefined;
}

/** The member's Compact (`thread/compact`), as the host marks its turn: a system line. */
export function isCompact(turn: Turn): boolean {
  return turn.compact === true;
}

/** A turn as `placeReviews` lays it out, kept by the turn's identity: null without a review. */
const placed = new WeakMap<
  Turn,
  { own: Turn; review: Turn; after: string } | null
>();

/**
 * The turns as the transcript lays them out: each turn without what a background review
 * changed after it, and that review as a turn of its own holding only its lines (silent, so it
 * says nothing else), after the turn the host recorded it after (`review.after`, the thread's
 * latest then: its own, or a later one such as a thread's message sent to the chat meanwhile), so
 * the order is the host's order of events, and its day divider and the grouping around it follow
 * its own time, the last line's. A review whose turn is not among `turns` follows the last. Each
 * turn is read once, by its identity, so a streamed frame reads no settled turn's items again.
 */
export function placeReviews(turns: Turn[]): Turn[] {
  const splits = turns.map(splitOf);
  if (splits.every((split) => split === null)) return turns;
  const ids = new Set(turns.map(({ id }) => id));
  const waiting = new Map<string, Turn[]>();
  for (const split of splits) {
    if (split === null) continue;
    const after = ids.has(split.after) ? split.after : (turns.at(-1)?.id ?? "");
    waiting.set(after, [...(waiting.get(after) ?? []), split.review]);
  }
  return turns.flatMap((turn, index) => [
    splits[index]?.own ?? turn,
    ...(waiting.get(turn.id) ?? []),
  ]);
}

function splitOf(
  turn: Turn,
): { own: Turn; review: Turn; after: string } | null {
  const known = placed.get(turn);
  if (known !== undefined) return known;
  const lines = turn.items.filter(byReview);
  const last = lines.at(-1);
  if (last === undefined || turn.status === "inProgress") {
    placed.set(turn, null);
    return null;
  }
  const at = last.at || turn.completedAt;
  const split = {
    own: { ...turn, items: turn.items.filter((item) => !byReview(item)) },
    review: {
      id: `${turn.id}:review`,
      submissionId: turn.submissionId,
      modelId: turn.modelId,
      startedAt: at,
      status: "completed",
      silent: true,
      completedAt: at,
      items: lines,
    } satisfies Turn,
    after: last.review?.after ?? turn.id,
  };
  placed.set(turn, split);
  return split;
}

/**
 * A Compact turn's one line: Compacting context… while it
 * runs, then its outcome. A Stop the member asked for is neutral, "Compaction stopped" with the
 * stop mark and nothing under it; only a real failure, or a runner lost meanwhile, takes the error
 * mark with what went wrong under the line (`reason`).
 */
export function compactLook(turn: Turn): {
  mark: "running" | "completed" | "cancelled" | "failed";
  words: MessageKey;
  reason: boolean;
} {
  const line = turn.items.find((item) => item.type === "compaction");
  if (turn.status === "inProgress")
    return { mark: "running", words: "line.compacting", reason: false };
  if (turn.status === "interrupted" && turn.reason === "user_cancelled")
    return {
      mark: "cancelled",
      words: "line.compactionStopped",
      reason: false,
    };
  if (
    turn.status !== "completed" ||
    line?.type !== "compaction" ||
    line.status === "failed"
  )
    return {
      mark: "failed",
      words: "line.notCompacted",
      reason: turn.status !== "completed",
    };
  return {
    mark: "completed",
    words: line.nothingToSummarise
      ? "line.nothingToSummarise"
      : "line.compacted",
    reason: false,
  };
}

/**
 * Who speaks first and last in a turn as the transcript shows it: the member's message (a deleted
 * one only while a thread hangs on it, `hasThread`, as the transcript keeps it), then the agent's
 * message with its work, a message sent during the reply between, then a background review's
 * system line; a Compact turn is a system line alone. Null for a turn that shows nothing, as a
 * wake with nothing to say and no work, or one still waiting for its first content.
 */
export function speakersOf(
  turn: Turn,
  hasThread: (itemId: string) => boolean,
): Speakers {
  if (isCompact(turn)) {
    const line = turn.items.find((item) => item.type === "compaction")?.id;
    return { first: "system", last: "system", firstId: line, lastId: line };
  }
  const own = messagesOf(turn, hasThread);
  const review = turn.items.find(byReview)?.id;
  if (review === undefined) return own;
  return own === null
    ? { first: "system", last: "system", firstId: review, lastId: review }
    : { ...own, last: "system", lastId: review };
}

/** Who speaks first and last in the turn's own messages, without what came after it. */
function messagesOf(
  turn: Turn,
  hasThread: (itemId: string) => boolean,
): Speakers {
  const prompt = turn.items.find(isPrompt);
  const shown = turn.items.filter(
    (item) =>
      item !== prompt &&
      item.type !== "followUp" &&
      item.type !== "wake" &&
      !isReaction(item) &&
      !(item.type === "agentMessage" && item.text === "" && !item.routine) &&
      !byReview(item),
  );
  const member =
    prompt !== undefined && (!prompt.deleted || hasThread(prompt.id));
  // With nothing shown, the agent's message still says how the turn ended, except for a message a
  // thread sent to the chat or one that started a thread, which nothing in the chat
  // answers, and a silent turn; a turn still running shows no message of the agent's before its
  // first content.
  const agent =
    shown.length > 0 ||
    (!(prompt && fromElsewhere(prompt)) &&
      turn.status !== "inProgress" &&
      !isSilent(turn));
  if (!member && !agent) return null;
  const lastShown = shown.at(-1);
  const steered = lastShown?.type === "userMessage" ? lastShown : undefined;
  const lastIsMember = steered !== undefined || (member && !agent);
  const { first, last } = repliesOf(shown);
  return {
    first: member ? "member" : "agent",
    last: lastIsMember ? "member" : "agent",
    firstId: member ? prompt.id : first,
    lastId: lastIsMember ? (steered ?? prompt)?.id : last,
  };
}

/**
 * The item a thread on the agent's first and last message of a turn hangs on: each message, split
 * where the member sent one during the reply, takes it on its last text, as its toolbar's Reply in
 * thread does.
 */
function repliesOf(shown: Item[]): { first?: string; last?: string } {
  const parts: Item[][] = [[]];
  for (const item of shown)
    if (item.type === "userMessage") parts.push([]);
    else parts.at(-1)?.push(item);
  const textOf = (part: Item[] | undefined) =>
    part?.findLast(
      (item) =>
        item.type === "agentMessage" && (item.text !== "" || !!item.routine),
    )?.id;
  return { first: textOf(parts[0]), last: textOf(parts.at(-1)) };
}

/**
 * A routine's run's post in the chat: the reply of the turn that copies the run, marked with
 * the routine, whose thread is the run's session.
 */
export function isRunPost(item: Item): item is Extract<
  Item,
  { type: "agentMessage" }
> & {
  routine: NonNullable<Extract<Item, { type: "agentMessage" }>["routine"]>;
} {
  return item.type === "agentMessage" && item.routine !== undefined;
}

/**
 * Whether a part of an agent's turn groups under the message before: only its first, when the turn
 * groups (`layoutOf`) and the member's own message does not come first; the "New" line of unread
 * replies breaks no group, as in Slack.
 */
export function partGroups(
  first: boolean,
  said: boolean,
  grouped: boolean,
): boolean {
  return first && !said && grouped;
}

/**
 * A `react` call: its reaction shows under the member's message (`Reactions`), never as a step of
 * the agent's work.
 */
export function isReaction(item: Item): boolean {
  return item.type === "toolCall" && item.tool === "react";
}

/** The turn's own message: the member's, not one sent during the reply (a steer). */
export function isPrompt(
  item: Item,
): item is Extract<Item, { type: "userMessage" }> {
  return item.type === "userMessage" && item.steered !== true;
}

/**
 * A member's message no turn of the chat answers: one a thread sent to the chat, or one that
 * started a thread.
 */
export function fromElsewhere(
  item: Extract<Item, { type: "userMessage" }>,
): boolean {
  return item.fromThread !== undefined || item.startedThread !== undefined;
}

/** The agent ended the turn without a reply on purpose. */
export function isSilent(turn: Turn): boolean {
  return turn.status === "completed" && turn.silent === true;
}

/**
 * Each settled turn's speakers and day, kept by the turn's identity: a streamed delta replaces
 * only its own turn, so a frame works out that turn again and looks the others up. A turn whose
 * own message was deleted is worked out each time, since a thread can come to hang on it.
 */
const known = new WeakMap<Turn, { speakers: Speakers; day: number }>();

function factsOf(turn: Turn, hasThread: (itemId: string) => boolean) {
  const cached = known.get(turn);
  if (cached) return cached;
  const facts = {
    speakers: speakersOf(turn, hasThread),
    day: dayOf(turn.startedAt),
  };
  const deleted = turn.items.some(
    (item) => isPrompt(item) && item.deleted === true,
  );
  if (turn.status !== "inProgress" && !deleted) known.set(turn, facts);
  return facts;
}

/**
 * For each turn: the day divider above it, when its day differs from the turn shown before (the
 * first shown turn has one too, except `underParent`, in a thread's pane, where the replies divider
 * under the message on top stands for it and says its day when it is another, `repliesDay`), and
 * whether its first message groups under the one
 * before (same sender, at most 5 minutes after it, no divider between). A message with a thread shows its
 * full header, and so does the message after it, as Slack's: the thread's line closes the
 * message. A wake with a marker (`marks`) counts as shown, and its reply starts under its
 * own header, as does the message after a marker alone; a wake without one, as by a card whose
 * line says how it ended, goes on as any turn.
 */
export function layoutOf(
  turns: Turn[],
  now: number,
  hasThread: (itemId: string) => boolean,
  marks: readonly unknown[],
  locale?: string,
  underParent = false,
): { day: string | null; grouped: boolean }[] {
  const threaded = (id: string | undefined) =>
    id !== undefined && hasThread(id);
  // As Slack's: a routine's run quote counts as threaded
  // from the start, as it carries the run's thread and another name, and a message a thread sent to
  // the chat, Slack's broadcast, always shows its header.
  const post = (turn: Turn) => turn.items.some(isRunPost);
  const broadcast = (turn: Turn, id: string | undefined) =>
    turn.items.some(
      (item) =>
        item.id === id &&
        (item.type === "userMessage" || item.type === "agentMessage") &&
        item.fromThread !== undefined,
    );
  let before: {
    last: Speaker | null;
    threaded: boolean;
    at: number;
    day: number;
  } | null = null;
  return turns.map((turn, index) => {
    const { speakers, day: turnDay } = factsOf(turn, hasThread);
    const marked = (marks[index] ?? null) !== null;
    if (speakers === null && !marked) return { day: null, grouped: false };
    const at = turn.startedAt;
    const first = before === null;
    const day =
      (first && !underParent) || (!first && before?.day !== turnDay)
        ? dayLabel(at, now, locale)
        : null;
    const grouped =
      !marked &&
      day === null &&
      before !== null &&
      !before.threaded &&
      !threaded(speakers?.firstId) &&
      !post(turn) &&
      !broadcast(turn, speakers?.firstId) &&
      before.last === speakers?.first &&
      at - before.at <= GROUP_MS;
    before = {
      last: speakers?.last ?? null,
      threaded: threaded(speakers?.lastId) || post(turn),
      at,
      day: turnDay,
    };
    return { day, grouped };
  });
}

/** A time's local day, as one number. */
function dayOf(at: number): number {
  const date = new Date(at);
  return date.getFullYear() * 10_000 + date.getMonth() * 100 + date.getDate();
}

/**
 * When the first turn the transcript shows started, as `layoutOf` counts one shown (a turn with a
 * message, or a wake's marker): the one whose day a thread pane's replies divider says.
 */
export function firstShownAt(
  turns: Turn[],
  hasThread: (itemId: string) => boolean,
  marks: readonly unknown[],
): number | undefined {
  return turns.find(
    (turn, index) =>
      factsOf(turn, hasThread).speakers !== null ||
      (marks[index] ?? null) !== null,
  )?.startedAt;
}

/**
 * The day a thread pane's replies divider says: its first reply's (`first`), when that is another day
 * than the message on top's (`parent`), as the day divider it stands for would; null on the same day.
 */
export function repliesDay(
  parent: number | undefined,
  first: number | undefined,
  now: number,
  locale?: string,
): string | null {
  if (first === undefined || (parent !== undefined && sameDay(parent, first)))
    return null;
  return dayLabel(first, now, locale);
}

/** Whether two times fall on the same local day, as the transcript's day dividers count. */
export function sameDay(a: number, b: number): boolean {
  const one = new Date(a);
  const other = new Date(b);
  return (
    one.getDate() === other.getDate() &&
    one.getMonth() === other.getMonth() &&
    one.getFullYear() === other.getFullYear()
  );
}

/**
 * A day divider's label, as Slack's: Today, Yesterday, else the weekday and date, with the year
 * for another year's.
 */
export function dayLabel(at: number, now: number, locale?: string): string {
  const date = new Date(at);
  const today = new Date(now);
  if (sameDay(at, now)) return t("time.today");
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (sameDay(at, yesterday.getTime())) return t("time.yesterday");
  return date.toLocaleDateString(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    ...(date.getFullYear() !== today.getFullYear() && { year: "numeric" }),
  });
}
