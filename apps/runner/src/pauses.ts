// The summary after a pause: each chat's and thread's pause is counted from its latest model call,
// and once it has passed with no turn running, the chat is compacted in the background, one chat at
// a time, so the next message starts lean instead of sending a nearly full context, without waiting
// for a summary.

import type { Language, Thread } from "@yourterms/protocol";
import {
  IDLE_MS,
  passAfterPause,
  type Rebuilt,
  summarise,
  summarizerOf,
} from "./compaction.ts";
import type { ConfiguredModel } from "./counting.ts";
import type { ChatRequest, Prompts } from "./prompt.ts";
import type { Clock, Models, Work } from "./runner.ts";
import type { Store } from "./store.ts";
import { hostTools, sdkTools } from "./tools.ts";

/** How many unsettled pauses a runner's start reads at a time. */
const PAUSE_PAGE = 100;

export type Pauses = ReturnType<typeof pauseSummaries>;

export function pauseSummaries({
  store,
  clock,
  models,
  prompts,
  running,
  summaryKey,
  deleting,
  closing,
  stayAwake,
  sleepWhenIdle,
  requestOf,
  cacheKeyOf,
  checkpointState,
  prefixFrom,
  languageOf,
  requireThread,
  contextFor,
}: {
  store: Store;
  clock: Clock;
  models: Models;
  prompts: Prompts;
  /** The runner's running work, where a summary is kept while it runs. */
  running: Map<string, Work>;
  /** The key a chat's summary is kept by in `running`. */
  summaryKey: (threadId: string) => string;
  /** The agents and threads being deleted or reset, which get no summary. */
  deleting: Set<string>;
  /** Whether the runner is closing. */
  closing: () => boolean;
  stayAwake: () => void;
  sleepWhenIdle: () => void;
  /** The chat's request as stored now, on `model` when given. */
  requestOf: (
    thread: Thread,
    model?: string,
  ) => ChatRequest & { builtAt: number };
  cacheKeyOf: (threadId: string) => string;
  checkpointState: (
    threadId: string,
    model: ConfiguredModel,
  ) => Promise<string>;
  prefixFrom: (
    thread: Thread,
    projectInstructions: string,
    startedAt: number,
    model: ConfiguredModel,
    language: Language | null,
  ) => Promise<Rebuilt>;
  /** The language of the chat's prefix in use, null for the agent's choice. */
  languageOf: (threadId: string) => Language | null;
  requireThread: (threadId: string) => Thread;
  /** The chat's meter for its model, when it has made a model call. */
  contextFor: (thread: Thread) => Thread["context"] | undefined;
}) {
  /** Each chat's pause timer, which `countPause` sets and `forgetPause` and `close` cancel. */
  const pauses = new Map<string, () => void>();
  /** Chats whose pause has passed, taken one at a time, so a restart does not start them all at once. */
  const due = new Set<string>();

  /** Counts the chat's pause from its latest model call; once it has passed, the chat is due. */
  function countPause(threadId: string): void {
    forgetPause(threadId);
    const calledAt = store.usage(threadId)?.calledAt;
    if (calledAt == null || closing()) return;
    const cancel = clock.setTimeout(
      () => {
        pauses.delete(threadId);
        due.add(threadId);
        summariseNext();
      },
      Math.max(0, calledAt + IDLE_MS - clock.now()),
    );
    pauses.set(threadId, cancel);
  }

  /**
   * Counts each pause not yet settled again from its call's stored time, the chats' and every
   * thread's, a page at a time: as the runner starts.
   */
  function countPauses(): void {
    for (
      let page = store.unsettledPauses(null, PAUSE_PAGE);
      page.length > 0;
      page = store.unsettledPauses(page.at(-1) ?? null, PAUSE_PAGE)
    )
      for (const { threadId } of page) countPause(threadId);
  }

  function forgetPause(threadId: string): void {
    pauses.get(threadId)?.();
    pauses.delete(threadId);
    due.delete(threadId);
  }

  /** Starts the summary of the next due chat that is worth one, unless a summary runs. */
  function summariseNext(): void {
    if ([...running.values()].some(({ kind }) => kind === "summary")) return;
    for (const threadId of due) {
      due.delete(threadId);
      if (summariseIfDue(threadId)) return;
    }
  }

  /**
   * Compacts the chat in the background when its pause has passed with no turn running and its
   * pause not yet settled: the pointer pass, then, when the chat is still worth it, the summary
   * (`passAfterPause`). Returns whether a summary started. Only a summary keeps the runner awake;
   * a turn's start, a model switch and a deletion abort it, and an aborted summary stores nothing
   * and leaves the pause unsettled, so a stop's is written by the next runner.
   */
  function summariseIfDue(threadId: string): boolean {
    const pause = duePause(threadId);
    if (pause === undefined) return false;
    const { thread, usage, model, turnId } = pause;
    // A chat from before the connector bridge moves to it at its next turn, which rebuilds its
    // prefix; a summary first would send the bridge's tools with the old prefix.
    if (
      thread.agentId !== null &&
      store.prefix(threadId) !== undefined &&
      store.prefixConnectors(threadId) === undefined
    ) {
      settlePause(threadId);
      return false;
    }
    const request = () => requestOf(thread, model.id);
    const { passed, worth } = passAfterPause(store, threadId, {
      request,
      model,
      toolCharacters: usage.tools,
      baseline: usage.baseline ?? undefined,
    });
    if (!worth) {
      settlePause(threadId);
      if (passed > 0) showContext(threadId);
      return false;
    }
    const { agentId } = thread;
    const ended = Promise.withResolvers<void>();
    const work: Work = {
      kind: "summary",
      threadId,
      controller: new AbortController(),
      ended: ended.promise,
    };
    running.set(summaryKey(threadId), work);
    stayAwake();
    const { signal } = work.controller;
    // The language of the prefix in use, which the rebuilt one keeps.
    const language = languageOf(threadId);
    summarise({
      store,
      threadId,
      turnId,
      request: request(),
      reread: request,
      model,
      summarizer: summarizerOf(
        store,
        threadId,
        model,
        models,
        cacheKeyOf(threadId),
        clock,
      ),
      // The host's own tools, which every turn offers, so the request matches the chat's.
      tools: agentId === null ? undefined : sdkTools(hostTools),
      toolCharacters: usage.tools,
      prompts,
      state: () => checkpointState(threadId, model),
      rebuildPrefix: () =>
        prefixFrom(
          thread,
          store.projectInstructionsOf(turnId),
          clock.now(),
          model,
          language,
        ),
      signal,
      now: clock.now,
      always: false,
      background: true,
    })
      .then(() => {
        if (signal.aborted) return;
        settlePause(threadId);
        showContext(threadId);
      })
      .catch((error: unknown) =>
        console.error("summary after a pause failed:", error),
      )
      .finally(() => {
        running.delete(summaryKey(threadId));
        sleepWhenIdle();
        ended.resolve();
        summariseNext();
      });
    return true;
  }

  /**
   * What a summary after the chat's pause starts from, when its pause has passed with no turn
   * running, it was not settled and no compaction came after the latest model call (a Compact's).
   */
  function duePause(threadId: string) {
    if (closing() || !models.ready) return undefined;
    const thread = store.thread(threadId);
    const usage = store.usage(threadId);
    const compactedAt = store.compaction(threadId)?.at ?? null;
    const model = models.list.find(({ id }) => id === thread?.modelId);
    if (
      thread === undefined ||
      thread.archived ||
      thread.activeTurnId !== null ||
      deleting.has(threadId) ||
      (thread.agentId !== null && deleting.has(thread.agentId)) ||
      model === undefined ||
      usage?.calledAt == null ||
      usage.pauseSettled === true ||
      clock.now() - usage.calledAt < IDLE_MS ||
      (compactedAt !== null && compactedAt > usage.calledAt)
    )
      return undefined;
    const turnId = store.latestTurnId(threadId);
    return turnId === undefined ? undefined : { thread, usage, model, turnId };
  }

  /** Records that the pause after the chat's latest model call was handled, also across restarts. */
  function settlePause(threadId: string): void {
    store.transaction(() => {
      const usage = store.usage(threadId);
      if (usage !== undefined)
        store.saveUsage(threadId, { ...usage, pauseSettled: true });
    });
  }

  /** Shows the chat's meter after a change outside a turn, for its selected model. */
  function showContext(threadId: string): void {
    store.transaction(() => {
      const thread = requireThread(threadId);
      const context = contextFor(thread);
      if (
        context !== undefined &&
        JSON.stringify(context) !== JSON.stringify(thread.context)
      )
        store.append(threadId, {
          type: "thread/updated",
          thread: { ...thread, context },
        });
    });
  }

  return {
    /** Counts the chat's pause from its latest model call, as its turn ends. */
    count: countPause,
    /** Counts every pause not yet settled, as the runner starts. */
    countAll: countPauses,
    /** Forgets the chat's pause, as it is deleted. */
    forget: forgetPause,
    /** Cancels every pause, as the runner closes. */
    close(): void {
      for (const cancel of pauses.values()) cancel();
      pauses.clear();
      due.clear();
    },
  };
}
