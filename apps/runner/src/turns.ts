// A thread's turns: accepting and starting each, the wakes that start the next when something
// waits, and a routine's run, a turn in a thread of its own.

import { randomUUID } from "node:crypto";
import type {
  AgentFile,
  ClientResult,
  Item,
  Language,
  Routine,
  RoutineRun,
  Thread,
  Turn,
} from "@yourterms/protocol";
import {
  type Meters,
  type Reviews,
  type ThreadNaming,
  type Work,
  workKey,
} from "./background-work.ts";
import type { ChatRequests } from "./chat-request.ts";
import { type ConfiguredModel, stepAllowance } from "./counting.ts";
import {
  charactersOf,
  indexWhole,
  messageFiles,
  messageOf,
  nextFollowUp,
  settleFollowUp,
  type Waiting,
} from "./follow-ups.ts";
import { finishTurn, runTurn } from "./loop.ts";
import type { ModelRules } from "./model-rules.ts";
import { outsideContent } from "./prompt.ts";
import { RequestError } from "./request-error.ts";
import { claimDeliveries } from "./requests.ts";
import { type PostRun, type StartRun, timeOf } from "./routines.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import {
  digestOf,
  lastMessage,
  newThread,
  titleOf,
  withReplier,
} from "./store.ts";
import { hostTools } from "./tools.ts";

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
  closing,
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
  | "closing"
  | "stayAwake"
  | "sleepWhenIdle"
> &
  Pick<Parts, "agents" | "mcp" | "tasks" | "routines" | "sharing" | "pauses"> &
  Pick<Lookups, "wholeText" | "notifyAgent"> &
  Pick<
    ChatRequests,
    | "prefixFrom"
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
    // The turn offers the host's tools, the same for every chat, and reaches the agent's MCP
    // servers through the connector bridge (bridge.ts), read once here for the prefix and the
    // notice of what changed; the servers that need it start connecting.
    mcp.connectIdle(agentId);
    const catalogue = mcp.catalogue(agentId);
    preparePrefix(thread, model, language, catalogue)
      .then(
        async () => {
          storeNotices(thread);
          storeConnectors(thread, turnId, catalogue);
          return runTurn({
            store,
            threadId: thread.id,
            turnId,
            modelId,
            models,
            compactAt: () => compactAtOf(agentId),
            request: (model) => requestOf(thread, model, false, turnId),
            // The prefix a compaction stores: the current memory, skills and connectors, and
            // today's date.
            rebuildPrefix: () =>
              prefixFrom(
                thread,
                clock.now(),
                model,
                language,
                mcp.catalogue(agentId),
              ),
            prompts,
            state: (model) => checkpointState(thread.id, model),
            files,
            compact,
            marksQuiet: store.runNotice(turnId) !== undefined,
            cacheKey: cacheKeyOf(thread.id),
            // A fork's first call measures what it inherits alone; a fork's first turn
            // that a lost process left without a call also counts.
            ...(forkedFirst(thread.id) && {
              inherited: (model: string) => requestOf(thread, model, true),
            }),
            signal: work.controller.signal,
            now: clock.now,
            setTimeout: clock.setTimeout,
            host: {
              agentId,
              computer: () => host.computers.forAgent(agentId),
              searchUrl: host.searchUrl,
              tools: hostTools,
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
              ...((thread.parent !== null || runThread) && {
                post: (text: string, itemId: string) => {
                  if (runThread) return RUN_POSTS;
                  sharing.post(thread.id, text, itemId);
                  notifyAgent(agentId);
                  return null;
                },
              }),
              ...(thread.parent !== null && {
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
        if (!closing()) reviewIfDue(thread.id, turnId);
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
   * restored from the archive, when a queued message is sent now, and after a restart. A follow-up
   * the member sent comes first, as a turn with its message (`nextFollowUp`), which claims the
   * deliveries waiting as any message's turn does; with none, the agent wakes in a turn without a
   * member message that claims every delivery waiting. It starts nothing while a turn runs,
   * which claims them itself, in an archived chat or one being deleted, while the runner closes or
   * while no model can run; they then wait for the next turn. Only a stored delivery wakes the agent
   * and a turn claims each once, so nothing the agent does wakes it again: a card it opens or
   * withdraws stores none.
   */
  function wake(threadId: string): void {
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
    const next = nextFollowUp(store, threadId);
    if (next !== undefined) {
      startFollowUp(thread, next);
      return;
    }
    const model = modelOf(thread.modelId);
    const waiting = store.waitingDelivery(threadId);
    if (model === undefined || waiting === undefined) return;
    const turn: Turn = {
      id: randomUUID(),
      submissionId: randomUUID(),
      modelId: thread.modelId,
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
   * beside it. One that model can no longer read whole, or that is gone from the runner's models,
   * goes back to the member instead, and the next waiting thing starts.
   */
  function startFollowUp(thread: Thread, waiting: Waiting): void {
    const model = modelOf(thread.modelId);
    const characters = charactersOf(store, waiting.item);
    if (model === undefined || characters > stepAllowance(model)) {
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
      modelId: model.id,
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
   * Starts the next turn of each thread with deliveries or follow-ups stored before a restart and
   * not yet claimed or sent.
   */
  function wakeWaiting(): void {
    const threads = new Set([
      ...store.threadsWithDeliveries(),
      ...store.threadsWithFollowUps(),
    ]);
    for (const threadId of threads) wake(threadId);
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
   * The routine's thread on its own line in its agent's chat: the one it has there, titled anew
   * when the routine was `renamed`, so a title the member gave it stays until then; else, in the caller's transaction, a new one, on a new system line
   * for the routine, added to the chat as a turn no model call answers (`toChat`, as Start a thread
   * adds its message), which stores only the routine's ID and is worded at display. It starts clean,
   * without the chat: it has a parent and no fork.
   */
  function routineThread(routine: Routine, renamed = false): Thread {
    const agent = requireAgent(routine.agentId);
    const now = clock.now();
    const title = titleOf(routine.name);
    const kept =
      routine.threadId === null ? undefined : store.thread(routine.threadId);
    if (kept?.parent?.threadId === agent.chatId) {
      if (!renamed || kept.title === title) return kept;
      const titled = { ...kept, title };
      store.append(kept.id, { type: "thread/updated", thread: titled });
      return titled;
    }
    const line: Extract<Item, { type: "routine" }> = {
      type: "routine",
      id: randomUUID(),
      routineId: routine.id,
    };
    sharing.toChat(agent.chatId, line, now);
    const thread: Thread = {
      ...newThread(
        {
          id: randomUUID(),
          title,
          agentId: agent.id,
          modelId: agent.modelId,
          archived: false,
          parent: { threadId: agent.chatId, itemId: line.id },
        },
        now,
      ),
      routineId: routine.id,
    };
    store.append(thread.id, { type: "thread/updated", thread });
    return thread;
  }

  /**
   * Starts a run of the routine as a turn of its thread, which the routine gets again when it has
   * none (`routineThread`): no member message, its notice kept with the turn (`runNotice`), so every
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
    const model = requireModel(agent.modelId);
    const { id: threadId } = store.transaction(() => routineThread(routine));
    const thread = requireThread(threadId);
    if (thread.activeTurnId !== null)
      throw new RequestError(
        "thread_busy",
        "Not run: a turn still goes on in the routine's thread.",
      );
    const turn: Turn = {
      id: randomUUID(),
      submissionId: randomUUID(),
      modelId: model.id,
      items: [],
      startedAt: clock.now(),
      status: "inProgress",
    };
    const run: RoutineRun = {
      ...begun,
      status: "running",
      result: null,
      threadId,
      turnId: turn.id,
      message: null,
    };
    acceptTurn(thread, turn, {
      before: () => {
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
      run?.startedAt,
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
  run: RoutineRun,
  routine: Pick<Routine, "threadId">,
): string {
  if (run.result === null || run.status !== "completed") return "How it ended";
  return run.turnId !== null && run.threadId === routine.threadId
    ? "Its reply's first line; the whole reply is earlier in this thread"
    : "Its reply's first line; the whole reply is not in this thread";
}

/**
 * A run's result as its next run reads it: the first line it ended with, else how it ended, in the
 * model's words, since the run stores codes.
 */
function runResult(
  run: Pick<RoutineRun, "result"> &
    Partial<Pick<RoutineRun, "status" | "quiet" | "asked" | "end">>,
): string {
  if (run.result !== null) return run.result;
  if (run.asked) return "It asked the user on a card in its thread.";
  if (run.quiet) return "It found nothing the user needed to know.";
  switch (run.end) {
    case "stopped":
      return "The user stopped it.";
    case "timeLimit":
      return "It was stopped after an hour, the most a run may take.";
    case "hostStopped":
      return "The host stopped before it finished.";
    case "stepLimit":
      return "It stopped at the most steps a turn may take, before it finished.";
    case "outputLimit":
      return "It was cut off at the model's output limit, before it finished.";
    default:
      return "It finished without a reply.";
  }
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
