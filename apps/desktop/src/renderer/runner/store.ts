// The window's runner state: connection, agents, thread list, the open threads and the member's
// sends, kept from the bridge's replies and runner notifications as the protocol's README says
// (packages/protocol/README.md). Each open thread's projection is built by projection.ts and kept
// by threads.ts, the chats left and the chats' lines by lines.ts, the Activity tab by activity.ts,
// what the member sends by sends.ts, and their other changes by changes.ts. Plain TypeScript;
// React reads it through runner.ts.
import {
  type Agent,
  type ClientResult,
  isThreadParent,
  type Language,
  language,
  type Model,
  type ModelAlias,
  type ModelProvider,
  type RunnerNotification,
  type Thread,
  type ThreadDeltaParams,
  type ThreadEventParams,
} from "@yourterms/protocol";
import type { Connection, RunnerBridge } from "../../preload/bridge.ts";
import { createAttachments } from "../attachments.ts";
import {
  createDrafts,
  draftKey,
  replyDraftId,
  threadDraftsKey,
} from "../drafts.ts";
import { type ActivityState, createActivity } from "./activity.ts";
import { createChanges } from "./changes.ts";
import { createLines, withoutLines } from "./lines.ts";
import { applyDelta, type OpenThread, upsert } from "./projection.ts";
import {
  type AnswerState,
  type CardDraft,
  createSends,
  type Submission,
} from "./sends.ts";
import { createThreads } from "./threads.ts";

/** Where the window keeps the language the member fixed for the agent, one choice for the whole app. */
export const languageKey = "language";

/** The language the member fixed for the agent, or null to let the agent choose. */
export function savedLanguage(
  storage: Pick<Storage, "getItem">,
): Language | null {
  return language.safeParse(storage.getItem(languageKey)).data ?? null;
}

export type RunnerState = {
  connection: Connection;
  /** The runner store the state below belongs to; null until the runner first answers. */
  runnerId: string | null;
  /**
   * The agents' chats, archived ones too, and the threads on their messages while they are busy
   * (`listed`); the sidebar orders the agents by them.
   */
  threads: Thread[];
  /** The host's agents, oldest first; null until the host has listed them for this runner store. */
  agents: Agent[] | null;
  models: Model[];
  aliases: ModelAlias[];
  defaultModelId: string | null;
  /** The providers whose key the owner sets in Settings › Models, with where each key is from. */
  providers: ModelProvider[];
  /** False until the runner confirms `models` after each (re)connect; until then they are the last known ones. */
  modelsVerified: boolean;
  /**
   * The projection of each thread the window shows, by thread ID: an agent's chat, and a thread on
   * one of its messages in the pane beside it.
   */
  open: Record<string, OpenThread>;
  submissions: Record<string, Submission>;
  /** New threads accepted by the host, by local draft ID, until the window moves the draft. */
  started: Record<string, { chatId: string; threadId: string }>;
  /** Turns the user asked to stop that have not ended yet, each with its thread's ID. */
  stopping: Record<string, string>;
  /** The member's answers to requests and closes, by request ID, until the request shows settled. */
  answers: Record<string, AnswerState>;
  /** What the member put into each open card and has not sent, by request ID (`CardDraft`). */
  cardDrafts: Record<string, CardDraft>;
  /** The threads deleted while the window ran, so what showed one lets go of it. */
  gone: Record<string, true>;
  /** The member's messages deleted while the window ran, by item, so a search match lets go of one. */
  deleted: Record<string, true>;
  /** Clearing memory or removing a skill invalidates open inspections for that agent. */
  sourceErasures: Record<string, number>;
  activity: ActivityState;
  /**
   * The last turn of each conversation heard ending live with a message that counts toward
   * the chat’s unread total. A replay after a loss cannot trigger `readNow`.
   */
  endedLive: Record<string, string>;
  /**
   * Rises with each Ready the window hears, also one after a loss it never saw (the link stayed
   * Ready): what a page read apart from the store reads again then, such as the Threads list.
   */
  readies: number;
};

export type RunnerStore = ReturnType<typeof createRunnerStore>;

const empty = {
  threads: [],
  agents: null,
  models: [],
  aliases: [],
  defaultModelId: null,
  providers: [],
  modelsVerified: false,
  open: {},
  submissions: {},
  started: {},
  stopping: {},
  answers: {},
  cardDrafts: {},
  gone: {},
  deleted: {},
  sourceErasures: {},
  endedLive: {},
  activity: {
    rows: [],
    unread: 0,
    loaded: false,
    next: null,
    loadingMore: false,
    error: null,
  },
} satisfies Omit<RunnerState, "connection" | "runnerId" | "readies">;

/**
 * `newId` makes submission IDs (`crypto.randomUUID` in the app); `storage` (the window's
 * `localStorage`) keeps the sends the runner has not confirmed, so they survive a restart.
 */
export function createRunnerStore(
  bridge: RunnerBridge,
  newId: () => string,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
) {
  let state: RunnerState = {
    connection: { state: "starting" },
    runnerId: null,
    readies: 0,
    ...empty,
  };
  const listeners = new Set<() => void>();
  function update(change: Partial<RunnerState>): void {
    state = { ...state, ...change };
    notify();
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  // A streamed delta changes the state at once but tells the window at its next frame, so the
  // window renders once a frame with every delta since, however many arrive: rendering the
  // window per delta fell behind a fast reply.
  let frame = 0;
  function updateByNextFrame(change: Partial<RunnerState>): void {
    state = { ...state, ...change };
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      notify();
    });
  }

  // An agent the host announced or answered with joins the list once it has loaded; before, the
  // list's own reply brings it.
  function setAgent(agent: Agent): void {
    if (state.agents) update({ agents: upsert(state.agents, agent) });
  }

  function setOpen(open: OpenThread): void {
    update({ open: { ...state.open, [open.threadId]: open } });
  }

  function updateOpen(threadId: string, change: Partial<OpenThread>): void {
    const open = state.open[threadId];
    if (open) setOpen({ ...open, ...change });
  }

  const drafts = createDrafts(storage);
  const attachments = createAttachments(newId);
  const restoreReplies = createReplyMigration(
    bridge,
    () => state,
    drafts,
    attachments,
  );
  const sends = createSends(bridge, newId, storage, () => state, update);
  const lines = createLines(bridge, () => state, setOpen, removeThreads);
  const threads = createThreads(bridge, () => state, {
    restoreReplies,
    update,
    copyHeader,
    setOpen,
    updateOpen,
    sends,
    lines,
    removeThreads,
  });
  const activity = createActivity(bridge, () => state, update, threads.seesNow);
  const changes = createChanges(bridge, () => state, {
    restoreReplies,
    setAgent,
    setOpen,
    removeThreads,
    removeAgent,
  });

  function onConnection(connection: Connection): void {
    if (connection.state !== "ready") {
      update({
        connection,
        modelsVerified: false,
        open: Object.fromEntries(
          Object.entries(state.open).map(([id, open]) => [
            id,
            { ...open, syncing: true },
          ]),
        ),
      });
      return;
    }
    const { runnerId } = connection.runner;
    // The first answer, or another runner store, which voids every ID this window holds: the
    // sends saved for this one come back.
    if (state.runnerId !== runnerId) {
      lines.clear();
      update({
        ...empty,
        runnerId,
        submissions: sends.savedSubmissions(runnerId, drafts),
      });
    }
    update({ connection, readies: state.readies + 1 });
    sendLanguage();
    loadLists();
    // After a loss the window never saw (the link stayed Ready), an open thread is not syncing,
    // and it catches up as it is: the replay applies on top, with nothing shown meanwhile.
    for (const open of Object.values(state.open))
      void threads.subscribe(open.threadId, open.thread ? open.lastSeq : null);
    lines.refreshHeaders();
    sends.resendStops();
  }

  // The runner keeps the member's language per connection, so each Ready sets it again; a failure
  // means the connection dropped, and the next Ready sends it.
  function sendLanguage(): void {
    void bridge.request("runner/setLanguage", {
      language: savedLanguage(storage),
    });
  }

  // Each list applies the moment its reply arrives: replies and notifications come in the order
  // the runner sent them, so a notification that arrives later is newer and applies on top.
  // A failure here means the connection dropped; the next Ready loads them again.
  function loadLists(): void {
    // Archived chats too: an archived agent's row shows its chat's last message.
    for (const archived of [false, true])
      void bridge.request("thread/list", { archived }).then((reply) => {
        if (reply.outcome !== "result") return;
        const listed = new Set(reply.result.threads.map(({ id }) => id));
        const others = state.threads.filter(
          (thread) => thread.archived !== archived && !listed.has(thread.id),
        );
        update({ threads: [...others, ...reply.result.threads] });
      });
    void bridge.request("agent/list", {}).then((reply) => {
      if (reply.outcome === "result") update({ agents: reply.result.agents });
    });
    void bridge.request("model/list", {}).then((reply) => {
      if (reply.outcome === "result")
        update({ ...reply.result, modelsVerified: true });
    });
    void activity.loadActivity(null);
  }

  /**
   * Tells the host the member opened the thread, unless the window holds its header and it is
   * not failed: a failed thread the Threads tab read a page of may be held nowhere else.
   */
  function acknowledge(threadId: string): void {
    const held =
      state.threads.find(({ id }) => id === threadId) ??
      state.open[threadId]?.thread ??
      Object.values(state.open)
        .flatMap(({ threads }) => threads)
        .find(({ id }) => id === threadId);
    if (held === undefined || held.failed)
      void bridge.request("thread/open", { threadId });
  }

  function onNotification(notification: RunnerNotification): void {
    switch (notification.method) {
      case "agent/updated": {
        const { agent, sourcesErased } = notification.params;
        if (sourcesErased) {
          const { sourceErasures } = state;
          update({
            sourceErasures: {
              ...sourceErasures,
              [agent.id]: (sourceErasures[agent.id] ?? 0) + 1,
            },
          });
        }
        setAgent(agent);
        break;
      }
      case "model/updated":
        onModels(notification.params.models);
        break;
      case "model/listChanged": {
        // A key or alias changed: the whole list anew, and whether a model can run now.
        const { modelReady, ...lists } = notification.params;
        const { connection } = state;
        update({
          ...lists,
          ...(connection.state === "ready" && {
            connection: {
              ...connection,
              runner: { ...connection.runner, modelReady },
            },
          }),
        });
        break;
      }
      case "agent/deleted":
        removeAgent(notification.params.agentId);
        break;
      case "thread/deleted":
        removeThreads(new Set([notification.params.threadId]));
        break;
      case "thread/event":
        onEvent(notification.params);
        break;
      case "thread/delta":
        onDelta(notification.params);
        break;
      case "activity/updated":
        activity.onActivity(notification.params);
        break;
      case "routine/updated":
        activity.onRoutine(
          notification.params.routine.id,
          notification.params.routine,
        );
        break;
      case "routine/deleted":
        activity.onRoutine(notification.params.routineId);
        break;
      case "message/deleted":
        onDeleted(notification.params.messages.map(({ itemId }) => itemId));
        break;
    }
  }

  // Models switched on or off, by this window or another, each in its place in the list,
  // in one pass however many changed.
  function onModels(models: Model[]): void {
    const changed = new Map(models.map((model) => [model.id, model]));
    update({
      models: state.models.map((model) => changed.get(model.id) ?? model),
    });
  }

  // A deleted message: a search match lets go of it, and a thread whose parent it was shows
  // it deleted, also when that parent came with the thread's snapshot.
  function onDeleted(itemIds: string[]): void {
    const deleted = { ...state.deleted };
    for (const id of itemIds) deleted[id] = true;
    const open = { ...state.open };
    for (const [threadId, thread] of Object.entries(open))
      if (thread.parent?.type === "userMessage" && deleted[thread.parent.id])
        open[threadId] = {
          ...thread,
          parent: {
            type: "userMessage",
            id: thread.parent.id,
            text: "",
            deleted: true,
          },
        };
    update({ deleted, open });
  }

  // An agent goes with its threads, listed or open, and its Activity rows, also those of threads
  // the list lacks.
  function removeAgent(agentId: string): void {
    activity.keepRows((row) => row.agentId !== agentId);
    const known = [
      ...state.threads,
      ...Object.values(state.open).flatMap(({ thread }) => thread ?? []),
    ];
    removeThreads(
      new Set(
        known
          .filter((thread) => thread.agentId === agentId)
          .map(({ id }) => id),
      ),
    );
    update({
      agents: state.agents?.filter(({ id }) => id !== agentId) ?? null,
    });
  }

  // Deleted threads go from the list, and an open one closes.
  function removeThreads(gone: Set<string>): void {
    threads.forget(gone);
    sends.forget(gone);
    // The chats' lines of these threads go too, open or left, so a chat opened again does not
    // bring a line back.
    lines.dropThreads(gone);
    const open = Object.fromEntries(
      Object.entries(state.open).flatMap(([id, projection]) =>
        gone.has(id) ? [] : [[id, withoutLines(projection, gone)]],
      ),
    );
    update({
      open,
      threads: state.threads.filter(({ id }) => !gone.has(id)),
      gone: {
        ...state.gone,
        ...Object.fromEntries([...gone].map((id) => [id, true])),
      },
    });
    // Their Activity rows go too; the host sends the count after.
    activity.keepRows(({ threadId }) => !gone.has(threadId));
  }

  // Every copy of what the event changes changes only once it applies, so a duplicate or an
  // event past a gap rewrites no line, Activity row or parent before the projection takes it.
  function onEvent(params: ThreadEventParams): void {
    if (!threads.applies(params)) return;
    if (params.event.type === "item/updated")
      lines.onParentsChanged([params.event.item]);
    if (params.event.type === "thread/updated") copyHeader(params.event.thread);
    threads.applyThreadEvent(params);
  }

  // The copies of a thread's header beyond its projection and the thread list: the chat's line
  // for it and the title of its Activity rows. An event that applies brings it, and so does a
  // snapshot (`thread/subscribe`), which may stand for events the window never applied.
  function copyHeader(thread: Thread): void {
    lines.onThreadOfChat(thread);
    activity.retitleActivity(thread);
  }

  // A delta has no `seq`, so it is never a gap: it applies whenever an open thread holds its item,
  // also while catching up, because the text only grows, and `item/completed` replaces what the
  // deltas built.
  function onDelta(delta: ThreadDeltaParams): void {
    const open = state.open[delta.threadId];
    if (!open) return;
    const grown = applyDelta(open, delta);
    if (grown !== open)
      updateByNextFrame({ open: { ...state.open, [open.threadId]: grown } });
  }

  bridge.onConnection(onConnection);
  bridge.onEvent(onNotification);

  return {
    drafts,
    attachments,
    getState: (): RunnerState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Tells the runner the language saved under `languageKey`, now if it is Ready, else when it is. */
    languageChanged(): void {
      if (state.connection.state === "ready") sendLanguage();
    },
    ...threads.actions,
    ...sends.actions,
    ...changes,
    ...activity.actions,
    /**
     * The member opened the thread `threadId`, from its row, its line, a search or Activity, also
     * again while its pane shows: a failure it held is seen (`thread/open`).
     */
    acknowledgeThread: acknowledge,
    /** Try again after Runner unavailable. */
    reconnect(): void {
      bridge.reconnect();
    },
  };
}

// A reply key from before a message could have several threads names only the message.
// Discover its owner from a page the window loads, without scanning chats or local storage.
function createReplyMigration(
  bridge: RunnerBridge,
  get: () => RunnerState,
  drafts: ReturnType<typeof createDrafts>,
  attachments: ReturnType<typeof createAttachments>,
) {
  function restoreReply(
    runnerId: string,
    chatId: string,
    itemId: string,
    threads: Thread[],
  ) {
    const id = replyDraftId(itemId);
    const from = draftKey(runnerId, id);
    if (!drafts.has(from)) return;
    const list = threadDraftsKey(runnerId, chatId);
    if (drafts.localDrafts(list).some((entry) => entry.id === id)) return;
    const matches = threads.filter(
      ({ parent }) => parent?.threadId === chatId && parent.itemId === itemId,
    );
    const [only] = matches;
    if (matches.length === 1 && only?.ownerChatId === chatId) {
      const to = draftKey(runnerId, only.id);
      if (!attachments.get(to).length && drafts.bind(from, to)) return;
    }
    // Keep an unsent reply or a conflict independent, with its recovery copies under the same ID.
    drafts.remember(list, id, {
      id,
      chatId,
      parentRef: { threadId: chatId, itemId },
    });
  }

  // Opening a thread directly can precede loading its source. Its header alone cannot say
  // whether it is the only thread on that message.
  async function checkParent(runnerId: string, thread: Thread) {
    const { parent } = thread;
    if (!parent || parent.threadId !== thread.ownerChatId) return;
    if (!drafts.has(draftKey(runnerId, replyDraftId(parent.itemId)))) return;
    const reply = await bridge.request("thread/headers", {
      itemIds: [parent.itemId],
    });
    if (
      reply.outcome === "result" &&
      get().runnerId === runnerId &&
      !get().gone[thread.id]
    )
      restoreReply(
        runnerId,
        parent.threadId,
        parent.itemId,
        reply.result.threads,
      );
  }

  return (thread: Thread | null, page: ClientResult<"thread/turns">): void => {
    const { runnerId } = get();
    if (!runnerId || !thread) return;
    if (thread.ownerChatId) {
      void checkParent(runnerId, thread);
      return;
    }
    for (const turn of page.turns)
      for (const item of turn.items)
        if (isThreadParent(item, turn))
          restoreReply(runnerId, thread.id, item.id, page.threads);
  };
}
