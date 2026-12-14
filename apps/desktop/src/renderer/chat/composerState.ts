// What the composer shows and why Send is unavailable, from the chat's props: the status row, the
// composer's action and the turn running. Plain functions, so a test reads them without the React
// modules ChatPane.tsx loads.
import type { Thread, Turn } from "@yourterms/protocol";
import { connectionLabel } from "../connection.ts";
import type { MessageKey } from "../messages.ts";
import type { ChatPaneProps } from "./ChatPane.tsx";
import type { ComposerAction } from "./Composer.tsx";
import { fromElsewhere } from "./grouping.ts";

/**
 * The turn running in the conversation, while its transcript shows it running. A turn that holds a
 * message a thread sent to the chat, or one that started a thread, runs no model call: its
 * start and end arrive together, and it never counts as the agent working.
 */
export function runningTurn({
  thread,
  turns,
}: ChatPaneProps): Turn | undefined {
  const turn = turns?.[runningIndex(turns, thread)];
  const [first] = turn?.items ?? [];
  const elsewhere = first?.type === "userMessage" && fromElsewhere(first);
  return turn?.status === "inProgress" && !elsewhere ? turn : undefined;
}

/**
 * Where the running turn is among `turns`: the thread's `activeTurnId`, looked for from the end,
 * where it is, so a message shared to the chat during the reply, a turn after it, does not take its
 * place; else the latest turn. -1 for none.
 */
function runningIndex(turns: Turn[] | null, thread: Thread | null): number {
  if (turns === null) return -1;
  const active = thread?.activeTurnId;
  const at = active ? turns.findLastIndex(({ id }) => id === active) : -1;
  return at === -1 ? turns.length - 1 : at;
}

// What the status row and the composer's action show: "{Agent} is working…" from the send until
// the turn ends, in one phrase, as Slack's assistant status, so the words do not change while the
// send is accepted and the turn starts; Stopping… once Stop is pressed (Stop pending while the
// runner is away), Confirming send… while an unanswered send is checked; and why Send is
// unavailable.
export function composerState(props: ChatPaneProps) {
  const { pending, stopping } = props;
  const active = runningTurn(props) !== undefined;
  // Stop stays offered as long as it can reach the send by its submission, also once the
  // runner's answer to it was lost.
  // A message on its way to start a thread is no turn of the chat's: nothing to stop or wait for.
  const sending =
    pending?.startsThread !== true &&
    (pending?.state === "sending" ||
      pending?.state === "starting" ||
      pending?.stoppable === true);
  const action: ComposerAction = stopping
    ? "stopping"
    : active || sending
      ? "stop"
      : "send";
  return {
    status: statusLabel(props, active),
    action,
    // A message sent while the saved chat's reply runs joins it or waits for it.
    followUp: action === "stop" && active && props.thread !== null,
    blockedReason: blockedReason(props),
  };
}

function statusLabel(
  { stopping, connection, pending }: ChatPaneProps,
  active: boolean,
): MessageKey | null {
  if (stopping)
    return connection === "ready" ? "turn.stopping" : "turn.stopPending";
  const sending =
    pending?.startsThread !== true &&
    (pending?.state === "sending" || pending?.state === "starting");
  if (active || sending) return "turn.agentWorking";
  return pending?.state === "checking" ? "send.checking" : null;
}

function blockedReason({
  connection,
  modelReady,
  models,
  syncing,
  turns,
  pending,
  agent,
  newMessage,
}: ChatPaneProps): MessageKey | null {
  if (connection !== "ready") return connectionLabel[connection];
  if (newMessage?.choosing) return "newMessage.choosing";
  if (newMessage && !newMessage.selected) return "newMessage.noRecipient";
  if (agent.sendingFiles) return "attach.waiting";
  if (agent.attachments.some((chip) => chip.state === "failed"))
    return "attach.removeFailed";
  if (!modelReady)
    return models === null ? "model.loading" : "runner.modelNotReady";
  if (syncing) return turns === null ? "chat.loading" : "chat.restoring";
  if (pending?.state === "checking" || pending?.state === "unconfirmed")
    return "composer.unconfirmed";
  return null;
}
