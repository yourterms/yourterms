// Work that runs beside a thread's turns, each kept in `running` until it ends: the background
// review after a turn, the thread's title calls and the counts of the meters the clients show.

import {
  type AgentFeatures,
  type Item,
  type Language,
  type ModelSelection,
  selectionOf,
  type Thread,
} from "@yourterms/protocol";
import {
  type ChatRequests,
  memoryAndSkills,
  parentItem,
} from "./chat-request.ts";
import type { Broadcasting } from "./clients.ts";
import { contextOf } from "./compaction.ts";
import { measure } from "./counting.ts";
import { withHistory } from "./learning.ts";
import { changeLines } from "./loop.ts";
import { failureOf, patient, RETRIES, StaleRequest } from "./model-call.ts";
import { type ModelRules, sameSelection } from "./model-rules.ts";
import { reviewDue, reviewEvidence, runReview } from "./review.ts";
import type { Core, Lookups } from "./runner.ts";
import {
  GREETING,
  GREETINGS,
  makeTitle,
  TITLE_TRIES,
  titleModelOf,
} from "./titles.ts";
import { type Change, hostToolsFor } from "./tools.ts";

/**
 * Work running in the background with the controller that aborts it: a turn, which Stop aborts,
 * a background review of the chat after a turn, the summary after a pause, which a turn's start
 * aborts, or a thread's title call, which the member's rename aborts.
 */
export type Work = {
  kind: "turn" | "review" | "summary" | "title";
  threadId: string;
  controller: AbortController;
  /** Its agent's setup changed while this reply was running. */
  skipReview?: boolean;
  /** Settles once the work has ended and written all it writes. */
  ended: Promise<void>;
};

/**
 * Where running work is kept: a turn by its ID, a review, a summary or a title call by its thread's,
 * which runs one of each at most.
 */
export const workKey = (kind: Work["kind"], id: string) => `${kind} ${id}`;

/** A title call `nameThread` decided on: from `message`, with the message the thread replies to. */
type TitleAsked = {
  modelId: string;
  /** The language of the turn the message joined, which a title in a fixed language takes. */
  language: Language | null;
  message: Extract<Item, { type: "userMessage" }>;
  repliedTo?: Extract<Item, { type: "userMessage" | "agentMessage" }>;
};

export type Meters = ReturnType<typeof meterCounting>;
export type ThreadNaming = ReturnType<typeof threadNaming>;
export type Reviews = ReturnType<typeof backgroundReviews>;

/** The background review of an agent's chat after a turn. */
export function backgroundReviews({
  store,
  clock,
  models,
  prompts,
  host,
  running,
  closing,
  stayAwake,
  sleepWhenIdle,
  modelOf,
  requestOf,
  cacheKeyOf,
}: Pick<
  Core,
  | "store"
  | "clock"
  | "models"
  | "prompts"
  | "host"
  | "running"
  | "closing"
  | "stayAwake"
  | "sleepWhenIdle"
> &
  Pick<ModelRules, "modelOf"> &
  Pick<ChatRequests, "requestOf" | "cacheKeyOf">) {
  /**
   * Starts a background review of an agent's chat after a turn that ended with a reply, once one
   * is due (review.ts). Its lines go into that turn; a failed review shows nothing. It offers the
   * tools every turn offers, so its request matches the chat's.
   */
  function reviewIfDue(
    threadId: string,
    turnId: string,
    features: AgentFeatures,
  ): void {
    if (!features.learning || (!features.memory && !features.skills)) return;
    const thread = store.thread(threadId);
    const turn = store.turnHeader(turnId)?.turn;
    const agentId = thread?.agentId;
    if (
      agentId === undefined ||
      turn?.status !== "completed" ||
      thread?.activeTurnId !== null ||
      // A review reads fresh memory and skills. Leave it due for the new model.
      thread.modelId !== turn.modelId ||
      running.has(workKey("review", threadId)) ||
      !models.ready ||
      closing()
    )
      return;
    const model = modelOf(turn.modelId);
    if (model === undefined) return;
    if (!reviewDue(store.reviewCounts(threadId, store.reviewedTurn(threadId))))
      return;
    // Counted from here also when the review fails, so a failing review is not retried at once.
    store.transaction(() => store.saveReviewedTurn(threadId, turnId));
    const ended = Promise.withResolvers<void>();
    const review: Work = {
      kind: "review",
      threadId,
      controller: new AbortController(),
      ended: ended.promise,
    };
    running.set(workKey("review", threadId), review);
    stayAwake();
    (async () => {
      const computer = await host.computers.forAgent(agentId);
      const { revision, through } = store.learningBoundary(agentId);
      const request = requestOf(thread, undefined, false, turnId);
      const evidence = reviewEvidence(store, threadId, request, through);
      if (evidence === null) return;
      const current = () =>
        request.builtAt === store.deletions &&
        store.learningBoundary(agentId).revision === revision;
      const instruction = [
        prompts.review,
        await memoryAndSkills(computer, features, evidence.instructions),
      ]
        .filter(Boolean)
        .join("\n\n");
      const inspection = store.inspections.review(
        threadId,
        turnId,
        instruction,
        revision,
      );
      const changes: Change[] = [];
      const warnings = await runReview({
        model: patient(
          models.languageModel(turn.modelId, cacheKeyOf(threadId)),
          {
            retries: RETRIES,
            clock,
            // A message deleted since the review read the chat ends the review unsent.
            fresh: current,
            inspect: (params) =>
              store.inspections.start(
                {
                  kind: "review",
                  review: inspection.site,
                  threadId,
                  turnId,
                  model,
                  request,
                  ...(evidence.omitted && {
                    omit: {
                      indices: evidence.omitted,
                      instructionCount: evidence.instructions.length,
                    },
                  }),
                },
                params,
                clock.now,
              ),
          },
        ),
        entry: model,
        effort: turn.effort,
        chatId: threadId,
        toolCharacters: store.usage(threadId)?.tools ?? 0,
        request: evidence,
        onTools: inspection.step,
        baseline:
          through === 0
            ? (store.usage(threadId)?.baseline ?? undefined)
            : undefined,
        tools: hostToolsFor(features),
        features,
        instruction,
        agentId,
        current,
        computer: withHistory(store, agentId, computer, true, changes),
        signal: review.controller.signal,
      });
      if (warnings === null) return;
      inspection.publish();
      changes.push(...warnings);
      if (changes.length > 0)
        store.transaction(() => changeLines(store, threadId, turnId, changes));
    })()
      .catch((error: unknown) =>
        console.error("background review failed:", error),
      )
      .finally(() => {
        running.delete(workKey("review", threadId));
        sleepWhenIdle();
        ended.resolve();
      });
  }
  return { reviewIfDue };
}

export function threadNaming({
  store,
  clock,
  models,
  prompts,
  running,
  closing,
  sleepWhenIdle,
  wholeText,
  modelOf,
  cacheKeyOf,
}: Pick<
  Core,
  | "store"
  | "clock"
  | "models"
  | "prompts"
  | "running"
  | "closing"
  | "sleepWhenIdle"
> &
  Pick<Lookups, "wholeText"> &
  Pick<ModelRules, "modelOf"> &
  Pick<ChatRequests, "cacheKeyOf">) {
  /** The message each thread's next title call is from, while one runs (`nameThread`). */
  const waitingTitles = new Map<string, TitleAsked>();

  /**
   * Thread titles (src/titles.ts): each of the member's messages that joins a thread
   * on a message while its title is a placeholder counts, whether sent, queued or steered, up to
   * three (`TITLE_TRIES`), and asks its route's small model in the background for a title from that
   * message, with the message the thread replies to for the thread's first. One call runs per
   * thread (`running`): a message that joins meanwhile waits for it, the latest only. A title
   * replaces the placeholder unless the member renamed the thread, and comes from every message
   * the call read, so deleting one clears it; a source deleted while the call runs ends it unsent,
   * before each attempt and at its end. "Greeting" stays a placeholder, and a reply that is no
   * title, or a failed call, leaves the placeholder.
   */
  function nameThread(
    threadId: string,
    message: Extract<Item, { type: "userMessage" }>,
    language: Language | null,
  ): void {
    const tried = store.placeholderTries(threadId);
    if (tried === undefined || tried >= TITLE_TRIES) return;
    store.keepPlaceholder(threadId, tried + 1);
    if (message.text.trim() === "") return;
    // A steer belongs to the running turn. Its title can wait behind another title call
    // while the member changes the model for the next turn.
    const thread = store.thread(threadId);
    if (thread === undefined) return;
    const { parent, activeTurnId } = thread;
    const modelId =
      activeTurnId === null
        ? thread.modelId
        : store.turnHeader(activeTurnId)?.turn.modelId;
    if (modelId === undefined) return;
    const asked = {
      modelId,
      language,
      message,
      repliedTo: titleSource(parent, message.id, tried),
    };
    if (running.has(workKey("title", threadId)))
      waitingTitles.set(threadId, asked);
    else askTitle(threadId, asked);
  }

  function titleSource(
    parent: Thread["parent"],
    messageId: string,
    tried: number,
  ) {
    if (tried !== 0 || parent == null || parent.itemId === messageId)
      return undefined;
    const { item } = parentItem(store, parent);
    return item.type === "userMessage" || item.type === "agentMessage"
      ? item
      : undefined;
  }

  function askTitle(
    threadId: string,
    { modelId, language, message, repliedTo }: TitleAsked,
  ): void {
    const model = modelOf(modelId);
    if (model === undefined || closing()) return;
    // The member can delete a message or the entire source thread while the title runs.
    const sources = [message.id, ...(repliedTo ? [repliedTo.id] : [])];
    const fresh = () =>
      store.placeholderTries(threadId) !== undefined && store.standing(sources);
    const ended = Promise.withResolvers<void>();
    const work: Work = {
      kind: "title",
      threadId,
      controller: new AbortController(),
      ended: ended.promise,
    };
    running.set(workKey("title", threadId), work);
    const titleModel = titleModelOf(model, models);
    const entry = models.list.find(({ id }) => id === titleModel) ?? model;
    const turnId = store.item(threadId, message.id)?.turnId;
    makeTitle({
      models,
      modelId: titleModel,
      inspect: (params) =>
        store.inspections.start(
          {
            kind: "title",
            threadId,
            turnId,
            model: entry,
            title: { messageId: message.id, repliedTo: repliedTo?.id },
          },
          params,
          clock.now,
        ),
      prompt: prompts.title[language ?? "auto"],
      repliedTo: repliedTo?.text ?? null,
      message: wholeText(message),
      cacheKey: cacheKeyOf(threadId),
      clock,
      fresh,
      signal: work.controller.signal,
    })
      .then(({ title }) => {
        if (title === null) return;
        store.transaction(() => {
          const current = store.thread(threadId);
          if (current === undefined || !fresh()) return;
          if (title !== GREETING) store.dropPlaceholder(threadId);
          store.textsFrom({ title: sources });
          store.append(threadId, {
            type: "thread/updated",
            thread: {
              ...current,
              title:
                title === GREETING && language !== null
                  ? GREETINGS[language]
                  : title,
            },
          });
        });
      })
      .catch((error: unknown) => {
        if (!work.controller.signal.aborted && !(error instanceof StaleRequest))
          console.error(`thread title failed: ${failureOf(error)}`);
      })
      .finally(() => {
        running.delete(workKey("title", threadId));
        const next = waitingTitles.get(threadId);
        waitingTitles.delete(threadId);
        if (next !== undefined && !work.controller.signal.aborted)
          askTitle(threadId, next);
        sleepWhenIdle();
        ended.resolve();
      });
  }
  return { nameThread };
}

/** Counts the meters of the threads a client shows, and moves a thread to another model. */
export function meterCounting({
  store,
  running,
  deleting,
  closing,
  shown,
  modelOf,
  requestOf,
}: Pick<Core, "store" | "running" | "deleting" | "closing"> &
  Pick<Broadcasting, "shown"> &
  Pick<ModelRules, "modelOf"> &
  Pick<ChatRequests, "requestOf">) {
  /**
   * The thread on its next selection. Its meter was counted for the model before, so it goes, and is
   * counted for the new one in the background (`countMeter`) while a client shows the thread; a
   * summary after a pause running for it stops, since it is sized for the old model.
   */
  function withModel(thread: Thread, selection: ModelSelection): Thread {
    if (sameSelection(selection, thread)) return thread;
    if (selection.modelId === thread.modelId)
      return { ...thread, ...selectionOf(selection) };
    running.get(workKey("summary", thread.id))?.controller.abort();
    running.get(workKey("review", thread.id))?.controller.abort();
    countMeter(thread.id);
    const { context: _, ...rest } = thread;
    return { ...rest, ...selectionOf(selection) };
  }

  /** Shown threads whose meter `countMeters` is to count, in the order they were asked for. */
  const uncounted = new Set<string>();
  let countingMeters = false;

  /**
   * Counts the thread's meter in the background when it has none and a client shows it: as a
   * client subscribes to it, after a model change, as a turn ends and after a deletion that failed. A thread no client shows
   * waits for its next subscription, so the queue holds only shown threads, however many a model
   * change moves. The meter arrives as an ordinary `thread/updated`, so no request waits for a
   * count.
   */
  function countMeter(threadId: string): void {
    if (!shown(threadId)) return;
    uncounted.add(threadId);
    if (countingMeters) return;
    countingMeters = true;
    setImmediate(countMeters);
  }

  /**
   * Counts one waiting thread's meter, then yields to the event loop before the next, so each count
   * costs other requests at most one request build, as long as building the thread's next request
   * for a turn. It counts only from settled state: a thread whose turn runs gets its meter from
   * that turn's next model call, or from its end, which asks again; one being deleted is asked for
   * again if the deletion fails.
   */
  function countMeters(): void {
    const [threadId] = uncounted;
    if (threadId === undefined || closing()) {
      uncounted.clear();
      countingMeters = false;
      return;
    }
    uncounted.delete(threadId);
    const thread = store.thread(threadId);
    if (
      thread !== undefined &&
      thread.context === undefined &&
      thread.activeTurnId === null &&
      !deleting.has(threadId) &&
      shown(threadId)
    ) {
      const context = contextFor(thread);
      if (context !== undefined)
        store.transaction(() =>
          store.append(threadId, {
            type: "thread/updated",
            thread: { ...thread, context },
          }),
        );
    }
    setImmediate(countMeters);
  }

  /**
   * The thread's meter for its model, from what its next request to that model would hold, its
   * continuation data included, so the provider's count of the latest call stays usable, counted
   * as before a model call: undefined before the chat's first model call, whose tool definitions
   * it counts, and while its model is not listed.
   */
  function contextFor(thread: Thread) {
    const model = modelOf(thread.modelId);
    const usage = store.usage(thread.id);
    if (model === undefined || usage === undefined) return undefined;
    const measured = measure(
      requestOf(thread, model.id),
      usage.tools,
      model,
      usage.baseline ?? undefined,
    );
    return contextOf(measured.characters, model, measured.estimate);
  }
  return { withModel, countMeter, contextFor };
}
