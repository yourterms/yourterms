// A host runner on a scripted model in a temporary home, for the runner's integration tests over
// the protocol: the setup the suites share, and a teardown that runs after every test, also one
// whose assertion failed, so no runner outlives its test.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Item, TaskItem, Turn } from "@yourterms/protocol";
import type { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach } from "vitest";
import type { Computer, Computers } from "../computer-types.ts";
import { config } from "../config.ts";
import { writeTogether } from "../home.ts";
import type { RoutineCaps } from "../routines.ts";
import { type Models, type RunnerOptions, startRunner } from "../runner.ts";
import { Client, manualClock } from "./client.ts";
import { localComputers } from "./local-computers.ts";
import {
  type ScriptedCall,
  scriptedModels,
  testModel,
} from "./scripted-model.ts";

/** The test's home, made fresh before each test by `useHost`. */
export let home = "";

/** A path in an agent's computer, on the test's disk. */
export const inComputer = (agentId: string, path: string) =>
  join(home, "computers", agentId, path);

/** Seed the agent's home without adding a chat turn or a save to the history. */
export function seedFile(
  agentId: string,
  path: string,
  contents: string | Uint8Array,
) {
  const file = inComputer(agentId, `/home/box/${path}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

type HostOptions = {
  /** The runner's models, the first its default; one that reads 100,000 characters when absent. */
  models?: ReturnType<typeof testModel>[];
  clock?: ReturnType<typeof manualClock>;
  idleTimeoutMs?: number | null;
  computers?: Computers;
  searchUrl?: string;
  /** The routines' hourly caps; the configured ones when absent. */
  routineCaps?: RoutineCaps;
  /** The time zone a routine saved now runs in; the system's when absent. */
  timeZone?: string;
};

/**
 * Gives each test of the suite a fresh `home`, and after it closes every client and runner it
 * started, runs `cleanup` (what outlives a runner, such as a task still running in a computer, and
 * checks of what the test left), and removes the home, also when one of those failed.
 */
export function useHost(prefix: string, cleanup?: () => Promise<void>) {
  const opened: (() => Promise<void>)[] = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), `${prefix}-`));
  });
  afterEach(async () => {
    try {
      for (const close of opened.splice(0).reverse()) await close();
      await cleanup?.();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  /**
   * Starts a runner on a host in the test's home, settling once it has recovered and is ready.
   * Every call goes to the scripted `model`, or `model` is the runner's whole `Models`, such as
   * the catalogue's at a model server, or makes them from the keys saved in the app; then `models`
   * is not read.
   */
  async function launch(
    model: MockLanguageModelV4 | Models | RunnerOptions["models"],
    {
      models = [testModel("scripted", "Scripted", 400_000)],
      clock = manualClock(),
      idleTimeoutMs = null,
      computers = localComputers(join(home, "computers")),
      searchUrl = "http://127.0.0.1:9/unused",
      routineCaps,
      timeZone,
    }: HostOptions = {},
  ) {
    const runner = await startRunner({
      home,
      models:
        typeof model === "function"
          ? model
          : () =>
              "languageModel" in model ? model : scriptedModels(model, models),
      promptSlots: config.promptSlots,
      idleTimeoutMs,
      clock: clock.clock,
      locale: "en-GB",
      host: {
        listen: { port: 0, addresses: ["127.0.0.1"] },
        computers,
        searchUrl,
        ...(routineCaps !== undefined && { routineCaps }),
        ...(timeZone !== undefined && { timeZone }),
      },
    });
    opened.push(() => runner.close());
    return runner;
  }

  /** `launch`, connected, with the host's first agent. */
  async function startHost(
    model: MockLanguageModelV4 | Models,
    options: HostOptions = {},
  ) {
    const clock = options.clock ?? manualClock();
    const runner = await launch(model, { ...options, clock });
    const client = await Client.connect(runner.socketPath);
    opened.push(() => client.close());
    const [agent] = (await client.request("agent/list", {})).agents;
    if (agent === undefined) throw new Error("the host made no first agent");
    return { runner, client, agentId: agent.id, clock };
  }

  return { launch, startHost };
}

/**
 * Hold a prefix read after it gets the bytes or a file write before it publishes them.
 * Saving files together is the computers' own (`writeTogether`).
 */
export function gatedComputers() {
  const local = localComputers(join(home, "computers"));
  const gate = {
    read: async (_path: string) => {},
    write: async (_path: string) => {},
  };
  const computers: Computers = {
    forAgent: async (agentId) => {
      const inner = await local.forAgent(agentId);
      const computer: Computer = {
        ...inner,
        readPart: async (path, bytes, from) => {
          const part = await inner.readPart(path, bytes, from);
          await gate.read(path);
          return part;
        },
        writeFile: async (path, data) => {
          await gate.write(path);
          await inner.writeFile(path, data);
        },
        writeFiles: (files, signal) =>
          writeTogether(computer, files, agentId, signal),
      };
      return computer;
    },
    remove: local.remove,
  };
  return { computers, gate };
}

/** Puts the agent on `modelId`, as its settings do, unless it is on it already. */
export async function setModel(
  client: Client,
  agentId: string,
  modelId: string,
) {
  const { agents } = await client.request("agent/list", {});
  if (agents.find(({ id }) => id === agentId)?.modelId === modelId) return;
  // Switched on first, as on the Models page: an OpenRouter model starts off.
  await client.request("model/setShown", { modelIds: [modelId], shown: true });
  await client.request("agent/update", { agentId, selection: { modelId } });
}

/**
 * Sends a message to the agent's chat (`agent.chatId`), with the files `attachments`, and opens
 * the chat; with `modelId`, puts the agent on that model first.
 */
export async function send(
  client: Client,
  agentId: string,
  text: string,
  { modelId, attachments }: { modelId?: string; attachments?: string[] } = {},
) {
  if (modelId !== undefined) await setModel(client, agentId, modelId);
  const { agents } = await client.request("agent/list", {});
  const threadId = agents.find(({ id }) => id === agentId)?.chatId;
  if (threadId === undefined) throw new Error(`no agent ${agentId}`);
  const { turnId } = await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    text,
    ...(attachments !== undefined && { attachments }),
  });
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  return { threadId, turnId };
}

/**
 * Starts a thread on the member's message of the agent's chat turn `turnId` with the message
 * `text`, and opens it: every conversation but the chat is one. With `modelId`,
 * puts the agent on that model first.
 */
export async function sendInThread(
  client: Client,
  agentId: string,
  turnId: string,
  text: string,
  { modelId, attachments }: { modelId?: string; attachments?: string[] } = {},
) {
  if (modelId !== undefined) await setModel(client, agentId, modelId);
  const { agents } = await client.request("agent/list", {});
  const chatId = agents.find(({ id }) => id === agentId)?.chatId;
  if (chatId === undefined) throw new Error(`no agent ${agentId}`);
  const { snapshot } = await client.request("thread/subscribe", {
    threadId: chatId,
    afterSeq: null,
  });
  const message = snapshot?.turns.find(({ id }) => id === turnId)?.items[0];
  if (message === undefined) throw new Error(`no message in ${turnId}`);
  const sent = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId,
    text,
    parent: { threadId: chatId, itemId: message.id },
    ...(attachments !== undefined && { attachments }),
  });
  await client.request("thread/subscribe", {
    threadId: sent.threadId,
    afterSeq: null,
  });
  return sent;
}

/** Has the next model call reply with `text`, which ends its turn. */
export async function reply(
  nextCall: () => Promise<ScriptedCall>,
  text = "Done.",
) {
  const call = await nextCall();
  call.text(text);
  call.finish();
  return call;
}

/** Reopen the private sources of one call, including after an erasure. */
export async function inspectKnowledge(
  client: Client,
  sent: { threadId: string; turnId: string },
  kind: "reply" | "summary" | "review" = "reply",
) {
  const { calls } = await client.request("thread/calls", sent);
  const call = calls.find((call) => call.kind === kind);
  if (!call) throw new Error(`Missing ${kind} call`);
  return async (source: "memory" | "skills") => {
    const { parts } = await client.request("thread/call", {
      threadId: sent.threadId,
      callId: call.id,
    });
    return parts.find((part) => part.kind === source)?.text;
  };
}

/** Each user message of a prompt as its text. */
export function userTexts(prompt: ScriptedCall["prompt"]): string[] {
  return prompt.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((part) =>
          part.type === "text" ? [part.text] : [],
        )
      : [],
  );
}

/** The messages of a prompt as role and content types, or text for a plain string. */
export function shape(prompt: ScriptedCall["prompt"]) {
  return prompt.map(({ role, content }) => [
    role,
    Array.isArray(content) ? content.map((part) => part.type) : content,
  ]);
}

/**
 * The IDs of the thread's turns, from a fresh snapshot. The runner answers it after a turn's end
 * has run, so a turn that end would wake has started by then.
 */
export async function turnIds(
  client: Client,
  threadId: string,
): Promise<string[]> {
  const { snapshot } = await client.request("thread/subscribe", {
    threadId,
    afterSeq: null,
  });
  return snapshot?.turns.map(({ id }) => id) ?? [];
}

/** Has the next model call ask for one call of `tool`. */
export async function callTool(
  nextCall: () => Promise<ScriptedCall>,
  tool: string,
  input: Record<string, unknown>,
) {
  const call = await nextCall();
  call.toolCall(tool, input);
  call.finish("tool-calls");
  return call;
}

/** The agent's reply in a turn: its last message with text. */
export function replyOf(turn: Turn) {
  const found = turn.items.findLast(
    (item): item is Extract<Item, { type: "agentMessage" }> =>
      item.type === "agentMessage" && item.text !== "",
  );
  if (found === undefined) throw new Error("no reply");
  return found;
}

/** Has each of the next `count` model calls ask for one tool call, which fails at once. */
export async function toolSteps(
  nextCall: () => Promise<ScriptedCall>,
  count: number,
) {
  for (const _ of Array(count)) {
    const call = await nextCall();
    call.toolCall("read_file", { path: "missing.txt" });
    call.finish("tool-calls");
  }
}

/** The notice the agent reads of a task, as the runner writes its first words. */
export const notice = "Runner notice, not a message from the user: Task ";

/** Waits until `check` holds, which no notification may announce, such as a file's change. */
export async function poll(check: () => boolean): Promise<void> {
  for (let waited = 0; !check(); waited += 20) {
    if (waited > 5_000) throw new Error("it never held");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The thread's background tasks as the latest events give them, in the order they started. */
export function tasksOf(client: Client, threadId: string): TaskItem[] {
  const tasks = new Map<string, TaskItem>();
  for (const { threadId: id, event } of client.events)
    if (
      id === threadId &&
      (event.type === "item/completed" || event.type === "item/updated") &&
      event.item.type === "task"
    )
      tasks.set(event.item.id, event.item);
  return [...tasks.values()];
}
