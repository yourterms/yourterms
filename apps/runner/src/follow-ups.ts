// A member's message sent while a turn runs is a follow-up item of that turn: a steer joins that
// turn at its next step as a user message; a queued message, or a steer still waiting when that turn
// ends, starts a turn of its own (turns.ts);
// Stop gives every waiting one back, live until an app takes it into its input field.
import { randomUUID } from "node:crypto";
import type { FollowUpItem, Item } from "@yourterms/protocol";
import { quotedLength } from "./forward.ts";
import { lastMessage, type Store, withReplier } from "./store.ts";

export type Waiting = { turnId: string; item: FollowUpItem };

/**
 * The most follow-ups one turn holds, whatever their status, and the most characters of their
 * messages, counted whole; and the same bounds for a chat's live ones, waiting or returned. They
 * keep a turn's snapshot, the snapshot's live items and each step's read of them small.
 */
const MAX_FOLLOW_UPS = 20;
const MAX_FOLLOW_UP_CHARACTERS = 200_000;

/** The thread's live follow-ups, waiting or returned, each with its turn, in the order sent. */
function liveFollowUps(store: Store, threadId: string): Waiting[] {
  return store
    .liveInChat(threadId)
    .flatMap(({ turnId, item }) =>
      item.type === "followUp" ? [{ turnId, item }] : [],
    );
}

/** The thread's waiting follow-ups, each with the turn it was sent during, in the order sent. */
export function waitingFollowUps(store: Store, threadId: string): Waiting[] {
  return liveFollowUps(store, threadId).filter(
    ({ item }) => item.status === "waiting",
  );
}

/**
 * The follow-up that starts the thread's next turn as its message, the first sent of those
 * waiting: a queued one, or a steer whose turn ended before it joined.
 */
export function nextFollowUp(
  store: Store,
  threadId: string,
): Waiting | undefined {
  return waitingFollowUps(store, threadId)[0];
}

/** Records the follow-up's new status; inside a transaction. */
export function settleFollowUp(
  store: Store,
  threadId: string,
  { turnId, item }: Waiting,
  status: "sent" | "withdrawn" | "returned" | "dismissed",
  sentAs?: string,
): void {
  store.append(threadId, {
    type: "item/updated",
    turnId,
    item: { ...item, status, ...(sentAs !== undefined && { sentAs }) },
  });
}

/**
 * A new message of the member's in the chat settles what was offered back to them: each returned
 * follow-up goes, `dismissed`, or only `returnedId` when the message sends that one again; inside
 * a transaction.
 */
export function dismissReturned(
  store: Store,
  threadId: string,
  returnedId: string | undefined,
): void {
  for (const live of liveFollowUps(store, threadId))
    if (
      live.item.status === "returned" &&
      (returnedId === undefined || live.item.id === returnedId)
    )
      settleFollowUp(store, threadId, live, "dismissed");
}

/** Stop: every waiting follow-up of the thread goes back to the member. */
export function returnFollowUps(store: Store, threadId: string): void {
  for (const waiting of waitingFollowUps(store, threadId))
    settleFollowUp(store, threadId, waiting, "returned");
}

/**
 * The characters the model reads of a member's message, the unit of the step allowance: a long
 * one's whole, from its saved file, and the message it forwards.
 */
export function charactersOf(
  store: Store,
  message: Pick<FollowUpItem, "text" | "file" | "forwarded">,
): number {
  const stored =
    message.file === undefined ? undefined : store.storedFile(message.file.id);
  const own =
    stored === undefined
      ? message.text.length
      : new TextDecoder().decode(stored.data).length;
  return own + quotedLength(message.forwarded);
}

/**
 * Why the turn `turnId` and the thread cannot hold one more follow-up of `characters`, counted
 * whole as the model reads it, or null when they can; one `moving` into the turn from another is
 * live already, so only the turn's bound counts it again.
 */
export function followUpsFull(
  store: Store,
  threadId: string,
  turnId: string,
  characters: number,
  moving = false,
): string | null {
  const whole = (items: FollowUpItem[]) =>
    items.reduce((sum, item) => sum + charactersOf(store, item), 0);
  const inTurn = store.followUpsIn(turnId);
  const live = moving
    ? []
    : liveFollowUps(store, threadId).map(({ item }) => item);
  const full =
    inTurn.length >= MAX_FOLLOW_UPS ||
    whole(inTurn) + characters > MAX_FOLLOW_UP_CHARACTERS ||
    live.length >= MAX_FOLLOW_UPS ||
    whole(live) + characters > MAX_FOLLOW_UP_CHARACTERS;
  return full
    ? `This reply holds as many messages sent during it as it can (${MAX_FOLLOW_UPS} messages or ${MAX_FOLLOW_UP_CHARACTERS} characters); send this one once it ends, or withdraw one that waits.`
    : null;
}

/**
 * The member's message of a follow-up as an item of the turn it joins or starts: its text (a long
 * one's preview), files and saved file, `steered` when it joins a running turn, and `alsoInChat`
 * when it goes to the chat as well.
 */
export function messageOf(
  item: FollowUpItem,
  steered: boolean,
): Extract<Item, { type: "userMessage" }> {
  return {
    type: "userMessage",
    id: randomUUID(),
    text: item.text,
    ...(item.attachments !== undefined && { attachments: item.attachments }),
    ...(item.file !== undefined && { file: item.file }),
    ...(item.forwarded !== undefined && { forwarded: item.forwarded }),
    ...(steered && { steered: true }),
    ...(item.alsoToChat && { alsoInChat: true }),
  };
}

/**
 * Indexes a long message whole for `search_chats`, from its saved file, as a message kept whole is
 * indexed by its item; inside a transaction.
 */
export function indexWhole(
  store: Store,
  threadId: string,
  message: Item,
): void {
  if (message.type !== "userMessage" || message.file === undefined) return;
  const stored = store.storedFile(message.file.id);
  if (stored !== undefined)
    store.indexText(
      threadId,
      message.id,
      new TextDecoder().decode(stored.data),
    );
}

/** The waiting steers sent during the turn `turnId`, which only that turn applies, in the order sent. */
export function steersOf(
  store: Store,
  threadId: string,
  turnId: string,
): FollowUpItem[] {
  return waitingFollowUps(store, threadId).flatMap((waiting) =>
    waiting.turnId === turnId && waiting.item.mode === "steer"
      ? [waiting.item]
      : [],
  );
}

/**
 * Applies the steers sent during the running turn at a model step's boundary, after the calls
 * before it, in the order sent, while each fits what the step has left of its allowance (`room`,
 * in characters), so the step never sends more than the allowance: each becomes a user
 * message of the turn, `steered`, and its follow-up `sent`. The rest wait, whole and in order, for
 * the next step or the turn's end; so does one whose files are not in the agent's computer yet
 * (`copied`). Each applied is the thread's newest message, its latest activity (at `now`) and one
 * more reply, as a message sent is (`countsAsReply`), and `joined` hears it (in a thread on a message, to send it to the chat as well and to count
 * it for the title). Inside a transaction. `kept` is what the turn now keeps more, in characters of
 * JSON.
 */
export function applySteers(
  store: Store,
  threadId: string,
  turnId: string,
  room: number,
  copied: (item: FollowUpItem) => boolean,
  joined: (message: Extract<Item, { type: "userMessage" }>) => void,
  now: number,
): { count: number; used: number; kept: number } {
  let count = 0;
  let used = 0;
  let kept = 0;
  let newest: Extract<Item, { type: "userMessage" }> | undefined;
  for (const item of steersOf(store, threadId, turnId)) {
    const characters = charactersOf(store, item);
    if (!copied(item) || used + characters > room) break;
    const message = messageOf(item, true);
    settleFollowUp(store, threadId, { turnId, item }, "sent", message.id);
    store.appendComplete(threadId, turnId, message);
    indexWhole(store, threadId, message);
    joined(message);
    newest = message;
    count++;
    used += characters;
    kept += JSON.stringify(message).length;
  }
  const thread = store.thread(threadId);
  if (newest !== undefined && thread !== undefined) {
    store.textsFrom({ preview: newest.id });
    store.append(threadId, {
      type: "thread/updated",
      thread: {
        ...thread,
        lastActivityAt: now,
        lastMessage: lastMessage("member", newest.text),
        replies: thread.replies + count,
        repliers: withReplier(thread.repliers, "member"),
      },
    });
  }
  return { count, used, kept };
}

/**
 * The files a member's message or follow-up brings into the agent's computer: its attachments, and
 * its own file when long.
 */
export function messageFiles(item: Pick<FollowUpItem, "attachments" | "file">) {
  return [...(item.attachments ?? []), ...(item.file ? [item.file] : [])];
}
