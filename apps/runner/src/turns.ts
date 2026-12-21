// A thread's turns: accepting and starting each, the wakes that start the next when something
// waits, and a routine's run, a turn in a thread of its own.

import { randomUUID } from "node:crypto";
import type {
  Agent,
  AgentFile,
  ClientResult,
  Item,
  Language,
  Routine,
  RoutineRun,
  Thread,
  Turn,
} from "@yourterms/protocol";
import { selectionOf } from "@yourterms/protocol";
import {
  type Meters,
  type Reviews,
  type ThreadNaming,
  type Work,
  workKey,
} from "./background-work.ts";
import type { ChatRequests } from "./chat-request.ts";
import {
  type ConfiguredModel,
  stepAllowance,
  supportsEffort,
} from "./counting.ts";
import {
  charactersOf,
  indexWhole,
  messageFiles,
  messageOf,
  nextFollowUp,
  returnFollowUps,
  settleFollowUp,
  type Waiting,
} from "./follow-ups.ts";
import { finishTurn, runTurn } from "./loop.ts";
import { inheritedSelection, type ModelRules } from "./model-rules.ts";
import { outsideContent } from "./prompt.ts";
import { RequestError } from "./request-error.ts";
import { claimDeliveries } from "./requests.ts";
import { type PostRun, runResult, type StartRun, timeOf } from "./routines.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import {
  digestOf,
  lastMessage,
  newThread,
  titleOf,
  withReplier,
} from "./store.ts";
import { hostToolsFor } from "./tools.ts";

/**
 * What `startTurn` takes besides the turn: its model, checked when it was accepted, the language
 * the member who sent it fixed then, the files to copy in, and Compact.
 */
export type StartOptions = {
  model: ConfiguredModel;
  language: Language | null;
  files?: AgentFile[];
  compact?: boolean;
};

/** What `post_to_chat` tells the model in a routine's thread, whose runs reach the chat as quotes. */
const RUN_POSTS =
  "Not posted: from a routine's thread only a run's own reply reaches the chat, quoted when it has something for the user; any other turn's reply stays in this thread, where the user reads it.";

export type TurnStarts = ReturnType<typeof turnStarts>;
export type TurnWakes = ReturnType<typeof turnWakes>;
export type RoutineRuns = ReturnType<typeof routineRuns>;

/** Accepts the turns their methods checked, and runs each in the background. */
export function turnStarts({
  store,
  clock,
  models,
  prompts,
  host,
  running,
  stayAwake,
  sleepWhenIdle,
  agents,
  mcp,
  tasks,
  routines,
  sharing,
  pauses,
  wholeText,
  notifyAgent,
  prefixFrom,
  setupOf,
  preparePrefix,
  requestOf,
  storeNotices,
  storeConnectors,
  forkedFirst,
  cacheKeyOf,
  checkpointState,
  countMeter,
  nameThread,
  reviewIfDue,
  wake,
}: Pick<
  Core,
  | "store"
  | "clock"
  | "models"
  | "prompts"
  | "host"
  | "running"
  | "stayAwake"
  | "sleepWhenIdle"
> &
  Pick<Parts, "agents" | "mcp" | "tasks" | "routines" | "sharing" | "pauses"> &
  Pick<Lookups, "wholeText" | "notifyAgent"> &
  Pick<
    ChatRequests,
    | "prefixFrom"
    | "setupOf"
    | "preparePrefix"
    | "requestOf"
    | "storeNotices"
    | "storeConnectors"
    | "forkedFirst"
    | "cacheKeyOf"
    | "checkpointState"
  > &
  Pick<Meters, "countMeter"> &
  Pick<ThreadNaming, "nameThread"> &
  Pick<Reviews, "reviewIfDue"> & { wake: (threadId: string) => void }) {
  /** Where the agent's chats compact on their own: its `compactAt`. */
  function compactAtOf(agentId: string): number | null {
    return store.agent(agentId)?.compactAt ?? null;
  }

  /**
   * Runs an accepted turn in the background; Stop aborts its controller. It cancels the thread's
   * background review, and may start the next one when it ends.
   */
  function startTurn(
    thread: Thread,
    turnId: string,
    { model, language, files = [], compact = false }: StartOptions,
  ): void {
    const { agentId } = thread;
    const modelId = model.id;
    running.get(workKey("review", thread.id))?.controller.abort();
    running.get(workKey("summary", thread.id))?.controller.abort();
    const ended = Promise.withResolvers<void>();
    const work: Work = {
      kind: "turn",
      threadId: thread.id,
      controller: new AbortController(),
      ended: ended.promise,
    };
    running.set(workKey("turn", turnId), work);
    stayAwake();
    const runThread = thread.routineId !== undefined;
    // Keep this turn's setup across all model calls, compactions and retries. The connector
    // bridge still checks live permissions on every call.
    const setup = setupOf(agentId);
    const { features } = setup;
    mcp.connectIdle(agentId);
    const catalogue = mcp.catalogue(agentId);
    preparePrefix(thread, model, language, catalogue, setup)
      .then(
        async (prepared) => {
          storeNotices(thread);
          storeConnectors(thread, turnId, catalogue);
          return runTurn({
            store,
            threadId: thread.id,
            turnId,
            modelId,
            ...(thread.effort !== undefined && { effort: thread.effort }),
            models,
            compactAt: () => compactAtOf(agentId),
            request: (model) =>
              requestOf(thread, model, false, turnId, prepared),
            // The prefix a compaction stores: the current memory, skills and connectors, and
            // today's date.
            rebuildPrefix: () =>
              prefixFrom(
                thread,
                clock.now(),
                language,
                mcp.catalogue(agentId),
                setup,
              ),
            prompts,
            state: (model) => checkpointState(thread.id, model, features),
            files,
            compact,
            routineRun: store.runNotice(turnId) !== undefined,
            cacheKey: cacheKeyOf(thread.id),
            // A fork's first call measures what it inherits alone; a fork's first turn
            // that a lost process left without a call also counts.
            ...(forkedFirst(thread.id) && {
              inherited: (model: string) =>
                requestOf(thread, model, true, undefined, prepared),
            }),
            signal: work.controller.signal,
            now: clock.now,
            setTimeout: clock.setTimeout,
            host: {
              agentId,
              computer: () => host.computers.forAgent(agentId),
              searchUrl: host.searchUrl,
              features,
              tools: hostToolsFor(features),
              // Read live at each call, so a tool switched off or a server removed refuses at once.
              connectors: () => mcp.catalogue(agentId),
              tasks: tasks.forTurn({
                threadId: thread.id,
                turnId,
                agentId,
                language,
              }),
              routines: {
                list: () => routines.list(agentId),
                save: (input) => routines.save(agentId, input),
                remove: (routineId) => routines.removeOwned(agentId, routineId),
                upcoming: (routine) => routines.upcoming(routine),
              },
              // A routine's runs reach the chat as quotes of their replies.
              ...(thread.ownerChatId !== undefined && {
                post: (text: string, itemId: string) => {
                  if (runThread) return RUN_POSTS;
                  sharing.post(thread, text, itemId);
                  notifyAgent(agentId);
                  return null;
                },
                joined: (message: Extract<Item, { type: "userMessage" }>) => {
                  if (message.alsoInChat)
                    sharing.reply(
                      thread,
                      message,
                      wholeText(message),
                      clock.now(),
                    );
                  nameThread(thread.id, message, language);
                },
              }),
            },
          });
        },
        // Only a new chat's first request reads the computer, for the agent's memory and skills.
        (error: unknown) => {
          console.error("memory and skills not read:", error);
          finishTurn(
            store,
            thread.id,
            turnId,
            {
              status: "failed",
              error: {
                code: "internal_error",
                message: "The agent's memory and skills could not be read.",
              },
            },
            clock.now(),
          );
        },
      )
      .catch((error: unknown) => console.error("turn failed to record:", error))
      .finally(() => {
        running.delete(workKey("turn", turnId));
        routines.turnEnded(thread.id, turnId);
        agents.turnEnded(thread.id);
        wake(thread.id);
        if (!work.skipReview) reviewIfDue(thread.id, turnId, features);
        pauses.count(thread.id, turnId);
        countMeter(thread.id);
        sleepWhenIdle();
        ended.resolve();
      });
  }

  /**
   * Accepts a turn its handler has checked, and starts it. One transaction holds `before` (the
   * handler's writes that come first, such as claiming deliveries), the thread with the turn active,
   * the turn, `after` (such as keeping the member's message), its context row and, for a
   * submission, its receipt. It waits on nothing, so a Stop by submission
   * either comes before it and withdraws the submission, or after it and stops the turn.
   */
  function acceptTurn(
    thread: Thread,
    turn: Turn,
    {
      payload,
      before,
      after,
      ...start
    }: StartOptions & {
      /** The submission's payload for its receipt; Compact's turn, which no one submitted, has none. */
      payload?: string;
      before?: () => void;
      after?: () => void;
    },
  ): ClientResult<"thread/start"> {
    let active: Thread = thread;
    // The member's own message in the chat reads it to the end: what the member does marks
    // nothing. A wake's or Compact's turn has no message and leaves the read position.
    const agent = store.agent(thread.agentId);
    const reads = agent?.chatId === thread.id && turn.items.length > 0;
    store.transaction(() => {
      before?.();
      const [message] = turn.items;
      active = {
        ...thread,
        activeTurnId: turn.id,
        // A turn without a message, a wake's or a Compact's, shows activity once it ends, so a
        // silent one shows none.
        lastActivityAt:
          message?.type === "userMessage"
            ? turn.startedAt
            : thread.lastActivityAt,
        openCards: store.openCards(thread.id),
        openQuestions: store.openQuestions(thread.id),
        runningTasks: store.runningTasks(thread.id),
        ...(message?.type === "userMessage" && {
          lastMessage: lastMessage("member", message.text),
          replies: thread.replies + 1,
          repliers: withReplier(thread.repliers, "member"),
        }),
      };
      if (reads) store.read(thread.id);
      // A new thread's title and the last message come from the message, which deleting it clears.
      if (message?.type === "userMessage")
        store.textsFrom({
          // Only a new thread takes its title from the message.
          ...(store.thread(thread.id) === undefined && { title: [message.id] }),
          preview: message.id,
        });
      store.append(active.id, { type: "thread/updated", thread: active });
      store.append(active.id, { type: "turn/started", turn });
      after?.();
      store.saveTurnContext(turn.id);
      if (payload !== undefined)
        store.saveReceipt(turn.submissionId, {
          digest: digestOf(payload),
          threadId: active.id,
          turnId: turn.id,
        });
    });
    if (reads) notifyAgent(agent.id);
    startTurn(active, turn.id, start);
    const [message] = turn.items;
    if (message?.type === "userMessage")
      nameThread(active.id, message, start.language);
    return { threadId: active.id, turnId: turn.id };
  }
  return { acceptTurn };
}

/** Starts a thread's next turn when something waits for one. */
export function turnWakes({
  store,
  clock,
  models,
  deleting,
  closing,
  sharing,
  wholeText,
  modelOf,
  acceptTurn,
}: Pick<Core, "store" | "clock" | "models" | "deleting" | "closing"> &
  Pick<Parts, "sharing"> &
  Pick<Lookups, "wholeText"> &
  Pick<ModelRules, "modelOf"> &
  Pick<TurnStarts, "acceptTurn">) {
  /**
   * Starts the thread's next turn when something waits for one and no turn runs: when a delivery or
   * a follow-up is stored while no turn runs, when a turn ends, by Stop too, when the chat is
   * restored from the archive, after a model switch or a provider key is restored, when a queued
   * message is sent now, and after a restart. A follow-up comes first, as a turn with its message
   * (`nextFollowUp`) that claims waiting deliveries. Otherwise the agent wakes in a turn without a
   * member message that claims the waiting deliveries. It starts nothing while a turn runs,
   * which claims them itself, in an archived chat or one being deleted, while the runner closes or
   * while no model can run; they then wait for the next turn. Only a stored delivery wakes the agent
   * and a turn claims each once, so nothing the agent does wakes it again: a card it opens or
   * withdraws stores none.
   */
  function wake(threadId: string, providerId?: string): void {
    const thread = store.thread(threadId);
    if (
      thread === undefined ||
      !models.ready ||
      closing() ||
      thread.activeTurnId !== null ||
      thread.archived ||
      deleting.has(threadId) ||
      deleting.has(thread.agentId)
    )
      return;
    const model = modelOf(thread.modelId);
    if (providerId !== undefined && model?.provider.id !== providerId) return;
    if (model === undefined || !supportsEffort(model, thread.effort)) {
      // Hand queued messages back to the member. Keep deliveries for a working selection.
      store.transaction(() => returnFollowUps(store, threadId));
      return;
    }
    const next = nextFollowUp(store, threadId);
    if (next !== undefined) {
      startFollowUp(thread, model, next);
      return;
    }
    const waiting = store.waitingDelivery(threadId);
    if (waiting === undefined) return;
    const turn: Turn = {
      id: randomUUID(),
      submissionId: randomUUID(),
      ...selectionOf(thread),
      items: [],
      startedAt: clock.now(),
      status: "inProgress",
    };
    acceptTurn(thread, turn, {
      // The turn says what woke it, for the chat's marker, and starts with the item a thread
      // on that marker hangs on, after what it claimed.
      before: () => {
        const { itemIds } = claimDeliveries(store, thread.id, turn.id, {
          atStart: true,
          room: stepAllowance(model),
          first: true,
        });
        const woke = itemIds.flatMap((itemId) => {
          const found = store.item(thread.id, itemId);
          return found ? [{ turnId: found.turnId, itemId }] : [];
        });
        if (woke.length === 0) return;
        turn.woke = woke;
        turn.items.push({ type: "wake", id: randomUUID() });
      },
      model,
      language: waiting.language,
    });
  }

  /**
   * A follow-up's own turn, as if its message were just sent: on the thread's model and in
   * the language its send chose, with the deliveries waiting before the message, as many as fit
   * beside it. One that model can no longer read whole goes back to the member instead,
   * and the next waiting thing starts.
   */
  function startFollowUp(
    thread: Thread,
    model: ConfiguredModel,
    waiting: Waiting,
  ): void {
    const characters = charactersOf(store, waiting.item);
    if (characters > stepAllowance(model)) {
      store.transaction(() =>
        settleFollowUp(store, thread.id, waiting, "returned"),
      );
      wake(thread.id);
      return;
    }
    const message = messageOf(waiting.item, false);
    const turn: Turn = {
      id: randomUUID(),
      submissionId: randomUUID(),
      ...selectionOf(thread),
      items: [message],
      startedAt: clock.now(),
      status: "inProgress",
    };
    acceptTurn(thread, turn, {
      before: () =>
        claimDeliveries(store, thread.id, turn.id, {
          atStart: true,
          room: stepAllowance(model) - characters,
          first: false,
        }),
      after: () => {
        settleFollowUp(store, thread.id, waiting, "sent", message.id);
        indexWhole(store, thread.id, message);
        if (message.alsoInChat)
          sharing.reply(thread, message, wholeText(message), turn.startedAt);
      },
      files: turnFiles(turn),
      model,
      language: waiting.item.language,
    });
  }

  /**
   * Finish recovery before starting the scheduler. When a provider comes back, yield between
   * pages so saving its key need not wait for every chat that has work pending.
   */
  function wakeWaiting(providerId?: string, after = ""): void {
    const limit = 20;
    while (!closing() && models.ready) {
      const threads = store.waitingThreads(after, limit);
      for (const threadId of threads) wake(threadId, providerId);
      const last = threads.at(-1);
      if (last === undefined || threads.length < limit) return;
      after = last;
      if (providerId !== undefined) {
        setImmediate(wakeWaiting, providerId, after);
        return;
      }
    }
  }
  return { wake, wakeWaiting };
}

/**
 * A routine's runs, each a turn of the routine's thread on its own line in the agent's chat, and
 * the quotes of their replies there.
 */
export function routineRuns({
  store,
  clock,
  prompts,
  deleting,
  sharing,
  requireThread,
  requireAgent,
  requireModel,
  languageOf,
  acceptTurn,
}: Pick<Core, "store" | "clock" | "prompts" | "deleting"> &
  Pick<Parts, "sharing"> &
  Pick<Lookups, "requireThread" | "requireAgent"> &
  Pick<ModelRules, "requireModel"> &
  Pick<ChatRequests, "languageOf"> &
  Pick<TurnStarts, "acceptTurn">) {
  /**
   * Prepare the thread without writing it. Its line in the chat and the thread belong to the
   * transaction that saves the routine or accepts the run. The line holds only the routine's ID.
   * The thread starts clean, with a parent and no fork.
   */
  function newRoutineThread(routine: Routine, agent: Agent) {
    const now = clock.now();
    const line: Extract<Item, { type: "routine" }> = {
      type: "routine",
      id: randomUUID(),
      routineId: routine.id,
    };
    const thread: Thread = {
      ...newThread(
        {
          id: randomUUID(),
          title: titleOf(routine.name),
          ownerChatId: agent.chatId,
          agentId: agent.id,
          ...inheritedSelection(store, routine.selection ?? agent),
          archived: false,
          parent: { threadId: agent.chatId, itemId: line.id },
        },
        now,
      ),
      routineId: routine.id,
    };
    return { thread, addLine: () => sharing.toChat(agent.chatId, line, now) };
  }

  /** Saving a routine keeps the member's thread title until the routine itself is renamed. */
  function routineThread(routine: Routine, renamed = false): Thread {
    const agent = requireAgent(routine.agentId);
    const kept =
      routine.threadId === null ? undefined : store.thread(routine.threadId);
    if (kept?.parent?.threadId === agent.chatId) {
      const title = titleOf(routine.name);
      if (!renamed || kept.title === title) return kept;
      const titled = { ...kept, title };
      store.append(kept.id, { type: "thread/updated", thread: titled });
      return titled;
    }
    const { thread, addLine } = newRoutineThread(routine, agent);
    addLine();
    store.append(thread.id, { type: "thread/updated", thread });
    return thread;
  }

  /**
   * Starts a run of the routine as a turn of its thread, which the routine gets again when it has
   * none (`newRoutineThread`): no member message, its notice kept with the turn (`runNotice`), so every
   * later request sends the same bytes. A run that cannot start, such as while no model can run,
   * the agent is archived, its chat is being reset or a turn still goes on in the thread, throws
   * why.
   */
  const startRoutineRun: StartRun = (routine, begun, commit, missed) => {
    const agent = requireAgent(routine.agentId);
    if (agent.archived)
      throw new RequestError(
        "thread_archived",
        "Not run: the agent is archived.",
      );
    if (deleting.has(agent.chatId) || deleting.has(agent.id))
      throw new RequestError(
        "thread_busy",
        "Not run: the chat is being reset.",
      );
    const { thread, addLine } =
      routine.threadId === null
        ? newRoutineThread(routine, agent)
        : { thread: requireThread(routine.threadId) };
    const model = requireModel(thread);
    if (thread.activeTurnId !== null)
      throw new RequestError(
        "thread_busy",
        "Not run: a turn still goes on in the routine's thread.",
      );
    const turn: Turn = {
      id: randomUUID(),
      submissionId: randomUUID(),
      ...selectionOf(thread),
      items: [],
      startedAt: clock.now(),
      status: "inProgress",
    };
    const run: RoutineRun = {
      ...begun,
      status: "running",
      result: null,
      threadId: thread.id,
      turnId: turn.id,
      message: null,
    };
    acceptTurn(thread, turn, {
      before: () => {
        addLine?.();
        store.saveRunNotice(turn.id, runNotice(routine, begun, missed));
        commit(run, turn.id);
      },
      model,
      // No connection started the run, so it takes the language of its chat.
      language: languageOf(agent.chatId),
    });
    return run;
  };

  /**
   * The notice of a run's turn, kept with the turn as it is now, so later changes and the history
   * never change it: a new run starts and what came before is history (`routine-run.en.md`), the
   * time now and how the run started, in the routine's zone, and its last results (`pastRuns`).
   */
  function runNotice(
    routine: Routine,
    begun: Pick<RoutineRun, "at" | "manual">,
    missed?: Pick<RoutineRun, "at" | "until" | "missed">,
  ): string {
    return [
      prompts.routineRun,
      `It is now ${timeOf(clock.now(), routine.timeZone)} (${routine.timeZone}). ${runCause(routine, begun, missed)}`,
      pastRuns(routine),
    ].join("\n\n");
  }

  /**
   * Why this run runs, decided here alone: who started it (`begun.manual`: the user's Test or Run
   * now, else the host) and for which time (the missed line it takes, else its own).
   */
  function runCause(
    routine: Routine,
    begun: Pick<RoutineRun, "at" | "manual">,
    missed?: Pick<RoutineRun, "at" | "until" | "missed">,
  ): string {
    const when = (time: number) => timeOf(time, routine.timeZone);
    if (begun.manual === "test") return "The user started it with Test.";
    if (missed === undefined)
      return `Its schedule started it, for ${when(begun.at)}.`;
    const times =
      missed.until === undefined
        ? `its time ${when(missed.at)}, which did not run`
        : `its times from ${when(missed.at)} to ${when(missed.until)}, which did not run`;
    if (begun.manual === "runNow")
      return `The user started it with Run now, for ${times}.`;
    return missed.missed === "signIn"
      ? `The host started it now, for ${times} while a connection needed the user to sign in.`
      : `The host started it now, for ${times}.`;
  }

  /**
   * How the routine's previous run went, before this one, which already shows as running: the line
   * that ended last, whether it completed and showed in the chat, and its result; and the last
   * result that did show (`Store.lastShown`, kept apart from the history) when another run's, each
   * as outside content, since a run's result can repeat what it read; so a run can tell what the
   * user already heard.
   */
  function pastRuns(routine: Routine): string {
    const previous = store.lastEnded(routine.id);
    const when = (time: number) => timeOf(time, routine.timeZone);
    const first = routine.lastRun === null;
    if (previous === undefined)
      return first
        ? "This is its first run."
        : "Its history holds no earlier run that ran.";
    const shown = store.lastShown(routine.id);
    return [
      `${previousOutcome(previous, when)} ${resultLabel(previous, routine)}:\n${outsideContent("your routine's last result", runResult(previous))}`,
      shown === undefined
        ? "No result of its runs has shown in the chat."
        : shown.at === previous.at
          ? undefined
          : `The last result that showed in the chat came from its run of ${when(shown.at)}. ${resultLabel(shown, routine)}:\n${outsideContent("your routine's run summary", runResult(shown))}`,
    ]
      .filter((part) => part !== undefined)
      .join(" ");
  }

  /**
   * A routine's run quoted in the agent's chat: one turn of the chat that copies the run's turn
   * `turnId`, its reasoning, calls and messages, without its cards, which stay in the routine's
   * thread, and its background work, which the thread holds; its last message carries `routine`.
   * None for an archived agent's or a chat being reset. Call inside a transaction.
   */
  const postRun: PostRun = (routine, agentId, turnId) => {
    const agent = store.agent(agentId);
    if (agent === undefined || agent.archived || deleting.has(agent.chatId))
      return null;
    const run = store.turn(turnId)?.turn;
    const work = (run?.items ?? []).flatMap((item) =>
      item.type === "reasoning" ||
      item.type === "toolCall" ||
      item.type === "agentMessage"
        ? [{ ...item, id: randomUUID() }]
        : [],
    );
    const reply = work.findLast((item) => item.type === "agentMessage");
    const original = run?.items.findLast(
      (item) => item.type === "agentMessage",
    );
    const message: Extract<Item, { type: "agentMessage" }> = {
      type: "agentMessage",
      id: reply?.id ?? randomUUID(),
      text: reply?.type === "agentMessage" ? reply.text : "",
      // The quote opens the routine's thread at the run's reply.
      routine: {
        ...routine,
        ...(original !== undefined && { itemId: original.id }),
      },
    };
    sharing.toChat(
      agent.chatId,
      message,
      clock.now(),
      undefined,
      work.filter((item) => item !== reply),
      // The quote's work line says how long the run worked, from when it started.
      run,
    );
    return { threadId: agent.chatId, itemId: message.id };
  };
  return { routineThread, startRoutineRun, postRun };
}

/** The files a turn's message brings into the agent's computer. */
export function turnFiles(turn: Turn): AgentFile[] {
  const [message] = turn.items;
  return message?.type === "userMessage" ? messageFiles(message) : [];
}

/**
 * What a run's result shown to its next run is, decided here alone: the first line of a reply, which
 * is whole earlier in this thread only while the run's turn is still there; else how it ended.
 */
function resultLabel(
  run: Pick<RoutineRun, "result"> & Partial<RoutineRun>,
  routine: Pick<Routine, "threadId">,
): string {
  if (run.result === null || run.status !== "completed") return "How it ended";
  return run.turnId != null && run.threadId === routine.threadId
    ? "Its reply's first line; the whole reply is earlier in this thread"
    : "Its reply's first line; the whole reply is not in this thread";
}

/**
 * How a routine's previous run went, for its next run's notice: failed, sent its result to the
 * chat, found nothing for the member, or did not show in the chat.
 */
function previousOutcome(
  previous: RoutineRun,
  when: (time: number) => string,
): string {
  const what =
    previous.status === "failed"
      ? "failed"
      : previous.message !== null
        ? "sent its result to the chat"
        : previous.quiet
          ? "found nothing for the user and stayed out of the chat"
          : "did not show in the chat";
  return `Its previous run (${when(previous.at)}) ${what}.`;
}
