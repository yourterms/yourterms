// Forward message…: a message of one of the host's conversations sent to an agent's chat, frozen as
// it was then, with copies of its files for the agent it goes to, as Slack's forward quotes the
// original in a card.
import { randomUUID } from "node:crypto";
import {
  type AgentFile,
  type ForwardedMessage,
  type Item,
  MAX_ATTACHMENTS,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import { RequestError } from "./request-error.ts";
import type { Store } from "./store.ts";

export type Forward = {
  forwarded: ForwardedMessage;
  /** The original's files, copied for the receiving agent: the forwarding message's attachments. */
  copies: { file: AgentFile; data: Uint8Array }[];
  /** The copies as the message's `attachments`, absent when there are none. */
  attachments: AgentFile[] | undefined;
};

/** How a sender shows: a name and a colour. */
type Author = ForwardedMessage["author"];

/**
 * The message `itemId` of the thread `source` as a forward: who wrote it, as the member (`member`,
 * the client's profile) or the agent showed then, its whole text, when and where, and its files
 * copied, each into a folder of its own as an upload is, so deleting the original or its thread
 * leaves the forward as it was. The agent's message is its part of the turn (`agentReply`). A
 * forward of a forward is the member's message with its note, keeping the message it quoted as its
 * own `forwarded`, one level deep, whose files it carries.
 */
export function forwardOf(
  store: Store,
  source: Thread,
  itemId: string,
  member: Author,
): Forward {
  const agent =
    source.agentId === null ? undefined : store.agent(source.agentId);
  const found = store.item(source.id, itemId);
  const turn = found && store.turn(found.turnId)?.turn;
  const message = found?.item;
  if (
    agent === undefined ||
    turn === undefined ||
    (message?.type !== "userMessage" && message?.type !== "agentMessage") ||
    (message.type === "userMessage" && message.deleted)
  )
    throw new RequestError("not_found", "No message with that ID to forward.");
  const { text, files, at } =
    message.type === "userMessage"
      ? {
          text: memberText(store, message),
          files: message.attachments ?? [],
          at: message.at ?? turn.startedAt,
        }
      : agentReply(turn, itemId);
  const nested = message.type === "userMessage" ? message.forwarded : undefined;
  const copies = copiesOf(store, files);
  return {
    forwarded: {
      sender: message.type === "userMessage" ? "member" : "agent",
      author:
        message.type === "userMessage"
          ? member
          : { name: agent.name, color: agent.color },
      agent: { id: agent.id, name: agent.name, color: agent.color },
      threadId: source.id,
      turnId: turn.id,
      itemId,
      inThread: source.parent !== null,
      text,
      at,
      ...(nested !== undefined && { forwarded: quoteOf(nested) }),
    },
    copies,
    attachments:
      copies.length === 0 ? undefined : copies.map(({ file }) => file),
  };
}

/** A forward's card without the quote it holds, to nest in another one level deep. */
function quoteOf(forwarded: ForwardedMessage) {
  const { forwarded: _, ...quote } = forwarded;
  return quote;
}

/** The characters of a forward's quoted texts, which the model reads after the note. */
export function quotedLength(forwarded: ForwardedMessage | undefined): number {
  if (forwarded === undefined) return 0;
  return forwarded.text.length + (forwarded.forwarded?.text.length ?? 0);
}

/**
 * The agent's message holding the text `itemId`: the texts of its part of the turn joined by a
 * blank line, as Copy text joins them, the files the agent shared there, and when its first text
 * began, not the turn.
 */
function agentReply(turn: Turn, itemId: string) {
  const part = replyPart(turn.items, itemId);
  const said = part.filter(
    (item): item is Extract<Item, { type: "agentMessage" }> =>
      item.type === "agentMessage" && item.text !== "",
  );
  return {
    text: said.map(({ text }) => text).join("\n\n"),
    files: part.flatMap((item) =>
      item.type === "sharedFile" ? [item.file] : [],
    ),
    at: said[0]?.at ?? turn.startedAt,
  };
}

/**
 * The part of a turn's reply that holds the item `itemId`: its items between the member's messages
 * around it, as the app splits a reply where the member steered into it.
 */
function replyPart(items: Item[], itemId: string): Item[] {
  const at = items.findIndex(({ id }) => id === itemId);
  const start = items.findLastIndex(
    (item, index) => index < at && item.type === "userMessage",
  );
  const end = items.findIndex(
    (item, index) => index > at && item.type === "userMessage",
  );
  return items.slice(start + 1, end === -1 ? undefined : end);
}

/** A member's message whole: a long one from the file it was saved as. */
function memberText(
  store: Store,
  message: Extract<Item, { type: "userMessage" }>,
): string {
  const stored =
    message.file === undefined ? undefined : store.storedFile(message.file.id);
  return stored === undefined
    ? message.text
    : new TextDecoder().decode(stored.data);
}

/** New files with the bytes of `files`, at most as many as a message carries. */
function copiesOf(store: Store, files: AgentFile[]): Forward["copies"] {
  if (files.length > MAX_ATTACHMENTS)
    throw new RequestError(
      "invalid_params",
      `That message has more files than the ${MAX_ATTACHMENTS} a message carries.`,
    );
  return files.map((original) => {
    const stored = store.storedFile(original.id);
    if (stored === undefined)
      throw new RequestError("not_found", "A file of that message is gone.");
    const id = randomUUID();
    return {
      file: {
        ...stored.file,
        id,
        path: `/workspace/attachments/${id}/${stored.file.name}`,
      },
      data: stored.data,
    };
  });
}
