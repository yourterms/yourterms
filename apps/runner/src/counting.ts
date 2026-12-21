// Counting a request and the limit it is checked against: the rules of "Counting" and "The limit"
// in apps/runner/README.md.
// Before every model call the loop estimates the request with `estimate` and compares it with
// `contextLimit`; the numbers each model brings are its catalogue entry's (catalogue.ts).
import { createHash } from "node:crypto";
import {
  type AgentFeatures,
  MAX_BODY_LENGTH,
  type Model,
  type ReasoningEffort,
} from "@yourterms/protocol";
import type { LanguageModelUsage, ModelMessage } from "ai";
import type { Request } from "./prompt.ts";

/**
 * A model the runner offers, with the numbers counting and the limit work from; its
 * `contextWindow` is the most a request and its reply may hold on our route.
 */
export type ConfiguredModel = Omit<
  Model,
  "contextLimit" | "readsImages" | "retiresOn" | "shown" | "forAgents"
> & {
  /**
   * The window as the model's maker publishes it, where it differs from our route's
   * (`contextWindow`) only by how the provider splits input and reply: the total the meter shows,
   * so a model reads the same on every route. Absent where the two are the same, and where a route
   * serves a genuinely smaller window, which the meter then shows.
   */
  publishedWindow?: number;
  /** The output cap sent as `max_tokens` with every request, in tokens. */
  maxTokens: number;
  /**
   * Characters per token of the model's family: chat text and tool output, which estimates count
   * with, and the densest text measured, which sizes the reserve (`contextLimit`).
   */
  ratios: { chat: number; tool: number; densest: number };
  /**
   * How an image counts on this model's route: ⌈width ÷ patch⌉ × ⌈height ÷ patch⌉ × multiplier
   * tokens, at most `cap`, which is also what an image of unknown size counts; or, on a route that
   * counts every image the same, `fixed` tokens.
   */
  image: { patch: number; multiplier: number; cap: number } | { fixed: number };
  /** Whether the model reads images; `view_image` refuses where it does not. */
  readsImages: boolean;
  /** The day its provider retires it, `YYYY-MM-DD`, once announced (`model/list`'s `retiresOn`). */
  retiresOn?: string;
  /**
   * Whether it starts switched off for the app's model pickers until the member switches it on
   * (`model/setShown`): an aggregator's models, whose list is too long to show whole.
   */
  startsHidden?: boolean;
  /** False where its route refuses an agent's requests (`model/list`'s `forAgents`). */
  forAgents?: false;
  /**
   * False where the model refuses reasoning effort `none`, as its route publishes: OpenAI's model
   * pages for its own API, `reasoning.mandatory` in OpenRouter's model list. Set on those two
   * routes, the ones where a request asks an agent's model for `none` (a title on OpenRouter,
   * `scripts/measure.ts` on OpenAI's). Such a call asks it for `low`, the least each of them takes
   * (`leastEffort` in catalogue.ts).
   */
  reasoningOff?: false;
  /**
   * Behind OpenRouter: the characters its own size check lets through before any provider sees
   * the request, the listed context length × 4 less the output cap × 4 for the reply's room
   * (`characterTrigger`). Absent on routes without such a check.
   */
  characterLimit?: number;
  /**
   * How the route keeps the provider's continuation data: absent where the runner keeps
   * none. Each row carries it, and it says which rewrites delete the row.
   */
  continuation?: ContinuationRule;
};

/**
 * `bound`: data the provider binds to everything before it, as Claude's thinking signatures (and
 * OpenAI's encrypted reasoning) are, so a rewrite deletes what follows the change, and a summary
 * the kept part's too. `unbound`: data bound to nothing before it, as Gemini's thought signatures,
 * which survives a pointer pass, because a call of the current turn without one is refused
 * (measured in a live test).
 */
export type ContinuationRule = "bound" | "unbound";

/**
 * The step allowance S, in characters: the most one step's tool outputs are first sent in, and
 * what sizes the reserve of `contextLimit`.
 */
export function stepAllowance(model: ConfiguredModel): number {
  return Math.min(100_000, (model.contextWindow - model.maxTokens) / 2);
}

/** A saved choice can outlive a provider's support for it. Never silently change that choice. */
export function supportsEffort(
  model: ConfiguredModel,
  effort?: ReasoningEffort,
): boolean {
  return effort === undefined || model.efforts?.includes(effort) === true;
}

/**
 * The output cap assumed by the reserve, and the effort chosen for this call. The SDK maps
 * `reasoning` to Chat Completions' `reasoning_effort` or Anthropic's `output_config.effort`.
 */
export function callSettings(model: ConfiguredModel, effort?: ReasoningEffort) {
  if (!supportsEffort(model, effort))
    throw new Error(`unsupported effort ${effort} for ${model.id}`);
  return { maxOutputTokens: model.maxTokens, reasoning: effort };
}

/**
 * The limit, in tokens: the window, minus the output cap sent with every request, minus the
 * reserve for one step's counting error (`reserve`). Nothing compacts on its own earlier unless
 * its agent sets a lower point (`compactionPoint`).
 */
export function contextLimit(model: ConfiguredModel): number {
  return Math.floor(model.contextWindow - model.maxTokens - reserve(model));
}

/**
 * The tokens at which a chat compacts on its own: the limit, or the agent's `compactAt` when that
 * is lower.
 */
export function compactionPoint(
  model: ConfiguredModel,
  compactAt: number | null,
): number {
  return Math.min(contextLimit(model), compactAt ?? Number.POSITIVE_INFINITY);
}

/**
 * The reserve for one step's counting error: S ÷ d − S ÷ r + 8,000 tokens, where r is the model's
 * tool-output ratio and d its family's densest measured characters per token. A step of S
 * characters of the densest text counts S ÷ d tokens but is estimated at S ÷ r, so this is the
 * most one step's estimate can fall short. It replaces an earlier fixed S ÷ 6, which assumed the
 * densest text at 1.5 characters a token counted at 2.0 (about OpenAI's figures, measured at
 * 1.47): Mistral Small counts a ledger at 1.08 against its 2.0 of then, and one such step passed
 * the window (an OpenRouter run of 30 Nov 2026).
 */
function reserve(model: ConfiguredModel): number {
  const allowance = stepAllowance(model);
  return (
    allowance / model.ratios.densest - allowance / model.ratios.tool + 8_000
  );
}

/**
 * The characters at which a request to a model behind OpenRouter compacts: its character limit
 * less a reserve in characters sized like the token reserve, at OpenRouter's 4 characters a token.
 * Undefined for a route without such a check.
 *
 * Measured, not documented: OpenRouter documents refusing a request whose total exceeds the
 * model's context length, not how it counts. On 30 Nov 2026 every 1M model was refused at about
 * 880,000 real tokens, matching characters ÷ 4 against the listed length. `measure.ts calibrate`
 * checks the rule on each OpenRouter model it calibrates.
 */
export function characterTrigger(model: ConfiguredModel): number | undefined {
  return model.characterLimit === undefined
    ? undefined
    : model.characterLimit - 4 * reserve(model);
}

/** The characters of a request's text and tool definitions, as OpenRouter's check counts them. */
export function charactersOf(request: Request, tools: number): number {
  let characters = tools;
  for (const message of [...request.instructions, ...request.messages])
    for (const piece of pieces(message))
      if (piece.kind !== "image") characters += piece.text.length;
  return characters;
}

/**
 * How full a request is for `model`, where 1 is where it compacts: its estimate against the
 * compaction point (the limit, or the agent's lower `compactAt`), or its characters against the
 * character trigger when that comes first.
 */
export function fullness(
  measured: Measure,
  model: ConfiguredModel,
  compactAt: number | null,
): number {
  const tokens = measured.estimate / compactionPoint(model, compactAt);
  const trigger = characterTrigger(model);
  return trigger === undefined
    ? tokens
    : Math.max(tokens, measured.characters / trigger);
}

/**
 * The provider's count of a chat's latest model call, and what that request held, so the next
 * request's estimate can start from it.
 */
export type Baseline = {
  /** The model that made the call. */
  modelId: string;
  /** Its effort if it needs to summarise the chat for a different model. */
  effort?: ReasoningEffort;
  /** The input tokens the provider reported for it; null when it reported none, never zero. */
  input: number | null;
  /** That request's estimate with the ratios. */
  estimated: number;
  /** How many of its messages it had, and a digest of them with its system messages. */
  messages: number;
  digest: string;
};

/**
 * A request measured once, for its limit check, its log line, the baseline it leaves and the
 * meter: what each needs, so none of them walks the request again.
 */
export type Measure = {
  /** The estimate in tokens, from the baseline when it is usable (`measure`). */
  estimate: number;
  /** The whole request with the ratios. */
  estimated: number;
  /** Its characters as OpenRouter's check counts them, the tool definitions' included. */
  characters: number;
  /** How many messages it has, and a digest of them with its system messages. */
  messages: number;
  digest: string;
};

/**
 * Measures `request` for `model`, with `tools` the characters of the tool definitions sent with
 * it, in one walk. Its estimate is from the baseline when that is usable: the same model made the
 * chat's latest call, the provider reported its input, and the request still starts with what
 * that call sent, unchanged (no pointer pass, summary or rebuilt prefix since). Then it is that
 * count plus what was added, counted with the ratios; otherwise the whole request with the ratios:
 * system text and message text at the chat ratio; tool calls' names and arguments, tool output and
 * the tool definitions at the tool ratio; each image at the model's image count.
 */
export function measure(
  request: Request,
  tools: number,
  model: ConfiguredModel,
  baseline: Baseline | undefined,
): Measure {
  const counts = { chat: 0, tool: tools, images: 0 };
  // The digest covers what is counted only, continuation data included, so a rewrite or a deletion
  // of that data makes it differ; the baseline's part of it is taken on the way.
  const hash = createHash("sha256").update(String(tools));
  const all = [...request.instructions, ...request.messages];
  const prefixEnd =
    baseline === undefined
      ? -1
      : request.instructions.length + baseline.messages;
  let prefix: string | undefined;
  for (const [index, message] of all.entries()) {
    if (index === prefixEnd) prefix = hash.copy().digest("base64");
    hash.update(`\0${message.role}`);
    for (const piece of pieces(message)) {
      if (piece.kind === "image") {
        counts.images += imageTokens(piece.data, model.image);
        hash.update(`\0image\0`);
      } else {
        counts[piece.kind] += piece.text.length;
        hash.update(`\0${piece.kind}\0${piece.text}`);
      }
    }
  }
  const digest = hash.digest("base64");
  if (prefixEnd === all.length) prefix = digest;
  const estimated = tokensOf(counts, model);
  const usable =
    baseline !== undefined &&
    baseline.modelId === model.id &&
    baseline.input !== null &&
    prefix === baseline.digest;
  return {
    estimate: usable
      ? (baseline.input as number) + Math.max(0, estimated - baseline.estimated)
      : estimated,
    estimated,
    characters: counts.chat + counts.tool,
    messages: request.messages.length,
    digest,
  };
}

/** The estimate of `request` for `model`, in tokens (`measure`). */
export function estimate(
  request: Request,
  tools: number,
  model: ConfiguredModel,
  baseline: Baseline | undefined,
): number {
  return measure(request, tools, model, baseline).estimate;
}

/** What the store keeps of a chat's counting. */
export type Usage = {
  /** The chat's latest model call; null until its first. */
  baseline: Baseline | null;
  /** The last successful call's turn, absent after a summary and in older counts. */
  turnId?: string;
  /** The characters of the tool definitions that call sent, for counting without a call. */
  tools: number;
  /** The controls that selected those tools. Older calls used all of them. */
  features?: AgentFeatures;
  /** When the chat's latest model call succeeded, or null when not known. */
  calledAt: number | null;
  /**
   * Set once the pause after that call was handled: its summary in the background ended without
   * being aborted, or the chat was not worth one. The next call's usage has none.
   */
  pauseSettled?: true;
};

/** The baseline a model call leaves: its request as measured, and the provider's input count. */
export function baselineOf(
  measured: Measure,
  model: ConfiguredModel,
  input: number | undefined,
  effort?: ReasoningEffort,
): Baseline {
  return {
    modelId: model.id,
    effort,
    input: input ?? null,
    estimated: measured.estimated,
    messages: measured.messages,
    digest: measured.digest,
  };
}

/** Characters as tokens at `ratio` characters per token, rounded up. */
export function tokensAt(characters: number, ratio: number): number {
  return Math.ceil(characters / ratio);
}

/**
 * What messages hold, as counting sees it: characters of chat text (system and message text) and
 * of tool text (tool calls' names and arguments, tool output), and their images' tokens.
 */
export type Counts = { chat: number; tool: number; images: number };

/** What `messages` hold for counting, each image at `model`'s image count. */
export function countsOf(
  messages: ModelMessage[],
  model: ConfiguredModel,
): Counts {
  const counts = { chat: 0, tool: 0, images: 0 };
  for (const message of messages)
    for (const piece of pieces(message)) {
      if (piece.kind === "image")
        counts.images += imageTokens(piece.data, model.image);
      else counts[piece.kind] += piece.text.length;
    }
  return counts;
}

/** `counts` in tokens: chat text at the chat ratio and tool text at the tool ratio, rounded up. */
export function tokensOf(counts: Counts, model: ConfiguredModel): number {
  return (
    tokensAt(counts.chat, model.ratios.chat) +
    tokensAt(counts.tool, model.ratios.tool) +
    counts.images
  );
}

/** The most one image counts under `rule`. */
export function imageCap(rule: ConfiguredModel["image"]): number {
  return "fixed" in rule ? rule.fixed : rule.cap;
}

/** An image's count under `rule`, from the size its header gives. */
function imageTokens(data: unknown, rule: ConfiguredModel["image"]): number {
  if ("fixed" in rule) return rule.fixed;
  const size = imageSize(data);
  if (size === null) return rule.cap;
  const patches =
    Math.ceil(size.width / rule.patch) * Math.ceil(size.height / rule.patch);
  return Math.min(rule.cap, Math.ceil(patches * rule.multiplier));
}

type Size = { width: number; height: number };

/**
 * The pixel size of a PNG, GIF, WebP or JPEG, the types `view_image` takes, given as bytes or as
 * base64; null for another type or a header it cannot read.
 */
export function imageSize(data: unknown): Size | null {
  const head = headOf(data);
  if (head === null || head.length < 30) return null;
  const ascii = (at: number, text: string) =>
    head.toString("latin1", at, at + text.length) === text;
  if (ascii(1, "PNG"))
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  if (ascii(0, "GIF"))
    return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return webpSize(head, ascii);
  if (head[0] === 0xff && head[1] === 0xd8) return jpegSize(head);
  return null;
}

/** Enough of the file for any of these headers, a JPEG's after its metadata included. */
function headOf(data: unknown): Buffer | null {
  if (typeof data === "string")
    return Buffer.from(data.slice(0, 350_000), "base64");
  if (data instanceof Uint8Array)
    return Buffer.from(
      data.buffer,
      data.byteOffset,
      Math.min(data.length, 262_144),
    );
  return null;
}

/** A WebP's size, in each of its three formats: lossy, lossless and extended. */
function webpSize(
  head: Buffer,
  ascii: (at: number, text: string) => boolean,
): Size | null {
  if (ascii(12, "VP8 "))
    return {
      width: head.readUInt16LE(26) & 0x3fff,
      height: head.readUInt16LE(28) & 0x3fff,
    };
  if (ascii(12, "VP8L")) {
    const bits = head.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (ascii(12, "VP8X"))
    return {
      width: head.readUIntLE(24, 3) + 1,
      height: head.readUIntLE(27, 3) + 1,
    };
  return null;
}

/** A JPEG's size: its segments from the start until a start-of-frame marker, which holds it. */
function jpegSize(head: Buffer): Size | null {
  const frames = [
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
    0xcf,
  ];
  let at = 2;
  while (at + 9 <= head.length && head[at] === 0xff) {
    if (frames.includes(head[at + 1] as number))
      return {
        width: head.readUInt16BE(at + 7),
        height: head.readUInt16BE(at + 5),
      };
    at += 2 + head.readUInt16BE(at + 2);
  }
  return null;
}

type Piece =
  | { kind: "chat"; text: string }
  | { kind: "tool"; text: string }
  | { kind: "image"; data: unknown };

/**
 * What of a message is counted, by kind. User text longer than `MAX_BODY_LENGTH`, a member's long
 * message, counts as tool text: it can be as dense as a tool output, as the reserve assumes,
 * where the chat ratio would count it short. A checkpoint that long counts so too, which errs on
 * the safe side. Reasoning sent back counts as chat text, and the continuation data sent with a
 * part or a message (its signatures, as JSON) as tool text, because it is as dense: a Gemini
 * signature is about 150 tokens (measured in a live test).
 */
function pieces(message: ModelMessage): Piece[] {
  const text = (value: string): Piece => ({
    kind:
      message.role === "user" && value.length > MAX_BODY_LENGTH
        ? "tool"
        : "chat",
    text: value,
  });
  const options = (value: object | undefined): Piece[] =>
    value === undefined ? [] : [{ kind: "tool", text: JSON.stringify(value) }];
  if (typeof message.content === "string") return [text(message.content)];
  return [
    ...options(message.providerOptions),
    ...message.content.flatMap((part): Piece[] => {
      if (part.type === "text") return [text(part.text)];
      if (part.type === "image") return [{ kind: "image", data: part.image }];
      if (part.type === "file" && part.mediaType.startsWith("image/"))
        return [{ kind: "image", data: part.data }];
      if (part.type === "reasoning")
        return [text(part.text), ...options(part.providerOptions)];
      if (part.type === "tool-call")
        return [
          { kind: "tool", text: part.toolName + JSON.stringify(part.input) },
          ...options(part.providerOptions),
        ];
      if (part.type === "tool-result") return outputPieces(part.output);
      return [];
    }),
  ];
}

type ToolOutput = Extract<
  Exclude<ModelMessage["content"], string>[number],
  { type: "tool-result" }
>["output"];

function outputPieces(output: ToolOutput): Piece[] {
  if (output.type === "text" || output.type === "error-text")
    return [{ kind: "tool", text: output.value }];
  if (output.type === "content")
    return output.value.map((item) =>
      item.type === "text"
        ? { kind: "tool", text: item.text }
        : { kind: "image", data: "data" in item ? item.data : null },
    );
  return [{ kind: "tool", text: JSON.stringify(output) }];
}

/**
 * Logs one line for a model call the runner made: the chat, the kind of call, the model, the
 * runner's estimate of the request and what the provider reported (its input count includes the
 * cached input and the cache writes, which it also gives apart), so the ratios and the reserve
 * can be checked against real chats. No content of the chat goes into it.
 */
export function logCall(call: {
  chatId: string;
  kind: "turn" | "summary" | "review";
  modelId: string;
  estimate: number;
  usage: LanguageModelUsage | undefined;
}): void {
  const reported = (count: number | undefined) => count ?? "unavailable";
  const { usage } = call;
  console.error(
    `model call: chat ${call.chatId}, ${call.kind}, model ${call.modelId}, estimate ${call.estimate}, input ${reported(usage?.inputTokens)}, cached input ${reported(usage?.inputTokenDetails?.cacheReadTokens)}, cache writes ${reported(usage?.inputTokenDetails?.cacheWriteTokens)}, output ${reported(usage?.outputTokens)}`,
  );
}
