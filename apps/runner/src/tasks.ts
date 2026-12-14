// Background tasks: every `shell` command runs as a task the agent's computer owns
// (`Computer.run`), its output going to `/workspace/outputs/<task>.log` from its start. One that
// ends before its move point is an ordinary call, and its log is dropped; one still running then,
// or started with `run_in_background`, goes on as a `task` item, live while it runs, and the turn
// goes on. A call to an MCP server still running after 2 minutes goes on the same way, the runner
// keeping its request open (mcp.ts). Its end is stored as a delivery, a runner notice, which
// reaches the agent as an answer does (requests.ts). Tasks outlive the turn that started them, so
// they are kept here, by the runner, not by the turn.
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  type AgentFile,
  bodyPreview,
  type Language,
  MAX_BODY_LENGTH,
  type TaskItem,
} from "@yourterms/protocol";
import type {
  CommandEnd,
  CommandRun,
  Computer,
  Computers,
  StopReason,
} from "./computer-types.ts";
import { cut, OUTPUT_KEPT } from "./output.ts";
import { outputForModel } from "./prompt.ts";
import { keyedQueue } from "./queue.ts";
import type { Clock } from "./runner.ts";
import { failedOnItsOwn, type Store } from "./store.ts";
import {
  callNotice,
  callOutcome,
  notice,
  type OutputKnown,
  RESULT_NOT_SAVED,
  stoppedCommand,
  taskOutput,
} from "./task-wording.ts";
import type { ToolOutcome } from "./tools.ts";

/** The longest time limit the agent may give a command, Claude Code's unattended limit. */
export const MAX_LIMIT_MINUTES = 120;

/** How long the computer has to say it has a task a restarted runner picks up again. */
const PICK_UP_WAIT_MS = 30_000;

/** The most background tasks one chat runs at once, a safety cap. */
export const MAX_RUNNING_TASKS = 20;

/**
 * The most a chat's finished logs take together, in bytes; past it the oldest go, because the
 * agent computer's workspace has no disk quota of its own.
 */
const MAX_CHAT_LOG_BYTES = 1024 * 1024 * 1024;

/**
 * How long a server call runs in the foreground before it goes on in the background, as in Claude
 * Code.
 */
export const CALL_MOVE_MS = 2 * 60_000;
/** A server call's time limit, from its start, in the foreground and the background together. */
export const CALL_LIMIT_MS = 2 * 60 * 60_000;

/** How much of each end of a command's output is kept, to index for search and for its last lines. */
const KEPT_END = 50_000;
/** A notice's last lines: about 20, at most 2,000 characters. */
const LAST_LINES = 20;
const LAST_CHARACTERS = 2_000;
/** The oldest finished logs read at once while a chat's logs pass their total. */
const EVICTION_BATCH = 50;

/** What stopped a command: the turn's Stop while it is in the foreground, or what a task's item says. */
type Stopper = NonNullable<TaskItem["stoppedBy"]> | "turn";

/** What a turn's `shell` call asks of its command. */
export type CommandRequest = {
  command: string;
  /** What it does in plain words, the call's title: the task's, should it go on in the background. */
  title: string;
  /** Started in the background at once (`run_in_background`). */
  background: boolean;
  /** Its move point: how long it runs in the foreground before it goes on in the background. */
  waitMs: number;
  /** Its time limit, counted from its start, in the foreground and the background together. */
  limitMs: number;
  /** Aborted by Stop, which kills a command still in the foreground. */
  signal: AbortSignal;
  /** Output while the command is in the foreground, for the call. */
  onOutput: (chunk: string) => void;
  /** The `toolCall` item of the call it runs for, which its task item names. */
  callId: string;
};

/** What a turn's call of an MCP server's tool asks of it (mcp.ts). */
export type ServerCallRequest = {
  /** What the call does in plain words, its title: the task's, should it go on in the background. */
  title: string;
  /** Who wrote its result, which the notice wraps as outside content: `MCP server <name>`. */
  source: string;
  /** Its idle limit: it is stopped once the server sent neither its answer nor progress this long. */
  idleMs: number;
  /** Aborted by Stop, which cancels a call still in the foreground. */
  signal: AbortSignal;
  /** The `toolCall` item of the call, which its task item names. */
  callId: string;
  /**
   * Sends the request, which `signal` cancels, calling `progress` at each of MCP's progress
   * notifications for it and `dispatched` just before the request goes, after the waits that come
   * first; settles with the server's answer, and rejects only once `signal` aborted.
   */
  send: (
    signal: AbortSignal,
    progress: () => void,
    dispatched: () => void,
  ) => Promise<ServerAnswer>;
};

/**
 * How the server answered a call: its outcome as a tool's, and, when no answer came, why, which
 * leaves what the server did unknown: words that finish "was still waiting for the server's answer
 * when", such as "the connection to the server closed".
 */
export type ServerAnswer = { outcome: ToolOutcome; lost: string | null };

/**
 * How a server call went: answered in the foreground; stopped there at a limit, as only a call kept
 * there while the chat runs the most tasks can be; or on in the background. Rejects when Stop
 * cancelled it.
 */
export type ServerCallOutcome =
  | { type: "answered"; outcome: ToolOutcome }
  | { type: "stopped"; by: "idle_limit" | "time_limit"; dispatched: boolean }
  | { type: "background"; task: TaskItem };

/**
 * How a `shell` call's command went: refused because the chat runs the most tasks it may; on in
 * the background, started there or moved at its move point; or ended in the foreground, with what
 * stopped it, if anything: `lost` when the runner lost touch with it, `confirmed` saying whether
 * it was then stopped. What it printed in the foreground went to `onOutput`.
 */
export type CommandOutcome =
  | { type: "refused" }
  | { type: "background"; task: TaskItem; moved: boolean }
  | {
      type: "ended";
      exitCode: number | null;
      stoppedBy: Stopper | "unknown" | "lost" | null;
      confirmed: boolean;
    };

/**
 * How the agent's `stop_task` went: its stop won, and the task ended as `note` says, with a
 * command's last lines (`lines`); the task was lost before and is stopped now; it ended otherwise,
 * or was not this chat's, or its stop could not be confirmed.
 */
export type StopOutcome =
  | { type: "stopped"; task: TaskItem; note: string; lines: string }
  | { type: "lost" }
  | { type: "ended" }
  | { type: "missing" }
  | { type: "failed" };

/** A turn's view of the tasks: its `shell` calls' commands, its server calls and the agent's `stop_task`. */
export type TurnTasks = {
  command(request: CommandRequest): Promise<CommandOutcome>;
  serverCall(request: ServerCallRequest): Promise<ServerCallOutcome>;
  stop(taskId: string): Promise<StopOutcome>;
};

export type Tasks = {
  /** The tasks as a turn of the thread sees them; `language` is that of the deliveries it stores. */
  forTurn(turn: {
    threadId: string;
    turnId: string;
    agentId: string;
    language: Language | null;
  }): TurnTasks;
  /**
   * The member stops one of the thread's tasks (`task/stop`); settles once it ended, and rejects
   * when its stop could not be confirmed.
   */
  stop(threadId: string, taskId: string): Promise<void>;
  /** Stops every task of the thread, by the member's Stop all or because the chat was archived. */
  stopAll(threadId: string, by: "user" | "archived"): Promise<void>;
  /**
   * Stops the threads' tasks before the threads are deleted: each ends `stopped` in its chat, and
   * the notices of the tasks that end meanwhile are held, to go with the chat.
   */
  remove(threadIds: string[]): Promise<void>;
  /** A deletion of the threads failed: the notices `remove` held wake their agents. */
  release(threadIds: string[]): void;
  /**
   * How many commands run, in the foreground or the background, and server calls in the
   * background, which keeps the runner up, also after the app closes, so a finished task still
   * wakes its agent.
   */
  running(): number;
  /**
   * Picks up again each task a runner before this one left running, and stops what it cannot pick
   * up, reporting such a task lost with its log kept. Runs as the runner starts;
   * `ready` settles once it is done.
   */
  settleLost(): Promise<void>;
  /** Settles once `settleLost` is done, which the changes to tasks and chats wait for. */
  ready(): Promise<void>;
  /**
   * Writes nothing more and lets go of every command without stopping it, so the process can end;
   * their records stay for the next runner's `settleLost`.
   */
  close(): Promise<void>;
};

/**
 * A command or a server call running now, in the foreground of its call or as a task in the
 * background. They share the bookkeeping; a command's supervision and a call's cancellation stay
 * their own.
 */
type Task = {
  id: string;
  /** The `toolCall` item it runs for; none for one picked up after a restart. */
  callId?: string;
  threadId: string;
  turnId: string;
  agentId: string;
  language: Language | null;
  title: string;
  startedAt: number;
  phase: "foreground" | "background";
  /** The reason of the stop under way, the first one given; a command's end decides whether it won. */
  stoppedBy: Stopper | null;
  /**
   * What its end tells its agent: a notice that wakes it (`wake`); a notice only, when it was
   * stopped with others or left by a runner before this one, whose stopper or start wakes the
   * agent once for all (`notice`); a notice held while a deletion of its chat is under way, which
   * goes with the chat or, when the deletion fails, wakes the agent (`held`, `release`).
   */
  tells: "wake" | "notice" | "held";
  /**
   * Settles once a task's end is recorded, with what the runner knows of a command's output
   * (`taskOutput`), or null when it is not recorded or is a call's.
   */
  settled: Promise<OutputKnown | null>;
  /** Cancels its limits on the runner's clock. */
  cancelLimits: () => void;
} & (
  | {
      kind: "command";
      log: string;
      computer: Computer;
      run: CommandRun;
      /** The start of its output, up to `KEPT_END`, and its end, for search and its last lines. */
      head: string;
      tail: string;
      length: number;
      /** Set once the computer reported its end, after which it no longer moves or stops. */
      exited: boolean;
      /** The stop under way, through the computer, settling once it is confirmed. */
      stopping: Promise<boolean> | null;
      /** Reported lost, its stop not confirmed: still tracked, so a later stop tries again. */
      lost: boolean;
      /** Picked up after a restart (`pickUp`): its output never reached this runner, and its log holds it. */
      pickedUp: boolean;
    }
  | {
      kind: "serverCall";
      source: string;
      /** Its request, which settles with the server's answer and rejects once it was cancelled. */
      answer: Promise<ServerAnswer>;
      /** Set once the server answered or the request failed, after which it no longer moves or stops. */
      ended: boolean;
      /** Set just before its request goes, so a stop before says the server did not do it. */
      dispatched: boolean;
      /** Cancels the request, which the SDK tells the server with MCP's cancellation. */
      controller: AbortController;
    }
);
type Command = Extract<Task, { kind: "command" }>;
type ServerCall = Extract<Task, { kind: "serverCall" }>;

/** Who a task's end is recorded for: a task, or one a runner before this one left (`restarted`). */
type Ending = Pick<
  Task,
  "threadId" | "turnId" | "language" | "stoppedBy" | "tells"
>;

export function backgroundTasks({
  store,
  clock,
  computers,
  ended,
}: {
  store: Store;
  clock: Clock;
  /** The agents' computers. */
  computers: Computers;
  /** A task of the thread ended and its end is stored, so its agent may wake. */
  ended: (threadId: string) => void;
}): Tasks {
  /**
   * The tasks running now, by ID: each command from its start, so stops and the runner's count
   * reach it in the foreground too, and each server call once it moved to the background.
   */
  const tasks = new Map<string, Task>();
  /** Settles once `settleLost` is done; changes to tasks and chats wait for it from the start. */
  const recovered = Promise.withResolvers<void>();
  let closed = false;

  const logs = chatLogs(store, () => closed);
  const {
    stopCommand,
    stopTask,
    follow,
    endInForeground,
    settleLostOne,
    settleLostCalls,
  } = taskEnds({
    store,
    clock,
    computers,
    ended,
    logs,
    closed: () => closed,
    forget,
  });

  /** Tracks a task that runs, so stops and the runner's count reach it. */
  function own(task: Task): void {
    tasks.set(task.id, task);
  }

  function forget(task: Task): void {
    task.cancelLimits();
    tasks.delete(task.id);
  }

  /**
   * Starts the command (`launch`) and tracks it, under its time limit, in the step the computer
   * confirms it: `launch`'s promise is returned as it is, so its caller goes on in that step too.
   */
  function start(
    turn: Parameters<Tasks["forTurn"]>[0],
    request: CommandRequest,
  ): Promise<Command | null> {
    return launch({ store, clock, computers }, turn, request, (command) => {
      own(command);
      // The runner's clock counts no time asleep; the computer's own limit is the backstop.
      command.cancelLimits = clock.setTimeout(
        () => void stopCommand(command, "time_limit").catch(() => {}),
        request.limitMs,
      );
    });
  }

  /**
   * The task goes on in the background: its item starts in the call's turn, live while it runs,
   * and its end is recorded once it comes.
   */
  function toBackground(task: Task): TaskItem {
    task.phase = "background";
    own(task);
    const item = runningItem(task);
    const { threadId, turnId } = task;
    store.transaction(() => {
      store.appendComplete(threadId, turnId, item);
    });
    follow(task, item);
    return item;
  }

  /** The thread's tasks running in the background. */
  function tasksOf(threadId: string): Task[] {
    return [...tasks.values()].filter(
      (task) => task.threadId === threadId && task.phase === "background",
    );
  }

  /**
   * Sends a turn's server call, in the foreground until 2 minutes passed, then on in the background
   * unless the chat runs the most tasks it may.
   */
  function serverCall(
    turn: Parameters<Tasks["forTurn"]>[0],
    request: ServerCallRequest,
  ): Promise<ServerCallOutcome> {
    const call = callOf(turn, request, clock);
    call.answer = sendCall(clock, call, request);
    return untilMoved({ store, clock }, call, request.signal, toBackground);
  }

  /** The agent's `stop_task` of one of its tasks, which waits for its end. */
  async function agentStops(
    threadId: string,
    taskId: string,
  ): Promise<StopOutcome> {
    const task = tasks.get(taskId);
    if (task?.phase !== "background") return stopLostAgain(threadId, taskId);
    const lost = task.kind === "command" && task.lost;
    try {
      await stopTask(task, "agent");
    } catch {
      return { type: "failed" };
    }
    if (lost) return { type: "lost" };
    const output = await task.settled;
    const item = store.item(threadId, taskId)?.item;
    // Only the stop that won returns the end; else the notice of how it ended carries it.
    if (item?.type !== "task" || item.stoppedBy !== "agent")
      return { type: "ended" };
    if (task.kind === "serverCall")
      return {
        type: "stopped",
        task: item,
        note: callOutcome(item, null, task.dispatched),
        lines: "",
      };
    return {
      type: "stopped",
      task: item,
      ...stoppedCommand(item, output ?? { bytes: null, last: null }),
    };
  }

  /**
   * The agent's stop of a task that runs no longer here: a command a restart reported lost, which
   * only its log record holds, is stopped by its ID; any other ended.
   */
  async function stopLostAgain(
    threadId: string,
    taskId: string,
  ): Promise<StopOutcome> {
    if (!unresolved(threadId).includes(taskId)) return { type: "ended" };
    return (await settleLostOne(threadId, taskId))
      ? { type: "lost" }
      : { type: "failed" };
  }

  return {
    forTurn(turn) {
      const { threadId } = turn;
      return {
        async command(request) {
          if (
            request.background &&
            store.runningTasks(threadId) >= MAX_RUNNING_TASKS
          )
            return { type: "refused" };
          const command = await start(turn, request);
          if (command === null)
            return {
              type: "ended",
              exitCode: null,
              stoppedBy: "turn",
              confirmed: true,
            };
          // Stop that came while it started stops it, as in the foreground.
          if (request.background && !request.signal.aborted)
            return {
              type: "background",
              task: toBackground(command),
              moved: false,
            };
          return new Promise((resolve, reject) => {
            const { signal } = request;
            const onStop = () =>
              void stopCommand(command, "turn").catch(() => {});
            if (signal.aborted) onStop();
            else signal.addEventListener("abort", onStop, { once: true });
            // At its move point it goes on in the background, unless the chat runs the most tasks
            // it may: then it stays in the foreground until it ends or its time limit stops it. A
            // command Stop reached stays there too, also when the computer could not confirm the stop.
            const cancelMove = clock.setTimeout(() => {
              if (
                command.exited ||
                signal.aborted ||
                command.stopping !== null ||
                store.runningTasks(threadId) >= MAX_RUNNING_TASKS
              )
                return;
              signal.removeEventListener("abort", onStop);
              resolve({
                type: "background",
                task: toBackground(command),
                moved: true,
              });
            }, request.waitMs);
            void command.run.ended
              .then(async (end) => {
                if (command.phase === "background") return;
                cancelMove();
                signal.removeEventListener("abort", onStop);
                resolve(await endInForeground(command, end));
              })
              .catch((error: unknown) => {
                cancelMove();
                signal.removeEventListener("abort", onStop);
                forget(command);
                reject(error);
              });
          });
        },
        serverCall: (request) => serverCall(turn, request),
        async stop(taskId) {
          await recovered.promise;
          if (store.item(threadId, taskId)?.item.type !== "task")
            return { type: "missing" };
          return agentStops(threadId, taskId);
        },
      };
    },

    async stop(threadId, taskId) {
      await recovered.promise;
      const task = tasks.get(taskId);
      if (task?.threadId === threadId && task.phase === "background") {
        await stopTask(task, "user");
        await task.settled;
      } else if (unresolved(threadId).includes(taskId))
        await stopUnresolved(threadId, taskId);
    },

    // Their notices arrive together, so an idle agent wakes once for all of them.
    async stopAll(threadId, by) {
      await recovered.promise;
      const stopping = tasksOf(threadId);
      for (const task of stopping)
        if (task.tells === "wake") task.tells = "notice";
      const stops = await Promise.allSettled(
        stopping.map((task) => stopTask(task, by)),
      );
      // One that still runs tells its agent when it ends, as any task does.
      stopping.forEach((task, index) => {
        if (stops[index]?.status === "rejected" && task.tells === "notice")
          task.tells = "wake";
      });
      // A task recovery reported lost tells nothing more once it is stopped.
      const retried = await Promise.allSettled(
        unresolved(threadId)
          .filter((id) => store.item(threadId, id)?.item.type === "task")
          .map((id) => stopUnresolved(threadId, id)),
      );
      await Promise.all(
        stopping.flatMap((task, index) =>
          stops[index]?.status === "fulfilled" ? [task.settled] : [],
        ),
      );
      if (stopping.length > 0 && !closed) ended(threadId);
      const failed = [...stops, ...retried].find(
        (each) => each.status === "rejected",
      );
      if (failed !== undefined) throw failed.reason;
    },

    async remove(threadIds) {
      await recovered.promise;
      const ofKind = (kind: Task["kind"]) =>
        threadIds.flatMap(tasksOf).filter((task) => task.kind === kind);
      const removing = ofKind("command");
      for (const task of removing) task.tells = "held";
      try {
        await Promise.all(removing.map((task) => stopTask(task, "user")));
        // Their records go with the chat, so the computer must confirm their stop first.
        for (const threadId of threadIds)
          for (const id of unresolved(threadId))
            await stopUnresolved(threadId, id);
      } catch (error) {
        // The deletion fails, and a task that still runs tells the agent when it ends.
        for (const task of removing) task.tells = "wake";
        throw error;
      }
      // A call's stop cannot fail, so the calls stop once the commands did.
      const cancelling = ofKind("serverCall");
      for (const task of cancelling) {
        task.tells = "held";
        void stopTask(task, "user");
      }
      await Promise.all(
        [...removing, ...cancelling].map((task) => task.settled),
      );
    },

    release: (threadIds) => releaseHeld(store, ended, threadIds),

    running: () => tasks.size,

    async settleLost() {
      try {
        settleLostCalls();
        await settleLost();
      } finally {
        recovered.resolve();
      }
    },

    ready: () => recovered.promise,

    async close() {
      closed = true;
      // A server call's request ends as the MCP connections close after this, and records nothing.
      for (const task of tasks.values()) {
        task.cancelLimits();
        if (task.kind === "command") task.run.release();
      }
      tasks.clear();
      await logs.idle();
    },
  };

  /**
   * Settles every command a runner before this one left running, from the logs whose command had
   * not ended. A task is picked up again; one the computer cannot follow is stopped and ends lost
   * with its log kept and a notice that says what is known; a call's command had no task, and is
   * stopped, and its log goes. A record stays, for the next start, unless the computer confirms the
   * command stopped or the task was picked up.
   */
  async function settleLost(): Promise<void> {
    for (const { threadId, itemId } of store.unfinishedLogs())
      if (!(await pickUp(threadId, itemId)))
        await settleLostOne(threadId, itemId);
    // A runner lost between a task's end and the eviction after it left its chat over its total.
    for (const threadId of store.overBudget(MAX_CHAT_LOG_BYTES)) {
      const agentId = store.thread(threadId)?.agentId;
      if (agentId === undefined) continue;
      await computers.forAgent(agentId).then(
        (computer) => logs.trim(threadId, computer),
        (error: unknown) =>
          console.error(`logs of ${threadId} not trimmed:`, error),
      );
    }
    await logs.idle();
  }

  /**
   * The thread's commands a runner before this one left, which its recovery could neither pick up
   * nor stop: their log rows are all that holds them (`settleLostOne`).
   */
  function unresolved(threadId: string): string[] {
    return store
      .unfinishedLogs()
      .filter((log) => log.threadId === threadId && !tasks.has(log.itemId))
      .map((log) => log.itemId);
  }

  /** Stops such a command again, by its ID; rejects when the computer still does not confirm it. */
  async function stopUnresolved(threadId: string, itemId: string) {
    if (!(await settleLostOne(threadId, itemId)))
      throw new Error(`command ${itemId} not stopped`);
  }

  /**
   * Follows again a task a runner before this one left running, through the computer: from then
   * on it is the runner's as if that runner had never gone, and its end, also one that came
   * meanwhile, is settled as any task's, its output read from its log. Its time limit is the
   * computer's lifetime for it alone, which counts no time asleep, as the runner's clock since its
   * start would. A task of an archived chat is stopped again, as archiving does, in case the runner before stopped before its stop
   * reached it. False when the log is no running task's, as a call's command, or the computer
   * cannot follow it, or does not say so within `PICK_UP_WAIT_MS`, which leaves it to be stopped.
   */
  function pickUp(threadId: string, itemId: string): Promise<boolean> {
    const found = store.item(threadId, itemId);
    if (found?.item.type !== "task" || found.item.status !== "running")
      return Promise.resolve(false);
    const { turnId, item: task } = found;
    const agentId = store.thread(threadId)?.agentId ?? "";
    // `rejoin`'s promise as it is, so recovery goes on in the step the task is followed.
    return rejoin(
      clock,
      computers,
      { threadId, turnId, agentId, task },
      (command) => {
        own(command);
        follow(command, task);
        if (store.thread(threadId)?.archived) {
          command.tells = "notice";
          void stopCommand(command, "archived").catch(() => {});
        }
      },
    );
  }
}

/**
 * How the background tasks stop and end: stops through the computer or by cancelling a call, and
 * every way a task's end is recorded, with its notice and its log (`logs`). Records nothing once
 * the runner closed (`closed`); `forget` lets go of a task that ended.
 */
function taskEnds({
  store,
  clock,
  computers,
  ended,
  logs,
  closed,
  forget,
}: Parameters<typeof backgroundTasks>[0] & {
  logs: ReturnType<typeof chatLogs>;
  closed: () => boolean;
  forget: (task: Task) => void;
}) {
  const { dropLog, keepLostLog, trim } = logs;

  /**
   * Stops the command through the computer, which confirms none of its processes is left; the
   * first reason given is the stop's. One that ended stays as it ended. A stop that cannot be
   * confirmed rejects, and a later one tries again.
   */
  function stopCommand(command: Command, by: StopReason): Promise<boolean> {
    if (command.exited) return Promise.resolve(false);
    if (command.stopping !== null) return command.stopping;
    command.stoppedBy = by;
    const stopping = command.computer.stopTask(command.id, by).then(
      async (killed) => {
        if (!command.lost) return killed;
        // Reported lost before: confirmed stopped now, its log is kept.
        forget(command);
        keepLostLog(
          command.threadId,
          command.computer,
          command.id,
          await lostLog(command.computer, command.log),
        );
        return killed;
      },
      (error: unknown) => {
        // The command stays tracked, so a later stop tries again.
        console.error(`task ${command.id} not stopped:`, error);
        command.stopping = null;
        command.stoppedBy = null;
        throw error;
      },
    );
    command.stopping = stopping;
    return stopping;
  }

  /** Stops the task: a command through its computer, a server call by cancelling its request. */
  function stopTask(task: Task, by: StopReason): Promise<unknown> {
    if (task.kind === "command") return stopCommand(task, by);
    stopCall(task, by);
    return Promise.resolve();
  }

  /** Records the task's end once the computer reports it or the server answers. */
  function follow(task: Task, running: TaskItem): void {
    const end: Promise<OutputKnown | null> =
      task.kind === "command"
        ? task.run.ended.then((ended) => finish(task, running, ended))
        : task.answer
            .then(
              (answer) => settleCall(task, running, answer),
              () => settleCall(task, running, null),
            )
            .then(() => null);
    task.settled = end.catch((error: unknown) => {
      console.error(`task ${task.id} not recorded:`, error);
      return null;
    });
  }

  /**
   * A task's end, with what it printed: what reached the runner, or for one picked up again one
   * read of its log; returns what its notice says of its output. One the runner lost touch with is no exit: it is stopped through the computer
   * first, and its record stays unless that is confirmed, for the next runner to stop.
   */
  async function finish(
    command: Command,
    running: TaskItem,
    end: CommandEnd,
  ): Promise<OutputKnown | null> {
    if (end.type === "exited") {
      command.exited = true;
      const output = !command.pickedUp
        ? { bytes: end.bytes, text: searchText(command), last: command.tail }
        : end.bytes === 0
          ? { bytes: 0, text: "", last: "" }
          : await lostLog(command.computer, command.log);
      return settle(command, running, end, output);
    }
    await lose(command, running);
    return null;
  }

  /** A task the runner lost touch with: stopped, then reported lost, its log kept once that is confirmed. */
  async function lose(command: Command, running: TaskItem): Promise<void> {
    let killed: boolean | null = null;
    try {
      killed = await command.computer.stopTask(command.id);
    } catch (error) {
      console.error(`task ${command.id} lost and not stopped:`, error);
    }
    if (closed() || store.thread(command.threadId) === undefined)
      return forget(command);
    const read =
      killed === null ? null : await lostLog(command.computer, command.log);
    // Without a read of its log, the lines the runner received are all it has.
    const known =
      read === null
        ? { bytes: null, last: lastLines(command.tail), received: true }
        : knownOf(read);
    recordLost(command, running, killed === null, (lost) =>
      notice(lost, taskOutput(lost, known), {
        lost: { restart: false, killed },
      }),
    );
    if (killed === null) {
      // Still the runner's to stop: a later stop, or its time limit, tries again and keeps its log.
      command.lost = true;
      return;
    }
    forget(command);
    keepLostLog(command.threadId, command.computer, command.id, read);
  }

  /**
   * Records a command's end (`recordEnd`) with its log (dropped when empty) and what it printed
   * (`output`, null when its log could not be read) indexed for search; then lets the computer
   * forget it and keeps the chat's finished logs within their total. Returns what its notice
   * tells of its output (`taskOutput`).
   */
  function settle(
    command: Command,
    running: TaskItem,
    end: Extract<CommandEnd, { type: "exited" }>,
    output: LostLog | null,
  ): OutputKnown | null {
    forget(command);
    const { threadId } = command;
    if (closed() || store.thread(threadId) === undefined) return null;
    // A stop of a runner before this one gave its reason to the computer, which kept it.
    const by = stopperOf(end, command.stoppedBy ?? end.reason ?? null);
    const item: TaskItem = {
      ...running,
      status: statusOf(by, end.exitCode),
      stoppedBy: by === "turn" || by === "unknown" ? null : by,
      exitCode: end.exitCode,
      endedAt: endTime(clock, command, end),
    };
    const known = {
      bytes: end.bytes,
      last: output === null ? null : lastLines(output.last),
      logFailed: end.logFailed,
    };
    recordEnd(
      command,
      item,
      notice(item, taskOutput(item, known), { recorded: command.pickedUp }),
      () => keepLog(store, threadId, item.id, end.bytes, output?.text ?? ""),
    );
    retire(command.computer, command.id);
    if (end.bytes === 0) dropLog(threadId, command.computer, item.id);
    trim(threadId, command.computer);
    return known;
  }

  /**
   * Records a task's end, every way it ends: its item and the thread's count, with `also` in
   * the same transaction, and the notice that tells the agent (`text`), unless the agent itself stopped it
   * through this runner, which `stop_task` told it; then lets its agent wake, unless its end only
   * leaves the notice or holds it (`tells`).
   */
  function recordEnd(
    task: Ending,
    item: TaskItem,
    text: string,
    also = () => {},
  ): void {
    const { threadId } = task;
    store.transaction(() => {
      store.append(threadId, {
        type: "item/updated",
        turnId: task.turnId,
        item,
      });
      also();
      if (!(item.stoppedBy === "agent" && task.stoppedBy === "agent"))
        store.saveDelivery(threadId, {
          itemId: item.id,
          text,
          serverId: null,
          words: false,
          held: task.tells === "held",
          language: task.language,
        });
      if (failedOnItsOwn(item)) store.failThread(threadId);
    });
    if (task.tells === "wake") ended(threadId);
  }

  /**
   * Records a running task lost, with the notice `say` gives of what is known, and whether
   * its stop is still to be confirmed (`unconfirmedStop`).
   */
  function recordLost(
    task: Ending,
    running: TaskItem,
    unconfirmed: boolean,
    say: (lost: TaskItem) => string,
  ): void {
    const lost: TaskItem = {
      ...running,
      status: "lost",
      endedAt: clock.now(),
      ...(unconfirmed && { unconfirmedStop: true }),
    };
    recordEnd(task, lost, say(lost));
  }

  /**
   * Records a server call's end (`recordEnd`), from the server's answer, or none when its request
   * was cancelled or failed otherwise, with a long result's file.
   */
  async function settleCall(
    call: ServerCall,
    running: TaskItem,
    answer: ServerAnswer | null,
  ): Promise<void> {
    // Tracked until its end is recorded, so a deletion meanwhile waits for it and finds its file.
    try {
      const { threadId } = call;
      if (closed() || store.thread(threadId) === undefined) return;
      const item: TaskItem = {
        ...running,
        ...callEnd(answer, call.stoppedBy),
        endedAt: clock.now(),
      };
      const result =
        answer === null || answer.lost !== null
          ? null
          : await keepResult(computers, call, answer.outcome);
      if (closed() || store.thread(threadId) === undefined) return;
      recordEnd(
        call,
        item,
        callNotice(
          item,
          result?.text ?? null,
          answer?.lost ?? null,
          call.dispatched,
        ),
        () => {
          if (result?.saved !== undefined)
            store.saveFile(
              call.agentId,
              result.saved.file,
              result.saved.data,
              threadId,
            );
        },
      );
    } finally {
      forget(call);
    }
  }

  /**
   * Reports lost the server calls a runner before this one left in the background: their
   * connections ended with it, so what the servers did is unknown.
   */
  function settleLostCalls(): void {
    for (const { threadId, turnId, item } of store.runningTaskItems())
      if (item.kind === "serverCall")
        recordLost(restarted(threadId, turnId), item, false, (lost) =>
          callNotice(lost, null, "the runner restarted"),
        );
  }

  /**
   * A command's end in the foreground: its log row goes with its log, which the computer dropped;
   * one the runner lost touch with is stopped through the computer first, and its row stays unless
   * that is confirmed.
   */
  async function endInForeground(
    command: Command,
    end: CommandEnd,
  ): Promise<CommandOutcome> {
    forget(command);
    if (end.type === "detached") return lostInForeground(command);
    if (!closed()) {
      store.transaction(() => store.deleteLog(command.id));
      retire(command.computer, command.id);
    }
    return {
      type: "ended",
      exitCode: end.exitCode,
      stoppedBy: stopperOf(end, command.stoppedBy),
      confirmed: true,
    };
  }

  /** A command in the foreground the runner lost touch with, stopped through the computer. */
  async function lostInForeground(command: Command): Promise<CommandOutcome> {
    let confirmed = true;
    try {
      await command.computer.stopTask(command.id);
      await removePaths(command.computer, [command.log]);
      if (!closed()) {
        store.transaction(() => store.deleteLog(command.id));
        retire(command.computer, command.id);
      }
    } catch (error) {
      console.error(`command ${command.id} lost and not stopped:`, error);
      confirmed = false;
    }
    return { type: "ended", exitCode: null, stoppedBy: "lost", confirmed };
  }

  /** True once the command is confirmed stopped; its record stays otherwise. */
  async function settleLostOne(
    threadId: string,
    itemId: string,
  ): Promise<boolean> {
    const found = store.item(threadId, itemId);
    const task = found?.item.type === "task" ? found.item : undefined;
    const stopped = await stopLost(store, computers, threadId, itemId);
    // One read of its log, for its notice, its size and the search index alike.
    const read =
      stopped === null || task === undefined
        ? null
        : await lostLog(stopped.computer, logPath(itemId));
    const lost = { restart: true, killed: stopped?.killed ?? null };
    const known = knownOf(read);
    if (task?.status === "running" && found !== undefined)
      recordLost(
        restarted(threadId, found.turnId),
        task,
        stopped === null,
        (item) => notice(item, taskOutput(item, known), { lost }),
      );
    if (stopped === null) return false;
    if (task !== undefined) {
      keepLostLog(threadId, stopped.computer, task.id, read);
      return true;
    }
    await removePaths(stopped.computer, [logPath(itemId)]).catch(() => {});
    store.transaction(() => store.deleteLog(itemId));
    retire(stopped.computer, itemId);
    return true;
  }

  return {
    stopCommand,
    stopTask,
    follow,
    endInForeground,
    settleLostOne,
    settleLostCalls,
  };
}

/**
 * The chats' finished logs in the agents' computers: each kept with what the search index holds
 * of it, or removed when empty, and the oldest evicted while a chat's pass their total. Writes
 * nothing once the runner closed (`closed`).
 */
function chatLogs(store: Store, closed: () => boolean) {
  /** Each thread's eviction of logs under way, one at a time; `close` waits for them. */
  const trims = new Map<string, Promise<void>>();

  /** Removes an empty log from the computer; its row went already. */
  function dropLog(threadId: string, computer: Computer, itemId: string) {
    track(
      threadId,
      removePaths(computer, [logPath(itemId)]).catch((error: unknown) =>
        console.error(`log ${itemId} not removed:`, error),
      ),
    );
  }

  /**
   * Keeps the log of a lost task, as read once its command was confirmed stopped, and trims the
   * chat's; its item no longer waits for that stop.
   */
  function keepLostLog(
    threadId: string,
    computer: Computer,
    taskId: string,
    read: LostLog | null,
  ) {
    if (closed() || store.thread(threadId) === undefined) return;
    const bytes = read?.bytes ?? 0;
    store.transaction(() => {
      keepLog(store, threadId, taskId, bytes, read?.text ?? "");
      const found = store.item(threadId, taskId);
      if (found?.item.type !== "task" || !found.item.unconfirmedStop) return;
      const { unconfirmedStop: _, ...item } = found.item;
      store.append(threadId, {
        type: "item/updated",
        turnId: found.turnId,
        item,
      });
    });
    retire(computer, taskId);
    if (bytes === 0) dropLog(threadId, computer, taskId);
    trim(threadId, computer);
  }

  /** Runs `work` after the thread's log work before it, and lets `close` wait for it. */
  function track(threadId: string, work: Promise<void>): void {
    const next = (trims.get(threadId) ?? Promise.resolve()).then(() => work);
    trims.set(threadId, next);
    void next.then(() => {
      if (trims.get(threadId) === next) trims.delete(threadId);
    });
  }

  /**
   * Deletes the chat's oldest finished logs while all of them pass `MAX_CHAT_LOG_BYTES`,
   * from the chat's kept total, reading the oldest in batches.
   */
  function trim(threadId: string, computer: Computer): void {
    const work = (trims.get(threadId) ?? Promise.resolve()).then(async () => {
      for (;;) {
        const total = store.logTotal(threadId);
        if (closed() || total <= MAX_CHAT_LOG_BYTES) return;
        const dropped = overflowing(
          store.oldestLogs(threadId, EVICTION_BATCH),
          total,
          MAX_CHAT_LOG_BYTES,
        );
        await removePaths(computer, dropped.map(logPath));
        if (closed()) return;
        store.transaction(() => {
          for (const itemId of dropped) store.deleteLog(itemId);
        });
      }
    });
    const caught = work.catch((error: unknown) =>
      console.error(`logs not trimmed in ${threadId}:`, error),
    );
    trims.set(threadId, caught);
    void caught.then(() => {
      if (trims.get(threadId) === caught) trims.delete(threadId);
    });
  }

  return {
    dropLog,
    keepLostLog,
    trim,
    /** Settles once the evictions under way are done. */
    idle: () => Promise.all(trims.values()),
  };
}

/**
 * The call in the foreground: Stop (`signal`) cancels it, and at 2 minutes it goes on as a task
 * (`toBackground`) unless it ended, is being stopped or the chat runs the most tasks it may.
 */
function untilMoved(
  { store, clock }: { store: Store; clock: Clock },
  call: ServerCall,
  signal: AbortSignal,
  toBackground: (task: Task) => TaskItem,
): Promise<ServerCallOutcome> {
  return new Promise((resolve, reject) => {
    const onStop = () => stopCall(call, "turn");
    if (signal.aborted) onStop();
    else signal.addEventListener("abort", onStop, { once: true });
    const cancelMove = clock.setTimeout(() => {
      if (
        call.ended ||
        call.stoppedBy !== null ||
        store.runningTasks(call.threadId) >= MAX_RUNNING_TASKS
      )
        return;
      signal.removeEventListener("abort", onStop);
      resolve({ type: "background", task: toBackground(call) });
    }, CALL_MOVE_MS);
    /** Whether the call ended in the foreground, which then lets go of its move and Stop. */
    const inForeground = () => {
      if (call.phase === "background") return false;
      cancelMove();
      signal.removeEventListener("abort", onStop);
      return true;
    };
    call.answer.then(
      ({ outcome }) => {
        if (inForeground()) resolve({ type: "answered", outcome });
      },
      (error: unknown) => {
        if (!inForeground()) return;
        const by = call.stoppedBy;
        if (by === "idle_limit" || by === "time_limit")
          resolve({ type: "stopped", by, dispatched: call.dispatched });
        else reject(error);
      },
    );
  });
}

/** The item of a task that goes on in the background, running. */
function runningItem(task: Task): TaskItem {
  return {
    type: "task",
    id: task.id,
    kind: task.kind,
    title: task.title,
    log: task.kind === "command" ? task.log : null,
    status: "running",
    stoppedBy: null,
    exitCode: null,
    startedAt: task.startedAt,
    endedAt: null,
    ...(task.callId !== undefined && { callId: task.callId }),
  };
}

/** A deletion of the threads failed: the notices `remove` held wake their agents. */
function releaseHeld(
  store: Store,
  ended: (threadId: string) => void,
  threadIds: string[],
): void {
  const held = store
    .heldDeliveries()
    .filter(
      ({ threadId, cardId }) =>
        threadIds.includes(threadId) &&
        store.item(threadId, cardId)?.item.type === "task",
    );
  store.transaction(() => {
    for (const { threadId, cardId } of held)
      store.releaseDelivery(threadId, cardId);
  });
  for (const threadId of new Set(held.map(({ threadId }) => threadId)))
    ended(threadId);
}

/**
 * Starts the command; `own` tracks it in the step the computer owns it, so a stop reaches it from
 * then on. Null when Stop came while the computer started, which launches nothing.
 */
async function launch(
  {
    store,
    clock,
    computers,
  }: { store: Store; clock: Clock; computers: Computers },
  turn: Parameters<Tasks["forTurn"]>[0],
  request: CommandRequest,
  adopt: (command: Command) => void,
): Promise<Command | null> {
  const id = randomUUID();
  const computer = await computers.forAgent(turn.agentId);
  if (request.signal.aborted) return null;
  // Its log is recorded before it starts, so a runner lost while it runs finds it (`settleLost`).
  store.transaction(() => store.saveLog(turn.threadId, id));
  // The command exists before it runs, so output it reports at once has somewhere to go.
  const command = commandOf({
    ...turn,
    id,
    callId: request.callId,
    title: request.title,
    computer,
    startedAt: clock.now(),
    phase: "foreground",
    pickedUp: false,
  }) as Command;
  command.run = computer.run(request.command, {
    taskId: id,
    log: logPath(id),
    limitSeconds: Math.ceil(request.limitMs / 1000),
    onOutput: (chunk) => {
      keep(command, chunk);
      if (command.phase === "foreground") request.onOutput(chunk);
    },
    keepLog: () => {
      command.exited = true;
      return command.phase === "background";
    },
  });
  try {
    await command.run.started;
  } catch (error) {
    // It may have started all the same: its row goes only once the computer says nothing of it
    // runs, and stays for the next start's recovery otherwise.
    if (
      await computer.stopTask(id).then(
        () => true,
        () => false,
      )
    ) {
      store.transaction(() => store.deleteLog(id));
      retire(computer, id);
    }
    throw error;
  }
  adopt(command);
  return command;
}

/** A server call the runner starts to send: in the foreground, no stop under way. */
function callOf(
  turn: Parameters<Tasks["forTurn"]>[0],
  request: ServerCallRequest,
  clock: Clock,
): ServerCall {
  return {
    ...turn,
    kind: "serverCall",
    id: randomUUID(),
    callId: request.callId,
    title: request.title,
    source: request.source,
    startedAt: clock.now(),
    phase: "foreground",
    ended: false,
    dispatched: false,
    controller: new AbortController(),
    stoppedBy: null,
    tells: "wake",
    settled: Promise.resolve(null),
    cancelLimits: () => {},
  } as Omit<ServerCall, "answer"> as ServerCall;
}

/** A command the runner starts to follow: none of its output yet, no stop under way. */
function commandOf(
  fields: Pick<
    Command,
    | "id"
    | "threadId"
    | "turnId"
    | "agentId"
    | "language"
    | "title"
    | "computer"
    | "startedAt"
    | "phase"
    | "pickedUp"
  > & { callId?: string },
): Omit<Command, "run"> {
  return {
    ...fields,
    kind: "command",
    log: logPath(fields.id),
    head: "",
    tail: "",
    length: 0,
    exited: false,
    stoppedBy: null,
    stopping: null,
    tells: "wake",
    lost: false,
    settled: Promise.resolve(null),
    cancelLimits: () => {},
  };
}

/**
 * Lets the computer forget a command whose end is recorded, or confirmed stopped: until then it
 * keeps the end for a runner that picks the task up again.
 */
function retire(computer: Computer, id: string): void {
  computer
    .forgetTask(id)
    .catch((error: unknown) =>
      console.error(`record of ${id} not removed:`, error),
    );
}

/**
 * When a task ended: now, or by the computer's count when it kept the end while no runner
 * followed the task, never later than now.
 */
function endTime(
  clock: Clock,
  command: Command,
  end: Extract<CommandEnd, { type: "exited" }>,
): number {
  if (end.seconds === undefined) return clock.now();
  return Math.min(clock.now(), command.startedAt + end.seconds * 1000);
}

/**
 * A task a runner before this one left, as its end is recorded: its notice carries no language,
 * and the runner wakes the agents once it has settled them all.
 */
function restarted(threadId: string, turnId: string): Ending {
  return {
    threadId,
    turnId,
    language: null,
    stoppedBy: null,
    tells: "notice",
  };
}

/**
 * Keeps a finished log's size, and what of it the runner holds in the search index; an
 * empty log has nothing to keep and goes. Call inside a transaction.
 */
function keepLog(
  store: Store,
  threadId: string,
  itemId: string,
  bytes: number,
  text: string,
) {
  if (bytes === 0) return store.deleteLog(itemId);
  store.logEnded(itemId, bytes);
  store.indexText(threadId, itemId, text);
}

/**
 * A lost task's log, read once its command is stopped: its size, its first and last `KEPT_END`
 * bytes, which the search index holds, and its end, for its last lines; null when it cannot be
 * read. The one read a settlement makes of it.
 */
async function lostLog(
  computer: Computer,
  log: string,
): Promise<LostLog | null> {
  try {
    const start = await computer.readPart(log, KEPT_END);
    const size = start.size;
    const head = Buffer.from(start.data).toString();
    if (size <= KEPT_END) return { bytes: size, text: head, last: head };
    const end = await computer.readPart(log, KEPT_END, {
      line: 1,
      skip: size - KEPT_END,
    });
    const tail = Buffer.from(end.data).toString();
    return { bytes: size, text: `${head}\n…\n${tail}`, last: tail };
  } catch {
    return null;
  }
}

/** Cancels the call, unless it ended or a stop came first, whose reason stays the stop's. */
function stopCall(call: ServerCall, by: Stopper): void {
  if (call.ended || call.stoppedBy !== null) return;
  call.stoppedBy = by;
  call.controller.abort();
}

/**
 * Sends the call's request under its limits, which run from its start, in the foreground and
 * the background together, the idle one set again by each progress notification, as the official
 * MCP SDK and Claude Code do.
 */
function sendCall(
  clock: Clock,
  call: ServerCall,
  request: ServerCallRequest,
): Promise<ServerAnswer> {
  const idle = () =>
    clock.setTimeout(() => stopCall(call, "idle_limit"), request.idleMs);
  let cancelIdle = idle();
  const cancelTotal = clock.setTimeout(
    () => stopCall(call, "time_limit"),
    CALL_LIMIT_MS,
  );
  call.cancelLimits = () => {
    cancelIdle();
    cancelTotal();
  };
  return request
    .send(
      call.controller.signal,
      () => {
        if (call.ended) return;
        cancelIdle();
        cancelIdle = idle();
      },
      () => {
        call.dispatched = true;
      },
    )
    .finally(() => {
      call.ended = true;
      call.cancelLimits();
    });
}

/**
 * A server call's result as its notice gives it, under the rule for a tool's long output: cut
 * as any output is kept, whole up to `MAX_BODY_LENGTH`, else a preview, its whole saved as
 * `/workspace/outputs/<task>.txt` in the agent's computer and kept with the chat.
 */
async function keepResult(
  computers: Computers,
  call: ServerCall,
  outcome: ToolOutcome,
): Promise<{ text: string; saved?: { file: AgentFile; data: Uint8Array } }> {
  const kept = cut(outcome.forModel, OUTPUT_KEPT);
  const note = outcome.note === undefined ? {} : { note: outcome.note };
  if (kept.length <= MAX_BODY_LENGTH)
    return {
      text: outputForModel(call.source, kept, kept.length, undefined, note),
    };
  const data = new TextEncoder().encode(kept);
  const file: AgentFile = {
    id: randomUUID(),
    name: `${call.id}.txt`,
    path: `/workspace/outputs/${call.id}.txt`,
    size: data.length,
    mediaType: "text/plain",
  };
  try {
    await (await computers.forAgent(call.agentId)).writeFile(file.path, data);
  } catch (error) {
    console.error(`result of task ${call.id} not saved:`, error);
    return {
      text: RESULT_NOT_SAVED,
    };
  }
  return {
    text: outputForModel(call.source, bodyPreview(kept), kept.length, file, {
      ...note,
      cut: outcome.forModel.length > 2 * OUTPUT_KEPT,
    }),
    saved: { file, data },
  };
}

/**
 * Follows again, through the computer, the command of a task a runner before this one left
 * running, and gives it to `adopt` in the step the computer answers. False, logged, when the
 * computer cannot follow it, or does not say so within `PICK_UP_WAIT_MS`.
 */
async function rejoin(
  clock: Clock,
  computers: Computers,
  {
    threadId,
    turnId,
    agentId,
    task,
  }: { threadId: string; turnId: string; agentId: string; task: TaskItem },
  adopt: (command: Command) => void,
): Promise<boolean> {
  try {
    const computer = await computers.forAgent(agentId);
    const run = computer.pickUp(task.id);
    await answered(clock, run);
    adopt({
      ...commandOf({
        id: task.id,
        threadId,
        turnId,
        agentId,
        language: null,
        title: task.title,
        computer,
        startedAt: task.startedAt,
        phase: "background",
        pickedUp: true,
      }),
      run,
    });
    return true;
  } catch (error) {
    console.error(`task ${task.id} not picked up:`, error);
    return false;
  }
}

/** Waits for a picked-up task's start, at most `PICK_UP_WAIT_MS`; lets go of it after that. */
async function answered(clock: Clock, run: CommandRun): Promise<void> {
  let cancel = () => {};
  const late = new Promise<never>((_, reject) => {
    cancel = clock.setTimeout(() => {
      run.release();
      reject(new Error("The computer did not answer in time."));
    }, PICK_UP_WAIT_MS);
  });
  try {
    await Promise.race([run.started, late]);
  } finally {
    cancel();
  }
}

/** Stops a lost runner's command: its computer and whether it still ran, or null when that is not confirmed. */
async function stopLost(
  store: Store,
  computers: Computers,
  threadId: string,
  itemId: string,
): Promise<{ computer: Computer; killed: boolean } | null> {
  try {
    const computer = await computers.forAgent(
      store.thread(threadId)?.agentId ?? "",
    );
    return { computer, killed: await computer.stopTask(itemId) };
  } catch (error) {
    console.error(`command ${itemId} of a lost runner not stopped:`, error);
    return null;
  }
}

/** A lost task's log as read once: its size, what the search index holds of it and its end. */
type LostLog = { bytes: number; text: string; last: string };

/**
 * What stopped a command, from its end: the computer's own limits first, then a stop that found
 * some of it still running, with the reason the runner gave it, or `unknown` when it gave none
 * that is still known; none when it ended first.
 */
function stopperOf(
  end: Extract<CommandEnd, { type: "exited" }>,
  stoppedBy: Stopper | null,
): Stopper | "unknown" | null {
  if (end.overflow) return "output_limit";
  if (end.limit) return "time_limit";
  return end.stopped ? (stoppedBy ?? "unknown") : null;
}

/**
 * A server call's status and what stopped it: from the server's answer, which a lost connection
 * leaves unknown, or, with none, from the stop that cancelled its request.
 */
function callEnd(
  answer: ServerAnswer | null,
  stoppedBy: Stopper | null,
): Pick<TaskItem, "status" | "stoppedBy"> {
  if (answer === null)
    return stoppedBy === null || stoppedBy === "turn"
      ? { status: "lost", stoppedBy: null }
      : { status: "stopped", stoppedBy };
  if (answer.lost !== null) return { status: "lost", stoppedBy: null };
  return {
    status: answer.outcome.error === null ? "completed" : "failed",
    stoppedBy: null,
  };
}

/**
 * A task's status from what stopped it and its exit code; a stop by its turn, which reached it in
 * the foreground, leaves the status to the exit code.
 */
function statusOf(
  by: Stopper | "unknown" | null,
  exitCode: number | null,
): TaskItem["status"] {
  if (by !== null && by !== "turn") return "stopped";
  return exitCode === 0 ? "completed" : "failed";
}

/**
 * The oldest of `logs` to delete so the chat's `total` comes within `cap`, oldest first; all of
 * them when that is not enough, and the next batch goes on.
 */
export function overflowing(
  logs: { itemId: string; bytes: number }[],
  total: number,
  cap: number,
): string[] {
  const dropped: string[] = [];
  let left = total;
  for (const { itemId, bytes } of logs) {
    if (left <= cap) break;
    dropped.push(itemId);
    left -= bytes;
  }
  return dropped;
}

/** What a read of a lost task's log tells of its output; null when it was not read. */
function knownOf(read: LostLog | null): OutputKnown {
  return {
    bytes: read?.bytes ?? null,
    last: read === null ? null : lastLines(read.last),
  };
}

/** Keeps the start and the end of a command's output, `KEPT_END` characters each. */
function keep(command: Command, chunk: string): void {
  command.length += chunk.length;
  if (command.head.length < KEPT_END)
    command.head += chunk.slice(0, KEPT_END - command.head.length);
  command.tail = (command.tail + chunk).slice(-KEPT_END);
}

/** What of a command's output the search index holds: its start and its end, bounded. */
function searchText(command: Command): string {
  const after = command.length - command.head.length;
  if (after === 0) return command.head;
  if (after <= command.tail.length)
    return command.head + command.tail.slice(-after);
  return `${command.head}\n…\n${command.tail}`;
}

/** Where a task's log is in the agent's computer. */
export function logPath(taskId: string): string {
  return `/workspace/outputs/${taskId}.log`;
}

/**
 * Runs `work` on the agent's computer after its earlier exclusive work ends: a turn's copies of a
 * message's files and their removal once the message is deleted, so a copy never lands after the
 * removal that should have taken it.
 */
export const exclusive = keyedQueue();

/** Removes files and folders from the agent's computer; fails when `rm` does. */
export async function removePaths(
  computer: Computer,
  paths: string[],
): Promise<void> {
  if (paths.length === 0) return;
  // Relative to /workspace, where the command runs.
  const quoted = paths.map(
    (path) =>
      `'${posix.relative("/workspace", path).replaceAll("'", "'\\''")}'`,
  );
  const ran = await computer.exec(`rm -rf -- ${quoted.join(" ")}`, {
    cwd: "/workspace",
    timeoutMs: 60_000,
  });
  if (ran.exitCode !== 0) throw new Error(`rm exited with ${ran.exitCode}`);
}

/** The last lines of a command's output, as its notice gives them. */
function lastLines(tail: string): string {
  return tail
    .replace(/\n$/, "")
    .split("\n")
    .slice(-LAST_LINES)
    .join("\n")
    .slice(-LAST_CHARACTERS);
}
