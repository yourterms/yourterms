// The open threads: opening and closing them, their subscriptions, catching up after a gap or a
// lost connection, and their events as they apply; and what the window shows of them
// (`showing`). Part of the runner store (store.ts), which gives it the state.
import {
  errorCodes,
  type Thread,
  type ThreadEvent,
  type ThreadEventParams,
  type ThreadSnapshot,
} from "@yourterms/protocol";
import type { RunnerBridge } from "../../preload/bridge.ts";
import type { createLines } from "./lines.ts";
import {
  applyEvent,
  fromSnapshot,
  type OpenThread,
  opening,
  upsert,
  withEarlier,
} from "./projection.ts";
import type { createSends } from "./sends.ts";
import type { RunnerState } from "./store.ts";

/**
 * The store's open threads, on its state: `get` reads it, `update`, `setOpen` and `updateOpen`
 * change it, and `copyHeader` takes a thread's header into its copies beyond the thread list;
 * `sends` settles what their events show, `lines` keeps the chats left, and `removeThreads`
 * removes threads the host no longer has.
 */
export function createThreads(
  bridge: RunnerBridge,
  get: () => RunnerState,
  store: {
    update: (change: Partial<RunnerState>) => void;
    copyHeader: (thread: Thread) => void;
    setOpen: (open: OpenThread) => void;
    updateOpen: (threadId: string, change: Partial<OpenThread>) => void;
    sends: ReturnType<typeof createSends>;
    lines: ReturnType<typeof createLines>;
    removeThreads: (gone: Set<string>) => void;
  },
) {
  const {
    update,
    copyHeader,
    setOpen,
    updateOpen,
    sends,
    lines,
    removeThreads,
  } = store;
  // A thread's header as the host sent it moves the thread list (`listed`).
  function listThread(thread: Thread): void {
    const { threads, working } = get();
    update({
      threads: listed(threads, thread),
      working: withWorking(working, thread),
    });
  }

  // What hears each thread's header as the host sends it (`onHeader`).
  const headerListeners = new Set<(thread: Thread) => void>();
  // The conversations the window shows (`showing`).
  let visible = new Set<string>();
  // Each subscribe call takes a number, kept for its thread while it is open; a reply to an older
  // one, or for a thread closed since, is stale and ignored.
  let subscription = 0;
  const subscribed = new Map<string, number>();
  // The event each thread's replay ends with, while it comes (`thread/subscribe`'s `lastSeq`).
  const catchingUp = new Map<string, number>();

  /**
   * The member is looking at the thread as what arrives now happens: it shows, also while it still
   * opens, but not while it catches up after a lost connection.
   */
  function seesNow(threadId: string): boolean {
    const open = get().open[threadId];
    return (
      visible.has(threadId) &&
      open !== undefined &&
      (open.thread === null || !open.syncing) &&
      get().connection.state === "ready"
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
      get().connection.state === "ready"
    );
  }

  /**
   * What an open thread's next event tells beyond its projection: a new header moves the thread
   * list, and a failure seen live is seen; a turn's end heard live, not in a replay after a loss,
   * is one `readNow` may count as seen.
   */
  function heard(open: OpenThread, event: ThreadEvent): void {
    if (event.type === "thread/updated") {
      listThread(event.thread);
      if (failsInView(open, event.thread))
        void bridge.request("thread/open", { threadId: event.thread.id });
    } else if (
      event.type === "turn/completed" &&
      !open.syncing &&
      !catchingUp.has(open.threadId)
    )
      update({
        endedLive: { ...get().endedLive, [open.threadId]: event.turn.id },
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
    // A snapshot may stand for events the window held back past a gap, which nothing brings
    // again, so it reaches every copy they would have, also once the thread has closed.
    if (reply.outcome === "result" && reply.result.snapshot !== null)
      copySnapshot(reply.result.snapshot);
    if (subscribed.get(threadId) !== mine) return;
    if (reply.outcome === "error")
      return refused(threadId, afterSeq, reply.error.code);
    // Otherwise the connection dropped, and the next Ready subscribes again.
    if (reply.outcome !== "result") return;
    // A catch-up the runner would replay too much of comes as a fresh snapshot too: it replaces
    // the projection, earlier pages included, as a first opening's does.
    const { result } = reply;
    if (result.snapshot === null)
      return awaitReplay(threadId, afterSeq, result.lastSeq);
    const { snapshot } = result;
    const open = get().open[threadId];
    if (open) setOpen(fromSnapshot(open, snapshot));
    sends.settleSnapshot(snapshot);
  }

  // The runner cannot replay from there: take a fresh snapshot instead. A thread the host no
  // longer has (deleted while the window was away, or a search match deleted since) is gone, as a
  // deletion the window heard: what showed it lets go of it.
  async function refused(
    threadId: string,
    afterSeq: number | null,
    code: number,
  ): Promise<void> {
    if (afterSeq !== null) await subscribe(threadId, null);
    else if (code === errorCodes.not_found) removeThreads(new Set([threadId]));
    else {
      closeThread(threadId);
      lines.forgetVisited(threadId);
    }
  }

  // The copies of a snapshot's header beyond its projection (the chat's line, Activity rows, the
  // thread list, what holds a copy of it), and of the messages on its page that threads open or
  // kept hang on.
  function copySnapshot(snapshot: ThreadSnapshot): void {
    copyHeader(snapshot.thread);
    lines.onParentsChanged(snapshot.turns.flatMap(({ items }) => items));
    listThread(snapshot.thread);
    tellHeader(snapshot.thread);
  }

  // A replay follows its reply, so the thread has caught up once its event `lastSeq` applies.
  // A catch-up reads the threads started meanwhile (`adoptThreads`), also one that replays
  // nothing: a thread started on a message the chat holds changes no event of the chat's.
  function awaitReplay(
    threadId: string,
    afterSeq: number | null,
    lastSeq: number,
  ): void {
    if ((get().open[threadId]?.lastSeq ?? 0) < lastSeq)
      catchingUp.set(threadId, lastSeq);
    else updateOpen(threadId, { syncing: false });
    if (afterSeq !== null) void lines.adoptThreads(threadId);
  }

  /** The projection after its event `seq`, no longer syncing once that event ends its replay. */
  function afterReplay(projection: OpenThread, seq: number): OpenThread {
    if (catchingUp.get(projection.threadId) !== seq) return projection;
    catchingUp.delete(projection.threadId);
    return { ...projection, syncing: false };
  }

  /**
   * Whether the thread's event applies, decided before anything changes, so every copy it reaches
   * changes with the projection or not at all: an open thread's event applies next in its
   * sequence, a duplicate never, and one past a gap only as the catch-up it starts replays it.
   * A thread not open, or open before its snapshot (which covers these events), has no sequence
   * the window follows, and its header applies as it comes.
   */
  function applies({ threadId, seq }: ThreadEventParams): boolean {
    const open = get().open[threadId];
    if (!open?.thread) return true;
    if (seq <= open.lastSeq) return false; // a duplicate
    if (seq > open.lastSeq + 1) {
      // A gap: keep the last state and catch up after the last applied event. During a
      // catch-up its replay brings this event again, so it starts no second one.
      if (!open.syncing) {
        updateOpen(threadId, { syncing: true });
        void subscribe(threadId, open.lastSeq);
      }
      return false;
    }
    return true;
  }

  /** Applies the thread's event, one that `applies`. */
  function applyThreadEvent({ threadId, seq, event }: ThreadEventParams): void {
    const open = get().open[threadId];
    // Threads not open, and an open one before its snapshot, only keep the thread list current.
    if (!open?.thread) {
      if (event.type === "thread/updated") onHeaderOnly(event.thread);
      return;
    }
    heard(open, event);
    setOpen(afterReplay(applyEvent(open, seq, event), seq));
    sends.settleEvent(threadId, event);
    if (event.type === "thread/updated") tellHeader(event.thread);
  }

  // A header of a thread the window does not show keeps the thread list current.
  function onHeaderOnly(thread: Thread): void {
    listThread(thread);
    sends.settleStops(thread);
    tellHeader(thread);
  }

  function tellHeader(thread: Thread): void {
    for (const listener of headerListeners) listener(thread);
  }

  // A chat and the thread in the pane beside it are open together: opening one closes every
  // other thread but `beside`.
  function openThread(threadId: string, beside: string | null = null): void {
    for (const other of Object.keys(get().open))
      if (other !== threadId && other !== beside) closeThread(other);
    if (get().open[threadId]) return;
    const left = lines.left(threadId);
    setOpen(left ?? opening(threadId));
    if (get().connection.state === "ready")
      void subscribe(threadId, left ? left.lastSeq : null);
  }

  function closeThread(threadId: string): void {
    const { [threadId]: open, ...others } = get().open;
    if (!open) return;
    if (open.thread)
      lines.keepVisited({
        ...open,
        syncing: true,
        loadingEarlier: false,
        earlierError: null,
      });
    subscribed.delete(threadId);
    update({ open: others });
    void bridge.request("thread/unsubscribe", { threadId });
  }

  // The page of turns before the open thread's first one. A reply that no longer fits, because
  // the chat closed or a fresh snapshot replaced its turns, is dropped.
  async function loadEarlier(threadId: string): Promise<void> {
    const open = get().open[threadId];
    if (!open || open.earlier === null || open.loadingEarlier) return;
    const before = open.earlier;
    updateOpen(threadId, { loadingEarlier: true, earlierError: null });
    const reply = await bridge.request("thread/turns", { threadId, before });
    const now = get().open[threadId];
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

  return {
    seesNow,
    subscribe,
    applies,
    applyThreadEvent,
    /** Lets go of the subscriptions of the threads `gone`. */
    forget(gone: Set<string>): void {
      for (const threadId of gone) subscribed.delete(threadId);
    },
    actions: {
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
      /** Loads the page of turns before the open thread's first one into `open.turns`. */
      loadEarlier(threadId: string): void {
        void loadEarlier(threadId);
      },
      /**
       * The conversations the window shows now, whose new Activity rows the member sees arrive: the
       * chat, unless the thread pane covers it, and the thread in the pane.
       */
      showing(threadIds: string[]): void {
        visible = new Set(threadIds);
      },
    },
  };
}

/** Whether a thread runs work that holds the app's update: a turn or background work. */
export function isWorking(thread: Thread): boolean {
  return (
    !thread.archived &&
    (thread.activeTurnId !== null || thread.runningTasks > 0)
  );
}

/**
 * The working threads after a thread's change; copied only when the thread starts or stops
 * working, so it costs what the threads working at once count, nothing per agent.
 */
function withWorking(
  working: ReadonlySet<string> | null,
  thread: Thread,
): ReadonlySet<string> | null {
  if (working === null || working.has(thread.id) === isWorking(thread))
    return working;
  const next = new Set(working);
  if (isWorking(thread)) next.add(thread.id);
  else next.delete(thread.id);
  return next;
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
