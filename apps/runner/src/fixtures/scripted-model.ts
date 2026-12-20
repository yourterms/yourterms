// A model the test scripts by hand, built on the AI SDK's mock model: each call waits for the test
// to send its reasoning, text and tool calls and finish it, so a test can act mid-reply. Its
// stream ends the way a real provider's does: with a finish part (also one for a reply cut off at
// the output limit, or one that asks for tool calls), or with an error when the call is aborted.
import type { ProviderMetadata } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { ConfiguredModel } from "../counting.ts";
import type { Models } from "../runner.ts";

/**
 * A model entry for a test's runner, with a 2,000-token output cap unless given, characters ÷ 4
 * for every kind of text so a test's sizes are easy to work out, and 1,000 tokens an image.
 */
export function testModel(
  id: string,
  displayName: string,
  contextWindow: number,
  maxTokens = 2_000,
): ConfiguredModel {
  return {
    id,
    displayName,
    provider: { id: "test", name: "Test" },
    contextWindow,
    maxTokens,
    // Dense enough that the reserve is a sixth of S, as the tests' windows were worked out with.
    ratios: { chat: 4, tool: 4, densest: 2.4 },
    image: { patch: 1, multiplier: 1, cap: 1_000 },
    readsImages: true,
  };
}

/**
 * A runner's models when every call goes to `model`: those of `list`, the first the default, or one
 * scripted model of 400,000 tokens.
 */
export function scriptedModels(
  model: MockLanguageModelV4,
  list = [testModel("scripted", "Scripted", 400_000)],
): Models {
  return {
    list,
    defaultModelId: list[0]?.id ?? "scripted",
    ready: true,
    providers: [],
    checkKey: async () => "accepted",
    languageModel: () => model,
  };
}

type StreamOptions = Parameters<MockLanguageModelV4["doStream"]>[0];
type StreamPart =
  Awaited<
    ReturnType<MockLanguageModelV4["doStream"]>
  >["stream"] extends ReadableStream<infer P>
    ? P
    : never;

export type ScriptedCall = {
  /** The request the runner sent. */
  prompt: StreamOptions["prompt"];
  /** The names of the tools the request offered. */
  tools: string[];
  /** Each offered tool's description and input schema, as the model reads them, by name. */
  definitions: Record<string, { description?: string; inputSchema: unknown }>;
  /** The output cap the request set, if any. */
  maxOutputTokens: number | undefined;
  /** The effort requested for this call. */
  effort: StreamOptions["reasoning"];
  text: (delta: string) => void;
  /**
   * Streams reasoning; with `metadata`, as a provider's signature, it ends the reasoning block
   * there, the end carrying it, as a provider ends a thinking block with its signature.
   */
  reasoning: (delta: string, metadata?: ProviderMetadata) => void;
  /** Asks for a call of the tool with this input; finish the call with `tool-calls` after. */
  toolCall: (toolName: string, input: Record<string, unknown>) => void;
  /**
   * Ends the reply as finished, as cut off at the model's output limit (`length`) or by the
   * provider's content filter (`content-filter`), or as asking for the tool calls it made
   * (`tool-calls`), with the usage the provider reports: none unless given, as from a provider
   * that reports no usage.
   */
  finish: (
    reason?: "stop" | "length" | "content-filter" | "tool-calls",
    usage?: { input: number; output: number },
    /** Keeps the stream open after the finish, as a proxy may, until `close`. */
    options?: { open?: boolean },
  ) => void;
  /** Closes a stream that `finish` left open. */
  close: () => void;
  /** Sends an error part in the stream, as a provider sends an error event mid-stream. */
  errorPart: (error: unknown) => void;
  /** Whether the runner aborted this call. */
  aborted: () => boolean;
  /** How many of the parts sent so far the runner has not read yet. */
  unread: () => number;
  /** Ends the reply with an error: a provider's stream that breaks off, or `error`. */
  fail: (error?: unknown) => void;
  /**
   * Refuses the call before its stream starts, as a provider's HTTP error does, which the AI SDK
   * retries when it is retryable. Only before anything else is sent.
   */
  refuse: (error: unknown) => void;
};

/** The opening words of the title prompt (prompts/title.en.md), which mark a title call. */
export const TITLE_PROMPT = "You name threads";

/** Whether a call is a thread's title call, which `nextCall` never gives. */
export const isTitleCall = (call: { prompt: StreamOptions["prompt"] }) =>
  JSON.stringify(call.prompt).includes(TITLE_PROMPT);

/** A part of a request's message as text: a tool call is `call <name>`, a result its text. */
function partText(
  part: Exclude<StreamOptions["prompt"][number]["content"], string>[number],
) {
  if (part.type === "text") return part.text;
  if (part.type === "tool-call") return `call ${part.toolName}`;
  if (part.type === "tool-result" && part.output.type === "text")
    return part.output.value;
  return part.type;
}

/** Each message of a request as its role and text. */
export function messages(call: {
  prompt: StreamOptions["prompt"];
}): [string, string][] {
  return call.prompt.map((message) => [
    message.role,
    typeof message.content === "string"
      ? message.content
      : message.content.map(partText).join(" | "),
  ]);
}

/**
 * A scripted model, whose calls `nextCall` gives in order. A thread's title call is answered
 * instead with the next of `titles`, once it settles, or with no text when none is left, so the
 * thread keeps its placeholder; one that rejects fails the call, and an abort ends it meanwhile.
 */
export function scriptedModel(): {
  model: MockLanguageModelV4;
  nextCall: () => Promise<ScriptedCall>;
  titles: (string | Promise<string>)[];
} {
  const calls: ScriptedCall[] = [];
  const waiting: ((call: ScriptedCall) => void)[] = [];
  const titles: (string | Promise<string>)[] = [];
  const model = new MockLanguageModelV4({
    doStream: async ({
      prompt,
      tools,
      abortSignal,
      maxOutputTokens,
      reasoning,
    }) => {
      if (isTitleCall({ prompt })) {
        // Aborted as a provider's call is, while its reply is still to come.
        const aborted = new Promise<never>((_, reject) =>
          abortSignal?.addEventListener("abort", () =>
            reject(abortSignal.reason),
          ),
        );
        const text = await Promise.race([titles.shift() ?? "", aborted]);
        return {
          stream: new ReadableStream<StreamPart>({
            start: (controller) => {
              controller.enqueue({ type: "stream-start", warnings: [] });
              if (text !== "") {
                controller.enqueue({ type: "text-start", id: "text" });
                controller.enqueue({
                  type: "text-delta",
                  id: "text",
                  delta: text,
                });
                controller.enqueue({ type: "text-end", id: "text" });
              }
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: {
                    total: undefined,
                    noCache: undefined,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: {
                    total: undefined,
                    text: undefined,
                    reasoning: undefined,
                  },
                },
              });
              controller.close();
            },
          }),
        };
      }
      let controller!: ReadableStreamDefaultController<StreamPart>;
      const stream = new ReadableStream<StreamPart>({
        start: (c) => (controller = c),
      });
      // The call is answered, or refused, once the test sends its first part.
      const answered = Promise.withResolvers<void>();
      abortSignal?.addEventListener("abort", () => {
        controller.error(abortSignal.reason);
        answered.reject(abortSignal.reason);
      });
      controller.enqueue({ type: "stream-start", warnings: [] });
      // Each kind of content is one block, opened at its first piece, as providers stream them.
      const open = new Set<"text" | "reasoning">();
      let toolCalls = 0;
      const delta = (kind: "text" | "reasoning", text: string) => {
        answered.resolve();
        if (!open.has(kind)) {
          open.add(kind);
          controller.enqueue({ type: `${kind}-start`, id: kind });
        }
        controller.enqueue({ type: `${kind}-delta`, id: kind, delta: text });
      };
      const call: ScriptedCall = {
        prompt,
        tools: (tools ?? []).map((tool) => tool.name),
        definitions: Object.fromEntries(
          (tools ?? []).map((tool) => [
            tool.name,
            {
              ...("description" in tool && { description: tool.description }),
              inputSchema: "inputSchema" in tool ? tool.inputSchema : undefined,
            },
          ]),
        ),
        maxOutputTokens,
        effort: reasoning,
        text: (text) => delta("text", text),
        reasoning: (text, metadata) => {
          delta("reasoning", text);
          if (metadata === undefined) return;
          open.delete("reasoning");
          controller.enqueue({
            type: "reasoning-end",
            id: "reasoning",
            providerMetadata: metadata,
          });
        },
        toolCall: (toolName, input) => {
          answered.resolve();
          controller.enqueue({
            type: "tool-call",
            // Some providers number calls per reply, so an ID comes back in later replies.
            toolCallId: `call_${toolCalls++}`,
            toolName,
            input: JSON.stringify(input),
          });
        },
        finish: (reason = "stop", usage, options) => {
          answered.resolve();
          for (const kind of open)
            controller.enqueue({ type: `${kind}-end`, id: kind });
          controller.enqueue({
            type: "finish",
            // As OpenAI-compatible providers report it: `finish_reason` "stop", "length",
            // "content_filter" or "tool_calls".
            finishReason: {
              unified: reason,
              raw: reason.replace("-", "_"),
            },
            usage: {
              inputTokens: {
                total: usage?.input,
                noCache: usage?.input,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: {
                total: usage?.output,
                text: usage?.output,
                reasoning: undefined,
              },
            },
          });
          if (options?.open !== true) controller.close();
        },
        close: () => controller.close(),
        errorPart: (error) => {
          answered.resolve();
          controller.enqueue({ type: "error", error });
        },
        aborted: () => abortSignal?.aborted === true,
        // The stream holds one part before it counts as full, the default.
        unread: () => 1 - (controller.desiredSize ?? 1),
        fail: (error = new Error("The stream broke off.")) => {
          answered.resolve();
          controller.error(error);
        },
        refuse: (error) => answered.reject(error),
      };
      const waiter = waiting.shift();
      if (waiter === undefined) calls.push(call);
      else waiter(call);
      await answered.promise;
      return { stream };
    },
  });
  const nextCall = () => {
    const call = calls.shift();
    return call === undefined
      ? new Promise<ScriptedCall>((resolve) => waiting.push(resolve))
      : Promise.resolve(call);
  };
  return { model, nextCall, titles };
}
