// The protocol's methods that read, change and delete threads and messages, search them and stop a
// turn; and the stop and settle a deletion or a chat reset goes through first.

import { posix } from "node:path";
import {
  type AgentFile,
  type ClientParams,
  type ClientResult,
  type Item,
  isThreadParent,
  MAX_LISTED_THREADS,
  MAX_SEARCH_TOTAL,
  MIN_SEARCH_WORD,
  REPLAY_BYTES,
  REPLAY_EVENTS,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import { type Meters, workKey } from "./background-work.ts";
import type { Broadcasting, Connection, Handlers } from "./clients.ts";
import type { Computer, Computers } from "./computer-types.ts";
import { RequestError } from "./request-error.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import type { Store } from "./store.ts";
import { exclusive, logPath, removePaths } from "./tasks.ts";
import { excerpt } from "./tools.ts";
import type { TurnWakes } from "./turns.ts";

export type ThreadRemoval = ReturnType<typeof threadRemoval>;

/** The stop and settle before threads or an agent are deleted, and what follows the deletion. */
export function threadRemoval({
  store,
  host,
  running,
  deleting,
  tasks,
  pauses,
  notifyAll,
  notifyActivity,
  countMeter,
  connections,
}: Pick<Core, "store" | "host" | "running" | "deleting"> &
  Pick<Parts, "tasks" | "pauses"> &
  Pick<Broadcasting, "notifyAll"> &
  Pick<Lookups, "notifyActivity"> &
  Pick<Meters, "countMeter"> & { connections: Set<Connection> }) {
  /**
   * The stop and settle of a thread deletion, a chat reset and an agent deletion, before the
   * caller commits. The `going` agents and threads are marked `deleting` meanwhile. The threads'
   * reviews and summaries after a pause are aborted, and their background tasks stop without
   * telling anyone, so no command writes a log being removed. `remove` then takes what
   * lives outside the database, once that work has ended, so none writes a record or a computer
   * back. On a failure everything stays, the notices held wake the agent and the method fails,
   * with `failure` when it was not refused.
   */
  async function stopAndSettle(
    going: string[],
    threadIds: string[],
    failure: string,
    remove: () => Promise<void> = async () => {},
  ): Promise<void> {
    for (const id of going) deleting.add(id);
    const ids = new Set(threadIds);
    const stopping = [...running.values()].filter(
      (work) => work.kind !== "turn" && ids.has(work.threadId),
    );
    for (const work of stopping) work.controller.abort();
    try {
      await tasks.remove(threadIds).catch(() => {
        throw new RequestError(
          "internal_error",
          "The chat's background tasks could not be stopped; try again.",
        );
      });
      await Promise.all(stopping.map(({ ended }) => ended));
      await remove();
    } catch (error) {
      for (const id of going) deleting.delete(id);
      // A count dropped while the deletion ran is asked for again.
      threadIds.forEach(countMeter);
      tasks.release(threadIds);
      if (error instanceof RequestError) throw error;
      console.error(`${failure} (${going.join(", ")})`, error);
      throw new RequestError("internal_error", failure);
    }
    for (const id of going) deleting.delete(id);
  }

  /**
   * The threads are deleted and committed: clients hear it, with the message each hung on, and
   * their pauses are forgotten.
   */
  function threadsDeleted(threads: Pick<Thread, "id" | "parent">[]): void {
    for (const { id, parent } of threads) {
      pauses.forget(id);
      for (const connection of connections) connection.subscriptions.delete(id);
      notifyAll({ method: "thread/deleted", params: { threadId: id, parent } });
    }
  }

  /**
   * Deletes the thread, with the copies the runner made in the agent's computer first, so a failed
   * removal leaves it as it was, and tells every client.
   */
  async function removeThread(thread: Thread): Promise<void> {
    await stopAndSettle(
      [thread.id],
      [thread.id],
      "The chat's files could not be removed from the agent's computer.",
      async () => {
        await removeCopies(
          await host.computers.forAgent(thread.agentId),
          store.threadFiles(thread.id),
          store.logs(thread.id).map(({ itemId }) => logPath(itemId)),
        );
      },
    );
    store.transaction(() => {
      store.detachBranches(thread.id);
      store.deleteThread(thread.id);
    });
    threadsDeleted([thread]);
    notifyActivity();
  }

  /**
   * Deletes the threads of deleted routines, each once idle; a thread still working is deleted as
   * its turn ends (`routines.turnEnded`).
   */
  async function dropThreads(threadIds: string[]): Promise<void> {
    await tasks.ready();
    for (const id of threadIds) {
      const thread = store.thread(id);
      if (thread === undefined || thread.activeTurnId !== null) continue;
      await removeThread(thread).catch((error: unknown) =>
        console.error(`routines: the thread ${id} was not deleted:`, error),
      );
    }
  }
  return { stopAndSettle, threadsDeleted, removeThread, dropThreads };
}

export function threadMethods({
  store,
  host,
  running,
  agents,
  tasks,
  requireThread,
  requireAgent,
  wholeText,
  isChat,
  notifyAll,
  wake,
  removeThread,
}: Pick<Core, "store" | "host" | "running"> &
  Pick<Parts, "agents" | "tasks"> &
  Pick<Lookups, "requireThread" | "requireAgent" | "wholeText" | "isChat"> &
  Pick<Broadcasting, "notifyAll"> &
  Pick<TurnWakes, "wake"> &
  Pick<ThreadRemoval, "removeThread">) {
  /**
   * The threads a page of turns shows: those on its messages and Compacts' lines
   * (`isThreadParent`, the rule a thread's start checks), those its messages came from, and the
   * routines' threads its routines' quotes name.
   */
  function threadsOf(turns: Turn[]): Thread[] {
    const itemIds: string[] = [];
    const threadIds: string[] = [];
    for (const turn of turns)
      for (const item of turn.items) {
        if (!isThreadParent(item, turn)) continue;
        itemIds.push(item.id);
        const named = threadNamed(item);
        if (named !== undefined) threadIds.push(named);
      }
    return store.threadsOnMessages(itemIds, threadIds);
  }
  return {
    "thread/list": (params) => ({ threads: store.threads(params.archived) }),

    "thread/calls": (params) => {
      requireThread(params.threadId);
      return store.inspections.calls(params);
    },

    "thread/call": (params) => {
      requireThread(params.threadId);
      return store.inspections.call(params);
    },

    // The replay of a subscription happens in `subscribe`, after this result is sent. A client
    // too far behind gets a fresh snapshot instead, which costs the same at any gap.
    "thread/subscribe": ({ threadId, afterSeq }) => {
      const thread = requireThread(threadId);
      const lastSeq = store.lastSeq(threadId);
      if (afterSeq !== null && afterSeq > lastSeq)
        throw new RequestError(
          "invalid_params",
          "afterSeq is ahead of the thread.",
        );
      if (
        afterSeq !== null &&
        lastSeq - afterSeq <= REPLAY_EVENTS &&
        store.eventsWithin(threadId, afterSeq, REPLAY_BYTES)
      )
        return { snapshot: null, lastSeq };
      const page = store.latestTurns(threadId);
      return {
        snapshot: {
          thread,
          ...page,
          live: store.liveInChat(threadId),
          asOfSeq: lastSeq,
          threads: threadsOf(page.turns),
          parent:
            thread.parent === null
              ? null
              : (store.message(thread.parent.threadId, thread.parent.itemId)
                  ?.item ?? null),
        },
      };
    },

    // A page needs no `seq` of its own: what changes an older turn later (protocol README, Lost
    // with the runner) comes as thread events, which a client applies wherever the turn lies.
    "thread/turns": (params) => {
      const { threadId } = params;
      requireThread(threadId);
      const page =
        "before" in params
          ? store.turnsBefore(threadId, params.before)
          : "through" in params
            ? store.turnsThrough(threadId, params.through)
            : store.turnsHolding(threadId, params.holding);
      if (page === undefined)
        throw new RequestError(
          "not_found",
          "holding" in params
            ? "No item with that ID in the thread."
            : "No turn with that ID in the thread.",
        );
      return { ...page, threads: threadsOf(page.turns) };
    },

    // The Threads list, a page at a time; the cursor is the last thread's activity and ID.
    "thread/headers": (params) => ({
      threads:
        "itemIds" in params
          ? store.threadsOnMessages(params.itemIds, [])
          : params.threadIds.flatMap(
              (threadId) => store.thread(threadId) ?? [],
            ),
    }),

    "thread/onChat": ({ chatId, after, failed }) => {
      requireThread(chatId);
      const [at, id] = after === null ? [] : after.split(" ");
      const threads = store.threadsOnChat(
        chatId,
        at === undefined || id === undefined ? null : { at: Number(at), id },
        MAX_LISTED_THREADS,
        failed === true,
      );
      const last = threads.at(-1);
      return {
        threads,
        next:
          threads.length < MAX_LISTED_THREADS || last === undefined
            ? null
            : `${last.lastActivityAt} ${last.id}`,
      };
    },

    "thread/unsubscribe": ({ threadId }, connection) => {
      connection.subscriptions.delete(threadId);
      return {};
    },

    // The app asks the member to confirm first. The copies the runner made in the agent's
    // computer go first, so a failed removal leaves the chat as it was.
    "thread/delete": async ({ threadId }) => {
      // A restart's recovery records what it finds of the chat's tasks first.
      await tasks.ready();
      const thread = requireThread(threadId);
      if (isChat(thread))
        throw new RequestError(
          "invalid_params",
          "An agent's chat can't be deleted on its own. Use Reset chat to clear it, or Delete agent to remove the agent.",
        );
      if (thread.activeTurnId !== null)
        throw new RequestError("thread_busy", "The thread is still answering.");
      await removeThread(thread);
      return {};
    },

    // A member deletes their own message, always: wherever it was sent, and the agent
    // reads it deleted from its next request on. The app says first what may live on. Every client
    // hears it, so a search it shows lets go of it. Then the copies of its files in the agent's
    // computer go, which the deletion's transaction recorded, so a failed removal is done later.
    "message/delete": async ({ threadId, itemId }) => {
      const thread = requireThread(threadId);
      const messages = store.transaction(() =>
        store.deleteMessage(threadId, itemId),
      );
      if (messages === undefined)
        throw new RequestError(
          "not_found",
          "That message could not be deleted: you can delete only your own messages.",
        );
      notifyAll({ method: "message/deleted", params: { messages } });
      await removeLeftovers(store, host.computers, thread.agentId);
      return {};
    },

    // The runner answers this and a send in one step each, without waiting on anything, so a
    // withdrawal and the acceptance of the same submission never interleave: whichever comes first
    // decides.
    "turn/interrupt": (params) => {
      if ("submissionId" in params) {
        const receipt = store.receipt(params.submissionId);
        if (receipt === undefined) {
          store.saveWithdrawal(params.submissionId);
          return { outcome: "withdrawn" };
        }
        running.get(workKey("turn", receipt.turnId))?.controller.abort();
        return {
          outcome: "stopping",
          threadId: receipt.threadId,
          turnId: receipt.turnId,
        };
      }
      const { threadId, turnId } = params;
      if (store.turnHeader(turnId)?.threadId !== threadId)
        throw new RequestError(
          "not_found",
          "No turn with that ID in the thread.",
        );
      running.get(workKey("turn", turnId))?.controller.abort();
      return { outcome: "stopping", threadId, turnId };
    },

    "thread/update": async ({ threadId, archived, unread, ...changes }) => {
      const update = async () => {
        const before = requireThread(threadId);
        // Every check comes before any change, and Mark as unread commits with the rest.
        const noReply = () =>
          new RequestError(
            "invalid_params",
            "This thread has no reply to mark as unread.",
          );
        await agents.archiveThread(before, archived, () => {
          if (unread && !before.hasReply) throw noReply();
        });
        const current = requireThread(threadId);
        const thread = { ...current, ...changes };
        // The member's title wins over one being made, also in the same words, and comes from no
        // message, so deleting the one it was first made from leaves it.
        if (changes.title !== undefined)
          running.get(workKey("title", threadId))?.controller.abort();
        store.transaction(() => {
          if (changes.title !== undefined) {
            store.dropPlaceholder(threadId);
            store.textsFrom({ title: [] });
          }
          if (
            changes.title !== undefined ||
            JSON.stringify(thread) !== JSON.stringify(current)
          )
            store.append(threadId, { type: "thread/updated", thread });
          if (unread && !store.unreadReply(threadId)) throw noReply();
        });
        // A chat restored from the archive wakes for deliveries that waited meanwhile.
        wake(threadId);
        return { thread: requireThread(threadId) };
      };
      if (archived === undefined) return update();
      return agents.archivingInTurn(requireThread(threadId).agentId, update);
    },

    // The app's search, across agents or in one (`searchResult`).
    "message/search": ({ query, ...params }) => {
      if (params.agentId !== undefined) requireAgent(params.agentId);
      return searchResult(store, searchWordsOf(query), params, wholeText);
    },

    // A page reads one more thread than it holds, to know whether another follows.
    "thread/search": ({ query, agentId, before, limit }) => {
      if (agentId !== undefined) requireAgent(agentId);
      const words = searchWordsOf(query);
      if (words.length === 0) return { threads: [], next: null };
      const found = store.searchTitles(
        words,
        agentId ?? null,
        before === undefined ? null : Number(before),
        limit + 1,
      );
      const page = found.slice(0, limit);
      return {
        threads: page.map(({ thread }) => thread),
        next: found.length > limit ? String(page.at(-1)?.n) : null,
      };
    },

    // The member opened a thread on a message, also again while it shows: its failure is seen.
    "thread/open": ({ threadId }) => {
      const thread = requireThread(threadId);
      requireAgent(thread.agentId);
      if (thread.failed) agents.saveThread({ ...thread, failed: false });
      return {};
    },
  } satisfies Partial<Handlers>;
}

/**
 * Removes from the agent's computer what deleted messages' files left there (`Store.removals`), one
 * path at a time, each struck off once gone, apart from the turns' copies of files into it
 * (`exclusive`); one that fails stays listed for the next deletion or the runner's next start.
 */
export async function removeLeftovers(
  store: Store,
  computers: Computers,
  agentId: string,
): Promise<void> {
  await exclusive(agentId, async () => {
    const paths = store.removals(agentId);
    if (paths.length === 0) return;
    try {
      const computer = await computers.forAgent(agentId);
      for (const path of paths) {
        await removePaths(computer, [path]);
        store.transaction(() => store.removed(agentId, path));
      }
    } catch (error) {
      console.error(
        `a deleted message's files not removed for agent ${agentId}:`,
        error,
      );
    }
  });
}

/**
 * Removes from an agent's computer the copies the runner made of a chat's files: each attachment's
 * folder, each long output saved in `/workspace/outputs/` and each background task's log. A file
 * the agent shared from its own folders is the agent's work and stays.
 */
function removeCopies(computer: Computer, files: AgentFile[], logs: string[]) {
  return removePaths(computer, [
    ...files.flatMap(({ path }) =>
      path.startsWith("/workspace/attachments/")
        ? [posix.dirname(path)]
        : path.startsWith("/workspace/outputs/")
          ? [path]
          : [],
    ),
    ...logs,
  ]);
}

/**
 * `message/search`'s result for `words`: a page of the messages that hold them, newest first, each
 * excerpted from its whole text (`textOf`) around the first match; on the first page also how many
 * match in all. One more message than the page is read, to know whether another page follows.
 */
function searchResult(
  store: Store,
  words: string[],
  { agentId, before, limit }: Omit<ClientParams<"message/search">, "query">,
  textOf: (item: Item) => string,
): ClientResult<"message/search"> {
  const first = before === undefined;
  if (words.length === 0)
    return { matches: [], total: first ? 0 : null, next: null };
  const scope = agentId ?? null;
  const { found, total } = store.searchMessages(
    words,
    scope,
    first ? null : Number(before),
    limit + 1,
    first ? MAX_SEARCH_TOTAL : null,
  );
  const page = found.slice(0, limit);
  const terms = words.map((word) => ({ words: [word], prefix: true }));
  return {
    matches: page.map(
      ({ item, agentId, threadId, turnId, at, title, onMessage }) => ({
        agentId,
        threadId,
        turnId,
        itemId: item.id,
        author: item.type === "userMessage" ? "member" : "agent",
        thread: onMessage ? title : null,
        excerpt: excerpt(textOf(item), terms).text,
        at,
      }),
    ),
    total,
    next: found.length > limit ? String(page.at(-1)?.n) : null,
  };
}

/**
 * A search's words, split as the index splits text, so the query carries no syntax: its runs of
 * letters and digits, those shorter than the shortest indexed start (`MIN_SEARCH_WORD`) left out,
 * 20 at most.
 */
function searchWordsOf(query: string): string[] {
  return [...new Set(query.match(/[\p{L}\p{N}]+/gu))]
    .filter((word) => word.length >= MIN_SEARCH_WORD)
    .slice(0, 20);
}

/** The thread a chat's message names: the one it came from, or a routine's run quoted from its own. */
function threadNamed(item: Item): string | undefined {
  if (item.type !== "userMessage" && item.type !== "agentMessage")
    return undefined;
  if (item.fromThread !== undefined) return item.fromThread.threadId;
  return item.type === "agentMessage" ? item.routine?.threadId : undefined;
}
