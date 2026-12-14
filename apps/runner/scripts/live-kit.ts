// What the two live tests share (live.ts, continuation-live.ts): their command-line options, an
// agent's computer that runs nothing, how a model request is told apart, and a check's verdict.
import type { Computer, ExecResult } from "../src/computer-types.ts";
import { partOf } from "../src/computer-types.ts";
import type { Prompts } from "../src/prompt.ts";

const args = process.argv.slice(2);
/** The value after `--<name>` on the command line, if given. */
export const option = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};

/** The runner's own commands in the agent's home: nothing is there. */
function ownCommand(command: string): ExecResult {
  const exitCode = command.startsWith("test -e") ? 1 : 0;
  return { exitCode, stdout: "", stderr: "" };
}

/**
 * A computer that runs nothing: `run` answers the model's commands, the runner's own commands find
 * nothing, and the files live in `files`; `onRead` hears of each read.
 */
export function fakeComputer({
  files,
  run,
  stopTask = async () => false,
  onRead = () => {},
}: {
  files: Map<string, Uint8Array>;
  run: Computer["run"];
  stopTask?: Computer["stopTask"];
  onRead?: (path: string) => void;
}): Computer {
  const read = (path: string) => {
    onRead(path);
    const data = files.get(path);
    if (data === undefined) throw new Error(`No such file: ${path}`);
    return data;
  };
  return {
    exec: async (command) => ownCommand(command),
    run,
    pickUp: () => {
      throw new Error("No task outlives the runner here.");
    },
    stopTask,
    forgetTask: async () => {},
    spawn: () => {
      throw new Error("No program runs in this computer.");
    },
    readFile: async (path) => read(path),
    readPart: async (path, bytes, from) => partOf(read(path), bytes, from),
    writeFile: async (path, data) => {
      files.set(path, data);
    },
    writeFiles: async (written, signal) => {
      if (signal?.aborted) return false;
      for (const [path, data] of written) files.set(path, data);
      return true;
    },
  };
}

/** A message's text, given as a string or as text parts. */
export function textOf(message: { content?: unknown } | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return ((message.content ?? []) as { text?: string }[])
    .map(({ text }) => text ?? "")
    .join("");
}

/** Whether a request is a summary's, a background review's or a turn's, by its last message. */
export function kindOf(
  messages: { content?: unknown }[] | undefined,
  prompts: Prompts,
): "summary" | "review" | "turn" {
  const last = textOf(messages?.at(-1));
  if (last.startsWith(prompts.compact.slice(0, 60))) return "summary";
  if (last.includes(prompts.review.slice(0, 60))) return "review";
  return "turn";
}

export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE";
/** INCONCLUSIVE when what the check needs did not happen, else whether the rule held. */
export const verdict = (happened: boolean, holds: boolean): Verdict =>
  !happened ? "INCONCLUSIVE" : holds ? "PASS" : "FAIL";
