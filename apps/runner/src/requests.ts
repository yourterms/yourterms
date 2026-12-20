// Cards: what the agent asks of the user (a question, a Connect card) as a `request` item that waits
// for the member while the turn goes on, so the agent goes on with what does not depend on the
// answer and cards can stack. A tool raises one by having `request` in its
// definition (tools.ts); the loop opens it with `openCard`, and the call returns at once with the
// card's ID. The member's answer or close, and the agent's withdrawal, settle it with `settleCard`;
// an answer or a close also stores a delivery, which reaches the agent as a user message in the
// turn that claims it with `claimDeliveries` (turns.ts, sends.ts and loop.ts).
import {
  type CardQuestion,
  type ErrorCode,
  type Language,
  MAX_BODY_LENGTH,
  type QuestionAnswer,
  type RequestAnswer,
  type RequestContent,
  type RequestItem,
} from "@yourterms/protocol";
import { outsideContent } from "./prompt.ts";
import type { Continuation, Store, ToolResult } from "./store.ts";

/**
 * The most cards a chat holds open at once, because the open cards ride on every thread update and
 * a checkpoint lists them all.
 */
const MAX_OPEN_CARDS = 20;

/** What the model reads when a card cannot open because the chat holds the most it may. */
export const TOO_MANY_CARDS = `${MAX_OPEN_CARDS} cards, questions and connection proposals, are already open for the user, the most at once. Wait for an answer, or withdraw a card you no longer need with withdraw_card, before you open another.`;

/**
 * Opens the card in the running turn, unless the thread already holds `MAX_OPEN_CARDS` open: then
 * it returns false and the call that asked fails instead. `result` is the call as the model made
 * it, with what the model reads at once (`receipt`), and `continuations` what the provider returned
 * with it, kept in the same transaction. The thread's `openCards` counts it from the item's
 * index row.
 */
export function openCard(
  store: Store,
  threadId: string,
  turnId: string,
  item: RequestItem,
  result: ToolResult,
  continuations: Continuation[],
): boolean {
  return store.transaction(() => {
    if (store.openCards(threadId) >= MAX_OPEN_CARDS) return false;
    store.appendComplete(threadId, turnId, item);
    store.saveToolResult(threadId, turnId, item.id, result);
    for (const row of continuations) store.saveContinuation(threadId, row);
    return true;
  });
}

/** What the call that opened a card returns to the model at once. */
export function receipt(item: RequestItem): string {
  switch (item.request.kind) {
    case "question":
      return `Question ${item.id} is now shown to the user. Their answer, or that they closed it without answering, will come as a message naming this question; until then, go on with what does not depend on it.`;
    case "questions":
      return `Questions ${item.id} are now shown to the user on one card. Their answers, or that they closed the card without answering, will come as one message naming this card; until then, go on with what does not depend on them.`;
    case "connect":
      return `Proposal ${item.id} is now shown to the user. Which server they added and whether it connected, or that they closed the proposal, will come as a message naming this proposal; until then, go on with what does not depend on it.`;
  }
}

/** How a card ends: answered by the member, closed by the member, or withdrawn by the agent. */
type Settlement =
  | {
      status: "answered";
      /** The answer as given, including the full contents of a saved answer. */
      given: RequestAnswer;
      /** What the item keeps: for a long text answer its preview and the file it is saved as. */
      kept: RequestItem["answer"];
      /** Who answered it, as their app named them. */
      by?: string;
    }
  | { status: "closed"; by?: string }
  | { status: "withdrawn" };

/**
 * Settles the open card: `item/updated` with its new status, the thread's `openCards` counted
 * again and, for an answer or a close, the delivery that tells the agent, stored before it is sent
 * and given the language of the member's connection, for a turn it wakes. A long answer's delivery
 * is held until its file is in the agent's computer (`releaseDelivery`). Call inside a
 * transaction, once the card is checked to be open.
 */
export function settleCard(
  store: Store,
  threadId: string,
  open: { turnId: string; item: RequestItem },
  settlement: Settlement,
  language: Language | null = null,
): void {
  const item: RequestItem = {
    ...open.item,
    status: settlement.status,
    answer: settlement.status === "answered" ? settlement.kept : null,
    ...(settlement.status !== "withdrawn" &&
      settlement.by !== undefined && { by: settlement.by }),
  };
  store.append(threadId, {
    type: "item/updated",
    turnId: open.turnId,
    item,
  });
  if (settlement.status === "withdrawn") return;
  const given = settlement.status === "answered" ? settlement.given : null;
  const saved =
    settlement.status === "answered" && settlement.kept?.type === "text"
      ? settlement.kept.file
      : undefined;
  store.saveDelivery(threadId, {
    itemId: item.id,
    text: deliveryText(item, given, saved?.path),
    // A finished connection is told when a turn claims it, from that turn's tools, which are fixed
    // at its start so the cached tool definitions hold.
    serverId: given?.type === "server" ? given.serverId : null,
    words: item.request.kind !== "connect" && given !== null,
    answerSize: given?.type === "text" ? given.text.length : undefined,
    held: saved !== undefined,
    language,
  });
}

/**
 * Claims for the turn the thread's deliveries waiting, in the order stored, while their text fits
 * `room` characters of the step that receives them (the step allowance less what that step holds
 * already); the rest wait for a later step or turn, each whole. `first` claims the first
 * one even past `room`, so a turn woken for deliveries always gets one. A finished connection's
 * is claimed only at a turn's start (`atStart`), and written now, from the server as the turn's
 * tools are built from it. Returns how many it claimed, their characters and the items
 * whose news they carry. Call inside a transaction.
 */
export function claimDeliveries(
  store: Store,
  threadId: string,
  turnId: string,
  { atStart, room, first }: { atStart: boolean; room: number; first: boolean },
): { count: number; used: number; itemIds: string[] } {
  const itemIds: string[] = [];
  let used = 0;
  for (;;) {
    const pending = store.nextDelivery(threadId, atStart);
    if (pending === undefined) break;
    const card = store.requestItem(threadId, pending.itemId)?.item;
    const text =
      pending.serverId === null || card === undefined
        ? pending.text
        : connectionText(store, card, pending.serverId);
    if (used + text.length > room && !(first && itemIds.length === 0)) break;
    store.claimDelivery(pending.n, turnId, text);
    itemIds.push(pending.itemId);
    used += text.length;
  }
  return { count: itemIds.length, used, itemIds };
}

/** Why an answer of the wrong kind, or of the wrong count for a card of several, is refused. */
const MISFIT = {
  code: "invalid_params",
  message: "That answer does not fit the request.",
} as const;

/** Why an answer does not fit its request, or null when it does; `serverIds` are the agent's servers. */
export function answerProblem(
  request: RequestContent,
  answer: RequestAnswer,
  serverIds: string[],
): { code: ErrorCode; message: string } | null {
  switch (request.kind) {
    case "question":
      if (answer.type === "text") return null;
      if (answer.type !== "option") return MISFIT;
      return request.options.some((option) => option.id === answer.optionId)
        ? null
        : {
            code: "invalid_params",
            message: "The question has no such option.",
          };
    case "questions":
      return answer.type === "answers"
        ? answersProblem(request, answer.answers)
        : MISFIT;
    case "connect":
      if (answer.type !== "server") return MISFIT;
      // Any server of the agent answers, also one the member changed from the proposal.
      return serverIds.includes(answer.serverId)
        ? null
        : { code: "not_found", message: "The agent has no such server." };
  }
}

/** Why a card of several questions' answers do not fit it, or null when they do. */
function answersProblem(
  { questions }: { questions: CardQuestion[] },
  answers: QuestionAnswer[],
): { code: ErrorCode; message: string } | null {
  // One answer per question, at least one not skipped: skipping them all is a close.
  if (
    answers.length !== questions.length ||
    answers.every(({ type }) => type === "skipped")
  )
    return MISFIT;
  const fits = answers.every((given, index) => {
    const question = questions[index];
    if (given.type !== "options" || question === undefined) return true;
    const ids = new Set(given.optionIds);
    return (
      ids.size === given.optionIds.length &&
      (question.multiSelect || ids.size === 1) &&
      [...ids].every((id) =>
        question.options.some((option) => option.id === id),
      )
    );
  });
  if (!fits)
    return {
      code: "invalid_params",
      message:
        "An answer names an option its question does not have, or more than it allows.",
    };
  // Typed answers together keep to what one answer in words may hold, so settling a card adds no
  // more to its stored turn than a single answer kept whole does.
  const typed = answers.reduce(
    (sum, given) => sum + (given.type === "text" ? given.text.length : 0),
    0,
  );
  return typed > MAX_BODY_LENGTH
    ? {
        code: "text_too_long",
        message: `The typed answers have ${typed} characters together, more than the ${MAX_BODY_LENGTH} a card's answers may hold.`,
      }
    : null;
}

/** Text the agent wrote on a card, as the user message that names the card quotes it: as data. */
const asWritten = (what: string, source: string, text: string) =>
  `${what}, as you wrote it:\n${outsideContent(source, text)}`;

/**
 * The user message the agent reads of a card the member answered or closed (`answer` null): the
 * runner's label naming the card, the card's own text as the agent wrote it, framed as data,
 * because it is no word of the member's, and the member's own words whole and last,
 * a long text with the path of its saved copy. A finished connection's is written when a turn
 * claims it (`connectionText`).
 */
export function deliveryText(
  { id, request }: RequestItem,
  answer: RequestAnswer | null,
  savedAt: string | undefined,
): string {
  if (request.kind === "connect")
    return answer === null
      ? `The user closed your proposal ${id} to connect "${request.server.name}" without adding the server.`
      : "";
  if (request.kind === "questions")
    return questionsText(
      id,
      request.questions,
      answer?.type === "answers" ? answer.answers : null,
    );
  const question = asWritten(
    "Your question",
    "your question",
    request.question,
  );
  if (answer === null)
    return `The user closed your question ${id} without answering.\n${question}`;
  switch (answer.type) {
    case "option":
      return `Answer to your question ${id}: the user chose one of your options.\n${question}\n${asWritten(
        "The option they chose",
        "your option",
        request.options.find((option) => option.id === answer.optionId)
          ?.label ?? "",
      )}`;
    case "text":
      return `Answer to your question ${id}.\n${question}\nThe user's answer, in their own words:\n\n${answer.text}${
        savedAt === undefined
          ? ""
          : `\n\n(This answer is also saved as a file at ${savedAt} in your computer.)`
      }`;
    case "answers":
    case "server":
      throw new Error("not an answer to one question");
  }
}

/**
 * The user message of a card of several questions the member answered or closed (`answers` null):
 * one message for the card, each question as the agent wrote it, framed as data, then its answer:
 * the options chosen, also as the agent wrote them, the member's own words as a JSON string, so a
 * typed answer ends where its quote does and cannot run into the next question, or that they
 * skipped it.
 */
function questionsText(
  id: string,
  questions: CardQuestion[],
  answers: QuestionAnswer[] | null,
): string {
  const asked = (question: CardQuestion, index: number) =>
    asWritten(`Your question ${index + 1}`, "your question", question.question);
  if (answers === null)
    return [
      `The user closed your questions ${id} without answering.`,
      ...questions.map(asked),
    ].join("\n");
  const answered = answers.filter(({ type }) => type !== "skipped").length;
  const parts = questions.map((question, index) => {
    const given = answers[index];
    if (given === undefined || given.type === "skipped")
      return `${asked(question, index)}\nThe user skipped it.`;
    if (given.type === "text")
      return `${asked(question, index)}\nThe user's answer, in their own words, as a JSON string: ${JSON.stringify(given.text)}`;
    const labels = question.options
      .filter((option) => given.optionIds.includes(option.id))
      .map((option) => option.label);
    return `${asked(question, index)}\n${
      labels.length === 1
        ? asWritten("The option they chose", "your option", labels.join(""))
        : `The options they chose, as you wrote them, as a JSON array:\n${outsideContent("your options", JSON.stringify(labels))}`
    }`;
  });
  return [
    `Answers to your questions ${id}: the user answered ${answered} of ${questions.length}${answered < questions.length ? " and skipped the rest" : ""}.`,
    ...parts,
  ].join("\n\n");
}

/**
 * What the agent reads of the server the member added for a Connect card, written when a turn
 * claims it: whether the server is connected, from its record then. Its tools reach the agent in
 * the connector list or its notice (bridge.ts).
 */
function connectionText(
  store: Store,
  { id, request }: RequestItem,
  serverId: string,
): string {
  const proposal = `your proposal ${id} to connect "${request.kind === "connect" ? request.server.name : ""}"`;
  const server = store.mcpServer(serverId);
  if (server === undefined)
    return `The user added an MCP server for ${proposal}, and has removed it since.`;
  const added = `The user added the MCP server "${server.name}" for ${proposal}.`;
  switch (server.state) {
    case "connected":
      return `${added} It is connected.`;
    case "needs_sign_in":
      return `${added} It needs the user to sign in before its tools work; they can do that in your menu.`;
    case "failed":
      return `${added} It did not connect; the reason, as the connection reported it:\n${outsideContent(`MCP server ${server.name}`, server.error ?? "")}`;
  }
}
