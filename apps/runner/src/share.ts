// Sharing to the chat: a thread's message added to its agent's chat, the member's reply sent
// to the chat as well or a result the thread's agent posts there; and the message that starts a
// thread with Start a thread, which the chat holds as the thread's top.

import { randomUUID } from "node:crypto";
import type { Item, Thread, Turn } from "@yourterms/protocol";
import type { Clock } from "./runner.ts";
import { lastMessage, type Store } from "./store.ts";

export function chatSharing({
  store,
  clock,
  requireThread,
  instructionsOf,
}: {
  store: Store;
  clock: Clock;
  requireThread: (threadId: string) => Thread;
  /** The project instructions a turn accepted now runs under. */
  instructionsOf: (projectId: string | null) => string;
}) {
  /**
   * Adds a message to the chat `chatId`, as a turn of the chat's own that no model call
   * answers, so the chat's context holds it from its next request on: `item`, the member's reply
   * sent to the chat as well or a result the thread's agent posted, which names the thread's own
   * item, or the message that starts a thread, whose turn carries the member's own submission ID
   * (`submissionId`), so an app that lost the answer finds its send in the chat, or a routine's run
   * summary. The chat's line and last message move with it. Call inside a transaction.
   */
  function toChat(
    chatId: string,
    item: Extract<Item, { type: "userMessage" | "agentMessage" }>,
    now: number,
    submissionId: string = randomUUID(),
  ): void {
    const chat = requireThread(chatId);
    const turn: Turn = {
      id: randomUUID(),
      submissionId,
      modelId: chat.modelId,
      items: item.type === "userMessage" ? [item] : [],
      startedAt: now,
      status: "inProgress",
    };
    store.append(chat.id, { type: "turn/started", turn });
    if (item.type === "agentMessage") {
      store.append(chat.id, { type: "item/started", turnId: turn.id, item });
      store.append(chat.id, { type: "item/completed", turnId: turn.id, item });
    }
    const { items: _, ...header } = turn;
    store.append(chat.id, {
      type: "turn/completed",
      turn: { ...header, status: "completed", completedAt: now },
    });
    store.saveTurnContext(turn.id, instructionsOf(chat.projectId));
    // A routine's summary shows as the routine's name, with its text once it has one, such as a
    // refused run's reason or a quiet run's alert, as `summarise` shows a run's result.
    const routine = item.type === "agentMessage" ? item.routine : undefined;
    store.textsFrom({ preview: item.id });
    store.append(chat.id, {
      type: "thread/updated",
      thread: {
        ...chat,
        lastActivityAt: now,
        lastMessage: lastMessage(
          item.type === "userMessage" ? "member" : "agent",
          routine === undefined
            ? item.text
            : item.text === ""
              ? routine.name
              : `${routine.name}: ${item.text}`,
        ),
      },
    });
  }

  /** The chat a thread on a message hangs in. */
  function chatOf(thread: Thread): string {
    if (thread.parent === null) throw new Error(`${thread.id} has no chat`);
    return thread.parent.threadId;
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
  function post(threadId: string, text: string, itemId: string): void {
    store.transaction(() =>
      toChat(
        chatOf(requireThread(threadId)),
        {
          type: "agentMessage",
          id: randomUUID(),
          text,
          fromThread: { threadId, itemId },
        },
        clock.now(),
      ),
    );
  }

  return { reply, post, toChat };
}
