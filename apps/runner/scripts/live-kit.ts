// Shared by the local model evaluations. Commands and file changes stay in memory.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Language } from "@yourterms/protocol";
import type { Computer, ExecResult } from "../src/computer-types.ts";
import { partOf } from "../src/computer-types.ts";
import { config } from "../src/config.ts";
import { Client } from "../src/fixtures/client.ts";
import type { Prompts } from "../src/prompt.ts";
import { type RunnerOptions, startRunner } from "../src/runner.ts";

/** The real host and protocol on a disposable home. No search service or real computer. */
export async function openChat(
  options: Pick<RunnerOptions, "models" | "clock"> & {
    modelId: string;
    language?: Language;
    computer: Computer;
  },
) {
  const home = mkdtempSync(join(tmpdir(), "yt-eval-"));
  const { modelId, computer, models, clock, language } = options;
  let runner: Awaited<ReturnType<typeof startRunner>> | undefined;
  let client: Client | undefined;
  async function close() {
    await client?.close();
    await runner?.close();
    rmSync(home, { recursive: true, force: true });
  }
  try {
    runner = await startRunner({
      home,
      models,
      promptSlots: config.promptSlots,
      idleTimeoutMs: null,
      locale: "en-GB",
      clock,
      host: {
        listen: { port: 0, addresses: ["127.0.0.1"] },
        computers: { forAgent: async () => computer, remove: async () => {} },
        searchUrl: "http://127.0.0.1:9/",
        timeZone: "UTC",
      },
    });
    client = await Client.connect(runner.socketPath);
    // With only OpenRouter configured all models start hidden, so the host has no first agent.
    await client.request("model/setShown", {
      modelIds: [modelId],
      shown: true,
    });
    const first = (await client.request("agent/list", {})).agents[0];
    const { agent } = first
      ? await client.request("agent/update", {
          agentId: first.id,
          selection: { modelId },
        })
      : await client.request("agent/create", {
          name: "Assistant",
          selection: { modelId },
        });
    if (language) await client.request("runner/setLanguage", { language });
    await client.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });
    return { client, agent, close };
  } catch (error) {
    await close();
    throw error;
  }
}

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
