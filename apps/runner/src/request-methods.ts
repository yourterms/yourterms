// The protocol's methods for a thread's requests to the member (cards) and its background tasks,
// with the file a long answer is kept in.
import {
  type AgentFile,
  bodyPreview,
  MAX_BODY_LENGTH,
  MAX_LISTED_TASKS,
  MAX_REQUEST_PAGE,
  type RequestAnswer,
  type RequestItem,
  type Thread,
} from "@yourterms/protocol";
import type { Handlers } from "./clients.ts";
import type { ConfiguredModel } from "./counting.ts";
import type { ModelRules } from "./model-rules.ts";
import { RequestError } from "./request-error.ts";
import { answerProblem, deliveryText, settleCard } from "./requests.ts";
import type { Core, Lookups, Parts } from "./runner.ts";
import { keptText } from "./sends.ts";
import type { TurnWakes } from "./turns.ts";

/** How much of each end of a background command's log `task/output` reads, in bytes. */
const OUTPUT_READ = 64 * 1024;

/** How much of each end of a long log `task/output` gives, in UTF-16 code units, as a preview does. */
const PREVIEW_CHARACTERS = 4000;

/**
 * The methods, and `releaseAnswer`, which the runner's start also calls for the long answers a lost
 * process left without their file.
 */
export function requestMethods({
  store,
  models,
  closing,
  mcp,
  tasks,
  requireThread,
  requireAgent,
  computerOf,
  requireModel,
  requireFits,
  wake,
}: Pick<Core, "store" | "models" | "closing"> &
  Pick<Parts, "mcp" | "tasks"> &
  Pick<Lookups, "requireThread" | "requireAgent" | "computerOf"> &
  Pick<ModelRules, "requireModel" | "requireFits"> &
  Pick<TurnWakes, "wake">) {
  /** The IDs of the agent's MCP servers. */
  function serverIdsOf(agentId: string): string[] {
    return mcp.list(agentId).map((server) => server.id);
  }

  /** The thread's open card with that ID, for the member to answer or close. */
  function requireOpenCard(thread: Thread, requestId: string) {
    const card = store.requestItem(thread.id, requestId);
    if (card === undefined)
      throw new RequestError(
        "not_found",
        "No request with that ID in the thread.",
      );
    requireAgent(thread.agentId);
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
    if (closing() || store.thread(threadId) === undefined) return;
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
  const methods = {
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
          {
            status: "answered",
            given: params.answer,
            kept: answer,
            ...(params.by !== undefined && { by: params.by }),
          },
          connection.language,
        );
      });
      cardsSettled(current);
      if (saved !== undefined) await releaseAnswer(current.id, card.item.id);
      return {};
    },

    // A skip: the agent is told the member closed the card without answering.
    "request/close": ({ threadId, requestId, by }, connection) => {
      const thread = requireThread(threadId);
      const card = requireOpenCard(thread, requestId);
      store.transaction(() =>
        settleCard(
          store,
          threadId,
          card,
          { status: "closed", ...(by !== undefined && { by }) },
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
    "request/closeAll": ({ requests, by }, connection) => {
      const threads = new Map<string, Thread>();
      for (const { threadId } of requests) {
        const thread = store.thread(threadId);
        if (thread === undefined || threads.has(threadId)) continue;
        requireAgent(thread.agentId);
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
              { status: "closed", ...(by !== undefined && { by }) },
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
      requireAgent(thread.agentId);
      await tasks.stop(threadId, taskId).catch(notStopped);
      return {};
    },

    // Stop all stops the chat's running background tasks, not its turn or its cards.
    "task/stopAll": async ({ threadId }) => {
      const thread = requireThread(threadId);
      requireAgent(thread.agentId);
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
      if (task?.type !== "task" || task.log === null)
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
  } satisfies Partial<Handlers>;
  return { releaseAnswer, methods };
}

/**
 * An answer as the request item keeps it: a text answer longer than `MAX_BODY_LENGTH` is saved as
 * a file, as a long message is, copied into the agent's computer before it is kept.
 */
function keptAnswer(
  agentId: string,
  answer: RequestAnswer,
): {
  answer: NonNullable<RequestItem["answer"]>;
  /** The file to keep, with the agent it belongs to; none for an answer kept whole. */
  saved?: { agentId: string; file: AgentFile; data: Uint8Array };
} {
  if (answer.type !== "text") return { answer };
  const { text, saved } = keptText(answer.text, "answer.txt");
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
