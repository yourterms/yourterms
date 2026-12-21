// The agent's home in its computer, where its memory (memory.ts) and skills (skills.ts) live.
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { AgentFeatures } from "@yourterms/protocol";
import type { Computer, ExecResult } from "./computer-types.ts";
import { keyedQueue } from "./queue.ts";

export const HOME = "/home/box";

/** Relative paths in the agent's computer start where commands run. */
export const resolveFile = (path: string) => posix.resolve("/workspace", path);

/** Check the resolved path. Direct file edits would bypass invocation rules and undo. */
export function filePath(path: string, features: AgentFeatures, write = false) {
  const file = resolveFile(path);
  const [store] = posix.relative(HOME, file).split("/", 1);
  if (store !== "skills" && store !== "memory") return file;
  if (!features[store]) throw new Error(`The user has disabled ${store}.`);
  if (write)
    throw new Error(
      `Use the ${store === "skills" ? "skill" : "memory"} tool to change ${store}.`,
    );
  return file;
}

/** How long a command of the runner's own in the computer may take. */
const TIMEOUT_MS = 60_000;

/**
 * Runs one of the runner's own commands in the agent's home, where paths are relative to it, so it
 * runs the same on the tests' plain-process computers. Throws when it does not exit 0, unless
 * `allowed` holds its exit code.
 */
export async function inHome(
  computer: Computer,
  command: string,
  allowed: number[] = [],
): Promise<ExecResult> {
  const ran = await computer.exec(command, {
    cwd: HOME,
    timeoutMs: TIMEOUT_MS,
  });
  if (ran.exitCode !== 0 && !allowed.includes(ran.exitCode ?? -1))
    throw new Error(`"${command}" ended with ${ran.exitCode}: ${ran.stderr}`);
  return ran;
}

/** A path in the home, quoted for `inHome`'s shell. Names in it are the runner's or checked. */
export const fromHome = (path: string) =>
  `'${posix.relative(HOME, path).replaceAll("'", "'\\''")}'`;

/**
 * The file at `path` in the home, or only its first `bytes` bytes; null when there is none. A
 * computer that fails throws.
 */
export async function readIfAny(
  computer: Computer,
  path: string,
  bytes?: number,
): Promise<Uint8Array | null> {
  const read = async () =>
    bytes === undefined
      ? computer.readFile(path)
      : (await computer.readPart(path, bytes)).data;
  try {
    return await read();
  } catch {
    const found = await inHome(computer, `test -e ${fromHome(path)}`, [1]);
    // A first save can publish between the failed read and this check. Try once more if present.
    return found.exitCode === 1 ? null : read();
  }
}

/**
 * Runs `work` once every earlier `oneAtATime` of the agent `agentId` has settled: a read of its
 * home and the save that depends on it, such as a memory change, so no other save comes between.
 */
export const oneAtATime = keyedQueue();

/** Each agent's publications, by `writeTogether`'s key, so its saves publish in turn. */
const publishing = keyedQueue();

/**
 * Writes the files together or not at all (`Computer.writeFiles`). Each is first written to a
 * staging folder of its own in the home; then, one save of `key` at a time, one command checks every
 * target and moves the staged files into place, so a failure before the first move publishes
 * nothing and nothing is put back. A save whose `signal` aborts before its turn to publish publishes
 * nothing and returns false. Undo also checks each expected file in the publication command,
 * after staging finished. A null entry means the file must be absent. A runner lost meanwhile
 * leaves only the staging folder.
 */
export async function writeTogether(
  computer: Computer,
  files: ReadonlyMap<string, Uint8Array | null>,
  key: string,
  signal?: AbortSignal,
  expected?: ReadonlyMap<string, Uint8Array | null>,
): Promise<boolean> {
  if (files.size === 0) return !signal?.aborted;
  const staging = `${HOME}/.saving/${randomUUID()}`;
  const targets: string[] = [];
  const moves: string[] = [];
  const matches: string[] = [];
  try {
    for (const [path, data] of files) {
      const target = fromHome(path);
      const staged = `${staging}/${targets.length}`;
      const current = expected?.get(path);
      if (current !== undefined) {
        matches.push(`test ! -L ${target}`);
        if (current === null) matches.push(`test ! -e ${target}`);
        else {
          await computer.writeFile(`${staged}.expected`, current);
          matches.push(
            `test -f ${target} && cmp -s ${fromHome(`${staged}.expected`)} ${target}`,
          );
        }
      }
      targets.push(target);
      if (data === null) moves.push(`rm -f -- ${target}`);
      else {
        await computer.writeFile(staged, data);
        moves.push(`mv -f -- ${fromHome(staged)} ${target}`);
      }
    }
    // Each target's folder exists and the target is no folder, else nothing moves; a link is
    // replaced, not followed.
    const checks = targets.map(
      (target) =>
        `mkdir -p -- "$(dirname -- ${target})" && test ! -d ${target}`,
    );
    const publish = async () => {
      if (signal?.aborted) return false;
      const guard =
        matches.length > 0 ? [`(${matches.join(" && ")} || exit 23)`] : [];
      const ran = await inHome(
        computer,
        [...guard, ...checks, ...moves].join(" && "),
        [23],
      );
      return ran.exitCode !== 23;
    };
    return await publishing(key, publish);
  } finally {
    // Holds nothing published once the moves ran; a leftover from a lost runner is as harmless.
    await inHome(computer, `rm -rf -- ${fromHome(staging)}`).catch(() => {});
  }
}
