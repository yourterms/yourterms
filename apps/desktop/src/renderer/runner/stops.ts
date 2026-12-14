// Stop: of a running turn, or of a send whose turn is not known yet, which withdraws it. Part of
// the sends (sends.ts), on the runner store's state.
import type { Thread } from "@yourterms/protocol";
import type { RunnerBridge } from "../../preload/bridge.ts";
import type { Submission } from "./sends.ts";
import type { RunnerState } from "./store.ts";

/**
 * The Stops, on the store's state: `get` reads it and `update` changes it; `sends` changes a
 * submission, accepts it with its turn, and finds the thread it went to.
 */
export function createStops(
  bridge: RunnerBridge,
  get: () => RunnerState,
  update: (change: Partial<RunnerState>) => void,
  sends: {
    changeSubmission: (id: string, change: Partial<Submission>) => void;
    accept: (id: string, threadId: string, turnId: string) => void;
    threadOf: (threadId: string) => Thread | undefined;
  },
) {
  const { changeSubmission, accept, threadOf } = sends;

  // A Stop whose answer was lost is sent again: stopping an ended turn changes nothing, and a
  // repeated Stop of a submission finds the same fence or the same turn.
  function resendStops(): void {
    for (const [turnId, threadId] of Object.entries(get().stopping))
      void sendStop(threadId, turnId);
    for (const submission of Object.values(get().submissions))
      if (submission.stopping) void sendWithdrawal(submission.id);
  }

  // A Stop is settled once its thread no longer runs that turn.
  function settleStops(thread: Thread): void {
    const ended = Object.entries(get().stopping).filter(
      ([turnId, threadId]) =>
        threadId === thread.id && thread.activeTurnId !== turnId,
    );
    if (ended.length === 0) return;
    const stopping = { ...get().stopping };
    for (const [turnId] of ended) delete stopping[turnId];
    update({ stopping });
  }

  // The turns the member stopped in this window, kept for the session, so a message whose files
  // were still uploading when its reply was stopped stays in the draft, wherever the window went.
  const stopped = new Set<string>();

  function stop(threadId: string, turnId: string): void {
    stopped.add(turnId);
    if (get().stopping[turnId]) return;
    update({ stopping: { ...get().stopping, [turnId]: threadId } });
    void sendStop(threadId, turnId);
  }

  async function sendStop(threadId: string, turnId: string): Promise<void> {
    const reply = await bridge.request("turn/interrupt", { threadId, turnId });
    // Not sent, or refused: the turn goes on and Stop is offered again. A lost answer keeps
    // Stopping…, and the next Ready sends it again.
    if (reply.outcome === "notSent" || reply.outcome === "error") {
      const stopping = { ...get().stopping };
      delete stopping[turnId];
      update({ stopping });
    }
  }

  async function sendWithdrawal(id: string): Promise<void> {
    const reply = await bridge.request("turn/interrupt", { submissionId: id });
    // A lost answer keeps Stopping…, and the next Ready sends it again.
    if (reply.outcome === "noReply") return;
    // Not sent, or refused: Stop is offered again.
    if (reply.outcome !== "result") {
      changeSubmission(id, { stopping: false });
      return;
    }
    if (reply.result.outcome === "withdrawn") {
      changeSubmission(id, { stopping: false, status: { state: "withdrawn" } });
      return;
    }
    // The runner had accepted it, and is stopping its turn: a Stop of that turn from here on.
    const { threadId, turnId } = reply.result;
    stopped.add(turnId);
    changeSubmission(id, { stopping: false });
    accept(id, threadId, turnId);
    update({ stopping: { ...get().stopping, [turnId]: threadId } });
    // The turn may have ended before the Stop reached it.
    const thread = threadOf(threadId);
    if (thread) settleStops(thread);
  }

  return {
    resendStops,
    settleStops,
    actions: {
      /**
       * Whether the member stopped the turn in this window, also when the open chat has changed since,
       * or an open thread shows it stopped.
       */
      stoppedByMember(turnId: string): boolean {
        const turn = Object.values(get().open)
          .flatMap(({ turns }) => turns)
          .find(({ id }) => id === turnId);
        return (
          stopped.has(turnId) ||
          (turn?.status === "interrupted" && turn.reason === "user_cancelled")
        );
      },
      /** Stop. The turn is in `stopping` until its thread shows it ended. */
      stop,
      /**
       * Stop of a send whose turn is not known yet. The submission is `stopping` until the runner
       * says where it landed: `withdrawn` (the text goes back to the draft), or its turn is stopped.
       */
      stopSubmission(submissionId: string): void {
        const submission = get().submissions[submissionId];
        if (!submission || submission.stopping) return;
        const { status } = submission;
        if (status.state === "accepted") {
          stop(status.threadId, status.turnId);
        } else if (status.state === "sending" || status.state === "uncertain") {
          changeSubmission(submissionId, { stopping: true });
          void sendWithdrawal(submissionId);
        }
      },
    },
  };
}
