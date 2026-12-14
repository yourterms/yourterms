// One thread's projection as the window shows it: its turns, live items and paging, built from the
// runner's snapshot, events and deltas by pure functions, so the store can keep one for each thread
// it shows (store.ts).
import {
  type Item,
  type LiveItem,
  type Thread,
  type ThreadDeltaParams,
  type ThreadEvent,
  type ThreadSnapshot,
  type Turn,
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
};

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
  };
}

/** The projection after its next event, numbered `seq`. */
export function applyEvent(
  open: OpenThread,
  seq: number,
  event: ThreadEvent,
): OpenThread {
  let { thread, turns, live } = open;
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
  }
  return { ...open, thread, turns, live, lastSeq: seq };
}

/**
 * The projection after a streamed delta to one of its items; the same projection when it does not
 * hold the item or the delta changes nothing.
 */
export function applyDelta(
  open: OpenThread,
  { turnId, itemId, offset, delta }: ThreadDeltaParams,
): OpenThread {
  const item = open.turns
    .findLast((turn) => turn.id === turnId)
    ?.items.findLast(({ id }) => id === itemId);
  const grown = item && withDelta(item, offset, delta);
  if (!grown || grown === item) return open;
  const turns = changeTurn(open.turns, turnId, (items) =>
    items.map((each) => (each === item ? grown : each)),
  );
  return { ...open, turns };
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
  return threads.length === 0
    ? open
    : { ...open, threads: threads.reduce(upsert, open.threads) };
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
// turn is looked for from the end, where the running one is, so a streamed delta costs a long
// chat no more than a short one.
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
