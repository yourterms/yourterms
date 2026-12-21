// The background review: after a reply, once 10 member messages or 10 tool-calling
// steps have passed since the chat's last review, the chat's request since the last knowledge
// change goes to the model with the review instruction last. Every tool the turn offered stays listed,
// MCP tools included, so the request starts as the chat's does and the provider can reuse its
// cache, but only `memory`, `skill`, `search_skills`, `read_file` and `describe_tool` run, for at most 10 steps.
// Their writes reach the agent's computer only when the review ends well, together or not at all,
// and not once a new turn cancelled it (`Computer.writeFiles` decides that once, at its turn to
// publish), so a failed, cancelled or unsaved review changes nothing; the runner adds a line to the
// reviewed turn for each change they confirmed (background-work.ts).

import type { AgentFeatures, ReasoningEffort } from "@yourterms/protocol";
import {
  isStepCount,
  type LanguageModel,
  type SystemModelMessage,
  streamText,
} from "ai";
import { type Computer, partOf } from "./computer-types.ts";
import {
  type Baseline,
  baselineOf,
  type ConfiguredModel,
  callSettings,
  fullness,
  logCall,
  measure,
} from "./counting.ts";
import { oneAtATime, readIfAny } from "./home.ts";
import type { ReviewTool } from "./inspection.ts";
import { memoryTool } from "./memory.ts";
import { failureOf } from "./model-call.ts";
import { cut } from "./output.ts";
import {
  type ChatRequest,
  outputForModel,
  outsideContent,
  type Request,
} from "./prompt.ts";
import { errorText } from "./request-error.ts";
import { searchSkillsTool, skillTool } from "./skills.ts";
import type { Store } from "./store.ts";
import {
  type Change,
  type ComputerCall,
  describeTool,
  type HostTool,
  MAX_PAGE,
  readFile,
  sdkTools,
} from "./tools.ts";

/** A review is due once this many member messages or tool-calling steps passed since the last. */
const REVIEW_EVERY = 10;
/** The most model calls one review makes. */
const REVIEW_STEPS = 10;
/**
 * The tools a review runs, which work only in the agent's computer; the others answer that they
 * are not available.
 */
const REVIEW_TOOLS: Record<string, HostTool<ComputerCall>> = {
  describe_tool: describeTool,
  memory: memoryTool,
  read_file: readFile,
  skill: skillTool,
  search_skills: searchSkillsTool,
};

/** Whether the turns since the last review hold enough member messages or tool-calling steps. */
export function reviewDue(counts: {
  messages: number;
  steps: number;
}): boolean {
  return counts.messages >= REVIEW_EVERY || counts.steps >= REVIEW_EVERY;
}

/** An old snapshot, checkpoint or transcript may contain a forgotten preference. Start again
 * at this chat's first new user message. The review instruction supplies current knowledge. */
export function reviewEvidence(
  store: Store,
  threadId: string,
  request: ChatRequest,
  through: number,
): (Request & { omitted?: Set<number> }) | null {
  if (through === 0) return request;
  const start = request.positions.findIndex(
    (position, index) =>
      request.messages[index]?.role === "user" &&
      position?.itemId !== undefined &&
      store.reviewInput(threadId, position.itemId, through),
  );
  if (start === -1) return null;
  return {
    instructions: request.instructions.slice(0, 1),
    messages: request.messages.slice(start),
    omitted: new Set(Array(start).keys()),
  };
}

/**
 * Returns any warnings once the review publishes, or null if it fails or is cancelled.
 * The history writer supplies the change lines from the files that actually changed.
 */
export async function runReview(review: {
  model: LanguageModel;
  /** That model's entry, for its image rule and the estimate each call logs. */
  entry: ConfiguredModel;
  effort?: ReasoningEffort;
  /** The chat's ID, for the log. */
  chatId: string;
  /** The characters of the tools' definitions, as the chat's last call sent them. */
  toolCharacters: number;
  /** The chat's request as it is. */
  request: Request;
  /** The provider's count of the chat's latest call, which a review's first limit check starts from. */
  baseline: Baseline | undefined;
  /** The tools the reviewed turn offered, the agent's MCP tools included. */
  tools: Record<string, HostTool>;
  features: AgentFeatures;
  /** The review instruction with current knowledge or a reference to the matching snapshot. */
  instruction: string;
  /** The agent whose computer it is. */
  agentId: string;
  computer: Computer;
  /** A change since the initial snapshot invalidates this review, even before its first tool. */
  current?: () => boolean;
  /** The attempts that issued tool calls have no ordinary chat items. */
  onTools?: (tools: ReviewTool[]) => void;
  /** Aborted by a new member message in the chat. */
  signal: AbortSignal;
}): Promise<Change[] | null> {
  const { signal } = review;
  const staged = stagedComputer(review.computer, review.current);
  const warnings: Change[] = [];
  const tools = sdkTools(review.tools, (name) => async (input) => {
    const reviewTool = REVIEW_TOOLS[name];
    if (reviewTool === undefined)
      return `${name} is not available in a background review.`;
    try {
      const outcome = await reviewTool.run(input, {
        agentId: review.agentId,
        features: review.features,
        computer: async () => staged.computer,
        page: MAX_PAGE,
      });
      warnings.push(...(outcome.changes ?? []));
      // The same result as a turn's: the body wrapped, then the runner's note, so a read in a
      // review says where to read on too.
      const body = cut(outcome.forModel);
      return outputForModel(name, body, body.length, undefined, {
        ...(outcome.note !== undefined && { note: outcome.note }),
        cut: outcome.cut === true || body.length < outcome.forModel.length,
        trusted: outcome.trusted === true,
      });
    } catch (error) {
      return outsideContent(name, errorText(error));
    }
  });
  const first: Request = {
    instructions: review.request.instructions,
    messages: [
      ...review.request.messages,
      { role: "user", content: review.instruction },
    ],
  };
  // Counted from the provider's latest count while it holds, then from the review's own calls'.
  let baseline = review.baseline;
  /**
   * A request measured, and whether it would pass the model's limit, which no review call may; an
   * agent's lower `compactAt` does not stop it, since a review's calls add nothing to the chat.
   */
  const measured = (request: Request) => {
    const counted = measure(
      request,
      review.toolCharacters,
      review.entry,
      baseline,
    );
    return { counted, full: fullness(counted, review.entry, null) >= 1 };
  };
  const start = measured(first);
  if (start.full) {
    console.error("background review skipped: the chat is at its limit");
    return null;
  }
  /** Whether the review stopped before a call that would pass the limit; it then changes nothing. */
  let atLimit = false;
  try {
    const result = streamText({
      model: review.model,
      instructions: first.instructions,
      messages: first.messages,
      allowSystemInMessages: true,
      ...callSettings(review.entry, review.effort),
      // The model's own retries are its caller's (`patient`), so the SDK does not retry around them.
      maxRetries: 0,
      abortSignal: signal,
      onError: () => {},
      tools,
      stopWhen: isStepCount(REVIEW_STEPS),
      toolCallConcurrency: 1,
      onStepEnd: ({ toolResults }) => review.onTools?.(toolResults),
      // Each call's request, to stop at the limit and log its estimate.
      prepareStep: ({ instructions, messages }) => {
        const step = measured({
          instructions: instructions as SystemModelMessage[],
          messages,
        });
        sent = step.counted;
        atLimit = step.full;
        if (atLimit) throw new Error("The chat reached its limit.");
        return undefined;
      },
    });
    let sent = start.counted;
    let finished = false;
    for await (const part of result.fullStream) {
      if (part.type === "error") throw part.error;
      if (part.type === "finish-step") {
        logCall({
          chatId: review.chatId,
          kind: "review",
          modelId: review.entry.id,
          estimate: sent.estimate,
          usage: part.usage,
        });
        baseline = baselineOf(sent, review.entry, part.usage.inputTokens);
      }
      if (part.type === "finish") finished = true;
    }
    if (!finished || signal.aborted) return null;
  } catch (error) {
    if (atLimit)
      console.error("background review stopped: the chat reached its limit");
    // The class and status only: a provider's message can echo the chat.
    else if (!signal.aborted)
      console.error(`background review failed: ${failureOf(error)}`);
    return null;
  }
  return staged.commit(review.agentId, signal, warnings);
}

/**
 * The agent's computer as a review's tools see it: reads see the review's own writes, which reach
 * the computer only at `commit`, and each file's first read is kept (null for none), so `commit`
 * can tell whether it changed since.
 */
function stagedComputer(computer: Computer, current?: () => boolean) {
  const writes = new Map<string, Uint8Array>();
  const read = new Map<string, Uint8Array | null>();
  return {
    computer: {
      exec: (command, options) => computer.exec(command, options),
      spawn: (program, args, env) => computer.spawn(program, args, env),
      run: (command, options) => computer.run(command, options),
      pickUp: (taskId) => computer.pickUp(taskId),
      stopTask: (taskId, reason) => computer.stopTask(taskId, reason),
      forgetTask: (taskId) => computer.forgetTask(taskId),
      readFile: async (path) => {
        const written = writes.get(path);
        if (written !== undefined) return written;
        try {
          const data = await computer.readFile(path);
          if (!read.has(path)) read.set(path, data);
          return data;
        } catch (error) {
          if (!read.has(path)) read.set(path, null);
          throw error;
        }
      },
      readPart: async (path, bytes, from) => {
        const written = writes.get(path);
        return written
          ? partOf(written, bytes, from)
          : computer.readPart(path, bytes, from);
      },
      writeFile: async (path, data) => {
        writes.set(path, data);
      },
      writeFiles: async (files) => {
        for (const [path, data] of files) {
          if (!read.has(path)) read.set(path, await readIfAny(computer, path));
          writes.set(path, data);
        }
        return true;
      },
    } satisfies Computer,
    /**
     * Saves the writes together. Returns `warnings` once saved, or null when cancelled before, or when a
     * file the review read and changed was changed meanwhile, as by the chat's or a thread's
     * memory change, which then stays and the review's goes. No other save of the agent's comes
     * between the check and the save.
     */
    commit: (agentId: string, signal: AbortSignal, warnings: Change[]) =>
      oneAtATime(agentId, async () => {
        if (signal.aborted || current?.() === false) return null;
        for (const [path, then] of read)
          if (
            writes.has(path) &&
            !same(await readIfAny(computer, path), then)
          ) {
            console.error(
              "background review not saved: a file it changed was changed meanwhile",
            );
            return null;
          }
        return (await computer.writeFiles(writes, signal)) ? warnings : null;
      }),
  };
}

/** Whether two reads of a file, null for none, found the same. */
function same(now: Uint8Array | null, then: Uint8Array | null): boolean {
  return now === null || then === null
    ? now === then
    : Buffer.from(now).equals(then);
}
