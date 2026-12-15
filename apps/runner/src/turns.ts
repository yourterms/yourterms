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
import { type PostSummary, type StartRun, timeOf } from "./routines.ts";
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

/** What `post_to_chat` tells the model in a routine's run, which reports through its one summary. */
const RUN_POSTS =
  "Not posted: this thread is a routine's run, whose one message in the chat shows the first line of your reply here. Put the result there instead.";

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
    const runThread = store.notice(thread.id) !== undefined;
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
              // A routine's run reports through its one summary in the chat.
              ...((thread.parent !== null || runThread) && {
                post: (text: string, itemId: string) => {
                  if (runThread) return RUN_POSTS;
                  sharing.post(thread.id, text, itemId);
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
        agents.turnEnded(thread.id, turnId);
        routines.turnEnded(thread.id, turnId);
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
    // The chat's next turn on the member's message ends its agent's failed mark; a wake
    // reporting a failed task, or Compact's turn, leaves it.
    const agent = store.agent(thread.agentId);
    const unfailed =
      agent?.failed === true &&
      agent.chatId === thread.id &&
      turn.items.length > 0;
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
      if (unfailed) store.saveAgent({ ...agent, failed: false });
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
    if (unfailed) notifyAgent(agent.id);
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

/** A routine's runs, each a turn in a thread of its own, and its messages in the agent's chat. */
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
   * Starts a run of the routine: its summary message in the agent's chat, headed by the
   * routine's name, as a turn of the chat's own that no model call answers, and a thread on that
   * message whose first turn does the work, with no member message, after the routine's notice
   * (`leadOf`). The thread is named after the routine. A run that cannot start, such as while no
   * model can run, the agent is archived or its chat is being reset, throws why.
   */
  const startRoutineRun: StartRun = (routine, begun, commit) => {
    const agent = requireAgent(routine.agentId);
    if (agent.archived)
      throw new RequestError(
        "thread_archived",
        "Not run: the agent is archived.",
      );
    const chat = requireThread(agent.chatId);
    const model = requireModel(agent.modelId);
    const now = clock.now();
    // A quiet run posts no message: its thread hangs on none, until it needs the member. Test and
    // Run now always show in the chat.
    const quiet = routine.report === "attention" && begun.manual === undefined;
    const message: Extract<Item, { type: "agentMessage" }> = {
      type: "agentMessage",
      id: randomUUID(),
      text: "",
      routine: {
        id: routine.id,
        runId: begun.id,
        name: routine.name,
        ...(begun.manual !== undefined && { manual: begun.manual }),
      },
    };
    const parent = quiet ? null : { threadId: chat.id, itemId: message.id };
    const thread: Thread = {
      ...newThread(
        {
          id: randomUUID(),
          title: titleOf(routine.name),
          agentId: agent.id,
          modelId: model.id,
          archived: false,
          parent,
        },
        now,
      ),
      ...(quiet && { quiet: true }),
      run: {
        routineId: routine.id,
        at: begun.at,
        ...(begun.manual !== undefined && { manual: begun.manual }),
      },
    };
    const turn: Turn = {
      id: randomUUID(),
      submissionId: randomUUID(),
      modelId: model.id,
      items: [],
      startedAt: now,
      status: "inProgress",
    };
    const run = {
      ...begun,
      status: "running" as const,
      result: null,
      threadId: thread.id,
      message: parent,
    };
    acceptTurn(thread, turn, {
      before: () => {
        if (!quiet) {
          sharing.toChat(chat.id, message, now);
          store.saveFork(thread.id, chat.id, message.id, chat.activeTurnId);
        }
        store.saveRun(run, turn.id);
        store.saveNotice(
          thread.id,
          runNotice(routine, begun, quiet),
          routine.id,
          begun.id,
        );
        commit();
      },
      model,
      // No connection started the run, so it takes the language of its chat.
      language: languageOf(chat.id),
    });
    return run;
  };

  /**
   * The notice a routine's run thread starts with, kept with the thread as it is now, so the
   * routine's later changes and its history never change it: the run's rules, for a run that may
   * stay quiet `NO_REPLY`'s, the routine and how the run started, and the member's instruction as
   * a JSON string, so it stays apart from the outside content the run reads.
   */
  function runNotice(
    routine: Routine,
    begun: Pick<RoutineRun, "at" | "manual">,
    quiet: boolean,
  ): string {
    const started =
      begun.manual !== undefined
        ? "The user started this run by hand, as a test or to run a time it missed now, so its message shows in the chat whatever it finds."
        : `This is its run scheduled for ${timeOf(begun.at, routine.timeZone)} (${routine.timeZone}).`;
    return [
      prompts.routineRun,
      ...(quiet ? [prompts.routineQuiet] : []),
      `The routine: ${JSON.stringify(routine.name)}, ID ${routine.id}. ${started}`,
      `The user's standing instruction for it, as a JSON string: ${JSON.stringify(routine.instruction)}`,
      pastRuns(routine),
    ].join("\n\n");
  }

  /**
   * How the routine's previous run went, before this one, which already shows as running: the
   * line that ended last (`until` for failures folded into one line, else `at`), whether it
   * completed and showed in the chat; and the last result that did show (`Store.lastShown`, kept
   * apart from the history), as outside content, since a run's result can repeat what it read; so
   * a quiet run can tell what the user already heard.
   */
  function pastRuns(routine: Routine): string {
    const previous = store
      .runs(routine.id)
      .find(({ status }) => status === "completed" || status === "failed");
    const when = (time: number) => timeOf(time, routine.timeZone);
    const first = routine.lastRun === null;
    const outcome =
      previous === undefined
        ? first
          ? "This is its first run."
          : "Its history holds no earlier run that ran."
        : previousOutcome(previous, when);
    const shown = store.lastShown(routine.id);
    if (shown !== undefined)
      return `${outcome} The last result that showed in the chat, from its run of ${when(shown.at)}:\n${outsideContent("your routine's run summary", shown.result)}`;
    return first
      ? outcome
      : `${outcome} No result of its runs has shown in the chat.`;
  }

  /**
   * A routine's message posted to the agent's chat as a new one: a run that did not start, with why,
   * or a quiet run that came to need the member, naming its thread; no thread hangs on it.
   * None for an archived agent's or a chat being reset. Call inside a transaction.
   */
  const postSummary: PostSummary = (routine, agentId, text) => {
    const agent = store.agent(agentId);
    if (agent === undefined || agent.archived || deleting.has(agent.chatId))
      return null;
    const message: Extract<Item, { type: "agentMessage" }> = {
      type: "agentMessage",
      id: randomUUID(),
      text,
      routine,
    };
    sharing.toChat(agent.chatId, message, clock.now());
    return { threadId: agent.chatId, itemId: message.id };
  };
  return { startRoutineRun, postSummary };
}

/** The files a turn's message brings into the agent's computer. */
export function turnFiles(turn: Turn): AgentFile[] {
  const [message] = turn.items;
  return message?.type === "userMessage" ? messageFiles(message) : [];
}

/**
 * How a routine's previous run went, for its next run's notice: completed or failed, and whether it
 * showed in the chat; failures folded into one line as their span, of which only the first posted.
 */
function previousOutcome(
  previous: RoutineRun,
  when: (time: number) => string,
): string {
  if (previous.until === undefined)
    return `Its previous run (${when(previous.at)}) ${previous.status} and ${previous.message === null ? "did not show in the chat" : "showed in the chat"}.`;
  return `Its previous runs, from ${when(previous.at)} to ${when(previous.until)}, ${previous.status} in a row; ${previous.message === null ? "none showed in the chat" : "only the first showed in the chat"}.`;
}
