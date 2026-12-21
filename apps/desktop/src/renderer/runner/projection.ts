// One thread's projection as the window shows it: its turns, live items and paging, built from the
// runner's snapshot, events and deltas by pure functions, so the store can keep one for each thread
// it shows (store.ts).
import {
  type Item,
  type LiveItem,
  MAX_THREAD_LINKS,
  type Thread,
  type ThreadDeltaParams,
  type ThreadEvent,
  type ThreadSnapshot,
  type Turn,
  unhandled,
  whenLive,
} from "@yourterms/protocol";
import type { MessageKey } from "../messages.ts";

export type OpenThread = {
  threadId: string;
  /** Null until the first snapshot arrives. */
  thread: Thread | null;
  turns: Turn[];
  /** The `seq` of the last event applied to this projection. */
  lastSeq: number;
  /**
   * Opening, catching up after a gap, or the runner is unavailable: the projection may be behind
   * the runner, so sends to this thread are held until it is false. A catch-up after a loss the
   * window never saw leaves it false.
   */
  syncing: boolean;
  /**
   * The thread's live items with their turns, such as an open card, also those whose turn is
   * before `turns`: the snapshot's, kept current by their item events.
   */
  live: { turnId: string; item: LiveItem }[];
  /** The cursor for the turns before `turns`, or null when `turns` starts at the first one. */
  earlier: string | null;
  /** `loadEarlier` is fetching the page before `turns`. */
  loadingEarlier: boolean;
  /** Why the last `loadEarlier` failed; null once one is on its way again. */
  earlierError: MessageKey | null;
  /**
   * The threads on the messages of the loaded turns and those their messages came from, from the
   * snapshot and pages, kept current from each thread's `thread/updated`.
   */
  threads: Thread[];
  /** For a thread on a message: that message of its chat, from the snapshot. */
  parent: Item | null;
  /**
   * The turns deltas grew since their last event, by ID, as they show now (`shownTurn`): a delta
   * changes this alone, so `turns`, and all the window works out from them, stay as they are while
   * a reply streams. In `turns` such a turn's texts are as the last delta that gave one its first
   * characters or emptied it left them, so what reads `turns` alone may ask whether a text is
   * empty but not read it. The thread's next event takes them into `turns`.
   */
  streamed: Record<string, Turn>;
};

/** The turn as the window shows it, with the text deltas streamed into it since its last event. */
export function shownTurn(streamed: OpenThread["streamed"], turn: Turn): Turn {
  return streamed[turn.id] ?? turn;
}

/**
 * The thread's header once its snapshot or catch-up has come in, when the window may read its
 * Activity rows: reading them sooner could clear `unreadFrom` before the pane takes its New line
 * from it.
 */
export function syncedHeader(open: OpenThread | undefined): Thread | null {
  return open?.thread && !open.syncing ? open.thread : null;
}

/** A thread just opened, before its snapshot arrives: syncing, with nothing loaded. */
export function opening(threadId: string): OpenThread {
  return {
    threadId,
    thread: null,
    turns: [],
    live: [],
    lastSeq: 0,
    syncing: true,
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
    threads: [],
    parent: null,
    streamed: {},
  };
}

/** The projection a snapshot replaces whole, earlier pages included, and caught up. */
export function fromSnapshot(
  open: OpenThread,
  snapshot: ThreadSnapshot,
): OpenThread {
  return {
    ...open,
    thread: snapshot.thread,
    turns: snapshot.turns,
    live: snapshot.live,
    earlier: snapshot.earlier,
    loadingEarlier: false,
    earlierError: null,
    threads: snapshot.threads,
    parent: snapshot.parent,
    lastSeq: snapshot.asOfSeq,
    syncing: false,
    streamed: {},
  };
}

/** The projection after its next event, numbered `seq`. */
export function applyEvent(
  open: OpenThread,
  seq: number,
  event: ThreadEvent,
): OpenThread {
  let { thread, live } = open;
  let turns = withStreamed(open);
  switch (event.type) {
    case "thread/updated":
      thread = event.thread;
      break;
    case "turn/started":
      turns = upsert(turns, event.turn);
      break;
    // The turn's end comes without its items and reactions, which their own events brought.
    case "turn/completed": {
      const ended = event.turn;
      turns = turns.map((turn) =>
        turn.id === ended.id
          ? {
              ...ended,
              items: turn.items,
              ...(turn.reactions && { reactions: turn.reactions }),
            }
          : turn,
      );
      break;
    }
    case "reaction/added": {
      const { reaction } = event;
      turns = turns.map((turn) =>
        turn.id === event.turnId
          ? { ...turn, reactions: [...(turn.reactions ?? []), reaction] }
          : turn,
      );
      break;
    }
    case "item/started":
    case "item/completed":
    case "item/updated":
      turns = changeTurn(turns, event.turnId, (items) =>
        upsert(items, event.item),
      );
      live = withLive(live, event.turnId, event.item);
      break;
    default:
      return unhandled(event);
  }
  return { ...open, thread, turns, live, lastSeq: seq, streamed: {} };
}

// The turns with the text streamed into them since their last event.
function withStreamed({ turns, streamed }: OpenThread): Turn[] {
  if (Object.keys(streamed).length === 0) return turns;
  return turns.map((turn) => shownTurn(streamed, turn));
}

/** The projection with the text streamed since the last event taken into its turns. */
export function withTurnsShown(open: OpenThread): OpenThread {
  return { ...open, turns: withStreamed(open), streamed: {} };
}

/**
 * The projection after a streamed delta to one of its items; the same projection when it does not
 * hold the item or the delta changes nothing. A delta to a turn in progress that leaves its text
 * empty or not as it was changes `streamed` alone, so its work stays the same however long the
 * chat; one that empties a text or gives it its first characters, or one to a turn that ended,
 * changes `turns` too, as an event does.
 */
export function applyDelta(
  open: OpenThread,
  { turnId, itemId, offset, delta }: ThreadDeltaParams,
): OpenThread {
  // The running turn is the last or near it, so it is looked for from the end.
  const turn =
    open.streamed[turnId] ?? open.turns.findLast(({ id }) => id === turnId);
  const item = turn?.items.findLast(({ id }) => id === itemId);
  if (!turn || !item) return open;
  const grown = withDelta(item, offset, delta);
  if (grown === item) return open;
  const changed = {
    ...turn,
    items: turn.items.map((each) => (each === item ? grown : each)),
  };
  if (turn.status === "inProgress" && isEmpty(grown) === isEmpty(item))
    return { ...open, streamed: { ...open.streamed, [turnId]: changed } };
  const { [turnId]: _, ...streamed } = open.streamed;
  const turns = changeTurn(open.turns, turnId, () => changed.items);
  return { ...open, turns, streamed };
}

// Whether the item's text, or a tool call's output, is empty: what the window works out from
// `turns` alone may read.
function isEmpty(item: Item): boolean {
  if (item.type === "agentMessage" || item.type === "reasoning")
    return item.text === "";
  return item.type === "toolCall" && item.output === "";
}

/** The page of turns before the first one put before them, with the cursor before it. */
export function withEarlier(
  open: OpenThread,
  turns: Turn[],
  earlier: string | null,
  threads: Thread[],
): OpenThread {
  const shown = new Set(open.turns.map(({ id }) => id));
  return {
    ...withThreads(open, threads),
    turns: [...turns.filter(({ id }) => !shown.has(id)), ...open.turns],
    earlier,
    loadingEarlier: false,
  };
}

/** The projection with these threads of its messages known, each in place of an older copy. */
export function withThreads(open: OpenThread, threads: Thread[]): OpenThread {
  if (threads.length === 0) return open;
  // Match the host's recent links per message as new branches arrive. Headers for messages
  // shared into this conversation may have a different source and still need their own link.
  const byId = new Map(open.threads.map((thread) => [thread.id, thread]));
  for (const thread of threads) byId.set(thread.id, thread);
  const links = Map.groupBy(byId.values(), ({ parent }) =>
    parent?.threadId === open.threadId ? parent.itemId : null,
  );
  for (const [source, children] of links) {
    if (!source || children.length <= MAX_THREAD_LINKS) continue;
    children.sort(
      (a, b) => b.lastActivityAt - a.lastActivityAt || a.id.localeCompare(b.id),
    );
    for (const extra of children.slice(MAX_THREAD_LINKS)) byId.delete(extra.id);
  }
  return { ...open, threads: [...byId.values()] };
}

/** The list with `value` in place of the entry with its ID, or added at the end. */
export function upsert<T extends { id: string }>(list: T[], value: T): T[] {
  return list.some((entry) => entry.id === value.id)
    ? list.map((entry) => (entry.id === value.id ? value : entry))
    : [...list, value];
}

// A delta sets a text item's text, or a tool call's output, to its first `offset` code units and
// then the delta; one whose offset is past the text's end, or for an item without text, changes
// nothing.
function withDelta(item: Item, offset: number, delta: string): Item {
  if (item.type === "agentMessage" || item.type === "reasoning")
    return offset > item.text.length
      ? item
      : { ...item, text: item.text.slice(0, offset) + delta };
  if (item.type === "toolCall")
    return offset > item.output.length
      ? item
      : { ...item, output: item.output.slice(0, offset) + delta };
  return item;
}

// Changes one turn and keeps every other as it is, so the window re-renders that turn alone. The
// turn is looked for from the end, where the running one is.
function changeTurn(
  turns: Turn[],
  turnId: string,
  change: (items: Item[]) => Item[],
): Turn[] {
  const index = turns.findLastIndex((turn) => turn.id === turnId);
  const turn = turns[index];
  if (!turn) return turns;
  const changed = turns.slice();
  changed[index] = { ...turn, items: change(turn.items) };
  return changed;
}

// The live items after an item event: a live item takes its place or joins at the end, and one no
// longer live leaves; most events change neither, and keep the same list.
function withLive(
  live: OpenThread["live"],
  turnId: string,
  item: Item,
): OpenThread["live"] {
  const now = whenLive(item);
  const kept = live.filter((entry) => entry.item.id !== item.id);
  if (now === null) return kept.length === live.length ? live : kept;
  const at = live.findIndex((entry) => entry.item.id === item.id);
  if (at === -1) return [...live, { turnId, item: now }];
  const changed = live.slice();
  changed[at] = { turnId, item: now };
  return changed;
}
