// The agents' computers as plain processes, for tests that run without Docker. Each agent's
// computer is a folder under `root`, named by the agent's ID, and a path in the computer is that
// path under it: `/workspace/a.txt` is `<root>/<agent>/workspace/a.txt`. Commands run with bash in
// the folder that stands for their working directory, as the test's own user and with no sandbox,
// so a test's commands use relative paths; a spawned program runs directly, without a shell. A
// `shell` command's task is its process group (on Windows its process tree), recorded by its
// leader's process ID in `<root>/<agent>/tasks/<task>` while it runs, so a runner started again
// stops what one before it left; the Docker computers (computer.ts) own a task by its session
// inside the computer instead, and are the real ones.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type CommandEnd,
  type CommandOptions,
  type CommandRun,
  type Computer,
  type Computers,
  type ExecResult,
  MAX_LOG_BYTES,
  partOf,
} from "../computer-types.ts";
import { writeTogether } from "../home.ts";

export function localComputers(root: string): Computers {
  return {
    forAgent: async (agentId) => {
      const inside = (path: string) => join(root, agentId, path);
      // The two folders the Docker computer has: the workspace and the agent's home.
      await mkdir(inside("/workspace"), { recursive: true });
      await mkdir(inside("/home/box"), { recursive: true });
      const computer: Computer = {
        exec: (command, options) =>
          run(command, inside(options.cwd ?? "/workspace"), options),
        run: (command, options) => runTask(command, inside, options),
        pickUp,
        stopTask: (taskId) => stopTask(inside(`/tasks/${taskId}`)),
        // Its record goes when its command ends.
        forgetTask: async () => {},
        spawn: (program, args, env) => {
          const child = spawn(program, args, {
            cwd: inside("/workspace"),
            env: { ...process.env, ...env },
            stdio: ["pipe", "pipe", "ignore"],
            detached: !windows,
          });
          const exited = new Promise<void>((resolve) => {
            child.on("close", () => resolve());
            child.on("error", () => resolve());
          });
          child.stdin.on("error", () => {});
          return {
            stdin: child.stdin,
            stdout: child.stdout,
            exited,
            kill: async () => {
              if (
                child.pid !== undefined &&
                child.exitCode === null &&
                child.signalCode === null
              )
                killGroup(child.pid);
              await exited;
            },
          };
        },
        readFile: (path) => readFile(inside(path)),
        // Only a regular file, as the Docker computer reads.
        readPart: async (path, bytes, from) => {
          if (!(await stat(inside(path))).isFile())
            throw new Error(`${path} is not a regular file.`);
          return partOf(await readFile(inside(path)), bytes, from);
        },
        writeFile: async (path, data) => {
          await mkdir(dirname(inside(path)), { recursive: true });
          await writeFile(inside(path), data);
        },
        writeFiles: (files, signal) =>
          writeTogether(computer, files, inside("/"), signal),
      };
      return computer;
    },
    remove: (agentId) =>
      rm(join(root, agentId), { recursive: true, force: true }),
  };
}

const windows = process.platform === "win32";

/** Kills a process group, or on Windows a process tree. */
function killGroup(pid: number): void {
  try {
    if (windows) spawn("taskkill", ["/pid", String(pid), "/t", "/f"]);
    else process.kill(-pid, "SIGKILL");
  } catch {
    // ended meanwhile
  }
}

/** Whether any process of the group, or on Windows its leader, is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(windows ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A `shell` command as the Docker computer runs it, in a process group of its own, which outlives
 * a test's runner killed mid-command: its record written before it counts as started, both streams
 * into its log up to `MAX_LOG_BYTES` and one byte more, which ends it, as its lifetime does.
 */
function runTask(
  command: string,
  inside: (path: string) => string,
  { taskId, log, limitSeconds, onOutput, keepLog }: CommandOptions,
): CommandRun {
  const record = inside(`/tasks/${taskId}`);
  const started = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<CommandEnd>();
  let child: ChildProcess | undefined;
  let released = false;
  let lifetime: NodeJS.Timeout | undefined;
  void (async () => {
    await mkdir(dirname(inside(log)), { recursive: true });
    await mkdir(dirname(record), { recursive: true });
    const out = createWriteStream(inside(log));
    let logFailed = false;
    out.on("error", () => {
      logFailed = true;
    });
    const running = spawn("bash", ["-c", command], {
      cwd: inside("/workspace"),
      detached: !windows,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = running;
    // Listened to at once: a quick command can end while its record is written.
    const closed = once(running, "close") as Promise<[number | null]>;
    let bytes = 0;
    let overflow = false;
    let limit = false;
    const decoder = new TextDecoder();
    // Counted as it arrives: the log keeps the first MAX_LOG_BYTES, and one byte more ends it.
    const take = (chunk: Buffer) => {
      const passed = chunk.subarray(0, Math.max(0, MAX_LOG_BYTES - bytes));
      bytes += chunk.length;
      if (passed.length > 0) {
        out.write(passed);
        if (!released) onOutput(decoder.decode(passed, { stream: true }));
      }
      if (bytes > MAX_LOG_BYTES && !overflow) {
        overflow = true;
        killGroup(running.pid ?? 0);
      }
    };
    running.stdout?.on("data", take);
    running.stderr?.on("data", take);
    await once(running, "spawn");
    const pid = running.pid ?? 0;
    await writeFile(record, String(pid));
    started.resolve();
    lifetime = setTimeout(() => {
      limit = true;
      killGroup(pid);
    }, limitSeconds * 1000);
    lifetime.unref();
    const [code] = await closed;
    clearTimeout(lifetime);
    await new Promise<void>((resolve) => out.end(resolve));
    if (released) return;
    const size = (await stat(inside(log)).catch(() => ({ size: 0 }))).size;
    // A stop through the record marks it, as the Docker computer's supervisor reports one.
    const stopped = await stat(`${record}.stopped`).then(
      () => true,
      () => false,
    );
    if (!keepLog()) await rm(inside(log), { force: true });
    await rm(record, { force: true });
    await rm(`${record}.stopped`, { force: true });
    ended.resolve({
      type: "exited",
      exitCode: code,
      bytes: size,
      overflow,
      limit,
      stopped,
      logFailed,
    });
  })().catch((error: unknown) => {
    started.reject(error);
    ended.resolve({ type: "detached" });
  });
  started.promise.catch(() => {});
  return {
    started: started.promise,
    ended: ended.promise,
    release() {
      released = true;
      clearTimeout(lifetime);
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.unref();
    },
  };
}

/**
 * A task's output went through the runner that started it, which wrote its log, so no later runner
 * can follow it: picking one up always fails, and the runner stops it instead.
 */
function pickUp(): CommandRun {
  const started = Promise.reject(
    new Error("A plain-process computer cannot follow a task its runner left."),
  );
  started.catch(() => {});
  return {
    started,
    ended: Promise.resolve({ type: "detached" }),
    release() {},
  };
}

/**
 * Stops every task still running in the computers under `root`, as a test does at its end: a
 * runner leaves its tasks running when it closes, for the next one to settle.
 */
export async function stopTasks(root: string): Promise<void> {
  if (!existsSync(root)) return;
  for (const agentId of await readdir(root)) {
    const records = join(root, agentId, "tasks");
    if (!existsSync(records)) continue;
    // A record is the task's ID; `<task>.stopped` marks one being stopped.
    for (const name of await readdir(records))
      if (!name.includes(".")) await stopTask(join(records, name));
  }
}

/**
 * Stops a task through its record: kills its process group and waits until none of it is left;
 * true when some still ran.
 */
async function stopTask(record: string): Promise<boolean> {
  const pid = Number(await readFile(record, "utf8").catch(() => "0"));
  if (pid === 0) return false;
  const ran = alive(pid);
  if (ran) await writeFile(`${record}.stopped`, "");
  killGroup(pid);
  for (let waited = 0; alive(pid); waited += 20) {
    if (waited > 5_000) throw new Error(`task ${record} did not stop`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await rm(record, { force: true });
  return ran;
}

/**
 * Runs `command` so the timeout ends everything it started: in its own process group, or
 * on Windows, which has none, as a process tree that `taskkill /t` ends.
 */
function run(
  command: string,
  cwd: string,
  options: Parameters<Computer["exec"]>[1],
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", command], { cwd, detached: !windows });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      if (child.pid === undefined || child.exitCode !== null) return;
      killGroup(child.pid);
    }, options.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.end();
    child.on("error", reject);
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      // Kept whole: the tests' computers have no cap.
      resolve({ exitCode, stdout, stderr });
    });
  });
}
