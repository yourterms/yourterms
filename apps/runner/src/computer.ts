// Each agent's computer as a Docker container under gVisor (apps/runner/README.md, "The agent's
// computer"). At run time only this file calls Docker, through the `docker` CLI, and only on
// objects of its own stack.

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { MAX_FILE_BYTES } from "@yourterms/protocol";
import {
  type CommandEnd,
  type CommandOptions,
  type CommandRun,
  type Computer,
  type Computers,
  type ExecOptions,
  type ExecResult,
  MAX_LOG_BYTES,
  type StopReason,
} from "./computer-types.ts";
import { writeTogether } from "./home.ts";
import { ends, OUTPUT_KEPT } from "./output.ts";
import { keyedQueue } from "./queue.ts";
import { freeSubnet } from "./subnets.ts";

/** Every agent bridge's name starts with this, so one firewall rule matches them all (scripts/host-firewall.py). */
const BRIDGE_PREFIX = "ytb-";

/** Caps, not reservations: an idle computer costs a few megabytes. */
const LIMITS = [
  // No swap. Going over stops the whole computer, because the host kills gVisor's kernel; the
  // next `forAgent` starts it again with its volumes.
  "--memory=4g",
  "--memory-swap=4g",
  "--cpus=2",
  // Per user, root included: gVisor fails a fork past this cleanly. The host's pids limit below
  // counts gVisor's own threads instead, and reaching it stops the whole computer, so it is only
  // the backstop.
  "--ulimit=nproc=1024:1024",
  "--pids-limit=4096",
];

/** A public name server: Docker's own (127.0.0.11) does not answer under gVisor. */
const RESOLV_CONF = "nameserver 9.9.9.9\nnameserver 149.112.112.112\n";

// Under gVisor a `docker exec` process leads its own session, so its PID names the session that
// Stop kills, sudo's children included. It prints that PID as its first line on stderr, then runs
// the command under `timeout` with its own limit ($2 seconds), so a command whose runner was lost
// ends on its own.
const WRAPPER = 'echo "$$" >&2; exec timeout -s KILL "$2" bash -lc "$1"';

/**
 * Where the computer keeps each task's record, a folder holding its control and output FIFOs and
 * what its supervisor says: root's alone, on the memory file system the computer gets afresh at
 * every start, so no record outlives the computer's start that ran its task.
 */
const TASKS = "/dev/shm/yourterms/tasks";

/**
 * Runs a `shell` command as a task its root supervisor owns, with `$1` the command, `$2` its task's
 * ID, `$3` its log, `$4` its lifetime in seconds and `$5` the most bytes its log takes; the
 * supervisor's reports go out on descriptor 3, which nothing it starts keeps.
 *
 * The record and the control FIFO exist, and the supervisor listens on it, before the command
 * starts, so a stop reaches the task from its first instant; then "started" goes out. The command
 * runs as `box` in a login shell without input, leading a session of its own: the task is that
 * session's processes and every descendant of them, so one that starts a session of its own while
 * its parent lives stays the task's. Only the supervisor signals them, and only after freezing
 * them (SIGSTOP), so none forks or reaps meanwhile and their process IDs hold until they are
 * killed; a process whose parent ended before it, as a double fork leaves it, is the computer's
 * own and escapes. Both streams go through the output FIFO to one reader, which counts what
 * arrives: the first `$5` bytes go on as they come (`head` unbuffered) to the log and the runner
 * (`tee -p` goes on writing the log once the runner is gone), and one byte more at the input,
 * written nowhere, ends the task, however its log fares.
 *
 * The supervisor reads the task's PID on its own pipe. A command can finish before its
 * parent even reports its PID, so the events FIFO queues the reader's end, the command's,
 * stop requests and the lifetime until the supervisor can handle them. One path ends the task
 * for a stop request, the lifetime and the output limit alike (`terminate`). For a stop it writes
 * "killed", "none" or "failed" to the reply file the request names, which outlives the record.
 * The first stop that found the task running keeps its reason. The lifetime covers the command's
 * shell and every writer of its output. Once both ended, the end goes into the record, as "end
 * <exit code> <log bytes> <overflow> <lifetime> <stopped> <log failed> <seconds it ran> <stop
 * reason or ->", and out without the last two; the runner's answer on standard input says whether
 * the log stays, and no answer, from a runner that is gone, keeps it. The record keeps only its
 * lock and the end, for the next runner to pick up (`PICK_UP`) should this one stop before it
 * recorded the end, until the runner forgets the task (`forgetTask`). The supervisor holds the
 * record's lock until the end is ready, and nothing it starts keeps it. It releases the lock
 * before reporting to the runner, so a new runner never waits for the old one's reply.
 * Everything in the record is the computer's word, which its user, root through sudo, can change.
 */
const SUPERVISOR = `exec 3>&2 2>/dev/null
record=${TASKS}/$2
install -d -o root -g root -m 700 /dev/shm/yourterms ${TASKS} &&
  rm -rf -- "$record" && mkdir -m 700 -- "$record" &&
  mkfifo -m 600 -- "$record/out" "$record/control" "$record/events" &&
  : > "$record/lock" && exec 4<> "$record/events" 5< "$record/lock" &&
  flock -n 5 || exit 1
if ! install -d -o box -g box -- "\${3%/*}" || ! install -o box -g box -m 644 /dev/null "$3"; then
  echo "The log $3 could not be made." >&3
  rm -rf -- "$record"
  exit 1
fi
members() {
  ps -eo pid=,ppid=,sid=,stat= | awk -v s="$task" '
    { pid[NR] = $1; parent[NR] = $2; zombie[NR] = $4 ~ /^Z/
      if ($1 == s || $3 == s) mine[$1] = 1 }
    END {
      do {
        more = 0
        for (i = 1; i <= NR; i++)
          if (!(pid[i] in mine) && (parent[i] in mine)) { mine[pid[i]] = 1; more = 1 }
      } while (more)
      for (i = 1; i <= NR; i++) if ((pid[i] in mine) && !zombie[i]) print pid[i]
    }'
}
terminate() {
  found=none
  for round in $(seq 100); do
    pids=$(members)
    if [ -z "$pids" ]; then
      [ -n "$1" ] && echo "$found" > "$1"
      [ "$found" = killed ] && { stopped=1; reason=\${reason:-\${2:--}}; }
      grace=1
      return 0
    fi
    found=killed
    kill -STOP $pids
    pids=$(members)
    kill -STOP $pids
    kill -KILL $pids
    sleep 0.05
  done
  [ -n "$1" ] && echo failed > "$1"
  return 1
}
{
  stdbuf -o0 head -c "$5" | tee -p -- "$3"
  [ "\${PIPESTATUS[1]}" = 0 ] || : > "$record/logfailed"
  [ "$(head -c 1 | wc -c)" = 0 ]
  echo "reader $?" >&4
} < "$record/out" 3>&- 5>&- &
reader=$!
{ while read -r request reply why < "$record/control"; do
    [ "$request" = stop ] && echo "stop $reply $why" >&4
  done; } < /dev/null > /dev/null 3>&- 5>&- &
listener=$!
{ sleep "$4" && echo lifetime >&4; } < /dev/null > /dev/null 3>&- 5>&- &
lifetime=$!
read -r task < <(
  exec 3>&- 5<&-
  setsid setpriv --reuid=box --regid=box --init-groups -- env HOME=/home/box USER=box LOGNAME=box bash -lc "$1" < /dev/null > "$record/out" 2>&1 4>&- &
  echo "$!"
  wait "$!"
  echo "session $?" >&4
) || exit 1
echo started >&3
code= overflow=0 limit=0 stopped=0 reason= grace= session=1 output=1
while [ -n "$session$output" ]; do
  if [ -n "$grace" ]; then
    if ! read -t 1 -r what arg why <&4; then
      grace=
      # Nothing of the task is left, so what keeps its output open escaped it.
      if [ -n "$output" ]; then
        kill -STOP "$reader"; pkill -KILL -P "$reader"; kill -KILL "$reader"
        output=
      fi
      continue
    fi
  else
    read -r what arg why <&4
  fi
  case "$what" in
    session) session= code=$arg ;;
    reader)
      output= grace=
      [ "$arg" = 0 ] || { overflow=1; terminate; } ;;
    stop) terminate "$arg" "$why" ;;
    lifetime)
      lifetime= limit=1
      # A lifetime whose end could not be confirmed tries again.
      if ! terminate; then
        { sleep 5 && echo lifetime >&4; } < /dev/null > /dev/null 3>&- 5>&- &
      fi ;;
  esac
done
kill -KILL "$listener"
[ -n "$lifetime" ] && { pkill -KILL -P "$lifetime"; kill -KILL "$lifetime"; }
ending="end $code $(stat -c %s -- "$3" || echo 0) $overflow $limit $stopped $([ -e "$record/logfailed" ] && echo 1 || echo 0)"
echo "$ending $SECONDS \${reason:--}" > "$record/end"
rm -f -- "$record/out" "$record/control" "$record/events" "$record/logfailed"
exec 5<&-
echo "$ending" >&3
IFS= read -r answer && [ "$answer" = drop ] && rm -f -- "$3"`;

/**
 * Run as root with a task's ID and the stop's reason: asks its supervisor to stop it and prints
 * what it answered,
 * "killed" when some of its processes still ran and "none" when none did or its record says it
 * ended (it holds the end, or no control FIFO is left: the computer started again since, or the
 * supervisor ended); fails when the supervisor cannot confirm the task ended or does not answer.
 */
const STOP_TASK = `record=${TASKS}/$1
reply=${TASKS}/$1.$$
ended() { [ -e "$record/end" ] || [ ! -p "$record/control" ]; }
ended && { echo none; exit 0; }
rm -f -- "$reply"
if ! timeout 10 sh -c 'echo "stop $2 $3" > "$1"' sh "$record/control" "$reply" "\${2:--}"; then
  for wait in $(seq 100); do ended && { echo none; exit 0; }; sleep 0.05; done
  exit 1
fi
for wait in $(seq 1200); do
  if [ -s "$reply" ]; then
    result=$(cat "$reply")
    rm -f -- "$reply"
    [ "$result" = failed ] && exit 1
    echo "$result"
    exit 0
  fi
  # A supervisor that ended before it took the request leaves nothing of the task.
  ended && { sleep 0.1; [ -s "$reply" ] && continue; echo none; exit 0; }
  sleep 0.05
done
exit 1`;

/**
 * Run as root with a task's ID: follows the task a runner before this one started, through the
 * record its supervisor made (`SUPERVISOR`), and reports as the supervisor does, "started" once it
 * has the task and then its end, as the supervisor recorded it, with how many seconds it ran. The
 * supervisor holds the record's lock until it records the end: a free lock with no end means
 * it is gone, and a record with no lock is not one to follow (none is left, or an older supervisor
 * made it). Only regular files are opened, so a record changed in the computer cannot make it wait
 * before "started". The record and the log stay, until the runner forgets the task.
 */
const PICK_UP = `exec 3>&2 2>/dev/null
record=${TASKS}/$1
regular() { [ -f "$1" ] && [ ! -L "$1" ]; }
regular "$record/lock" && exec 5< "$record/lock" ||
  { echo "Task $1 has no record to pick up." >&3; exit 1; }
if flock -n 5; then
  regular "$record/end" ||
    { echo "The supervisor of task $1 is gone." >&3; exit 1; }
  echo started >&3
else
  echo started >&3
  flock 5
fi
regular "$record/end" && IFS= read -r ending < "$record/end" || exit 1
echo "$ending" >&3`;

/**
 * Run as `box`: the file's bytes, refused before any is read when it is larger than a tool reads.
 * The size is the file's a symbolic link points to, as the read follows the link.
 */
const READ_FILE = `size=$(stat -L -c %s -- "$1") || exit 1
if [ "$size" -gt ${MAX_FILE_BYTES} ]; then echo "$1 is $size bytes, more than the ${MAX_FILE_BYTES} a tool reads." >&2; exit 1; fi
exec head -c ${MAX_FILE_BYTES + 1} -- "$1"`;

/**
 * Run as `box`, with the path, the line, the bytes to skip in it and the most bytes to read: the
 * file's size on a first line, then the part. Lines before the part are counted, never sent. Only
 * a regular file is read, a symbolic link to one included, and each step in at most a minute, so a
 * file swapped for a FIFO cannot hold the reader.
 */
const READ_PART = `[ -f "$1" ] || { echo "$1 is not a regular file." >&2; exit 1; }
size=$(stat -L -c %s -- "$1") || exit 1
start=$(timeout 60 head -n "$(($2 - 1))" -- "$1" | wc -c) || exit 1
echo "$size"
exec timeout 60 dd if="$1" iflag=skip_bytes,count_bytes skip=$((start + $3)) count="$4" bs=64K status=none`;

type Run = { code: number; stdout: Buffer; stderr: string };

function docker(args: string[], stdin?: Uint8Array): Promise<Run> {
  return command("docker", args, stdin);
}

/** Runs `program`, keeping all it prints, however long. */
function command(
  program: string,
  args: string[],
  stdin?: Uint8Array,
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString(),
      }),
    );
    child.stdin.on("error", () => {}); // the command may exit without reading its input
    child.stdin.end(stdin);
  });
}

async function mustDocker(args: string[], stdin?: Uint8Array): Promise<Buffer> {
  return mustRun("docker", args, stdin);
}

async function mustRun(
  program: string,
  args: string[],
  stdin?: Uint8Array,
): Promise<Buffer> {
  const run = await command(program, args, stdin);
  if (run.code !== 0) {
    throw new Error(
      run.stderr.trim() || `${program} ${args[0]} exited with ${run.code}`,
    );
  }
  return run.stdout;
}

/**
 * What this machine's addresses already go to: every Docker network's subnets and every IPv4
 * route's destination (`ip` with JSON output, from iproute2). A query that fails stops the network's
 * creation with its own error, because a list missing some would hand out a subnet in use.
 */
async function usedSubnets(): Promise<string[]> {
  const ids = (await mustDocker(["network", "ls", "-q"]))
    .toString()
    .split("\n")
    .filter(Boolean);
  const networks = await mustDocker([
    "network",
    "inspect",
    "-f",
    "{{range .IPAM.Config}}{{.Subnet}} {{end}}",
    ...ids,
  ]);
  const routes = await mustRun("ip", [
    ...["-4", "-j", "route", "show", "table", "all"],
  ]);
  return [
    ...networks.toString().split(/\s+/),
    ...(JSON.parse(routes.toString()) as { dst: string }[]).map(
      ({ dst }) => dst,
    ),
  ];
}

/**
 * Creates a network on the first free subnet of `block`. Another host on this machine can take
 * that subnet between the look and the create; Docker then refuses it as overlapping, and the next
 * look finds it taken.
 */
async function createNetwork(block: string, args: string[]) {
  for (let attempt = 1; ; attempt++) {
    const subnet = freeSubnet(block, await usedSubnets());
    const run = await docker([
      "network",
      "create",
      "--subnet",
      subnet,
      ...args,
    ]);
    if (run.code === 0) return;
    if (attempt === 5 || !/overlaps/.test(run.stderr))
      throw new Error(
        run.stderr.trim() || `docker network create exited with ${run.code}`,
      );
  }
}

/**
 * The computers of one stack, from the image `yourterms-agent:<stack>` (`just agent-image`), each
 * on a network of its own with a subnet from the block `subnets` (`agentSubnetBlock`).
 */
export function dockerComputers({
  stack,
  subnets,
}: {
  stack: string;
  subnets: string;
}): Computers {
  const image = `yourterms-agent:${stack}`;
  const stackLabel = `yourterms.stack=${stack}`;
  const agentLabel = (agentId: string) => `yourterms.agent=${agentId}`;
  const nameOf = (agentId: string) => `yt-${stack}-${agentId}`;
  const volumesOf = (agentId: string) =>
    [`${nameOf(agentId)}-home`, `${nameOf(agentId)}-workspace`] as const;

  // One Docker change at a time per agent, so two tools starting at once create one container.
  const serially = keyedQueue();

  async function start(name: string) {
    await mustDocker(["start", name]);
    await mustDocker(
      ["exec", "-i", "-u", "0", name, "sh", "-c", "cat > /etc/resolv.conf"],
      Buffer.from(RESOLV_CONF),
    );
  }

  async function create(agentId: string) {
    const name = nameOf(agentId);
    const [home, workspace] = volumesOf(agentId);
    if ((await docker(["network", "inspect", name])).code !== 0) {
      const bridge =
        BRIDGE_PREFIX +
        createHash("sha256").update(name).digest("hex").slice(0, 11);
      await createNetwork(subnets, [
        "--label",
        stackLabel,
        "--label",
        agentLabel(agentId),
        "-o",
        `com.docker.network.bridge.name=${bridge}`,
        name,
      ]);
    }
    for (const volume of [home, workspace]) {
      await mustDocker([
        "volume",
        "create",
        "--label",
        stackLabel,
        "--label",
        agentLabel(agentId),
        volume,
      ]);
    }
    await mustDocker([
      "create",
      "--name",
      name,
      "--hostname",
      "computer",
      "--label",
      stackLabel,
      "--label",
      agentLabel(agentId),
      "--runtime=runsc",
      "--network",
      name,
      ...LIMITS,
      "--mount",
      `type=volume,src=${home},dst=/home/box`,
      "--mount",
      `type=volume,src=${workspace},dst=/workspace`,
      image,
    ]);
    await start(name);
  }

  /** Creates the computer when it is missing, and starts it when it is stopped. */
  async function ensure(agentId: string) {
    const name = nameOf(agentId);
    const running = await docker([
      "container",
      "inspect",
      "-f",
      "{{.State.Running}}",
      name,
    ]);
    if (running.code !== 0) await create(agentId);
    else if (running.stdout.toString().trim() !== "true") await start(name);
  }

  return {
    async forAgent(agentId) {
      await serially(agentId, () => ensure(agentId));
      return dockerComputer(nameOf(agentId));
    },
    // Only what carries both labels: an object found by name alone may be another stack's.
    remove(agentId) {
      return serially(agentId, async () => {
        const owned = ["--filter", `label=${stackLabel}`];
        owned.push("--filter", `label=${agentLabel(agentId)}`);
        const kinds: [list: string[], remove: string[]][] = [
          [
            ["ps", "-aq"],
            ["rm", "-f"],
          ],
          [
            ["network", "ls", "-q"],
            ["network", "rm"],
          ],
          [
            ["volume", "ls", "-q"],
            ["volume", "rm", "-f"],
          ],
        ];
        for (const [list, remove] of kinds) {
          const ids = (await mustDocker([...list, ...owned]))
            .toString()
            .split("\n")
            .filter(Boolean);
          if (ids.length > 0) await mustDocker([...remove, ...ids]);
        }
      });
    },
  };
}

/** `docker exec` as the agent's user `box`, in `cwd`. */
function asBox(name: string, cwd: string, withStdin: boolean) {
  return ["exec", ...(withStdin ? ["-i"] : []), "-u", "box", "-w", cwd, name];
}

// As WRAPPER, without a time limit: the first stderr line names the session. The program's
// environment values arrive as the first line of its input, `NAME=<value in base64>` pairs, and are
// exported; `read` takes no byte past that line. Then the program runs through a login shell, so it
// finds what `box` installed (`npx` and the like).
const SPAWN_WRAPPER = `echo "$$" >&2
IFS= read -r values
for pair in $values; do
  value=$(printf %s "\${pair#*=}" | base64 -d; echo x) # the x keeps trailing newlines
  export "\${pair%%=*}=\${value%x}"
done
exec bash -lc 'exec "$0" "$@"' "$@"`;

function dockerComputer(name: string): Computer {
  const computer: Computer = {
    exec: (command, options) => exec(name, command, options),
    run: (command, options) =>
      supervised(
        spawn("docker", [
          ...["exec", "-i", "-u", "0", "-w", "/workspace", name],
          ...["bash", "-c", SUPERVISOR, "bash", command, options.taskId],
          ...[options.log, String(options.limitSeconds), String(MAX_LOG_BYTES)],
        ]),
        options,
      ),
    pickUp: (taskId) =>
      supervised(
        spawn("docker", [
          ...["exec", "-i", "-u", "0", name],
          ...["bash", "-c", PICK_UP, "bash", taskId],
        ]),
        { onOutput: () => {}, keepLog: () => true },
      ),
    async stopTask(taskId, reason) {
      const out = await mustDocker([
        ...["exec", "-u", "0", name],
        ...["bash", "-c", STOP_TASK, "bash", taskId, reason ?? "-"],
      ]);
      return out.toString().trim() === "killed";
    },
    async forgetTask(taskId) {
      await mustDocker([
        ...["exec", "-u", "0", name],
        ...["rm", "-rf", "--", `${TASKS}/${taskId}`],
      ]);
    },
    spawn(program, args, env) {
      const child = spawn("docker", [
        ...asBox(name, "/workspace", true),
        ...["bash", "-c", SPAWN_WRAPPER, "bash", program, ...args],
      ]);
      // The values go to the program over its input, so they stay off the host's process list and
      // out of the Docker client's environment, where a name such as DOCKER_HOST would change the
      // client itself.
      child.stdin.write(
        `${Object.entries(env)
          .map(
            ([key, value]) => `${key}=${Buffer.from(value).toString("base64")}`,
          )
          .join(" ")}\n`,
      );
      const session = new Promise<string | undefined>((resolve) => {
        let first = "";
        const onData = (chunk: Buffer) => {
          first += chunk.toString();
          const end = first.indexOf("\n");
          if (end === -1) return;
          child.stderr.off("data", onData);
          child.stderr.resume(); // the rest of stderr is dropped
          const line = first.slice(0, end);
          resolve(/^\d+$/.test(line) ? line : undefined);
        };
        child.stderr.on("data", onData);
        child.on("close", () => resolve(undefined));
      });
      const exited = new Promise<void>((resolve) => {
        child.on("close", () => resolve());
        child.on("error", () => resolve());
      });
      child.stdin.on("error", () => {}); // the program may exit without reading its input
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited,
        // Killing the `docker exec` client would leave the program running inside.
        async kill() {
          const id = await Promise.race([
            session,
            exited.then(() => undefined),
          ]);
          if (id)
            await docker(["exec", "-u", "0", name, "pkill", "-KILL", "-s", id]);
          child.kill("SIGKILL");
          await exited;
        },
      };
    },
    readFile: (path) =>
      mustDocker([
        ...asBox(name, "/workspace", false),
        ...["sh", "-c", READ_FILE, "sh", path],
      ]),
    async readPart(path, bytes, from = { line: 1, skip: 0 }) {
      const args = [path, from.line, from.skip, bytes].map(String);
      const out = await mustDocker([
        ...asBox(name, "/workspace", false),
        ...["sh", "-c", READ_PART, "sh", ...args],
      ]);
      const end = out.indexOf("\n");
      return {
        size: Number(out.subarray(0, end).toString()),
        data: out.subarray(end + 1),
      };
    },
    async writeFile(path, data) {
      const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
      const args = ["sh", "-c", script, "sh", path];
      await mustDocker([...asBox(name, "/workspace", true), ...args], data);
    },
    writeFiles: (files, signal) => writeTogether(computer, files, name, signal),
  };
  return computer;
}

function exec(
  name: string,
  command: string,
  options: ExecOptions,
): Promise<ExecResult> {
  const { cwd = "/workspace", timeoutMs } = options;
  const child = spawn("docker", [
    ...asBox(name, cwd, false),
    "bash",
    "-c",
    WRAPPER,
    "bash",
    command,
    // A little past the runner's own timeout, which kills the whole session first.
    String(Math.ceil(timeoutMs / 1000) + 10),
  ]);

  const output = { stdout: ends(OUTPUT_KEPT), stderr: ends(OUTPUT_KEPT) };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const emit = (stream: "stdout" | "stderr", text: string) => {
    if (!text) return;
    output[stream].push(text);
  };
  child.stdout.on("data", (chunk: Buffer) =>
    emit("stdout", decoders.stdout.decode(chunk, { stream: true })),
  );

  let settleSession: (session: string | undefined) => void = () => {};
  const session = new Promise<string | undefined>((resolve) => {
    settleSession = resolve;
  });
  let firstLine: Buffer | undefined = Buffer.alloc(0);
  child.stderr.on("data", (chunk: Buffer) => {
    if (firstLine === undefined)
      return emit("stderr", decoders.stderr.decode(chunk, { stream: true }));
    firstLine = Buffer.concat([firstLine, chunk]);
    const end = firstLine.indexOf("\n");
    if (end === -1) return;
    const line = firstLine.subarray(0, end).toString();
    const isSession = /^\d+$/.test(line);
    settleSession(isSession ? line : undefined);
    const rest = isSession ? firstLine.subarray(end + 1) : firstLine; // Docker's own error comes without it
    firstLine = undefined;
    emit("stderr", decoders.stderr.decode(rest, { stream: true }));
  });

  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      settleSession(undefined);
      resolve(code);
    });
  });
  child.stdin.end();

  let killing: Promise<unknown> | undefined;
  // Killing the `docker exec` client would leave the command running inside.
  const timer = setTimeout(() => {
    killing = session.then((id) => {
      if (id)
        return docker(["exec", "-u", "0", name, "pkill", "-KILL", "-s", id]);
    });
  }, timeoutMs);

  return closed.then(async (code) => {
    clearTimeout(timer);
    await killing; // so the command's children are gone too when this returns
    if (firstLine?.length) emit("stderr", firstLine.toString());
    emit("stdout", decoders.stdout.decode());
    emit("stderr", decoders.stderr.decode());
    // 128 + N is how bash and Docker report a process killed by signal N.
    const bySignal = code === null || (code > 128 && code <= 128 + 64);
    return {
      exitCode: killing || bySignal ? null : code,
      stdout: output.stdout.text(),
      stderr: output.stderr.text(),
    };
  });
}

/**
 * Follows a command `SUPERVISOR` runs, or `PICK_UP` follows again, in `child`: its output to
 * `onOutput`, "started", and its end, answered with whether its log stays. Anything else on
 * standard error, such as Docker's own error, is output too. A `docker exec` that ends without the
 * end is no exit: the command may still run.
 */
function supervised(
  child: ChildProcessWithoutNullStreams,
  { onOutput, keepLog }: Pick<CommandOptions, "onOutput" | "keepLog">,
): CommandRun {
  const started = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<CommandEnd>();
  let released = false;
  let report: CommandEnd | undefined;
  let said = "";
  const decoder = new TextDecoder();
  child.stdout.on("data", (chunk: Buffer) => {
    if (!released) onOutput(decoder.decode(chunk, { stream: true }));
  });
  eachLine(child.stderr, (text) => {
    const ending = endOf(text);
    if (text === "started") started.resolve();
    else if (ending !== null && report === undefined) {
      report = ending;
      child.stdin.end(keepLog() ? "keep\n" : "drop\n");
    } else {
      said = `${said}${text}\n`.slice(0, 2_000);
      if (!released) onOutput(`${text}\n`);
    }
  });
  child.stdin.on("error", () => {}); // the supervisor may be gone before it reads the answer
  child.on("error", (error) => {
    started.reject(error);
    ended.resolve({ type: "detached" });
  });
  child.on("close", () => {
    if (released) return;
    const rest = decoder.decode();
    if (rest !== "") onOutput(rest);
    started.reject(new Error(said.trim() || "The command did not start."));
    ended.resolve(report ?? { type: "detached" });
  });
  started.promise.catch(() => {});
  return {
    started: started.promise,
    ended: ended.promise,
    release() {
      released = true;
      child.kill("SIGKILL");
    },
  };
}

/**
 * The supervisor's report of a command's end, or null for any other line; the end it recorded
 * carries how many seconds the command ran and the reason of the stop that ended it too. A report
 * with a value no supervisor writes, as from a record changed in the computer, is none.
 */
function endOf(line: string): CommandEnd | null {
  const ending =
    /^end (\d{1,3}) (\d{1,9}) ([01]) ([01]) ([01]) ([01])(?: (\d{1,9}) (user|agent|time_limit|output_limit|archived|turn|-))?$/.exec(
      line,
    );
  if (ending === null) return null;
  const code = Number(ending[1]);
  if (code > 255 || Number(ending[2]) > MAX_LOG_BYTES) return null;
  const reason = ending[8];
  return {
    type: "exited",
    // 128 + N is how bash reports a process killed by signal N.
    exitCode: code > 128 && code <= 128 + 64 ? null : code,
    bytes: Number(ending[2]),
    overflow: ending[3] === "1",
    limit: ending[4] === "1",
    stopped: ending[5] === "1",
    logFailed: ending[6] === "1",
    ...(ending[7] === undefined ? {} : { seconds: Number(ending[7]) }),
    ...(reason === undefined || reason === "-"
      ? {}
      : { reason: reason as StopReason }),
  };
}

/** Calls `each` with every whole line of a stream, without its line end. */
function eachLine(stream: NodeJS.ReadableStream, each: (line: string) => void) {
  let line = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    line += chunk;
    for (let end = line.indexOf("\n"); end !== -1; end = line.indexOf("\n")) {
      each(line.slice(0, end));
      line = line.slice(end + 1);
    }
  });
}
