// The member's changes to the host's agents, threads, messages and models, and the reads apart
// from the open threads (a page of turns, searches, files and background work): each a request,
// resolving its result, or null, or the catalogue key of why not. Part of the runner store
// (store.ts), which gives it the state and what a change removes or sets.
import {
  type Agent,
  type ClientParams,
  type ClientResult,
  errorCodes,
  type Thread,
} from "@yourterms/protocol";
import type { RunnerBridge } from "../../preload/bridge.ts";
import { failure, type MessageKey, modelChangeFailure } from "../messages.ts";
import { type OpenThread, withThreads } from "./projection.ts";
import type { RunnerState } from "./store.ts";

/** The store's changes, on its state: `get` reads it, and `store` applies what a reply brings. */
export function createChanges(
  bridge: RunnerBridge,
  get: () => RunnerState,
  store: {
    restoreReplies: (
      thread: Thread,
      page: ClientResult<"thread/turns">,
    ) => void;
    setAgent: (agent: Agent) => void;
    setOpen: (open: OpenThread) => void;
    removeThreads: (gone: Set<string>) => void;
    removeAgent: (agentId: string) => void;
  },
) {
  const { setAgent, setOpen, removeThreads, removeAgent } = store;
  /** The threads whose empty Send (`turn/resume`) is on its way. */
  const resuming = new Set<string>();

  // Every creation and change also arrives as agent/updated. If the list moved on,
  // a late reply could overwrite a later edit or bring a deleted agent back.
  function applyAgent(before: RunnerState["agents"], agent: Agent) {
    if (before === get().agents) setAgent(agent);
  }

  async function changeAgent<M extends "agent/create" | "agent/update">(
    method: M,
    params: ClientParams<M>,
  ): Promise<Agent | MessageKey> {
    const before = get().agents;
    const reply = await bridge.request(method, params);
    // New agent names no model, so the host has none an agent can be given: none at all, or none
    // switched on.
    if (
      method === "agent/create" &&
      reply.outcome === "error" &&
      reply.error.code === errorCodes.model_unavailable
    ) {
      const { connection } = get();
      return connection.state === "ready" && !connection.runner.modelReady
        ? "runner.modelNotReady"
        : "newAgent.modelOff";
    }
    if (reply.outcome !== "result")
      return modelChangeFailure(
        reply,
        params.selection,
        get(),
        "error.modelArchived",
      );
    applyAgent(before, reply.result.agent);
    return reply.result.agent;
  }

  // The compaction runs as a turn of its own, which arrives as the thread's events.
  async function compactThread(threadId: string): Promise<MessageKey | null> {
    const reply = await bridge.request("thread/compact", { threadId });
    if (reply.outcome === "result") return null;
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.thread_busy
    )
      return "context.busy";
    // After a switch to a model that reads less at once than the latest message holds.
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.text_too_long
    )
      return "context.latestTooLong";
    return failure(reply);
  }

  // An empty Send (`turn/resume`): its turn arrives as the thread's events; a refusal says
  // why. One request per thread at a time, so a second press while the first is on its way sends
  // nothing.
  async function resumeTurn(threadId: string): Promise<MessageKey | null> {
    if (resuming.has(threadId)) return null;
    resuming.add(threadId);
    const reply = await bridge
      .request("turn/resume", { threadId })
      .finally(() => resuming.delete(threadId));
    if (reply.outcome === "result") return null;
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.thread_busy
    )
      return "context.busy";
    return failure(reply);
  }

  // A thread's deletion arrives as `thread/deleted` too; the reply removes it at once.
  async function deleteThread(threadId: string): Promise<MessageKey | null> {
    const reply = await bridge.request("thread/delete", { threadId });
    if (reply.outcome !== "result")
      return reply.outcome === "error" &&
        reply.error.code === errorCodes.thread_busy
        ? "thread.deleteBusy"
        : failure(reply);
    removeThreads(new Set([threadId]));
    return null;
  }

  // Delete message: the message comes back deleted in its thread's events.
  async function deleteMessage(
    threadId: string,
    itemId: string,
  ): Promise<MessageKey | null> {
    const reply = await bridge.request("message/delete", { threadId, itemId });
    return reply.outcome === "result" ? null : failure(reply);
  }

  // The old chat and its threads go as `thread/deleted`; the agent comes with its new chat.
  async function resetChat(agentId: string): Promise<MessageKey | null> {
    const before = get().agents;
    const reply = await bridge.request("agent/resetChat", { agentId });
    if (reply.outcome !== "result")
      return reply.outcome === "error" &&
        reply.error.code === errorCodes.thread_busy
        ? "agent.resetBusy"
        : failure(reply);
    applyAgent(before, reply.result.agent);
    return null;
  }

  async function deleteAgent(agentId: string): Promise<MessageKey | null> {
    const reply = await bridge.request("agent/delete", { agentId });
    if (reply.outcome !== "result")
      return reply.outcome === "error" &&
        reply.error.code === errorCodes.thread_busy
        ? "agent.deleteBusy"
        : failure(reply);
    removeAgent(agentId);
    return null;
  }

  return {
    // The host publishes the new aliases to every window in model/listChanged before it replies.
    async alias<
      M extends
        | "model/createAlias"
        | "model/updateAlias"
        | "model/deleteAlias"
        | "model/previewAlias"
        | "model/upgradeAlias",
    >(
      method: M,
      params: ClientParams<M>,
    ): Promise<ClientResult<M> | MessageKey> {
      const reply = await bridge.request(method, params);
      if (reply.outcome === "result") return reply.result;
      if (reply.outcome === "error") {
        switch (reply.error.code) {
          case errorCodes.alias_name_taken:
            return "alias.nameTaken";
          case errorCodes.alias_in_use:
            return "alias.inUse";
          case errorCodes.alias_limit:
            return "alias.limit";
          case errorCodes.alias_busy:
            return "alias.busy";
          case errorCodes.submission_conflict:
            return "alias.reviewAgain";
        }
      }
      const target = "alias" in params ? params.alias : params;
      return "modelId" in target
        ? modelChangeFailure(reply, target, get())
        : failure(reply);
    },
    // Reply inspection is a read on demand. No part of a request goes into the thread projection.
    replyCalls(threadId: string, selected?: string) {
      // The ring asks for the latest reply once. Keep its turn when paging in either direction.
      let turnId = selected;
      return async (before?: number) => {
        const reply = await bridge.request("thread/calls", {
          threadId,
          turnId,
          before,
        });
        if (reply.outcome !== "result") return failure(reply);
        turnId = reply.result.turnId ?? undefined;
        return { rows: reply.result.calls, next: reply.result.before };
      };
    },
    async callParts(params: ClientParams<"thread/call">) {
      const reply = await bridge.request("thread/call", params);
      if (reply.outcome !== "result") return failure(reply);
      return { rows: reply.result.parts, next: reply.result.after };
    },
    /**
     * A page of a thread's turns apart from its projection (`thread/turns`), such as the page that
     * ends with a search match's turn; resolves it, or the catalogue key of why not.
     */
    async loadTurns(
      params: ClientParams<"thread/turns">,
    ): Promise<ClientResult<"thread/turns"> | MessageKey> {
      const reply = await bridge.request("thread/turns", params);
      if (reply.outcome !== "result") return failure(reply);
      const open = get().open[params.threadId];
      if (open?.thread) {
        store.restoreReplies(open.thread, reply.result);
        setOpen(withThreads(open, reply.result.threads));
      }
      return reply.result;
    },
    /** Reopen a local branch draft with the model of the conversation it continues. */
    async threadHeader(threadId: string) {
      const reply = await bridge.request("thread/headers", {
        threadIds: [threadId],
      });
      return reply.outcome === "result" ? reply.result.threads[0] : undefined;
    },
    /** A page of the Threads list of the chat `chatId` (`thread/onChat`), or why not. */
    async threadsOnChat(
      chatId: string,
      after: string | null,
      failed = false,
    ): Promise<ClientResult<"thread/onChat"> | MessageKey> {
      const reply = await bridge.request("thread/onChat", {
        chatId,
        after,
        ...(failed && { failed: true as const }),
      });
      return reply.outcome === "result" ? reply.result : failure(reply);
    },
    /**
     * The app's search: messages of one agent's threads, or of all, newest first (`message/search`);
     * resolves a page of them, or the catalogue key of why not.
     */
    async searchMessages(
      params: ClientParams<"message/search">,
    ): Promise<ClientResult<"message/search"> | MessageKey> {
      const reply = await bridge.request("message/search", params);
      return reply.outcome === "result" ? reply.result : failure(reply);
    },
    /**
     * The app's search for threads by title: of one agent, or of all, newest thread first
     * (`thread/search`); resolves a page of them, or the catalogue key of why not.
     */
    async searchThreads(
      params: ClientParams<"thread/search">,
    ): Promise<ClientResult<"thread/search"> | MessageKey> {
      const reply = await bridge.request("thread/search", params);
      return reply.outcome === "result" ? reply.result : failure(reply);
    },
    async retirements(): Promise<
      ClientResult<"model/retirements"> | MessageKey
    > {
      const reply = await bridge.request("model/retirements", {});
      return reply.outcome === "result" ? reply.result : failure(reply);
    },
    /**
     * Switches models on or off for the host's pickers (`model/setShown`); resolves null once the
     * host took it, or the catalogue key of why not. The change arrives once, as `model/updated`,
     * which the host sends before its reply.
     */
    async setModelsShown(
      modelIds: string[],
      shown: boolean,
    ): Promise<MessageKey | null> {
      const reply = await bridge.request("model/setShown", { modelIds, shown });
      return reply.outcome === "result" ? null : failure(reply);
    },
    /**
     * Saves a provider's API key on the host once the provider accepted it, or removes it with null
     * (`provider/setKey`); resolves as `setModelsShown`, the change arriving as `model/listChanged`
     * before the reply.
     */
    async setModelKey(
      providerId: string,
      key: string | null,
    ): Promise<MessageKey | null> {
      const reply = await bridge.request("provider/setKey", {
        providerId,
        key,
      });
      if (reply.outcome === "result") return null;
      // The host asks the provider first, and saves only a key it accepted.
      if (
        reply.outcome === "error" &&
        reply.error.code === errorCodes.key_refused
      )
        return "appSettings.keyRefused";
      if (
        reply.outcome === "error" &&
        reply.error.code === errorCodes.key_unchecked
      )
        return "appSettings.keyUnchecked";
      return failure(reply);
    },
    /** Creates an agent with its chat; resolves the agent, or the catalogue key of why not. */
    createAgent: (params: ClientParams<"agent/create">) =>
      changeAgent("agent/create", params),
    /**
     * Changes an agent: its name, avatar or colour, pin, hide, archive, unread or default; resolves
     * as `createAgent`.
     */
    updateAgent: (
      agentId: string,
      change: Omit<ClientParams<"agent/update">, "agentId">,
    ) => changeAgent("agent/update", { agentId, ...change }),
    /**
     * Deletes an agent with its chat, files and computer; resolves null once it is gone, or the
     * catalogue key of why not.
     */
    deleteAgent,
    /** Compacts a chat's context in a turn of its own; resolves as `deleteAgent`. */
    compactThread,
    resumeTurn,
    /** Deletes a thread on a message; resolves as `deleteAgent`. */
    deleteThread,
    /** A model change, like a rename, arrives in the thread header. */
    async setThreadModel(
      threadId: string,
      selection: ClientParams<"thread/setModel">["selection"],
    ): Promise<MessageKey | null> {
      const reply = await bridge.request("thread/setModel", {
        threadId,
        selection,
      });
      return reply.outcome === "result"
        ? null
        : modelChangeFailure(reply, selection, get());
    },
    /**
     * Rename thread… (`title`) or Mark as unread (`unread`) on a thread on a message; resolves as
     * `deleteAgent`. The change arrives as the thread's `thread/updated`.
     */
    async updateThread(
      threadId: string,
      change: Pick<ClientParams<"thread/update">, "title" | "unread">,
    ): Promise<MessageKey | null> {
      const reply = await bridge.request("thread/update", {
        threadId,
        ...change,
      });
      // The host refuses Mark as unread for a thread without a reply of its agent's to mark.
      if (
        change.unread &&
        reply.outcome === "error" &&
        reply.error.code === errorCodes.invalid_params
      )
        return "thread.markUnreadNone";
      return reply.outcome === "result" ? null : failure(reply);
    },
    deleteMessage,
    /** Empties an agent's chat and deletes its threads; resolves as `deleteAgent`. */
    resetChat,
    /** Tells the host the member opened the agent, which is then no longer unread. */
    openAgent(agentId: string): void {
      const before = get().agents;
      void bridge.request("agent/open", { agentId }).then((reply) => {
        if (reply.outcome === "result") applyAgent(before, reply.result.agent);
      });
    },
    /** Keeps a file on the host for the next message to `agentId`. */
    uploadFile: (params: ClientParams<"file/upload">) =>
      bridge.request("file/upload", params),
    /** The bytes of a file sent with a message or shared by an agent. */
    readFile: (fileId: string) => bridge.request("file/read", { fileId }),
    /**
     * A page of the chat's background tasks, newest first, for the Background work tab: with
     * `after` null every running one and the newest ended, else the ended ones before `after`.
     */
    listTasks: (threadId: string, after: string | null) =>
      bridge.request("task/list", { threadId, after }),
    /** What a background command printed so far. */
    readTaskOutput: (threadId: string, taskId: string) =>
      bridge.request("task/output", { threadId, taskId }),
  };
}
