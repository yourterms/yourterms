// The chats the member left, kept to open again as they were (`visited`), and the chats' lines:
// the threads on their messages, kept current in the chats open and left. Part of the runner
// store (store.ts), which gives it the state.
import {
  type Item,
  MAX_LISTED_THREADS,
  type Thread,
} from "@yourterms/protocol";
import type { RunnerBridge, RunnerReply } from "../../preload/bridge.ts";
import { type OpenThread, withThreads, withTurnsShown } from "./projection.ts";
import type { RunnerState } from "./store.ts";

/** At most this many characters of turns stay with the chats the user left (about 8 snapshots). */
const VISITED_BUDGET = 32 * 1024 * 1024;

/**
 * The store's chats left and lines, on its state: `get` reads it, `setOpen` changes an open
 * thread's projection, and `removeThreads` removes threads the host no longer has.
 */
export function createLines(
  bridge: RunnerBridge,
  get: () => RunnerState,
  setOpen: (open: OpenThread) => void,
  removeThreads: (gone: Set<string>) => void,
) {
  // Each chat's projection as it was when the user left it, with the earlier pages loaded, so
  // coming back shows the same turns and catches up after them. Kept for the window's session,
  // up to `VISITED_BUDGET` characters of turns in all: past it, the chats left longest ago go,
  // and open with a fresh snapshot.
  const visited = new Map<string, { open: OpenThread; size: number }>();
  let visitedSize = 0;

  // What is kept is counted: the turns as they show, text streamed into them included.
  function keepVisited(left: OpenThread): void {
    const open = withTurnsShown(left);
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

  // The headers of the threads on the chats' messages, open or left, which the window holds
  // without a subscription, so it missed their `thread/updated` while it was away (a reply, or a
  // read in another app that moved `unreadFrom`): read again, `MAX_LISTED_THREADS` at a time; one
  // left out was deleted meanwhile. An open thread catches up on its own.
  function refreshHeaders(): void {
    const held = new Set(
      [
        ...Object.values(get().open),
        ...[...visited.values()].map(({ open }) => open),
      ]
        .flatMap(({ threads }) => threads.map(({ id }) => id))
        .filter((id) => !get().open[id]),
    );
    const ids = [...held];
    for (let start = 0; start < ids.length; start += MAX_LISTED_THREADS) {
      const threadIds = ids.slice(start, start + MAX_LISTED_THREADS);
      void bridge.request("thread/headers", { threadIds }).then((reply) => {
        if (reply.outcome !== "result") return;
        onThreadsOfChats(reply.result.threads);
        const found = new Set(reply.result.threads.map(({ id }) => id));
        const gone = threadIds.filter((id) => !found.has(id));
        if (gone.length > 0) removeThreads(new Set(gone));
      });
    }
  }

  // Threads on messages move their chats' lines, each chat's once for all of them.
  function onThreadsOfChats(threads: Thread[]): void {
    const byChat = Map.groupBy(
      threads.filter(({ parent }) => parent !== null),
      ({ parent }) => parent?.threadId ?? "",
    );
    for (const [chatId, ofChat] of byChat) onThreadsOfChat(chatId, ofChat);
  }

  // Threads on messages of the chat `chatId` move its lines for them: open, or left, so the chat
  // opened again shows them as they are. Each copy is read once and changes once, however many
  // threads come, so a page of them costs one pass over the chat's lines, not one per thread.
  function onThreadsOfChat(chatId: string, threads: Thread[]): void {
    const chat = get().open[chatId];
    // Only a thread on a message the chat has loaded joins its lines, or a routine's thread a
    // loaded quote of its run names; one elsewhere comes with the page that loads its message, or
    // the Threads tab's pages, so the lines never grow with every thread of the chat that changes
    // (code review).
    if (chat?.thread) {
      const held = new Set(chat.threads.map(({ id }) => id));
      // The loaded messages are read only for a thread the lines do not hold yet, so a live
      // header of one they hold, as each a model change sends, reads none of them.
      let loaded: { items: Set<string>; quoted: Set<string> } | undefined;
      const isLoaded = ({ id, parent }: Thread) => {
        loaded ??= loadedIn(chat);
        return (
          (parent !== null && loaded.items.has(parent.itemId)) ||
          loaded.quoted.has(id)
        );
      };
      const joining = threads.filter(
        (thread) => held.has(thread.id) || isLoaded(thread),
      );
      if (joining.length > 0) setOpen(withThreads(chat, joining));
    }
    const left = visited.get(chatId);
    if (left) {
      const held = new Set(left.open.threads.map(({ id }) => id));
      const kept = threads.filter(({ id }) => held.has(id));
      if (kept.length > 0)
        visited.set(chatId, { ...left, open: withThreads(left.open, kept) });
    }
  }

  // A chat that catches up after the window was away may hold messages with threads started on them
  // meanwhile, such as a routine's run the host started as it came back, whose headers went out
  // before the window was connected: read the chat's threads, every page, and those on its loaded
  // messages join their lines. No thread the window holds tells where the changes end (a read cut
  // off, or a header read again before the chat opened, leaves it current), so the reads grow with
  // the chat's threads, a page of `MAX_LISTED_THREADS` a request. The first reply comes after the
  // replay, so the messages are there.
  async function adoptThreads(threadId: string): Promise<void> {
    if (get().open[threadId]?.thread?.parent !== null) return;
    let after: string | null = null;
    do {
      const reply: RunnerReply<"thread/onChat"> = await bridge.request(
        "thread/onChat",
        { chatId: threadId, after },
      );
      if (reply.outcome !== "result") return;
      onThreadsOfChat(threadId, reply.result.threads);
      after = reply.result.next;
    } while (after !== null);
  }

  // Messages threads hang on, as their chat has them now, such as a routine's run summary that
  // took its result: the threads open or kept on one show it as it is, also opened again from the
  // cache.
  function onParentsChanged(items: Item[]): void {
    const byId = new Map(items.map((item) => [item.id, item]));
    const now = (open: OpenThread) =>
      open.parent === null ? undefined : byId.get(open.parent.id);
    for (const each of Object.values(get().open)) {
      const parent = now(each);
      if (parent) setOpen({ ...each, parent });
    }
    for (const [id, left] of visited) {
      const parent = now(left.open);
      if (parent) visited.set(id, { ...left, open: { ...left.open, parent } });
    }
  }

  return {
    keepVisited,
    forgetVisited,
    /** The chat `threadId` as the member left it, while it is kept. */
    left: (threadId: string) => visited.get(threadId)?.open,
    /** Lets go of every chat left, whose IDs another runner store voids. */
    clear(): void {
      visited.clear();
      visitedSize = 0;
    },
    /** The chats left let go of the threads `gone`, and of their lines. */
    dropThreads(gone: Set<string>): void {
      for (const threadId of gone) forgetVisited(threadId);
      for (const [id, left] of visited)
        visited.set(id, { ...left, open: withoutLines(left.open, gone) });
    },
    refreshHeaders,
    /** A thread's header moves its chat's line for it (`onThreadsOfChat`). */
    onThreadOfChat(thread: Thread): void {
      onThreadsOfChats([thread]);
    },
    adoptThreads,
    onParentsChanged,
  };
}

/** The projection without the lines of the threads `gone`. */
export function withoutLines(
  projection: OpenThread,
  gone: Set<string>,
): OpenThread {
  return projection.threads.some((thread) => gone.has(thread.id))
    ? {
        ...projection,
        threads: projection.threads.filter((thread) => !gone.has(thread.id)),
      }
    : projection;
}

/** The chat's loaded messages, and the routines' threads its loaded quotes of runs name. */
function loadedIn(chat: OpenThread): {
  items: Set<string>;
  quoted: Set<string>;
} {
  const items = new Set<string>();
  const quoted = new Set<string>();
  for (const { items: turnItems } of chat.turns)
    for (const item of turnItems) {
      items.add(item.id);
      if (item.type === "agentMessage" && item.routine?.threadId !== undefined)
        quoted.add(item.routine.threadId);
    }
  return { items, quoted };
}
