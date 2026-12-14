// The window's runner state: connection, agents, thread list, the open threads and the member's
// sends, kept from the bridge's replies and runner notifications as the protocol's README says
// (packages/protocol/README.md). Each open thread's projection is built by projection.ts, and
// what the member sends by sends.ts. Plain TypeScript; React reads it through runner.ts.
import {
  type Activity,
  type ActivityRead,
  type Agent,
  type ClientParams,
  type ClientResult,
  errorCodes,
  type Item,
  type Language,
  language,
  MAX_ACTIVITY_PAGE,
  MAX_LISTED_THREADS,
  type Model,
  type RunnerNotification,
  type RunnerNotificationParams,
  type Thread,
  type ThreadDeltaParams,
  type ThreadEvent,
  type ThreadEventParams,
} from "@yourterms/protocol";
import type { Connection, RunnerBridge } from "../../preload/bridge.ts";
import type { MessageKey } from "../messages.ts";
import {
  applyDelta,
  applyEvent,
  fromSnapshot,
  type OpenThread,
  opening,
  upsert,
  withEarlier,
  withThreads,
} from "./projection.ts";
import {
  type AnswerState,
  type CardDraft,
  createSends,
  failure,
  type Submission,
} from "./sends.ts";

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
  defaultModelId: string | null;
  /** False until the runner confirms `models` after each (re)connect; until then they are the last known ones. */
  modelsVerified: boolean;
  /**
   * The projection of each thread the window shows, by thread ID: an agent's chat, and a thread on
   * one of its messages in the pane beside it.
   */
  open: Record<string, OpenThread>;
  submissions: Record<string, Submission>;
  /**
   * Start a thread's sends the runner accepted, by submission ID, with the chat each went to
   * and the thread it started, from the answer or the chat's record of the message, whichever came
   * first, until the window opens that thread (`takeStarted`).
   */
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
  activity: ActivityState;
  /**
   * The turn of each open conversation whose `turn/completed` the window last heard live, not in a
   * replay after a loss: what `readNow` counts as a turn the member saw end.
   */
  endedLive: Record<string, string>;
  /**
   * Rises with each Ready the window hears, also one after a loss it never saw (the link stayed
   * Ready): what a page read apart from the store reads again then, such as the Threads list.
   */
  readies: number;
};

/**
 * At most this many Activity rows stay as rows arrive: older ones go, and the cursor reaches them
 * again (the member's Show earlier activity adds a page at a time).
 */
const ACTIVITY_WINDOW = 2 * MAX_ACTIVITY_PAGE;

/** The Activity tab: the rows loaded so far, newest first, and how many are unread. */
export type ActivityState = {
  rows: Activity[];
  /** Counted by the host up to `MAX_UNREAD_ACTIVITY`. */
  unread: number;
  /** False until the first page arrives after each (re)connect. */
  loaded: boolean;
  /** The cursor of the next page; null once the last is loaded. */
  next: number | null;
  loadingMore: boolean;
  /** Why the latest page did not load. */
  error: MessageKey | null;
};

export type RunnerStore = ReturnType<typeof createRunnerStore>;

/** Whether a read the host announced covers `row`. */
function isRead(row: Activity, read: ActivityRead): boolean {
  if ("id" in read) return row.id === read.id;
  return (
    row.id <= read.through &&
    (read.threadId === null || row.threadId === read.threadId)
  );
}

/** At most this many characters of turns stay with the chats the user left (about 8 snapshots). */
const VISITED_BUDGET = 32 * 1024 * 1024;

const empty = {
  threads: [],
  agents: null,
  models: [],
  defaultModelId: null,
  modelsVerified: false,
  open: {},
  submissions: {},
  started: {},
  stopping: {},
  answers: {},
  cardDrafts: {},
  gone: {},
  deleted: {},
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
  // What hears each thread's header as the host sends it (`onHeader`).
  const headerListeners = new Set<(thread: Thread) => void>();
  /** The threads whose empty Send (`turn/resume`) is on its way. */
  const resuming = new Set<string>();
  // The conversations the window shows (`showing`).
  let visible = new Set<string>();
  // Each subscribe call takes a number, kept for its thread while it is open; a reply to an older
  // one, or for a thread closed since, is stale and ignored.
  let subscription = 0;
  const subscribed = new Map<string, number>();
  // The event each thread's replay ends with, while it comes (`thread/subscribe`'s `lastSeq`).
  const catchingUp = new Map<string, number>();
  // Each chat's projection as it was when the user left it, with the earlier pages loaded, so
  // coming back shows the same turns and catches up after them. Kept for the window's session,
  // up to `VISITED_BUDGET` characters of turns in all: past it, the chats left longest ago go,
  // and open with a fresh snapshot.
  const visited = new Map<string, { open: OpenThread; size: number }>();
  let visitedSize = 0;

  function keepVisited(open: OpenThread): void {
    forgetVisited(open.threadId);
    const size = JSON.stringify(open.turns).length;
    visited.set(open.threadId, { open, size });
    visitedSize += size;
    for (const [threadId] of visited) {
      if (visitedSize <= VISITED_BUDGET) break;
      forgetVisited(threadId);
    }
  }

  function forgetVisited(threadId: string): void {
    visitedSize -= visited.get(threadId)?.size ?? 0;
    visited.delete(threadId);
  }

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

  const sends = createSends(bridge, newId, storage, () => state, update);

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
      visited.clear();
      visitedSize = 0;
      update({
        ...empty,
        runnerId,
        submissions: sends.savedSubmissions(runnerId),
      });
    }
    update({ connection, readies: state.readies + 1 });
    sendLanguage();
    loadLists();
    // After a loss the window never saw (the link stayed Ready), an open thread is not syncing,
    // and it catches up as it is: the replay applies on top, with nothing shown meanwhile.
    for (const open of Object.values(state.open))
      void subscribe(open.threadId, open.thread ? open.lastSeq : null);
    refreshHeaders();
    sends.resendStops();
  }

  // The headers of the threads on the chats' messages, open or left, which the window holds
  // without a subscription, so it missed their `thread/updated` while it was away (a reply, or a
  // read in another app that moved `unreadFrom`): read again, `MAX_LISTED_THREADS` at a time; one
  // left out was deleted meanwhile. An open thread catches up on its own.
  function refreshHeaders(): void {
    const held = new Set(
      [
        ...Object.values(state.open),
        ...[...visited.values()].map(({ open }) => open),
      ]
        .flatMap(({ threads }) => threads.map(({ id }) => id))
        .filter((id) => !state.open[id]),
    );
    const ids = [...held];
    for (let start = 0; start < ids.length; start += MAX_LISTED_THREADS) {
      const threadIds = ids.slice(start, start + MAX_LISTED_THREADS);
      void bridge.request("thread/headers", { threadIds }).then((reply) => {
        if (reply.outcome !== "result") return;
        for (const thread of reply.result.threads) onThreadOfChat(thread);
        const found = new Set(reply.result.threads.map(({ id }) => id));
        const gone = threadIds.filter((id) => !found.has(id));
        if (gone.length > 0) removeThreads(new Set(gone));
      });
    }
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
    void loadActivity(null);
  }

  function setActivity(change: Partial<ActivityState>): void {
    update({ activity: { ...state.activity, ...change } });
  }

  // The Activity tab's first page replaces the rows, after each Ready; a later page joins them.
  async function loadActivity(before: number | null): Promise<void> {
    if (before !== null) setActivity({ loadingMore: true, error: null });
    const reply = await bridge.request("activity/list", {
      limit: MAX_ACTIVITY_PAGE,
      ...(before !== null && { before }),
    });
    if (reply.outcome !== "result") {
      setActivity({ loadingMore: false, error: failure(reply) });
      return;
    }
    const { activities, next, unread } = reply.result;
    const known = new Set(activities.map(({ id }) => id));
    setActivity({
      rows:
        before === null
          ? activities
          : [
              ...state.activity.rows.filter(({ id }) => !known.has(id)),
              ...activities,
            ],
      next,
      unread,
      loaded: true,
      loadingMore: false,
      error: null,
    });
  }

  // A row of a conversation the window shows (`showing`) is one the member is looking at as it
  // happens: it joins read, and the host is told of that row alone. A thread still opening counts,
  // since its snapshot will hold what the row says (a new thread's first reply can end before it
  // opens); one catching up after a lost connection does not, as the agents' unread marks (README,
  // Activity). Arrivals keep the rows within `ACTIVITY_WINDOW`; older ones stay behind the cursor.
  function onActivity({
    unread,
    added,
    changed,
    read,
  }: RunnerNotificationParams<"activity/updated">): void {
    let rows = state.activity.rows;
    if (read)
      rows = rows.map((row) =>
        !row.read && isRead(row, read) ? { ...row, read: true } : row,
      );
    // A card's row says how it was settled, read; a reply's, unread again (Mark as unread).
    if (changed)
      rows = rows.map((row) => (row.id === changed.id ? changed : row));
    if (added && !rows.some(({ id }) => id === added.id)) {
      const seen = seesNow(added.threadId);
      const next = within([{ ...added, read: seen }, ...rows]);
      if (seen) {
        readActivity({ id: added.id });
        setActivity({ ...next, unread: Math.max(unread - 1, 0) });
        return;
      }
      setActivity({ ...next, unread });
      return;
    }
    setActivity({ rows, unread });
  }

  /**
   * The member is looking at the thread as what arrives now happens: it shows, also while it still
   * opens, but not while it catches up after a lost connection.
   */
  function seesNow(threadId: string): boolean {
    const open = state.open[threadId];
    return (
      visible.has(threadId) &&
      open !== undefined &&
      (open.thread === null || !open.syncing) &&
      state.connection.state === "ready"
    );
  }

  /**
   * The thread fails as the member looks at it: its header turns failed in a live event, not a
   * replay after a loss nor a later header that carries a failure already held, while the thread
   * shows (the chat on its Messages tab, the thread in the pane). It is seen failing, as an
   * Activity row arriving there is read.
   */
  function failsInView(open: OpenThread, thread: Thread): boolean {
    return (
      thread.failed &&
      open.thread?.failed === false &&
      !open.syncing &&
      !catchingUp.has(open.threadId) &&
      visible.has(open.threadId) &&
      state.connection.state === "ready"
    );
  }

  /**
   * What an open thread's next event tells beyond its projection: a new header moves the thread
   * list, and a failure seen live is seen; a turn's end heard live, not in a replay after a loss,
   * is one `readNow` may count as seen.
   */
  function heard(open: OpenThread, event: ThreadEvent): void {
    if (event.type === "thread/updated") {
      update({ threads: listed(state.threads, event.thread) });
      if (failsInView(open, event.thread))
        void bridge.request("thread/open", { threadId: event.thread.id });
    } else if (
      event.type === "turn/completed" &&
      !open.syncing &&
      !catchingUp.has(open.threadId)
    )
      update({
        endedLive: { ...state.endedLive, [open.threadId]: event.turn.id },
      });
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

  /** The newest `size` of `rows`, with the cursor moved to the last kept when some go. */
  function within(
    rows: Activity[],
    size = ACTIVITY_WINDOW,
  ): Pick<ActivityState, "rows" | "next"> {
    if (rows.length <= size) return { rows, next: state.activity.next };
    const kept = rows.slice(0, size);
    return { rows: kept, next: kept.at(-1)?.id ?? null };
  }

  // Marks rows read on the host: one row, or those of a thread or all up to `through`; the change
  // arrives as `activity/updated` to every app, this one too.
  function readActivity(read: ActivityRead): void {
    void bridge.request("activity/read", read).then((reply) => {
      if (reply.outcome === "result")
        setActivity({ unread: reply.result.unread });
    });
  }

  async function subscribe(
    threadId: string,
    afterSeq: number | null,
  ): Promise<void> {
    const mine = ++subscription;
    subscribed.set(threadId, mine);
    catchingUp.delete(threadId);
    const reply = await bridge.request("thread/subscribe", {
      threadId,
      afterSeq,
    });
    if (subscribed.get(threadId) !== mine) return;
    if (reply.outcome === "error") {
      // The runner cannot replay from there: take a fresh snapshot instead. A thread the host no
      // longer has (deleted while the window was away, or a search match deleted since) is gone,
      // as a deletion the window heard: what showed it lets go of it.
      if (afterSeq !== null) await subscribe(threadId, null);
      else if (reply.error.code === errorCodes.not_found)
        removeThreads(new Set([threadId]));
      else {
        closeThread(threadId);
        forgetVisited(threadId);
      }
      return;
    }
    // Otherwise the connection dropped, and the next Ready subscribes again.
    if (reply.outcome !== "result") return;
    // A catch-up the runner would replay too much of comes as a fresh snapshot too: it replaces
    // the projection, earlier pages included, as a first opening's does.
    const { result } = reply;
    if (result.snapshot === null)
      return awaitReplay(threadId, afterSeq, result.lastSeq);
    const { snapshot } = result;
    const open = state.open[threadId];
    if (open) setOpen(fromSnapshot(open, snapshot));
    sends.settleSnapshot(snapshot);
  }

  function onNotification(notification: RunnerNotification): void {
    switch (notification.method) {
      case "agent/updated":
        setAgent(notification.params.agent);
        break;
      case "model/updated":
        onModels(notification.params.models);
        break;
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
        onActivity(notification.params);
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

  // Activity names a thread on a message by its title: the rows held take a new one as its
  // `thread/updated` comes, whether or not the window holds the thread; one a deleted first
  // message took comes so too.
  function retitleActivity({ id, title }: Thread): void {
    const named = (row: Activity) =>
      row.threadId === id && row.thread !== null && row.thread !== title;
    if (state.activity.rows.some(named))
      setActivity({
        rows: state.activity.rows.map((row) =>
          named(row) ? { ...row, thread: title } : row,
        ),
      });
  }

  // An agent goes with its threads, listed or open, and its Activity rows, also those of threads
  // the list lacks.
  function removeAgent(agentId: string): void {
    setActivity({
      rows: state.activity.rows.filter((row) => row.agentId !== agentId),
    });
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
    for (const threadId of gone) forgetVisited(threadId);
    for (const threadId of gone) subscribed.delete(threadId);
    // The chats' lines of these threads go too, open or left, so a chat opened again does not
    // bring a line back.
    const withoutGone = (projection: OpenThread): OpenThread =>
      projection.threads.some((thread) => gone.has(thread.id))
        ? {
            ...projection,
            threads: projection.threads.filter(
              (thread) => !gone.has(thread.id),
            ),
          }
        : projection;
    for (const [id, left] of visited)
      visited.set(id, { ...left, open: withoutGone(left.open) });
    const open = Object.fromEntries(
      Object.entries(state.open).flatMap(([id, projection]) =>
        gone.has(id) ? [] : [[id, withoutGone(projection)]],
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
    setActivity({
      rows: state.activity.rows.filter(({ threadId }) => !gone.has(threadId)),
    });
  }

  /** The chat's lines hold the thread already, or the message it hangs on is loaded. */
  function linesHold(chat: OpenThread, thread: Thread): boolean {
    const itemId = thread.parent?.itemId;
    return (
      chat.threads.some(({ id }) => id === thread.id) ||
      chat.turns.some((turn) => turn.items.some(({ id }) => id === itemId))
    );
  }

  // A thread on a message of a chat moves that chat's line for it: open, or left, so the chat
  // opened again shows it as it is.
  function onThreadOfChat(thread: Thread): void {
    if (thread.parent === null) return;
    const chat = state.open[thread.parent.threadId];
    // Only a thread on a message the chat has loaded joins its lines; one elsewhere comes with the
    // page that loads its message, or the Threads tab's pages, so the lines never grow with every
    // thread of the chat that changes (code review).
    if (chat?.thread && linesHold(chat, thread))
      setOpen(withThreads(chat, [thread]));
    const left = visited.get(thread.parent.threadId);
    if (left?.open.threads.some(({ id }) => id === thread.id))
      visited.set(thread.parent.threadId, {
        ...left,
        open: withThreads(left.open, [thread]),
      });
  }

  function onEvent(params: ThreadEventParams): void {
    if (params.event.type === "item/updated")
      onParentChanged(params.event.item);
    if (params.event.type === "thread/updated") {
      onThreadOfChat(params.event.thread);
      retitleActivity(params.event.thread);
    }
    applyThreadEvent(params);
  }

  // A replay follows its reply, so the thread has caught up once its event `lastSeq` applies.
  // One that replays events after `afterSeq` reads the threads started meanwhile (`adoptThreads`).
  function awaitReplay(
    threadId: string,
    afterSeq: number | null,
    lastSeq: number,
  ): void {
    if ((state.open[threadId]?.lastSeq ?? 0) < lastSeq)
      catchingUp.set(threadId, lastSeq);
    else updateOpen(threadId, { syncing: false });
    if (afterSeq !== null && afterSeq < lastSeq) adoptThreads(threadId);
  }

  /** The projection after its event `seq`, no longer syncing once that event ends its replay. */
  function afterReplay(projection: OpenThread, seq: number): OpenThread {
    if (catchingUp.get(projection.threadId) !== seq) return projection;
    catchingUp.delete(projection.threadId);
    return { ...projection, syncing: false };
  }

  function applyThreadEvent({ threadId, seq, event }: ThreadEventParams): void {
    const open = state.open[threadId];
    // Threads not open, and an open one before its snapshot (which covers these events), only
    // keep the thread list current.
    if (!open?.thread) {
      if (event.type === "thread/updated") onHeaderOnly(event.thread);
      return;
    }
    if (seq <= open.lastSeq) return; // a duplicate
    if (seq > open.lastSeq + 1) {
      // A gap: keep the last state and catch up after the last applied event. During a
      // catch-up its replay brings this event again, so it starts no second one.
      if (!open.syncing) {
        updateOpen(threadId, { syncing: true });
        void subscribe(threadId, open.lastSeq);
      }
      return;
    }
    heard(open, event);
    setOpen(afterReplay(applyEvent(open, seq, event), seq));
    sends.settleEvent(threadId, event);
    if (event.type === "thread/updated") tellHeader(event.thread);
  }

  // A chat that catches up after the window was away may hold messages with threads started on them
  // meanwhile, such as a routine's run the host started as it came back, whose headers went out
  // before the window was connected: read the chat's newest threads, and those on its loaded
  // messages join their lines. The reply comes after the replay, so the messages are there.
  function adoptThreads(threadId: string): void {
    if (state.open[threadId]?.thread?.parent !== null) return;
    void bridge
      .request("thread/onChat", { chatId: threadId, after: null })
      .then((reply) => {
        if (reply.outcome !== "result") return;
        for (const thread of reply.result.threads) onThreadOfChat(thread);
      });
  }

  // A message a thread hangs on changed in its chat, such as a routine's run summary taking its
  // result: the threads open or kept on it show it as it is now, also opened again from the cache.
  function onParentChanged(item: Item): void {
    for (const each of Object.values(state.open))
      if (each.parent?.id === item.id) setOpen({ ...each, parent: item });
    for (const [id, left] of visited)
      if (left.open.parent?.id === item.id)
        visited.set(id, { ...left, open: { ...left.open, parent: item } });
  }

  // A header of a thread the window does not show keeps the thread list current.
  function onHeaderOnly(thread: Thread): void {
    update({ threads: listed(state.threads, thread) });
    sends.settleStops(thread);
    tellHeader(thread);
  }

  function tellHeader(thread: Thread): void {
    for (const listener of headerListeners) listener(thread);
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

  // A chat and the thread in the pane beside it are open together: opening one closes every
  // other thread but `beside`.
  function openThread(threadId: string, beside: string | null = null): void {
    for (const other of Object.keys(state.open))
      if (other !== threadId && other !== beside) closeThread(other);
    if (state.open[threadId]) return;
    const left = visited.get(threadId)?.open;
    setOpen(left ?? opening(threadId));
    if (state.connection.state === "ready")
      void subscribe(threadId, left ? left.lastSeq : null);
  }

  function closeThread(threadId: string): void {
    const { [threadId]: open, ...others } = state.open;
    if (!open) return;
    if (open.thread)
      keepVisited({
        ...open,
        syncing: true,
        loadingEarlier: false,
        earlierError: null,
      });
    subscribed.delete(threadId);
    update({ open: others });
    void bridge.request("thread/unsubscribe", { threadId });
  }

  // Agents are announced with `agent/updated` too; the reply brings the agent at once. Each
  // resolves the catalogue key of the reason when the host did not do it.
  async function changeAgent<M extends "agent/create" | "agent/update">(
    method: M,
    params: ClientParams<M>,
  ): Promise<Agent | MessageKey> {
    const reply = await bridge.request(method, params);
    // Only a new model refuses an update as too long: an answer waiting for the agent is longer
    // than that model reads at once.
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.text_too_long
    )
      return "settings.modelReadsLess";
    // New agent names no model, so the host has none an agent can be given: none at all, or none
    // switched on.
    if (
      method === "agent/create" &&
      reply.outcome === "error" &&
      reply.error.code === errorCodes.model_unavailable
    )
      return state.connection.state === "ready" &&
        !state.connection.runner.modelReady
        ? "runner.modelNotReady"
        : "newAgent.modelOff";
    if (reply.outcome !== "result") return failure(reply);
    setAgent(reply.result.agent);
    return reply.result.agent;
  }

  // The compaction runs as a turn of its own, which arrives as the thread's events.
  async function compactThread(threadId: string): Promise<MessageKey | null> {
    const reply = await bridge.request("thread/compact", { threadId });
    if (reply.outcome === "result") return null;
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.thread_busy
    )
      return "context.busy";
    // After a switch to a model that reads less at once than the latest message holds.
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.text_too_long
    )
      return "context.latestTooLong";
    return failure(reply);
  }

  // An empty Send (`turn/resume`): its turn arrives as the thread's events; a refusal says
  // why. One request per thread at a time, so a second press while the first is on its way sends
  // nothing.
  async function resumeTurn(threadId: string): Promise<MessageKey | null> {
    if (resuming.has(threadId)) return null;
    resuming.add(threadId);
    const reply = await bridge
      .request("turn/resume", { threadId })
      .finally(() => resuming.delete(threadId));
    if (reply.outcome === "result") return null;
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.thread_busy
    )
      return "context.busy";
    return failure(reply);
  }

  // A thread's deletion arrives as `thread/deleted` too; the reply removes it at once.
  async function deleteThread(threadId: string): Promise<MessageKey | null> {
    const reply = await bridge.request("thread/delete", { threadId });
    if (reply.outcome !== "result")
      return reply.outcome === "error" &&
        reply.error.code === errorCodes.thread_busy
        ? "thread.deleteBusy"
        : failure(reply);
    removeThreads(new Set([threadId]));
    return null;
  }

  // Delete message: the message comes back deleted in its thread's events.
  async function deleteMessage(
    threadId: string,
    itemId: string,
  ): Promise<MessageKey | null> {
    const reply = await bridge.request("message/delete", { threadId, itemId });
    return reply.outcome === "result" ? null : failure(reply);
  }

  // The old chat and its threads go as `thread/deleted`; the agent comes with its new chat.
  async function resetChat(agentId: string): Promise<MessageKey | null> {
    const reply = await bridge.request("agent/resetChat", { agentId });
    if (reply.outcome !== "result")
      return reply.outcome === "error" &&
        reply.error.code === errorCodes.thread_busy
        ? "agent.resetBusy"
        : failure(reply);
    setAgent(reply.result.agent);
    return null;
  }

  async function deleteAgent(agentId: string): Promise<MessageKey | null> {
    const reply = await bridge.request("agent/delete", { agentId });
    if (reply.outcome !== "result")
      return reply.outcome === "error" &&
        reply.error.code === errorCodes.thread_busy
        ? "agent.deleteBusy"
        : failure(reply);
    removeAgent(agentId);
    return null;
  }

  // The page of turns before the open thread's first one. A reply that no longer fits, because
  // the chat closed or a fresh snapshot replaced its turns, is dropped.
  async function loadEarlier(threadId: string): Promise<void> {
    const open = state.open[threadId];
    if (!open || open.earlier === null || open.loadingEarlier) return;
    const before = open.earlier;
    updateOpen(threadId, { loadingEarlier: true, earlierError: null });
    const reply = await bridge.request("thread/turns", { threadId, before });
    const now = state.open[threadId];
    if (now?.earlier !== before) return;
    if (reply.outcome !== "result") {
      updateOpen(threadId, {
        loadingEarlier: false,
        earlierError:
          reply.outcome === "error"
            ? "host.error"
            : reply.outcome === "notSent"
              ? "host.notConnected"
              : "host.noAnswer",
      });
      return;
    }
    const { turns, earlier } = reply.result;
    setOpen(withEarlier(now, turns, earlier, reply.result.threads));
    sends.settleSends(threadId, turns);
  }

  bridge.onConnection(onConnection);
  bridge.onEvent(onNotification);

  return {
    getState: (): RunnerState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /**
     * Calls `listener` with each thread's header as the host sends it (`thread/updated`, which
     * reaches every client), once it applies, so a list that holds a copy of a header, such as the
     * Threads tab's pages or a search's results, keeps it current; resolves the unsubscribe.
     */
    onHeader(listener: (thread: Thread) => void): () => void {
      headerListeners.add(listener);
      return () => {
        headerListeners.delete(listener);
      };
    },
    /** Opens a thread's projection, keeping the thread `beside` open with it; every other closes. */
    openThread,
    /** Closes the thread `threadId` if it is open. */
    closeThread,
    /** Tells the runner the language saved under `languageKey`, now if it is Ready, else when it is. */
    languageChanged(): void {
      if (state.connection.state === "ready") sendLanguage();
    },
    /** Loads the page of turns before the open thread's first one into `open.turns`. */
    loadEarlier(threadId: string): void {
      void loadEarlier(threadId);
    },
    ...sends.actions,
    /**
     * A page of a thread's turns apart from its projection (`thread/turns`), such as the page that
     * ends with a search match's turn; resolves it, or the catalogue key of why not.
     */
    async loadTurns(
      params: ClientParams<"thread/turns">,
    ): Promise<ClientResult<"thread/turns"> | MessageKey> {
      const reply = await bridge.request("thread/turns", params);
      if (reply.outcome !== "result") return failure(reply);
      const open = state.open[params.threadId];
      if (open?.thread) setOpen(withThreads(open, reply.result.threads));
      return reply.result;
    },
    /** A page of the Threads list of the chat `chatId` (`thread/onChat`), or why not. */
    async threadsOnChat(
      chatId: string,
      after: string | null,
      failed = false,
    ): Promise<ClientResult<"thread/onChat"> | MessageKey> {
      const reply = await bridge.request("thread/onChat", {
        chatId,
        after,
        ...(failed && { failed: true as const }),
      });
      return reply.outcome === "result" ? reply.result : failure(reply);
    },
    /**
     * The app's search: messages of one agent's threads, or of all, newest first (`message/search`);
     * resolves a page of them, or the catalogue key of why not.
     */
    async searchMessages(
      params: ClientParams<"message/search">,
    ): Promise<ClientResult<"message/search"> | MessageKey> {
      const reply = await bridge.request("message/search", params);
      return reply.outcome === "result" ? reply.result : failure(reply);
    },
    /**
     * The app's search for threads by title: of one agent, or of all, newest thread first
     * (`thread/search`); resolves a page of them, or the catalogue key of why not.
     */
    async searchThreads(
      params: ClientParams<"thread/search">,
    ): Promise<ClientResult<"thread/search"> | MessageKey> {
      const reply = await bridge.request("thread/search", params);
      return reply.outcome === "result" ? reply.result : failure(reply);
    },
    /**
     * Switches models on or off for the host's pickers (`model/setShown`); resolves null once the
     * host took it, or the catalogue key of why not. The change arrives once, as `model/updated`,
     * which the host sends before its reply.
     */
    async setModelsShown(
      modelIds: string[],
      shown: boolean,
    ): Promise<MessageKey | null> {
      const reply = await bridge.request("model/setShown", { modelIds, shown });
      return reply.outcome === "result" ? null : failure(reply);
    },
    /** Creates an agent with its chat; resolves the agent, or the catalogue key of why not. */
    createAgent: (params: ClientParams<"agent/create">) =>
      changeAgent("agent/create", params),
    /**
     * Changes an agent: its name, avatar or colour, pin, hide, archive, unread or default; resolves
     * as `createAgent`.
     */
    updateAgent: (
      agentId: string,
      change: Omit<ClientParams<"agent/update">, "agentId">,
    ) => changeAgent("agent/update", { agentId, ...change }),
    /**
     * Deletes an agent with its chat, files and computer; resolves null once it is gone, or the
     * catalogue key of why not.
     */
    deleteAgent,
    /** Compacts a chat's context in a turn of its own; resolves as `deleteAgent`. */
    compactThread,
    resumeTurn,
    /** Deletes a thread on a message; resolves as `deleteAgent`. */
    deleteThread,
    /**
     * Rename thread… (`title`) or Mark as unread (`unread`) on a thread on a message; resolves as
     * `deleteAgent`. The change arrives as the thread's `thread/updated`.
     */
    async updateThread(
      threadId: string,
      change: Pick<ClientParams<"thread/update">, "title" | "unread">,
    ): Promise<MessageKey | null> {
      const reply = await bridge.request("thread/update", {
        threadId,
        ...change,
      });
      // The host refuses Mark as unread for a thread without a reply of its agent's to mark.
      if (
        change.unread &&
        reply.outcome === "error" &&
        reply.error.code === errorCodes.invalid_params
      )
        return "thread.markUnreadNone";
      return reply.outcome === "result" ? null : failure(reply);
    },
    deleteMessage,
    /** Empties an agent's chat and deletes its threads; resolves as `deleteAgent`. */
    resetChat,
    /**
     * Marks read the Activity rows of the thread `threadId` the member opened, or with null every
     * row (Mark all as read), up to the newest row the window holds: one that arrives meanwhile stays
     * unread.
     */
    readActivity(threadId: string | null): void {
      const newest = state.activity.rows[0];
      if (state.activity.unread > 0 && newest)
        readActivity({ threadId, through: newest.id });
    },
    /**
     * The conversations the window shows now, whose new Activity rows the member sees arrive: the
     * chat, unless the thread pane covers it, and the thread in the pane.
     */
    showing(threadIds: string[]): void {
      visible = new Set(threadIds);
    },
    /** Back to the newest page of rows, as the member leaves the Activity tab. */
    trimActivity(): void {
      const { rows, next } = within(state.activity.rows, MAX_ACTIVITY_PAGE);
      if (rows !== state.activity.rows) setActivity({ rows, next });
    },
    /** Loads the Activity tab's next page, or its first again after it failed. */
    loadMoreActivity(): void {
      const { next, loaded, loadingMore } = state.activity;
      if (loadingMore) return;
      if (!loaded) void loadActivity(null);
      else if (next !== null) void loadActivity(next);
    },
    /**
     * The member opened the thread `threadId`, from its row, its line, a search or Activity, also
     * again while its pane shows: a failure it held is seen (`thread/open`).
     */
    acknowledgeThread: acknowledge,
    /** Tells the host the member opened the agent, which is then no longer unread. */
    openAgent(agentId: string): void {
      void bridge.request("agent/open", { agentId }).then((reply) => {
        if (reply.outcome === "result") setAgent(reply.result.agent);
      });
    },
    /** Keeps a file on the host for the next message to `agentId`. */
    uploadFile: (params: ClientParams<"file/upload">) =>
      bridge.request("file/upload", params),
    /** The bytes of a file sent with a message or shared by an agent. */
    readFile: (fileId: string) => bridge.request("file/read", { fileId }),
    /**
     * A page of the chat's background tasks, newest first, for the Background work tab: with
     * `after` null every running one and the newest ended, else the ended ones before `after`.
     */
    listTasks: (threadId: string, after: string | null) =>
      bridge.request("task/list", { threadId, after }),
    /** What a background command printed so far. */
    readTaskOutput: (threadId: string, taskId: string) =>
      bridge.request("task/output", { threadId, taskId }),
    /** Try again after Runner unavailable. */
    reconnect(): void {
      bridge.reconnect();
    },
  };
}

/**
 * The thread list after a thread's change: the agents' chats, and the threads on their messages
 * while they are busy (a reply, a card or background work), as `thread/list` gives them, which the
 * agents' statuses and the Threads tab count and list; a thread that is only failed leaves it, as
 * its chat's `failedThreads` counts it. An idle thread on a message leaves it, so
 * the list does not grow with every thread touched in a session; a chat's lines come from its pages
 * (`OpenThread.threads`).
 */
function listed(threads: Thread[], thread: Thread): Thread[] {
  const idle =
    thread.parent !== null &&
    thread.activeTurnId === null &&
    thread.openCards === 0 &&
    thread.runningTasks === 0;
  if (!idle) return upsert(threads, thread);
  return threads.some(({ id }) => id === thread.id)
    ? threads.filter(({ id }) => id !== thread.id)
    : threads;
}
