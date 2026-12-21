// What the member sends from the window: messages, with the journal that keeps the ones the runner
// has not confirmed (journal.ts), Stop (stops.ts), answers to cards, and the changes to follow-ups
// and tasks (answers.ts); and what the window shows of them. Part of the runner store (store.ts),
// which gives it the state.
import {
  type ClientParams,
  errorCodes,
  type FollowUpItem,
  type ForwardedMessage,
  MAX_ATTACHMENTS,
  type QuestionAnswer,
  type RequestAnswer,
  type Thread,
  type ThreadEvent,
  type ThreadSnapshot,
  type Turn,
} from "@yourterms/protocol";
import type { RunnerBridge } from "../../preload/bridge.ts";
import { type MessageKey, requestErrorKey, t } from "../messages.ts";
import type { SentFile } from "../viewer/store.ts";
import { createAnswers } from "./answers.ts";
import { createJournal } from "./journal.ts";
import { createStops } from "./stops.ts";
import type { RunnerState } from "./store.ts";

/** The draft identifies a start until the host has assigned its own thread ID. */
type SubmissionRequest =
  | { method: "turn/start"; params: ClientParams<"turn/start"> }
  | {
      method: "thread/start";
      draftId: string;
      chatId: string;
      params: ClientParams<"thread/start">;
    };

function placeOf(request: SubmissionRequest): string {
  return request.method === "turn/start"
    ? request.params.threadId
    : request.draftId;
}

/** Whether the send forwards a message, or a forward again. */
function forwards({ method, params }: SubmissionRequest): boolean {
  return (
    method === "turn/start" &&
    (params.forward !== undefined || params.forwardAgain !== undefined)
  );
}

/** The send as the member wrote it, to put back in the same composer. */
export function draftOf(submission: Submission): string {
  return submission.typed ?? submission.request.params.text;
}

export type SubmissionStatus =
  | { state: "sending" }
  | {
      state: "accepted";
      threadId: string;
      turnId: string;
      /**
       * Accepted while its thread was open, and the thread has not shown the turn since. A
       * snapshot clears it: it covers every turn accepted before it, on its page or an earlier one.
       */
      starting: boolean;
    }
  /** The runner refused it and recorded nothing; sending the text again is a new submission. */
  | { state: "rejected"; error: { code: number; message: string } }
  /** Never reached the runner; `retryDelivery` sends it as it is. */
  | { state: "notSent" }
  /** Sent without an answer, so it may have run; `retryDelivery` repeats it with the same ID. */
  | { state: "uncertain" }
  /** Stop withdrew it before the runner accepted it: nothing was created, and it never will be. */
  | { state: "withdrawn" };

export type Submission = {
  id: string;
  /** Frozen when the user sends; a retried delivery repeats exactly this. */
  request: SubmissionRequest;
  /**
   * Sent while a turn ran in its chat, so the runner keeps it as a follow-up of that turn (a steer
   * or queued): it shows above the input field once accepted, not as a send in the transcript.
   */
  followUp?: true;
  /**
   * The files it sends, as the host keeps them, so the transcript shows them while it is on its way
   * and Put back can give them back to a draft.
   */
  files?: SentFile[];
  /** A forward's card (Forward message…), shown with it while it is on its way. */
  forwarded?: ForwardedMessage;
  /**
   * Not delivered, and the member sent again in its chat since: it waits above the input
   * field, Not sent, with Put back and Remove, instead of in the transcript.
   */
  behind?: true;
  /**
   * What the member typed, when `request` sends it as an attached file because the model could
   * not read it at once (`sendAsFile`); the chat shows it and gives it back as the member's text.
   */
  typed?: string;
  status: SubmissionStatus;
  /** When the member sent it, which the transcript dates it by while it waits; absent from older journals. */
  sentAt?: number;
  /**
   * Stop was pressed before the runner named the turn, and where it landed is not known yet.
   * It ends `withdrawn`, or `accepted` with the turn in `RunnerState.stopping`.
   */
  stopping: boolean;
};

/**
 * The member's answer to a request, or with `answer` null their closing it, while the runner has
 * not shown the request settled: `sending` until its `item/updated` arrives, or `failed` with
 * the reason, so the card can be answered or closed again.
 */
export type AnswerState =
  | { state: "sending"; answer: RequestAnswer | null }
  | { state: "failed"; answer: RequestAnswer | null; error: MessageKey };

/**
 * What the member has put into an open card and not sent yet, kept by the store per card, so it
 * outlives the request box's Collapse, Previous and Next, and leaving the conversation: a
 * question's own answer as typed, or a card of several questions' step and answers.
 */
export type CardDraft =
  | { type: "question"; text: string }
  | { type: "questions"; step: number; answers: (QuestionAnswer | null)[] };

/** The name of the file a message too long for the model goes in (`sendAsFile`). */
const LONG_MESSAGE_FILE = "message.txt";

/**
 * The store's sends, on its state: `get` reads it and `update` changes it. `newId` makes submission
 * IDs; `storage` (the window's `localStorage`) keeps the sends the runner has not confirmed, so they
 * survive a restart.
 */
export function createSends(
  bridge: RunnerBridge,
  newId: () => string,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  get: () => RunnerState,
  update: (change: Partial<RunnerState>) => void,
) {
  const { saveJournal, setSubmissions, savedSubmissions } = createJournal(
    storage,
    get,
    update,
  );

  function changeSubmission(id: string, change: Partial<Submission>): void {
    const submission = get().submissions[id];
    if (!submission) return;
    const { request } = submission;
    const { status } = change;
    const submissions = {
      ...get().submissions,
      [id]: { ...submission, ...change },
    };
    if (
      request.method === "thread/start" &&
      status?.state === "accepted" &&
      submission.status.state !== "accepted"
    ) {
      const { chatId, draftId } = request;
      bindEarlierSends(submissions, draftId, status.threadId);
      update({
        started: {
          ...get().started,
          [draftId]: { chatId, threadId: status.threadId },
        },
      });
    }
    setSubmissions(submissions);
  }

  function setStatus(id: string, status: SubmissionStatus): void {
    changeSubmission(id, { status });
  }

  // Deletion and chat reset also discard the local sends that no longer have a composer.
  function forget(gone: Set<string>): void {
    const submissions = Object.entries(get().submissions);
    const kept = submissions.filter(
      ([, { request }]) =>
        !gone.has(placeOf(request)) &&
        !(request.method === "thread/start" && gone.has(request.chatId)),
    );
    if (kept.length !== submissions.length)
      setSubmissions(Object.fromEntries(kept));
  }

  // A follow-up's send is accepted by its item in a snapshot, waiting or long settled: in a loaded
  // turn, or live before them.
  function settleFollowUps({ thread, turns, live }: ThreadSnapshot): void {
    const all = [
      ...turns.flatMap((turn) =>
        turn.items.map((item) => ({ turnId: turn.id, item })),
      ),
      ...live,
    ];
    for (const { turnId, item } of all)
      if (item.type === "followUp") settleFollowUp(thread.id, turnId, item);
  }

  // A message sent while a turn ran is accepted once its follow-up shows up in the thread, also
  // when the runner's answer is still on the way or was lost.
  function settleFollowUp(
    threadId: string,
    turnId: string,
    item: FollowUpItem,
  ): void {
    const status = get().submissions[item.submissionId]?.status.state;
    if (status === "sending" || status === "uncertain")
      setStatus(item.submissionId, {
        state: "accepted",
        threadId,
        turnId,
        starting: false,
      });
  }

  // The thread as the window knows it: open, or in the list (an idle thread on a message is only
  // in the list while it was busy).
  function threadOf(threadId: string): Thread | undefined {
    const { open, threads } = get();
    return (
      open[threadId]?.thread ?? threads.find((other) => other.id === threadId)
    );
  }

  const answers = createAnswers(bridge, storage, get, update);
  const stops = createStops(bridge, get, update, {
    changeSubmission,
    accept,
    threadOf,
  });

  function accept(id: string, threadId: string, turnId: string): void {
    // Starting… until the open thread shows the turn. A thread opened later has it on its first
    // page or an earlier one, or catches up through its `turn/started`.
    const open = get().open[threadId];
    const starting =
      open !== undefined && !open.turns.some((turn) => turn.id === turnId);
    setStatus(id, { state: "accepted", threadId, turnId, starting });
  }

  // A send is accepted once its turn shows up in the thread, whether its answer is still on the
  // way (the event can come first) or was lost.
  function settleSends(threadId: string, turns: Turn[]): void {
    for (const turn of turns) {
      const status = get().submissions[turn.submissionId]?.status;
      if (
        status?.state === "sending" ||
        status?.state === "uncertain" ||
        (status?.state === "accepted" && status.starting)
      ) {
        // A start saved by an earlier app also put its opening message in the chat. The
        // chat's turn carries the same submission ID, but the reply belongs to the branch.
        const [top] = turn.items;
        setStatus(turn.submissionId, {
          state: "accepted",
          threadId:
            top?.type === "userMessage"
              ? (top.startedThread ?? threadId)
              : threadId,
          turnId: turn.id,
          starting: false,
        });
      }
    }
  }

  // After a snapshot of the thread, none of its accepted sends is starting.
  function settleStarting(threadId: string): void {
    for (const { id, status } of Object.values(get().submissions))
      if (
        status.state === "accepted" &&
        status.threadId === threadId &&
        status.starting
      )
        setStatus(id, { ...status, starting: false });
  }

  // Throws when the send could not be saved, as when the window's storage is full: then nothing
  // changes and nothing leaves, so the same text can be sent again once there is room.
  function submit(
    request: SubmissionRequest,
    followUp = false,
    files: Submission["files"] = [],
    forwarded?: ForwardedMessage,
  ): string {
    const id = request.params.submissionId;
    const submissions = previousSends(get().submissions, placeOf(request));
    submissions[id] = {
      id,
      request,
      status: { state: "sending" },
      sentAt: Date.now(),
      stopping: false,
      ...(followUp && { followUp: true }),
      ...(files.length > 0 && { files }),
      ...(forwarded !== undefined && { forwarded }),
    };
    saveJournal(submissions);
    update({ submissions });
    void deliver(id);
    return id;
  }

  async function deliver(id: string): Promise<void> {
    const submission = get().submissions[id];
    if (!submission) return;
    setStatus(id, { state: "sending" });
    const { request } = submission;
    const reply =
      request.method === "turn/start"
        ? await bridge.request("turn/start", request.params)
        : await bridge.request("thread/start", request.params);
    // Its turn may have shown up meanwhile, which settled it: a lost answer changes nothing then.
    if (
      reply.outcome !== "result" &&
      get().submissions[id]?.status.state !== "sending"
    )
      return;
    // A forward carries no files of its own, so its refusal stands, for its dialog to say.
    if (
      reply.outcome === "error" &&
      reply.error.code === errorCodes.text_too_long &&
      !forwards(request) &&
      (await sendAsFile(id, submission.request))
    )
      return;
    switch (reply.outcome) {
      case "result":
        accept(id, reply.result.threadId, reply.result.turnId);
        break;
      case "error":
        setStatus(
          id,
          reply.error.code === errorCodes.submission_withdrawn
            ? { state: "withdrawn" }
            : { state: "rejected", error: reply.error },
        );
        break;
      case "notSent":
        setStatus(id, { state: "notSent" });
        break;
      case "noReply":
        setStatus(id, { state: "uncertain" });
        break;
    }
  }

  // In an agent's chat, a message longer than the model reads at once goes as an attached file,
  // as claude.ai does with a long paste: the file holds the text byte for byte, and the
  // message says in a line that it is the member's message, because the agent sees an attachment
  // only as a path in a list and reads its contents as outside content. The same submission goes
  // again, since the runner recorded nothing of the refused one. Resolves false where no file can
  // go, a message that already has the most files, so the refusal stands.
  async function sendAsFile(
    id: string,
    request: SubmissionRequest,
  ): Promise<boolean> {
    const agentId =
      request.method === "thread/start"
        ? request.params.agentId
        : threadOf(request.params.threadId)?.agentId;
    const files = request.params.attachments ?? [];
    if (!agentId || files.length >= MAX_ATTACHMENTS) return false;
    const typed = request.params.text;
    const upload = await bridge.request("file/upload", {
      agentId,
      name: LONG_MESSAGE_FILE,
      mediaType: "text/plain",
      data: utf8Base64(typed),
    });
    // Stop withdrew it meanwhile.
    if (get().submissions[id]?.status.state !== "sending") return true;
    if (upload.outcome !== "result") {
      setStatus(
        id,
        upload.outcome === "error"
          ? { state: "rejected", error: upload.error }
          : { state: "notSent" },
      );
      return true;
    }
    const sent = {
      text: fileText(request, typed),
      attachments: [...files, upload.result.file.id],
    };
    changeSubmission(id, {
      typed,
      // The same method with the new text and files.
      request: {
        ...request,
        params: { ...request.params, ...sent },
      } as SubmissionRequest,
    });
    void deliver(id);
    return true;
  }

  // What an event of an open thread settles: a send by its turn, a Stop by the thread's end of
  // it, an answer by its request's change, a follow-up's send by its item.
  function settleEvent(threadId: string, event: ThreadEvent): void {
    if (event.type === "turn/started") settleSends(threadId, [event.turn]);
    if (event.type === "thread/updated") stops.settleStops(event.thread);
    if (event.type === "item/updated") answers.settleAnswer(event.item.id);
    if (event.type === "item/completed" && event.item.type === "followUp")
      settleFollowUp(threadId, event.turnId, event.item);
  }

  // What a snapshot of a thread settles: its sends, follow-ups, starting sends and Stops.
  function settleSnapshot(snapshot: ThreadSnapshot): void {
    settleSends(snapshot.thread.id, snapshot.turns);
    settleFollowUps(snapshot);
    settleStarting(snapshot.thread.id);
    stops.settleStops(snapshot.thread);
  }

  return {
    savedSubmissions,
    forget,
    resendStops: stops.resendStops,
    settleEvent,
    settleSnapshot,
    settleSends,
    settleStops: stops.settleStops,
    actions: {
      ...answers.actions,
      ...stops.actions,
      /**
       * Sends a message to a chat; returns its submission ID. Throws when the window could not save
       * it, and then nothing was sent. With `turnId`, the turn the member saw running, the runner
       * keeps it as a follow-up: a steer, or with `queue` queued. A forward (`params.forward`)
       * shows `forwarded`, its card, while it is on its way.
       */
      sendMessage(
        params: Omit<ClientParams<"turn/start">, "submissionId">,
        files: Submission["files"] = [],
        forwarded?: ForwardedMessage,
      ): string {
        return submit(
          {
            method: "turn/start",
            params: { submissionId: newId(), ...params },
          },
          params.turnId !== undefined,
          files,
          forwarded,
        );
      },
      /** The first send belongs only to its own draft, including a retry after a restart. */
      startThread(
        chatId: string,
        draftId: string,
        params: Omit<ClientParams<"thread/start">, "submissionId">,
        files: Submission["files"] = [],
      ): string {
        return submit(
          {
            method: "thread/start",
            draftId,
            chatId,
            params: { submissionId: newId(), ...params },
          },
          false,
          files,
        );
      },
      /** Its draft now belongs to the confirmed thread. */
      takeStarted(id: string): void {
        const { [id]: _, ...rest } = get().started;
        update({ started: rest });
      },
      /** Remove of a send that did not get through: the window lets go of it. */
      removeSend(id: string): void {
        const { [id]: _, ...rest } = get().submissions;
        setSubmissions(rest);
      },
      /** Repeats a submission that is `notSent` or `uncertain`, with the same ID and payload. */
      retryDelivery(submissionId: string): void {
        const status = get().submissions[submissionId]?.status.state;
        if (status === "notSent" || status === "uncertain")
          void deliver(submissionId);
      },
    },
  };
}

// Earlier failures wait above the composer. A cancelled first send still in the
// journal could not go back into the draft, so it stays recoverable there too.
function previousSends(submissions: RunnerState["submissions"], place: string) {
  const kept = { ...submissions };
  for (const send of Object.values(submissions)) {
    if (placeOf(send.request) !== place || send.behind) continue;
    const state = send.status.state;
    if (state === "withdrawn" && send.request.method !== "thread/start")
      delete kept[send.id];
    else if (
      state === "rejected" ||
      state === "notSent" ||
      state === "withdrawn"
    )
      kept[send.id] = { ...send, behind: true };
  }
  return kept;
}

// Earlier failed attempts now belong above the thread's composer. Move only their
// local address, leaving the frozen host parameters, text and files untouched.
function bindEarlierSends(
  submissions: RunnerState["submissions"],
  draftId: string,
  threadId: string,
) {
  for (const send of Object.values(submissions)) {
    const { request } = send;
    if (
      send.behind &&
      request.method === "thread/start" &&
      request.draftId === draftId
    )
      submissions[send.id] = {
        ...send,
        request: { ...request, draftId: threadId },
      };
  }
}

/**
 * What a message sent as a file says (`sendAsFile`): that it is in the file; for Start a thread,
 * whose thread takes its title from it, after the member's first line, so the title is theirs.
 */
function fileText(request: SubmissionRequest, typed: string): string {
  const asFile = t("send.asFile", { name: LONG_MESSAGE_FILE });
  if (request.method !== "thread/start") return asFile;
  const first = typed.trim().split("\n", 1)[0] ?? "";
  return `${first.slice(0, 200)}\n\n${asFile}`;
}

// `text` as UTF-8 in base64, for `file/upload`.
function utf8Base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text))
    binary += String.fromCharCode(byte);
  return btoa(binary);
}

export type PendingSend = {
  submissionId: string;
  text: string;
  /**
   * `sending` until the runner answers; `starting` once it accepted the turn; `checking` while
   * an unanswered send waits for the runner and the thread to catch up; `unconfirmed` when that
   * did not show the turn, so only Retry delivery can tell; `notSent` when it never left or the
   * runner refused it.
   */
  state: "sending" | "starting" | "checking" | "unconfirmed" | "notSent";
  /** Stop was pressed before the runner named the turn; see `Submission.stopping`. */
  stopping: boolean;
  /**
   * Stop can withdraw it by its submission ID: it is sending, or its answer was lost (checking
   * or unconfirmed), so the runner may not have accepted it.
   */
  stoppable: boolean;
  /** The accepted turn, which Stop can reach before the transcript shows it. */
  turnId: string | null;
  /** Why the send was refused, from the error and the exact message that went out. */
  reason: MessageKey | null;
  /** When the member sent it (`Submission.sentAt`). */
  sentAt?: number;
  /** Its text as the message box takes it back (`draftOf`). */
  draft: string;
  /** The files it sends, shown with it while it is on its way. */
  files: SentFile[];
  /** A forward's card, shown with it while it is on its way. */
  forwarded: ForwardedMessage | null;
};

/**
 * The latest send of the conversation or draft `threadId` until the transcript shows its turn,
 * null when there is none, or when Stop
 * withdrew it. A message sent during a reply shows above the input field instead while it is on
 * its way or accepted, so an earlier send that did not get through still shows here.
 */
export function pendingSend(
  state: RunnerState,
  threadId: string,
): PendingSend | null {
  const submission = latestSend(state, threadId, true);
  if (!submission) return null;
  const { id, request, status, stopping } = submission;
  const send = {
    submissionId: id,
    text: submission.typed ?? request.params.text,
    turnId: null,
    reason: null,
    stopping,
    stoppable: status.state === "sending" || status.state === "uncertain",
    sentAt: submission.sentAt,
    draft: draftOf(submission),
    files: submission.files ?? [],
    forwarded: submission.forwarded ?? null,
  };
  switch (status.state) {
    case "sending":
      return { ...send, state: "sending" };
    case "accepted": {
      // Pending only while its turn is not known. A turn missing from the loaded page is not
      // starting: it may be on an earlier page (`starting` says why), and until the thread's
      // turns are loaded nothing is known.
      const loaded = state.open[status.threadId]?.thread != null;
      if (!loaded || !status.starting) return null;
      return { ...send, state: "starting", turnId: status.turnId };
    }
    case "uncertain": {
      // The turn shows up in the thread once it caught up, which settles the send as accepted.
      const catchingUp =
        state.connection.state !== "ready" ||
        state.open[placeOf(request)]?.syncing === true;
      return { ...send, state: catchingUp ? "checking" : "unconfirmed" };
    }
    case "notSent":
      return { ...send, state: "notSent" };
    case "rejected":
      return {
        ...send,
        state: "notSent",
        reason: requestErrorKey(status.error.code, request.params),
      };
    case "withdrawn":
      return null;
  }
}

/**
 * The chat's sends that did not get through, refused or never sent, other than the one the
 * transcript shows (`pendingSend`), in the order sent: each waits above the input field.
 */
export function unsentSends(
  state: RunnerState,
  threadId: string,
): Submission[] {
  const shown = pendingSend(state, threadId)?.submissionId;
  return Object.values(state.submissions).filter(
    ({ id, request, status, behind }) =>
      id !== shown &&
      placeOf(request) === threadId &&
      (behind || status.state === "rejected" || status.state === "notSent"),
  );
}

/**
 * A message sent during a reply, on its way or accepted: it shows above the input field once the
 * runner has it, not as a send.
 */
function waitsAsFollowUp({ followUp, status }: Submission): boolean {
  return (
    followUp === true &&
    (status.state === "sending" || status.state === "accepted")
  );
}

/**
 * The latest send of the chat `threadId`; with `shown`, of those the transcript shows, without a
 * follow-up on its way or accepted.
 */
export function latestSend(
  state: RunnerState,
  threadId: string,
  shown = false,
): Submission | undefined {
  return Object.values(state.submissions).findLast(
    (submission) =>
      !submission.behind &&
      !(shown && waitsAsFollowUp(submission)) &&
      placeOf(submission.request) === threadId,
  );
}
