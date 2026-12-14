// What the model reads of background tasks (tasks.ts): the runner notice that tells the agent a
// task ended, what `stop_task` returns of one, and the sentences on a server call's
// unknown, cancelled or unsent outcome, which mcp.ts also gives in a call's result.
import type { TaskItem } from "@yourterms/protocol";
import { MAX_LOG_BYTES } from "./computer-types.ts";
import { outsideContent } from "./prompt.ts";

/** What the model reads of a server call that got no answer. */
export const UNKNOWN =
  "Whether the server did the call is unknown, and calling it again may repeat its effects.";
/** What the model reads of a server call the runner stopped after it sent it. */
export const CANCELLED =
  "The runner asked the server to cancel the call, which a server may ignore, so what it did is unknown.";
/** What the model reads of a server call the runner stopped before it sent it. */
export const NOT_SENT =
  "It was stopped before it was sent to the server, so the server did not do it.";

/** What the notice of a server call whose long result could not be saved says of it. */
export const RESULT_NOT_SAVED =
  "Its result was too long to send whole and could not be saved in your computer.";

/** "45 seconds", "3 minutes": how long a task ran, or a limit. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  return `${Math.round(seconds / 60)} minutes`;
}

/**
 * What is known of a lost task: whether the runner restarted or lost touch with it, and whether
 * stopping it then found it still running (`killed`), found it ended, or could not be confirmed
 * (null).
 */
type Lost = { restart: boolean; killed: boolean | null };

/**
 * How a task ended, as a sentence about "Task <ID>" for the agent. A command's title is the
 * agent's own description, so it is not part of the runner's sentence (`described`).
 */
function taskOutcome(task: TaskItem, lost: Lost | null = null): string {
  const name = `Task ${task.id}`;
  const ran =
    task.endedAt === null ? "" : duration(task.endedAt - task.startedAt);
  const took = ran === "" ? "" : ` after ${ran}`;
  if (task.kind === "serverCall") return callOutcome(task);
  switch (task.status) {
    case "running":
      return `${name} is still running.`;
    case "completed":
      return `${name} ended with exit code 0${took}.`;
    case "failed":
      return task.exitCode === null
        ? `${name} was ended by a signal${took}.`
        : `${name} failed with exit code ${task.exitCode}${took}.`;
    case "lost":
      return lostOutcome(name, ran, lost);
    case "stopped":
      return stoppedOutcome(name, took, task.stoppedBy);
  }
}

/**
 * How a server call ended: a lost one with why no answer came (`lost`, as `ServerAnswer` says),
 * when what the server did is unknown; a stopped one was cancelled, which a server may ignore, or
 * never sent (`dispatched` false).
 */
export function callOutcome(
  task: TaskItem,
  lost: string | null = null,
  dispatched = true,
): string {
  const name = `Task ${task.id}, ${JSON.stringify(task.title)},`;
  const ran =
    task.endedAt === null ? "" : duration(task.endedAt - task.startedAt);
  const took = ran === "" ? "" : ` after ${ran}`;
  switch (task.status) {
    case "running":
      return `${name} is still running.`;
    case "completed":
      return `${name} finished${took}.`;
    case "failed":
      return `${name} failed${took}.`;
    case "lost":
      return `${name} was still waiting for the server's answer when ${lost ?? "the connection to the server closed"}, ${ran} after it started. ${UNKNOWN}`;
    case "stopped":
      return `${stoppedOutcome(name, took, task.stoppedBy)} ${dispatched ? CANCELLED : NOT_SENT}`;
  }
}

/** What is known of how a lost task ended. */
function lostOutcome(name: string, ran: string, lost: Lost | null): string {
  // The runner lost touch with it while it ran.
  if (lost?.restart === false) {
    if (lost.killed === true)
      return `${name} was still running when the runner lost touch with it, ${ran} after it started, and was stopped, so whether it finished its work is unknown.`;
    if (lost.killed === false)
      return `${name} ended while the runner had lost touch with it, within ${ran} of its start; how it ended is unknown.`;
    return `${name} could not be stopped when the runner lost touch with it, so it may still be running in your computer.`;
  }
  // After a restart the runner tried to pick the task up again first.
  if (lost?.killed === true)
    return `${name} was still running when the runner restarted, ${ran} after it started, and could not be picked up again, so it was stopped; whether it finished its work is unknown.`;
  if (lost?.killed === false)
    return `${name} ended while the runner was not running, within ${ran} of its start; how it ended is unknown.`;
  return `${name} could not be picked up again or stopped when the runner restarted, so it may still be running in your computer.`;
}

/** Who or what stopped a task; null when that is unknown. */
function stoppedOutcome(
  name: string,
  took: string,
  stoppedBy: TaskItem["stoppedBy"],
): string {
  switch (stoppedBy) {
    case "user":
      return `${name} was stopped by the user${took}.`;
    case null:
      return `${name} was stopped${took}.`;
    case "agent":
      return `${name} was stopped by you${took}.`;
    case "time_limit":
      return `${name} was stopped at its time limit${took}.`;
    case "idle_limit":
      return `${name} was stopped at its idle limit${took}, because the server sent no answer or progress for too long.`;
    case "output_limit":
      return `${name} was stopped${took} because its output passed ${MAX_LOG_BYTES / 1024 / 1024} MiB, the most a task may write.`;
    case "archived":
      return `${name} was stopped${took} because the user archived this chat.`;
  }
}

/**
 * A command's title, the agent's own description of it, as data after the runner's sentence; none
 * for a server call, whose title the runner makes.
 */
function described(task: TaskItem): string {
  return task.kind === "command"
    ? ` Your description of it:\n${outsideContent("your description", task.title)}\n`
    : " ";
}

/**
 * What the runner knows of a command's output: its log's size (`bytes`, null when it was not
 * read), its last lines (`last`, null when there are none to give), whether they are what the
 * runner received as it ran because the log was not read (`received`), and whether writing the
 * log failed (`logFailed`), so it may be incomplete.
 */
export type OutputKnown = {
  bytes: number | null;
  last: string | null;
  received?: boolean;
  logFailed?: boolean;
};

/**
 * What the log of a command holds, as a sentence without its full stop (`log`), and its last lines
 * with what they are (`lines`), when it has some to show. Each claims only what the runner knows: a
 * log past the output limit holds only its start, and lines the runner received are not the log.
 */
function outputOf(
  task: TaskItem,
  { bytes, last, received = false, logFailed = false }: OutputKnown,
): { log: string; lines: { label: string; text: string } | null } {
  if (received)
    return {
      log: `Its log, ${task.log}, was not read`,
      lines: last
        ? { label: "the last lines the runner received", text: last }
        : null,
    };
  if (bytes === 0)
    return {
      log: logFailed
        ? "Writing its log failed, and the log holds nothing"
        : "It printed nothing",
      lines: null,
    };
  if (last === null)
    return { log: `Its log, ${task.log}, could not be read`, lines: null };
  const log = logFailed
    ? `Writing its log failed, so ${task.log} may hold only part of its output`
    : task.stoppedBy === "output_limit"
      ? `${task.log} holds only its first ${MAX_LOG_BYTES / 1024 / 1024} MiB of output`
      : `Its whole output is in ${task.log}`;
  return last.trim() === ""
    ? { log: `${log}; its last lines are blank`, lines: null }
    : { log, lines: { label: "its last lines", text: last } };
}

/** What a command's notice says of its output (`outputOf`), its last lines as outside content. */
export function taskOutput(task: TaskItem, known: OutputKnown): string {
  const { log, lines } = outputOf(task, known);
  return lines === null
    ? `${log}.`
    : `${log}; ${lines.label}:\n${outsideContent(`task ${task.id}`, lines.text)}`;
}

/**
 * What `stop_task` returns of a command its stop ended: the runner's note, how it ended and what
 * its log holds, and its last lines as the call's output.
 */
export function stoppedCommand(
  task: TaskItem,
  known: OutputKnown,
): { note: string; lines: string } {
  const { log, lines } = outputOf(task, known);
  return {
    note: `${taskOutcome(task)} ${log}${lines === null ? "" : `; the call's output is ${lines.label}`}.`,
    lines: lines?.text ?? "",
  };
}

/**
 * The runner notice that tells the agent a server call in the background ended, with the
 * server's result, as `keepResult` gives it, when it answered, and why no answer came when it is
 * lost.
 */
export function callNotice(
  task: TaskItem,
  result: string | null,
  lost: string | null,
  dispatched = true,
): string {
  const answer = result === null ? "" : ` Its result:\n${result}`;
  return `Runner notice, not a message from the user: ${callOutcome(task, lost, dispatched)}${answer}`;
}

/**
 * The runner notice that tells the agent a task ended, which reaches it as a user message:
 * how it ended, `lost` when it is not known, a command's description, what its log holds
 * (`taskOutput`), and whether its end is only what the computer recorded of a task picked up again.
 */
export function notice(
  task: TaskItem,
  output: string,
  { lost = null, recorded = false }: { lost?: Lost | null; recorded?: boolean },
): string {
  const unconfirmed = recorded
    ? " The runner restarted while it ran, so its end is as your computer recorded it, which the runner cannot confirm."
    : "";
  return `Runner notice, not a message from the user: ${taskOutcome(task, lost)}${described(task)}${output}${unconfirmed}`;
}
