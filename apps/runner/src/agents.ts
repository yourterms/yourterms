// An agent's life: creating it with its chat and computer, saving a change (the primary rule, and
// archiving and restoring with its threads), resetting its chat, and deleting it.

import { randomUUID } from "node:crypto";
import {
  type Agent,
  type AgentColor,
  agentColor,
  type RunnerNotification,
  type Thread,
} from "@yourterms/protocol";
import type { mcpServers } from "./mcp.ts";
import type { Pauses } from "./pauses.ts";
import { keyedQueue } from "./queue.ts";
import { RequestError } from "./request-error.ts";
import type { Clock, HostOptions } from "./runner.ts";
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

export function agentLife({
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
}: {
  store: Store;
  clock: Clock;
  host: HostOptions | undefined;
  tasks: Tasks;
  mcp: ReturnType<typeof mcpServers>;
  pauses: Pauses;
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
  /** The thread on `modelId`, its meter to be counted for it (`withModel` in runner.ts). */
  withModel: (thread: Thread, modelId: string) => Thread;
  stopAndSettle: (
    going: string[],
    threadIds: string[],
    failure: string,
    remove?: () => Promise<void>,
  ) => Promise<void>;
  /** The threads are deleted and committed. */
  threadsDeleted: (threadIds: string[]) => void;
}) {
  /**
   * The primary rule: while an agent that is not archived exists, exactly one such agent is
   * the primary, never hidden, and the oldest of them becomes it when none is, as the first agent
   * made and one restored when every other is archived; an archived agent is never the primary.
   * The primary cannot be archived, hidden or deleted, so it moves only by `primary: true`. The
   * host applies it as it starts, to agents stored before the rule, and in the transaction of each
   * change; returns the agents it changed, for `notifyAgent`.
   */
  function settlePrimary(): string[] {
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

  /**
   * Checks a thread's `archived` change, then `check`s the rest, then makes the change: an agent's
   * chat is archived or restored with its agent (`saveAgent`), and the other threads of an archived
   * agent stay archived. Archiving then stops the thread's background tasks, whose notices wait
   * until it is restored (`stopArchived`).
   */
  async function archiveThread(
    current: Thread,
    archived: boolean | undefined,
    check: () => void,
  ): Promise<void> {
    const chatOf = checkArchive(current, archived);
    check();
    if (archived === undefined || archived === current.archived) return;
    if (chatOf !== undefined) return saveAgent(chatOf, { archived });
    saveThread({ ...current, archived });
    if (archived) await stopArchived([current.id]);
  }

  /** Checks a thread's `archived` change; returns the agent whose chat it is, if it is one. */
  function checkArchive(
    current: Thread,
    archived: boolean | undefined,
  ): string | undefined {
    const agent =
      current.agentId === null ? undefined : store.agent(current.agentId);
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
    notArchived();
  }

  /**
   * The agent `agentId` becomes the primary: the one before it no longer is. In a transaction;
   * returns the agents it changed.
   */
  function takePrimary(agentId: string): string[] {
    const before = store
      .agents()
      .filter((other) => other.primary && other.id !== agentId);
    for (const other of before) store.saveAgent({ ...other, primary: false });
    return before.map(({ id }) => id);
  }

  /**
   * Saves the `change` to the agent. Archiving or restoring it, and only that, does the same to every
   * one of its threads, its chat included: an archived agent's threads take no message and start
   * no turn, archiving stops their background tasks, and restoring wakes each for what waited
   * meanwhile. Fails with `thread_busy` while a turn runs in one of them. An archive sets only the
   * archive flags until the stops are done, so when one could not be stopped it puts back just those
   * flags and fails, and the rest of the change and the primary move only on success. The primary
   * agent cannot be hidden or archived, nor an archived agent made primary (`primary_agent`). A new
   * model goes to every thread of the agent in the same transaction, each without the meter of the
   * old model, which is counted for the new one in the background; a running turn keeps its
   * own, and each thread's next turn takes the new one.
   */
  async function saveAgent(
    agentId: string,
    change: Partial<Agent>,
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
    if (archived && threads.some((thread) => thread.activeTurnId !== null))
      throw new RequestError(
        "thread_busy",
        "The agent is still replying in its chat or a thread. Wait for the reply or stop it, then archive the agent.",
      );
    if (archived && !current.archived) {
      store.transaction(() => {
        store.saveAgent({ ...current, archived });
        for (const thread of threads)
          store.append(thread.id, { type: "thread/updated", thread });
      });
      notifyAgent(agentId);
      await stopArchived(
        threads.map(({ id }) => id),
        agentId,
      );
    }
    let primaries: string[] = [];
    store.transaction(() => {
      const latest = requireAgent(agentId);
      const before =
        change.primary && !latest.primary ? takePrimary(agentId) : [];
      store.saveAgent({ ...latest, ...change });
      if (!archived)
        for (const thread of threads)
          store.append(thread.id, { type: "thread/updated", thread });
      if (change.modelId !== undefined && change.modelId !== latest.modelId)
        moveThreads(agentId, change.modelId);
      primaries = [...before, ...settlePrimary()];
    });
    for (const id of new Set([agentId, ...primaries])) notifyAgent(id);
    for (const thread of threads) wake(thread.id);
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

  /**
   * Puts every thread of the agent on `modelId`, those a reset is deleting too, whose replacement
   * chat takes the agent's model; in a transaction.
   */
  function moveThreads(agentId: string, modelId: string): void {
    for (const id of store.agentThreads(agentId)) {
      const thread = store.thread(id);
      const moved = thread && withModel(thread, modelId);
      if (moved !== thread && moved !== undefined)
        store.append(id, { type: "thread/updated", thread: moved });
    }
  }

  /** Saves the thread as it now is, in a transaction of its own. */
  function saveThread(thread: Thread): void {
    store.transaction(() =>
      store.append(thread.id, { type: "thread/updated", thread }),
    );
  }

  /**
   * Archive requests of one agent's threads (or of a thread without an agent, by its ID), one at a
   * time, so a second never answers while the first still waits for its stops.
   */
  const archivingInTurn = keyedQueue();

  /** An archive whose stops the computer could not all confirm, undone, as the member's method fails. */
  function notArchived(): never {
    throw new RequestError(
      "internal_error",
      "Nothing was archived: the stop of a background task could not be confirmed. Try again.",
    );
  }

  /** Stores the agent's empty chat, made `at`, on its model; call inside a transaction. */
  function saveChat(agent: Agent, at = agent.createdAt): void {
    const thread = newThread(
      {
        id: agent.chatId,
        title: agent.name,
        projectId: null,
        agentId: agent.id,
        modelId: agent.modelId,
        archived: agent.archived,
        parent: null,
      },
      at,
    );
    store.append(thread.id, { type: "thread/updated", thread });
  }

  /**
   * Creates an agent with its chat once its computer exists: when the computer cannot be made,
   * there is no agent. It becomes the primary when no agent is (`settlePrimary`).
   */
  async function createAgent({
    name,
    color,
    modelId,
  }: {
    name: string;
    color?: AgentColor;
    modelId?: string;
  }): Promise<Agent> {
    // Checked before the computer is made, so a host without a model makes none.
    if (modelId === undefined)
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
      modelId,
      compactAt: null,
      // Decided in the transaction below, so two agents made at once cannot both be the primary.
      primary: false,
      pinned: false,
      hidden: false,
      archived: false,
      unread: false,
      failed: false,
      createdAt: clock.now(),
    };
    try {
      await host?.computers.forAgent(agent.id);
    } catch (error) {
      console.error(`computer not created for ${agent.id}:`, error);
      await host?.computers
        .remove(agent.id)
        .catch((error: unknown) =>
          console.error(`computer not removed for ${agent.id}:`, error),
        );
      throw new RequestError(
        "internal_error",
        "The agent's computer could not be created.",
      );
    }
    let primaries: string[] = [];
    store.transaction(() => {
      store.saveAgent(agent);
      saveChat(agent);
      primaries = settlePrimary();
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
   * The turn `turnId` of the thread ended: its agent, if it has one, is unread until the member
   * opens it, unless the turn was silent, and failed when the turn was its chat's and
   * failed. A failure before it stays: a turn on the member's message cleared it as it started. A
   * background task that failed marks no agent: the agent hears of it and handles it, so nothing
   * waits on the member, and Activity lists it.
   */
  function turnEnded(threadId: string, turnId: string): void {
    const agentId = store.thread(threadId)?.agentId;
    const turn = store.turnHeader(turnId)?.turn;
    if (agentId == null || (turn !== undefined && "silent" in turn)) return;
    const agent = store.agent(agentId);
    if (agent === undefined || deleting.has(agentId)) return;
    const failed =
      agent.failed || (agent.chatId === threadId && turn?.status === "failed");
    if (!agent.unread || failed !== agent.failed)
      updateAgent(agentId, { unread: true, failed });
  }

  /** An agent's name as given, without spaces around it, checked against its limit. */
  function agentName(name: string): string {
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
    const reset = store.transaction(() => {
      // Read again: the agent may have changed while the stops were awaited, its model, its name
      // or whether it is the primary agent among them, so only what a reset owns is set.
      const latest = requireAgent(agentId);
      const changed = {
        ...latest,
        chatId: randomUUID(),
        unread: false,
        failed: false,
      };
      for (const id of threads) {
        // Files stay the agent's: one sent with a message offered back may be in no computer.
        store.releaseFiles(id);
        store.deleteThread(id);
      }
      store.saveAgent(changed);
      saveChat(changed, clock.now());
      return changed;
    });
    threadsDeleted(threads);
    notifyAgent(agentId);
    notifyActivity();
    return { agent: reset };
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
        await host?.computers.remove(agentId);
      },
    );
    store.transaction(() => store.deleteAgent(agentId));
    for (const threadId of threadIds) pauses.forget(threadId);
    notifyAll({ method: "agent/deleted", params: { agentId } });
    notifyActivity();
    return {};
  }

  // Agents stored before the primary rule, or by an older runner, follow it before any client
  // reads them.
  if (host !== undefined) store.transaction(() => settlePrimary());

  return {
    archiveThread,
    saveAgent,
    saveThread,
    archivingInTurn,
    createAgent,
    updateAgent,
    turnEnded,
    agentName,
    resetChat,
    deleteAgent,
  };
}
