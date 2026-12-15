// Up in an empty message box brings back the member's earlier messages in this chat or thread, as
// Claude Desktop and ChatGPT desktop do: read from the turns the window holds at each press, so
// there is no store of its own. Up and Use again write the draft; a long message's write waits on
// its file's read and goes ahead only if nothing else happened to the draft meanwhile.
import type { Turn } from "@yourterms/protocol";
import { useEffect, useRef } from "react";
import type { MessageKey } from "../messages.ts";
import type { FileRead } from "./Files.tsx";
import type { UserItem } from "./Turn.tsx";

/** How many of the latest turns Up reads, so a press costs the same however many are loaded. */
const RECALL_TURNS = 50;

/**
 * The member's messages in the latest 50 of `turns` (oldest first), newest first: text only, so
 * none deleted or without words, and a message that repeats the one after it once.
 */
export function earlierMessages(turns: readonly Turn[]): UserItem[] {
  const found: UserItem[] = [];
  const from = Math.max(turns.length - RECALL_TURNS, 0);
  for (let at = turns.length - 1; at >= from; at--) {
    const items = turns.at(at)?.items ?? [];
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items.at(index);
      if (item?.type !== "userMessage" || item.deleted || item.text === "")
        continue;
      if (!repeats(item, found.at(-1))) found.push(item);
    }
  }
  return found;
}

/**
 * The same message sent again: the same text, and for a long one saved as a file (whose text is its
 * preview) a file of the same size, since each send saves its own file.
 */
function repeats(item: UserItem, newer: UserItem | undefined): boolean {
  return newer?.text === item.text && newer.file?.size === item.file?.size;
}

/**
 * Where Up (`up`) or Down goes in `list`, the messages as they are now, from the message shown
 * (`shown`: its ID, and the newest message's when it was shown; none: Up starts at the newest): its
 * place, -1 for the empty box. Null once the conversation changed under it, by a message sent or
 * the one shown gone, which ends the stepping.
 */
export function stepTo(
  list: readonly UserItem[],
  shown: { id: string; newest: string } | null,
  up: boolean,
): number | null {
  if (shown === null) return list.length > 0 ? 0 : null;
  if (list[0]?.id !== shown.newest) return null;
  const from = list.findIndex(({ id }) => id === shown.id);
  if (from < 0) return null;
  return from + (up ? 1 : -1);
}

/** The draft a message box edits, told apart by identity rather than by its words. */
export type DraftBox = {
  /** The draft's revision as rendered: a new one after each change, also to the same words. */
  revision: number;
  /** The revision now, also after a write this render has not seen yet. */
  now: () => number;
  /** Marks the draft as about to be written once a read ends; returns its new revision. */
  claim: () => number;
};

/**
 * Writes that wait on a read: `start` claims the draft and returns the check to make once the read
 * ends, true only while this box is still mounted on the same draft and nothing changed or claimed
 * it since (an edit, a send, another Use again or Up). Otherwise the read's result is dropped, so
 * it never lands in another chat's draft or over what the member did meanwhile.
 */
export function usePendingWrite(box: DraftBox): () => () => boolean {
  const latest = useRef(box);
  latest.current = box;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return () => {
    const revision = latest.current.claim();
    return () => mounted.current && latest.current.now() === revision;
  };
}

/**
 * A message's whole text: a long one the host saved as a file is read from it, as Put back in
 * message box reads it; why not, when that read fails.
 */
export async function wholeText(
  item: UserItem,
  read: (fileId: string) => Promise<FileRead>,
): Promise<{ text: string } | { error: MessageKey }> {
  if (item.file === undefined) return { text: item.text };
  const got = await read(item.file.id);
  return "error" in got ? got : { text: new TextDecoder().decode(got.bytes) };
}
