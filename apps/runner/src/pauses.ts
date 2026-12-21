// Background compaction: after each turn a chat or thread is compacted in the background, one at a
// time, with no turn running, so the next message starts lean instead of sending a nearly full
// context, without waiting for a summary: at once while the provider's cache is warm when it holds
// three quarters of its compaction point, or when its next turn is known to come after the cache
// has gone cold (a routine's next run); otherwise once an hour has passed since its latest model
// call. A starting turn aborts it and uses the last compaction stored.

import {
  DEFAULT_AGENT_FEATURES,
  type Language,
  type Thread,
} from "@yourterms/protocol";
import type { Work } from "./background-work.ts";
import type { Catalogue } from "./bridge.ts";
import { cacheLifetime } from "./catalogue.ts";
import type { ChatRequests } from "./chat-request.ts";
import {
  IDLE_MS,
  passAfterPause,
  summarise,
  summarizerOf,
} from "./compaction.ts";
import { fullness, measure, supportsEffort } from "./counting.ts";
import type { Prompts } from "./prompt.ts";
import type { Clock, Models } from "./runner.ts";
import type { Store } from "./store.ts";
import { hostToolsFor, sdkTools } from "./tools.ts";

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
  setupOf,
  matchesSetup,
  cacheKeyOf,
  checkpointState,
  prefixFrom,
  catalogue,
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
  requestOf: ChatRequests["requestOf"];
  cacheKeyOf: (threadId: string) => string;
  setupOf: ChatRequests["setupOf"];
  matchesSetup: ChatRequests["matchesSetup"];
  checkpointState: ChatRequests["checkpointState"];
  prefixFrom: ChatRequests["prefixFrom"];
  /** Read the connectors as stored, without connecting any. */
  catalogue: (agentId: string) => Catalogue;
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
  /**
   * Chats due at once, from how their latest turn that completed ended (`countAfterTurn`), never
   * from a runner's start: `near`, holding three quarters of their compaction point, which always
   * get a summary; `cold`, a routine's thread whose next run finds the cache cold anyway.
   */
  const early = new Map<string, "near" | "cold">();

  /**
   * Counts the chat's pause from its latest model call; once it has passed, or at once when it is
   * due `now`, the chat is due.
   */
  function countPause(threadId: string, now?: "near" | "cold"): void {
    forgetPause(threadId);
    const calledAt = store.usage(threadId)?.calledAt;
    if (calledAt == null || closing()) return;
    if (now !== undefined) early.set(threadId, now);
    const cancel = clock.setTimeout(
      () => {
        pauses.delete(threadId);
        due.add(threadId);
        summariseNext();
      },
      now !== undefined ? 0 : Math.max(0, calledAt + IDLE_MS - clock.now()),
    );
    pauses.set(threadId, cancel);
  }

  /**
   * Counts the chat's pause as its turn `turnId` ends: due at once when the turn completed and the
   * chat now holds three quarters of its compaction point, or, for a routine's thread, when its next
   * run comes after its route's cache lifetime. A turn that failed, such as for want of credit,
   * holds a message no call answered, so it starts no early summary, which would fail the same way.
   */
  function countAfterTurn(threadId: string, turnId: string): void {
    if (store.turnHeader(turnId)?.turn.status !== "completed") {
      countPause(threadId);
      return;
    }
    countPause(
      threadId,
      nearPoint(threadId) ? "near" : coldNext(threadId) ? "cold" : undefined,
    );
  }

  /** Whether the chat is a routine's thread whose next run finds its route's cache cold. */
  function coldNext(threadId: string): boolean {
    const thread = store.thread(threadId);
    if (thread?.routineId === undefined) return false;
    const nextRunAt = store.routine(thread.routineId)?.nextRunAt;
    const calledAt = store.usage(threadId)?.calledAt;
    return (
      nextRunAt != null &&
      calledAt != null &&
      nextRunAt - calledAt > cacheLifetime(thread.modelId)
    );
  }

  /** Whether the chat as stored holds three quarters of its compaction point. */
  function nearPoint(threadId: string): boolean {
    const thread = store.thread(threadId);
    const usage = store.usage(threadId);
    const model = models.list.find(({ id }) => id === thread?.modelId);
    if (thread === undefined || usage === undefined || model === undefined)
      return false;
    const compactAt = store.agent(thread.agentId)?.compactAt ?? null;
    const measured = measure(
      requestOf(thread, model.id),
      usage.tools,
      model,
      usage.baseline ?? undefined,
    );
    return fullness(measured, model, compactAt) >= 3 / 4;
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
    early.delete(threadId);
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
   * Compacts the chat in the background when its pause has passed, or it is due early, with no turn
   * running and its pause not yet settled: the pointer pass, then, when the chat is still worth it
   * or holds three quarters of its point, the summary (`passAfterPause`). Returns whether a summary started. Only a summary keeps the runner awake;
   * a turn's start, a model switch and a deletion abort it, and an aborted summary stores nothing
   * and leaves the pause unsettled, so a stop's is written by the next runner.
   */
  function summariseIfDue(threadId: string): boolean {
    const pause = duePause(threadId);
    if (pause === undefined) return false;
    const { thread, usage, model, turnId } = pause;
    const setup = setupOf(thread.agentId);
    const language = languageOf(threadId);
    const snapshot = store.compaction(threadId) ?? store.prefix(threadId);
    // Never start background work with a disabled store's old snapshot or tool budget.
    // The next turn builds its new prefix before it decides whether to compact.
    if (
      snapshot === undefined ||
      !matchesSetup(snapshot.prefix, language, setup) ||
      JSON.stringify(usage.features ?? DEFAULT_AGENT_FEATURES) !==
        JSON.stringify(setup.features)
    ) {
      settlePause(threadId);
      return false;
    }
    const prepared = { ...snapshot, setup, language, builtAt: store.deletions };
    const request = () =>
      requestOf(thread, model.id, false, undefined, prepared);
    // Past three quarters of the point a summary is due whatever the pointer pass removed; a cold
    // routine's thread, due at once too, gets one only when it is worth one.
    const passed = passAfterPause(store, threadId, {
      request,
      model,
      toolCharacters: usage.tools,
      baseline: usage.baseline ?? undefined,
      due: early.get(threadId) === "near",
    });
    if (!passed.worth) {
      settlePause(threadId);
      if (passed.passed > 0) showContext(threadId);
      return false;
    }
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
        thread.effort,
      ),
      tools: sdkTools(hostToolsFor(setup.features)),
      toolCharacters: usage.tools,
      prompts,
      state: () => checkpointState(threadId, model, setup.features),
      rebuildPrefix: () =>
        prefixFrom(
          thread,
          clock.now(),
          language,
          catalogue(thread.agentId),
          setup,
        ),
      signal,
      now: clock.now,
      always: false,
      background: true,
    })
      .then(() => {
        // An aborted summary leaves the pause unsettled and counts it again from the call's time, so
        // a chat whose summary a model switch stopped, sized for the old model, still gets one.
        if (signal.aborted) {
          countPause(threadId);
          return;
        }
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
      deleting.has(thread.agentId) ||
      model === undefined ||
      !supportsEffort(model, thread.effort) ||
      usage?.calledAt == null ||
      usage.pauseSettled === true ||
      (clock.now() - usage.calledAt < IDLE_MS && !early.has(threadId)) ||
      (compactedAt !== null && compactedAt > usage.calledAt)
    )
      return undefined;
    const turnId = store.latestTurnId(threadId);
    return turnId === undefined ? undefined : { thread, usage, model, turnId };
  }

  /** Records that the pause after the chat's latest model call was handled, also across restarts. */
  function settlePause(threadId: string): void {
    early.delete(threadId);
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
    /** Counts the chat's pause from its latest model call, as its turn `turnId` ends. */
    count: countAfterTurn,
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
