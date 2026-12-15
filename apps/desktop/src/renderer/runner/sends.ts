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
import { type MessageKey, t } from "../messages.ts";
import type { SentFile } from "../viewer/store.ts";
import { createAnswers } from "./answers.ts";
import { createJournal } from "./journal.ts";
import { createStops } from "./stops.ts";
import type { RunnerState } from "./store.ts";

/**
 * A message sent to a chat or a thread, or with `thread/start` Reply in thread's first message,
 * which starts the thread on its message, or a message sent with Start a thread (`chat`).
 */
type SubmissionRequest =
  | { method: "turn/start"; params: ClientParams<"turn/start"> }
  | { method: "thread/start"; params: ClientParams<"thread/start"> };

/**
 * Where a send shows: its thread, for Reply in thread's first message the message's place, and for
 * Start a thread the chat, whose message it becomes.
 */
export function placeOf(request: SubmissionRequest): string {
  if (request.method === "turn/start") return request.params.threadId;
  return request.params.chat ?? replyPlace(request.params.parent?.itemId ?? "");
}

/** Whether the send forwards a message, or a forward again. */
function forwards({ method, params }: SubmissionRequest): boolean {
  return (
    method === "turn/start" &&
    (params.forward !== undefined || params.forwardAgain !== undefined)
  );
}

/** Whether the send starts a thread with its message in the chat (Start a thread). */
function startsThread(request: SubmissionRequest): request is {
  method: "thread/start";
  params: ClientParams<"thread/start"> & { chat: string };
} {
  return request.method === "thread/start" && request.params.chat !== undefined;
}

/**
 * The send as the member wrote it, to put back in the message box: Start a thread's with the
 * `/thread` it goes as again, so sending it once more starts the thread, not a chat turn.
 */
export function draftOf(submission: Submission): string {
  const text = submission.typed ?? submission.request.params.text;
  return startsThread(submission.request) ? `/thread ${text}` : text;
}

/** The place of a thread not yet started on the message `itemId`: its draft and first send. */
export function replyPlace(itemId: string): string {
  return `reply:${itemId}`;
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
   * Refused or never sent, and the member sent again in its chat since: it waits above the input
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
    setSubmissions({
      ...get().submissions,
      [id]: { ...submission, ...change },
    });
  }

  function setStatus(id: string, status: SubmissionStatus): void {
    changeSubmission(id, { status });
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
  // way (the event can come first) or was lost; Start a thread's, once the chat shows its message.
  function settleSends(threadId: string, turns: Turn[]): void {
    for (const turn of turns) {
      const status = get().submissions[turn.submissionId]?.status;
      if (
        status?.state === "sending" ||
        status?.state === "uncertain" ||
        (status?.state === "accepted" && status.starting)
      ) {
        const [top] = turn.items;
        if (top?.type === "userMessage" && top.startedThread !== undefined)
          started(turn.submissionId, threadId, top.startedThread);
        setStatus(turn.submissionId, {
          state: "accepted",
          threadId,
          turnId: turn.id,
          starting: false,
        });
      }
    }
  }

  // Start a thread's answer names its thread, once: the chat's record of the message may have
  // settled the send first.
  function startedByAnswer(id: string, threadId: string): void {
    const current = get().submissions[id];
    if (current?.status.state === "sending" && startsThread(current.request))
      started(id, current.request.params.chat, threadId);
  }

  // Start a thread's send was accepted: the window opens its thread once, by this record.
  function started(id: string, chatId: string, threadId: string): void {
    update({ started: { ...get().started, [id]: { chatId, threadId } } });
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
    const chat = placeOf(request);
    // A new send in a chat moves its sends the runner refused or never received out of the
    // transcript, to wait above the input field until the member puts them back and removes them
    // or they are accepted; one Stop withdrew gave its text back to the draft already and goes.
    const kept = Object.values(get().submissions).flatMap(
      (other): Submission[] => {
        if (placeOf(other.request) !== chat) return [other];
        if (other.status.state === "withdrawn") return [];
        return other.status.state === "rejected" ||
          other.status.state === "notSent"
          ? [{ ...other, behind: true }]
          : [other];
      },
    );
    const submissions: Record<string, Submission> = {
      ...Object.fromEntries(kept.map((other) => [other.id, other])),
      [id]: {
        id,
        request,
        status: { state: "sending" },
        sentAt: Date.now(),
        stopping: false,
        ...(followUp && { followUp: true }),
        ...(files.length > 0 && { files }),
        ...(forwarded !== undefined && { forwarded }),
      },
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
        startedByAnswer(id, reply.result.threadId);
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
      /**
       * Reply in thread's first message, which starts the thread on its message (`parent`): kept
       * and retried as any send, shown at the message's place (`replyPlace`) until the thread
       * shows its turn. With `chat`, Start a thread: shown in the chat until the runner
       * accepts it, as the answer says or the chat's message carrying its submission ID shows.
       * Returns its submission ID; throws as `sendMessage`.
       */
      startThread(
        params: Omit<ClientParams<"thread/start">, "submissionId">,
        files: Submission["files"] = [],
      ): string {
        return submit(
          {
            method: "thread/start",
            params: { submissionId: newId(), ...params },
          },
          false,
          files,
        );
      },
      /** The window opened the thread Start a thread's send `id` started, or will not: it goes. */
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

/**
 * What a message sent as a file says (`sendAsFile`): that it is in the file; for Start a thread,
 * whose thread takes its title from it, after the member's first line, so the title is theirs.
 */
function fileText(request: SubmissionRequest, typed: string): string {
  const asFile = t("send.asFile", { name: LONG_MESSAGE_FILE });
  if (!startsThread(request)) return asFile;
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
  /** The runner's error code when it refused the send. */
  errorCode: number | null;
  /** When the member sent it (`Submission.sentAt`). */
  sentAt?: number;
  /**
   * It starts a thread with its message (Start a thread): no turn of the chat's, so the chat
   * neither works nor stops for it.
   */
  startsThread: boolean;
  /** Its text as the message box takes it back (`draftOf`). */
  draft: string;
  /** The files it sends, shown with it while it is on its way. */
  files: SentFile[];
  /** A forward's card, shown with it while it is on its way. */
  forwarded: ForwardedMessage | null;
};

/**
 * The latest send of the conversation `threadId` (a thread not started yet by its message's place,
 * `replyPlace`), until the transcript shows its turn; null when there is none, or when Stop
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
    errorCode: null,
    stopping,
    stoppable: status.state === "sending" || status.state === "uncertain",
    sentAt: submission.sentAt,
    startsThread: startsThread(submission.request),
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
      return { ...send, state: "notSent", errorCode: status.error.code };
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
    ({ id, request, status }) =>
      id !== shown &&
      placeOf(request) === threadId &&
      (status.state === "rejected" || status.state === "notSent"),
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
      !(shown && (waitsAsFollowUp(submission) || submission.behind)) &&
      placeOf(submission.request) === threadId,
  );
}
