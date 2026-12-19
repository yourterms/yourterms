// What every model call the runner makes shares, a turn's, a summary's and a background review's:
// its time limit and retries (as Claude Code's), and how its failure is read, for the log and
// the turn's error, never the provider's text.
import {
  APICallError,
  type LanguageModel,
  type LanguageModelMiddleware,
  wrapLanguageModel,
} from "ai";
import type { Clock } from "./runner.ts";

/**
 * The most a model call may go without sending anything, its answer's start included: 5 minutes,
 * as Claude Code's watchdog, generous because a model may think for minutes before its first word.
 */
export const STALL_MS = 5 * 60 * 1000;
/** The retries of a transient failure before the call fails: 10, as Claude Code's. */
export const RETRIES = 10;
/** The wait before the first retry, doubling with each, up to `MOST_WAIT_MS`: Claude Code's. */
const FIRST_WAIT_MS = 500;
const MOST_WAIT_MS = 32_000;

/**
 * A request that may hold a message the member deleted since it was built, refused before it
 * goes on the wire, so its caller builds it again from what is stored.
 */
export class StaleRequest extends Error {
  override name = "StaleRequest";
  constructor() {
    super("A message in the request was deleted since it was built.");
  }
}

/** A model call that sent nothing for `STALL_MS`, so it was aborted. */
export class Stalled extends Error {
  override name = "Stalled";
  constructor() {
    super("The model provider sent nothing for 5 minutes.");
  }
}

type Model = Exclude<LanguageModel, string>;
type StreamResult = Awaited<
  ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>
>;
type Part = StreamResult["stream"] extends ReadableStream<infer P> ? P : never;
type Call = Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0];

/**
 * `model` with a time limit and retries, as Claude Code's (`apps/runner/README.md`, "The loop").
 * The SDK has a time limit of its own (`timeout.chunkMs`), but it ends the whole run instead of
 * retrying, and its backoff starts at 2 s with no cap.
 *
 * - A call that sends nothing for `STALL_MS` is aborted; the limit ends at the answer's `finish`.
 * - Until the answer's first real output (text, reasoning or a tool call, not an empty block
 *   marker), a transient failure is asked again up to `retries` times: a stall, at most once, or an
 *   HTTP error the provider marks retryable (408, 409, 429, 5xx, or no connection). The wait is
 *   0.5 s doubling to at most 32 s, or what the provider asks for (`retry-after`, in seconds or as a
 *   date) when that is at most a minute.
 * - After real output nothing is asked again, because what streamed is not taken back. When the
 *   answer had finished a tool call, the call ends there as if it had asked for its tool calls, so
 *   they run once and the turn goes on from their results; otherwise the failure ends the call.
 */
export function patient(
  model: Model,
  {
    retries,
    clock,
    fresh,
  }: {
    retries: number;
    clock: Pick<Clock, "now" | "setTimeout">;
    /** Whether the request still holds no message deleted since it was built; asked before each attempt. */
    fresh?: () => boolean;
  },
): Model {
  return wrapLanguageModel({
    model,
    middleware: {
      wrapStream: async ({ params, model }) => {
        let stalls = 0;
        for (let attempt = 0; ; attempt++) {
          try {
            return await attemptOf(model, params, clock.setTimeout, fresh);
          } catch (error) {
            if (error instanceof Stalled) stalls++;
            if (
              params.abortSignal?.aborted ||
              attempt >= retries ||
              !transient(error) ||
              stalls > 1
            )
              throw error;
            await pause(
              waitOf(error, attempt, clock.now()),
              clock.setTimeout,
              params.abortSignal,
            );
          }
        }
      },
    },
  });
}

/** Whether a part is the answer's real output, after which a failure is not asked again. */
function isOutput(part: Part): boolean {
  switch (part.type) {
    case "stream-start":
    case "response-metadata":
    case "raw":
    case "text-start":
    case "text-end":
    case "reasoning-start":
    case "reasoning-end":
      return false;
    case "text-delta":
    case "reasoning-delta":
      return part.delta !== "";
    default:
      return true;
  }
}

/** A step's end as the SDK reads it from a provider: asking for its tool calls, usage unknown. */
const TOOL_CALLS_END: Part = {
  type: "finish",
  finishReason: { unified: "tool-calls", raw: undefined },
  usage: {
    inputTokens: {
      total: undefined,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  },
};

/**
 * Whether `part` is the finish `patient` gives a call that broke off after a tool call, which the
 * provider never finished.
 */
export function brokeOff(part: Part): boolean {
  return part === TOOL_CALLS_END;
}

/**
 * One request of a call, with its own abort for a stall. Resolves at the answer's first real
 * output, the parts before it held back, so a failure until then can be retried; rejects with the
 * failure, its request aborted so nothing of it goes on during the wait.
 */
async function attemptOf(
  model: Call["model"],
  params: Call["params"],
  setTimeout: Clock["setTimeout"],
  fresh: (() => boolean) | undefined,
): Promise<StreamResult> {
  // Not transient, so it is not asked again: the caller builds the request again.
  if (fresh?.() === false) throw new StaleRequest();
  const attempt = new AbortController();
  let stalled = false;
  let stop = () => {};
  /** Starts the stall's time limit again, or ends it at the answer's `finish`. */
  const seen = (part?: Part) => {
    stop();
    stop =
      part?.type === "finish"
        ? () => {}
        : setTimeout(() => {
            stalled = true;
            attempt.abort();
          }, STALL_MS);
  };
  seen();
  const held: Part[] = [];
  let result: StreamResult;
  let reader: ReadableStreamDefaultReader<Part>;
  try {
    result = await model.doStream({
      ...params,
      abortSignal:
        params.abortSignal === undefined
          ? attempt.signal
          : AbortSignal.any([params.abortSignal, attempt.signal]),
    });
    reader = result.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen(value);
      if (value.type === "error" && transient(value.error)) throw value.error;
      held.push(value);
      if (isOutput(value)) break;
    }
  } catch (error) {
    stop();
    attempt.abort();
    throw stalled ? new Stalled() : error;
  }
  /** Whether the answer finished a tool call, so a failure after it ends the call there. */
  let called = held.some((part) => part.type === "tool-call");
  const brokeOff = (
    controller: ReadableStreamDefaultController<Part>,
    failure: unknown,
  ) => {
    stop();
    attempt.abort();
    console.error(
      `model call broke off after a tool call: ${failureOf(failure)}; the turn goes on from its results`,
    );
    controller.enqueue(TOOL_CALLS_END);
    controller.close();
  };
  /** A failure after real output: the call ends there, or as if it asked for its tool calls. */
  const failed = (
    controller: ReadableStreamDefaultController<Part>,
    error: unknown,
  ) => {
    if (called) return brokeOff(controller, stalled ? new Stalled() : error);
    stop();
    if (!stalled) return controller.error(error);
    controller.enqueue({ type: "error", error: new Stalled() });
    controller.close();
  };
  const stream = new ReadableStream<Part>({
    start: (controller) => {
      for (const part of held) controller.enqueue(part);
    },
    pull: async (controller) => {
      try {
        const { done, value } = await reader.read();
        if (done) {
          stop();
          controller.close();
          return;
        }
        seen(value);
        if (value.type === "error" && called)
          return brokeOff(controller, value.error);
        if (value.type === "tool-call") called = true;
        controller.enqueue(value);
      } catch (error) {
        failed(controller, error);
      }
    },
    cancel: (reason) => {
      stop();
      return reader.cancel(reason);
    },
  });
  return { ...result, stream };
}

function transient(error: unknown): boolean {
  return (
    error instanceof Stalled ||
    (APICallError.isInstance(error) &&
      error.isRetryable &&
      !refusedForCredit(error))
  );
}

/** Whether `error` is a provider's refusal for want of credit (`outOfCredit`). */
export function refusedForCredit(error: unknown): boolean {
  return APICallError.isInstance(error) && outOfCredit(error);
}

/**
 * Whether the provider refused for want of credit on its account: Anthropic's 402, or a 429 whose
 * body's own error code (`error.code`, OpenAI's) says the balance or quota ran out, which no wait
 * cures, so neither a call nor a summary's attempt is asked again, and it is worded as such, not as
 * rate limiting. A code anywhere else in the body, or in a message, decides nothing.
 */
export function outOfCredit(error: APICallError): boolean {
  if (error.statusCode === 402) return true;
  if (error.statusCode !== 429) return false;
  const code = errorCode(error.responseBody);
  return code === "credit_balance_exhausted" || code === "insufficient_quota";
}

/**
 * Whether the provider's answer says it does not accept the key: 401 or 403, as OpenRouter,
 * Anthropic, OpenAI and Mistral answer a wrong key, or a 400 whose own error message names the API
 * key, as Google's Gemini API answers one, on its model list and on a call alike ("Please pass a
 * valid API key", INVALID_ARGUMENT, asked on 19 Dec 2026). Google's troubleshooting page counts 400
 * among the answers to an invalid key: "Do not retry on client errors (like 400, 402, or 403) as
 * they indicate issues like invalid API keys" (https://ai.google.dev/gemini-api/docs/troubleshooting).
 * Any other 400 is a request the provider could not take, not a refused key.
 */
export function keyRefused(
  status: number | undefined,
  body: string | undefined,
): boolean {
  if (status === 401 || status === 403) return true;
  return status === 400 && /\bAPI key\b/i.test(errorMessage(body));
}

/** The `error.message` of a JSON error body, which Google's calls wrap in an array; "" for any other body. */
function errorMessage(body: string | undefined): string {
  try {
    const parsed = JSON.parse(body ?? "");
    const message = (Array.isArray(parsed) ? parsed[0] : parsed)?.error
      ?.message;
    return typeof message === "string" ? message : "";
  } catch {
    return "";
  }
}

/** The `error.code` of a provider's JSON error body; undefined for any other body. */
function errorCode(body: string | undefined): unknown {
  try {
    return JSON.parse(body ?? "")?.error?.code;
  } catch {
    return undefined;
  }
}

/**
 * The wait before retry `attempt` + 1: the provider's when it asks for at most a minute, as
 * milliseconds, seconds or an HTTP date (`now` the runner's time).
 */
function waitOf(error: unknown, attempt: number, now: number): number {
  const headers = APICallError.isInstance(error)
    ? error.responseHeaders
    : undefined;
  const after = headers?.["retry-after"];
  const asked =
    headers?.["retry-after-ms"] !== undefined
      ? Number(headers["retry-after-ms"])
      : after === undefined
        ? Number.NaN
        : Number.isNaN(Number(after))
          ? Date.parse(after) - now
          : Number(after) * 1000;
  return asked >= 0 && asked <= 60_000
    ? asked
    : Math.min(FIRST_WAIT_MS * 2 ** attempt, MOST_WAIT_MS);
}

/** Waits `ms` on the runner's clock; rejects when `signal` aborts first. */
function pause(
  ms: number,
  setTimeout: Clock["setTimeout"],
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cancel();
      reject(signal?.reason);
    };
    const cancel = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * A failed model call's error class and HTTP status, for one log line. `patient` throws the last
 * attempt's error as the provider gave it, and the SDK's own retries are off, so nothing wraps it.
 */
export function failureOf(error: unknown): string {
  const status = APICallError.isInstance(error) ? error.statusCode : undefined;
  return `${error instanceof Error ? error.name : typeof error}, HTTP status ${status ?? "none"}`;
}
