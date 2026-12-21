// The thread pane beside a chat: which thread it shows, and the chat's thread lines.

import {
  type Item,
  plainText,
  type Thread,
  type ThreadParentItem,
  type Turn,
} from "@yourterms/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaneOf } from "./Conversation.tsx";
import { systemLineOf } from "./chat/Turn.tsx";
import { busyOf, type ThreadList } from "./chat/waiting.ts";
import { t } from "./messages.ts";
import { replyPlace } from "./runner/sends.ts";
import type { RunnerState, RunnerStore } from "./runner/store.ts";
import { useStable } from "./useStable.ts";

/**
 * The thread pane: its chat, the message its thread hangs on (unknown for one a search opened),
 * the thread once it has one, and the message as Reply in thread found it.
 */
type Pane = {
  chatId: string;
  itemId: string | null;
  threadId: string | null;
  parent: ThreadParentItem | null;
};

// The thread pane of the chat `chatId`, bound to its thread by ID once it has one: Reply in
// thread opens it on a message, before its thread exists, and it takes the thread made on that
// message, ours or another window's; a thread deleted while it shows closes it. The chat's lines
// come from the threads its loaded pages brought (`OpenThread.threads`), looked up by message, and
// the Threads list reads a page at a time, so nothing reads every thread.
export function usePane(
  state: RunnerState,
  store: RunnerStore,
  chatId: string | null,
  paneEditor: React.RefObject<HTMLTextAreaElement | null>,
) {
  const [pane, setPane] = useState<Pane | null>(null);
  // The thread the latest Start a thread opened, and how many have opened.
  const [started, setStarted] = useState<{ threadId: string; count: number }>({
    threadId: "",
    count: 0,
  });
  const shownPane = pane?.chatId === chatId ? pane : null;
  const known = chatId === null ? undefined : state.open[chatId]?.threads;
  const lines = useMemo(() => linesOf(known ?? []), [known]);
  if (pane?.threadId === null && pane.itemId !== null) {
    const made = lines.byMessage.get(pane.itemId);
    if (made !== undefined) setPane({ ...pane, threadId: made.id });
  }
  if (pane?.threadId != null && state.gone[pane.threadId]) setPane(null);
  const paneThreadId = shownPane?.threadId ?? null;
  const paneItemId = shownPane?.itemId ?? null;

  // Reply in thread focuses the pane's message box once the pane shows it; a search match opens
  // it without, so the member's typing stays in the search. Opening a thread, also the one the
  // pane shows, sees its failure.
  const focusPane = useRef(false);
  useEffect(() => {
    if (!focusPane.current || paneEditor.current === null) return;
    focusPane.current = false;
    paneEditor.current.focus();
  });
  const openPane = useStable((next: Pane, focus: boolean) => {
    setPane(next);
    if (next.threadId !== null) store.acknowledgeThread(next.threadId);
    focusPane.current = focus;
  });
  // Start a thread's send, once accepted, opens its thread here once, focus in its box, while
  // the member is still in the chat it went to; the store's record of it goes either way.
  const { started: accepted } = state;
  const openStarted = useStable(() => {
    for (const [id, { chatId: to, threadId }] of Object.entries(accepted)) {
      store.takeStarted(id);
      if (to !== chatId) continue;
      openPane(
        {
          chatId: to,
          itemId: lines.byId.get(threadId)?.parent?.itemId ?? null,
          threadId,
          parent: null,
        },
        true,
      );
      setStarted(({ count }) => ({ threadId, count: count + 1 }));
    }
  });
  useEffect(() => {
    if (Object.keys(accepted).length > 0) openStarted();
  }, [accepted, openStarted]);
  // The message a thread hangs on, from the chat's loaded turns as the store has them when asked,
  // also during the render of a chat just opened.
  const parentLine = useCallback(
    (threadId: string) => {
      const itemId = lines.byId.get(threadId)?.parent?.itemId;
      const turns =
        chatId === null ? null : store.getState().open[chatId]?.turns;
      const item = turns
        ?.flatMap((turn) => turn.items)
        .find(({ id }) => id === itemId);
      const parent = asParent(item);
      if (parent === null || chatId === null) return undefined;
      if (parent.type === "userMessage")
        return parent.deleted ? undefined : parent.text.split("\n")[0];
      if (parent.type === "agentMessage") return plainText(parent.text);
      return systemLineOf(
        parent,
        chatOf(store.getState(), chatId, (id) => lines.byMessage.has(id)),
      ).words;
    },
    [chatId, lines, store],
  );
  const paneParent = shownPane === null ? null : paneParentOf(state, shownPane);
  const paneLine = usePaneLine(state, chatId, paneParent, lines, paneItemId);
  const threads = useMemo(
    () =>
      chatId === null
        ? undefined
        : {
            on: (itemId: string) => lines.byMessage.get(itemId),
            taken: (itemId: string) =>
              lines.byMessage.has(itemId) || paneItemId === itemId,
            get: (id: string) => lines.byId.get(id),
            parentLine,
            onReply: (message: ThreadParentItem) =>
              openPane(
                {
                  chatId,
                  itemId: message.id,
                  threadId: lines.byMessage.get(message.id)?.id ?? null,
                  parent: message,
                },
                true,
              ),
            onOpen: (id: string) =>
              openPane(
                {
                  chatId,
                  itemId: lines.byId.get(id)?.parent?.itemId ?? null,
                  threadId: id,
                  parent: null,
                },
                true,
              ),
            onLoad: async (after: string | null, failed?: boolean) =>
              store.threadsOnChat(chatId, after, failed),
            onHeader: (listener: (thread: Thread) => void) =>
              store.onHeader((thread) => {
                if (thread.parent?.threadId === chatId) listener(thread);
              }),
            onRename: (id: string, title: string) =>
              store.updateThread(id, { title }),
            onMarkUnread: (id: string) =>
              store.updateThread(id, { unread: true }),
            onDelete: (id: string) => store.deleteThread(id),
          },
    [chatId, lines, parentLine, openPane, store, paneItemId],
  );
  // What the Threads tab knows apart from its pages, worked out once per change of the thread list
  // or of the threads deleted, not for a streamed reply.
  const threadList = useMemo<ThreadList | undefined>(
    () =>
      chatId === null
        ? undefined
        : {
            ...busyOf(state.threads, chatId),
            gone: state.gone,
            readies: state.readies,
          },
    [chatId, state.threads, state.gone, state.readies],
  );
  return {
    shownPane,
    paneThreadId,
    /**
     * For a polite live region the window keeps: Thread started while a started thread's pane
     * shows, else nothing; each start's text differs from the one before (a no-break space every
     * other time), so it is said every time.
     */
    announcement:
      shownPane !== null && shownPane.threadId === started.threadId
        ? `${t("thread.started")}${started.count % 2 === 0 ? "\u00a0" : ""}`
        : "",
    threads,
    threadList,
    /** Closes the pane. */
    close() {
      setPane(null);
    },
    /** Opens the thread `threadId` of the chat `chatId` in the pane, for a search match there. */
    openThread(threadId: string, chat: string) {
      openPane({ chatId: chat, itemId: null, threadId, parent: null }, false);
    },
    /** What the pane's conversation adds; `chatFocus` gives where focus goes back in the chat. */
    paneOf(chatFocus: () => HTMLElement | null): PaneOf | undefined {
      if (shownPane === null) return undefined;
      const close = () => {
        setPane(null);
        chatFocus()?.focus();
      };
      const { threadId, chatId } = shownPane;
      const parent = paneParent;
      return {
        parent:
          parent?.type === "userMessage" && state.deleted[parent.id]
            ? { type: "userMessage", id: parent.id, text: "", deleted: true }
            : parent,
        line: paneLine,
        onDeleteParent: (itemId: string) => store.deleteMessage(chatId, itemId),
        itemId: shownPane.itemId,
        parentRef:
          shownPane.itemId === null
            ? null
            : { threadId: shownPane.chatId, itemId: shownPane.itemId },
        onClose: close,
        // The thread's deletion closes its pane, and the dialog with it, as it reaches the window
        // (`gone`), on its event or the answer, whichever comes first; the answer touches no pane
        // the member opened since. Focus in the dialog goes back to the chat as it goes.
        onDelete: threadId === null ? null : () => store.deleteThread(threadId),
        afterDelete: chatFocus,
        onRename:
          threadId === null
            ? null
            : (title: string) => store.updateThread(threadId, { title }),
      };
    },
  };
}

/**
 * The pane's message, from the thread's snapshot wherever the chat's loaded turns end, and so its
 * deletion since, else as Reply in thread found it.
 */
function paneParentOf(state: RunnerState, pane: Pane): ThreadParentItem | null {
  return (
    (pane.threadId === null
      ? null
      : asParent(state.open[pane.threadId]?.parent)) ?? pane.parent
  );
}

/**
 * A system line's icon and words, when the pane's message is one (`systemLineOf`), kept across
 * renders by `paneLineCache`.
 */
function usePaneLine(
  state: RunnerState,
  chatId: string | null,
  parent: ThreadParentItem | null,
  lines: Lines,
  paneItemId: string | null,
) {
  const [line] = useState(paneLineCache);
  return line(
    parent,
    chatId === null ? undefined : (state.open[chatId]?.turns ?? undefined),
    lines,
    paneItemId,
    state.agents?.find((agent) => agent.chatId === chatId)?.name ?? "",
  );
}

/**
 * The pane's system line, worked out again only when its message, the chat's threads, the pane's
 * item, the agent's name or which of the chat's turns are loaded change: a streamed frame of the
 * chat's reply, or of the thread's, gives the chat a new list of turns but leaves the settled ones
 * the line reads, so it reads no history.
 */
export function paneLineCache() {
  let last: {
    key: unknown[];
    line: ReturnType<typeof systemLineOf> | null;
  } | null = null;
  return (
    parent: ThreadParentItem | null,
    turns: Turn[] | undefined,
    lines: Lines,
    paneItemId: string | null,
    agentName: string,
  ) => {
    const key = [
      parent,
      turns?.length,
      turns?.[0]?.id,
      lines,
      paneItemId,
      agentName,
    ];
    if (last?.key.every((each, index) => each === key[index])) return last.line;
    const line =
      parent === null ||
      parent.type === "userMessage" ||
      parent.type === "agentMessage"
        ? null
        : systemLineOf(parent, {
            turns,
            isTaken: (id) => lines.byMessage.has(id) || id === paneItemId,
            agentName,
          });
    last = { key, line };
    return line;
  };
}

/** What a system line a thread hangs on names, from the chat's loaded turns (`systemLineOf`). */
function chatOf(
  state: RunnerState,
  chatId: string,
  isTaken: (itemId: string) => boolean,
) {
  return {
    turns: state.open[chatId]?.turns ?? undefined,
    isTaken,
    agentName:
      state.agents?.find((agent) => agent.chatId === chatId)?.name ?? "",
  };
}

type Lines = ReturnType<typeof linesOf>;

/** The threads a chat's pages brought, by the message each hangs on and by ID. */
function linesOf(threads: Thread[]) {
  const byMessage = new Map<string, Thread>();
  const byId = new Map<string, Thread>();
  for (const thread of threads) {
    byId.set(thread.id, thread);
    if (thread.parent) byMessage.set(thread.parent.itemId, thread);
  }
  return { byMessage, byId };
}

/**
 * Whose draft the thread pane holds: its message's, before and after the thread exists, so a pane
 * bound to the thread another window made on that message keeps what the member typed; a pane a
 * search opened on its thread alone takes the message once the thread's snapshot names it.
 */
export function paneDraftId(state: RunnerState, pane: Pane): string {
  const itemId =
    pane.itemId ??
    (pane.threadId === null
      ? null
      : state.open[pane.threadId]?.thread?.parent?.itemId);
  return itemId == null ? (pane.threadId ?? "") : replyPlace(itemId);
}

/**
 * An item of a type a thread can hang on (the protocol's `THREAD_PARENT_TYPES`), or null for
 * anything else; the runner checked the rest of the rule (`isThreadParent`) as the thread started.
 */
function asParent(item: Item | null | undefined): ThreadParentItem | null {
  switch (item?.type) {
    case "userMessage":
    case "agentMessage":
    case "compaction":
    case "wake":
    case "memoryChanged":
    case "skillChanged":
    case "skillNotCleared":
      return item;
    default:
      return null;
  }
}
