// The runner: one per operating-system user, in the background. It owns the threads, runs their
// turns and speaks the protocol in packages/protocol to every client attached to its socket. Given
// the host option it is the agent host instead: also reached on a TCP port, with agents that have
// their own computers and tools, and no projects.
import { randomUUID } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import {
  type AddressInfo,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { isAbsolute, join, posix } from "node:path";
import {
  type Agent,
  type AgentFile,
  bodyPreview,
  type ClientMethod,
  type ClientParams,
  type ClientResult,
  clientRequests,
  decodeMessage,
  encodeMessage,
  errorResponse,
  type FollowUpItem,
  type Item,
  isThreadParent,
  type Language,
  LineSplitter,
  MAX_BODY_LENGTH,
  MAX_FILE_BYTES,
  MAX_LINE_BYTES,
  MAX_LISTED_TASKS,
  MAX_LISTED_THREADS,
  MAX_REQUEST_PAGE,
  MAX_SEARCH_TOTAL,
  MAX_TEXT_LENGTH,
  type Message,
  type MessageRef,
  MIN_SEARCH_WORD,
  type Model,
  PROTOCOL_VERSION,
  type Project,
  REPLAY_BYTES,
  REPLAY_EVENTS,
  type Request,
  type RequestAnswer,
  type RequestItem,
  type Response,
  type Routine,
  type RoutineRun,
  type RunnerNotification,
  submissionPayload,
  type Thread,
  type ThreadDeltaParams,
  type ThreadEventParams,
  type Turn,
} from "@yourterms/protocol";
import type { LanguageModel, SystemModelMessage } from "ai";
import packageJson from "../package.json" with { type: "json" };
import { agentLife } from "./agents.ts";
import { type Catalogue, connectorNotice } from "./bridge.ts";
import { contextOf, type Rebuilt } from "./compaction.ts";
import type { Computer, Computers } from "./computer-types.ts";
import {
  type ConfiguredModel,
  contextLimit,
  measure,
  stepAllowance,
} from "./counting.ts";
import {
  charactersOf,
  dismissReturned,
  followUpsFull,
  indexWhole,
  messageFiles,
  messageOf,
  nextFollowUp,
  settleFollowUp,
  type Waiting,
} from "./follow-ups.ts";
import { type Forward, forwardOf, quotedLength } from "./forward.ts";
import { oneAtATime } from "./home.ts";
import {
  changeLines,
  finishTurn,
  RUN_TIME_LIMIT,
  runTurn,
  SHUTDOWN,
} from "./loop.ts";
import { mcpServers } from "./mcp.ts";
import { memoryBlock, readMemory, writeMemory } from "./memory.ts";
import { failureOf, patient, RETRIES, StaleRequest } from "./model-call.ts";
import { type HostListen, prepareHome, runnerSocketPath } from "./paths.ts";
import { pauseSummaries } from "./pauses.ts";
import {
  assembleRequest,
  loadPrompts,
  outsideContent,
  renderNotices,
  requestPrefix,
  systemText,
} from "./prompt.ts";
import { RequestError } from "./request-error.ts";
import {
  answerProblem,
  claimDeliveries,
  deliveryText,
  settleCard,
} from "./requests.ts";
import { reviewDue, runReview } from "./review.ts";
import {
  type PostSummary,
  type RoutineCaps,
  routineLife,
  type StartRun,
  timeOf,
} from "./routines.ts";
import { chatSharing } from "./share.ts";
import {
  addSkill,
  InvalidSkill,
  listSkills,
  removeSkill,
  skillFile,
  skillFilesBlock,
  skillsBlock,
  skillsRoom,
} from "./skills.ts";
import { stateForCheckpoint } from "./state.ts";
import {
  digestOf,
  lastMessage,
  newThread,
  Store,
  type TurnInContext,
  titleOf,
  withReplier,
} from "./store.ts";
import { backgroundTasks, exclusive, logPath, removePaths } from "./tasks.ts";
import {
  GREETING,
  GREETINGS,
  makeTitle,
  TITLE_TRIES,
  titleModelOf,
} from "./titles.ts";
import { excerpt, hostTools, mediaTypeOf } from "./tools.ts";

/** The models a runner offers, and how to reach each one. */
export type Models = {
  list: ConfiguredModel[];
  defaultModelId: string | null;
  /** Whether a turn can run now, such as whether the provider's key is set. */
  ready: boolean;
  /** The model `id`, its requests carrying the chat `chatId`'s cache key where it takes one. */
  languageModel: (id: string, chatId: string) => Exclude<LanguageModel, string>;
};

/** Time as the runner sees it; tests pass a clock they move by hand. */
export type Clock = {
  now: () => number;
  /** Calls `callback` after `ms`; returns a function that cancels it. */
  setTimeout: (callback: () => void, ms: number) => () => void;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

/** What makes a runner the agent host. */
export type HostOptions = {
  /** The TCP listeners, besides the socket; port 0 lets the system pick one. */
  listen: HostListen;
  /** The agents' computers, which the tools run in. */
  computers: Computers;
  /** Where `web_search` sends searches: Exa's MCP endpoint (`config.searchUrl`). */
  searchUrl: string;
  /** The routines' hourly caps; `config.routineCaps` when absent. */
  routineCaps?: RoutineCaps;
  /** The time zone a routine saved now runs in; the system's when absent. */
  timeZone?: string;
};

/** What `post_to_chat` tells the model in a routine's run, which reports through its one summary. */
const RUN_POSTS =
  "Not posted: this thread is a routine's run, whose one message in the chat shows the first line of your reply here. Put the result there instead.";

/** The name of the agent a host creates when it starts with none. */
const FIRST_AGENT_NAME = "Assistant";

/** How much of each end of a background command's log `task/output` reads, in bytes. */
const OUTPUT_READ = 64 * 1024;

/** How much of each end of a long log `task/output` gives, in UTF-16 code units, as a preview does. */
const PREVIEW_CHARACTERS = 4000;

/**
 * The most bytes a connection may have waiting to be sent: four of the longest lines the protocol
 * allows, so only a client that stopped reading reaches it.
 */
const QUEUED_BYTES = 4 * MAX_LINE_BYTES;

export type RunnerOptions = {
  /** The runner's home: its database and, on macOS and Linux, its socket. */
  home: string;
  models: Models;
  /** Values for the prompts' slots. */
  promptSlots: Record<string, string>;
  /** How long the runner waits with no client attached and no turn running before it stops; null never stops. */
  idleTimeoutMs: number | null;
  clock?: Clock;
  /** The runner machine's locale, which the environment layer tells the model as possibly not the user's. */
  locale?: string;
  /** Makes the runner the agent host; a local runner has none. */
  host?: HostOptions;
};

export type Runner = {
  socketPath: string;
  /** The TCP port the agent host listens on, on every address of `host.listen`; null on a local runner. */
  port: number | null;
  /** Settles once the runner has stopped, after `close` or the idle timeout. */
  closed: Promise<void>;
  /**
   * Stops: running work is stopped as Stop stops it, and a running turn ends `interrupted` with the
   * text streamed so far, before the database closes.
   */
  close: () => Promise<void>;
};

type Connection = {
  socket: Socket;
  subscriptions: Set<string>;
  /** The language the member of this connection fixed (`runner/setLanguage`); null lets the agent choose. */
  language: Language | null;
};

/**
 * Work running in the background with the controller that aborts it: a turn, which Stop aborts,
 * a background review of the chat after a turn, the summary after a pause, which a turn's start
 * aborts, or a thread's title call, which the member's rename aborts.
 */
export type Work = {
  kind: "turn" | "review" | "summary" | "title";
  threadId: string;
  controller: AbortController;
  /** Settles once the work has ended and written all it writes. */
  ended: Promise<void>;
};

/** A title call `nameThread` decided on: from `message`, with the message the thread replies to. */
type TitleAsked = {
  /** The language of the turn the message joined, which a title in a fixed language takes. */
  language: Language | null;
  message: Extract<Item, { type: "userMessage" }>;
  repliedTo?: Extract<Item, { type: "userMessage" | "agentMessage" }>;
};

/**
 * Where running work is kept: a turn by its ID, a review, a summary or a title call by its thread's,
 * which runs one of each at most.
 */
const workKey = (kind: Work["kind"], id: string) => `${kind} ${id}`;

/** What a message sent with `turn/start` carries (`sentIn`). */
type Sent = {
  forward?: Forward;
  attachments: AgentFile[] | undefined;
  /** What the model reads of it, a forwarded message's text included. */
  characters: number;
};

/**
 * What `startTurn` takes besides the turn: its model, checked when it was accepted, the language
 * the member who sent it fixed then, the files to copy in, and Compact.
 */
type StartOptions = {
  model: ConfiguredModel;
  language: Language | null;
  files?: AgentFile[];
  compact?: boolean;
};

export async function startRunner(options: RunnerOptions): Promise<Runner> {
  const { home, models, idleTimeoutMs, host } = options;
  const clock = options.clock ?? systemClock;
  const locale =
    options.locale ?? Intl.DateTimeFormat().resolvedOptions().locale;
  const prompts = loadPrompts(options.promptSlots);
  const mode = host === undefined ? "local" : "host";
  const processId = randomUUID();
  const connections = new Set<Connection>();
  /** The turns, background reviews, summaries and title calls running now, by `workKey`. */
  const running = new Map<string, Work>();
  /** The message each thread's next title call is from, while one runs (`nameThread`). */
  const waitingTitles = new Map<string, TitleAsked>();
  /**
   * The agents and threads a deletion or a chat reset is removing (`stopAndSettle`): they take no
   * request, message, thread or wake meanwhile.
   */
  const deleting = new Set<string>();

  prepareHome(home);
  const store = new Store(
    join(home, "runner.db"),
    broadcast,
    broadcastDelta,
    clock.now,
    (row, change) =>
      notifyAll({
        method: "activity/updated",
        params: { [change]: row, unread: store.unreadActivity() },
      }),
  );
  const runnerId = store.runnerId();
  // Its methods are host only, so a local runner's never connects anything.
  const mcp = mcpServers({ store, computers: host?.computers, clock });
  // Only a host's tools run commands, so a local runner's has no task.
  const tasks = backgroundTasks({
    store,
    clock,
    computers: host?.computers,
    // Its notice wakes an idle agent, and the runner may stop once nothing runs.
    ended: (threadId) => {
      wake(threadId);
      sleepWhenIdle();
    },
  });

  const sharing = chatSharing({ store, clock, requireThread, instructionsOf });
  const pauses = pauseSummaries({
    store,
    clock,
    models,
    prompts,
    running,
    summaryKey: (threadId) => workKey("summary", threadId),
    deleting,
    closing: () => closing !== null,
    stayAwake,
    sleepWhenIdle,
    requestOf,
    cacheKeyOf,
    checkpointState,
    // A summary after a pause rebuilds the prefix with the connectors as stored, connecting none.
    prefixFrom: (thread, projectInstructions, startedAt, model, language) =>
      prefixFrom(
        thread,
        projectInstructions,
        startedAt,
        model,
        language,
        thread.agentId === null ? undefined : mcp.catalogue(thread.agentId),
      ),
    languageOf,
    requireThread,
    contextFor,
  });
  const agents = agentLife({
    store,
    clock,
    host,
    tasks,
    mcp,
    pauses,
    deleting,
    requireAgent,
    requireThread,
    notifyAgent,
    notifyAll,
    notifyActivity,
    wake,
    withModel,
    stopAndSettle,
    threadsDeleted,
  });

  // Only a host has agents, so only a host has routines.
  const routines = routineLife({
    store,
    clock,
    caps: host?.routineCaps,
    timeZone: host?.timeZone,
    notifyAll,
    startRun: (routine, run, commit) => startRoutineRun(routine, run, commit),
    postSummary: (routine, agentId, text) =>
      postSummary(routine, agentId, text),
    stopTurn: (turnId) =>
      running.get(workKey("turn", turnId))?.controller.abort(RUN_TIME_LIMIT),
  });

  /** The IDs of the agent's MCP servers; a thread without an agent has none. */
  function serverIdsOf(agentId: string | null): string[] {
    return agentId === null ? [] : mcp.list(agentId).map((server) => server.id);
  }

  /**
   * A host without an agent that is not archived gets its first, or does not start; archived agents
   * stay as they are. Without a model `agent/create` would give it, as with no model key set or
   * none switched on, the host starts without one, and its next start with such a model makes it.
   */
  async function prepareHost() {
    const modelId = newAgentModel();
    if (
      modelId !== undefined &&
      store.agents().every((agent) => agent.archived)
    ) {
      await agents
        .createAgent({ name: FIRST_AGENT_NAME, modelId })
        .catch((error: unknown) => {
          throw new Error(
            "The host has no agent and could not create the first agent's computer; the reason is logged above.",
            { cause: error },
          );
        });
    }
  }

  /**
   * A thread's new project and model exist; only a local thread has a model of its own, as an
   * agent's threads run on the agent's.
   */
  function checkThreadChanges(
    thread: Thread,
    {
      projectId,
      modelId,
    }: Pick<ClientParams<"thread/update">, "projectId" | "modelId">,
  ): void {
    if (typeof projectId === "string") requireProject(projectId);
    if (modelId !== undefined && thread.agentId !== null)
      throw new RequestError(
        "invalid_params",
        "A thread runs on its agent's model. Change the agent's model instead.",
      );
    if (modelId !== undefined) requireListed(modelId);
  }

  /**
   * The model a new thread runs on: its agent's on a host, which must not be archived, and
   * the one it names on a local runner; a model given where the other applies is refused.
   */
  function newThreadModel(
    agentId: string | null,
    modelId: string | undefined,
  ): ConfiguredModel {
    if ((agentId === null) !== (modelId !== undefined))
      throw new RequestError(
        "invalid_params",
        agentId === null
          ? "A thread on this runner needs a model."
          : "A thread runs on its agent's model.",
      );
    const agent = agentId === null ? undefined : requireAgent(agentId);
    if (agent?.archived)
      throw new RequestError(
        "thread_archived",
        "The agent is archived. Restore the agent first, then try again.",
      );
    return requireModel(agent?.modelId ?? (modelId as string));
  }

  /**
   * A model the runner has, which can read whole each answer of the member's still to reach the
   * agent's conversations: an answer accepted for the model before stays readable, and the
   * member can change the model once the agent has read it.
   */
  function requireAnswersFit(agentId: string, modelId: string): void {
    const model = requireListed(modelId);
    const longest = store.longestUnsentAnswer(store.agentThreads(agentId));
    if (longest > stepAllowance(model))
      throw new RequestError(
        "text_too_long",
        "An answer waiting for the agent is longer than that model reads at once. Change the model once the agent has read it.",
      );
  }

  /** The models as `model/list` sends them, each switched on or off as the member left it. */
  function listedModels(list: ConfiguredModel[]): Model[] {
    const switched = store.shownModels();
    return list.map((model) => ({
      id: model.id,
      displayName: model.displayName,
      contextWindow: model.publishedWindow ?? model.contextWindow,
      contextLimit: contextLimit(model),
      provider: model.provider,
      readsImages: model.readsImages,
      retiresOn: model.retiresOn ?? null,
      shown: switched.get(model.id) ?? !model.startsHidden,
      forAgents: model.forAgents ?? true,
    }));
  }

  /**
   * A model an agent can be given now: listed, switched on for the pickers (the member's choice on
   * the Models page, also for a request held through a reconnect) and able to run an agent's
   * requests. Only a new model is checked: an agent keeps its own model when it is switched off.
   */
  function requireAssignable(modelId: string): void {
    const model = requireListed(modelId);
    if (!(store.shownModel(modelId) ?? !model.startsHidden))
      throw new RequestError(
        "model_unavailable",
        "That model is turned off on the Models page.",
      );
    if (model.forAgents === false)
      throw new RequestError(
        "model_unavailable",
        "That model cannot run an agent on its route.",
      );
  }

  /**
   * The model a new agent gets when it names none: the default when an agent can be given it now
   * (`requireAssignable`'s rule: listed, switched on and able to run an agent), else the first
   * model that can be, so whichever keys are set their models serve; undefined when none can.
   */
  function newAgentModel(): string | undefined {
    const usable = listedModels(models.list).filter(
      ({ shown, forAgents }) => shown && forAgents,
    );
    return (usable.find(({ id }) => id === models.defaultModelId) ?? usable[0])
      ?.id;
  }

  /** The model `id` names, if the runner has it. */
  function modelOf(id: string | undefined): ConfiguredModel | undefined {
    return models.list.find((model) => model.id === id);
  }

  /** A model the runner has, whether or not it can take a turn now. */
  function requireListed(modelId: string): ConfiguredModel {
    const model = modelOf(modelId);
    if (model === undefined)
      throw new RequestError(
        "model_unavailable",
        "That model is not on this runner.",
      );
    return model;
  }

  // ---- Sending ----

  /**
   * Sends a message; a connection whose client lets more than `QUEUED_BYTES` wait unread is closed,
   * so the runner never holds an unbounded backlog for it. Its client catches up when it reconnects,
   * by sequence number or from a snapshot.
   */
  function send(connection: Connection, message: Message): void {
    const { socket } = connection;
    socket.write(encodeMessage(message));
    if (socket.writableLength > QUEUED_BYTES) socket.destroy();
  }

  /** Each event goes to the thread's subscribers; `thread/updated` goes to every client. */
  function broadcast(params: ThreadEventParams): void {
    for (const connection of connections) {
      if (
        params.event.type === "thread/updated" ||
        connection.subscriptions.has(params.threadId)
      ) {
        send(connection, { jsonrpc: "2.0", method: "thread/event", params });
      }
    }
  }

  /** Each delta goes to the thread's subscribers only. */
  function broadcastDelta(params: ThreadDeltaParams): void {
    for (const connection of connections)
      if (connection.subscriptions.has(params.threadId))
        send(connection, { jsonrpc: "2.0", method: "thread/delta", params });
  }

  function notifyAll(notification: RunnerNotification): void {
    for (const connection of connections)
      send(connection, { jsonrpc: "2.0", ...notification });
  }

  /** The Activity tab's unread count, after rows went with their thread or agent. */
  function notifyActivity(): void {
    notifyAll({
      method: "activity/updated",
      params: { unread: store.unreadActivity() },
    });
  }

  function notifyAgent(agentId: string): void {
    const agent = store.agent(agentId);
    if (agent !== undefined)
      notifyAll({ method: "agent/updated", params: { agent } });
  }

  // ---- Lookups shared by the handlers ----

  function requireThread(id: string): Thread {
    const thread = store.thread(id);
    if (thread === undefined || deleting.has(id))
      throw new RequestError("not_found", "No thread with that ID.");
    return thread;
  }

  function requireProject(id: string): Project {
    const project = store.project(id);
    if (project === undefined)
      throw new RequestError("not_found", "No project with that ID.");
    return project;
  }

  function requireAgent(id: string): Agent {
    const agent = store.agent(id);
    if (agent === undefined || deleting.has(id))
      throw new RequestError("not_found", "No agent with that ID.");
    return agent;
  }

  /**
   * A message's whole text, as the search index holds it: a long one's from its file, so an excerpt
   * is built around a match past its preview.
   */
  function wholeText(item: Item): string {
    if (item.type === "agentMessage") return item.text;
    if (item.type !== "userMessage") return "";
    const stored =
      item.file === undefined ? undefined : store.storedFile(item.file.id);
    return stored === undefined
      ? item.text
      : new TextDecoder().decode(stored.data);
  }

  /** The computer of an agent that exists, also while `agent/delete` removes it, for reading. */
  function computerOf(agentId: string): Promise<Computer> {
    if (host === undefined || store.agent(agentId) === undefined)
      throw new RequestError("not_found", "No agent with that ID.");
    return host.computers.forAgent(agentId);
  }

  /** Whether the thread is its agent's chat. */
  function isChat(thread: Thread): boolean {
    return (
      thread.agentId !== null &&
      store.agent(thread.agentId)?.chatId === thread.id
    );
  }

  /** The files to attach to a message in a thread of `agentId`: uploaded for that agent. */
  function attachmentsOf(
    agentId: string | null,
    ids: string[] | undefined,
  ): AgentFile[] | undefined {
    if (ids === undefined) return undefined;
    if (agentId === null)
      throw new RequestError(
        "invalid_params",
        "Only a host's agents take attached files.",
      );
    return ids.map((id) => {
      const stored = store.fileRecord(id);
      if (stored === undefined || stored.agentId !== agentId)
        throw new RequestError("not_found", "No such file for this agent.");
      return stored.file;
    });
  }

  /**
   * What a message sent to `thread` carries: its files, or for a forward the message it
   * forwards, frozen with copies of its files, which goes only to an agent's chat, never into a
   * thread, and with no files of its own; and the characters the model reads of it, the forwarded
   * message's included.
   */
  function sentIn(thread: Thread, params: ClientParams<"turn/start">): Sent {
    if (params.forward === undefined && params.forwardAgain === undefined)
      return {
        attachments: attachmentsOf(thread.agentId, params.attachments),
        characters: params.text.length,
      };
    if (!isChat(thread) || params.attachments !== undefined)
      throw new RequestError(
        "invalid_params",
        "A message is forwarded to an agent's chat, without files of its own.",
      );
    const forward =
      params.forward === undefined
        ? sentBefore(thread, String(params.forwardAgain))
        : forwardOf(
            store,
            requireThread(params.forward.threadId),
            params.forward.itemId,
            params.forward.member,
          );
    return {
      forward,
      attachments: forward.attachments,
      characters: params.text.length + quotedLength(forward.forwarded),
    };
  }

  /**
   * The forward `itemId` of the chat `thread`, a message or a follow-up, sent again (after Stop gave
   * it back, or its turn failed): its card and its files as they are, whatever became of the
   * original since.
   */
  function sentBefore(thread: Thread, itemId: string): Forward {
    const item = store.item(thread.id, itemId)?.item;
    if (
      (item?.type !== "userMessage" && item?.type !== "followUp") ||
      item.forwarded === undefined
    )
      throw new RequestError("not_found", "No forward with that ID here.");
    return {
      forwarded: item.forwarded,
      copies: [],
      attachments: item.attachments,
    };
  }

  /** Keeps a forward's copies of its files, as uploads its message then sends. */
  function keepCopies(agentId: string | null, forward: Forward | undefined) {
    if (agentId === null) return;
    for (const { file, data } of forward?.copies ?? [])
      store.saveFile(agentId, file, data, null);
  }

  function requireModel(id: string): ConfiguredModel {
    const model = modelOf(id);
    if (!models.ready || model === undefined) {
      throw new RequestError(
        "model_unavailable",
        "That model cannot take a message now.",
      );
    }
    return model;
  }

  /**
   * Refuses a member's text longer than the model's step allowance: the model reads a
   * message or answer whole, so a longer one is to be attached as a file instead.
   */
  function requireFits(
    characters: number,
    model: ConfiguredModel,
    what: string,
  ): void {
    const allowance = Math.floor(stepAllowance(model));
    if (characters > allowance)
      throw new RequestError(
        "text_too_long",
        `${what} has ${characters} characters, more than the ${allowance} this model reads at once.`,
      );
  }

  /**
   * The thread selecting `modelId`. Its meter was counted for the model before, so it goes, and is
   * counted for the new one in the background (`countMeter`) while a client shows the thread; a
   * summary after a pause running for it stops, since it is sized for the old model.
   */
  function withModel(thread: Thread, modelId: string): Thread {
    if (modelId === thread.modelId) return thread;
    running.get(workKey("summary", thread.id))?.controller.abort();
    countMeter(thread.id);
    const { context: _, ...rest } = thread;
    return { ...rest, modelId };
  }

  /** Whether a client shows the thread: a connection subscribes to it. */
  function shown(threadId: string): boolean {
    for (const connection of connections)
      if (connection.subscriptions.has(threadId)) return true;
    return false;
  }

  /** Shown threads whose meter `countMeters` is to count, in the order they were asked for. */
  const uncounted = new Set<string>();
  let countingMeters = false;

  /**
   * Counts the thread's meter in the background when it has none and a client shows it: as a
   * client subscribes to it (as to a thread whose stored meter storage step 37 or 46 dropped),
   * after a model change, as a turn ends and after a deletion that failed. A thread no client shows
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
    if (threadId === undefined || closing !== null) {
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

  /** Where the agent's chats compact on their own: its `compactAt`, null without an agent. */
  function compactAtOf(agentId: string | null): number | null {
    return agentId === null ? null : (store.agent(agentId)?.compactAt ?? null);
  }

  /**
   * The first outcome of a repeated submission, or a conflict when its payload differs. A
   * submission a Stop withdrew is refused, whatever its payload.
   */
  function repeatedSubmission(
    submission: Parameters<typeof submissionPayload>[0],
  ): ClientResult<"thread/start"> | undefined {
    if (store.withdrawn(submission.params.submissionId)) {
      throw new RequestError(
        "submission_withdrawn",
        "That message was stopped before the runner accepted it.",
      );
    }
    const receipt = store.receipt(submission.params.submissionId);
    if (receipt === undefined) return undefined;
    if (receipt.digest !== digestOf(submissionPayload(submission))) {
      throw new RequestError(
        "submission_conflict",
        "That submission ID was used for another message.",
      );
    }
    return { threadId: receipt.threadId, turnId: receipt.turnId };
  }

  /**
   * A new turn with the member's message. On a host a message longer than `MAX_BODY_LENGTH` is
   * saved as a file, which reaches the agent's computer with the attachments as the turn starts:
   * the item holds its preview, and `saved` the file to keep with the turn.
   */
  function newTurn(
    submissionId: string,
    modelId: string,
    text: string,
    attachments: AgentFile[] | undefined,
    agentId: string | null,
    now: number,
    alsoInChat = false,
    forwarded?: Forward["forwarded"],
  ): { turn: Turn; saved?: { file: AgentFile; data: Uint8Array } } {
    const kept = keptText(agentId, text, "message.txt");
    const { saved } = kept;
    const turn: Turn = {
      id: randomUUID(),
      submissionId,
      modelId,
      items: [
        {
          type: "userMessage",
          id: randomUUID(),
          text: kept.text,
          ...(attachments !== undefined && { attachments }),
          ...(saved !== undefined && { file: saved.file }),
          ...(alsoInChat && { alsoInChat: true }),
          ...(forwarded !== undefined && { forwarded }),
        },
      ],
      startedAt: now,
      status: "inProgress",
    };
    return { turn, ...(saved !== undefined && { saved }) };
  }

  /**
   * Stores a new turn's member message with its files, in the transaction that appends the turn:
   * the uploads it sends become the chat's, and a long message's file is kept and indexed whole.
   */
  function keepMessage(
    thread: Thread,
    turn: Turn,
    text: string,
    saved: { file: AgentFile; data: Uint8Array } | undefined,
    alsoToChat: boolean | undefined,
  ): void {
    const [message] = turn.items;
    if (thread.agentId === null || message?.type !== "userMessage") return;
    store.claimFiles(thread.id, message.attachments ?? []);
    if (saved !== undefined) {
      store.saveFile(thread.agentId, saved.file, saved.data, thread.id);
      store.indexText(thread.id, message.id, text);
    }
    if (alsoToChat) sharing.reply(thread, message, text, turn.startedAt);
  }

  /**
   * The message a new thread hangs on, checked: every thread on a host hangs on a message of its
   * agent's chat; a local runner's threads hang on none and send nothing to a chat.
   */
  function parentOf(
    agentId: string | null,
    { parent, alsoToChat }: ClientParams<"thread/start">,
  ): MessageRef | null {
    if (parent !== undefined) {
      requireForkPoint(agentId, parent);
      return parent;
    }
    if (host !== undefined)
      throw new RequestError(
        "invalid_params",
        "Start a thread from a message in the agent's chat, with Reply in thread.",
      );
    if (alsoToChat)
      throw new RequestError(
        "invalid_params",
        "Also send to chat is only for a reply in a thread on a chat message.",
      );
    return null;
  }

  /**
   * Checks a Start a thread: `chat` is the agent's chat, which takes no message on its own
   * here and no new thread while it is reset. Returns the place the thread hangs on: the new
   * message `itemId` in that chat.
   */
  function startIn(
    agentId: string | null,
    { chat, parent, alsoToChat }: ClientParams<"thread/start">,
    itemId: string,
  ): MessageRef {
    if (parent !== undefined || alsoToChat)
      throw new RequestError(
        "invalid_params",
        "A thread started with its own message hangs on no other message and goes to the chat once.",
      );
    if (chat === undefined || deleting.has(chat))
      throw new RequestError(
        "not_found",
        "The chat is being reset. Continue in the new chat once it opens.",
      );
    if (agentId === null || store.agent(agentId)?.chatId !== chat)
      throw new RequestError(
        "invalid_params",
        "Start a thread in the agent's own chat.",
      );
    return { threadId: chat, itemId };
  }

  /**
   * Start a thread: `message` goes to the chat as a turn of the chat's own that no model call
   * answers, marked as the thread's top (`startedThread`), and the thread, a fork on it, starts
   * with a turn of the thread's agent that answers it, holding no message of its own; so the
   * thread's line counts no reply until the agent's. Its files are the chat's, as any message's
   * there, and reach the agent's computer as the thread's turn starts. The chat's turn carries the
   * member's submission ID, as the thread's does, so an app that lost the answer finds the send
   * settled in the chat. Started while the chat's turn runs, the thread leaves that turn out. The
   * thread's title comes from the message, which deleting it clears.
   */
  function startThread(
    thread: Thread,
    turn: Turn,
    message: Extract<Item, { type: "userMessage" }>,
    text: string,
    saved: { file: AgentFile; data: Uint8Array } | undefined,
    options: StartOptions & { payload: string },
  ): ClientResult<"thread/start"> {
    const top = { ...message, startedThread: thread.id };
    const chat = requireThread(thread.parent?.threadId ?? "");
    return acceptTurn(
      thread,
      { ...turn, items: [] },
      {
        ...options,
        before: () => {
          sharing.toChat(chat.id, top, turn.startedAt, turn.submissionId);
          keepMessage(chat, { ...turn, items: [top] }, text, saved, undefined);
          store.saveFork(thread.id, chat.id, top.id, chat.activeTurnId);
          store.keepPlaceholder(thread.id, 0);
          store.textsFrom({ title: [top.id] });
        },
        files: messageFiles(top),
      },
    );
  }

  /**
   * Checks a Reply in thread: `parent` is a finished message of the agent's chat, or a Compact's
   * line (`isThreadParent`), that has no thread yet. One message has one thread,
   * as in Slack: the app opens the one it has.
   */
  function requireForkPoint(agentId: string | null, parent: MessageRef): void {
    // A chat being reset takes no new thread, whose records the reset would miss.
    if (deleting.has(parent.threadId))
      throw new RequestError(
        "not_found",
        "The chat is being reset. Continue in the new chat once it opens.",
      );
    if (agentId === null || store.agent(agentId)?.chatId !== parent.threadId)
      throw new RequestError(
        "invalid_params",
        "Start a thread from a message in the agent's chat, with Reply in thread.",
      );
    const message = parentItem(parent);
    if (message.open)
      throw new RequestError(
        "invalid_params",
        "That reply is still being written. Wait for it to finish, then start a thread.",
      );
    if (message.item.type === "userMessage" && message.item.deleted)
      throw new RequestError(
        "invalid_params",
        "That message was deleted. Start the thread from another message.",
      );
    if (store.threadOn(parent.threadId, parent.itemId) !== undefined)
      throw new RequestError(
        "invalid_params",
        "That message already has a thread. Open it to continue.",
      );
    if (message.item.type === "agentMessage" && message.item.routine?.threadId)
      throw new RequestError(
        "invalid_params",
        "That run already has its own thread. Open it from the message to continue.",
      );
  }

  /**
   * The item `parent` names in the chat, if a thread can hang on it: the same rule as the chat's
   * pages (`threadsOf`), so a compaction only as a Compact's line.
   */
  function parentItem(parent: MessageRef) {
    const message = store.message(parent.threadId, parent.itemId);
    const header = message && store.turnHeader(message.turnId)?.turn;
    if (message === undefined || header === undefined)
      throw new RequestError(
        "not_found",
        "That message could not be found. Choose another message to reply to.",
      );
    // A review's line hangs on its first change alone, so only a change reads the turn's changes.
    const items = isReviewChange(message.item)
      ? store.reviewChanges(message.turnId)
      : [];
    if (!isThreadParent(message.item, { ...header, items }))
      throw new RequestError(
        "invalid_params",
        "Start a thread from a message in the agent's chat, with Reply in thread.",
      );
    return message;
  }

  /**
   * Thread titles (src/titles.ts): on a host, each of the member's messages that joins a thread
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
    if (host === undefined || tried === undefined || tried >= TITLE_TRIES)
      return;
    store.keepPlaceholder(threadId, tried + 1);
    if (message.text.trim() === "") return;
    const parent = store.thread(threadId)?.parent;
    // The thread's first message, unless it is the message the thread hangs on.
    const repliedTo =
      tried === 0 && parent != null && parent.itemId !== message.id
        ? parentItem(parent).item
        : undefined;
    const asked = {
      language,
      message,
      repliedTo:
        repliedTo?.type === "userMessage" || repliedTo?.type === "agentMessage"
          ? repliedTo
          : undefined,
    };
    if (running.has(workKey("title", threadId)))
      waitingTitles.set(threadId, asked);
    else askTitle(threadId, asked);
  }

  function askTitle(
    threadId: string,
    { language, message, repliedTo }: TitleAsked,
  ): void {
    const thread = store.thread(threadId);
    const model = modelOf(thread?.modelId);
    if (thread === undefined || model === undefined) return;
    // A member's message read deletes; the agent's never does.
    const sources = [
      message.id,
      ...(repliedTo?.type === "userMessage" ? [repliedTo.id] : []),
    ];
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
    makeTitle({
      models,
      modelId: titleModelOf(model, models),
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
        if (
          next !== undefined &&
          !work.controller.signal.aborted &&
          closing === null
        )
          askTitle(threadId, next);
        sleepWhenIdle();
        ended.resolve();
      });
  }

  /** The project instructions a turn accepted now runs under. */
  function instructionsOf(projectId: string | null): string {
    return projectId === null ? "" : requireProject(projectId).instructions;
  }

  /**
   * The agent's memory and skills list, as a new chat's prefix and a review's instruction show them;
   * a chat's list keeps within `room` characters (`skillsBlock`), a review's lists every skill.
   */
  async function memoryAndSkills(
    computer: Computer,
    room?: number,
  ): Promise<string> {
    const [memory, skills] = await Promise.all([
      memoryBlock(computer),
      listSkills(computer),
    ]);
    return `${memory}\n\n${skillsBlock(skills, room)}`;
  }

  /**
   * A chat's prefix from current sources: the prompt texts loaded at start with the language part
   * `language` picks, the project instructions given, on a host the agent's memory and skills read
   * from its computer now, the list within `model`'s room, and the connector list of `catalogue`
   * (bridge.ts), and the date of `startedAt`; with the catalogue's fingerprint on a host.
   */
  async function prefixFrom(
    thread: Thread,
    projectInstructions: string,
    startedAt: number,
    model: ConfiguredModel,
    language: Language | null,
    catalogue: Catalogue | undefined,
  ): Promise<Rebuilt> {
    const { agentId } = thread;
    const onHost = host !== undefined && agentId !== null;
    const prefix = requestPrefix({
      base: baseText(language),
      prompts,
      projectInstructions,
      memoryAndSkills: onHost
        ? await memoryAndSkills(
            await host.computers.forAgent(agentId),
            skillsRoom(model),
          )
        : "",
      connectors: onHost ? (catalogue?.directory ?? "") : "",
      startedAt,
      locale,
    });
    return {
      prefix,
      ...(onHost &&
        catalogue !== undefined && { connectors: catalogue.fingerprint }),
    };
  }

  /**
   * The prefix's first system message for `language`: the base prompt as loaded at start, its
   * language part and on a host the computer text.
   */
  function baseText(language: Language | null): string {
    return systemText(prompts, language, host !== undefined);
  }

  /**
   * The language whose part the chat's prefix in use holds, the member's latest choice there, for
   * work no connection started; null, the agent's choice, when it holds none. It looks for the part
   * alone, so a prefix written before a release of the base prompt or computer text still reads.
   */
  function languageOf(threadId: string): Language | null {
    const base = (store.compaction(threadId)?.prefix ??
      store.prefix(threadId))?.[0]?.content;
    const fixed = Object.keys(prompts.language).filter(
      (key): key is Language => key !== "auto",
    );
    return (
      fixed.find((language) => base?.includes(prompts.language[language])) ??
      null
    );
  }

  /**
   * Makes the chat's prefix right for a turn on `model` in `language`: built from its first turn
   * at the chat's first request, and rebuilt when the prefix in use starts with another base text than
   * `baseText` gives now (another language part, or a base prompt or computer text changed since)
   * or was built for another model (`Store.prefixModel`), so the language and a new
   * base prompt reach open chats and the skills list keeps within the receiving model's room. A rebuild takes the inputs
   * the prefix in use was built from (the first turn's, or its compaction's) with the agent's
   * memory, skills and connector `catalogue` read now, and replaces that prefix, so the next
   * request misses the provider's cache once; the same choice on the same model leaves its bytes
   * as they are. On a host a prefix built before the connector bridge, which has no catalogue
   * fingerprint, is rebuilt too, as the turn's tools no longer hold the agent's MCP tools.
   */
  async function preparePrefix(
    thread: Thread,
    model: ConfiguredModel,
    language: Language | null,
    catalogue: Catalogue | undefined,
  ): Promise<void> {
    const stored = store.prefix(thread.id);
    const compaction = store.compaction(thread.id);
    const inUse = compaction?.prefix ?? stored;
    if (inUse !== undefined && prefixStays(thread, inUse, model, language))
      return;
    // Built from its compaction's inputs, or else its first turn's, which only a build reads.
    const source =
      compaction === undefined
        ? store.firstTurn(thread.id)
        : {
            projectInstructions: store.projectInstructionsOf(compaction.turnId),
            startedAt: compaction.at,
          };
    if (source === undefined) throw new Error(`no turns in ${thread.id}`);
    const { prefix, connectors } = await prefixFrom(
      thread,
      source.projectInstructions,
      source.startedAt,
      model,
      language,
      catalogue,
    );
    store.transaction(() =>
      stored === undefined
        ? store.savePrefix(thread.id, prefix, model.id, connectors)
        : store.replacePrefix(thread.id, prefix, model.id, connectors),
    );
  }

  /**
   * The request for the thread's chat as it is now, from its stored prefix, or its newest
   * compaction's (`preparePrefix` first), with what `model` returned for continuing it when the
   * request goes to that model in a turn. A running turn's (`through`) ends with that turn, so a
   * message a thread sends to the chat meanwhile joins from the chat's next turn on. It only
   * reads: a turn's notices are stored as it starts (`storeNotices`).
   */
  function requestOf(
    thread: Thread,
    model?: string,
    inheritedOnly = false,
    through?: string,
  ) {
    const prefix = store.prefix(thread.id);
    if (prefix === undefined) throw new Error(`no prefix for ${thread.id}`);
    // Only the turns from the compaction's cut on are sent, so only those are read.
    const compaction = store.compaction(thread.id);
    const from = compaction?.cut.turnId;
    const turns = withNotices(
      startedBy(thread, store.turnsInContext(thread.id, from, model, through)),
      leadOf(thread),
    );
    const builtAt = store.deletions;
    const request = assembleRequest(
      prefix,
      inheritedOnly ? turns.filter(({ inherited }) => inherited) : turns,
      store.toolResults(thread.id, from),
      store.claimedDeliveries(thread.id, from),
      (file) => {
        const stored = store.storedFile(file.id);
        if (stored === undefined) throw new Error(`no file ${file.id}`);
        return Buffer.from(stored.data).toString();
      },
      prompts,
      compaction,
      model === undefined
        ? undefined
        : store.continuations(thread.id, model, from),
    );
    return { ...request, builtAt };
  }

  /**
   * The turns with their notices: stored ones as first sent, and for a turn without (one not
   * started yet) rendered from this process's prompt texts.
   */
  function withNotices<T extends Omit<Turn, "items">>(
    turns: TurnInContext<T>[],
    lead: string | undefined,
  ) {
    return turns.map((context, index) => {
      const previous = turns[index - 1];
      // A thread's first turn of its own in the request starts with the thread's notice
      // (`leadOf`): after what it inherits, or after its own checkpoint.
      const forked =
        !context.inherited && (previous === undefined || previous.inherited);
      return {
        turn: context.turn,
        notices: context.notices ?? renderNotices(previous, context, prompts),
        ...(forked && lead !== undefined && { lead }),
        ...(context.connectors !== null && { connectors: context.connectors }),
        stored: context.notices !== null,
        inherited: context.inherited,
      };
    });
  }

  /**
   * A thread's notice before its first turn of its own, none for a chat: for a thread on a message
   * the one replying to it began, and for one started with its own message the one that
   * says so (`Prompts.fork`, `Prompts.forkStarted`). A thread on a background review's line is told
   * the changes the line names (`Prompts.forkReview`), which no message of the chat holds; a wake's
   * line is the deliveries the thread inherits last.
   */
  function leadOf(thread: Thread): string | undefined {
    const notice = store.notice(thread.id);
    if (notice !== undefined) return notice;
    if (thread.parent === null) return undefined;
    const { threadId, itemId } = thread.parent;
    const found = store.message(threadId, itemId);
    const top = found?.item;
    if (top?.type === "userMessage" && top.startedThread === thread.id)
      return prompts.forkStarted;
    if (found === undefined || !isReviewChange(found.item)) return prompts.fork;
    const changes = store.reviewChanges(found.turnId).filter(isReviewChange);
    return [prompts.fork, prompts.forkReview, ...changes.map(changeLine)].join(
      "\n",
    );
  }

  /**
   * The turns a thread reads, with the message that started it as the member's message to
   * answer: the chat's agent reads it as a record of the thread, but the thread is where it is
   * answered.
   */
  function startedBy(thread: Thread, turns: TurnInContext[]): TurnInContext[] {
    const started = (item: Item) =>
      item.type === "userMessage" && item.startedThread === thread.id;
    return turns.map((context) => {
      if (!context.inherited || !context.turn.items.some(started))
        return context;
      const items = context.turn.items.map((item) => {
        if (item.type !== "userMessage" || !started(item)) return item;
        const { startedThread: _, ...message } = item;
        return message;
      });
      return { ...context, turn: { ...context.turn, items } };
    });
  }

  /**
   * Stores the notices of the thread's turns that have none, the new turn's among them, as they
   * are rendered now, so no later request rewrites them. Runs as a turn starts, before its
   * first request.
   */
  function storeNotices(thread: Thread): void {
    const from = store.compaction(thread.id)?.cut.turnId;
    // Only the notices are stored, so no lead is needed.
    const sent = withNotices(
      store.turnHeadersInContext(thread.id, from),
      undefined,
    );
    // A fork's chat keeps its own: the thread stores only its turns' notices.
    store.transaction(() => {
      for (const { turn, notices, stored, inherited } of sent)
        if (!stored && !inherited) store.saveNotices(turn.id, notices);
    });
  }

  /**
   * Whether the prefix in use stays for a turn on `model` in `language` (`preparePrefix`): a fork's
   * first request keeps the prefix it inherits, so it repeats the chat's bytes, and any other
   * keeps one of the same base text and model; on a host only a prefix built with the connector
   * bridge, which has a catalogue fingerprint, stays.
   */
  function prefixStays(
    thread: Thread,
    inUse: SystemModelMessage[],
    model: ConfiguredModel,
    language: Language | null,
  ): boolean {
    if (
      host !== undefined &&
      thread.agentId !== null &&
      store.prefixConnectors(thread.id) === undefined
    )
      return false;
    if (forkedFirst(thread.id)) return true;
    return (
      inUse[0]?.content === baseText(language) &&
      store.prefixModel(thread.id) === model.id
    );
  }

  /**
   * Stores with the turn, at its start, the notice of a changed connector catalogue (bridge.ts):
   * the catalogue last shown to the model is the one of the latest connector notice its requests
   * send, or else of the prefix in use, a compaction's included, which stands for the notices of
   * the turns up to it, each known by its fingerprint; when `catalogue`'s differs, the notice holds
   * the whole list now. Its requests send it at the turn's start in the user's role.
   */
  function storeConnectors(
    thread: Thread,
    turnId: string,
    catalogue: Catalogue | undefined,
  ): void {
    if (catalogue === undefined) return;
    const compaction = store.compaction(thread.id);
    const shown =
      store.lastConnectorNotice(thread.id, compaction?.turnId) ??
      store.prefixConnectors(thread.id);
    if (shown === catalogue.fingerprint) return;
    store.transaction(() =>
      store.saveConnectorNotice(
        thread.id,
        turnId,
        connectorNotice(catalogue, shown),
        catalogue.fingerprint,
      ),
    );
  }

  /**
   * The threads a page of turns shows: those on its messages and Compacts' lines
   * (`isThreadParent`, the rule a thread's start checks), and those its messages came from.
   */
  function threadsOf(turns: Turn[]): Thread[] {
    const itemIds: string[] = [];
    const threadIds: string[] = [];
    for (const turn of turns)
      for (const item of turn.items) {
        if (!isThreadParent(item, turn)) continue;
        itemIds.push(item.id);
        if (
          (item.type === "userMessage" || item.type === "agentMessage") &&
          item.fromThread !== undefined
        )
          threadIds.push(item.fromThread.threadId);
      }
    return store.threadsOnMessages(itemIds, threadIds);
  }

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

  /** The threads are deleted and committed: clients hear it and their pauses are forgotten. */
  function threadsDeleted(threadIds: string[]): void {
    for (const id of threadIds) {
      pauses.forget(id);
      for (const connection of connections) connection.subscriptions.delete(id);
      notifyAll({ method: "thread/deleted", params: { threadId: id } });
    }
  }

  /** Whether the thread is a fork that has made no model call yet. */
  function forkedFirst(threadId: string): boolean {
    return (
      store.fork(threadId) !== undefined && store.usage(threadId) === undefined
    );
  }

  /**
   * The key a thread's requests reach the provider's cache by: its chat's ID for a thread on a
   * message, whose first request repeats the chat's bytes, else its own.
   */
  function cacheKeyOf(threadId: string): string {
    return store.fork(threadId)?.chatId ?? threadId;
  }

  /** A checkpoint's block on what was live, each skill used read from the agent's computer now. */
  async function checkpointState(threadId: string, model: ConfiguredModel) {
    const thread = store.thread(threadId);
    if (thread === undefined) throw new Error(`no thread ${threadId}`);
    const { agentId } = thread;
    const live = store.liveInChat(threadId).map(({ item }) => item);
    return stateForCheckpoint(
      live,
      store.undelivered(threadId),
      store.used(threadId),
      {
        skill: async (name) => {
          if (host === undefined || agentId === null) return null;
          try {
            const computer = await host.computers.forAgent(agentId);
            return Buffer.from(
              await computer.readFile(skillFile(name)),
            ).toString();
          } catch {
            // A skill removed since it was used is named without its text.
            return null;
          }
        },
        ratio: model.ratios.chat,
      },
    );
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
    // On a host the turn offers the host's tools, the same for every chat, and reaches the agent's
    // MCP servers through the connector bridge (bridge.ts), read once here for the prefix and the
    // notice of what changed; the servers that need it start connecting.
    if (host !== undefined && agentId !== null) mcp.connectIdle(agentId);
    const catalogue =
      host === undefined || agentId === null
        ? undefined
        : mcp.catalogue(agentId);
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
            // The prefix a compaction stores: the current memory, skills and connectors, the
            // project instructions the turn runs under, and today's date.
            rebuildPrefix: () =>
              prefixFrom(
                thread,
                store.projectInstructionsOf(turnId),
                clock.now(),
                model,
                language,
                agentId === null ? undefined : mcp.catalogue(agentId),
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
            ...(host !== undefined &&
              agentId !== null && {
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
                    remove: (routineId) =>
                      routines.removeOwned(agentId, routineId),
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
                    joined: (
                      message: Extract<Item, { type: "userMessage" }>,
                    ) => {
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
              }),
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
        if (closing === null) reviewIfDue(thread.id, turnId);
        pauses.count(thread.id);
        countMeter(thread.id);
        sleepWhenIdle();
        ended.resolve();
      });
  }

  /**
   * Accepts a turn its handler has checked, and starts it. One transaction holds `before` (the
   * handler's writes that come first, such as claiming deliveries), the thread with the turn active,
   * the turn, `after` (such as keeping the member's message), the project instructions the turn
   * runs under and, for a submission, its receipt. It waits on nothing, so a Stop by submission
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
    const agent =
      thread.agentId === null ? undefined : store.agent(thread.agentId);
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
      store.saveTurnContext(turn.id, instructionsOf(active.projectId));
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
          projectId: null,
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
      closing !== null ||
      thread.activeTurnId !== null ||
      thread.archived ||
      deleting.has(threadId) ||
      (thread.agentId !== null && deleting.has(thread.agentId))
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

  /**
   * A message sent while a turn ran is a follow-up, kept in the turn `turnId`: a steer
   * that turn applies at its next step or a queued message, `waiting`, or one Stop gives back,
   * `returned`. Its own turn runs on the thread's model, which must read it whole, and a steer is
   * read by the running turn's model too. The turn and the chat hold a bounded number of
   * them (`followUpsFull`). Its receipt names `turnId`.
   */
  function acceptFollowUp(
    current: Thread,
    turnId: string,
    params: ClientParams<"turn/start">,
    language: Language | null,
    kept: Pick<FollowUpItem, "mode" | "status">,
    { forward, attachments, characters }: Sent,
  ): ClientResult<"turn/start"> {
    const model = requireModel(current.modelId);
    const running = store.turnHeader(turnId)?.turn.modelId;
    const steers = kept.mode === "steer" && kept.status === "waiting";
    for (const reader of [
      model,
      ...models.list.filter(({ id }) => steers && id === running),
    ])
      requireFits(characters, reader, "That message");
    if (current.agentId !== null) requireAgent(current.agentId);
    const { text, saved } = keptText(
      current.agentId,
      params.text,
      "message.txt",
    );
    const item: FollowUpItem = {
      type: "followUp",
      id: randomUUID(),
      submissionId: params.submissionId,
      ...kept,
      language,
      text,
      ...(attachments !== undefined && { attachments }),
      ...(saved !== undefined && { file: saved.file }),
      ...(params.alsoToChat && { alsoToChat: true }),
      ...(forward !== undefined && { forwarded: forward.forwarded }),
    };
    requireRoom(current.id, turnId, characters);
    store.transaction(() => {
      // A new message of the member's settles what was offered back to them, unless Stop already
      // gives it back too.
      if (kept.status !== "returned")
        dismissReturned(store, current.id, params.returnedId);
      keepCopies(current.agentId, forward);
      store.appendComplete(current.id, turnId, item);
      if (current.agentId !== null) {
        store.claimFiles(current.id, attachments ?? []);
        if (saved !== undefined)
          store.saveFile(current.agentId, saved.file, saved.data, current.id);
      }
      store.saveReceipt(params.submissionId, {
        digest: digestOf(submissionPayload({ method: "turn/start", params })),
        threadId: current.id,
        turnId,
      });
    });
    return { threadId: current.id, turnId };
  }

  /**
   * Refuses a follow-up of `characters` the turn `turnId` or the thread has no room for
   * (`followUpsFull`); one `moving` is live already.
   */
  function requireRoom(
    threadId: string,
    turnId: string,
    characters: number,
    moving = false,
  ): void {
    const full = followUpsFull(store, threadId, turnId, characters, moving);
    if (full !== null) throw new RequestError("follow_ups_full", full);
  }

  /**
   * A thread that can take a turn without a message now, Compact's or an empty Send's: not
   * archived, with no turn running, on a model that can take it.
   */
  function requireIdle(threadId: string): {
    current: Thread;
    model: ConfiguredModel;
  } {
    const current = requireThread(threadId);
    if (current.archived)
      throw new RequestError("thread_archived", "The thread is archived.");
    if (current.activeTurnId !== null)
      throw new RequestError("thread_busy", "The thread is still answering.");
    const model = requireModel(current.modelId);
    if (current.agentId !== null) requireAgent(current.agentId);
    return { current, model };
  }

  /** The thread's follow-up with that ID. */
  function requireFollowUp(threadId: string, itemId: string): Waiting {
    const thread = requireThread(threadId);
    const found = store.item(thread.id, itemId);
    if (found?.item.type !== "followUp")
      throw new RequestError(
        "not_found",
        "No follow-up with that ID in the thread.",
      );
    return { turnId: found.turnId, item: found.item };
  }

  /**
   * The thread's follow-up with that ID, for the member to steer, withdraw or edit, when its status
   * is one of `statuses`.
   */
  function requireWaiting(
    threadId: string,
    itemId: string,
    statuses: FollowUpItem["status"][] = ["waiting"],
  ): Waiting {
    const found = requireFollowUp(threadId, itemId);
    if (!statuses.includes(found.item.status))
      throw new RequestError(
        "not_waiting",
        "That message was already sent, withdrawn or returned.",
      );
    return found;
  }

  /**
   * Where a message sent to a thread goes when it is not a new turn's: sent while the
   * turn `params.turnId` ran, as the member saw it, it is that turn's follow-up while it runs, and
   * goes back to the member when Stop ended it; otherwise, while a turn runs that the member did not
   * see, it waits for its own turn after it. Null when it starts a turn now.
   */
  function followUpOf(
    current: Thread,
    params: ClientParams<"turn/start">,
  ): { turnId: string; kept: Pick<FollowUpItem, "mode" | "status"> } | null {
    const mode = params.queue === true ? "queue" : "steer";
    if (params.turnId !== undefined) {
      const seen = seenTurn(current, params.turnId);
      if (seen !== "ended")
        return { turnId: params.turnId, kept: { mode, status: seen } };
    }
    return current.activeTurnId === null
      ? null
      : {
          turnId: current.activeTurnId,
          kept: { mode: "queue", status: "waiting" },
        };
  }

  /**
   * The turn a member sent a message during, as the thread has it now: still running (`waiting`),
   * stopped by the member (`returned`), or otherwise `ended`.
   */
  function seenTurn(
    current: Thread,
    turnId: string,
  ): "waiting" | "returned" | "ended" {
    const seen = store.turnHeader(turnId);
    if (seen?.threadId !== current.id)
      throw new RequestError(
        "not_found",
        "No turn with that ID in the thread.",
      );
    if (current.activeTurnId === turnId) return "waiting";
    // Stop's outcome, `interrupted` by the member, is the only turn with this reason.
    return "reason" in seen.turn && seen.turn.reason === "user_cancelled"
      ? "returned"
      : "ended";
  }

  /** The thread's open card with that ID, for the member to answer or close. */
  function requireOpenCard(thread: Thread, requestId: string) {
    const card = store.requestItem(thread.id, requestId);
    if (card === undefined)
      throw new RequestError(
        "not_found",
        "No request with that ID in the thread.",
      );
    if (thread.agentId !== null) requireAgent(thread.agentId);
    if (thread.archived)
      throw new RequestError("thread_archived", "The thread is archived.");
    if (card.item.status !== "open")
      throw new RequestError(
        "request_closed",
        "The request was already answered or closed.",
      );
    return card;
  }

  /**
   * The models that may read an answer given now: the running turn's, which claims it at its next
   * step, and the thread's, on which a turn it wakes runs; the answer must fit each.
   */
  function readersOf(thread: Thread): ConfiguredModel[] {
    const running =
      thread.activeTurnId === null
        ? undefined
        : store.turnHeader(thread.activeTurnId)?.turn.modelId;
    return [
      requireModel(thread.modelId),
      ...models.list.filter(({ id }) => id === running),
    ];
  }

  /**
   * Writes a long answer's file into the agent's computer, then lets a turn claim its delivery,
   * which names the file. A held delivery that is no card's, a task's notice, goes as it is.
   */
  async function releaseAnswer(
    threadId: string,
    cardId: string,
  ): Promise<void> {
    const card = store.requestItem(threadId, cardId)?.item;
    const text = card === undefined ? undefined : await answerFile(card);
    if (closing !== null || store.thread(threadId) === undefined) return;
    store.transaction(() => store.releaseDelivery(threadId, cardId, text));
    wake(threadId);
  }

  /**
   * Writes a long answer's file into the agent's computer. When it cannot be written, returns the
   * delivery's text without the line naming it: the model reads the answer whole in it anyway.
   */
  async function answerFile(card: RequestItem): Promise<string | undefined> {
    const file = card.answer?.type === "text" ? card.answer.file : undefined;
    const stored = file === undefined ? undefined : store.storedFile(file.id);
    try {
      if (stored === undefined)
        throw new Error(`no file for answer ${card.id}`);
      await (await computerOf(stored.agentId)).writeFile(
        stored.file.path,
        stored.data,
      );
      return undefined;
    } catch (error) {
      console.error(`answer file not written for ${card.id}:`, error);
      return stored === undefined
        ? undefined
        : deliveryText(
            card,
            { type: "text", text: Buffer.from(stored.data).toString() },
            undefined,
          );
    }
  }

  /** A stop the computer could not confirm, as the member's method fails. */
  function notStopped(): never {
    throw new RequestError(
      "internal_error",
      "The background task could not be stopped; try again.",
    );
  }

  /** The member settled cards of the thread: an idle agent wakes. */
  function cardsSettled(thread: Thread): void {
    wake(thread.id);
  }

  /**
   * Starts a background review of an agent's chat after a turn that ended with a reply, once one
   * is due (review.ts). Its lines go into that turn; a failed review shows nothing. It offers the
   * tools every turn offers, so its request matches the chat's.
   */
  function reviewIfDue(threadId: string, turnId: string): void {
    const thread = store.thread(threadId);
    const turn = store.turnHeader(turnId)?.turn;
    const agentId = thread?.agentId;
    if (
      host === undefined ||
      agentId == null ||
      turn?.status !== "completed" ||
      thread?.activeTurnId !== null ||
      running.has(workKey("review", threadId)) ||
      !models.ready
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
      const request = requestOf(thread);
      const changes = await runReview({
        model: patient(
          models.languageModel(turn.modelId, cacheKeyOf(threadId)),
          {
            retries: RETRIES,
            clock,
            // A message deleted since the review read the chat ends the review unsent.
            fresh: () => request.builtAt === store.deletions,
          },
        ),
        entry: model,
        chatId: threadId,
        toolCharacters: store.usage(threadId)?.tools ?? 0,
        request,
        baseline: store.usage(threadId)?.baseline ?? undefined,
        tools: hostTools,
        instruction: [
          prompts.review,
          await memoryAndSkills(computer),
          await skillFilesBlock(computer),
        ]
          .filter((part) => part !== "")
          .join("\n\n"),
        agentId,
        computer,
        signal: review.controller.signal,
      });
      if (changes !== null && changes.length > 0)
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

  // ---- The protocol's methods ----

  // Only the methods of agents, memory and skills wait, on the agent's computer, as does an answer
  // long enough to be saved as a file there, and the MCP methods that connect to a server; every
  // other method is answered in one step.
  const handlers: {
    [M in ClientMethod]: (
      params: ClientParams<M>,
      connection: Connection,
    ) => ClientResult<M> | Promise<ClientResult<M>>;
  } = {
    "runner/status": () => ({
      protocolVersion: PROTOCOL_VERSION,
      runnerVersion: packageJson.version,
      runnerId,
      processId,
      modelReady: models.ready,
      mode,
    }),

    "runner/setLanguage": (params, connection) => {
      connection.language = params.language;
      return {};
    },

    "model/list": () => ({
      models: listedModels(models.list),
      defaultModelId: models.defaultModelId,
    }),

    "model/setShown": ({ modelIds, shown }) => {
      const named = new Set(modelIds);
      const listed = models.list.filter((model) => named.has(model.id));
      if (listed.length < named.size)
        throw new RequestError(
          "model_unavailable",
          "That model is not on this runner.",
        );
      store.saveShownModels([...named], shown);
      const changed = listedModels(listed);
      notifyAll({ method: "model/updated", params: { models: changed } });
      return { models: changed };
    },

    "project/list": () => ({ projects: store.projects() }),

    "project/create": (params) => {
      for (const folder of params.folders) {
        if (!isAbsolute(folder))
          throw new RequestError(
            "invalid_params",
            "Project folders must be absolute paths.",
          );
        if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
          throw new RequestError(
            "not_found",
            `The folder ${folder} does not exist.`,
          );
        }
      }
      const project: Project = {
        id: randomUUID(),
        ...params,
        createdAt: clock.now(),
      };
      store.transaction(() => store.saveProject(project));
      notifyAll({ method: "project/updated", params: { project } });
      return { project };
    },

    // New instructions reach the project's chats at their next turn, appended there (prompt.ts).
    "project/update": ({ projectId, ...changes }) => {
      const current = requireProject(projectId);
      const project: Project = { ...current, ...changes };
      if (JSON.stringify(project) !== JSON.stringify(current)) {
        store.transaction(() => store.saveProject(project));
        notifyAll({ method: "project/updated", params: { project } });
      }
      return { project };
    },

    "thread/list": (params) => ({ threads: store.threads(params.archived) }),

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
    "thread/headers": ({ threadIds }) => ({
      threads: threadIds.flatMap((threadId) => store.thread(threadId) ?? []),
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

    // The app asks the member to confirm first. On a host the copies the runner made in the
    // agent's computer go first, so a failed removal leaves the chat as it was.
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
      await stopAndSettle(
        [threadId],
        [threadId],
        "The chat's files could not be removed from the agent's computer.",
        async () => {
          if (host !== undefined && thread.agentId !== null)
            await removeCopies(
              await host.computers.forAgent(thread.agentId),
              store.threadFiles(threadId),
              store.logs(threadId).map(({ itemId }) => logPath(itemId)),
            );
        },
      );
      store.transaction(() => store.deleteThread(threadId));
      threadsDeleted([threadId]);
      notifyActivity();
      return {};
    },

    "thread/start": (params, connection) => {
      const repeat = repeatedSubmission({ method: "thread/start", params });
      if (repeat !== undefined) return repeat;
      if (params.projectId !== null) requireProject(params.projectId);
      const agentId = params.agentId ?? null;
      if ((host !== undefined) !== (agentId !== null)) {
        throw new RequestError(
          "invalid_params",
          host === undefined
            ? "This runner has no agents."
            : "A chat on the host belongs to an agent.",
        );
      }
      const model = newThreadModel(agentId, params.modelId);
      const modelId = model.id;
      requireFits(params.text.length, model, "That message");
      const attachments = attachmentsOf(agentId, params.attachments);
      const now = clock.now();
      const { turn, saved } = newTurn(
        params.submissionId,
        modelId,
        params.text,
        attachments,
        agentId,
        now,
        params.alsoToChat,
      );
      const [message] = turn.items;
      const parent =
        params.chat === undefined
          ? parentOf(agentId, params)
          : startIn(agentId, params, String(message?.id));
      const thread = newThread(
        {
          id: randomUUID(),
          title: titleOf(params.text),
          projectId: params.projectId,
          agentId,
          modelId,
          archived: false,
          parent,
        },
        now,
      );
      if (params.chat !== undefined && message?.type === "userMessage") {
        const started = startThread(thread, turn, message, params.text, saved, {
          payload: submissionPayload({ method: "thread/start", params }),
          model,
          language: connection.language,
        });
        nameThread(thread.id, message, connection.language);
        return started;
      }
      const accepted = acceptTurn(thread, turn, {
        payload: submissionPayload({ method: "thread/start", params }),
        // The fork's records first, so the thread is a fork from its first event on.
        before: () => {
          if (parent === null) return;
          store.saveFork(thread.id, parent.threadId, parent.itemId);
          // Its first line is a placeholder until a title is made.
          store.keepPlaceholder(thread.id, 0);
        },
        after: () =>
          keepMessage(thread, turn, params.text, saved, params.alsoToChat),
        files: turnFiles(turn),
        model,
        language: connection.language,
      });
      return accepted;
    },

    "turn/start": (params, connection) => {
      // Before the receipt: a payload names one of the two, so a repeat with both is no repeat.
      if (params.forward !== undefined && params.forwardAgain !== undefined)
        throw new RequestError(
          "invalid_params",
          "A message forwards a message or sends a forward again, not both.",
        );
      const repeat = repeatedSubmission({ method: "turn/start", params });
      if (repeat !== undefined) return repeat;
      const thread = requireThread(params.threadId);
      if (thread.archived)
        throw new RequestError("thread_archived", "The thread is archived.");
      if (params.alsoToChat && thread.parent === null)
        throw new RequestError(
          "invalid_params",
          "Also send to chat is only for a reply in a thread on a chat message.",
        );
      const sent = sentIn(thread, params);
      const { forward, attachments, characters } = sent;
      const followUp = followUpOf(thread, params);
      if (followUp !== null)
        return acceptFollowUp(
          thread,
          followUp.turnId,
          params,
          connection.language,
          followUp.kept,
          sent,
        );
      const model = requireModel(thread.modelId);
      requireFits(characters, model, "That message");
      if (thread.agentId !== null) requireAgent(thread.agentId);
      const now = clock.now();
      const { turn, saved } = newTurn(
        params.submissionId,
        model.id,
        params.text,
        attachments,
        thread.agentId,
        now,
        params.alsoToChat,
        forward?.forwarded,
      );
      const accepted = acceptTurn(thread, turn, {
        payload: submissionPayload({ method: "turn/start", params }),
        // Open cards stay open; deliveries still waiting go in before the message, as many
        // as fit beside it in the step allowance.
        before: () => {
          // A new message of the member's settles what was offered back to them.
          dismissReturned(store, thread.id, params.returnedId);
          claimDeliveries(store, thread.id, turn.id, {
            atStart: true,
            room: stepAllowance(model) - characters,
            first: false,
          });
          keepCopies(thread.agentId, forward);
        },
        after: () =>
          keepMessage(thread, turn, params.text, saved, params.alsoToChat),
        files: turnFiles(turn),
        model,
        language: connection.language,
      });
      return accepted;
    },

    // Send now: a queued message becomes a steer of the turn the member saw, while it still runs,
    // which reads it next: in place when it was sent during that turn, else moved into it,
    // which the turn's bound counts once more. A turn that ended leaves it where it is, the next to
    // start.
    "followUp/steer": ({ threadId, itemId, turnId }) => {
      const waiting = requireWaiting(threadId, itemId);
      const thread = requireThread(threadId);
      if (waiting.item.mode !== "queue" || thread.activeTurnId !== turnId)
        return {};
      const characters = charactersOf(store, waiting.item);
      const running = store.turnHeader(turnId)?.turn.modelId;
      const reader = modelOf(running);
      if (reader !== undefined) requireFits(characters, reader, "That message");
      const steer: FollowUpItem = { ...waiting.item, mode: "steer" };
      if (waiting.turnId === turnId) {
        store.transaction(() =>
          store.append(threadId, {
            type: "item/updated",
            turnId,
            item: steer,
          }),
        );
        return {};
      }
      requireRoom(threadId, turnId, characters, true);
      const moved = { ...steer, id: randomUUID() };
      store.transaction(() => {
        settleFollowUp(store, threadId, waiting, "sent", moved.id);
        store.appendComplete(threadId, turnId, moved);
      });
      return {};
    },

    // Withdraw and Remove: of a waiting message, or of one offered back.
    "followUp/withdraw": ({ threadId, itemId }) => {
      const found = requireWaiting(threadId, itemId, ["waiting", "returned"]);
      store.transaction(() =>
        settleFollowUp(store, threadId, found, "withdrawn"),
      );
      return {};
    },

    // Edit: the message is not sent, and is offered back for the app to copy into its input field;
    // asked again after a lost answer, it is already so.
    "followUp/return": ({ threadId, itemId }) => {
      const found = requireWaiting(threadId, itemId, ["waiting", "returned"]);
      if (found.item.status === "waiting")
        store.transaction(() =>
          settleFollowUp(store, threadId, found, "returned"),
        );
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
      if (host !== undefined && thread.agentId !== null)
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
          checkThreadChanges(before, changes);
          if (unread && !before.hasReply) throw noReply();
        });
        const current = requireThread(threadId);
        const thread = withModel(
          { ...current, ...changes, modelId: current.modelId },
          changes.modelId ?? current.modelId,
        );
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
      return agents.archivingInTurn(
        requireThread(threadId).agentId ?? threadId,
        update,
      );
    },

    // A turn of its own, without a user message, that compacts the chat whatever the meter shows.
    // An open request stays open: the agent still waits for its answer.
    "thread/compact": ({ threadId }, connection) => {
      const { current, model } = requireIdle(threadId);
      // A summary keeps the member's latest message or answer whole, so after a switch to a model
      // that reads less at once the runner says so instead of cutting it.
      const latest =
        store.prefix(threadId) === undefined ? null : requestOf(current).latest;
      if (latest !== null)
        requireFits(
          latest.text.length,
          model,
          "The chat's latest message or answer",
        );
      const now = clock.now();
      const turn: Turn = {
        id: randomUUID(),
        submissionId: randomUUID(),
        modelId: current.modelId,
        items: [],
        startedAt: now,
        status: "inProgress",
        compact: true,
      };
      return acceptTurn(current, turn, {
        compact: true,
        model,
        language: connection.language,
      });
    },

    // An empty Send, as Codex's: a turn without a message in which the agent goes on from where the
    // thread stands, whether its last reply ended or the member stopped it; the prompt's notice
    // says which (`startNotice` in src/prompt.ts).
    "turn/resume": ({ threadId }, connection) => {
      const { current, model } = requireIdle(threadId);
      // Which notice it gets is kept with the turn, so a later compaction cannot change it.
      const latest = store.latestTurnId(threadId);
      const before =
        latest === undefined ? undefined : store.turnHeader(latest)?.turn;
      const stopped =
        before?.status === "interrupted" &&
        "reason" in before &&
        before.reason === "user_cancelled" &&
        before.compact !== true;
      const turn: Turn = {
        id: randomUUID(),
        submissionId: randomUUID(),
        modelId: current.modelId,
        items: [],
        startedAt: clock.now(),
        status: "inProgress",
        resumed: stopped ? "stopped" : "continued",
      };
      return acceptTurn(current, turn, {
        model,
        language: connection.language,
      });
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

    // The answer reaches the agent as a user message naming its card: in the running turn
    // after its current tool calls, or in a turn it wakes the agent in.
    "request/answer": async (params, connection) => {
      const current = requireThread(params.threadId);
      const card = requireOpenCard(current, params.requestId);
      const problem = answerProblem(
        card.item.request,
        params.answer,
        serverIdsOf(current.agentId),
      );
      if (problem !== null)
        throw new RequestError(problem.code, problem.message);
      for (const reader of readersOf(current))
        requireFits(
          answerLength(card.item, params.answer),
          reader,
          "That answer",
        );
      const { answer, saved } = keptAnswer(current.agentId, params.answer);
      // The first answer settles the card before anything waits, so a later one is refused and
      // writes nothing; a long answer's file reaches the computer after, and then its delivery.
      store.transaction(() => {
        if (saved !== undefined)
          store.saveFile(saved.agentId, saved.file, saved.data, current.id);
        settleCard(
          store,
          current.id,
          card,
          { status: "answered", given: params.answer, kept: answer },
          connection.language,
        );
      });
      cardsSettled(current);
      if (saved !== undefined) await releaseAnswer(current.id, card.item.id);
      return {};
    },

    // A skip: the agent is told the member closed the card without answering.
    "request/close": ({ threadId, requestId }, connection) => {
      const thread = requireThread(threadId);
      const card = requireOpenCard(thread, requestId);
      store.transaction(() =>
        settleCard(
          store,
          threadId,
          card,
          { status: "closed" },
          connection.language,
        ),
      );
      cardsSettled(thread);
      return {};
    },

    // The open cards of the threads Close all lists, which it reads before it asks; a
    // thread deleted meanwhile has none.
    "request/list": ({ threadIds, after }) => {
      for (const threadId of threadIds) {
        const agentId = store.thread(threadId)?.agentId;
        if (agentId != null) requireAgent(agentId);
      }
      return store.openRequestsIn(threadIds, after ?? 0, MAX_REQUEST_PAGE);
    },

    // Close all closes the cards the member was shown that are still open, never one asked since,
    // and no running work; a thread deleted meanwhile is passed over.
    "request/closeAll": ({ requests }, connection) => {
      const threads = new Map<string, Thread>();
      for (const { threadId } of requests) {
        const thread = store.thread(threadId);
        if (thread === undefined || threads.has(threadId)) continue;
        if (thread.agentId !== null) requireAgent(thread.agentId);
        if (thread.archived)
          throw new RequestError("thread_archived", "The thread is archived.");
        threads.set(threadId, thread);
      }
      store.transaction(() => {
        for (const { threadId, requestId } of requests) {
          const card = threads.has(threadId)
            ? store.requestItem(threadId, requestId)
            : undefined;
          if (card?.item.status === "open")
            settleCard(
              store,
              threadId,
              card,
              { status: "closed" },
              connection.language,
            );
        }
      });
      for (const thread of threads.values()) cardsSettled(thread);
      return {};
    },

    // The member stops one background task; the agent is told so.
    "task/stop": async ({ threadId, taskId }) => {
      const thread = requireThread(threadId);
      if (store.item(threadId, taskId)?.item.type !== "task")
        throw new RequestError(
          "not_found",
          "No background task with that ID in the thread.",
        );
      if (thread.agentId !== null) requireAgent(thread.agentId);
      await tasks.stop(threadId, taskId).catch(notStopped);
      return {};
    },

    // Stop all stops the chat's running background tasks, not its turn or its cards.
    "task/stopAll": async ({ threadId }) => {
      const thread = requireThread(threadId);
      if (thread.agentId !== null) requireAgent(thread.agentId);
      await tasks.stopAll(threadId, "user").catch(notStopped);
      return {};
    },

    "task/list": ({ threadId, after }) => {
      requireThread(threadId);
      return store.tasksInChat(threadId, MAX_LISTED_TASKS, after);
    },

    // A command's log, read inside its computer: at most its first and last `OUTPUT_READ` bytes, so
    // a log of up to 100 MiB costs no more than a short one.
    "task/output": async ({ threadId, taskId }) => {
      const thread = requireThread(threadId);
      const task = store.item(threadId, taskId)?.item;
      if (task?.type !== "task" || task.log === null || thread.agentId === null)
        throw new RequestError(
          "not_found",
          "No output is available for that background work.",
        );
      const computer = await computerOf(thread.agentId);
      const head = await computer.readPart(task.log, OUTPUT_READ).catch(() => {
        throw new RequestError(
          "not_found",
          "The output of that background work could not be read.",
        );
      });
      const start = Buffer.from(head.data).toString();
      if (head.size <= OUTPUT_READ)
        return {
          output: start.length <= MAX_BODY_LENGTH ? start : bodyPreview(start),
        };
      const tail = await computer.readPart(task.log, OUTPUT_READ, {
        line: 1,
        skip: head.size - OUTPUT_READ,
      });
      const end = Buffer.from(tail.data).toString();
      return {
        output: `${start.slice(0, PREVIEW_CHARACTERS)}\n\n[… ${head.size} bytes in all, the middle left out …]\n\n${end.slice(-PREVIEW_CHARACTERS)}`,
      };
    },

    "memory/read": async ({ agentId }) => ({
      text: (await readMemory(await computerOf(agentId))).slice(
        0,
        MAX_TEXT_LENGTH,
      ),
    }),

    "memory/write": async ({ agentId, text }) => {
      requireAgent(agentId);
      const computer = await computerOf(agentId);
      await oneAtATime(agentId, () => writeMemory(computer, text));
      return {};
    },

    "skill/list": async ({ agentId }) => ({
      skills: await listSkills(await computerOf(agentId)),
    }),

    "skill/add": async ({ agentId, data }) => {
      requireAgent(agentId);
      const computer = await computerOf(agentId);
      try {
        const added = await addSkill(computer, Buffer.from(data, "base64"));
        return { skill: added.skill };
      } catch (error) {
        if (error instanceof InvalidSkill)
          throw new RequestError("invalid_params", error.message);
        throw error;
      }
    },

    "skill/remove": async ({ agentId, name }) => {
      requireAgent(agentId);
      if (!(await removeSkill(await computerOf(agentId), name)))
        throw new RequestError("not_found", "No skill with that name.");
      return {};
    },

    // The agent's MCP servers (mcp.ts). Listing still answers while the agent is being deleted.
    "mcpServer/list": ({ agentId }) => {
      if (store.agent(agentId) === undefined)
        throw new RequestError("not_found", "No agent with that ID.");
      return { servers: mcp.list(agentId) };
    },
    "mcpServer/add": async (params) => {
      requireAgent(params.agentId);
      return { server: await mcp.add(params) };
    },
    "mcpServer/remove": async ({ serverId }) => {
      requireAgent(mcp.agentOf(serverId));
      await mcp.remove(serverId);
      return {};
    },
    "mcpServer/setTool": ({ serverId, tool, enabled }) => {
      requireAgent(mcp.agentOf(serverId));
      return { server: mcp.setTool(serverId, tool, enabled) };
    },
    "mcpServer/signIn": async ({ serverId, redirectUri }) => {
      requireAgent(mcp.agentOf(serverId));
      return {
        authorizationUrl: await mcp.signIn(serverId, redirectUri),
      };
    },
    "mcpServer/signInCallback": async (params) => {
      requireAgent(mcp.agentOf(params.serverId));
      return { server: await mcp.signInCallback(params) };
    },

    "agent/list": () => ({ agents: store.agents() }),

    // The Activity tab: its rows by page, and read as the member opens their threads.
    "activity/list": ({ before, limit }) => {
      const page = store.activities(before ?? null, limit + 1);
      const activities = page.slice(0, limit);
      return {
        activities,
        next: page.length > limit ? (activities.at(-1)?.id ?? null) : null,
        unread: store.unreadActivity(),
      };
    },
    "activity/read": (read) => {
      const changed = store.transaction(() => store.readActivity(read));
      const unread = store.unreadActivity();
      if (changed)
        notifyAll({ method: "activity/updated", params: { unread, read } });
      return { unread };
    },

    "agent/create": async ({ name, color, modelId }) => {
      // The model it gets, the default included, must be one an agent can be given now; with
      // none, the default is refused with the reason.
      const effective =
        modelId ??
        newAgentModel() ??
        models.defaultModelId ??
        models.list[0]?.id;
      if (effective !== undefined) requireAssignable(effective);
      return {
        agent: await agents.createAgent({
          name: agents.agentName(name),
          ...(color !== undefined && { color }),
          ...(effective !== undefined && { modelId: effective }),
        }),
      };
    },

    // Archiving archives the agent's threads, which stops their background tasks, so it waits
    // for a restart's recovery of them (`stopAll`), as archiving a thread does. `primary` moves the
    // primary agent to this one from the one before it (`takePrimary`).
    "agent/update": async ({ agentId, name, ...change }) => {
      const agent = requireAgent(agentId);
      // Reading or marking unread touches this agent alone, as `agent/open` does, so the app's
      // read of a reply it showed does not settle every agent's primary flag.
      if (
        name === undefined &&
        Object.keys(change).every((key) => key === "unread")
      )
        return { agent: agents.updateAgent(agentId, change) };
      if (change.modelId !== undefined && change.modelId !== agent.modelId) {
        if (agent.archived && change.archived !== false)
          throw new RequestError(
            "thread_archived",
            "The agent is archived. Restore the agent first, then change its model.",
          );
        requireAssignable(change.modelId);
        requireAnswersFit(agentId, change.modelId);
      }
      const update = async () => {
        await agents.saveAgent(agentId, {
          ...change,
          ...(name !== undefined && { name: agents.agentName(name) }),
        });
        return { agent: requireAgent(agentId) };
      };
      return change.archived === undefined
        ? update()
        : agents.archivingInTurn(agentId, update);
    },

    "agent/open": ({ agentId }) => ({
      agent: agents.updateAgent(agentId, { unread: false, failed: false }),
    }),

    // The member opened a thread on a message, also again while it shows: its failure is seen.
    "thread/open": ({ threadId }) => {
      const thread = requireThread(threadId);
      if (thread.agentId !== null) requireAgent(thread.agentId);
      if (thread.failed) agents.saveThread({ ...thread, failed: false });
      return {};
    },

    "agent/resetChat": ({ agentId }) => agents.resetChat(agentId),

    // Routines: the agent makes and changes them in chat; the member lists them,
    // pauses, tests and deletes them in the agent's details.
    "routine/list": ({ agentId }) => {
      requireAgent(agentId);
      return { routines: routines.list(agentId) };
    },
    "routine/runs": ({ routineId }) => ({ runs: routines.runs(routineId) }),
    "routine/update": ({ routineId, paused }) => ({
      routine: routines.pause(routineId, paused),
    }),
    "routine/run": ({ routineId, missedRunId }) => ({
      run: routines.runNow(routineId, missedRunId),
    }),
    "routine/delete": ({ routineId }) => {
      routines.remove(routineId);
      return {};
    },

    "agent/delete": ({ agentId }) => agents.deleteAgent(agentId),

    "file/upload": ({ agentId, name, mediaType, data }) => {
      requireAgent(agentId);
      if (name === "." || name === ".." || /[/\\\p{Cc}]/u.test(name))
        throw new RequestError("invalid_params", "That is not a file name.");
      const bytes = Buffer.from(data, "base64");
      if (bytes.length > MAX_FILE_BYTES)
        throw new RequestError(
          "invalid_params",
          "The file is larger than 10 MB.",
        );
      const file = attachmentFile(
        name,
        bytes.length,
        mediaType || mediaTypeOf(name),
      );
      store.transaction(() => store.saveFile(agentId, file, bytes, null));
      return { file };
    },

    "file/read": ({ fileId }) => {
      const stored = store.storedFile(fileId);
      if (stored === undefined)
        throw new RequestError("not_found", "No file with that ID.");
      return {
        file: stored.file,
        data: Buffer.from(stored.data).toString("base64"),
      };
    },
  };

  /**
   * Sends the events after `replayFrom`, if given, then the reconnect baseline; then the live
   * events and deltas: no gap and no repeat at the handoff. A snapshot holds the baseline's text
   * already.
   */
  function subscribe(
    connection: Connection,
    threadId: string,
    replayFrom: number | null,
  ): void {
    if (replayFrom !== null) {
      for (const params of store.eventsAfter(threadId, replayFrom)) {
        send(connection, { jsonrpc: "2.0", method: "thread/event", params });
      }
      sendBaseline(connection, threadId);
    }
    connection.subscriptions.add(threadId);
    // Counted after the answer and its replay, and heard as any later event.
    if (store.thread(threadId)?.context === undefined) countMeter(threadId);
  }

  /**
   * The text streamed so far into the running turn's open items, which no event holds, as one
   * delta from offset 0 each, so a client that missed deltas holds the text again.
   */
  function sendBaseline(connection: Connection, threadId: string): void {
    const turnId = store.thread(threadId)?.activeTurnId;
    if (turnId == null) return;
    for (const item of store.openInProcess(turnId)) {
      const text =
        item.type === "toolCall"
          ? item.output
          : item.type === "agentMessage" || item.type === "reasoning"
            ? item.text
            : "";
      if (text === "") continue;
      send(connection, {
        jsonrpc: "2.0",
        method: "thread/delta",
        params: { threadId, turnId, itemId: item.id, offset: 0, delta: text },
      });
    }
  }

  function handleLine(connection: Connection, line: string): void {
    const decoded = decodeMessage(line);
    if (!decoded.ok) {
      send(connection, decoded.error);
      return;
    }
    const message = decoded.message;
    // Only requests need an answer; the runner sends no requests whose responses it would read.
    if (!("method" in message) || !("id" in message)) return;
    const response = respond(connection, message);
    if (response instanceof Promise) {
      void response.then((answer) => send(connection, answer));
      return;
    }
    send(connection, response);
    // The subscribe result goes out before any event of that subscription; a snapshot holds
    // everything up to its `asOfSeq`, so nothing is replayed after one.
    if (message.method === "thread/subscribe" && "result" in response) {
      const { threadId, afterSeq } = clientRequests[
        "thread/subscribe"
      ].params.parse(message.params);
      const { snapshot } = response.result as ClientResult<"thread/subscribe">;
      subscribe(connection, threadId, snapshot === null ? afterSeq : null);
    }
  }

  function respond(
    connection: Connection,
    request: Request,
  ): Response | Promise<Response> {
    const { id, method } = request;
    const name = method as ClientMethod;
    const entry = Object.hasOwn(clientRequests, method)
      ? clientRequests[name]
      : undefined;
    if (entry === undefined || ("mode" in entry && entry.mode !== mode))
      return errorResponse(id, "method_not_found", `No method ${method}.`);
    const params = entry.params.safeParse(request.params);
    if (!params.success) {
      return errorResponse(
        id,
        "invalid_params",
        "The params do not fit the method.",
      );
    }
    // The params passed the method's schema; TypeScript cannot tie `name` to its handler's type.
    const handler = handlers[name] as (
      params: unknown,
      connection: Connection,
    ) => unknown;
    const failed = (error: unknown): Response => {
      if (error instanceof RequestError)
        return errorResponse(id, error.code, error.message);
      console.error(`${method} failed:`, error);
      return errorResponse(
        id,
        "internal_error",
        "Something went wrong in the runner.",
      );
    };
    try {
      const result = handler(params.data, connection);
      if (!(result instanceof Promise)) return { jsonrpc: "2.0", id, result };
      const answered: Promise<Response> = result.then(
        (value) => ({ jsonrpc: "2.0", id, result: value }),
        failed,
      );
      accepted.add(answered);
      void answered.then(() => accepted.delete(answered));
      return answered;
    } catch (error) {
      return failed(error);
    }
  }

  // ---- Clients and the idle stop ----

  /** The requests whose handlers wait, such as deleting an agent, until they have answered. */
  const accepted = new Set<Promise<Response>>();
  /** Set once `close` starts, which ends the runner whatever happens next. */
  let closing: Promise<void> | null = null;
  let cancelIdleStop: (() => void) | null = null;
  /** Set until the recovery of commands a runner before this one left is done. */
  let recovering = true;

  function stayAwake(): void {
    cancelIdleStop?.();
    cancelIdleStop = null;
  }

  /**
   * Whether nothing keeps the runner up: no app, no work, no command running, and no recovery of
   * what a runner before it left, which may pick commands up again.
   */
  function idle(): boolean {
    return (
      !recovering &&
      connections.size === 0 &&
      running.size === 0 &&
      tasks.running() === 0
    );
  }

  function sleepWhenIdle(): void {
    if (
      idleTimeoutMs === null ||
      closing !== null ||
      cancelIdleStop !== null ||
      !idle()
    )
      return;
    cancelIdleStop = clock.setTimeout(() => {
      cancelIdleStop = null;
      // Whatever began meanwhile without cancelling the timer keeps the runner up.
      if (idle()) void close();
    }, idleTimeoutMs);
  }

  function attach(socket: Socket): void {
    const connection: Connection = {
      socket,
      subscriptions: new Set(),
      language: null,
    };
    const splitter = new LineSplitter();
    connections.add(connection);
    stayAwake();
    socket.on("data", (chunk) => {
      try {
        for (const line of splitter.push(chunk)) handleLine(connection, line);
      } catch {
        socket.destroy(); // a line too long or not UTF-8: the protocol closes the connection
      }
    });
    socket.on("error", () => {}); // a client that vanishes closes; nothing else to do
    // A client that hangs up causes "end" before the runner's side closes, so by the time the
    // client sees the connection closed, the runner already counts it gone.
    const leave = () => {
      connections.delete(connection);
      sleepWhenIdle();
    };
    socket.on("end", leave);
    socket.on("close", leave);
  }

  // A host's first agent, when it needs one and has a model for it, exists before it listens.
  // Without such a model it starts with no primary until a client creates or restores an agent
  // (the agents settle theirs as `agentLife` starts).
  if (host !== undefined) {
    try {
      await prepareHost();
    } catch (error) {
      store.close();
      throw error;
    }
  }

  // Holding the database lock means no other runner is listening, so a socket file left here is
  // stale, from a process that was killed.
  const socketPath = runnerSocketPath(home);
  if (process.platform !== "win32") rmSync(socketPath, { force: true });
  const servers: Server[] = [];
  async function listen(
    where: { path: string } | { port: number; host: string },
  ): Promise<Server> {
    // No delay on TCP, so each streamed delta leaves at once.
    const server = createServer({ noDelay: true }, attach);
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(where, resolve);
    });
    return server;
  }
  // With port 0 the first address gets a port from the system, and the others take the same one.
  let port: number | null = null;
  try {
    await listen({ path: socketPath });
    for (const address of host?.listen.addresses ?? []) {
      const server = await listen({
        port: port ?? host?.listen.port ?? 0,
        host: address,
      });
      port = (server.address() as AddressInfo).port;
    }
  } catch (error) {
    // Such as an address this machine does not have: stop, rather than run half-reachable.
    for (const server of servers) server.close();
    store.close();
    throw error;
  }

  const closed = Promise.withResolvers<void>();
  function close(): Promise<void> {
    closing ??= (async () => {
      stayAwake();
      pauses.close();
      routines.close();
      for (const connection of connections) connection.socket.destroy();
      await Promise.all(
        servers.map(
          (server) => new Promise((resolve) => server.close(resolve)),
        ),
      );
      // No request arrives any more. Those already accepted finish first, such as a deletion
      // between removing a computer and its database write; then running work stops, a turn
      // keeping what streamed but ending as a lost process's does, since no member stopped it.
      // The store closes once nothing writes to it.
      await Promise.all(accepted);
      const stopping = [...running.values()];
      for (const work of stopping) work.controller.abort(SHUTDOWN);
      await Promise.all(stopping.map((work) => work.ended));
      await tasks.close();
      await mcp.close();
      store.close();
      closed.resolve();
    })();
    return closing;
  }

  // A turn left running by a process that ended is settled once this process holds its
  // listeners, so a runner that cannot listen changes nothing.
  const lost = store.turnsInProgress();
  for (const { threadId, turnId } of lost) {
    finishTurn(
      store,
      threadId,
      turnId,
      { status: "interrupted", reason: "process_lost" },
      clock.now(),
    );
    agents.turnEnded(threadId, turnId);
    routines.turnEnded(threadId, turnId);
  }
  // Commands a runner before this one left running are picked up again, or stopped and reported
  // lost, before the agents wake for what waits.
  await tasks.settleLost();
  recovering = false;
  wakeWaiting();
  // Each routine's time that passed while no host ran gets its "didn't run" line.
  routines.start();
  // A pause that ended while no runner ran, or whose summary a stop cut short, is summarised now.
  pauses.countAll();
  sleepWhenIdle();
  // A long answer whose file a lost process had not written yet gets it now, and a notice a
  // deletion it did not finish held goes too.
  for (const { threadId, cardId } of store.heldDeliveries())
    void releaseAnswer(threadId, cardId);
  // What a lost process, or a failed removal, left in agents' computers of deleted messages' files.
  void Promise.all(
    store
      .removalAgents()
      .map((agentId) => removeLeftovers(store, host?.computers, agentId)),
  );

  return { socketPath, port, closed: closed.promise, close };
}

/**
 * Removes from the agent's computer what deleted messages' files left there (`Store.removals`), one
 * path at a time, each struck off once gone, apart from the turns' copies of files into it
 * (`exclusive`); one that fails stays listed for the next deletion or the runner's next start.
 */
async function removeLeftovers(
  store: Store,
  computers: Computers | undefined,
  agentId: string,
): Promise<void> {
  if (computers === undefined) return;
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

/** A file in the attachments folder, in a folder of its own, so no upload replaces another's file. */
function attachmentFile(
  name: string,
  size: number,
  mediaType: string,
): AgentFile {
  const id = randomUUID();
  return {
    id,
    name,
    path: `/workspace/attachments/${id}/${name}`,
    size,
    mediaType,
  };
}

/**
 * A member's text as an item keeps it: on a host text longer than `MAX_BODY_LENGTH` is kept as its
 * preview, and `saved` as the file `name` in the attachments folder, as an upload would be.
 */
function keptText(
  agentId: string | null,
  text: string,
  name: string,
): { text: string; saved?: { file: AgentFile; data: Uint8Array } } {
  if (agentId === null || text.length <= MAX_BODY_LENGTH) return { text };
  const data = new TextEncoder().encode(text);
  return {
    text: bodyPreview(text),
    saved: { file: attachmentFile(name, data.length, "text/plain"), data },
  };
}

/**
 * An answer as the request item keeps it: on a host a text answer longer than `MAX_BODY_LENGTH` is
 * saved as a file, as a long message is, copied into the agent's computer before it is kept.
 */
function keptAnswer(
  agentId: string | null,
  answer: RequestAnswer,
): {
  answer: NonNullable<RequestItem["answer"]>;
  /** The file to keep, with the agent it belongs to; none for an answer kept whole. */
  saved?: { agentId: string; file: AgentFile; data: Uint8Array };
} {
  if (answer.type !== "text" || agentId === null) return { answer };
  const { text, saved } = keptText(agentId, answer.text, "answer.txt");
  if (saved === undefined) return { answer };
  return {
    answer: { type: "text", text, file: saved.file },
    saved: { agentId, ...saved },
  };
}

/**
 * The characters of an answer a model must read at once: a text answer's text, the whole message
 * of a card of several questions (its questions, choices and typed answers), nothing for a click or
 * a server.
 */
function answerLength(card: RequestItem, answer: RequestAnswer): number {
  if (answer.type === "text") return answer.text.length;
  if (answer.type === "answers")
    return deliveryText(card, answer, undefined).length;
  return 0;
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

/** The files a turn's message brings into the agent's computer. */
function turnFiles(turn: Turn): AgentFile[] {
  const [message] = turn.items;
  return message?.type === "userMessage" ? messageFiles(message) : [];
}

/** A change a background review made, the item of its system line (`isThreadParent`). */
function isReviewChange(
  item: Item,
): item is Extract<
  Item,
  { type: "memoryChanged" | "skillChanged" | "skillNotCleared" }
> {
  return (
    (item.type === "memoryChanged" ||
      item.type === "skillChanged" ||
      item.type === "skillNotCleared") &&
    item.review !== undefined
  );
}

/** A review's change as its line names it, for a thread on that line. */
function changeLine(
  change: Extract<
    Item,
    { type: "memoryChanged" | "skillChanged" | "skillNotCleared" }
  >,
): string {
  switch (change.type) {
    case "memoryChanged":
      return "- Memory updated";
    case "skillChanged":
      return `- Skill "${change.name}" ${change.change}`;
    case "skillNotCleared":
      return `- Skill "${change.name}" may still hold something the user asked to forget`;
  }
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
