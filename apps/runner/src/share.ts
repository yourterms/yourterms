// Sharing to the chat: a thread's message added to its agent's chat, the member's reply sent
// to the chat as well or a result the thread's agent posts there; and the message that starts a
// thread with Start a thread, which the chat holds as the thread's top.

import { randomUUID } from "node:crypto";
import {
  type Item,
  type ModelSelection,
  selectionOf,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import type { Clock } from "./runner.ts";
import { lastMessage, type Store } from "./store.ts";

export function chatSharing({
  store,
  clock,
  requireThread,
}: {
  store: Store;
  clock: Clock;
  requireThread: (threadId: string) => Thread;
}) {
  /** A shared message or routine report keeps the search setting of its original turn. */
  function copiedTurn(item: Item): string | undefined {
    if ("fromThread" in item && item.fromThread !== undefined)
      return store.turnIdOf(item.fromThread.threadId, item.fromThread.itemId);
    return item.type === "agentMessage" ? item.routine?.turnId : undefined;
  }

  /**
   * Adds a message to the chat `chatId`, as a turn of the chat's own that no model call
   * answers, so the chat's context holds it from its next request on: `item`, the member's reply
   * sent to the chat as well or a result the thread's agent posted, which names the thread's own
   * item, or the message that starts a thread, whose turn carries the member's own submission ID
   * (`submissionId`), so an app that lost the answer finds its send in the chat; a run's quote, with
   * the run's `work` before it and its turn from when the run `startedAt`; or a routine's own line,
   * which moves neither the chat's line nor its last message. The chat's line and last message move
   * with the others. Call inside a transaction.
   */
  function toChat(
    chatId: string,
    item: Extract<Item, { type: "userMessage" | "agentMessage" | "routine" }>,
    now: number,
    submissionId: string = randomUUID(),
    work: Item[] = [],
    source?: ModelSelection & { startedAt?: number },
  ): void {
    const chat = requireThread(chatId);
    const turn: Turn = {
      id: randomUUID(),
      submissionId,
      ...selectionOf(source ?? chat),
      items: item.type === "userMessage" ? [item] : [],
      startedAt: source?.startedAt ?? now,
      status: "inProgress",
    };
    store.append(chat.id, { type: "turn/started", turn }, copiedTurn(item));
    for (const each of item.type === "userMessage" ? [] : [...work, item]) {
      store.append(chat.id, {
        type: "item/started",
        turnId: turn.id,
        item: each,
      });
      store.append(chat.id, {
        type: "item/completed",
        turnId: turn.id,
        item: each,
      });
    }
    const { items: _, ...header } = turn;
    store.append(chat.id, {
      type: "turn/completed",
      turn: { ...header, status: "completed", completedAt: now },
    });
    store.saveTurnContext(turn.id);
    // A routine's line is a system line, silent: the chat's preview and activity stay.
    if (item.type === "routine") return;
    store.textsFrom({ preview: item.id });
    store.append(chat.id, {
      type: "thread/updated",
      thread: {
        ...chat,
        lastActivityAt: now,
        lastMessage: lastMessage(
          item.type === "userMessage" ? "member" : "agent",
          previewOf(item),
        ),
      },
    });
  }

  /** Results shared explicitly go to the agent's main chat at every depth. */
  function chatOf(thread: Thread): string {
    if (thread.ownerChatId === undefined)
      throw new Error(`${thread.id} has no chat`);
    return thread.ownerChatId;
  }

  /**
   * The member's message in the thread, sent to its chat as well: a copy there with its files and
   * whole text, naming the message in the thread. The files stay the thread's until the thread is
   * deleted, when the chat's copy keeps them (`Store.deleteThread`). Call inside the transaction
   * that makes the message.
   */
  function reply(
    thread: Thread,
    message: Extract<Item, { type: "userMessage" }>,
    text: string,
    now: number,
  ): void {
    const { attachments, file } = message;
    const copy: Extract<Item, { type: "userMessage" }> = {
      type: "userMessage",
      id: randomUUID(),
      text: message.text,
      ...(attachments !== undefined && { attachments }),
      ...(file !== undefined && { file }),
      fromThread: { threadId: thread.id, itemId: message.id },
    };
    toChat(chatOf(thread), copy, now);
    if (file !== undefined) store.indexText(chatOf(thread), copy.id, text);
  }

  /**
   * A result the thread's agent posts to its chat with `post_to_chat`: the agent's message
   * there, naming the call `itemId` in the thread.
   */
  function post(thread: Thread, text: string, itemId: string): void {
    store.transaction(() =>
      toChat(
        chatOf(thread),
        {
          type: "agentMessage",
          id: randomUUID(),
          text,
          fromThread: { threadId: thread.id, itemId },
        },
        clock.now(),
        undefined,
        [],
        thread,
      ),
    );
  }

  return { reply, post, toChat };
}

/**
 * A message's text as its chat's preview shows it: a routine's run post as the routine's name, with
 * its reply's text after it.
 */
function previewOf(
  item: Extract<Item, { type: "userMessage" | "agentMessage" }>,
): string {
  const routine = item.type === "agentMessage" ? item.routine : undefined;
  if (routine === undefined) return item.text;
  return item.text === "" ? routine.name : `${routine.name}: ${item.text}`;
}
