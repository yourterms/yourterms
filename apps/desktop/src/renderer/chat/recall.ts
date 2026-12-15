// Up in the message box brings back the member's earlier messages in this chat or thread, as a
// shell's history does: read from the turns the window holds at each press, so
// there is no store of its own. Only messages whose text the window holds count: a long one the
// host keeps as a file is passed over, as Use again does not offer it.
import type { Item, Turn } from "@yourterms/protocol";
import type { UserItem } from "./Turn.tsx";

/** How many of the latest turns Up reads, so a press costs the same however many are loaded. */
const RECALL_TURNS = 50;

/** The conversation's messages for Up as they are now, and its newest turn, which a send replaces. */
export type Earlier = { list: UserItem[]; newest: string | null };

/**
 * The member's messages in the latest 50 of `turns` (oldest first), newest first: those with their
 * text here, so none deleted, without words or kept as a file, and a message that repeats the one
 * after it once.
 */
export function earlierMessages(turns: readonly Turn[]): Earlier {
  const list: UserItem[] = [];
  const from = Math.max(turns.length - RECALL_TURNS, 0);
  for (let at = turns.length - 1; at >= from; at--) {
    const items = turns.at(at)?.items ?? [];
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items.at(index);
      if (!hasText(item)) continue;
      if (list.at(-1)?.text !== item.text) list.push(item);
    }
  }
  return { list, newest: turns.at(-1)?.id ?? null };
}

/** The member's message whose whole text the window holds: Up and Use again take only these. */
export function hasText(item: Item | null | undefined): item is UserItem {
  return (
    item?.type === "userMessage" &&
    !item.deleted &&
    item.text !== "" &&
    item.file === undefined
  );
}

/**
 * Where Up (`up`) or Down goes among the messages as they are now, from the message shown
 * (`shown`: its ID, and the conversation's newest turn when it was shown; none: Up starts at the
 * newest): its place, -1 for the empty box. Null once the conversation changed under it, by a turn
 * sent or the message shown gone, which ends the stepping.
 */
export function stepTo(
  { list, newest }: Earlier,
  shown: { id: string; newest: string | null } | null,
  up: boolean,
): number | null {
  if (shown === null) return list.length > 0 ? 0 : null;
  if (newest !== shown.newest) return null;
  const from = list.findIndex(({ id }) => id === shown.id);
  if (from < 0) return null;
  return from + (up ? 1 : -1);
}

/** What Up and Down use in a chat or thread. */
export type Recall = {
  /** The member's earlier messages there as they are now, read at each press. */
  earlier: () => Earlier;
  /**
   * The first Up over a draft: `text` in its place, the draft, text and files, kept as the newest
   * recovery copy, also when it holds the same words, so nothing typed is lost; false, changing
   * nothing, when the storage refuses the copy.
   */
  over: (text: string) => boolean;
  /**
   * Down past the newest: that copy comes back as the draft, in place of the message shown; false,
   * changing nothing, when the storage refuses it.
   */
  back: () => boolean;
};

/** The draft a message box edits, told apart by identity rather than by its words. */
export type DraftBox = {
  /** The draft's revision as rendered: a new one after each change, also to the same words. */
  revision: number;
  /** The revision now, also after a write this render has not seen yet. */
  now: () => number;
};
