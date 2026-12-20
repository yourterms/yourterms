// The member's messages: a new thread, a message to a thread, which may become a follow-up of the
// turn it was sent during, the follow-ups' Send now, Withdraw and Edit, Compact and an empty Send;
// with the checks each makes before its turn is accepted.

import { randomUUID } from "node:crypto";
import {
  type AgentFile,
  bodyPreview,
  type ClientParams,
  type ClientResult,
  type FollowUpItem,
  type Item,
  type Language,
  MAX_BODY_LENGTH,
  type MessageRef,
  submissionPayload,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import type { ThreadNaming } from "./background-work.ts";
import { type ChatRequests, parentItem } from "./chat-request.ts";
import type { Handlers } from "./clients.ts";
import { type ConfiguredModel, stepAllowance } from "./counting.ts";
import {
  charactersOf,
  dismissReturned,
  followUpsFull,
  messageFiles,
  settleFollowUp,
  type Waiting,
} from "./follow-ups.ts";
import { type Forward, forwardOf, quotedLength } from "./forward.ts";
import type { ModelRules } from "./model-rules.ts";
import { RequestError } from "./request-error.ts";
import { claimDeliveries } from "./requests.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import { digestOf, newThread, titleOf } from "./store.ts";
import { type StartOptions, type TurnStarts, turnFiles } from "./turns.ts";

/** What a message sent with `turn/start` carries (`sentIn`). */
type Sent = {
  forward?: Forward;
  attachments: AgentFile[] | undefined;
  /** What the model reads of it, a forwarded message's text included. */
  characters: number;
};

export type SendChecks = ReturnType<typeof sendChecks>;

/** The checks and records every message's method shares. */
export function sendChecks({
  store,
  sharing,
}: Pick<Core, "store"> & Pick<Parts, "sharing">) {
  /** The files to attach to a message in a thread of `agentId`: uploaded for that agent. */
  function attachmentsOf(
    agentId: string,
    ids: string[] | undefined,
  ): AgentFile[] | undefined {
    if (ids === undefined) return undefined;
    return ids.map((id) => {
      const stored = store.fileRecord(id);
      if (stored === undefined || stored.agentId !== agentId)
        throw new RequestError("not_found", "No such file for this agent.");
      return stored.file;
    });
  }

  /** Keeps a forward's copies of its files, as uploads its message then sends. */
  function keepCopies(agentId: string, forward: Forward | undefined) {
    for (const { file, data } of forward?.copies ?? [])
      store.saveFile(agentId, file, data, null);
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
   * A new turn with the member's message. A message longer than `MAX_BODY_LENGTH` is saved as a
   * file, which reaches the agent's computer with the attachments as the turn starts:
   * the item holds its preview, and `saved` the file to keep with the turn.
   */
  function newTurn(
    submissionId: string,
    modelId: string,
    text: string,
    attachments: AgentFile[] | undefined,
    now: number,
    alsoInChat = false,
    forwarded?: Forward["forwarded"],
  ): { turn: Turn; saved?: { file: AgentFile; data: Uint8Array } } {
    const kept = keptText(text, "message.txt");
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
    if (message?.type !== "userMessage") return;
    store.claimFiles(thread.id, message.attachments ?? []);
    if (saved !== undefined) {
      store.saveFile(thread.agentId, saved.file, saved.data, thread.id);
      store.indexText(thread.id, message.id, text);
    }
    if (alsoToChat) sharing.reply(thread, message, text, turn.startedAt);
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
  return {
    attachmentsOf,
    keepCopies,
    repeatedSubmission,
    newTurn,
    keepMessage,
    requireRoom,
  };
}

/** `thread/start`: a thread on a message of the agent's chat, or one started with its own message. */
export function threadStartMethod({
  store,
  clock,
  deleting,
  sharing,
  requireThread,
  requireAgent,
  requireModel,
  requireFits,
  nameThread,
  acceptTurn,
  attachmentsOf,
  repeatedSubmission,
  newTurn,
  keepMessage,
}: Pick<Core, "store" | "clock" | "deleting"> &
  Pick<Parts, "sharing"> &
  Pick<Lookups, "requireThread" | "requireAgent"> &
  Pick<ModelRules, "requireModel" | "requireFits"> &
  Pick<ThreadNaming, "nameThread"> &
  Pick<TurnStarts, "acceptTurn"> &
  Pick<
    SendChecks,
    "attachmentsOf" | "repeatedSubmission" | "newTurn" | "keepMessage"
  >) {
  /** The model a new thread runs on: its agent's, which must not be archived. */
  function newThreadModel(agentId: string): ConfiguredModel {
    const agent = requireAgent(agentId);
    if (agent.archived)
      throw new RequestError(
        "thread_archived",
        "The agent is archived. Restore the agent first, then try again.",
      );
    return requireModel(agent.modelId);
  }

  /** The message a new thread hangs on, checked: every thread hangs on a message of its agent's chat. */
  function parentOf(
    agentId: string,
    { parent }: ClientParams<"thread/start">,
  ): MessageRef {
    if (parent === undefined)
      throw new RequestError(
        "invalid_params",
        "Start a thread from a message in the agent's chat, with Reply in thread.",
      );
    requireForkPoint(agentId, parent);
    return parent;
  }

  /**
   * Checks a Start a thread: `chat` is the agent's chat, which takes no message on its own
   * here and no new thread while it is reset. Returns the place the thread hangs on: the new
   * message `itemId` in that chat.
   */
  function startIn(
    agentId: string,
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
    if (store.agent(agentId)?.chatId !== chat)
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
  function requireForkPoint(agentId: string, parent: MessageRef): void {
    // A chat being reset takes no new thread, whose records the reset would miss.
    if (deleting.has(parent.threadId))
      throw new RequestError(
        "not_found",
        "The chat is being reset. Continue in the new chat once it opens.",
      );
    if (store.agent(agentId)?.chatId !== parent.threadId)
      throw new RequestError(
        "invalid_params",
        "Start a thread from a message in the agent's chat, with Reply in thread.",
      );
    const message = parentItem(store, parent);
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
    // A routine's line and a run's quote belong to the routine's own thread, which the host makes.
    if (
      message.item.type === "routine" ||
      (message.item.type === "agentMessage" && message.item.routine?.threadId)
    )
      throw new RequestError(
        "invalid_params",
        "That belongs to a routine, whose thread is its own. Open it to continue.",
      );
  }
  return {
    "thread/start": (params, connection) => {
      const repeat = repeatedSubmission({ method: "thread/start", params });
      if (repeat !== undefined) return repeat;
      const { agentId } = params;
      const model = newThreadModel(agentId);
      const modelId = model.id;
      requireFits(params.text.length, model, "That message");
      const attachments = attachmentsOf(agentId, params.attachments);
      const now = clock.now();
      const { turn, saved } = newTurn(
        params.submissionId,
        modelId,
        params.text,
        attachments,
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
  } satisfies Partial<Handlers>;
}

/** `turn/start`: a message to a thread, a new turn's or a follow-up of the turn it was sent during. */
export function turnStartMethod({
  store,
  clock,
  models,
  requireThread,
  requireAgent,
  isChat,
  requireModel,
  requireFits,
  acceptTurn,
  attachmentsOf,
  keepCopies,
  repeatedSubmission,
  newTurn,
  keepMessage,
  requireRoom,
}: Pick<Core, "store" | "clock" | "models"> &
  Pick<Lookups, "requireThread" | "requireAgent" | "isChat"> &
  Pick<ModelRules, "requireModel" | "requireFits"> &
  Pick<TurnStarts, "acceptTurn"> &
  Pick<
    SendChecks,
    | "attachmentsOf"
    | "keepCopies"
    | "repeatedSubmission"
    | "newTurn"
    | "keepMessage"
    | "requireRoom"
  >) {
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
    requireAgent(current.agentId);
    const { text, saved } = keptText(params.text, "message.txt");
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
      store.claimFiles(current.id, attachments ?? []);
      if (saved !== undefined)
        store.saveFile(current.agentId, saved.file, saved.data, current.id);
      store.saveReceipt(params.submissionId, {
        digest: digestOf(submissionPayload({ method: "turn/start", params })),
        threadId: current.id,
        turnId,
      });
    });
    return { threadId: current.id, turnId };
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
  return {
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
      requireAgent(thread.agentId);
      const now = clock.now();
      const { turn, saved } = newTurn(
        params.submissionId,
        model.id,
        params.text,
        attachments,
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
  } satisfies Partial<Handlers>;
}

/** The follow-ups' Send now, Withdraw and Edit, Compact and an empty Send. */
export function followUpMethods({
  store,
  clock,
  requireThread,
  requireAgent,
  modelOf,
  requireModel,
  requireFits,
  requestOf,
  acceptTurn,
  requireRoom,
}: Pick<Core, "store" | "clock"> &
  Pick<Lookups, "requireThread" | "requireAgent"> &
  Pick<ModelRules, "modelOf" | "requireModel" | "requireFits"> &
  Pick<ChatRequests, "requestOf"> &
  Pick<TurnStarts, "acceptTurn"> &
  Pick<SendChecks, "requireRoom">) {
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
    requireAgent(current.agentId);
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
  return {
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
  } satisfies Partial<Handlers>;
}

/**
 * A member's text as an item keeps it: text longer than `MAX_BODY_LENGTH` is kept as its preview,
 * and `saved` as the file `name` in the attachments folder, as an upload would be.
 */
export function keptText(
  text: string,
  name: string,
): { text: string; saved?: { file: AgentFile; data: Uint8Array } } {
  if (text.length <= MAX_BODY_LENGTH) return { text };
  const data = new TextEncoder().encode(text);
  return {
    text: bodyPreview(text),
    saved: { file: attachmentFile(name, data.length, "text/plain"), data },
  };
}

/** A file in the attachments folder, in a folder of its own, so no upload replaces another's file. */
export function attachmentFile(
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
