// The agent's computer as the runner's tools see it. It has two implementations: the Docker
// one under gVisor in `computer.ts`, and a plain-process one in a temporary folder for tests that
// run without Docker. Tools use only this interface, so neither knows which one runs; `partOf`
// is how the computers that hold a file's bytes in memory read part of it.
import type { Readable, Writable } from "node:stream";

export type ExecOptions = {
  /** Working directory inside the computer; `/workspace` when absent. */
  cwd?: string;
  /** Past it the command is killed inside the computer. */
  timeoutMs: number;
};

export type ExecResult = {
  /** Null when the command was killed: by the timeout or by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
};

/** The most bytes a `shell` command's log takes; one more at its output stops the command. */
export const MAX_LOG_BYTES = 100 * 1024 * 1024;

/** A `shell` command, run so that it can go on in the background (tasks.ts). */
export type CommandOptions = {
  /** Its task's ID, by which the computer owns its processes (`stopTask`). */
  taskId: string;
  /** The file its output goes to from its start, both streams in one, at most `MAX_LOG_BYTES`. */
  log: string;
  /** Its lifetime in the computer, from its start: no runner, or none at all, can keep it longer. */
  limitSeconds: number;
  /** Output as it arrives. */
  onOutput: (chunk: string) => void;
  /** Asked once the command has ended whether its log stays; a runner gone by then keeps it. */
  keepLog: () => boolean;
};

/**
 * How a command's run ended: it exited, with its exit code (null when a signal ended it), the
 * bytes of its log, and whether its output passed `MAX_LOG_BYTES`, its lifetime ran out, a
 * `stopTask` ended it while some of it still ran, or its log could not be written; or the runner
 * lost touch with it (`detached`), which is no exit: it may still run, owned by the computer,
 * until `stopTask` stops it.
 */
export type CommandEnd =
  | {
      type: "exited";
      exitCode: number | null;
      bytes: number;
      overflow: boolean;
      limit: boolean;
      stopped: boolean;
      logFailed: boolean;
      /**
       * How long it ran, in whole seconds, as the computer counted, and the reason the stop that
       * found it running gave: set for one picked up again (`pickUp`), whose end the computer kept.
       */
      seconds?: number;
      reason?: StopReason;
    }
  | { type: "detached" };

/** Why a task is stopped, which the computer keeps with its end for a runner that picks it up. */
export type StopReason =
  | "user"
  | "agent"
  | "time_limit"
  | "output_limit"
  | "archived"
  | "turn";

/** A `shell` command running in the computer. */
export type CommandRun = {
  /** Settles once the computer owns the command's processes, so a stop reaches them; rejects when it did not start. */
  started: Promise<void>;
  ended: Promise<CommandEnd>;
  /** Lets go of the command without stopping it, as a runner that closes does: `ended` then never settles. */
  release(): void;
};

/** A program left running in the computer, such as a local MCP server, talking over its stdio. */
export type ComputerProcess = {
  stdin: Writable;
  stdout: Readable;
  /** Settles once the program has ended, also when it fails to start. */
  exited: Promise<void>;
  /** Ends the program and everything it started inside the computer. */
  kill(): Promise<void>;
};

/** One agent's computer. Commands run as the agent's user `box`, which has passwordless sudo. */
export type Computer = {
  /** Runs `bash -lc <command>`. */
  exec(command: string, options: ExecOptions): Promise<ExecResult>;
  /** Runs a `shell` command in `/workspace` as a task the computer owns (`CommandOptions`). */
  run(command: string, options: CommandOptions): CommandRun;
  /**
   * Follows again the task `taskId` a runner before this one started, still running or ended
   * since: `started` settles once the computer has it, and rejects when it has no record of it a
   * runner can follow; `ended` brings its end. Its log stays, and its record until `forgetTask`.
   */
  pickUp(taskId: string): CommandRun;
  /**
   * Stops the task `taskId` through what owns it in the computer, also one a runner that was lost
   * left running, and confirms none of its processes is left: true when some still ran, false when
   * none did; rejects when it cannot confirm that. `reason` is kept with its end.
   */
  stopTask(taskId: string, reason?: StopReason): Promise<boolean>;
  /**
   * Lets go of the record of a task whose end the runner has recorded: until then the computer
   * keeps the end, for a runner that picks the task up again.
   */
  forgetTask(taskId: string): Promise<void>;
  /**
   * Starts `program` with `args` in `/workspace` through a login shell, with `env` added to its
   * environment, and leaves it running; its standard error is dropped.
   */
  spawn(
    program: string,
    args: string[],
    env: Record<string, string>,
  ): ComputerProcess;
  /** The file's bytes; refused before any is read when it is larger than `MAX_FILE_BYTES`. */
  readFile(path: string): Promise<Uint8Array>;
  /**
   * Part of a file of any size, read inside the computer: at most `bytes` bytes from `from`, which
   * is the start of the file when absent, and the file's size in bytes.
   */
  readPart(
    path: string,
    bytes: number,
    from?: PartStart,
  ): Promise<{ data: Uint8Array; size: number }>;
  /** Creates missing parent folders; the file belongs to `box`. */
  writeFile(path: string, data: Uint8Array): Promise<void>;
  /**
   * Writes files in the agent's home together or not at all, one save of this agent at a time
   * (`writeTogether` in home.ts); false when `signal` aborted first, which writes none.
   */
  writeFiles(
    files: Map<string, Uint8Array>,
    signal?: AbortSignal,
  ): Promise<boolean>;
};

/** Where a `readPart` starts: `skip` bytes into the line `line`, counting lines from 1. */
type PartStart = { line: number; skip: number };

/**
 * `readPart` on bytes in memory, as the Docker computer reads a file: a `line` past the last
 * starts at the end, and so does a `skip` past it.
 */
export function partOf(
  data: Uint8Array,
  bytes: number,
  { line, skip }: PartStart = { line: 1, skip: 0 },
): { data: Uint8Array; size: number } {
  let start = 0;
  for (let at = 1; at < line && start < data.length; at++) {
    const end = data.indexOf(10, start);
    start = end === -1 ? data.length : end + 1;
  }
  start = Math.min(start + skip, data.length);
  return { data: data.subarray(start, start + bytes), size: data.length };
}

/** All agents' computers on this host, for this stack. */
export type Computers = {
  /** The agent's computer, created and started on first use and reused afterwards. */
  forAgent(agentId: string): Promise<Computer>;
  /** Removes the agent's computer, its network and its volumes. */
  remove(agentId: string): Promise<void>;
};
