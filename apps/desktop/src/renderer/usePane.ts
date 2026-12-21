// One pane beside the agent's chat. Each new draft has its own identity, even when two begin
// at the same message. Only accepting that draft's first send can turn it into a saved thread.

import type {
  Item,
  MessageRef,
  ModelSelection,
  Thread,
  ThreadParentItem,
  Turn,
} from "@yourterms/protocol";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PaneOf } from "./Conversation.tsx";
import { systemLineOf } from "./chat/Turn.tsx";
import { busyOf, type ThreadList } from "./chat/waiting.ts";
import type { ThreadDraft } from "./drafts.ts";
import { type MessageKey, t } from "./messages.ts";
import type { RunnerState, RunnerStore } from "./runner/store.ts";
import { useStable } from "./useStable.ts";

type Pane = {
  chatId: string;
  // Stable across acceptance, so typing in the next message keeps focus and caret.
  key: string;
  threadId: string | null;
  draft?: ThreadDraft;
  parent?: ThreadParentItem;
  source?: Thread;
  // Which connection last supplied this draft's original, or the error reading it.
  checked?: number;
  lookupError?: MessageKey;
};

export function sourceDeleted(state: RunnerState, ref: MessageRef) {
  return state.gone[ref.threadId] || state.deleted[ref.itemId];
}

// Saved threads can outlive their original. A continuation draft still needs it for
// its first send, even after reloading the window has lost the deletion event.
function draftIssue(
  state: RunnerState,
  pane: Pane | null,
): MessageKey | undefined {
  if (!pane?.draft?.parentRef) return;
  if (sourceDeleted(state, pane.draft.parentRef)) return "thread.sourceGone";
  if (pane.checked !== state.readies) return "thread.checkingSource";
  const { parent, lookupError } = pane;
  if (lookupError && lookupError !== "host.notFound") return lookupError;
  if (
    !parent ||
    (parent.type === "userMessage" && parent.deleted) ||
    parent.type === "routine" ||
    (parent.type === "agentMessage" && parent.routine?.threadId)
  )
    return "thread.sourceGone";
}

function sourceOf(state: RunnerState, pane: Pane | null) {
  const paneOpen = pane?.threadId ? state.open[pane.threadId] : undefined;
  const issue = draftIssue(state, pane);
  const ref = paneOpen?.thread
    ? paneOpen.thread.parent
    : pane?.draft?.parentRef;
  const parentRef = ref && !issue && !state.gone[ref.threadId] ? ref : null;
  const parent = parentRef ? asParent(paneOpen?.parent ?? pane?.parent) : null;
  return { paneOpen, parentRef, parent, issue };
}

export function usePane(
  state: RunnerState,
  store: RunnerStore,
  chatId: string | null,
  paneEditor: React.RefObject<HTMLTextAreaElement | null>,
  bind: (
    runnerId: string,
    chatId: string,
    draftId: string,
    threadId: string,
  ) => void,
) {
  const [pane, setPane] = useState<Pane | null>(null);
  if (
    pane &&
    (state.gone[pane.chatId] || (pane.threadId && state.gone[pane.threadId]))
  )
    setPane(null);
  const shownPane = pane?.chatId === chatId ? pane : null;
  const paneThreadId = shownPane?.threadId ?? null;
  const { paneOpen, parentRef, parent, issue } = sourceOf(state, shownPane);

  // Explicit opens focus the composer. Results, changes from another window and late
  // acknowledgements never open or focus a pane.
  const focusAfterChange = useRef<(() => void) | null>(null);
  useEffect(() => {
    focusAfterChange.current?.();
    focusAfterChange.current = null;
  });
  const openPane = useStable((next: Pane, focus: boolean) => {
    const previous = paneEditor.current;
    setPane(next);
    if (next.threadId !== null) store.acknowledgeThread(next.threadId);
    focusAfterChange.current = () => {
      const box = paneEditor.current;
      if (!focus || !box) return;
      box.focus();
      // Continue a moved or reopened draft at its end. The same editor keeps its selection.
      if (box !== previous)
        box.setSelectionRange(box.value.length, box.value.length);
    };
  });
  const openThread = useStable(
    (id: string, chat: string, focus: boolean = false) =>
      openPane({ chatId: chat, key: id, threadId: id }, focus),
  );
  const openDraft = useStable(
    (draft: ThreadDraft, message?: ThreadParentItem) => {
      const { id: key, chatId, parentRef } = draft;
      const source = parentRef
        ? (state.open[parentRef.threadId]?.thread ?? undefined)
        : undefined;
      openPane(
        {
          chatId,
          key,
          threadId: null,
          draft,
          parent: message,
          source,
          checked: message && state.readies,
        },
        true,
      );
    },
  );
  // A local branch draft stores just a reference. Refresh it on reopen and reconnect, and follow
  // model changes on its source even when the pane now covers that conversation.
  const sourceRef = shownPane?.draft?.parentRef;
  const readies = state.readies;
  useEffect(() => {
    if (!sourceRef || !readies) return;
    const { threadId } = sourceRef;
    const heard = (source?: Thread) => {
      if (source?.id === threadId)
        setPane((current) =>
          current?.draft?.parentRef === sourceRef
            ? { ...current, source }
            : current,
        );
    };
    void store.threadHeader(threadId).then(heard);
    return store.onHeader(heard);
  }, [store, sourceRef, readies]);
  useEffect(() => {
    if (!sourceRef || !readies || issue !== "thread.checkingSource") return;
    const { threadId, itemId } = sourceRef;
    let active = true;
    void store.loadTurns({ threadId, holding: itemId }).then((page) => {
      if (!active) return;
      const item =
        typeof page === "string"
          ? null
          : asParent(
              page.turns
                .flatMap((turn) => turn.items)
                .find((each) => each.id === itemId),
            );
      setPane((current) =>
        current?.draft?.parentRef === sourceRef
          ? {
              ...current,
              checked: readies,
              parent: item ?? undefined,
              lookupError: typeof page === "string" ? page : undefined,
            }
          : current,
      );
    });
    return () => {
      active = false;
    };
  }, [store, sourceRef, readies, issue]);
  const started = state.started;
  const runnerId = state.runnerId;
  useLayoutEffect(() => {
    if (!runnerId) return;
    for (const [id, accepted] of Object.entries(started)) {
      bind(runnerId, accepted.chatId, id, accepted.threadId);
      store.takeStarted(id);
      setPane((current) =>
        current?.draft?.id === id
          ? { ...current, threadId: accepted.threadId, draft: undefined }
          : current,
      );
    }
  }, [bind, runnerId, started, store]);

  const known = chatId ? state.open[chatId]?.threads : undefined;
  const lines = useMemo(() => linesOf(known ?? []), [known]);
  const childLines = useMemo(
    () => linesOf(paneOpen?.threads ?? []),
    [paneOpen?.threads],
  );
  const paneLine = usePaneLine(
    state,
    parentRef?.threadId ?? null,
    parent,
    lines,
    parentRef?.itemId ?? null,
  );
  const navigation = useMemo(() => {
    if (chatId === null) return undefined;
    return {
      onNew: () =>
        openDraft({ chatId, id: crypto.randomUUID(), parentRef: null }),
      onDraft: openDraft,
      onOpen: (id: string) => openThread(id, chatId, true),
      onLoad: async (after: string | null, failed?: boolean) =>
        store.threadsOnChat(chatId, after, failed),
      onHeader: (listener: (thread: Thread) => void) =>
        store.onHeader((thread) => {
          if (thread.ownerChatId === chatId) listener(thread);
        }),
      onRename: (id: string, title: string) =>
        store.updateThread(id, { title }),
      onMarkUnread: (id: string) => store.updateThread(id, { unread: true }),
      onDelete: (id: string) => store.deleteThread(id),
    };
  }, [chatId, openDraft, openThread, store]);
  const inConversation = useMemo(
    () => (threadId: string | null, links: Lines, itemId?: string) => {
      if (!chatId || !threadId || !navigation) return undefined;
      return {
        ...navigation,
        get: (id: string) => links.byId.get(id),
        on: (id: string) => links.byMessage.get(id),
        taken: (id: string) => links.byMessage.has(id) || id === itemId,
        gone: (id: string) => Boolean(state.gone[id]),
        parentLine: (id: string) => links.byId.get(id)?.title,
        onReply: (message: ThreadParentItem) =>
          openDraft(
            {
              chatId,
              id: crypto.randomUUID(),
              parentRef: { threadId, itemId: message.id },
            },
            message,
          ),
      };
    },
    [chatId, navigation, openDraft, state.gone],
  );
  const mainItem =
    parentRef?.threadId === chatId ? parentRef?.itemId : undefined;
  const threads = useMemo(
    () => inConversation(chatId, lines, mainItem),
    [chatId, lines, mainItem, inConversation],
  );
  const paneThreads = useMemo(
    () => inConversation(paneThreadId, childLines),
    [paneThreadId, childLines, inConversation],
  );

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
    announcement:
      paneThreadId && shownPane?.key !== paneThreadId
        ? t("thread.started")
        : "",
    threads,
    paneThreads,
    threadList,
    close() {
      setPane(null);
    },
    openThread,
    paneOf(chatFocus: () => HTMLElement | null): PaneOf | undefined {
      if (shownPane === null) return undefined;
      const close = () => {
        // In a narrow window the chat is still hidden until the pane unmounts.
        focusAfterChange.current = () => chatFocus()?.focus();
        setPane(null);
      };
      const { threadId, draft } = shownPane;
      return {
        parent:
          parent?.type === "userMessage" && state.deleted[parent.id]
            ? { type: "userMessage", id: parent.id, text: "", deleted: true }
            : parent,
        parentRef,
        source: shownPane.source,
        draft,
        selection: draft?.selection,
        onSelect: (selection: ModelSelection) =>
          setPane((current) =>
            current?.draft && current.key === shownPane.key
              ? { ...current, draft: { ...current.draft, selection } }
              : current,
          ),
        sourceIssue: draft &&
          issue && {
            reason: issue,
            action:
              issue === "thread.sourceGone"
                ? {
                    label: "composer.moveThread",
                    run: () => openDraft({ ...draft, parentRef: null }),
                  }
                : issue === "thread.checkingSource"
                  ? undefined
                  : { label: "runner.tryAgain", run: () => openDraft(draft) },
          },
        line: paneLine,
        onDeleteParent: (itemId: string) =>
          parentRef
            ? store.deleteMessage(parentRef.threadId, itemId)
            : Promise.resolve(null),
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

type Lines = ReturnType<typeof linesOf>;

/** The loaded messages' recent branches, identified by thread, never by title. */
function linesOf(threads: Thread[]) {
  const byMessage = new Map<string, Thread[]>();
  const byId = new Map<string, Thread>();
  for (const thread of threads) {
    byId.set(thread.id, thread);
    const item = thread.parent?.itemId;
    if (item) byMessage.set(item, [...(byMessage.get(item) ?? []), thread]);
  }
  return { byMessage, byId };
}

/**
 * An item of a type a thread can hang on (the protocol's `THREAD_PARENT_TYPES`), or null for
 * anything else; the runner checked the rest of the rule (`isThreadParent`) as the thread started.
 */
function asParent(item: Item | null | undefined): ThreadParentItem | null {
  switch (item?.type) {
    case "routine":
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
