// The agent's computer on the real Docker and gVisor, through `dockerComputers`. Run by
// `just test-containers`, which builds the image for a stack of its own and removes every object
// of that stack afterwards; never part of `just test` (docs/testing.md, "Container tests").
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskItem } from "@yourterms/protocol";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { dockerComputers } from "./computer.ts";
import {
  type Computer,
  type ExecOptions,
  MAX_LOG_BYTES,
} from "./computer-types.ts";
import { config } from "./config.ts";
import { Client, manualClock } from "./fixtures/client.ts";
import { reply, send } from "./fixtures/host.ts";
import { startModelServer } from "./fixtures/model-server.ts";
import {
  type ScriptedCall,
  scriptedModel,
  testModel,
} from "./fixtures/scripted-model.ts";
import { zip } from "./fixtures/zip.ts";
import { runnerSocketPath } from "./paths.ts";
import { type Clock, startRunner } from "./runner.ts";
import { agentSubnetBlock } from "./subnets.ts";

const stack = process.env.YOURTERMS_TEST_STACK;
if (!stack) throw new Error("run these tests with `just test-containers`");
const computers = dockerComputers({
  stack,
  subnets: agentSubnetBlock(process.env),
});
const FIREWALL =
  "blocked until the host firewall is applied (`sudo python3 scripts/host-firewall.py apply`, docs/install.md)";

let computer: Computer;
beforeAll(async () => {
  computer = await computers.forAgent("a");
});
afterAll(async () => {
  await computers.remove("a");
  await computers.remove("b");
});

function run(
  target: Computer,
  command: string,
  options: Partial<ExecOptions> = {},
) {
  return target.exec(command, { timeoutMs: 60_000, ...options });
}

function docker(...args: string[]) {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

/** The processes running in the computer, one command line each. */
async function processes(target: Computer) {
  return (await run(target, "ps -eo args=")).stdout.split("\n");
}

/** Which of `host:port` the computer can reach: it connects, or the target refuses. */
async function reachable(target: Computer, targets: string[]) {
  const probe = `probe() {
    out=$(timeout 3 bash -c "</dev/tcp/$1/$2" 2>&1) && { echo "$1:$2"; return; }
    case $out in *refused*) echo "$1:$2" ;; esac
  }
  ${targets.map((t) => `probe ${t.replace(":", " ")} &`).join("\n")}
  wait`;
  const { stdout } = await run(target, probe);
  return stdout.split("\n").filter(Boolean).sort();
}

test("runs commands as box, whose sudo installs packages with apt", async () => {
  // GNU hello is not in the image, so only the install can make it run.
  const result = await run(
    computer,
    "id -un; sudo -n id -un; command -v hello || echo absent; sudo apt-get update -qq && sudo apt-get install -y -qq hello >/dev/null && hello; echo err >&2",
    { timeoutMs: 180_000 },
  );
  expect(result).toMatchObject({
    exitCode: 0,
    stderr: expect.stringMatching(/err\n$/),
  });
  expect(result.stdout).toBe("box\nroot\nabsent\nHello, world!\n");
});

// Debian's Node.js 20 failed current official MCP servers (filesystem, memory, everything 2.x),
// which need 24.
test("its Node.js is 24 or later, as current official MCP servers need", async () => {
  const { stdout } = await run(computer, "node -p process.versions.node");
  expect(Number(stdout.split(".")[0])).toBeGreaterThanOrEqual(24);
});

test("writes and reads back a binary file, creating its folders, owned by box", async () => {
  const data = new Uint8Array(512).map((_, i) => (i * 7) % 256); // every byte value, invalid UTF-8 included
  await computer.writeFile("/workspace/new/folder/data.bin", data);
  expect(
    Buffer.from(await computer.readFile("/workspace/new/folder/data.bin")),
  ).toEqual(Buffer.from(data));
  expect((await run(computer, "stat -c %U new/folder/data.bin")).stdout).toBe(
    "box\n",
  );
});

test("the timeout kills the command inside the computer", async () => {
  const result = await run(computer, "sleep 1003", { timeoutMs: 2_000 });
  expect(result.exitCode).toBeNull();
  expect(
    (await processes(computer)).filter((line) => line.includes("sleep 1003")),
  ).toEqual([]);
});

test("a long output reaches the runner as its first and last 1,500,000 characters", async () => {
  const result = await run(
    computer,
    "head -c 8000000 /dev/zero | tr '\\0' a; printf '\\nend\\n'",
  );
  expect(result.exitCode).toBe(0);
  // 8,000,005 characters, of which the first and last 1,500,000 are kept.
  expect(result.stdout).toBe(
    `${"a".repeat(1_500_000)}\n\n[… 5000005 characters left out …]\n\n${"a".repeat(1_499_995)}\nend\n`,
  );
});

test("readFile refuses a file over 10 MiB without reading it, also through a symbolic link", async () => {
  await run(
    computer,
    "head -c 10485761 /dev/zero > big.bin; ln -sf big.bin link.bin",
  );
  await expect(computer.readFile("/workspace/big.bin")).rejects.toThrow(
    "/workspace/big.bin is 10485761 bytes, more than the 10485760 a tool reads.",
  );
  await expect(computer.readFile("/workspace/link.bin")).rejects.toThrow(
    "/workspace/link.bin is 10485761 bytes, more than the 10485760 a tool reads.",
  );
});

// A log the agent swaps for a FIFO would otherwise hold the runner's read, and a task's settlement.
test("readPart refuses what is not a regular file, a FIFO behind a symbolic link included, without waiting on it", async () => {
  await run(computer, "mkfifo pipe && ln -s pipe pipe-link");
  await expect(computer.readPart("/workspace/pipe-link", 10)).rejects.toThrow(
    "not a regular file",
  );
});

test("readPart reads part of a file over 10 MiB from a line and a skip, with the file's size", async () => {
  await run(
    computer,
    "{ printf 'one\\ntwo\\n'; head -c 11000000 /dev/zero | tr '\\0' a; printf '\\nlast\\n'; } > part.txt",
  );
  const size = 8 + 11_000_000 + 6;
  const part = async (bytes: number, line: number, skip: number) => {
    const read = await computer.readPart("/workspace/part.txt", bytes, {
      line,
      skip,
    });
    return { text: Buffer.from(read.data).toString(), size: read.size };
  };
  expect(await part(5, 1, 0)).toEqual({ text: "one\nt", size });
  expect(await part(5, 2, 1)).toEqual({ text: "wo\naa", size });
  expect(await part(4, 3, 10_999_998)).toEqual({ text: "aa\nl", size });
  expect(await part(100, 4, 0)).toEqual({ text: "last\n", size });
  expect(await part(100, 9, 0)).toEqual({ text: "", size });
  await expect(computer.readPart("/workspace/missing.txt", 5)).rejects.toThrow(
    "missing.txt",
  );
});

test("removing a computer leaves another stack's objects of the same names alone", async () => {
  const label = `yourterms.stack=${stack}-other`;
  const network = `yt-${stack}-c`;
  const volume = `yt-${stack}-c-home`;
  docker("network", "create", "--label", label, network);
  docker("volume", "create", "--label", label, volume);
  try {
    await computers.remove("c");
    expect(docker("network", "inspect", "-f", "{{.Name}}", network)).toBe(
      network,
    );
    expect(docker("volume", "inspect", "-f", "{{.Name}}", volume)).toBe(volume);
  } finally {
    execFileSync("docker", ["network", "rm", network], { stdio: "ignore" });
    execFileSync("docker", ["volume", "rm", volume], { stdio: "ignore" });
  }
});

// A runner that is lost leaves the command running in the computer, where its own time limit ends it.
test("a command whose runner is gone ends at its own time limit inside the computer", async () => {
  const ran = run(computer, "sleep 1005", { timeoutMs: 5_000 });
  const sleeping = async () =>
    (await processes(computer)).filter((line) => line === "sleep 1005");
  while ((await sleeping()).length === 0);
  // The `docker exec` client killed, as it dies with a lost runner, before the runner's timeout.
  const client = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .find(
      (line) => line.includes(`yt-${stack}-a`) && line.includes("sleep 1005"),
    );
  process.kill(Number(client?.trim().split(" ")[0]), "SIGKILL");
  await ran;
  expect(await sleeping()).toEqual(["sleep 1005"]);
  // 5 seconds and 10 more, which the runner's own kill would have had.
  const end = Date.now() + 20_000;
  while ((await sleeping()).length > 0 && Date.now() < end);
  expect(await sleeping()).toEqual([]);
});

/** Runs a `shell` command as a task, keeping its log when `keepLog` says so. */
function command(
  target: Computer,
  text: string,
  taskId: string,
  {
    keepLog = () => true,
    limitSeconds = 600,
  }: { keepLog?: () => boolean; limitSeconds?: number } = {},
) {
  let output = "";
  const run = target.run(text, {
    taskId,
    log: `/workspace/outputs/${taskId}.log`,
    limitSeconds,
    onOutput: (chunk) => {
      output += chunk;
    },
    keepLog,
  });
  return { run, output: () => output };
}

/** Waits until `check` holds. */
async function until(check: () => boolean | Promise<boolean>) {
  while (!(await check()))
    await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Whether a file exists in the computer. */
async function exists(target: Computer, path: string) {
  return (await run(target, `test -e ${path}`)).exitCode === 0;
}

/** The processes whose command line starts so, which a test's command runs. */
async function running(target: Computer, start: string) {
  return (await processes(target)).filter((line) => line.startsWith(start));
}

test("a shell command writes both streams into its log from its start and passes them on; the runner's answer keeps or drops the log", async () => {
  const kept = command(
    computer,
    "id -un; echo out; echo err >&2; exit 3",
    "kept",
  );
  await kept.run.started;
  expect(await kept.run.ended).toEqual({
    type: "exited",
    exitCode: 3,
    bytes: 12,
    overflow: false,
    limit: false,
    stopped: false,
    logFailed: false,
  });
  // It runs as box, though its supervisor is root.
  expect(kept.output()).toBe("box\nout\nerr\n");
  expect(
    Buffer.from(
      await computer.readFile("/workspace/outputs/kept.log"),
    ).toString(),
  ).toBe("box\nout\nerr\n");
  // Its log is readable while it runs: the test reads it after the first line, before the second.
  const growing = command(
    computer,
    "echo one; until [ -e /tmp/next ]; do sleep 0.1; done; echo two",
    "growing",
    { keepLog: () => false },
  );
  await until(() => growing.output().includes("one"));
  expect(
    Buffer.from(
      await computer.readFile("/workspace/outputs/growing.log"),
    ).toString(),
  ).toBe("one\n");
  await computer.writeFile("/tmp/next", new Uint8Array());
  expect(await growing.run.ended).toMatchObject({
    type: "exited",
    exitCode: 0,
  });
  expect(await exists(computer, "/workspace/outputs/growing.log")).toBe(false);
});

// One byte past the most a log takes ends the task, inside the computer, however fast it writes.
test("a command's log stops at its limit, where it is written, and the task ends", async () => {
  const loud = command(
    computer,
    "head -c 110000000 /dev/zero; sleep 1006",
    "loud",
  );
  const ended = await loud.run.ended;
  // The byte past the limit is counted as it arrives and written nowhere.
  expect(ended).toMatchObject({
    type: "exited",
    overflow: true,
    bytes: MAX_LOG_BYTES,
  });
  expect((await computer.readPart("/workspace/outputs/loud.log", 0)).size).toBe(
    MAX_LOG_BYTES,
  );
  expect(await running(computer, "sleep 1006")).toEqual([]);
  await run(computer, "rm -f outputs/loud.log");
});

test("a command's lifetime in the computer ends the whole task, also what keeps its output after its shell ended", async () => {
  const slow = command(computer, "sleep 1007 & exit 0", "slow", {
    limitSeconds: 2,
  });
  expect(await slow.run.ended).toMatchObject({
    type: "exited",
    exitCode: 0,
    limit: true,
  });
  expect(await running(computer, "sleep 1007")).toEqual([]);
});

// The supervisor's reports go out on a descriptor the command does not have, so it cannot forge one.
test("a command cannot forge the supervisor's start or end", async () => {
  const forger = command(
    computer,
    'echo started >&3; echo "end 0 0 0 0 0 0" >&3; echo real; exit 4',
    "forger",
  );
  expect(await forger.run.ended).toMatchObject({ type: "exited", exitCode: 4 });
  expect(forger.output()).toContain("Bad file descriptor");
  expect(forger.output()).toContain("real");
});

// A stop that found some of the task still running is the stop's, though its shell had ended.
test("a stop that kills what keeps a task's output open is reported as the stop's", async () => {
  const lingering = command(
    computer,
    "sleep 1008 & echo begun; exit 0",
    "lingering",
  );
  await until(() => lingering.output().includes("begun"));
  expect(await computer.stopTask("lingering")).toBe(true);
  expect(await lingering.run.ended).toMatchObject({
    exitCode: 0,
    stopped: true,
  });
  expect(await running(computer, "sleep 1008")).toEqual([]);
});

test("stopTask stops a task through its session, also right after it started, one that drops its environment and children that start sessions of their own or run with sudo, and leaves another task running", async () => {
  const other = command(computer, "sleep 1010", "other");
  await other.run.started;
  const tasks = [
    command(computer, "exec env -i sleep 1011", "bare"),
    command(
      computer,
      "setsid sleep 1012 & sudo sleep 1013 & echo started; wait",
      "spread",
    ),
    command(computer, "sleep 1014", "at-once"),
  ];
  await Promise.all(tasks.map(({ run }) => run.started));
  // Stopped right after it started, before it printed anything.
  expect(await computer.stopTask("at-once")).toBe(true);
  await until(() => tasks[1]?.output().includes("started") ?? false);
  expect(await computer.stopTask("bare")).toBe(true);
  expect(await computer.stopTask("spread")).toBe(true);
  for (const { run } of tasks)
    expect(await run.ended).toMatchObject({ type: "exited", exitCode: null });
  expect(
    (await processes(computer)).filter((line) => /sleep 101[1-4]/.test(line)),
  ).toEqual([]);
  // A task that ended has nothing left to stop.
  expect(await computer.stopTask("bare")).toBe(false);
  expect(await running(computer, "sleep 1010")).toEqual(["sleep 1010"]);
  await computer.stopTask("other");
});

// What a runner that restarts finds of a lost one's command: no end, which is no exit,
// and the command still running and writing its log until its task is stopped.
test("a shell command whose runner is gone goes on writing its log until a new call stops it by its task", async () => {
  const lost = command(
    computer,
    "while true; do echo tick; sleep 0.2; done",
    "lost",
  );
  await until(() => lost.output().includes("tick"));
  // The `docker exec` client killed, as it dies with a lost runner.
  const client = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .find((line) => line.includes(`yt-${stack}-a`) && line.includes(" lost "));
  process.kill(Number(client?.trim().split(" ")[0]), "SIGKILL");
  expect(await lost.run.ended).toEqual({ type: "detached" });
  const size = async () =>
    (await computer.readPart("/workspace/outputs/lost.log", 0)).size;
  const before = await size();
  await until(async () => (await size()) > before);
  expect(await computer.stopTask("lost")).toBe(true);
  // Stop confirms the processes are gone. The end also accounts for the last bytes in the pipe.
  const stopped = computer.pickUp("lost");
  await stopped.started;
  expect(await stopped.ended).toMatchObject({
    type: "exited",
    stopped: true,
    bytes: await size(),
  });
  expect(await running(computer, "bash -lc while true")).toEqual([]);
});

const RECORDS = "/dev/shm/yourterms/tasks";

// A runner that stops after the computer reported a task's end, before it recorded it, finds
// the end again; so does one whose stop reached the task before it stopped.
test("a task's end stays in the computer, with its stop's reason, until the runner forgets the task: a runner that went before recording it picks it up again", async () => {
  // A lost runner may never answer. Its replacement must already be able to take the
  // record's lock and read the complete end before the first runner replies.
  const record = `${RECORDS}/reported`;
  let recorded = "";
  const reported = command(computer, "echo once; exit 4", "reported", {
    keepLog: () => {
      recorded = docker(
        "exec",
        "-u",
        "0",
        `yt-${stack}-a`,
        "sh",
        "-c",
        `flock -n ${record}/lock cat ${record}/end || echo unavailable`,
      );
      return true;
    },
  });
  expect(await reported.run.ended).toMatchObject({
    type: "exited",
    exitCode: 4,
    bytes: 5,
  });
  expect(recorded).toMatch(/^end 4 5 /);
  const again = computer.pickUp("reported");
  await again.started;
  expect(await again.ended).toMatchObject({
    type: "exited",
    exitCode: 4,
    bytes: 5,
  });

  const archived = command(computer, "sleep 1070", "archived");
  await archived.run.started;
  archived.run.release();
  expect(await computer.stopTask("archived", "archived")).toBe(true);
  const stopped = computer.pickUp("archived");
  await stopped.started;
  expect(await stopped.ended).toMatchObject({
    type: "exited",
    stopped: true,
    reason: "archived",
  });

  await computer.forgetTask("reported");
  await expect(computer.pickUp("reported").started).rejects.toThrow(
    "has no record to pick up",
  );
});

// The agent is root in its computer through sudo, so a record is only its word.
test("a record changed in the computer cannot hold or mislead a pick up: a FIFO for its lock is no record, and an end no supervisor writes is none", async () => {
  await run(
    computer,
    `sudo sh -c 'mkdir -p ${RECORDS}/fifo ${RECORDS}/forged && mkfifo ${RECORDS}/fifo/lock && : > ${RECORDS}/forged/lock && echo "end 999 5 0 0 0 0 1 -" > ${RECORDS}/forged/end'`,
  );
  await expect(computer.pickUp("fifo").started).rejects.toThrow(
    "has no record to pick up",
  );
  const forged = computer.pickUp("forged");
  await forged.started;
  expect(await forged.ended).toEqual({ type: "detached" });
});

// The computer's records of tasks name processes of its last start only.
test("a computer started again forgets the tasks it ran before", async () => {
  const before = command(computer, "sleep 1015", "before");
  await before.run.started;
  docker("stop", "-t", "0", `yt-${stack}-a`);
  computer = await computers.forAgent("a");
  expect(await before.run.ended).toEqual({ type: "detached" });
  // Its record went with the computer's memory file system, not only the processes it named.
  expect(
    (await run(computer, "sudo test -e /dev/shm/yourterms/tasks/before"))
      .exitCode,
  ).toBe(1);
  expect(await computer.stopTask("before")).toBe(false);
});

describe("limits", () => {
  test("two CPUs", async () => {
    expect((await run(computer, "nproc")).stdout).toBe("2\n");
  });

  test("box's processes stop at 1024 while the computer keeps running", async () => {
    // A failed fork ends the loop's shell; the sleeps it started stay, and box can start nothing
    // more until they end, so root kills them.
    const result = await run(
      computer,
      "for i in $(seq 1100); do sleep 1004 & done",
    );
    expect(result.stderr).toContain("fork: Resource temporarily unavailable");
    docker("exec", "-u", "0", `yt-${stack}-a`, "pkill", "-f", "sleep 100[4]");
    expect((await run(computer, "echo alive")).stdout).toBe("alive\n");
  });

  test("4 GiB of memory: going over stops the computer, and the next use starts it again", async () => {
    const result = await run(
      computer,
      'python3 -c "b = b\\"x\\" * (5 * 2**30)"',
    );
    // The host kills gVisor's kernel, and Docker reports that as its own error, not a signal.
    expect(result.exitCode).not.toBe(0);
    expect(docker("wait", `yt-${stack}-a`)).toBe("137");
    computer = await computers.forAgent("a");
    expect((await run(computer, "echo alive")).stdout).toBe("alive\n");
  });
});

describe("network", () => {
  test("reaches the internet by name", async () => {
    // Let the resolver reach the second name server if the first is silent. The three
    // seconds in reachable are for connecting to an address, as in the firewall checks.
    const lookup = await run(computer, "getent ahostsv4 deb.debian.org");
    expect(lookup.exitCode, lookup.stderr).toBe(0);
    const [address] = lookup.stdout.split(/\s/);
    expect(isIPv4(address ?? "")).toBe(true);
    const target = `${address}:443`;
    expect(await reachable(computer, [target])).toEqual([target]);
  });

  test("reaches no address of the host", async () => {
    const addresses = Object.values(networkInterfaces())
      .flat()
      .filter((a) => a && a.family === "IPv4" && !a.internal)
      .map((a) => `${a?.address}:22`);
    expect(addresses.length).toBeGreaterThan(0);
    expect(await reachable(computer, addresses), FIREWALL).toEqual([]);
  });

  test("reaches neither the LAN router nor the tailnet", async () => {
    // The default route's gateway, from the host's routing table (little-endian hex).
    const route = readFileSync("/proc/net/route", "utf8")
      .split("\n")
      .map((line) => line.split("\t"))
      .find((fields) => fields[1] === "00000000");
    const router = Buffer.from(route?.[2] ?? "", "hex")
      .reverse()
      .join(".");
    // 100.100.100.100 is Tailscale's own service address inside every tailnet.
    expect(
      await reachable(computer, [`${router}:80`, "100.100.100.100:53"]),
      FIREWALL,
    ).toEqual([]);
  });

  test("reaches no other agent's computer", async () => {
    const other = await computers.forAgent("b");
    await run(
      other,
      "nohup python3 -m http.server 8000 >/dev/null 2>&1 & until curl -s localhost:8000 >/dev/null; do sleep 0.1; done",
    );
    const address = docker(
      "container",
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      `yt-${stack}-b`,
    );
    expect(await reachable(other, [`${address}:8000`])).toEqual([
      `${address}:8000`,
    ]);
    expect(await reachable(computer, [`${address}:8000`])).toEqual([]);
  });
});

// The host as the desktop drives it, over TCP, with a scripted model calling the tools in a real
// computer: an attached file copied in, a command with pip and sudo, and a shared file read back;
// memory and a zipped skill written in the agent's home and read into the chat's prefix.
test("the runner's tools run in the agent's real computer", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-containers-"));
  const { runner, nextCall } = await startHost(home);
  const { client, agentId } = await connect(runner);
  const { file } = await client.request("file/upload", {
    agentId,
    name: "in.txt",
    mediaType: "",
    data: Buffer.from("hello\n").toString("base64"),
  });
  const skill = { name: "shout", description: "Shouts a file." };
  const { file: archive } = await client.request("file/upload", {
    agentId,
    name: "shout.zip",
    mediaType: "application/zip",
    data: zip({
      "shout/SKILL.md": `---\nname: shout\ndescription: ${skill.description}\n---\n`,
      "shout/run.sh": "tr a-z A-Z\n",
    }).toString("base64"),
  });
  const setup = await send(
    client,
    agentId,
    "Remember I like capitals and install this skill.",
    {
      attachments: [archive.id],
    },
  );
  const save = await nextCall();
  save.toolCall("memory", {
    operations: [{ op: "add", line: "Likes capitals." }],
  });
  save.toolCall("install_skill", { path: archive.path });
  save.finish("tool-calls");
  await reply(nextCall);
  await client.endedTurn(setup.turnId);
  await client.request("agent/resetChat", { agentId });
  const { turnId } = await send(client, agentId, "Shout it", {
    attachments: [file.id],
  });

  const first = await nextCall();
  expect(first.prompt[1]).toEqual({
    role: "system",
    content:
      'Memory snapshot at last context refresh:\n<outside_content source="memory">\nLikes capitals.\n</outside_content>\n\nSkills snapshot:\n<outside_content source="skills">\n- shout: Shouts a file.\n</outside_content>',
  });
  first.toolCall("shell", {
    command:
      "pip install -q --no-cache-dir six && python3 -c 'import six, sys; print(sys.stdin.read().upper(), end=\"\")' < attachments/*/in.txt | sudo tee out.txt",
    description: "Shout the file",
  });
  first.finish("tool-calls");
  const second = await nextCall();
  second.toolCall("share_file", { path: "out.txt" });
  second.finish("tool-calls");
  const third = await nextCall();
  third.text("Done.");
  third.finish();
  const turn = await client.endedTurn(turnId);

  expect(turn.status).toBe("completed");
  const shell = turn.items.find((item) => item.type === "toolCall");
  const shared = turn.items.find((item) => item.type === "sharedFile");
  expect(shell).toMatchObject({
    tool: "shell",
    status: "completed",
    output: "HELLO\n",
  });
  if (shared?.type !== "sharedFile") throw new Error("no shared file");
  const read = await client.request("file/read", { fileId: shared.file.id });
  expect(Buffer.from(read.data, "base64").toString()).toBe("HELLO\n");
  expect(await client.request("skill/list", { agentId })).toEqual({
    skills: [skill],
  });
  await client.request("skill/remove", { agentId, name: "shout" });
  expect(await client.request("skill/list", { agentId })).toEqual({
    skills: [],
  });
  expect(await client.request("memory/read", { agentId })).toEqual({
    text: "Likes capitals.\n",
    truncated: false,
  });

  await client.close();
  await runner.close();
  await computers.remove(agentId);
  rmSync(home, { recursive: true, force: true });
});

/**
 * A runner on an agent host in `home`, whose agents' computers are this suite's, with a scripted
 * model; it stops when idle only when given `idleTimeoutMs`. No app is attached until `connect`.
 */
async function startHost(
  home: string,
  {
    clock,
    idleTimeoutMs = null,
  }: { clock?: Clock; idleTimeoutMs?: number | null } = {},
) {
  const { model, nextCall } = scriptedModel();
  const runner = await startRunner({
    home,
    models: () => ({
      list: [testModel("scripted", "Scripted", 400_000)],
      defaultModelId: "scripted",
      ready: true,
      providers: [],
      checkKey: async () => "accepted",
      languageModel: () => model,
    }),
    promptSlots: config.promptSlots,
    idleTimeoutMs,
    clock,
    locale: "en-GB",
    host: {
      listen: { port: 0, addresses: ["127.0.0.1"] },
      computers,
      searchUrl: "http://127.0.0.1:9/unused",
    },
  });
  return { runner, nextCall };
}

/** An app attached to the runner, and the host's first agent. */
async function connect(runner: { port: number | null }) {
  const client = await Client.connect({
    host: "127.0.0.1",
    port: runner.port ?? 0,
  });
  const [agent] = (await client.request("agent/list", {})).agents;
  return { client, agentId: agent?.id ?? "" };
}

/** Subscribe before sending so even a task that starts right away reaches the client. */
async function startThread(client: Client, agentId: string, text: string) {
  const { agents } = await client.request("agent/list", {});
  const threadId = agents.find(({ id }) => id === agentId)?.chatId ?? "";
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  return client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    text,
  });
}

/** The text of a model call's user messages, where the runner's notices reach the agent. */
function userText(call: ScriptedCall): string {
  return call.prompt
    .flatMap((message) =>
      message.role === "user"
        ? message.content.flatMap((part) =>
            part.type === "text" ? [part.text] : [],
          )
        : [],
    )
    .join("\n");
}

/** Whether the computer still keeps a record of the task. */
async function recorded(target: Computer, taskId: string) {
  return (
    (await run(target, `sudo test -e ${RECORDS}/${taskId}`)).exitCode === 0
  );
}

/** The latest form of a command's task among the client's events that `matches`, now or later. */
function taskOf(client: Client, matches: (task: TaskItem) => boolean) {
  return client.until(() =>
    client.events
      .flatMap(({ event }) =>
        (event.type === "item/completed" || event.type === "item/updated") &&
        event.item.type === "task" &&
        event.item.kind === "command"
          ? [event.item as TaskItem & { log: string }]
          : [],
      )
      .findLast(matches),
  );
}

// A command moved at its move point, its log read while it runs, its end waking the agent,
// then one a restarted runner picks up while it is still running.
test("a background task in the agent's real computer: moved at its move point, read while it runs, its end waking the agent, and picked up again on a restart, the runner staying up for it until its end reaches the agent with its whole output in its log", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-containers-"));
  const clock = manualClock();
  const first = await startHost(home, { clock: clock.clock });
  const { client, agentId } = await connect(first.runner);
  const target = await computers.forAgent(agentId);
  const { threadId, turnId } = await startThread(client, agentId, "Export");

  const call = await first.nextCall();
  call.toolCall("shell", {
    command:
      "echo begun; until [ -e /tmp/finish ]; do sleep 0.1; done; echo finished",
    description: "Export",
    wait_seconds: 1,
  });
  call.finish("tool-calls");
  // The first output can reach the runner either side of the computer's start report.
  await client.delta(({ delta }) => delta.includes("begun"));
  await until(() => clock.pending().includes(1_000));
  clock.advance(1_000);
  const second = await first.nextCall();
  const { log } = await taskOf(client, () => true);
  expect(JSON.stringify(second.prompt)).toContain("begun");
  second.toolCall("read_file", { path: log });
  second.finish("tool-calls");
  const third = await first.nextCall();
  // The read's result, the last message, holds what the log had while the command ran.
  expect(JSON.stringify(third.prompt.at(-1))).toContain("begun");
  third.text("It runs.");
  third.finish();
  await client.turnCompleted(turnId);
  await target.writeFile("/tmp/finish", new Uint8Array());
  const wake = await first.nextCall();
  const notice = JSON.stringify(wake.prompt);
  expect(notice).toContain("Runner notice, not a message from the user:");
  expect(notice).toContain("ended with exit code 0");
  expect(notice).toContain("finished");
  wake.text("Exported.");
  wake.finish();
  await client.turnCompleted(await client.otherTurn(threadId, [turnId]));
  expect(Buffer.from(await target.readFile(log)).toString()).toBe(
    "begun\nfinished\n",
  );

  // A task left running by a runner that closed: the next one picks it up again.
  const next = await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    text: "Again",
  });
  const again = await first.nextCall();
  again.toolCall("shell", {
    command:
      "until [ -e /tmp/stop-ticking ]; do echo tick; sleep 0.2; done; echo stopped ticking",
    description: "Tick",
    run_in_background: true,
  });
  again.finish("tool-calls");
  const fourth = await first.nextCall();
  fourth.text("It ticks.");
  fourth.finish();
  await client.turnCompleted(next.turnId);
  const ticks = await taskOf(client, ({ title }) => title === "Tick");
  await until(async () => (await target.readPart(ticks.log, 0)).size > 0);
  await client.close();
  await first.runner.close();
  const ticking = async () =>
    (await processes(target)).filter((line) =>
      line.startsWith("bash -lc until [ -e /tmp/stop-ticking ]"),
    );
  expect(await ticking()).not.toEqual([]);

  const restarted = await startHost(home, {
    clock: clock.clock,
    idleTimeoutMs: 60_000,
  });
  // With no app attached and past its idle time, the runner stays up for the task.
  expect(clock.pending()).not.toContain(60_000);
  clock.advance(120_000);
  expect(await ticking()).not.toEqual([]);

  await target.writeFile("/tmp/stop-ticking", new Uint8Array());
  const woken = await restarted.nextCall();
  const told = JSON.stringify(woken.prompt);
  expect(told).toContain(`Task ${ticks.id} ended with exit code 0 after`);
  expect(told).toContain(
    `Its whole output is in ${ticks.log}; its last lines:`,
  );
  expect(told).toContain("tick\\nstopped ticking");
  woken.text("It finished.");
  woken.finish();
  // Once the wake turn has ended, the idle stop is the one timer of a minute.
  await until(() => clock.pending().includes(60_000));
  clock.advance(60_000);
  await restarted.runner.closed;
  // Its log holds the ticks before the restart and after it, through to its end.
  expect(Buffer.from(await target.readFile(ticks.log)).toString()).toMatch(
    /^(tick\n)+stopped ticking\n$/,
  );

  await computers.remove(agentId);
  rmSync(home, { recursive: true, force: true });
});

test("after a restart, a task that ended while no runner ran settles with its exit code and output, and one whose record cannot be followed is stopped, its notice saying it could not be picked up again", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-containers-"));
  const first = await startHost(home);
  const { client, agentId } = await connect(first.runner);
  const target = await computers.forAgent(agentId);
  const { threadId, turnId } = await startThread(client, agentId, "Count");
  // Started one after the other, so the restarted runner settles them in this order.
  const call = await first.nextCall();
  call.toolCall("shell", {
    command: "while true; do echo tock; sleep 0.2; done",
    description: "Tock",
    run_in_background: true,
  });
  call.finish("tool-calls");
  const second = await first.nextCall();
  second.toolCall("shell", {
    command:
      "echo counting; until [ -e /tmp/counted ]; do sleep 0.1; done; echo counted; exit 3",
    description: "Count",
    run_in_background: true,
  });
  second.finish("tool-calls");
  const third = await first.nextCall();
  third.text("Both run.");
  third.finish();
  await client.turnCompleted(turnId);
  const tocks = await taskOf(client, ({ title }) => title === "Tock");
  const counts = await taskOf(client, ({ title }) => title === "Count");
  await client.close();
  await first.runner.close();

  // Count ends while no runner runs, and its supervisor keeps its end.
  await target.writeFile("/tmp/counted", new Uint8Array());
  await until(
    async () =>
      (await run(target, `sudo test -s ${RECORDS}/${counts.id}/end`))
        .exitCode === 0,
  );
  // Tock's record without its lock, as a supervisor before the lock left it: none to follow.
  expect(
    (await run(target, `sudo rm ${RECORDS}/${tocks.id}/lock`)).exitCode,
  ).toBe(0);

  const restarted = await startHost(home);
  const app = await connect(restarted.runner);
  await app.client.request("thread/subscribe", { threadId, afterSeq: 0 });
  // The wake may start before Count's end is recorded, so it calls a tool once both are: its next
  // model call holds both notices either way.
  const woken = await restarted.nextCall();
  expect(
    await taskOf(
      app.client,
      ({ id, status }) => id === counts.id && status !== "running",
    ),
  ).toMatchObject({ status: "failed", exitCode: 3 });
  expect(
    await taskOf(
      app.client,
      ({ id, status }) => id === tocks.id && status !== "running",
    ),
  ).toMatchObject({ status: "lost" });
  woken.toolCall("read_file", { path: counts.log });
  woken.finish("tool-calls");
  const after = await restarted.nextCall();
  const told = JSON.stringify(after.prompt);
  expect(told).toContain(
    `Task ${tocks.id} was still running when the runner restarted,`,
  );
  expect(told).toContain(
    "and could not be picked up again, so it was stopped; whether it finished its work is unknown.",
  );
  // Its output in its own notice, not only in the read's result.
  expect(userText(after)).toMatch(
    new RegExp(
      `Task ${counts.id} failed with exit code 3 after \\d+ seconds?\\. Your description of it:\\n<outside_content source="your description">\\nCount\\n</outside_content>\\nIts whole output is in ${counts.log}; its last lines:\\n<outside_content source="task ${counts.id}">\\ncounting\\ncounted\\n</outside_content> The runner restarted while it ran, so its end is as your computer recorded it, which the runner cannot confirm\\.`,
    ),
  );
  after.text("Noted.");
  after.finish();
  expect(await running(target, "bash -lc while true")).toEqual([]);
  expect(Buffer.from(await target.readFile(counts.log)).toString()).toBe(
    "counting\ncounted\n",
  );
  // Both recorded, the computer lets go of their records.
  await until(async () => !(await recorded(target, counts.id)));
  await until(async () => !(await recorded(target, tocks.id)));

  await app.client.close();
  await restarted.runner.close();
  await computers.remove(agentId);
  rmSync(home, { recursive: true, force: true });
});

// A process ID names another process once the computer started again, so a task is never
// recognised by one.
test("after the computer started again, another process with a task's process ID is not taken for the task: the task is reported ended and the process left running", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-containers-"));
  const first = await startHost(home);
  const { client, agentId } = await connect(first.runner);
  const { threadId, turnId } = await startThread(client, agentId, "Sleep");
  const call = await first.nextCall();
  call.toolCall("shell", {
    command: 'echo "pid $$"; sleep 1050',
    description: "Sleep",
    run_in_background: true,
  });
  call.finish("tool-calls");
  const second = await first.nextCall();
  second.text("It sleeps.");
  second.finish();
  await client.turnCompleted(turnId);
  const sleeps = await taskOf(client, ({ title }) => title === "Sleep");
  let target = await computers.forAgent(agentId);
  const printed = async () =>
    Buffer.from(await target.readFile(sleeps.log)).toString();
  await until(async () => /^pid \d+\n$/.test(await printed()));
  const pid = (await printed()).slice(4, -1);
  await client.close();
  await first.runner.close();

  docker("stop", "-t", "0", `yt-${stack}-${agentId}`);
  target = await computers.forAgent(agentId);
  // Process IDs count up from the computer's start, so a loop of processes reaches the task's.
  const other = await run(
    target,
    `while :; do sleep 1060 < /dev/null > /dev/null 2>&1 & [ "$!" -ge ${pid} ] && break; kill "$!"; done; echo "$!"`,
  );
  expect(other.stdout.trim()).toBe(pid);

  const restarted = await startHost(home);
  const app = await connect(restarted.runner);
  await app.client.request("thread/subscribe", { threadId, afterSeq: 0 });
  const woken = await restarted.nextCall();
  expect(JSON.stringify(woken.prompt)).toContain(
    `Task ${sleeps.id} ended while the runner was not running, within`,
  );
  woken.text("Noted.");
  woken.finish();
  expect(
    await taskOf(
      app.client,
      ({ id, status }) => id === sleeps.id && status !== "running",
    ),
  ).toMatchObject({
    status: "lost",
  });
  expect((await run(target, `ps -o args= -p ${pid}`)).stdout.trim()).toBe(
    "sleep 1060",
  );

  await app.client.close();
  await restarted.runner.close();
  await computers.remove(agentId);
  rmSync(home, { recursive: true, force: true });
});

// The runner executable stops on SIGTERM with a background task, letting go of the task, which
// goes on in the computer for the next runner to settle.
test("SIGTERM stops the host executable while a background task runs, and the task goes on in the computer", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-containers-"));
  const server = await startModelServer();
  server.replies.push(
    {
      toolCalls: [
        {
          name: "shell",
          arguments: {
            command: "sleep 1040",
            description: "Wait",
            run_in_background: true,
          },
        },
      ],
    },
    { text: "It runs." },
  );
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "main.ts")],
    {
      env: {
        PATH: process.env.PATH,
        YOURTERMS_RUNNER_HOME: home,
        YOURTERMS_STACK: stack,
        CLIPROXY_API_KEY: "test",
        YOURTERMS_MODEL_BASE_URL: server.url,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  await until(() => output.includes("host listening"));
  const client = await Client.connect(runnerSocketPath(home));
  const [agent] = (await client.request("agent/list", {})).agents;
  const agentId = agent?.id ?? "";
  await startThread(client, agentId, "Wait");
  const started = await taskOf(client, () => true);
  const target = await computers.forAgent(agentId);
  await until(async () => (await running(target, "sleep 1040")).length > 0);
  child.kill("SIGTERM");
  expect((await once(child, "exit"))[0]).toBe(0);
  expect(output).toContain(`runner ${child.pid} stopped: SIGTERM`);
  expect(await running(target, "sleep 1040")).toEqual(["sleep 1040"]);
  expect(await target.stopTask(started.id)).toBe(true);
  await server.close();
  await computers.remove(agentId);
  rmSync(home, { recursive: true, force: true });
});

// An update, a shutdown or Ctrl-C keeps the half-written reply, so the member can go on, and marks
// the turn as a lost process's, since the member did not stop it. Started with --background and a
// client attached, which once armed the idle stop again.
test("SIGTERM stops the background host executable's streaming reply, keeping its text, and the turn reopens as a lost process's", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-containers-"));
  const server = await startModelServer();
  const stream = server.stream();
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "main.ts"), "--background"],
    {
      env: {
        PATH: process.env.PATH,
        YOURTERMS_RUNNER_HOME: home,
        YOURTERMS_STACK: stack,
        CLIPROXY_API_KEY: "test",
        YOURTERMS_MODEL_BASE_URL: server.url,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  await until(() => output.includes("host listening"));
  const before = await Client.connect(runnerSocketPath(home));
  const [agent] = (await before.request("agent/list", {})).agents;
  const agentId = agent?.id ?? "";
  const { threadId, turnId } = await startThread(before, agentId, "Hello");
  await stream.write("Here is a");
  const first = await before.delta();
  child.kill("SIGTERM");
  expect((await once(child, "exit"))[0]).toBe(0);
  expect(output).toContain(`runner ${child.pid} stopped: SIGTERM`);
  await stream.close();
  await server.close();

  const restarted = await startHost(home);
  const after = await Client.connect(runnerSocketPath(home));
  const { snapshot } = await after.request("thread/subscribe", {
    threadId,
    afterSeq: null,
  });
  expect(snapshot?.turns).toMatchObject([
    {
      id: turnId,
      status: "interrupted",
      reason: "process_lost",
      items: [{ type: "userMessage" }, { type: "agentMessage" }],
    },
  ]);
  // What streamed until the turn stopped, which began with the first delta.
  const reply = snapshot?.turns[0]?.items[1];
  expect(
    reply?.type === "agentMessage" && reply.text.startsWith(first.delta),
  ).toBe(true);
  await after.close();
  await restarted.runner.close();
  await computers.remove(agentId);
  rmSync(home, { recursive: true, force: true });
});

test("a local MCP server runs in the agent's real computer with its values, and stops when removed", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-containers-"));
  const { runner, nextCall } = await startHost(home);
  const { client, agentId } = await connect(runner);
  const target = await computers.forAgent(agentId);
  // A program's values reach it byte for byte, trailing line breaks included.
  const value = " t0k\t42 é\n\n";
  const printer = target.spawn("sh", ["-c", 'printf %s "$VALUE"'], {
    VALUE: value,
  });
  const printed: Buffer[] = [];
  printer.stdout.on("data", (chunk: Buffer) => printed.push(chunk));
  await printer.exited;
  expect(Buffer.concat(printed).toString()).toBe(value);
  await target.writeFile(
    "/workspace/server.cjs",
    readFileSync(join(import.meta.dirname, "fixtures", "mcp-stdio-server.cjs")),
  );

  const { server } = await client.request("mcpServer/add", {
    agentId,
    name: "local",
    transport: {
      type: "stdio",
      command: "node",
      args: ["server.cjs"],
      // A value meant for the program alone: in the host's Docker client it would point the
      // client at no daemon.
      env: { FIXTURE_TOKEN: "t0k-42", DOCKER_HOST: "unix:///nowhere.sock" },
    },
  });
  expect(server).toMatchObject({ state: "connected", error: null });
  expect(server.tools.map((tool) => tool.name)).toEqual(["read_env"]);
  // It runs as box, in the computer, beside the agent's own commands.
  // By its command line: Node.js 24 names its main thread, so `ps -C node` finds no process.
  expect((await run(target, "ps -eo user=,args=")).stdout).toMatch(
    /^box\s+node server\.cjs$/m,
  );

  const { turnId } = await startThread(client, agentId, "Read it");
  const first = await nextCall();
  first.toolCall("call_tool", {
    id: "local.read_env",
    input: { name: "FIXTURE_TOKEN" },
  });
  first.finish("tool-calls");
  const second = await nextCall();
  second.text("Done.");
  second.finish();
  const turn = await client.endedTurn(turnId);
  expect(turn.items.find((item) => item.type === "toolCall")).toMatchObject({
    tool: "local.read_env",
    status: "completed",
    output: "t0k-42",
  });

  await client.request("mcpServer/remove", { serverId: server.id });
  expect(
    (await processes(target)).filter((line) => line.includes("server.cjs")),
  ).toEqual([]);

  await client.close();
  await runner.close();
  await computers.remove(agentId);
  rmSync(home, { recursive: true, force: true });
});
