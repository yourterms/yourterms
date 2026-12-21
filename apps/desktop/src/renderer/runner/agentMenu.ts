// The agent's menu on the host: each agent's memory, skills, MCP servers and routines, as the host
// last answered for them (packages/protocol/README.md, "Memory", "Skills", "MCP servers" and
// "Routines"). Only routines are pushed by the host (`routine/updated`, `routine/deleted`), so the
// menu keeps the open routine lists current and reads the other lists as it shows them.
import {
  type ClientMethod,
  type ClientParams,
  type ClientResult,
  errorCodes,
  type LearningChange,
  MAX_ROUTINE_RUNS,
  type McpServer,
  type Routine,
  type RoutineRun,
  type RunnerNotification,
  type Skill,
} from "@yourterms/protocol";
import type { RunnerBridge, RunnerReply } from "../../preload/bridge.ts";
import {
  failure as hostFailure,
  type MessageKey,
  modelChangeFailure,
} from "../messages.ts";
import { upsert } from "./projection.ts";
import type { RunnerState } from "./store.ts";

export type AgentMenuState = {
  /** Instructions are read on demand so the agents list stays small. */
  instructions: Record<string, string>;
  /** The skills read so far for each agent and the cursor for Show more. */
  skills: Record<string, ClientResult<"skill/list">>;
  /** Each agent's MCP servers, oldest first, by agent ID. */
  servers: Record<string, McpServer[]>;
  /** Routines for the open chat and Routines tab, oldest first, by agent ID. */
  routines: Record<string, Routine[]>;
  /** Why the host could not list an agent's routines. */
  routineErrors: Record<string, MessageKey | null>;
  /** Each routine's run history as read, a page at a time, newest first, by routine ID. */
  runs: Record<string, RoutineRun[]>;
  /** By routine ID, whether older runs follow those read (Show more). */
  moreRuns: Record<string, boolean>;
};

export type AgentMenu = ReturnType<typeof createAgentMenu>;

/**
 * `request` is the host link's; `startSignIn` is the preload's browser sign-in for a server, which
 * resolves once the host has connected and rejects if sign-in or connection failed.
 */
export function createAgentMenu(
  request: RunnerBridge["request"],
  startSignIn: (agentId: string, serverId: string) => Promise<void>,
  catalogue: () => Pick<RunnerState, "models" | "aliases">,
) {
  let state: AgentMenuState = {
    instructions: {},
    skills: {},
    servers: {},
    routines: {},
    routineErrors: {},
    runs: {},
    moreRuns: {},
  };
  const listeners = new Set<() => void>();

  function update(change: Partial<AgentMenuState>): void {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
  }

  // Reads on successive visits and saves share one order per agent. A later successful
  // request wins even when an earlier reply was still in flight when it started.
  const instructionsApplied = new Map<string, number>();
  let nextInstructions = 0;
  function beginInstructions(agentId: string) {
    const order = ++nextInstructions;
    return (text: string) => {
      if ((instructionsApplied.get(agentId) ?? 0) > order) return;
      instructionsApplied.set(agentId, order);
      update({ instructions: { ...state.instructions, [agentId]: text } });
    };
  }

  async function loadInstructions(agentId: string): Promise<MessageKey | null> {
    const apply = beginInstructions(agentId);
    const reply = await request("instructions/read", { agentId });
    if (reply.outcome !== "result") return failure(reply);
    apply(reply.result.text);
    return null;
  }

  function setServers(agentId: string, servers: McpServer[]): void {
    update({ servers: { ...state.servers, [agentId]: servers } });
  }

  function replaceServer(server: McpServer): void {
    setServers(
      server.agentId,
      upsert(state.servers[server.agentId] ?? [], server),
    );
  }

  // One read per agent at a time: every run of the chat that asks while one is on its way shares it.
  const loading = new Map<string, Promise<MessageKey | null>>();
  function loadServers(agentId: string): Promise<MessageKey | null> {
    const pending = loading.get(agentId);
    if (pending) return pending;
    const load = (async () => {
      const reply = await request("mcpServer/list", { agentId });
      loading.delete(agentId);
      if (reply.outcome !== "result") return failure(reply);
      setServers(agentId, reply.result.servers);
      return null;
    })();
    loading.set(agentId, load);
    return load;
  }

  // The host saves the server whatever happens, and answers with how its connection went.
  async function addServer(
    params: ClientParams<"mcpServer/add">,
  ): Promise<McpServer | MessageKey> {
    const reply = await request("mcpServer/add", params);
    if (reply.outcome !== "result")
      return failure(reply, { invalid: "connections.invalid" });
    replaceServer(reply.result.server);
    return reply.result.server;
  }

  async function setTool(
    serverId: string,
    tool: string,
    enabled: boolean,
  ): Promise<MessageKey | null> {
    const reply = await request("mcpServer/setTool", {
      serverId,
      tool,
      enabled,
    });
    if (reply.outcome !== "result") return failure(reply);
    replaceServer(reply.result.server);
    return null;
  }

  async function removeServer(
    agentId: string,
    serverId: string,
  ): Promise<MessageKey | null> {
    const reply = await request("mcpServer/remove", { serverId });
    const gone =
      reply.outcome === "result" ||
      (reply.outcome === "error" && reply.error.code === errorCodes.not_found);
    if (!gone) return failure(reply);
    setServers(
      agentId,
      (state.servers[agentId] ?? []).filter(({ id }) => id !== serverId),
    );
    return null;
  }

  const { watchRoutines, loadRoutines, onReady } = routineLists(
    request,
    () => state,
    update,
  );
  const pages = runPages(request, () => state, update);
  const { loadRuns, loadMoreRuns } = pages;

  /**
   * A routine as the host now has it (`routine/updated`), in the agent's list held; the run that
   * changed with it joins the history held, or replaces its earlier form there, the one that
   * ended last first (`until`, else `at`, as the host orders it).
   */
  function setRoutine(routine: Routine, run?: RoutineRun): void {
    const listed = state.routines[routine.agentId];
    const runs = state.runs[routine.id];
    update({
      ...(listed && {
        routines: {
          ...state.routines,
          [routine.agentId]: upsert(listed, routine),
        },
      }),
      ...(runs &&
        run && {
          runs: {
            [routine.id]: recentRuns(
              runs.some(({ id }) => id === run.id)
                ? runs.map((other) => (other.id === run.id ? run : other))
                : [run, ...runs],
            ),
          },
        }),
    });
  }

  function dropRoutine(agentId: string, routineId: string): void {
    const listed = state.routines[agentId];
    const { [routineId]: _, ...runs } = state.runs;
    const { [routineId]: __, ...moreRuns } = state.moreRuns;
    pages.forget(routineId);
    update({
      runs,
      moreRuns,
      ...(listed && {
        routines: {
          ...state.routines,
          [agentId]: listed.filter(({ id }) => id !== routineId),
        },
      }),
    });
  }

  async function pauseRoutine(
    routineId: string,
    paused: boolean,
  ): Promise<MessageKey | null> {
    const reply = await request("routine/update", { routineId, paused });
    // The host refuses resuming a routine whose stored schedule no longer reads.
    if (reply.outcome !== "result")
      return failure(reply, { invalid: "routines.scheduleUnreadable" });
    setRoutine(reply.result.routine);
    return null;
  }

  // Test and Run now: the run as the host started it, or why not; a run past the caps comes back
  // failed with its reason.
  async function runRoutine(
    routineId: string,
    missedRunId?: string,
  ): Promise<RoutineRun | MessageKey> {
    const reply = await request("routine/run", {
      routineId,
      ...(missedRunId !== undefined && { missedRunId }),
    });
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.thread_busy
    )
      return "routines.stillRunning";
    if (reply.outcome !== "result") return failure(reply);
    return reply.result.run;
  }

  // A routine the host no longer has is gone either way.
  async function deleteRoutine(
    agentId: string,
    routineId: string,
  ): Promise<MessageKey | null> {
    const reply = await request("routine/delete", { routineId });
    const gone =
      reply.outcome === "result" ||
      (reply.outcome === "error" && reply.error.code === errorCodes.not_found);
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.thread_busy
    )
      return "routines.stillRunningDelete";
    if (!gone) return failure(reply);
    dropRoutine(agentId, routineId);
    return null;
  }

  function onNotification(notification: RunnerNotification): void {
    if (notification.method === "routine/updated")
      setRoutine(notification.params.routine, notification.params.run);
    else if (notification.method === "routine/deleted")
      dropRoutine(notification.params.agentId, notification.params.routineId);
  }

  // Whichever way the sign-in ends, the server's state comes from the host's list. A server the
  // host then lists as failed shows its reason in Connections, such as to add it again.
  // Activity needs a reason of its own because it doesn't show the server's row.
  async function signIn(
    agentId: string,
    serverId: string,
    from: "connections" | "activity",
  ): Promise<MessageKey | null> {
    let failed: MessageKey | null = null;
    try {
      await startSignIn(agentId, serverId);
    } catch {
      failed = "connections.signInFailed";
    }
    const loaded = await loadServers(agentId);
    if (loaded !== null) return loaded;
    const server = state.servers[agentId]?.find(({ id }) => id === serverId);
    if (server?.state === "failed")
      return from === "activity" ? "connections.failed" : null;
    return failed;
  }

  return {
    loadInstructions,
    /** Start before agent/update, then apply the text if it succeeded. */
    beginInstructions,
    getState: (): AgentMenuState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...knowledge(request, () => state, update),
    /** Reads the agent's MCP servers into `servers`. */
    loadServers,
    /** Adds an MCP server; resolves the server as the host saved it, or why not. */
    addServer,
    /** Turns one of a server's tools on or off. */
    setTool,
    removeServer,
    /** Signs in to a server in the system browser, then reads the servers again. */
    signIn,
    /** Keeps the agent's routines current until the last view closes. */
    watchRoutines,
    /** Tries again after the host could not list the routines. */
    loadRoutines,
    /** Reads the first page of a routine's run history into `runs`. */
    loadRuns,
    /** Show more: reads the next page of a routine's run history after those in `runs`. */
    loadMoreRuns,
    /** Pause or Resume. */
    pauseRoutine,
    async setRoutineModel(
      routineId: string,
      selection: ClientParams<"routine/setModel">["selection"],
    ): Promise<MessageKey | null> {
      const reply = await request("routine/setModel", { routineId, selection });
      if (reply.outcome !== "result")
        return modelChangeFailure(
          reply,
          selection ?? undefined,
          catalogue(),
          "error.routineModelArchived",
        );
      setRoutine(reply.result.routine);
      return null;
    },
    /** Test, or Run now: resolves the run the host started, or why not. */
    runRoutine,
    deleteRoutine,
    /** Keeps the routines read current from the host's `routine/updated` and `routine/deleted`. */
    onNotification,
    onReady,
  };
}

// One save in the change history can affect both Memory and Skills.
function knowledge(
  request: RunnerBridge["request"],
  get: () => AgentMenuState,
  update: (change: Partial<AgentMenuState>) => void,
) {
  // Only the latest list may update the menu. Removal and Undo invalidate an older read.
  const readingSkills = new Map<string, Promise<RunnerReply<"skill/list">>>();

  function setSkills(agentId: string, skills: Skill[], next?: string): void {
    readingSkills.delete(agentId);
    update({
      skills: { ...get().skills, [agentId]: { skills, next } },
    });
  }

  // Read only the file the member opens. Only the viewer keeps its contents.
  async function readKnowledge(
    agentId: string,
    name?: string,
  ): Promise<ClientResult<"memory/read"> | MessageKey> {
    const reply =
      name === undefined
        ? await request("memory/read", { agentId })
        : await request("skill/read", { agentId, name });
    if (
      name !== undefined &&
      reply.outcome === "error" &&
      reply.error.code === errorCodes.not_found
    )
      return "skills.gone";
    return reply.outcome === "result" ? reply.result : failure(reply);
  }

  async function loadSkills(
    agentId: string,
    after?: string,
  ): Promise<MessageKey | null> {
    // Show more can still be visible while an opening refreshes the first page.
    const pending = readingSkills.get(agentId);
    if (after && pending) await pending;
    const previous = get().skills[agentId];
    if (after && (previous?.next !== after || readingSkills.has(agentId)))
      return null;
    const read = request("skill/list", { agentId, after });
    readingSkills.set(agentId, read);
    const reply = await read;
    if (readingSkills.get(agentId) !== read) return null;
    readingSkills.delete(agentId);
    if (reply.outcome !== "result") return failure(reply);
    const { skills, next } = reply.result;
    setSkills(
      agentId,
      after && previous ? [...previous.skills, ...skills] : skills,
      next,
    );
    return null;
  }

  // A typed name belongs to one composer's filter. It never advances the shared list.
  async function findSkill(agentId: string, name: string) {
    const reply = await request("skill/list", { agentId, name });
    return reply.outcome === "result" ? reply.result.skills[0] : failure(reply);
  }

  // Only an open history tab or comparison holds these previews of earlier knowledge.
  async function learningPage(
    agentId: string,
    before?: number,
  ): Promise<ClientResult<"learning/list"> | MessageKey> {
    const reply = await request("learning/list", { agentId, before });
    return reply.outcome === "result" ? reply.result : failure(reply);
  }

  // The cursor is exclusive. An expired save might leave an older one first on the page.
  async function learningChange(
    agentId: string,
    id: number,
  ): Promise<LearningChange | MessageKey> {
    const page = await learningPage(agentId, id + 1);
    if (typeof page === "string") return page;
    const [change] = page.changes;
    return change?.id === id ? change : "learning.gone";
  }

  async function undoLearning(
    agentId: string,
    id: number,
  ): Promise<MessageKey | null> {
    const reply = await request("learning/undo", { agentId, id });
    if (reply.outcome === "error") {
      if (reply.error.code === errorCodes.learning_conflict)
        return "learning.conflict";
      if (reply.error.code === errorCodes.not_found) return "learning.gone";
    }
    if (reply.outcome !== "result") return failure(reply);
    // The menu and slash picker must read the restored list on their next visit.
    readingSkills.delete(agentId);
    const { [agentId]: _skills, ...skills } = get().skills;
    update({ skills });
    return null;
  }

  // A skill the host no longer has is gone either way.
  async function removeSkill(
    agentId: string,
    name: string,
  ): Promise<MessageKey | null> {
    const reply = await request("skill/remove", { agentId, name });
    const gone =
      reply.outcome === "result" ||
      (reply.outcome === "error" && reply.error.code === errorCodes.not_found);
    if (!gone) return failure(reply);
    const page = get().skills[agentId];
    setSkills(
      agentId,
      (page?.skills ?? []).filter((skill) => skill.name !== name),
      page?.next,
    );
    return null;
  }

  return {
    readKnowledge,
    /** Reads the agent's skills into `skills`. */
    loadSkills,
    findSkill,
    removeSkill,
    learningPage,
    learningChange,
    undoLearning,
  };
}

// Why a request did not do what it asked, in the agents view's words. `invalid` names what the
// member typed or chose that the host found invalid.
function failure(
  reply: Exclude<RunnerReply<ClientMethod>, { outcome: "result" }>,
  { invalid }: { invalid?: MessageKey } = {},
): MessageKey {
  return invalid &&
    reply.outcome === "error" &&
    reply.error.code === errorCodes.invalid_params
    ? invalid
    : hostFailure(reply);
}

function routineLists(
  request: RunnerBridge["request"],
  get: () => AgentMenuState,
  update: (change: Partial<AgentMenuState>) => void,
) {
  // The chat and its thread pane share one list. The Routines tab can show another agent's
  // list alongside it. Keep only those in use, including while waiting for the first reply.
  type List = {
    readers: number;
    pending?: Promise<RunnerReply<"routine/list">>;
  };
  const lists = new Map<string, List>();

  function watchRoutines(agentId: string): () => void {
    const list = lists.get(agentId) ?? { readers: 0 };
    lists.set(agentId, list);
    list.readers++;
    if (list.readers === 1 || get().routineErrors[agentId])
      void loadRoutines(agentId);
    return () => {
      if (--list.readers > 0) return;
      lists.delete(agentId);
      const { [agentId]: _, ...routines } = get().routines;
      const { [agentId]: __, ...routineErrors } = get().routineErrors;
      update({ routines, routineErrors });
    };
  }

  async function loadRoutines(agentId: string): Promise<void> {
    const list = lists.get(agentId);
    if (!list) return;
    if (get().routineErrors[agentId])
      update({ routineErrors: { ...get().routineErrors, [agentId]: null } });
    const read = request("routine/list", { agentId });
    list.pending = read;
    const reply = await read;
    // The view closed or a new connection started another read.
    if (lists.get(agentId)?.pending !== read) return;
    delete list.pending;
    if (reply.outcome !== "result") {
      update({
        routineErrors: { ...get().routineErrors, [agentId]: failure(reply) },
      });
      return;
    }
    update({
      routines: { ...get().routines, [agentId]: reply.result.routines },
    });
  }

  return {
    watchRoutines,
    loadRoutines,
    // Another app may have changed a routine while this window was disconnected.
    onReady(): void {
      for (const agentId of lists.keys()) void loadRoutines(agentId);
    },
  };
}

/**
 * A routine's run history read a page at a time into the state (`get`, `update`): the first page,
 * and Show more after the last page read.
 */
function runPages(
  request: RunnerBridge["request"],
  get: () => AgentMenuState,
  update: (change: Partial<AgentMenuState>) => void,
) {
  // Where each routine's next page starts: the last run of the last page read, never a line a
  // notification added or moved, so a page follows the one before it whatever came meanwhile.
  const cursors = new Map<string, string>();

  async function loadRuns(routineId: string): Promise<MessageKey | null> {
    const reply = await request("routine/runs", { routineId });
    if (reply.outcome !== "result") return failure(reply);
    const last = reply.result.runs.at(-1)?.id;
    if (last === undefined) cursors.delete(routineId);
    else cursors.set(routineId, last);
    update({
      runs: { [routineId]: reply.result.runs },
      moreRuns: { [routineId]: reply.result.more },
    });
    return null;
  }

  /**
   * Show more: the page of the routine's runs after the last page read, joined to the runs held
   * when it arrives, so a run a notification brought meanwhile stays.
   */
  async function loadMoreRuns(routineId: string): Promise<MessageKey | null> {
    const before = cursors.get(routineId);
    const reply = await request("routine/runs", {
      routineId,
      ...(before !== undefined && { before }),
    });
    if (reply.outcome !== "result") return failure(reply);
    const last = reply.result.runs.at(-1)?.id;
    if (last !== undefined) cursors.set(routineId, last);
    const held = get().runs[routineId] ?? [];
    const known = new Set(held.map(({ id }) => id));
    update({
      runs: {
        ...get().runs,
        [routineId]: recentRuns([
          ...held,
          ...reply.result.runs.filter(({ id }) => !known.has(id)),
        ]),
      },
      moreRuns: { ...get().moreRuns, [routineId]: reply.result.more },
    });
    return null;
  }

  return {
    loadRuns,
    loadMoreRuns,
    /** Forgets the routine's cursor, as the routine goes. */
    forget: (routineId: string) => cursors.delete(routineId),
  };
}

/** Same order and limit as the host. A delayed page can take the list past the limit too. */
function recentRuns(runs: RoutineRun[]): RoutineRun[] {
  runs.sort((a, b) => (b.until ?? b.at) - (a.until ?? a.at));
  while (runs.length > MAX_ROUTINE_RUNS) {
    const oldest = runs.findLastIndex((run) => run.status !== "running");
    runs.splice(oldest, 1);
  }
  return runs;
}
