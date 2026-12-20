// The runner, the agent host: one per operating-system user, in the background. It owns the agents
// and their threads, runs their turns and speaks the protocol in packages/protocol to every client
// attached to its socket or its TCP port. Each agent has its own computer and tools.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import {
  type AddressInfo,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { join } from "node:path";
import type {
  Agent,
  Item,
  ModelProvider,
  Response,
  Thread,
} from "@yourterms/protocol";
import type { LanguageModel } from "ai";
import { agentMethods } from "./agent-methods.ts";
import { agentLife } from "./agents.ts";
import {
  backgroundReviews,
  meterCounting,
  threadNaming,
  type Work,
  workKey,
} from "./background-work.ts";
import { chatRequests } from "./chat-request.ts";
import {
  type Broadcasting,
  broadcasting,
  type Connection,
  type Handlers,
  requestAnswering,
} from "./clients.ts";
import type { Computer, Computers } from "./computer-types.ts";
import type { ConfiguredModel } from "./counting.ts";
import { finishTurn, RUN_TIME_LIMIT, SHUTDOWN } from "./loop.ts";
import { mcpServers } from "./mcp.ts";
import { modelRules } from "./model-rules.ts";
import { type HostListen, prepareHome, runnerSocketPath } from "./paths.ts";
import { type Pauses, pauseSummaries } from "./pauses.ts";
import { loadPrompts, type Prompts } from "./prompt.ts";
import { RequestError } from "./request-error.ts";
import { requestMethods } from "./request-methods.ts";
import { type RoutineCaps, routineLife } from "./routines.ts";
import {
  followUpMethods,
  sendChecks,
  threadStartMethod,
  turnStartMethod,
} from "./sends.ts";
import { chatSharing } from "./share.ts";
import { Store } from "./store.ts";
import { backgroundTasks, type Tasks } from "./tasks.ts";
import {
  removeLeftovers,
  threadMethods,
  threadRemoval,
} from "./thread-methods.ts";
import { routineRuns, turnStarts, turnWakes } from "./turns.ts";
import type { Secret } from "./vault.ts";
/** The models a runner offers, and how to reach each one. */
export type Models = {
  list: ConfiguredModel[];
  defaultModelId: string | null;
  /** Whether a turn can run now, such as whether the provider's key is set. */
  ready: boolean;
  /** The providers whose key the owner sets in the app, each with where its key is from now. */
  providers: ModelProvider[];
  /** Whether the provider accepts `key`, asked before it is saved (`checkKey` in config.ts). */
  checkKey: (
    provider: string,
    key: Secret<string>,
  ) => Promise<"accepted" | "refused" | "unchecked">;
  /** The model `id`, its requests carrying the chat `chatId`'s cache key where it takes one. */
  languageModel: (id: string, chatId: string) => Exclude<LanguageModel, string>;
};

/** Time as the runner sees it; tests pass a clock they move by hand. */
export type Clock = {
  now: () => number;
  /** Calls `callback` after `ms`; returns a function that cancels it. */
  setTimeout: (callback: () => void, ms: number) => () => void;
};

/**
 * Stops the work running now, a turn keeping what streamed but ending as a lost process's does,
 * since no member stopped it; settles once all of it has ended. A close stops what still runs after
 * its drain, then, without a drain, lets accepted requests finish, such as a deletion between
 * removing a computer and its database write, and stops what one of them started meanwhile, so the
 * store closes once nothing writes to it.
 */
async function stopAll(running: Map<string, Work>): Promise<void> {
  const stopping = [...running.values()];
  for (const work of stopping) work.controller.abort(SHUTDOWN);
  await Promise.all(stopping.map((work) => work.ended));
}

/**
 * A drain: waits until the requests `accepted` and the work `running` now have ended, or `ms` has
 * passed on `clock` since the close, so the service's stop timeout bounds the whole stop; `end` stops
 * the wait at once, as a close without a drain does, such as Ctrl-C during one, and with `ms` 0 it
 * waits for nothing. Nothing new starts meanwhile, because every
 * start checks `closing`, and routines start no run but still stop one at its hour
 * (`routines.drain`). A request still running at its end is not waited for: it fails at the closed
 * store, as after a crash, such as a deletion that removed the computer but not yet the agent.
 */
function drain(
  accepted: Set<Promise<unknown>>,
  running: Map<string, Work>,
  clock: Clock,
  ms: number,
) {
  const work = [
    ...accepted,
    ...[...running.values()].map(({ ended }) => ended),
  ];
  let end = () => {};
  const done = new Promise<void>((resolve) => {
    if (ms <= 0) return resolve();
    const cancel = clock.setTimeout(resolve, ms);
    end = () => {
      cancel();
      resolve();
    };
    void Promise.allSettled(work).then(end);
  });
  return { done, end };
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

/** The host's listeners and its agents' computers. */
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

/** The name of the agent a host creates when it starts with none. */
const FIRST_AGENT_NAME = "Assistant";

export type RunnerOptions = {
  /** The runner's home: its database and, on macOS and Linux, its socket. */
  home: string;
  /** The models, given the key saved in the app for a provider (`Store.modelKey`). */
  models: (
    savedKey: (provider: string) => Secret<string> | undefined,
  ) => Models;
  /** Values for the prompts' slots. */
  promptSlots: Record<string, string>;
  /** How long the runner waits with no client attached and no turn running before it stops; null never stops. */
  idleTimeoutMs: number | null;
  clock?: Clock;
  /** The runner machine's locale, which the environment layer tells the model as possibly not the user's. */
  locale?: string;
  host: HostOptions;
  /** The vault's key file the owner set; without one the runner keeps a generated key in its home. */
  vaultKey?: string;
};

export type Runner = {
  socketPath: string;
  /** The TCP port the host listens on, on every address of `host.listen`. */
  port: number;
  /** Settles once the runner has stopped, after `close` or the idle timeout. */
  closed: Promise<void>;
  /**
   * Stops: no request is taken any more, running work gets `drainMs` (0 by default) to finish, and
   * what still runs then is stopped as Stop stops it, a running turn ending `interrupted` with the
   * text streamed so far, before the database closes.
   */
  close: (drainMs?: number) => Promise<void>;
  /** For trying routines: every routine not paused runs now, as its schedule would start it. */
  routinesDueNow: () => void;
};

/**
 * What the runner's parts share: its store, clock, models, prompts and host, the work running now,
 * what is being deleted, and its idle stop.
 */
export type Core = {
  store: Store;
  clock: Clock;
  models: Models;
  prompts: Prompts;
  host: HostOptions;
  /** The turns, background reviews, summaries and title calls running now, by `workKey`. */
  running: Map<string, Work>;
  /**
   * The agents and threads a deletion or a chat reset is removing (`stopAndSettle`): they take no
   * request, message, thread or wake meanwhile.
   */
  deleting: Set<string>;
  /** Whether `close` has started, which ends the runner whatever happens next. */
  closing: () => boolean;
  /** Cancels the idle stop: work began. */
  stayAwake: () => void;
  /** Starts the idle stop when nothing keeps the runner up. */
  sleepWhenIdle: () => void;
};

/** The runner's parts that keep state of their own. */
export type Parts = {
  agents: ReturnType<typeof agentLife>;
  mcp: ReturnType<typeof mcpServers>;
  tasks: Tasks;
  routines: ReturnType<typeof routineLife>;
  sharing: ReturnType<typeof chatSharing>;
  pauses: Pauses;
};

export type Lookups = ReturnType<typeof lookups>;

export async function startRunner(options: RunnerOptions): Promise<Runner> {
  const { home, idleTimeoutMs, host } = options;
  const clock = options.clock ?? systemClock;
  const locale =
    options.locale ?? Intl.DateTimeFormat().resolvedOptions().locale;
  const prompts = loadPrompts(options.promptSlots);
  const processId = randomUUID();
  const connections = new Set<Connection>();
  /** The turns, background reviews, summaries and title calls running now, by `workKey`. */
  const running = new Map<string, Work>();
  /**
   * The agents and threads a deletion or a chat reset is removing (`stopAndSettle`): they take no
   * request, message, thread or wake meanwhile.
   */
  const deleting = new Set<string>();
  /** The requests whose handlers wait, such as deleting an agent, until they have answered. */
  const accepted = new Set<Promise<Response>>();
  /** Set once `close` starts, which ends the runner whatever happens next. */
  let closing: Promise<void> | null = null;
  let cancelIdleStop: (() => void) | null = null;
  /** Set until the recovery of commands a runner before this one left is done. */
  let recovering = true;

  const { broadcast, broadcastDelta, notifyAll, shown } =
    broadcasting(connections);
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
    options.vaultKey,
  );
  const models = options.models((provider) => store.modelKey(provider));
  const runnerId = store.runnerId();
  const core: Core = {
    store,
    clock,
    models,
    prompts,
    host,
    running,
    deleting,
    closing: () => closing !== null,
    stayAwake,
    sleepWhenIdle,
  };
  const look = lookups({ ...core, notifyAll });
  const rules = modelRules(core);
  const mcp = agentConnections(core, look.notifyAgent, (agentId) =>
    routines.signedIn(agentId),
  );
  const tasks = backgroundTasks({
    store,
    clock,
    computers: host.computers,
    // Its notice wakes an idle agent, and the runner may stop once nothing runs.
    ended: (threadId) => {
      wakes.wake(threadId);
      sleepWhenIdle();
    },
  });

  const sharing = chatSharing({
    store,
    clock,
    requireThread: look.requireThread,
  });
  const request = chatRequests({ ...core, locale });
  const meters = meterCounting({ ...core, ...rules, ...request, shown });
  const pauses = pauseSummaries({
    ...core,
    ...look,
    ...request,
    ...meters,
    summaryKey: (threadId) => workKey("summary", threadId),
    // A summary after a pause rebuilds the prefix with the connectors as stored, connecting none.
    prefixFrom: (thread, startedAt, model, language) =>
      request.prefixFrom(
        thread,
        startedAt,
        model,
        language,
        mcp.catalogue(thread.agentId),
      ),
  });
  const removal = threadRemoval({
    ...core,
    ...look,
    tasks,
    pauses,
    connections,
    notifyAll,
    countMeter: meters.countMeter,
  });
  const agents = agentLife({
    ...core,
    ...look,
    ...removal,
    tasks,
    mcp,
    pauses,
    notifyAll,
    wake: (threadId) => wakes.wake(threadId),
    withModel: meters.withModel,
    restored: (agentId, after) => routines.restored(agentId, after),
  });
  const routines = routineLife({
    store,
    clock,
    caps: host.routineCaps,
    timeZone: host.timeZone,
    notifyAll,
    startRun: (routine, run, commit, missed) =>
      runs.startRoutineRun(routine, run, commit, missed),
    postRun: (routine, agentId, turnId) =>
      runs.postRun(routine, agentId, turnId),
    routineThread: (routine, renamed) => runs.routineThread(routine, renamed),
    dropThreads: (threadIds) => void removal.dropThreads(threadIds),
    stopTurn: (turnId) =>
      running.get(workKey("turn", turnId))?.controller.abort(RUN_TIME_LIMIT),
  });
  const parts: Parts = { agents, mcp, tasks, routines, sharing, pauses };
  const naming = threadNaming({ ...core, ...look, ...rules, ...request });
  const reviews = backgroundReviews({ ...core, ...rules, ...request });
  const turns = turnStarts({
    ...core,
    ...parts,
    ...look,
    ...request,
    ...meters,
    ...naming,
    ...reviews,
    wake: (threadId) => wakes.wake(threadId),
  });
  const wakes = turnWakes({ ...core, ...look, ...rules, ...turns, sharing });
  const runs = routineRuns({
    ...core,
    ...look,
    ...rules,
    ...request,
    ...turns,
    sharing,
  });
  const checks = sendChecks({ store, sharing });
  const answers = requestMethods({
    ...core,
    ...parts,
    ...look,
    ...rules,
    ...wakes,
  });

  // ---- The protocol's methods ----

  // Only the methods of agents, memory and skills wait, on the agent's computer, as does an answer
  // long enough to be saved as a file there, a model key that makes the host's first agent, and the
  // MCP methods that connect to a server; every other method is answered in one step.
  const handlers: Handlers = {
    ...agentMethods({
      ...core,
      ...parts,
      ...look,
      ...rules,
      notifyAll,
      runnerId,
      processId,
      firstAgent: () => prepareHost(store, agents, rules.newAgentModel),
    }),
    ...threadMethods({
      ...core,
      ...parts,
      ...look,
      ...removal,
      ...wakes,
      notifyAll,
    }),
    ...threadStartMethod({
      ...core,
      ...look,
      ...rules,
      ...checks,
      ...turns,
      ...naming,
      sharing,
    }),
    ...turnStartMethod({ ...core, ...look, ...rules, ...checks, ...turns }),
    ...followUpMethods({
      ...core,
      ...look,
      ...rules,
      ...request,
      ...checks,
      ...turns,
    }),
    ...answers.methods,
  };
  const { attach } = requestAnswering({
    ...core,
    connections,
    handlers,
    accepted,
    countMeter: meters.countMeter,
  });

  // ---- Clients and the idle stop ----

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

  // The host's first agent, when it needs one and has a model for it, exists before it listens.
  // Without such a model it starts with no primary until a client creates or restores an agent
  // (the agents settle theirs as `agentLife` starts).
  try {
    await prepareHost(store, agents, rules.newAgentModel);
  } catch (error) {
    store.close();
    throw error;
  }
  if (!models.ready)
    console.log(
      "no model can run yet: add a model provider's key in the app, in Settings › Models",
    );

  // Holding the runner's lock (`runner.lock`, store.ts) means no other runner is listening, so a
  // socket file left here is stale, from a process that was killed.
  const socketPath = runnerSocketPath(home);
  if (process.platform !== "win32") rmSync(socketPath, { force: true });
  const servers: Server[] = [];
  // With port 0 the first address gets a port from the system, and the others take the same one.
  let port = host.listen.port;
  try {
    await listenOn(servers, attach, { path: socketPath });
    for (const address of host.listen.addresses) {
      const server = await listenOn(servers, attach, { port, host: address });
      port = (server.address() as AddressInfo).port;
    }
  } catch (error) {
    // Such as an address this machine does not have: stop, rather than run half-reachable.
    for (const server of servers) server.close();
    store.close();
    throw error;
  }

  const closed = Promise.withResolvers<void>();
  let endDrain = () => {};
  function close(drainMs = 0): Promise<void> {
    if (drainMs === 0) endDrain();
    closing ??= (async () => {
      const drained = drain(accepted, running, clock, drainMs); // counted from here
      endDrain = drained.end;
      stayAwake();
      pauses.close();
      routines.drain();
      for (const connection of connections) connection.socket.destroy();
      await Promise.all(
        servers.map(
          (server) => new Promise((resolve) => server.close(resolve)),
        ),
      );
      await drained.done;
      routines.close();
      const stopped = stopAll(running);
      if (drainMs === 0) await Promise.all(accepted);
      await Promise.all([stopped, stopAll(running)]);
      await tasks.close();
      await mcp.close();
      store.close();
      closed.resolve();
    })();
    return closing;
  }

  settleLostTurns(store, clock, parts);
  // Commands a runner before this one left running are picked up again, or stopped and reported
  // lost, before the agents wake for what waits.
  await tasks.settleLost();
  recovering = false;
  wakes.wakeWaiting();
  // Each routine's time that passed while no host ran gets its "didn't run" line.
  routines.start();
  // A pause that ended while no runner ran, or whose summary a stop cut short, is summarised now.
  pauses.countAll();
  sleepWhenIdle();
  // A long answer whose file a lost process had not written yet gets it now, and a notice a
  // deletion it did not finish held goes too.
  for (const { threadId, cardId } of store.heldDeliveries())
    void answers.releaseAnswer(threadId, cardId);
  // What a lost process, or a failed removal, left in agents' computers of deleted messages' files.
  void Promise.all(
    store
      .removalAgents()
      .map((agentId) => removeLeftovers(store, host.computers, agentId)),
  );

  return {
    socketPath,
    port,
    closed: closed.promise,
    close,
    routinesDueNow: () => routines.dueNow(),
  };
}

/**
 * The lookups the protocol's methods and the turns share, and the notices of an agent's change and
 * of the Activity tab's count.
 */
function lookups({
  store,
  deleting,
  host,
  notifyAll,
}: Pick<Core, "store" | "deleting" | "host"> &
  Pick<Broadcasting, "notifyAll">) {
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

  function requireThread(id: string): Thread {
    const thread = store.thread(id);
    if (thread === undefined || deleting.has(id))
      throw new RequestError("not_found", "No thread with that ID.");
    return thread;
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
    if (store.agent(agentId) === undefined)
      throw new RequestError("not_found", "No agent with that ID.");
    return host.computers.forAgent(agentId);
  }

  /** Whether the thread is its agent's chat. */
  function isChat(thread: Thread): boolean {
    return store.agent(thread.agentId)?.chatId === thread.id;
  }
  return {
    requireThread,
    requireAgent,
    wholeText,
    computerOf,
    isChat,
    notifyActivity,
    notifyAgent,
  };
}

/**
 * A turn left running by a process that ended is settled once this process holds its listeners, so
 * a runner that cannot listen changes nothing; the turn's routine and agent hear that it ended.
 */
function settleLostTurns(
  store: Store,
  clock: Clock,
  { routines, agents }: Pick<Parts, "routines" | "agents">,
): void {
  for (const { threadId, turnId } of store.turnsInProgress()) {
    finishTurn(
      store,
      threadId,
      turnId,
      { status: "interrupted", reason: "process_lost" },
      clock.now(),
    );
    routines.turnEnded(threadId, turnId);
    agents.turnEnded(threadId);
  }
}

/**
 * A sign-in needed is a request: an Activity row and the agent's count; signing in again settles it,
 * as removing the connection does, and lets the agent's held routines run (`signedIn`).
 */
function agentConnections(
  { store, clock, host }: Core,
  notifyAgent: (agentId: string) => void,
  signedIn: (agentId: string) => void,
) {
  return mcpServers({
    store,
    clock,
    computers: host.computers,
    signInChanged(server, change) {
      store.transaction(() =>
        change === "needed"
          ? store.noteSignIn(server)
          : store.settleSignIn(
              server,
              change === "reconnected" ? "answered" : "closed",
            ),
      );
      notifyAgent(server.agentId);
      if (change !== "needed") signedIn(server.agentId);
    },
  });
}

/**
 * A host without an agent that is not archived gets its first, or does not start; archived agents
 * stay as they are. Without a model `agent/create` would give it, as with no model key set or
 * none switched on, the host starts without one, and the first key saved in the app
 * (`provider/setKey`) or its next start with such a model makes it.
 */
async function prepareHost(
  store: Store,
  agents: Parts["agents"],
  newAgentModel: () => string | undefined,
) {
  if (store.hasActiveAgent()) return;
  const modelId = newAgentModel();
  if (modelId !== undefined) {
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

/** Listens at `where`, adding the server to `servers` before it does. */
async function listenOn(
  servers: Server[],
  attach: (socket: Socket) => void,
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
