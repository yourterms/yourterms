// The member's answers to cards, and their changes to follow-ups and background tasks. Part of the
// sends (sends.ts), on the runner store's state.
import {
  errorCodes,
  MAX_REQUEST_PAGE,
  MAX_TITLE_LENGTH,
  type RequestAnswer,
} from "@yourterms/protocol";
import type { RunnerBridge, RunnerReply } from "../../preload/bridge.ts";
import { failure, type MessageKey } from "../messages.ts";
import { savedProfile } from "../profile.ts";
import type { AnswerState, CardDraft } from "./sends.ts";
import type { RunnerState } from "./store.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * The answers and changes, on the store's state: `get` reads it and `update` changes it; `storage`
 * holds the member's profile, whose name a settled card keeps.
 */
export function createAnswers(
  bridge: RunnerBridge,
  storage: Pick<Storage, "getItem">,
  get: () => RunnerState,
  update: (change: Partial<RunnerState>) => void,
) {
  // Send now, Withdraw, Remove or Edit of a follow-up; resolves why it did not happen, or null.
  // The item shows what did from its `item/updated`.
  async function changeFollowUp(
    sent: Promise<
      RunnerReply<"followUp/steer" | "followUp/withdraw" | "followUp/return">
    >,
  ): Promise<MessageKey | null> {
    const reply = await sent;
    if (reply.outcome === "result") return null;
    return reply.outcome === "error" &&
      reply.error.code === errorCodes.not_waiting
      ? "followUp.gone"
      : failure(reply);
  }

  // Once the request shows answered, closed or withdrawn, the card shows it from the item, and its
  // draft goes with it.
  function settleAnswer(requestId: string): void {
    const { answers, cardDrafts } = get();
    if (!(requestId in answers) && !(requestId in cardDrafts)) return;
    const { [requestId]: _answer, ...otherAnswers } = answers;
    const { [requestId]: _draft, ...otherDrafts } = cardDrafts;
    update({ answers: otherAnswers, cardDrafts: otherDrafts });
  }

  function setCardDraft(requestId: string, draft: CardDraft | null): void {
    const { [requestId]: _old, ...others } = get().cardDrafts;
    update({
      cardDrafts: draft === null ? others : { ...others, [requestId]: draft },
    });
  }

  // Who settles a card, as the card keeps it: the member's name from their profile, none until
  // they set one. A name of 64 graphemes can still pass the protocol's bound in code units, which
  // would refuse the answer, so such a name goes cut between graphemes to fit.
  function settledBy(): { by?: string } {
    const { name } = savedProfile(storage);
    if (name === "") return {};
    let by = "";
    for (const { segment } of graphemes.segment(name)) {
      if (by.length + segment.length > MAX_TITLE_LENGTH) break;
      by += segment;
    }
    return by === "" ? {} : { by };
  }

  // Only the first answer or close of a request counts, so a repeat after a lost reply cannot
  // answer twice, and the runner refuses it with `request_closed`. With `answer` null the member
  // closes the request unanswered.
  async function answerRequest(
    threadId: string,
    requestId: string,
    answer: RequestAnswer | null,
  ): Promise<void> {
    const sending: AnswerState = { state: "sending", answer };
    update({ answers: { ...get().answers, [requestId]: sending } });
    const by = settledBy();
    const reply =
      answer === null
        ? await bridge.request("request/close", { threadId, requestId, ...by })
        : await bridge.request("request/answer", {
            threadId,
            requestId,
            answer,
            ...by,
          });
    // Accepted: `item/updated` settles it in a thread the window follows; in one it does not, no
    // event comes, so it settles now. A reply after that changes nothing.
    if (reply.outcome === "result") {
      if (!(threadId in get().open)) settleAnswer(requestId);
      return;
    }
    if (get().answers[requestId] !== sending) return;
    const error =
      reply.outcome === "error" &&
      reply.error.code === errorCodes.request_closed
        ? "request.closed"
        : failure(reply);
    update({
      answers: {
        ...get().answers,
        [requestId]: { state: "failed", answer, error },
      },
    });
  }

  // Close all: the requests of the threads Waiting for you lists close unanswered, those still open,
  // a page's worth per call. The cards show it from their items; the reason it did not
  // happen is the caller's to show.
  async function closeAllRequests(
    requests: { threadId: string; requestId: string }[],
  ): Promise<MessageKey | null> {
    for (let at = 0; at < requests.length; at += MAX_REQUEST_PAGE) {
      const reply = await bridge.request("request/closeAll", {
        requests: requests.slice(at, at + MAX_REQUEST_PAGE),
        ...settledBy(),
      });
      if (reply.outcome !== "result") return failure(reply);
    }
    for (const { requestId } of requests) settleAnswer(requestId);
    return null;
  }

  // The open cards of the threads Close all lists (`request/list`), a page after `after`.
  async function listRequests(threadIds: string[], after: number | null) {
    const reply = await bridge.request("request/list", {
      threadIds,
      ...(after !== null && { after }),
    });
    return reply.outcome === "result" ? reply.result : failure(reply);
  }

  // Stops one background task of the thread, or with `taskId` null all of them (Stop all); its line
  // shows it stopped from its item. The reason it did not happen is the caller's to show.
  async function stopTasks(
    threadId: string,
    taskId: string | null,
  ): Promise<MessageKey | null> {
    const reply =
      taskId === null
        ? await bridge.request("task/stopAll", { threadId })
        : await bridge.request("task/stop", { threadId, taskId });
    return reply.outcome === "result" ? null : failure(reply);
  }

  return {
    settleAnswer,
    actions: {
      /** Send now: a waiting queued message joins the running turn `turnId` at its next step. */
      steerFollowUp: (threadId: string, itemId: string, turnId: string) =>
        changeFollowUp(
          bridge.request("followUp/steer", { threadId, itemId, turnId }),
        ),
      /** Withdraws a waiting or returned follow-up, for Withdraw and Remove; resolves as `steerFollowUp`. */
      withdrawFollowUp: (threadId: string, itemId: string) =>
        changeFollowUp(
          bridge.request("followUp/withdraw", { threadId, itemId }),
        ),
      /**
       * Edit: the follow-up is not sent and is offered back, for the window to copy into the draft;
       * resolves as `steerFollowUp`.
       */
      returnFollowUp: (threadId: string, itemId: string) =>
        changeFollowUp(bridge.request("followUp/return", { threadId, itemId })),
      /**
       * Answers one of the thread's open requests, or with `answer` null closes it unanswered; the
       * request is in `answers` until it shows settled, or there with the reason when the answer or
       * close did not reach the host or was refused.
       */
      answerRequest(
        threadId: string,
        requestId: string,
        answer: RequestAnswer | null,
      ) {
        void answerRequest(threadId, requestId, answer);
      },
      /** Close all: closes the requests given that are still open; resolves with why it did not, or null. */
      closeAllRequests,
      /** Keeps what the member put into an open card, or with null lets it go. */
      setCardDraft,
      listRequests,
      /**
       * Stops one background task of the thread, or every one with `taskId` null (Stop all); resolves
       * with why it did not, or null.
       */
      stopTasks,
    },
  };
}
