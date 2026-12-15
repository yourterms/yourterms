// Up in an empty message box brings back the member's earlier messages in this chat or thread, as
// Claude Desktop and ChatGPT desktop do: read from the turns the window holds at each press, so
// there is no store of its own, and a message deleted, even while Up steps through them, is passed
// over.
import type { Turn } from "@yourterms/protocol";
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
 * (none: Up starts at the newest): its place, -1 for the empty box. The message shown is found by
 * its ID; deleted since, its place (`at`) goes to the one before it.
 */
export function stepTo(
  list: readonly UserItem[],
  shown: { id: string; at: number } | null,
  up: boolean,
): number {
  if (shown === null) return 0;
  const from = list.findIndex(({ id }) => id === shown.id);
  if (from >= 0) return from + (up ? 1 : -1);
  return up ? shown.at : shown.at - 1;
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
