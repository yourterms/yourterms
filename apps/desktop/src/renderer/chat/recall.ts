// Up in an empty message box brings back the member's earlier messages in this chat or thread, as
// Claude Desktop and ChatGPT desktop do: read from the turns the window already holds, so there is
// no store of its own, and deleting a message or the chat takes it out of recall too.
import type { Turn } from "@yourterms/protocol";
import type { MessageKey } from "../messages.ts";
import type { FileRead } from "./Files.tsx";
import type { UserItem } from "./Turn.tsx";

/** How many earlier messages Up reaches back. */
const RECALL_LIMIT = 50;

/**
 * The member's messages in `turns` (oldest first), newest first: text only, so none deleted or
 * without words; a message that repeats the one after it once; at most 50. One backwards walk
 * that stops at the 50th, whatever the chat's length.
 */
export function earlierMessages(turns: readonly Turn[]): UserItem[] {
  const found: UserItem[] = [];
  for (let at = turns.length - 1; at >= 0; at--) {
    const items = turns.at(at)?.items ?? [];
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items.at(index);
      if (item?.type !== "userMessage" || item.deleted || item.text === "")
        continue;
      const newer = found.at(-1);
      if (newer?.text === item.text && newer.file?.id === item.file?.id)
        continue;
      found.push(item);
      if (found.length === RECALL_LIMIT) return found;
    }
  }
  return found;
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
