// One conversation, the agent's chat or a thread in the pane, with its draft, files, sends, Stop
// and cards, and what it reads and stops on the runner.

import {
  type Agent,
  type AgentFile,
  type ClientMethod,
  errorCodes,
  type FollowUpItem,
  type Item,
  MAX_ATTACHMENTS,
  type ModelSelection,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { RunnerReply } from "../preload/bridge.ts";
import type { useAgentParts } from "./App.tsx";
import { effortIssue, selectionIssue } from "./agent/models.ts";
import { type AgentChat, ChatPane, type ThreadPane } from "./chat/ChatPane.tsx";
import { type FileRead, fromBase64, toBase64 } from "./chat/Files.tsx";
import {
  ModelChoice,
  ThreadModels,
  useThreadModel,
} from "./chat/ModelChoice.tsx";
import { useInspection } from "./chat/ReplyContext.tsx";
import type { BackgroundWork } from "./chat/Tasks.tsx";
import type { ChatThreads } from "./chat/Threads.tsx";
import type { NewMessage } from "./chat/ToField.tsx";
import { landAtEnd } from "./chat/useTail.ts";
import type { ThreadList } from "./chat/waiting.ts";
import { unavailableReason } from "./connection.ts";
import { draftKey, type ThreadDraft, threadDraftsKey } from "./drafts.ts";
import { useHandOnFocus } from "./focus.ts";
import { type MessageKey, t } from "./messages.ts";
import { type OpenThread, syncedHeader } from "./runner/projection.ts";
import { agentMenu, host, useAgentMenu } from "./runner/runner.ts";
import {
  draftOf,
  latestSend,
  type PendingSend,
  pendingSend,
  type Submission,
  unsentSends,
} from "./runner/sends.ts";
import type { RunnerState, RunnerStore } from "./runner/store.ts";
import type { AgentChange } from "./sidebar/AgentRow.tsx";
import { sourceDeleted } from "./usePane.ts";
import { ConversationPlace, type SentFile } from "./viewer/store.ts";

const { drafts, attachments } = host;
const { localDrafts, remember } = drafts;
window.addEventListener("pagehide", drafts.save);
// A restart loses the files attached to drafts, so an automatic update waits while one holds any
// (docs/releasing.md#installing-an-update): the updater hears each change of that one fact, and the
// page's start, since a reload empties them.
let filesHeld = false;
window.updates.setFilesHeld(false);
attachments.subscribe(() => {
  if (attachments.holdFiles() === filesHeld) return;
  filesHeld = !filesHeld;
  window.updates.setFilesHeld(filesHeld);
});
// A deleted conversation takes its draft with it. Resetting the chat also drops unsent branches.
let goneSeen = host.getState().gone;
host.subscribe(() => {
  const { gone, runnerId } = host.getState();
  if (gone === goneSeen) return;
  for (const id in gone)
    if (!goneSeen[id] && runnerId) {
      removeDraft(draftKey(runnerId, id));
      const key = threadDraftsKey(runnerId, id);
      for (const draft of localDrafts(key))
        removeDraft(draftKey(runnerId, draft.id));
      drafts.remove(key);
    }
  goneSeen = gone;
});

/** Bind even if the member moved away during a send. No other pane changes destination. */
export function bindThreadDraft(
  runnerId: string,
  chatId: string,
  draftId: string,
  threadId: string,
) {
  const from = draftKey(runnerId, draftId);
  const to = draftKey(runnerId, threadId);
  // The host can list the thread before confirming its send. If the member opened it there
  // and typed in both places, keep the second draft separately instead of replacing their work.
  if (drafts.has(from) || attachments.get(from).length) {
    if (attachments.get(to).length || !drafts.bind(from, to)) return;
    attachments.move(from, to, true);
  }
  remember(threadDraftsKey(runnerId, chatId), draftId);
}

function removeDraft(key: string): void {
  drafts.remove(key);
  attachments.forget(key);
}

/**
 * A message offered back (Stop's, or one taken back with Edit) as it was sent: its whole text, a
 * long one's read from its file, and its files; when that file cannot be read, it goes as a file
 * itself, so nothing of the message is lost.
 */
async function contentOf(
  store: RunnerStore,
  item: FollowUpItem,
): Promise<{ text: string; files: AgentFile[] }> {
  const files = [...(item.attachments ?? [])];
  if (item.file === undefined) return { text: item.text, files };
  const read = await readFile(store, item.file.id);
  if ("bytes" in read)
    return { text: new TextDecoder().decode(read.bytes), files };
  return { text: "", files: [...files, item.file] };
}

/**
 * A forward sent again from itself, a follow-up Stop gave back or the message of a turn that failed
 * or stopped (`forwardAgain`): its whole note, a long one read from its file, while the host takes
 * its card and files from that item, whatever became of the original since. Resolves why it was not
 * sent.
 */
export async function forwardAgain(
  store: RunnerStore,
  threadId: string,
  item: FollowUpItem | Extract<Item, { type: "userMessage" }>,
  follow: { turnId?: string; returnedId?: string } = {},
): Promise<MessageKey | null> {
  let text = item.text;
  if (item.file !== undefined) {
    const read = await readFile(store, item.file.id);
    if ("error" in read) return read.error;
    text = new TextDecoder().decode(read.bytes);
  }
  try {
    store.sendMessage(
      { threadId, text, forwardAgain: item.id, ...follow },
      item.attachments,
      item.forwarded,
    );
  } catch {
    return "send.noRoom";
  }
  landAtEnd(threadId);
  return null;
}

// Copies into a draft go one after another, so two cannot both fit against the same files.
let drafting: Promise<unknown> = Promise.resolve();

/**
 * Copies a message offered back into its chat's draft, after what is there, its files beside the
 * draft's by their IDs; nothing changes on the runner, so copying it again is harmless. Resolves
 * why it was not copied: one message sends at most 10 files, each name once.
 */
function intoDraft(
  store: RunnerStore,
  draftId: string,
  content: () => Promise<{ text: string; files: SentFile[] }>,
): Promise<MessageKey | null> {
  const copy = drafting.then(async (): Promise<MessageKey | null> => {
    const { runnerId } = store.getState();
    if (runnerId === null) return "followUp.noRoom";
    const key = draftKey(runnerId, draftId);
    const { text, files } = await content();
    if (!fitsBeside(key, files)) return "followUp.noRoom";
    const draft = drafts.get(key);
    drafts.set(
      key,
      draft.trim() === "" ? text : text === "" ? draft : `${draft}\n\n${text}`,
    );
    drafts.save();
    attachments.restore(key, files);
    return null;
  });
  drafting = copy.catch(() => {});
  return copy;
}

/**
 * Send now, Withdraw, Remove and Edit of the messages waiting for the open chat's reply, and Put
 * back in message box and Send of one offered back, into the draft `draftId`; `turnId` is the reply
 * running as the member sees it.
 */
function followUpActions(
  store: RunnerStore,
  { threadId, draftId }: { threadId: string; draftId: string },
  turnId: string | null,
) {
  return {
    onSendNow: async (item: FollowUpItem) =>
      turnId === null ? null : store.steerFollowUp(threadId, item.id, turnId),
    onWithdraw: (item: FollowUpItem) =>
      store.withdrawFollowUp(threadId, item.id),
    // Not sent, then copied; one whose files do not fit stays offered back.
    onEdit: async (item: FollowUpItem) =>
      (await store.returnFollowUp(threadId, item.id)) ??
      intoDraft(store, draftId, () => contentOf(store, item)),
    onPutBack: (item: FollowUpItem) =>
      intoDraft(store, draftId, () => contentOf(store, item)),
    // A send that did not get through: Put back copies it as the member wrote it, with its files.
    onPutBackSend: (submission: Submission) =>
      intoDraft(store, draftId, async () => ({
        text: draftOf(submission),
        files: submission.files ?? [],
      })),
    onRemoveSend: async (id: string) => {
      store.removeSend(id);
      return null;
    },
    // As a new message, which settles the one offered back and no other; a forward goes again
    // from itself.
    onSend: async (item: FollowUpItem): Promise<MessageKey | null> => {
      if (item.forwarded)
        return forwardAgain(store, threadId, item, {
          ...(turnId !== null && { turnId }),
          returnedId: item.id,
        });
      const { text, files } = await contentOf(store, item);
      const name = files.at(-1)?.name ?? "";
      try {
        store.sendMessage(
          {
            threadId,
            text: text === "" ? t("send.asFile", { name }) : text,
            ...(files.length > 0 && {
              attachments: files.map(({ id }) => id),
            }),
            ...(turnId !== null && { turnId }),
            returnedId: item.id,
          },
          // So the message on its way shows its files, and Put back can give them back.
          files,
        );
      } catch {
        return "send.noRoom";
      }
      landAtEnd(threadId);
      return null;
    },
  };
}

/** Whether `files` fit beside the draft `key`'s: one message sends at most 10, each name once. */
function fitsBeside(key: string, files: SentFile[]): boolean {
  const chips = attachments.get(key).filter((chip) => chip.state !== "failed");
  return (
    chips.length + files.length <= MAX_ATTACHMENTS &&
    !files.some((file) => chips.some((chip) => chip.name === file.name))
  );
}

/** Where a conversation is, as the viewer's header says it. */
function placeOf(inThread: boolean, agentName: string): string {
  return inThread
    ? t("viewer.inThread")
    : t("viewer.inChat", { name: agentName });
}

/** What the pane adds to a conversation: the thread's message, Close, Delete and its first send. */
export type PaneOf = Omit<ThreadPane, "alsoToChat" | "onAlsoToChat"> & {
  /** Local draft until accepted. */
  draft?: ThreadDraft;
  source?: Thread;
  selection?: ModelSelection;
  onSelect: (selection: ModelSelection) => void;
};

// A saved model may be hidden from the picker and still work. A withdrawn effort
// needs a new choice, including when a draft inherits it from its source.
function conversationModelIssue(
  state: RunnerState,
  agent: Agent,
  thread: Thread | null,
  pane?: PaneOf,
) {
  if (pane?.selection)
    return selectionIssue(pane.selection, state.models, state.aliases);
  const current = thread ?? pane?.source ?? agent;
  const model = state.models.find(({ id }) => id === current.modelId);
  const issue = effortIssue(current, model);
  return !pane && issue ? "modelPicker.agentEffort" : issue;
}

// A conversation keeps its own draft, files, sends, Stop and cards. The first send turns a
// local draft into a thread, with or without a message to continue from.
export function Conversation({
  store,
  state,
  agent,
  threadId,
  draftId,
  parts,
  headingRef,
  editorRef,
  newMessage,
  onSent,
  threads,
  threadList,
  onMessagesShown,
  pane,
  find,
}: {
  store: RunnerStore;
  state: RunnerState;
  agent: Agent;
  /** The thread shown, or null for a local thread draft or New message without a recipient. */
  threadId: string | null;
  /** The conversation ID, or the local draft ID until the host accepts its first send. */
  draftId: string;
  parts: ReturnType<typeof useAgentParts>;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  editorRef: React.RefObject<HTMLTextAreaElement | null>;
  newMessage: NewMessage | null;
  /** A message left, which closes New message. */
  onSent: () => void;
  threads?: ChatThreads;
  threadList?: ThreadList;
  /** In a chat: whether Messages is the tab shown (`ChatPaneProps.onMessagesShown`). */
  onMessagesShown?: (shown: boolean) => void;
  pane?: PaneOf;
  /** The search's parts (ChatPane's `AgentChat.find`). */
  find: AgentChat["find"];
}) {
  const { connection, runnerId } = state;
  const ready = connection.state === "ready";
  // The chat and its thread pane share this agent’s list of routines.
  const routines = useAgentMenu((menu) => menu.routines[agent.id] ?? null);
  useEffect(() => agentMenu.watchRoutines(agent.id), [agent.id]);
  const onReadFile = useCallback(
    (fileId: string) => readFile(store, fileId),
    [store],
  );
  const newFrom = useNewFrom(
    Boolean(pane),
    threadId ? state.open[threadId] : undefined,
  );
  // Also send to the chat, in a thread: off again after each send, as in Slack.
  const [alsoToChat, setAlsoToChat] = useState(false);
  // Message withdrawn shows until the member leaves for another chat.
  const [leftWithdrawn] = useState(() =>
    threadId ? (withdrawnSend(state, threadId)?.submissionId ?? null) : null,
  );
  const view = viewOf(state, threadId, {
    leftWithdrawn,
    place: draftId,
  });
  const { shownOpen, thread, turns, pending } = view;
  const inspection = useInspection(store, state, agent, shownOpen);
  const { stopTurn, stopSend } = stopTarget(thread, pending);
  const stopping =
    (stopTurn !== null && stopTurn in state.stopping) ||
    pending?.stopping === true;

  const local = pane?.draft;
  const {
    key,
    draft,
    revision,
    recoveryCopy,
    notKept,
    notSent,
    restoreFiles,
    withdrawn,
    chips,
    sendingFiles,
    threadDrafts,
  } = useConversationDraft(
    store,
    runnerId,
    agent.chatId,
    threadList ? threads : undefined,
    local,
    draftId,
    view,
  );

  // A message with files first uploads them, and is sent once they are all on the host; the
  // draft keeps its text and files until then, and a failed upload keeps them.
  // While a reply runs, a message is sent to it as the member sees it: bound to that turn.
  const runningTurn = thread?.activeTurnId ?? null;
  function send(text: string, queue: boolean): boolean | Promise<boolean> {
    const to = { turnId: runningTurn, queue };
    return withFiles((files) =>
      threadId === null
        ? startNew(text, files)
        : start(threadId, text, to, files),
    );
  }
  // Once the send left, the draft is cleared, unless it changed while its files uploaded: told by
  // its revision, so other text with the same words, such as Use again's, stays.
  function withFiles(
    go: (files: SentFile[]) => boolean,
    from = key,
  ): boolean | Promise<boolean> {
    const revision = drafts.revision(from);
    const sent = (files: SentFile[]) => {
      const left = go(files);
      if (left) clearDraft(from, revision);
      return left;
    };
    if (attachments.get(from).length === 0) return sent([]);
    const agentId = agent.id;
    return attachments.send(
      from,
      (file) => uploadFile(store, agentId, file),
      sent,
    );
  }

  // The store saves the frozen send before it leaves; only then is the draft cleared (`withFiles`),
  // so a failed save keeps it and a restart finds one or
  // the other. A save that fails (the window's storage is full) sends nothing, and the composer
  // says why. A send from New message closes it, on the chat the message went to.
  function start(
    chat: string,
    text: string,
    { turnId, queue }: { turnId: string | null; queue: boolean },
    files: SentFile[],
  ): boolean {
    // Stop of the reply it was for came while its files uploaded: it stays in the draft.
    if (turnId !== null && store.stoppedByMember(turnId)) return false;
    try {
      store.sendMessage(
        {
          threadId: chat,
          text,
          ...(files.length > 0 && { attachments: files.map(({ id }) => id) }),
          ...(turnId !== null && { turnId }),
          ...(queue && { queue: true }),
          ...(pane && alsoToChat && { alsoToChat: true }),
        },
        // So the transcript shows them while it is on its way, and Put back can give them back.
        files,
      );
    } catch {
      drafts.sendFailed(key);
      return false;
    }
    // The copy in the chat lands at its end, as the member's send.
    if (pane && alsoToChat) landAtEnd(agent.chatId);
    setAlsoToChat(false);
    onSent();
    return true;
  }

  function startNew(
    text: string,
    files: SentFile[],
    target = local,
    from = key,
  ): boolean {
    if (!target || (!text.trim() && files.length === 0)) return false;
    // The original may have been deleted while the files uploaded.
    if (target.parentRef && sourceDeleted(store.getState(), target.parentRef))
      return false;
    try {
      store.startThread(
        target.chatId,
        target.id,
        {
          agentId: agent.id,
          text,
          ...(files.length > 0 && { attachments: files.map(({ id }) => id) }),
          ...(target.parentRef && { parent: target.parentRef }),
          ...(target.selection && { selection: target.selection }),
        },
        files,
      );
    } catch {
      drafts.sendFailed(from);
      return false;
    }
    return true;
  }

  // Move before uploading so the first send, any failure, and the next keystroke all belong to
  // the new draft, even if the member opens another thread while the host is accepting it.
  function fresh(text: string, send: boolean, selection?: ModelSelection) {
    if (!threads || !runnerId || attachments.sending(key)) return false;
    const target: ThreadDraft = {
      id: crypto.randomUUID(),
      chatId: agent.chatId,
      parentRef: null,
      selection,
    };
    const to = drafts.move(key, runnerId, target, text);
    if (to === null) {
      if (send) drafts.sendFailed(key);
      return false;
    }
    attachments.move(key, to);
    threads.onDraft(target);
    if (!send) return true;
    return withFiles((files) => startNew(text, files, target, to), to);
  }

  const choices = useMemo(
    () => ({ agent, models: state.models, aliases: state.aliases }),
    [agent, state.models, state.aliases],
  );

  // The target stays fixed during a send, including uploads before the host accepts it.
  function modelChoice(running: Turn | undefined) {
    if (newMessage?.selected === null) return null;
    if (!thread && pane?.draft?.parentRef && (!pane.source || pane.sourceIssue))
      return null;
    return (
      <ModelChoice
        key={draftId}
        pane={pane}
        thread={thread}
        running={running}
        disabled={
          !ready ||
          newMessage?.choosing ||
          !state.modelsVerified ||
          view.syncing ||
          sendingFiles ||
          !!pending?.stoppable ||
          pending?.state === "starting" ||
          agent.archived
        }
        onDraft={
          pane?.onSelect ?? ((selection) => fresh(draft, false, selection))
        }
        onSwitch={store.setThreadModel}
      />
    );
  }

  const conversation = (
    // Where the conversation is, for the viewer's header.
    <ConversationPlace.Provider value={placeOf(Boolean(pane), agent.name)}>
      <ChatPane
        headingRef={headingRef}
        editorRef={editorRef}
        thread={thread}
        agent={{
          agent,
          routines,
          ...parts.chatOf(threadId),
          onInspect: inspection.open,
          attachments: chips,
          sendingFiles,
          onAddFiles: (files: File[]) => attachments.add(key, files),
          onRemoveAttachment: (id: string) => attachments.remove(key, id),
          onRestoreFiles: restoreFiles,
          find,
          // The header's More menu: the agent's row items.
          onUpdateAgent: (change: AgentChange) =>
            store.updateAgent(agent.id, change),
          onResetChat: () => store.resetChat(agent.id),
          onDeleteAgent: () => store.deleteAgent(agent.id),
          // The chat that follows shows in a conversation of its own, which takes the dialog with
          // it: focus goes to its message box after a reset, and to its heading after the agent
          // is deleted, as More went with the deleted one (Cancel still gives focus back to More).
          afterReset: () => editorRef.current,
          afterDelete: () => headingRef.current,
          onRestore: async () => {
            const restored = await store.updateAgent(agent.id, {
              archived: false,
            });
            return typeof restored === "string" ? restored : null;
          },
        }}
        newMessage={newMessage}
        onReadFile={onReadFile}
        turns={turns}
        streamed={view.streamed}
        live={shownOpen?.live ?? []}
        pending={pending}
        earlier={shownOpen?.earlier != null}
        loadingEarlier={shownOpen?.loadingEarlier ?? false}
        earlierError={shownOpen?.earlierError ?? null}
        onLoadEarlier={() => threadId && store.loadEarlier(threadId)}
        withdrawn={withdrawn}
        syncing={view.syncing}
        stopping={stopping}
        canStop={ready && (stopTurn !== null || stopSend !== null)}
        connection={connection.state}
        unavailableReason={unavailableReason(connection)}
        modelReady={
          ready && connection.runner.modelReady && state.defaultModelId !== null
        }
        models={catalogue(state)}
        modelChoice={modelChoice}
        modelIssue={conversationModelIssue(state, agent, thread, pane)}
        draft={draft}
        draftBox={{
          revision,
          now: () => drafts.revision(key),
        }}
        onDraftChange={(text) => drafts.set(key, text)}
        onUseAgainText={(text) => replaceDraft(key, text)}
        onRecallOver={(text) => {
          if (drafts.replace(key, text, true) === "full") return false;
          attachments.setAside(key);
          return true;
        }}
        onRecallBack={() => {
          if (drafts.restoreRecoveryCopy(key, "never") === "full") return false;
          attachments.bringBack(key, false);
          return true;
        }}
        onReplaceDraft={(text) => {
          // The recovered message comes with its own files, added to the draft's, so the copy
          // keeps none.
          const kept = drafts.replace(key, text);
          if (kept === "kept") attachments.setAside(key, false);
          return kept !== "full";
        }}
        recoveryCopy={recoveryCopy}
        draftNotKept={notKept}
        onRestoreRecoveryCopy={() => {
          const files = attachments.get(key).length > 0;
          const kept = drafts.restoreRecoveryCopy(
            key,
            files ? "always" : "changed",
          );
          if (kept !== "full") attachments.bringBack(key, kept === "kept");
        }}
        onDismissRecoveryCopy={() => {
          drafts.dismissRecoveryCopy(key);
          attachments.dropAside(key);
        }}
        onSend={send}
        onStartThread={threads && ((text, send) => fresh(text, send))}
        threadDrafts={threadDrafts}
        followUps={followUpActions(
          store,
          { threadId: threadId ?? "", draftId },
          runningTurn,
        )}
        unsent={view.unsent}
        sendError={notSent ? "send.noRoom" : null}
        onStop={() => {
          if (stopTurn && threadId) store.stop(threadId, stopTurn);
          else if (stopSend) store.stopSubmission(stopSend);
        }}
        onRetryDelivery={() => {
          if (pending) store.retryDelivery(pending.submissionId);
        }}
        onReconnect={store.reconnect}
        onCompact={compactOf(store, connection, thread)}
        threads={threads}
        threadList={threadList}
        onMessagesShown={onMessagesShown}
        pane={pane && { ...pane, alsoToChat, onAlsoToChat: setAlsoToChat }}
        unreadFrom={newFrom}
      />
      {inspection.dialog}
    </ConversationPlace.Provider>
  );
  return <ThreadModels value={choices}>{conversation}</ThreadModels>;
}

// What a conversation shows of the thread `threadId`: its projection, the send on its way and one
// Stop withdrew, unless it was so before the member came (`leftWithdrawn`).
function threadView(
  state: RunnerState,
  threadId: string,
  leftWithdrawn: string | null,
) {
  const shownOpen = state.open[threadId] ?? null;
  const thread =
    shownOpen?.thread ??
    state.threads.find((other) => other.id === threadId) ??
    null;
  const latestWithdrawn = withdrawnSend(state, threadId);
  return {
    shownOpen,
    thread,
    turns: shownOpen?.thread ? shownOpen.turns : null,
    streamed: shownOpen?.streamed ?? {},
    pending: pendingSend(state, threadId),
    withdrawn:
      latestWithdrawn?.submissionId === leftWithdrawn ? null : latestWithdrawn,
    syncing: shownOpen?.syncing ?? true,
    unsent: unsentSends(state, threadId),
  };
}

// What a conversation shows: of its thread, or of a thread not yet started at its message's place.
function viewOf(
  state: RunnerState,
  threadId: string | null,
  { leftWithdrawn, place }: { leftWithdrawn: string | null; place: string },
) {
  return threadId === null
    ? newThreadView(state, place)
    : threadView(state, threadId, leftWithdrawn);
}

// What the pane shows of a thread not yet started: no turns to load, and its first send while it
// is on its way.
function newThreadView(
  state: RunnerState,
  place: string,
): ReturnType<typeof threadView> {
  return {
    shownOpen: null,
    thread: null,
    turns: [],
    streamed: {},
    pending: pendingSend(state, place),
    withdrawn: withdrawnSend(state, place),
    syncing: false,
    unsent: unsentSends(state, place),
  };
}

// The open conversation’s editor and the index of unfinished threads shown on the Threads tab.
function useConversationDraft(
  store: RunnerStore,
  runnerId: string | null,
  chatId: string,
  threads: ChatThreads | undefined,
  local: ThreadDraft | undefined,
  draftId: string,
  view: ReturnType<typeof viewOf>,
) {
  const key = runnerId ? draftKey(runnerId, draftId) : "";
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(key));
  const revision = useSyncExternalStore(drafts.subscribe, () =>
    drafts.revision(key),
  );
  const recoveryCopy = useSyncExternalStore(drafts.subscribe, () =>
    drafts.recoveryCopy(key),
  );
  const notKept = useSyncExternalStore(drafts.subscribe, () =>
    drafts.notKept(key),
  );
  const notSent = useSyncExternalStore(drafts.subscribe, () =>
    drafts.notSent(key),
  );
  // Leaving a chat saves its draft at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs as the chat changes (`key`), saving the draft of the one it leaves
  useEffect(() => () => drafts.save(), [key]);
  const chips = useSyncExternalStore(attachments.subscribe, () =>
    attachments.get(key),
  );
  const sendingFiles = useSyncExternalStore(attachments.subscribe, () =>
    attachments.sending(key),
  );

  // Once a cancelled first send is back in its draft, only this visit keeps the notice.
  const { withdrawn, pending } = view;
  const [returned, setReturned] = useState<typeof withdrawn>(null);
  if (returned && (pending || withdrawn || !local)) setReturned(null);

  function restoreFiles(
    files: SentFile[],
    withText: () => boolean,
  ): MessageKey | null {
    if (!fitsBeside(key, files)) return "followUp.noRoom";
    if (!withText()) return null;
    attachments.restore(key, files);
    if (local && withdrawn) {
      // Only a successful handoff retires the journal entry. Otherwise the pane still
      // offers the original message beside anything the member typed while stopping.
      setReturned(withdrawn);
      store.removeSend(withdrawn.submissionId);
      drafts.save();
    }
    return null;
  }

  const draftListKey = threadDraftsKey(runnerId ?? "", chatId);
  const openDraft = threads?.onDraft;
  const threadDrafts = useMemo(
    () =>
      openDraft && runnerId ? (
        <ThreadDraftList
          store={store}
          runnerId={runnerId}
          listKey={draftListKey}
          open={openDraft}
        />
      ) : undefined,
    [openDraft, runnerId, store, draftListKey],
  );
  const keep =
    draft !== "" ||
    chips.length > 0 ||
    recoveryCopy !== null ||
    view.pending !== null ||
    view.withdrawn !== null ||
    view.unsent.length > 0;
  useLayoutEffect(() => {
    if (local) remember(draftListKey, local.id, keep ? local : undefined);
  }, [draftListKey, local, keep]);

  return {
    key,
    draft,
    revision,
    recoveryCopy,
    notKept,
    notSent,
    restoreFiles,
    withdrawn:
      local && withdrawn
        ? {
            ...withdrawn,
            onRemove: () => store.removeSend(withdrawn.submissionId),
          }
        : (withdrawn ?? returned),
    chips,
    sendingFiles,
    threadDrafts,
  };
}

function ThreadDraftList({
  store,
  runnerId,
  listKey,
  open,
}: {
  store: RunnerStore;
  runnerId: string;
  listKey: string;
  open: (draft: ThreadDraft) => void;
}) {
  const raw = useSyncExternalStore(drafts.subscribe, () => drafts.get(listKey));
  const list = useMemo<ThreadDraft[]>(() => JSON.parse(raw || "[]"), [raw]);
  const submissions = useSyncExternalStore(
    store.subscribe,
    () => store.getState().submissions,
  );
  const [limit, setLimit] = useState(20);
  const lastDraft = useRef<Element | null>(null);
  const more = useHandOnFocus(() => {
    const first = lastDraft.current?.nextElementSibling;
    return first instanceof HTMLButtonElement ? first : null;
  });
  if (!list.length) return null;
  return (
    <section
      className="mb-2 grid empty:hidden"
      aria-label={t("threads.drafts")}
    >
      <h3 className="px-2 font-semibold text-fg-2 text-small">
        {t("threads.drafts")}
      </h3>
      {list.slice(0, limit).map((entry) => (
        <DraftRow
          key={entry.id}
          entry={entry}
          runnerId={runnerId}
          submissions={submissions}
          open={open}
        />
      ))}
      {limit < list.length && (
        <button
          key={limit}
          {...more}
          className="control justify-self-start rounded-lg px-2 py-1 hover:bg-hover"
          type="button"
          onClick={(event) => {
            lastDraft.current = event.currentTarget.previousElementSibling;
            setLimit(limit + 20);
          }}
        >
          {t("threads.moreDrafts")}
        </button>
      )}
    </section>
  );
}

function DraftRow({
  entry,
  runnerId,
  submissions,
  open,
}: {
  entry: ThreadDraft;
  runnerId: string;
  submissions: RunnerState["submissions"];
  open: (draft: ThreadDraft) => void;
}) {
  const key = draftKey(runnerId, entry.id);
  const model = useThreadModel(entry.selection);
  const text = useSyncExternalStore(drafts.subscribe, () => drafts.get(key));
  const file = useSyncExternalStore(
    attachments.subscribe,
    () => attachments.get(key)[0]?.name,
  );
  const pending = Object.values(submissions).findLast(
    (s) =>
      s.request.method === "thread/start" && s.request.draftId === entry.id,
  );
  return (
    <button
      type="button"
      onClick={() => open(entry)}
      className="control flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-start hover:bg-hover"
    >
      <span className="truncate">
        {(
          text.trim() ||
          file ||
          pending?.request.params.text ||
          t("thread.newThread")
        ).slice(0, 120)}
      </span>
      {model?.label}
    </button>
  );
}

// After a send left, the draft is cleared unless it changed since the send (`revision`).
function clearDraft(key: string, revision: number): void {
  if (drafts.revision(key) === revision) drafts.set(key, "");
  drafts.save();
}

/** Whose draft New message holds before a recipient is chosen: its own (code review). */
export const unaddressedDraft = "new-message";

/**
 * Moves the draft written in New message without a recipient into the chosen agent's chat's draft,
 * after what that draft holds, so neither is lost.
 */
export function addressDraft(runnerId: string, chatId: string): void {
  const from = draftKey(runnerId, unaddressedDraft);
  const text = drafts.get(from);
  if (text.trim() === "") return;
  const to = draftKey(runnerId, chatId);
  const draft = drafts.get(to);
  drafts.set(to, draft.trim() === "" ? text : `${draft}\n\n${text}`);
  drafts.set(from, "");
  drafts.save();
}

/**
 * Starts a message in the chat's draft with `text`, as a routine's Edit does, with no files;
 * the draft it replaces is kept whole as the newest recovery copy.
 */
export function startDraft(runnerId: string, chatId: string, text: string) {
  replaceDraft(draftKey(runnerId, chatId), text);
}

/**
 * Puts `text` in the draft `key`: the draft it replaces, its text and its files together, becomes
 * the newest recovery copy, which the composer offers back whole.
 */
function replaceDraft(key: string, text: string) {
  const files = attachments.get(key).length > 0;
  if (drafts.replace(key, text, files) === "kept") attachments.setAside(key);
}

// New message's To: field while it is open, else none: on `agent`, or empty once its chip is removed.
export function toLineOf(
  composing: string | null,
  agent: Agent | null,
  line: Omit<NewMessage, "selected">,
): NewMessage | null {
  if (composing === null || agent === null) return null;
  return { ...line, selected: composing === "none" ? null : agent };
}

// A file's upload to the agent as its message is sent: the host's record of it, or why it was not
// kept.
async function uploadFile(
  store: RunnerStore,
  agentId: string,
  file: File,
): Promise<AgentFile | { error: MessageKey }> {
  const reply = await store.uploadFile({
    agentId,
    name: file.name,
    mediaType: file.type,
    data: await toBase64(file),
  });
  return reply.outcome === "result"
    ? reply.result.file
    : { error: "attach.failed" };
}

// A sent or shared file's bytes, or the catalogue key of why they could not be read; files are
// in the agents view only.
export async function readFile(
  store: RunnerStore,
  fileId: string,
): Promise<FileRead> {
  const reply = await store.readFile(fileId);
  return reply.outcome === "result"
    ? { file: reply.result.file, bytes: fromBase64(reply.result.data) }
    : { error: replyError(reply, "file.gone") };
}

/** Why a read of the host's did not come: `notFound` when what it reads is gone. */
function replyError(
  reply: Exclude<RunnerReply<ClientMethod>, { outcome: "result" }>,
  notFound: MessageKey,
): MessageKey {
  if (reply.outcome === "error")
    return reply.error.code === errorCodes.not_found ? notFound : "host.error";
  return reply.outcome === "notSent" ? "host.notConnected" : "host.noAnswer";
}

// What Stop reaches: the running turn, or by its submission a send the runner may not have
// accepted yet, also one whose answer was lost.
function stopTarget(thread: Thread | null, pending: PendingSend | null) {
  const stopTurn = thread?.activeTurnId ?? pending?.turnId ?? null;
  const stopSend =
    stopTurn === null && pending?.stoppable ? pending.submissionId : null;
  return { stopTurn, stopSend };
}

// The latest send of the chat, when Stop withdrew it before the runner accepted it: its text goes
// back to the draft.
function withdrawnSend(state: RunnerState, threadId: string) {
  const latest = latestSend(state, threadId);
  return latest?.status.state === "withdrawn"
    ? {
        submissionId: latest.id,
        text: draftOf(latest),
        files: latest.files ?? [],
      }
    : null;
}

// Compact for the open chat, offered while the runner is connected.
function compactOf(
  store: RunnerStore,
  connection: RunnerState["connection"],
  thread: Thread | null,
) {
  if (!thread || connection.state !== "ready") return null;
  return () => store.compactThread(thread.id);
}

// The runner's models, or null until the catalogue has loaded: until the runner named a
// default, or said no model can run.
function catalogue({ connection, defaultModelId, models }: RunnerState) {
  if (defaultModelId !== null || models.length > 0) return models;
  const none = connection.state === "ready" && !connection.runner.modelReady;
  return none ? models : null;
}

/** Focuses `element` while it is still in the window, else `fallback`. */
export function focusBack(
  element: Element | null,
  fallback: HTMLElement | null,
): void {
  if (element instanceof HTMLElement && element.isConnected) element.focus();
  else fallback?.focus();
}

// The Background work tab's and the task rows' reads and stops for the conversation `threadId`.
export function backgroundWork(
  store: RunnerStore,
  threadId: string | null,
): BackgroundWork {
  return {
    async list(after) {
      if (threadId === null) return { tasks: [], next: null };
      const reply = await store.listTasks(threadId, after);
      return reply.outcome === "result"
        ? reply.result
        : { error: replyError(reply, "background.gone") };
    },
    async output(taskId) {
      if (threadId === null) return { text: "" };
      const reply = await store.readTaskOutput(threadId, taskId);
      return reply.outcome === "result"
        ? { text: reply.result.output }
        : { error: replyError(reply, "background.gone") };
    },
    stop: async (taskId) =>
      threadId === null ? null : store.stopTasks(threadId, taskId),
  };
}

/**
 * In the pane, where the replies the member had not read start as it opens, which a New line marks:
 * the host's `unreadFrom` as the thread's header first comes in synced, before the window
 * reads its rows (`syncedHeader`); null in a chat.
 */
function useNewFrom(
  inPane: boolean,
  open: OpenThread | undefined,
): string | null {
  const [from, setFrom] = useState<string | null | undefined>(
    inPane ? undefined : null,
  );
  const header = syncedHeader(open);
  if (from === undefined && header) setFrom(header.unreadFrom);
  return from ?? null;
}
