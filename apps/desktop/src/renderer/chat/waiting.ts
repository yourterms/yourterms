// Agent rows count open requests. The Threads tab also includes failed work until opened,
// except routine failures, which are reported in Activity. The host counts these failures
// across every page of the flat list.
import type { Thread } from "@yourterms/protocol";

/**
 * The Threads tab's mark: how many of the chat's threads wait on the member, and whether one runs
 * background work.
 */
export type ThreadsMark = { waiting: number; background: boolean };

/** What the Threads tab knows of a chat's threads apart from its pages. */
export type ThreadList = {
  /** The chat's busy threads as the host lists them: working, with a card or running work. */
  busy: Thread[];
  mark: ThreadsMark;
  /** The chat's own open cards that wait on the member, the Messages tab's badge (`waitingIn`). */
  messages: number;
  /** The threads deleted while the window ran, which leave the list at once. */
  gone: Record<string, true>;
  /** Rises with each Ready (`RunnerState.readies`), when the tab reads its pages again. */
  readies: number;
  /** The chat's `failedThreads`: as it moves, the tab reads its first page of failed ones again. */
  failed: number;
};

/** The thread waits on the member: an open card, while not archived. */
export function waitsOnYou(thread: Thread): boolean {
  return !thread.archived && thread.openCards > 0;
}

function failedWork(thread: Thread): boolean {
  return thread.failed && !thread.archived && thread.routineId === undefined;
}

/**
 * Open requests on the chat and its threads, including routines. Agent rows and the rail
 * use these counts even when a failed thread also appears in Waiting for you.
 */
export function waitingIn(
  chat: Thread,
  threads: Thread[],
): { messages: number; threads: number } {
  if (chat.archived) return { messages: 0, threads: 0 };
  return {
    messages: chat.openCards,
    threads: threads.filter(
      (thread) => thread.ownerChatId === chat.id && waitsOnYou(thread),
    ).length,
  };
}

/**
 * The chat `chatId`'s busy threads and the tabs' marks (`waitingIn`), from the thread list, so the
 * Messages tab counts from the same headers as the agent's row and the rail, not from the open
 * chat's own header, which a reopened chat holds from before while it catches up.
 */
export function busyOf(
  threads: Thread[],
  chatId: string,
): Pick<ThreadList, "busy" | "mark" | "failed" | "messages"> {
  const busy = threads.filter((thread) => thread.ownerChatId === chatId);
  const chat = threads.find(({ id }) => id === chatId);
  const waiting = chat ? waitingIn(chat, threads) : { messages: 0, threads: 0 };
  // Each busy thread counts once, even when it has both a failure and an open card.
  const failed = chat && !chat.archived ? chat.failedThreads : 0;
  const held = busy.filter(failedWork);
  const failures =
    held.filter((thread) => !waitsOnYou(thread)).length +
    Math.max(failed - held.length, 0);
  return {
    busy,
    failed,
    messages: waiting.messages,
    mark: {
      waiting: waiting.threads + failures,
      background: busy.some((thread) => thread.runningTasks > 0),
    },
  };
}

/** The rows with `thread`'s header in place of the copy they hold of it, if they hold one. */
export function replaced(rows: Thread[], thread: Thread): Thread[] {
  return rows.map((row) => (row.id === thread.id ? thread : row));
}

/**
 * The Threads tab's rows read from its pages after the host sent the header of `thread` of the chat
 * (`thread/updated`), so each row shows the thread as it is now, whether or not the chat has loaded
 * its message: a row it holds takes the header; one it lacks joins when its place is among them,
 * as its activity is no older than a row's (a reply moved it up past the pages' cursor) or the tab
 * shows it from the host's busy threads (`busy`), so it stays once its turn ends.
 */
export function withHeader(
  rows: Thread[],
  thread: Thread,
  busy: Thread[],
): Thread[] {
  if (rows.some(({ id }) => id === thread.id)) return replaced(rows, thread);
  const joins =
    rows.length === 0 ||
    busy.some(({ id }) => id === thread.id) ||
    rows.some(({ lastActivityAt }) => lastActivityAt <= thread.lastActivityAt);
  return joins ? [...rows, thread] : rows;
}

/**
 * The Threads tab's one list, newest activity first: the busy threads, the failed ones
 * from their pages and the pages read, each once; and while the host counts a thread that waits on
 * the member (`mark`), the ones that do, which Waiting for you shows, else null and no chip. Each
 * copy is the host's current header (`withHeader`), so a row's marks and whether it waits come from
 * what the thread is now.
 */
export function tabThreads(
  listed: Thread[],
  { busy, mark }: Pick<ThreadList, "busy" | "mark">,
  failed: Thread[] = [],
): { threads: Thread[]; waiting: Thread[] | null } {
  const seen = new Set<string>();
  const threads = [...busy, ...failed, ...listed]
    .filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return {
    threads,
    waiting:
      mark.waiting > 0
        ? threads.filter((thread) => waitsOnYou(thread) || failedWork(thread))
        : null,
  };
}
