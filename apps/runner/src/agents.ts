// An agent's life: creating it with its chat and computer, saving a change (the primary rule, and
// archiving and restoring with its threads), resetting its chat, and deleting it.

import { randomUUID } from "node:crypto";
import {
  type Agent,
  type AgentColor,
  type AgentFeatures,
  agentColor,
  DEFAULT_AGENT_FEATURES,
  type ModelSelection,
  type RunnerNotification,
  selectionOf,
  type Thread,
} from "@yourterms/protocol";
import { oneAtATime } from "./home.ts";
import type { mcpServers } from "./mcp.ts";
import { checkAliasTarget } from "./model-rules.ts";
import type { Pauses } from "./pauses.ts";
import { keyedQueue } from "./queue.ts";
import { RequestError } from "./request-error.ts";
import type { Routines } from "./routines.ts";
import type { Clock, Core, HostOptions } from "./runner.ts";
import { newThread, type Store } from "./store.ts";
import type { Tasks } from "./tasks.ts";

/** The most graphemes in an agent's name. */
const AGENT_NAME_GRAPHEMES = 64;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The colour of the agent made `index`-th, through the six in turn. */
function colorAt(index: number): AgentColor {
  const colors = agentColor.options;
  return colors[index % colors.length] as AgentColor;
}

/**
 * The primary rule: while an agent that is not archived exists, exactly one such agent is
 * the primary, never hidden, and the oldest of them becomes it when none is, as the first agent
 * made and one restored when every other is archived; an archived agent is never the primary.
 * The primary cannot be archived, hidden or deleted, so it moves only by `primary: true`. The
 * host applies it in the transaction of each change; returns the agents it changed, for
 * `notifyAgent`.
 */
function settlePrimary(store: Store, change?: Partial<Agent>): string[] {
  // A settings change alone never needs to read the other agents.
  if (change !== undefined && !change.primary && change.archived === undefined)
    return [];
  const agents = store.agents();
  const open = agents.filter((agent) => !agent.archived);
  const chosen = open.find((agent) => agent.primary) ?? open[0];
  const changed: string[] = [];
  for (const agent of agents) {
    const primary = agent.id === chosen?.id;
    const hidden = agent.hidden && !primary;
    if (agent.primary === primary && agent.hidden === hidden) continue;
    store.saveAgent({ ...agent, primary, hidden });
    changed.push(agent.id);
  }
  return changed;
}

/** Checks a thread's `archived` change; returns the agent whose chat it is, if it is one. */
function checkArchive(
  store: Store,
  current: Thread,
  archived: boolean | undefined,
): string | undefined {
  const agent = store.agent(current.agentId);
  const ofAgent = agent !== undefined && agent.chatId === current.id;
  if (agent?.archived && archived === false && !ofAgent)
    throw new RequestError(
      "thread_archived",
      "The agent is archived. Restore the agent first, then try again.",
    );
  if (archived === true && current.activeTurnId !== null)
    throw new RequestError("thread_busy", "The thread is still answering.");
  return ofAgent ? agent.id : undefined;
}

/**
 * The agent `agentId` becomes the primary: the one before it no longer is. In a transaction;
 * returns the agents it changed.
 */
function takePrimary(store: Store, agentId: string): string[] {
  const before = store
    .agents()
    .filter((other) => other.primary && other.id !== agentId);
  for (const other of before) store.saveAgent({ ...other, primary: false });
  return before.map(({ id }) => id);
}

/**
 * Refuses a change that would hide or archive the primary agent, or make an archived agent
 * primary; one that makes a hidden agent primary shows it (`settlePrimary`).
 */
function checkPrimary(current: Agent, change: Partial<Agent>): void {
  if (change.hidden === true && (change.primary ?? current.primary))
    throw new RequestError(
      "primary_agent",
      "This is the primary agent. Make another agent primary first, then hide this one.",
    );
  if (!(change.archived ?? current.archived)) return;
  if (current.primary)
    throw new RequestError(
      "primary_agent",
      "This is the primary agent. Make another agent primary first, then archive this one.",
    );
  if (change.primary)
    throw new RequestError(
      "primary_agent",
      "The agent is archived. Restore the agent first, then make it primary.",
    );
}

/** An archive whose stops the computer could not all confirm, undone, as the member's method fails. */
function notArchived(): never {
  throw new RequestError(
    "internal_error",
    "Nothing was archived: the stop of a background task could not be confirmed. Try again.",
  );
}

/** Stores the agent's empty chat, made `at`, on its model; call inside a transaction. */
function saveChat(store: Store, agent: Agent, at = agent.createdAt): void {
  const thread = newThread(
    {
      id: agent.chatId,
      title: agent.name,
      agentId: agent.id,
      ...selectionOf(agent),
      archived: agent.archived,
      parent: null,
    },
    at,
  );
  store.append(thread.id, { type: "thread/updated", thread });
}

/** An agent's name as given, without spaces around it, checked against its limit. */
export function agentName(name: string): string {
  const trimmed = name.trim();
  const count = [...graphemes.segment(trimmed)].length;
  if (count === 0 || count > AGENT_NAME_GRAPHEMES) {
    throw new RequestError(
      "invalid_params",
      `An agent's name has 1 to ${AGENT_NAME_GRAPHEMES} characters.`,
    );
  }
  return trimmed;
}

function saveSetup(
  store: Store,
  agent: Agent,
  features?: Partial<AgentFeatures>,
  instructions?: string,
) {
  if (features !== undefined) {
    const before = agent.features ?? DEFAULT_AGENT_FEATURES;
    agent.features = { ...before, ...features };
    if (
      agent.features.learning !== before.learning ||
      agent.features.memory !== before.memory ||
      agent.features.skills !== before.skills
    )
      store.fenceLearning(agent.id);
  }
  store.saveAgent(agent);
  if (instructions !== undefined)
    store.saveInstructions(agent.id, instructions);
}

// A reply keeps its own setup. Even switching learning straight back on must not publish
// the review in progress or let one start from that reply.
function cancelStaleWork(
  store: Store,
  running: Core["running"],
  agentId: string,
  features?: Partial<AgentFeatures>,
  instructions?: string,
) {
  if (features === undefined && instructions === undefined) return;
  for (const work of running.values()) {
    if (
      work.kind === "title" ||
      store.thread(work.threadId)?.agentId !== agentId
    )
      continue;
    if (work.kind === "turn") work.skipReview = true;
    else work.controller.abort();
  }
}

function changeChatModel(
  store: Store,
  agent: Agent,
  withModel: (thread: Thread, selection: ModelSelection) => Thread,
): boolean {
  // A reset can be waiting for tasks to stop. Update the old chat until the
  // transaction replaces it, so even a failed reset keeps the new selection.
  const chat = store.thread(agent.chatId);
  if (!chat) throw new Error("Missing main chat");
  const moved = withModel(chat, agent);
  if (moved !== chat)
    store.append(chat.id, { type: "thread/updated", thread: moved });
  return chat.modelId !== moved.modelId || chat.effort !== moved.effort;
}

export function agentLife({
  store,
  clock,
  host,
  tasks,
  mcp,
  pauses,
  running,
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
  restored,
}: {
  store: Store;
  clock: Clock;
  host: HostOptions;
  tasks: Tasks;
  mcp: ReturnType<typeof mcpServers>;
  pauses: Pauses;
  running: Core["running"];
  /** The agents and threads being deleted or reset. */
  deleting: Set<string>;
  requireAgent: (agentId: string) => Agent;
  requireThread: (threadId: string) => Thread;
  /** Tells every client the agent changed. */
  notifyAgent: (agentId: string) => void;
  notifyAll: (notification: RunnerNotification) => void;
  notifyActivity: () => void;
  /** Wakes an idle agent in the thread for what waits there. */
  wake: (threadId: string) => void;
  /** The thread on `selection`, its meter to be counted for it (`withModel` in background-work.ts). */
  withModel: (thread: Thread, selection: ModelSelection) => Thread;
  stopAndSettle: (
    going: string[],
    threadIds: string[],
    failure: string,
    remove?: () => Promise<void>,
  ) => Promise<void>;
  /** The threads are deleted and committed. */
  threadsDeleted: (threads: Pick<Thread, "id" | "parent">[]) => void;
  /** The agent is active again, including when a failed archive put its flags back. */
  restored: Routines["restored"];
}) {
  /**
   * Checks a thread's `archived` change, then `check`s the rest, then makes the change: an agent's
   * chat is archived or restored with its agent (`saveAgent`), a routine's thread only with its
   * agent, and the other threads of an archived agent stay archived. Archiving then stops the thread's background tasks, whose notices wait
   * until it is restored (`stopArchived`).
   */
  async function archiveThread(
    current: Thread,
    archived: boolean | undefined,
    check: () => void,
  ): Promise<void> {
    const chatOf = checkArchive(store, current, archived);
    // A routine's thread is archived with its agent: archived alone, its runs would go on in it.
    if (
      archived !== undefined &&
      archived !== current.archived &&
      current.routineId !== undefined
    )
      throw new RequestError(
        "invalid_params",
        "A routine's thread is archived with its agent. Pause the routine to stop its runs.",
      );
    check();
    if (archived === undefined || archived === current.archived) return;
    if (chatOf !== undefined) return saveAgent(chatOf, { archived });
    saveThread({ ...current, archived });
    if (archived) await stopArchived([current.id]);
  }

  /**
   * Stops the background tasks of threads just archived; when one could not be stopped, it
   * restores those threads, and `agentId`'s archive flag with them, and the archive fails.
   */
  async function stopArchived(
    threadIds: string[],
    agentId?: string,
  ): Promise<void> {
    const stops = await Promise.allSettled(
      threadIds.map((id) => tasks.stopAll(id, "archived")),
    );
    if (stops.every(({ status }) => status === "fulfilled")) return;
    store.transaction(() => {
      if (agentId !== undefined)
        store.saveAgent({ ...requireAgent(agentId), archived: false });
      for (const id of threadIds)
        store.append(id, {
          type: "thread/updated",
          thread: { ...requireThread(id), archived: false },
        });
    });
    if (agentId !== undefined) notifyAgent(agentId);
    for (const id of threadIds) wake(id);
    if (agentId !== undefined) restored(agentId, "failedArchive");
    notArchived();
  }

  async function archiveAgent(current: Agent, threads: Thread[]) {
    if (threads.some((thread) => thread.activeTurnId !== null))
      throw new RequestError(
        "thread_busy",
        "The agent is still replying in its chat or a thread. Wait for the reply or stop it, then archive the agent.",
      );
    store.transaction(() => {
      store.saveAgent({ ...current, archived: true });
      for (const thread of threads)
        store.append(thread.id, { type: "thread/updated", thread });
    });
    notifyAgent(current.id);
    await stopArchived(
      threads.map(({ id }) => id),
      current.id,
    );
  }

  /**
   * Saves the `change` to the agent. Archiving or restoring it, and only that, does the same to every
   * one of its threads, its chat included: an archived agent's threads take no message and start
   * no turn, archiving stops their background tasks, and restoring wakes each for what waited
   * meanwhile. Fails with `thread_busy` while a turn runs in one of them. An archive sets only the
   * archive flags until the stops are done, so when one could not be stopped it puts back just those
   * flags and fails, and the rest of the change and the primary move only on success. The primary
   * agent cannot be hidden or archived, nor an archived agent made primary (`primary_agent`). Changing
   * the default moves only its main chat. Other threads already have their own selections.
   */
  async function saveAgent(
    agentId: string,
    {
      features,
      instructions,
      ...change
    }: Omit<Partial<Agent>, "features"> & {
      features?: Partial<AgentFeatures>;
      instructions?: string;
    },
  ): Promise<void> {
    const current = requireAgent(agentId);
    checkPrimary(current, change);
    const archived = change.archived ?? current.archived;
    // Another edit leaves a thread the member archived or restored alone as it is.
    const threads =
      archived === current.archived
        ? []
        : store
            .agentThreads(agentId)
            .map((id) => requireThread(id))
            .filter((thread) => thread.archived !== archived)
            .map((thread) => ({ ...thread, archived }));
    if (archived && !current.archived) await archiveAgent(current, threads);
    let primaries: string[] = [];
    let routeChanged = false;
    store.transaction(() => {
      const latest = requireAgent(agentId);
      const before =
        change.primary && !latest.primary ? takePrimary(store, agentId) : [];
      const updated = { ...latest, ...change };
      saveSetup(store, updated, features, instructions);
      if (!archived)
        for (const thread of threads)
          store.append(thread.id, { type: "thread/updated", thread });
      if (change.modelId !== undefined)
        routeChanged = changeChatModel(store, updated, withModel);
      primaries = [...before, ...settlePrimary(store, change)];
    });
    cancelStaleWork(store, running, agentId, features, instructions);
    for (const id of new Set([agentId, ...primaries])) notifyAgent(id);
    for (const thread of threads) wake(thread.id);
    if (current.archived && !archived) restored(agentId, "archive");
    else if (routeChanged) wake(current.chatId);
  }

  /** Saves the thread as it now is, in a transaction of its own. */
  function saveThread(thread: Thread): void {
    store.transaction(() =>
      store.append(thread.id, { type: "thread/updated", thread }),
    );
  }

  /**
   * Archive requests of one agent's threads, one at a time, so a second never answers while the
   * first still waits for its stops.
   */
  const archivingInTurn = keyedQueue();

  /**
   * Creates an agent with its chat once its computer exists: when the computer cannot be made,
   * there is no agent. It becomes the primary when no agent is (`settlePrimary`).
   */
  async function createAgent({
    name,
    instructions,
    color,
    selection,
  }: {
    name: string;
    instructions?: string;
    color?: AgentColor;
    selection?: ModelSelection;
  }): Promise<Agent> {
    // Checked before the computer is made, so a host without a model makes none.
    if (selection === undefined)
      throw new RequestError(
        "model_unavailable",
        "No AI model is available on the agent host yet. Ask whoever manages your YourTerms setup to add one.",
      );
    const agents = store.agents();
    const newest = agents.at(-1);
    const agent: Agent = {
      id: randomUUID(),
      name,
      color:
        color ??
        colorAt(
          newest === undefined
            ? 0
            : agentColor.options.indexOf(newest.color) + 1,
        ),
      chatId: randomUUID(),
      ...selectionOf(selection),
      compactAt: null,
      features: DEFAULT_AGENT_FEATURES,
      // Decided in the transaction below, so two agents made at once cannot both be the primary.
      primary: false,
      pinned: false,
      hidden: false,
      archived: false,
      unread: 0,
      failed: false,
      signIns: 0,
      createdAt: clock.now(),
    };
    try {
      await host.computers.forAgent(agent.id);
      // The alias may have changed or disappeared while the computer was being created.
      checkAliasTarget(store, selection);
    } catch (error) {
      console.error(`computer not created for ${agent.id}:`, error);
      await host.computers
        .remove(agent.id)
        .catch((error: unknown) =>
          console.error(`computer not removed for ${agent.id}:`, error),
        );
      if (error instanceof RequestError) throw error;
      throw new RequestError(
        "internal_error",
        "The agent's computer could not be created.",
      );
    }
    let primaries: string[] = [];
    store.transaction(() => {
      saveSetup(store, agent, undefined, instructions);
      saveChat(store, agent);
      primaries = settlePrimary(store);
    });
    for (const id of new Set([agent.id, ...primaries])) notifyAgent(id);
    return store.agent(agent.id) ?? agent;
  }

  /** Saves a change to the agent and tells every client. */
  function updateAgent(agentId: string, change: Partial<Agent>): Agent {
    const agent = { ...requireAgent(agentId), ...change };
    store.transaction(() => store.saveAgent(agent));
    notifyAgent(agentId);
    return agent;
  }

  /**
   * A turn of one of the agent's threads ended: the agent's marks are its chat's, which the
   * turn may have changed, directly or by a routine's post, so every client hears the agent again.
   */
  function turnEnded(threadId: string): void {
    const agentId = store.thread(threadId)?.agentId;
    if (agentId !== undefined && !deleting.has(agentId)) notifyAgent(agentId);
  }

  /**
   * Reads the agent's chat to its end, or with `unread` marks its newest message unread (Mark as
   * unread), which fails when it has none; tells every client.
   */
  function readChat(agentId: string, unread = false): Agent {
    const agent = requireAgent(agentId);
    if (unread) {
      requireMarkable(agentId);
      store.markUnread(agent.chatId);
    } else store.read(agent.chatId);
    notifyAgent(agentId);
    return requireAgent(agentId);
  }

  /** Refuses Mark as unread on a chat with no message from the agent to mark, writing nothing. */
  function requireMarkable(agentId: string): void {
    if (!store.canMarkUnread(requireAgent(agentId).chatId))
      throw new RequestError(
        "invalid_params",
        "This chat has no message from the agent to mark as unread.",
      );
  }

  /**
   * As Grok Bot's reset: the chat and its threads go with their files in the runner and
   * their background tasks; the agent keeps its memory, skills, settings (its model among them) and
   * the files in its computer, and gets a new empty chat.
   */
  async function resetChat(agentId: string): Promise<{ agent: Agent }> {
    await tasks.ready();
    const agent = requireAgent(agentId);
    if (agent.archived)
      throw new RequestError(
        "thread_archived",
        "The agent is archived. Restore the agent first, then try again.",
      );
    const threads = store.agentThreads(agentId);
    if (threads.some((id) => store.thread(id)?.activeTurnId != null))
      throw new RequestError(
        "thread_busy",
        "The agent is still replying in its chat or a thread. Wait for the reply or stop it, then reset the chat.",
      );
    await stopAndSettle(
      threads,
      threads,
      "The chat could not be reset; try again.",
    );
    // Read before they go, for the message each hung on.
    const deleted = threads.map((id) => ({
      id,
      parent: store.thread(id)?.parent ?? null,
    }));
    const reset = store.transaction(() => {
      // Read again: the agent may have changed while the stops were awaited, its model, its name
      // or whether it is the primary agent among them, so only what a reset owns is set.
      const latest = requireAgent(agentId);
      const changed = {
        ...latest,
        chatId: randomUUID(),
      };
      store.saveAgent(changed);
      saveChat(store, changed, clock.now());
      // An open sign-in request is no part of the chat: it moves to the new one.
      store.moveSignIns(agentId, changed.chatId);
      store.clearRoutineQuotes(agentId);
      for (const id of threads) {
        // Files stay the agent's: one sent with a message offered back may be in no computer.
        store.releaseFiles(id);
        store.deleteThread(id);
      }
      return changed;
    });
    threadsDeleted(deleted);
    notifyAgent(agentId);
    notifyActivity();
    // Read again for the new chat's marks.
    return { agent: store.agent(reset.id) ?? reset };
  }

  /**
   * The app asks the member to confirm first; a running turn has to end or be stopped before.
   * The agent goes only once its computer has gone, so a failed removal leaves both.
   */
  async function deleteAgent(agentId: string): Promise<Record<string, never>> {
    await tasks.ready();
    if (requireAgent(agentId).primary)
      throw new RequestError(
        "primary_agent",
        "This is the primary agent. Make another agent primary first, then delete this one.",
      );
    const threadIds = store.agentThreads(agentId);
    if (threadIds.some((id) => store.thread(id)?.activeTurnId != null))
      throw new RequestError(
        "thread_busy",
        "The agent is still replying in its chat or a thread. Wait for the reply or stop it, then delete the agent.",
      );
    await stopAndSettle(
      [agentId],
      threadIds,
      "The agent's computer could not be removed.",
      async () => {
        await mcp.removeAgent(agentId);
        await oneAtATime(agentId, () => host.computers.remove(agentId));
      },
    );
    store.transaction(() => store.deleteAgent(agentId));
    for (const threadId of threadIds) pauses.forget(threadId);
    notifyAll({ method: "agent/deleted", params: { agentId } });
    notifyActivity();
    return {};
  }

  return {
    archiveThread,
    saveAgent,
    saveThread,
    archivingInTurn,
    createAgent,
    updateAgent,
    turnEnded,
    readChat,
    requireMarkable,
    resetChat,
    deleteAgent,
  };
}
