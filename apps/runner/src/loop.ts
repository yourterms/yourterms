// The agent loop: one turn of a thread, from the user's message to the recorded reply.
//
// The AI SDK's multi-step loop runs the turn: a reply can ask for tool calls, the SDK runs them through `hostTools` and
// calls the model again with their results, until a reply asks for none or the step limit. The
// loop records every part as it streams: text into `agentMessage` items, reasoning into
// `reasoning` items, each call into a `toolCall` item, a shared file into a `sharedFile` item. A
// call that asks the user opens a card, a `request` item, instead (requests.ts), returns at once
// and the turn goes on. Before each model call the turn claims the deliveries
// that came since (an answer, a closed card), which go in after the calls before it.
//
// Before every model call the loop estimates the request (counting.ts); at the model's limit, and
// at a turn's first call after an hour without a model call, it runs the pointer pass, and
// at the limit a summary when the chat is still above half of it (compaction.ts). A provider's "too
// long" runs recovery, then the model loop again from what is stored. A Compact turn runs the pass
// and a summary and nothing else.
//
// Every model call of a turn sends the chat as the store holds it, with what the turn's model
// returned for continuing it: each part's continuation data, captured as it streams
// (continuation.ts), is kept with a tool call's start and a text's or reasoning's completion; the rewrites
// delete what they invalidate (compaction.ts). A chat's first call on another model deletes what
// earlier models returned; a provider that refuses the data as altered gets the request again
// without any, once (`refusedContinuation`).
import { createHash, randomUUID } from "node:crypto";
import {
  type AgentFeatures,
  type AgentFile,
  bodyPreview,
  type Item,
  MAX_BODY_LENGTH,
  MAX_TARGET_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_TOOL_ID,
  type ReasoningEffort,
  type RequestItem,
  type Thread,
  type Turn,
  type TurnError,
} from "@yourterms/protocol";
import {
  APICallError,
  asSchema,
  type FinishReason,
  InvalidToolInputError,
  isStepCount,
  type LanguageModelMiddleware,
  type LanguageModelUsage,
  NoSuchToolError,
  type ProviderMetadata,
  type SystemModelMessage,
  streamText,
  type TextStreamPart,
  type ToolSet,
  TypeValidationError,
  wrapLanguageModel,
} from "ai";
import * as z from "zod";
import { CALL_TOOL, type Catalogue, resolveCall, titleOf } from "./bridge.ts";
import {
  contextOf,
  IDLE_MS,
  isOverflow,
  KEEP_NEWEST,
  pointerPass,
  type Rebuilt,
  type SummaryOutcome,
  type SummaryRun,
  summarise,
  summarizerOf,
} from "./compaction.ts";
import type { Computer } from "./computer-types.ts";
import { continuationCapture, isRecord } from "./continuation.ts";
import {
  baselineOf,
  type ConfiguredModel,
  callSettings,
  estimate,
  fullness,
  logCall,
  type Measure,
  measure,
  stepAllowance,
  tokensOf,
} from "./counting.ts";
import {
  applySteers,
  charactersOf,
  messageFiles,
  returnFollowUps,
  steersOf,
} from "./follow-ups.ts";
import { recordInstall, withHistory } from "./learning.ts";
import {
  brokeOff,
  failureOf,
  type Inspect,
  outOfCredit,
  patient,
  RETRIES,
  StaleRequest,
  Stalled,
} from "./model-call.ts";
import { cut, ends, OUTPUT_KEPT } from "./output.ts";
import {
  type ChatRequest,
  FAILED_RUN,
  isSilentReply,
  NO_TOOL_RESULT,
  outputForModel,
  outputPointer,
  type Request,
  SILENT_REPLY,
} from "./prompt.ts";
import { errorText } from "./request-error.ts";
import { claimDeliveries, openCard, receipt, settleCard } from "./requests.ts";
import type { Clock, Models } from "./runner.ts";
import { skillRead } from "./skills.ts";
import { withUse } from "./state.ts";
import {
  type Continuation,
  lastMessage,
  type Shown,
  type Store,
  type ToolResult,
  withReplier,
} from "./store.ts";
import { exclusive, type TurnTasks } from "./tasks.ts";
import {
  type Change,
  type Chats,
  type Execute,
  failed,
  type HostTool,
  MAX_PAGE,
  type RoutineTools,
  type Runnable,
  routineTools,
  sdkTools,
  type ToolCall,
  type ToolOutcome,
} from "./tools.ts";

/**
 * The reason a deliberate shutdown aborts running work with (SIGTERM, SIGINT, `close()`): a turn it
 * stops keeps what streamed but ends as a lost process's does, `interrupted` with `process_lost`,
 * and a running tool call `interrupted`, since no member stopped them.
 */
export const SHUTDOWN = new Error("The runner is stopping.");

/**
 * The reason the scheduler aborts a routine's run at its hour with (routines.ts): its turn ends
 * `interrupted` with `time_limit`, and a running tool call `interrupted`, since no member stopped
 * them.
 */
export const RUN_TIME_LIMIT = new Error("The run reached its hour.");

/**
 * How a turn its signal aborted ends: as Stop ends it, after a shutdown as a lost process, or at a
 * run's hour.
 */
function interruption(signal: AbortSignal): TurnEnding {
  return {
    status: "interrupted",
    reason:
      signal.reason === SHUTDOWN
        ? "process_lost"
        : signal.reason === RUN_TIME_LIMIT
          ? "time_limit"
          : "user_cancelled",
  };
}

type TurnEnding =
  | {
      status: "completed";
      incomplete?: { reason: "output_limit" | "step_limit" };
      silent?: true;
      reacted?: true;
      quiet?: true;
      runFailed?: true;
    }
  | { status: "failed"; error: TurnError }
  | {
      status: "interrupted";
      reason: "user_cancelled" | "process_lost" | "time_limit";
    };

type TurnRun = {
  store: Store;
  threadId: string;
  turnId: string;
  /** The turn's model. */
  modelId: string;
  effort?: ReasoningEffort;
  /** The runner's models, with their budgets. */
  models: Models;
  /** The agent's `compactAt` as it is now, read before each model call. */
  compactAt: () => number | null;
  /**
   * The chat's request as stored, its newest compaction applied (chat-request.ts); with a model's ID,
   * with what that model returned for continuing the chat, which only the turn's calls send.
   */
  request: (model?: string) => ChatRequest;
  /** The start of the prompt rebuilt from current sources, for a summary. */
  rebuildPrefix: () => Promise<Rebuilt>;
  /** The texts a summary request and its checkpoint are made of. */
  prompts: SummaryRun["prompts"];
  /** A checkpoint's block on what was live, for the model that reads it (state.ts). */
  state: (model: ConfiguredModel) => Promise<string>;
  /** The files to copy into the agent's computer before the model runs: those sent with the turn. */
  files: AgentFile[];
  /** A Compact turn (`thread/compact`): the pointer pass and a summary, and no reply. */
  compact: boolean;
  /** Only a run's own turn reads the marks at the start of its reply. */
  routineRun: boolean;
  /**
   * The key the provider's cache is reached by (`prompt_cache_key`): the chat's ID, which a
   * thread on one of its messages shares, so the fork's first request finds the chat's cache.
   */
  cacheKey: string;
  /**
   * For a fork that has made no model call yet: the request it inherits, the chat's at its
   * message, for `model`. Its first call runs the pointer pass when that alone is at or above half
   * the limit. Only a smaller model that still cannot fit it needs a summary.
   */
  inherited?: (model: string) => ChatRequest;
  /** Aborted by Stop. */
  signal: AbortSignal;
  now: () => number;
  /** The runner's timers, for a model call's time limit and the waits between its retries. */
  setTimeout: Clock["setTimeout"];
  /** The thread's agent and how to reach its computer. */
  host: {
    agentId: string;
    features: AgentFeatures;
    computer: () => Promise<Computer>;
    searchUrl: string;
    /** The tools enabled for this turn. */
    tools: Record<string, HostTool>;
    /**
     * The agent's MCP servers as the connector bridge reads them now, for `call_tool` and
     * `describe_tool` (bridge.ts, mcp.ts).
     */
    connectors: () => Catalogue;
    /** The chat's background tasks, as `shell` and `stop_task` reach them (tasks.ts). */
    tasks: TurnTasks;
    /**
     * In a thread on a message: posts `text` to its chat for the `post_to_chat` call `itemId`, or
     * says why not; absent in a chat.
     */
    post?: (text: string, itemId: string) => string | null;
    /**
     * In a thread on a message: the member's steer `message` joined the thread, inside the
     * transaction that applies it, to go to its chat as well when sent so and to count for its
     * title; absent in a chat.
     */
    joined?: (message: Extract<Item, { type: "userMessage" }>) => void;
    /** The agent's routines, for its routine tools (routines.ts). */
    routines: RoutineTools;
  };
};

type Host = TurnRun["host"];

/** The fewest characters a page of `read_file` or `read_chat_item` holds, and the room around it. */
const MIN_PAGE = 1_000;
const PAGE_ROOM = 3_000;

/** The tools whose `path` names a document the agent read or wrote. */
const FILE_TOOLS = new Set(["read_file", "write_file", "edit_file"]);

/** The most model calls one host turn makes; the turn ends after the last. */
const MAX_STEPS = 50;
/**
 * The most a turn keeps, in characters, its user message included. A character is at most 6 bytes
 * of JSON, so a snapshot that holds the turn fits a protocol line (16 MiB) with room to spare.
 */
const TURN_CHARACTERS = 2_000_000;

export async function runTurn(run: TurnRun): Promise<void> {
  const ending = run.compact
    ? await compactTurn(run)
    : ((await copyAttachments(run)) ?? (await streamReply(run)));
  finishTurn(run.store, run.threadId, run.turnId, ending, run.now());
}

/** Copies the files sent with the turn into the agent's computer, before the model runs. */
async function copyAttachments(run: TurnRun): Promise<TurnEnding | null> {
  try {
    await copyFiles(run.store, run.host, run.files);
    return null;
  } catch (error) {
    if (run.signal.aborted) return interruption(run.signal);
    console.error(`attachments not copied: ${errorText(error)}`);
    return {
      status: "failed",
      error: {
        code: "internal_error",
        message:
          "The attached files could not be copied into the agent's computer.",
      },
    };
  }
}

/**
 * Copies files kept with the chat into the agent's computer, each at its path there, apart from a
 * deleted message's removal of them (\`exclusive\`); one deleted with its message since is no longer
 * the turn's.
 */
async function copyFiles(
  store: Store,
  host: Host,
  files: AgentFile[],
): Promise<void> {
  await exclusive(host.agentId, async () => {
    for (const file of files) {
      const stored = store.storedFile(file.id);
      if (stored === undefined) continue;
      await (await host.computer()).writeFile(file.path, stored.data);
    }
  });
}

/**
 * Why the model finished, or `filtered` when the provider's content filter stopped its last
 * answer before any of its text, so the turn has no answer.
 */
type Finish = FinishReason | "filtered";

/** What lasts across the runs of the model loop in one turn. */
type TurnState = {
  /** The turn's model, with its budget. */
  model: ConfiguredModel;
  /** The tools' characters as JSON, counted with every request. */
  toolCharacters: number;
  /** The tools' definitions as JSON, which bound continuation data is bound to too. */
  tools: string;
  /**
   * The digest of the system messages and tool definitions of the turn's latest request
   * (`prefixDigest`), which the continuation rows that came back from it keep.
   */
  prefix: string;
  /** The number of the turn's latest model call. */
  step: number;
  /** The turn's model calls that succeeded, which the step limit counts across recovery. */
  succeeded: number;
  /** Whether a summary failed in this turn: the turn then tries no more. */
  compactionFailed: boolean;
  /** Whether recovery ran since the turn's last successful model call. */
  recovered: boolean;
  /** Whether a provider refused the turn's continuation data, which it then sent again without. */
  refused: boolean;
  /** What the latest request held, which the continuation rows it brings back record. */
  held: Continuation["held"];
  /**
   * What the turn's first call is: `idle` after more than an hour without a model call, which
   * runs the pointer pass, until its request is prepared; `fork` a fork's first, which checks
   * the half of the limit once and then is `forkSent`. Null after a call succeeds.
   */
  first: "idle" | "fork" | "forkSent" | null;
  /**
   * What is left of the step allowance for deliveries at the turn's first call: less the member's
   * message and the deliveries the turn claimed as it was accepted.
   */
  startRoom: number;
  /**
   * The latest model call's text was `SILENT_REPLY` and was not shown: when that call ends the
   * turn and no other text of the turn showed, the turn ends without a message: the agent judged
   * that nothing needs saying. Each call starts it anew, so a word an earlier step dropped never
   * hides a later step's empty reply.
   */
  silenced: boolean;
  /** A text of the turn was shown, so the turn is not silent. */
  shown: boolean;
  /** How the latest model call marked the routine's result, if at all. */
  runMark: "quiet" | "failed" | null;
  /**
   * The latest model call's `react` added the agent's reaction, or found it there, as that call's
   * whole response: the turn ends after it, silent unless a text of the turn showed, and
   * records that it ended so, which a later request replays (`reacted`).
   */
  reacted: boolean;
};

/** Calls the model, with its tool steps, and says how the turn ended. */
async function streamReply(run: TurnRun): Promise<TurnEnding> {
  let finish: Finish | null = null;
  let state: TurnState | undefined;
  try {
    state = await turnState(run);
    finish = await modelLoop(run, state);
  } catch (error) {
    if (!run.signal.aborted)
      return { status: "failed", error: turnError(error) };
  }
  // A reply that finished wins over a Stop that came too late to cut it short.
  if (finish === "filtered")
    return {
      status: "failed",
      error: {
        code: "provider_error",
        message: "The model provider's content filter stopped the reply.",
      },
    };
  if (finish === "length")
    return { status: "completed", incomplete: { reason: "output_limit" } };
  // The last reply the step limit allows still asked for tools, so the turn has no answer.
  if (finish === "tool-calls" && !state?.reacted)
    return { status: "completed", incomplete: { reason: "step_limit" } };
  if (finish !== null) return completed(state);
  if (run.signal.aborted) return interruption(run.signal);
  return {
    status: "failed",
    error: {
      code: "provider_error",
      message: "The model's reply ended before it was complete.",
    },
  };
}

/**
 * How a turn whose model finished ended: silent when no text of it showed and its last call
 * reacted (`reacted`, which later requests replay) or gave the reply `SILENT_REPLY`.
 */
function completed(state: TurnState | undefined): TurnEnding {
  if (state?.runMark === "failed")
    return { status: "completed", runFailed: true };
  if (state?.runMark === "quiet" && state.shown)
    return { status: "completed", quiet: true };
  if (state === undefined || state.shown) return { status: "completed" };
  if (state.reacted)
    return { status: "completed", silent: true, reacted: true };
  return state.silenced
    ? { status: "completed", silent: true }
    : { status: "completed" };
}

/** The characters of the turn's member message, a long one's whole, or 0 for a turn without one. */
function messageLength(run: TurnRun): number {
  const message = run.store.turn(run.turnId)?.turn.items[0];
  if (message?.type !== "userMessage") return 0;
  return charactersOf(run.store, message);
}

async function turnState(run: TurnRun): Promise<TurnState> {
  const model = run.models.list.find(({ id }) => id === run.modelId);
  if (model === undefined) throw new Error(`no model ${run.modelId}`);
  // The definitions as the request sends them (`sdkTools`), so what is counted is what is sent.
  const definitions = await Promise.all(
    Object.entries(sdkTools(run.host.tools)).map(async ([name, sent]) => ({
      name,
      description: sent.description,
      parameters: await asSchema(sent.inputSchema).jsonSchema,
    })),
  );
  const calledAt = run.store.usage(run.threadId)?.calledAt ?? null;
  const tools = JSON.stringify(definitions);
  return {
    model,
    toolCharacters: tools.length,
    tools,
    prefix: "",
    step: 0,
    succeeded: 0,
    compactionFailed: false,
    recovered: false,
    refused: false,
    held: { from: null, latest: null, builtAt: run.store.deletions },
    // A member's message or a wake; a Compact turn runs the pass anyway.
    first:
      run.inherited !== undefined
        ? "fork"
        : calledAt !== null && run.now() - calledAt > IDLE_MS
          ? "idle"
          : null,
    startRoom:
      stepAllowance(model) -
      messageLength(run) -
      run.store.claimedLength(run.turnId),
    silenced: false,
    shown: false,
    runMark: null,
    reacted: false,
  };
}

/**
 * What a request held, which the continuation rows it brings back record: the order of its first
 * stored item, the message its checkpoint repeated, and the store's deletions when it was built.
 */
function heldBy(store: Store, request: ChatRequest): Continuation["held"] {
  const { from, repeated } = heldItems(request);
  return {
    from: from === undefined ? null : (store.orderOf(from) ?? null),
    latest: repeated ?? null,
    builtAt: request.builtAt,
  };
}

/**
 * What of the chat a request holds from the store: the first item it holds, and the member's latest
 * input when a checkpoint repeats it, which a stored message's position never is.
 */
function heldItems(request: ChatRequest): {
  from: string | undefined;
  repeated: string | undefined;
} {
  const { latest } = request;
  return {
    from: request.positions.find((position) => position?.itemId !== undefined)
      ?.itemId,
    repeated:
      latest !== null && request.positions[latest.index] === null
        ? latest.itemId
        : undefined,
  };
}

/**
 * A Compact turn: the pointer pass and then a summary, whatever the meter shows. A summary
 * that fails (`summarise`) ends the turn failed, the pass's pointers stored.
 */
async function compactTurn(run: TurnRun): Promise<TurnEnding> {
  try {
    const state = await turnState(run);
    const before = run.request(state.model.id);
    run.store.transaction(() =>
      pointerPass(run.store, run.threadId, before, { newest: KEEP_NEWEST }),
    );
    const summary = await summariseChat(
      run,
      state,
      run.request(state.model.id),
      true,
    );
    if (run.signal.aborted) return interruption(run.signal);
    showContext(run, state, run.request());
    if (summary.outcome !== "failed") return { status: "completed" };
    return {
      status: "failed",
      error:
        summary.error === undefined
          ? {
              code: "provider_error",
              message:
                "The model did not write a usable summary, so the chat was not compacted.",
            }
          : turnError(summary.error),
    };
  } catch (error) {
    if (run.signal.aborted) return interruption(run.signal);
    return { status: "failed", error: turnError(error) };
  }
}

/**
 * Runs the model loop; after a provider's "too long", once until a model call succeeds again,
 * recovery and then the loop again from what is stored, its tools not run again; after a refusal
 * of the turn's continuation data, once, the loop again without it.
 */
async function modelLoop(
  run: TurnRun,
  state: TurnState,
): Promise<Finish | null> {
  const { store, threadId } = run;
  const model = state.model.id;
  // What other models returned is bound to what they saw and is not theirs to send (A to B to A).
  store.transaction(() => store.switchedTo(threadId, model));
  let request = run.request(model);
  for (;;) {
    // The step limit is the turn's: a run after recovery gets the model calls left. With none
    // left, the last call asked for tools, so the turn has no answer.
    if (state.succeeded >= MAX_STEPS) return "tool-calls";
    try {
      return await streamIntoItems(run, state, request);
    } catch (error) {
      const rebuilt = await again(run, state, error);
      if (rebuilt === null) throw error;
      request = rebuilt;
    }
  }
}

/** The request the model loop runs again with after `error`, or null when the error ends the turn. */
async function again(
  run: TurnRun,
  state: TurnState,
  error: unknown,
): Promise<ChatRequest | null> {
  if (run.signal.aborted) return null;
  // A message was deleted while the request waited: the loop goes on from what is stored.
  if (error instanceof StaleRequest) return run.request(state.model.id);
  if (refusedContinuation(error)) return sendNone(run, state);
  if (isOverflow(error) && !state.recovered) return recover(run, state);
  return null;
}

/**
 * After the provider refused the turn's continuation data as no longer matching the chat, which
 * the rule should have prevented: deletes the chat's rows of the turn's model and returns the
 * request without them, once a turn, as recovery does; null the second time.
 */
function sendNone(run: TurnRun, state: TurnState): ChatRequest | null {
  if (state.refused) return null;
  state.refused = true;
  const { store, threadId } = run;
  const model = state.model.id;
  console.error(
    `continuation data refused: chat ${threadId}, model ${model}; sending none`,
  );
  store.transaction(() => store.refused(threadId, model));
  return run.request(model);
}

/**
 * Recovery after a provider's "too long": every tool output becomes its pointer, the newest
 * step's included, then a summary unless one failed in this turn. Returns the request the store
 * now sends when either changed it, else null.
 */
async function recover(
  run: TurnRun,
  state: TurnState,
): Promise<ChatRequest | null> {
  state.recovered = true;
  const refused = run.request(state.model.id);
  const passed = run.store.transaction(() =>
    pointerPass(run.store, run.threadId, refused, { newest: 0 }),
  );
  let compacted = false;
  if (!state.compactionFailed && !forkFirst(state)) {
    const summary = await summariseChat(
      run,
      state,
      run.request(state.model.id),
      false,
    );
    run.signal.throwIfAborted();
    compacted = summary.outcome === "compacted";
    if (!compacted) state.compactionFailed = true;
  }
  if (passed === 0 && !compacted) return null;
  const request = run.request(state.model.id);
  showContext(run, state, request);
  return request;
}

/** Summarises the stored chat for the turn's model (compaction.ts). */
function summariseChat(
  run: TurnRun,
  state: TurnState,
  request: ChatRequest,
  always: boolean,
): Promise<SummaryOutcome> {
  return summarise({
    store: run.store,
    threadId: run.threadId,
    turnId: run.turnId,
    request,
    reread: () => run.request(state.model.id),
    model: state.model,
    summarizer: summarizerOf(
      run.store,
      run.threadId,
      state.model,
      run.models,
      run.cacheKey,
      { now: run.now, setTimeout: run.setTimeout },
      run.effort,
      { turnId: run.turnId, branch: request.branchSource },
    ),
    tools: sdkTools(run.host.tools),
    toolCharacters: state.toolCharacters,
    prompts: run.prompts,
    state: () => run.state(state.model),
    rebuildPrefix: run.rebuildPrefix,
    signal: run.signal,
    now: run.now,
    always,
  });
}

/**
 * Shows the thread's context for its selected model: `request`, the chat as it is sent and as
 * `measured` for the turn's model, with the provider's count of it for the turn's model when there
 * is one (`counted`, which includes the reply), else counted with the selected model's ratios, the
 * reply's characters added.
 */
function showContext(
  run: TurnRun,
  state: TurnState,
  request: Request,
  measured = measure(request, state.toolCharacters, state.model, undefined),
  counted?: number,
  reply = { chat: 0, tool: 0 },
): void {
  const { store, threadId } = run;
  store.transaction(() => {
    const thread = store.thread(threadId);
    if (thread === undefined) throw new Error(`no thread ${threadId}`);
    const model =
      run.models.list.find(({ id }) => id === thread.modelId) ?? state.model;
    const turnModel = model.id === state.model.id;
    const tokens =
      counted !== undefined && turnModel
        ? counted
        : (turnModel
            ? measured.estimated
            : estimate(request, state.toolCharacters, model, undefined)) +
          tokensOf({ ...reply, images: 0 }, model);
    const context = contextOf(
      measured.characters + reply.chat + reply.tool,
      model,
      tokens,
    );
    const updated = { ...thread, context };
    if (JSON.stringify(updated) !== JSON.stringify(thread))
      store.append(threadId, { type: "thread/updated", thread: updated });
  });
}

/**
 * What a model call sends, decided before it is sent: `step`, the chat as the store holds it with
 * the turn's model's continuation data, or the chat rewritten where `rewrite` says; measured once,
 * for the call's limit check, log line, baseline and meter.
 */
async function prepareRequest(
  run: TurnRun,
  state: TurnState,
  sent: ChatRequest,
  claim: () => Promise<number>,
): Promise<Sent> {
  const { toolCharacters, model } = state;
  const step = reprefixed(run, state, sent);
  const baseline = run.store.usage(run.threadId)?.baseline ?? undefined;
  const measured = measure(step, toolCharacters, model, baseline);
  const rewrote = await rewrite(run, state, step, measured);
  // Deliveries and steers that came during a pointer pass or a summary, also one that failed, go
  // in before the call, after its kept part.
  const claimed = await claim();
  if (!rewrote && claimed === 0) return { request: step, measured };
  // A rewritten request is counted afresh: the baseline no longer matches it. A summary may
  // have rebuilt its system messages, so the rows of its reply take its digest.
  const request = reprefixed(run, state, run.request(model.id));
  const rewritten = measure(request, toolCharacters, model, undefined);
  showContext(run, state, request, rewritten);
  return { request, measured: rewritten };
}

/**
 * `request` as it goes out, its digest of system messages and tool definitions kept for the rows
 * of its reply (`state.prefix`). Claude binds its thinking to those too (Anthropic's prefix
 * checks), so on a route with `bound` data the rows that came back from a request with others,
 * such as before an MCP server was added, go, and the request is read again without them.
 */
function reprefixed(
  run: TurnRun,
  state: TurnState,
  request: ChatRequest,
): ChatRequest {
  state.prefix = prefixDigest(request.instructions, state.tools);
  if (state.model.continuation !== "bound") return request;
  const deleted = run.store.transaction(() =>
    run.store.reprefixed(run.threadId, state.prefix),
  );
  return deleted > 0 ? run.request(state.model.id) : request;
}

/** A model call's request, as sent and as measured before it was sent. */
type Sent = { request: ChatRequest; measured: Measure };

async function rewriteFork(
  run: TurnRun,
  state: TurnState,
  step: ChatRequest,
  measured: Measure,
): Promise<boolean> {
  // At the token limit or, behind OpenRouter, its character trigger, whichever comes first.
  // A fork's first call measures against its model's capacity, not the agent's lower threshold,
  // so it keeps what it inherits for the chat's cache.
  const { toolCharacters, model } = state;
  const atLimit = fullness(measured, model, null) >= 1;
  const passed = forkPass(run, state, step, atLimit);
  if (!atLimit || step.branchSource?.modelId === model.id) return passed;
  // A branch can override its source with a smaller model. Ask the previous model to
  // condense older history only when even the pointers won't fit the new window.
  const request = passed ? run.request(model.id) : step;
  if (
    passed &&
    fullness(measure(request, toolCharacters, model, undefined), model, null) <
      1
  )
    return true;
  const summary = await summariseChat(run, state, request, false);
  run.signal.throwIfAborted();
  state.compactionFailed = summary.outcome !== "compacted";
  return passed || summary.outcome === "compacted";
}

/**
 * At the limit, or at a turn's first model call after an hour without one, the pointer
 * pass; at the limit, a summary when the chat is still above half of it. Returns
 * whether either changed what the store sends.
 */
async function rewrite(
  run: TurnRun,
  state: TurnState,
  step: ChatRequest,
  measured: Measure,
): Promise<boolean> {
  const { toolCharacters, model } = state;
  if (state.first === "fork") return rewriteFork(run, state, step, measured);
  const compactAt = run.compactAt();
  const atLimit = fullness(measured, model, compactAt) >= 1;
  const idle = state.first === "idle";
  if (idle) state.first = null;
  if (!idle && !atLimit) return false;
  // The results of the turn's latest model call are not sent yet, so they stay as they are.
  const unsent =
    state.step > 0 ? { turnId: run.turnId, step: state.step } : undefined;
  const passed = run.store.transaction(() =>
    pointerPass(run.store, run.threadId, step, {
      newest: KEEP_NEWEST,
      unsent,
    }),
  );
  // A fork's first call sent again, as after a refused continuation, still runs no summary.
  if (!atLimit || state.compactionFailed || forkFirst(state)) return passed > 0;
  // The chat as the call would send it, continuation data included.
  let request = run.request(model.id);
  const full = () =>
    fullness(
      measure(request, toolCharacters, model, undefined),
      model,
      compactAt,
    );
  if (passed > 0 && full() <= 1 / 2) return true;
  const summary = await summariseChat(run, state, request, false);
  // Stop during the summary ends the turn before its call.
  run.signal.throwIfAborted();
  if (summary.outcome === "compacted") request = run.request(model.id);
  // A summary that failed, had nothing to replace or left the chat at the limit is not tried
  // again in this turn, so a turn never summarises at every step.
  if (summary.outcome !== "compacted" || full() >= 1)
    state.compactionFailed = true;
  return passed > 0 || summary.outcome === "compacted";
}

/**
 * A fork's first call: what it inherits, the chat's request at its message, measured alone;
 * at or above half the limit the pointer pass, and with the thread's message and notice at the
 * limit every output a pointer, the newest too.
 */
function forkPass(
  run: TurnRun,
  state: TurnState,
  step: ChatRequest,
  atLimit: boolean,
): boolean {
  const { toolCharacters, model } = state;
  state.first = "forkSent";
  const inherited = run.inherited?.(model.id);
  const half =
    inherited !== undefined &&
    fullness(
      measure(inherited, toolCharacters, model, undefined),
      model,
      null,
    ) >=
      1 / 2;
  if (!half && !atLimit) return false;
  return (
    run.store.transaction(() =>
      pointerPass(run.store, run.threadId, step, {
        newest: atLimit ? 0 : KEEP_NEWEST,
      }),
    ) > 0
  );
}

/**
 * After a successful model call: keeps its baseline, with the request it sent and the input count
 * the provider reported, and shows the context: that count, or the request's estimate without
 * one, plus the reply (`reply`, characters of text and of tool calls); recovery may run again.
 */
function callSucceeded(
  run: TurnRun,
  state: TurnState,
  usage: LanguageModelUsage,
  sent: Sent,
  reply: { chat: number; tool: number },
): void {
  const { model } = state;
  logCall({
    chatId: run.threadId,
    kind: "turn",
    modelId: model.id,
    estimate: sent.measured.estimate,
    usage,
  });
  const baseline = baselineOf(
    sent.measured,
    model,
    usage.inputTokens,
    run.effort,
  );
  run.store.transaction(() =>
    run.store.saveUsage(run.threadId, {
      baseline,
      turnId: run.turnId,
      tools: state.toolCharacters,
      features: run.host.features,
      calledAt: run.now(),
    }),
  );
  showContext(
    run,
    state,
    sent.request,
    sent.measured,
    (baseline.input ?? baseline.estimated) +
      tokensOf({ ...reply, images: 0 }, model),
    reply,
  );
  state.succeeded++;
  state.recovered = false;
  state.first = null;
}

/** Whether the turn's call is a fork's first, which runs no summary. */
function forkFirst(state: TurnState): boolean {
  return state.first === "fork" || state.first === "forkSent";
}

type ToolItem = Extract<Item, { type: "toolCall" }>;

/** The item a call of the tool `name` starts with, running. */
function toolItemOf(
  name: string,
  title: string,
  input: Record<string, unknown>,
  hostTool: Runnable | undefined,
  taken: boolean,
): ToolItem {
  return {
    type: "toolCall",
    id: randomUUID(),
    tool: name,
    title: clamp(title, MAX_TITLE_LENGTH),
    input,
    ...shownOf(name, hostTool, input, taken),
    status: "running",
    output: "",
    result: null,
    error: null,
  };
}

/**
 * What the app shows of a call besides its tool: its MCP server, the skill it reads, and what
 * it works on as its tool names it, which a call the SDK or the runner refused (`taken` false)
 * leaves out, since its input is not the tool's (code review: raw targets on rejected input).
 */
function shownOf(
  name: string,
  hostTool: Runnable | undefined,
  input: Record<string, unknown>,
  taken: boolean,
): Pick<ToolItem, "server" | "skill" | "target"> {
  const skill = name === "read_file" ? skillRead(input.path) : undefined;
  const target = taken ? hostTool?.target?.(input) : undefined;
  return {
    ...(hostTool?.server && { server: hostTool.server }),
    ...(skill !== undefined && { skill }),
    ...(target && { target: clamp(target, MAX_TARGET_LENGTH) }),
  };
}

function inspectReply(
  run: TurnRun,
  state: TurnState,
  request: () => Sent | undefined,
): Inspect {
  return (params) =>
    run.store.inspections.start(
      {
        kind: "reply",
        threadId: run.threadId,
        turnId: run.turnId,
        step: state.step + 1,
        model: state.model,
        request: request()?.request,
      },
      params,
      run.now,
    );
}

/**
 * Streams the reply into items. Returns why the model finished, such as `length` at its output
 * limit or when the turn reached the most it keeps, or null when the stream ended without a finish.
 */
async function streamIntoItems(
  run: TurnRun,
  state: TurnState,
  initial: ChatRequest,
): Promise<Finish | null> {
  const { store, threadId, turnId } = run;

  // What the turn may still keep, in characters. Model output past it stops the turn.
  let left = TURN_CHARACTERS - JSON.stringify(store.turn(turnId)?.turn).length;
  const limit = new AbortController();
  /** Counts `characters` against the turn, or stops the turn when they do not fit. */
  const keep = (characters: number) => {
    if (characters <= left) {
      left -= characters;
      return true;
    }
    limit.abort();
    return false;
  };

  // What the turn's model returns for continuing the chat, captured as its parts stream.
  const capture = continuationCapture(turnId, state);
  const text = replyText(run, state, capture, keep);

  // Each call's item, started when its `tool-call` part streams in; the SDK runs the tool only
  // after the model's call ended, so the tool waits here for the item it streams into, or for the
  // card the call opened with what it returns, or why the runner refused it. Only calls the SDK
  // runs get an entry, and entries go once used, because a provider may use the same call ID again
  // in a later step.
  const calls = new Map<
    string,
    PromiseWithResolvers<
      ToolItem | { type: "request"; receipt: string } | Error
    >
  >();
  const callOf = (toolCallId: string) => {
    let call = calls.get(toolCallId);
    if (call === undefined) {
      call = Promise.withResolvers();
      // A call refused because the turn is full ends the turn, so it may be awaited by nothing.
      call.promise.catch(() => {});
      calls.set(toolCallId, call);
    }
    return call;
  };
  /** The connector tool each `call_tool` that runs runs, with its input, by the call's ID. */
  const unwrapped = new Map<
    string,
    { name: string; tool: Runnable; input: Record<string, unknown> }
  >();
  const results = callResults(run, state.model, keep);

  const { host } = run;
  const offered = host.tools;
  /**
   * The calls whose tool runs: the SDK does not wait for them when the turn is stopped, so the
   * turn does, and ends only once each call has ended its item.
   */
  const executions = new Set<Promise<string>>();
  /** Runs a call of `hostTool` once its item has started, streaming its output into the item. */
  const execute =
    (host: Host, name: string, hostTool: HostTool): Execute =>
    (input, options) => {
      const execution = executeCall(host, name, hostTool, input, options);
      executions.add(execution);
      const forget = () => executions.delete(execution);
      execution.then(forget, forget);
      return execution;
    };
  const executeCall = async (
    host: Host,
    name: string,
    hostTool: HostTool,
    input: Parameters<Execute>[0],
    { toolCallId, abortSignal }: Parameters<Execute>[1],
  ): Promise<string> => {
    const item = await callOf(toolCallId).promise;
    calls.delete(toolCallId);
    keepMessage(run, capture);
    // A call the runner refused fails, as one the SDK refused does.
    if (item instanceof Error) throw item;
    // The card is open, and its call's result is stored with it.
    if (item.type === "request") return item.receipt;
    // A `call_tool` runs as the connector tool it names, on that tool's input.
    const {
      tool,
      input: taken,
      name: called,
    } = unwrapped.get(toolCallId) ?? {
      tool: hostTool,
      input,
      name,
    };
    unwrapped.delete(toolCallId);
    const signal = abortSignal ?? run.signal;
    const { call, printed, saved } = toolCallOf(run, state, item, signal, {
      page: results.pageSize(),
      chats: chatsOf(store, host, threadId, base),
      react: (emoji) => reactTo(run, state, answered, target, emoji),
    });
    call.skillNamed = (name) => namedByMember(run, item.id, name);
    const { outcome, status } = await runTool(
      tool,
      taken,
      call,
      () => run.signal.aborted,
    );
    // A save already published when Stop arrived still has its line and Undo.
    if (saved.length) outcome.changes = [...saved, ...(outcome.changes ?? [])];
    return results.endCall(
      toolCallId,
      called,
      item.id,
      outcome,
      endStatus(run, status),
      printed(),
      host.computer,
    );
  };

  /** The steers whose files this turn copied into the agent's computer, which a step may apply. */
  const copied = new Set<string>();

  /** The chat as the turn started or was last rewritten, which `search_chats` leaves out. */
  let base = initial;
  /** The request sent at this model call (set before each call), and its reply's characters. */
  let sent: Sent | undefined;
  let reply = { chat: 0, tool: 0 };
  /** The member's message this model call's `react` reacts to (`reactionTarget`). */
  let target: Target | null = null;
  /**
   * What this model call answered, counted as its stream passes, which is whole before the SDK
   * runs the call's tools, and whether the provider finished it: a `react` among other calls,
   * beside text or in a call that broke off adds no reaction.
   */
  let answered = { calls: 0, worded: false, finished: false };
  const result = streamText({
    model: wrapLanguageModel({
      model: patient(run.models.languageModel(run.modelId, run.cacheKey), {
        retries: RETRIES,
        clock: { now: run.now, setTimeout: run.setTimeout },
        fresh: () => sent?.request.builtAt === store.deletions,
        inspect: inspectReply(run, state, () => sent),
      }),
      middleware: {
        wrapStream: watched(
          () => (answered = { calls: 0, worded: false, finished: false }),
          (part) => {
            if (part.type === "tool-call") answered.calls++;
            else if (part.type === "text-delta" && part.delta.trim() !== "")
              answered.worded = true;
            else if (part.type === "finish") {
              answered.finished = !brokeOff(part);
              capture.ended(part.providerMetadata);
            }
          },
        ),
      },
    }),
    // `patient` retries, so the SDK does not retry around it.
    maxRetries: 0,
    instructions: base.instructions,
    messages: base.messages,
    // A change during the chat, such as a new day, is a system message where it happened.
    allowSystemInMessages: true,
    ...callSettings(state.model, run.effort),
    abortSignal: AbortSignal.any([run.signal, limit.signal]),
    // The SDK would print the whole error, request included; the turn records a safe summary.
    onError: () => {},
    // Every call sends the chat as the store holds it, the earlier calls of the turn included, so
    // it carries their continuation data as later turns will, and the same bytes go out within a
    // turn, after it and after a restart. The deliveries that came since the last call go in first,
    // after its calls, then the member's steers, as many as fit what the step that receives them
    // has left of its allowance, but a finished connection's, which waits for a turn's start, when
    // its tools are in the request. Once the request is decided, its deliveries count as sent.
    prepareStep: async ({ stepNumber }) => {
      let room = state.step === 0 ? state.startRoom : results.left();
      let claimed = 0;
      // Before each claim, the files of the steers it may apply. Stop during those copies leaves
      // nothing to apply: it gives every waiting steer back before the claim runs.
      const claim = async () => {
        await copySteerFiles(run, copied);
        const got = claimWaiting(run, room, copied);
        room -= got.used;
        claimed += got.count;
        keep(got.kept);
        return got.count;
      };
      await claim();
      sent = await prepareRequest(
        run,
        state,
        // The turn's first request again, unless a message was deleted since it was built.
        stepNumber === 0 && claimed === 0 && initial.builtAt === store.deletions
          ? initial
          : run.request(state.model.id),
        claim,
      );
      store.transaction(() => store.markSent(threadId));
      base = sent.request;
      target = reactionTarget(store, threadId, turnId, sent.request);
      state.held = heldBy(store, sent.request);
      // Only what the call sends: the SDK reads other fields of what this returns too.
      return {
        instructions: sent.request.instructions,
        messages: sent.request.messages,
      };
    },
    tools: sdkTools(host.tools, (name, hostTool) =>
      execute(host, name, hostTool),
    ),
    // A reaction is the whole response, so the turn ends with the call that added it.
    stopWhen: [isStepCount(MAX_STEPS - state.succeeded), () => state.reacted],
    // One call at a time, so a call sees what the one before it did.
    toolCallConcurrency: 1,
  });
  /** Starts a call's item as its `tool-call` part streams in, or opens the card it asks. */
  const startCall = (
    part: Extract<TextStreamPart<ToolSet>, { type: "tool-call" }>,
  ) => {
    text.close();
    // The model's call is checked here, where it enters: a name it made up can be any length, and
    // input can nest past what the runner keeps.
    const { input: given, refused: tooDeep } = modelInput(part.input);
    reply.tool += part.toolName.length + JSON.stringify(given).length;
    // The SDK runs no tool for a call it refused, such as an unknown tool; its `tool-error` ends
    // the item. Only a call it runs gets an entry in `calls`, so a later call that reuses the ID
    // waits for its own item; one the runner refuses fails there with a `tool-error` too.
    const runs = part.invalid !== true;
    const { name, tool, input, call, callSize, made, refused, title, unwrap } =
      calledTool(part, given, tooDeep, offered, host);
    const taken = refused === null;
    const rows = capture.call(part.providerMetadata);
    const receipt = ask(
      run,
      state,
      keep,
      capture,
      part.toolCallId,
      tool,
      made,
      input,
      !taken,
      rows,
    );
    if (receipt !== null) {
      callOf(part.toolCallId).resolve({ type: "request", receipt });
      return;
    }
    const item = toolItemOf(name, title, input, tool, taken);
    // The call as the model made it is kept too, for replay, so it counts as well.
    if (!keep(JSON.stringify(item).length + callSize)) {
      if (runs) callOf(part.toolCallId).reject(new Error("The turn is full."));
      return;
    }
    // The call's model step is stored with it, so a call that never returns replays in its step,
    // and with the ID the model was sent it with, which later requests repeat.
    store.transaction(() => {
      store.append(threadId, { type: "item/started", turnId, item });
      store.saveToolResult(threadId, turnId, item.id, {
        content: NO_TOOL_RESULT,
        step: state.step,
        callId: part.toolCallId,
        ...(call !== undefined && { call }),
      });
      for (const row of rows(item.id)) store.saveContinuation(threadId, row);
    });
    capture.kept(item.id);
    results.running.set(part.toolCallId, {
      item,
      step: state.step,
      refusal: refusalOf(part.error),
      ...(call !== undefined && { call }),
    });
    if (unwrap !== undefined) unwrapped.set(part.toolCallId, unwrap);
    if (runs) callOf(part.toolCallId).resolve(refused ?? item);
  };
  const handle = (part: TextStreamPart<ToolSet>) => {
    switch (part.type) {
      case "error":
        throw part.error;
      case "finish":
        text.settleText();
        text.close();
        return;
      case "start-step":
        text.callStarted();
        state.reacted = false;
        state.step++;
        reply = { chat: 0, tool: 0 };
        results.stepStarted();
        capture.callStarted();
        return;
      case "finish-step":
        if (sent === undefined)
          throw new Error("a model call without its request");
        text.settleText();
        keepMessage(run, capture);
        text.keepLast();
        keepDrops(store, threadId, turnId, state.step, part.providerMetadata);
        callSucceeded(run, state, part.usage, sent, reply);
        return;
      case "text-delta":
        reply.chat += part.text.length;
        text.append("agentMessage", part.text);
        return;
      case "reasoning-start":
        text.reasoningStarted(part);
        return;
      case "reasoning-delta":
        text.reasoningDelta(part);
        return;
      case "reasoning-end":
        text.reasoningEnded(part);
        return;
      case "tool-call":
        text.settleText();
        startCall(part);
        return;
      case "tool-error":
        results.refused(part.toolCallId, part.error);
        return;
    }
  };
  try {
    for await (const part of result.fullStream) {
      handle(part);
      if (limit.signal.aborted) break;
      if (part.type === "finish")
        return finished(part.finishReason, reply, state);
    }
  } catch (error) {
    if (!limit.signal.aborted) throw error;
  } finally {
    // Text held when the stream broke off is kept, as any partial reply is.
    text.flush();
    // A call the stream ended before its item started never runs; the others end their items.
    for (const call of calls.values())
      call.reject(new Error("The turn ended before the call started."));
    await Promise.allSettled(executions);
  }
  // Stopped at the most a turn keeps: cut off, as at the model's output limit.
  return limit.signal.aborted ? "length" : null;
}

/**
 * Why the model finished, or `filtered` when the content filter left its answer without text,
 * counting a text dropped as `SILENT_REPLY` as none, so a filtered reply never passes for silence.
 */
function finished(
  reason: FinishReason,
  reply: { chat: number },
  state: TurnState,
): Finish {
  return reason === "content-filter" && (reply.chat === 0 || state.silenced)
    ? "filtered"
    : reason;
}

type Capture = ReturnType<typeof continuationCapture>;

/** Keeps the model call's assistant message fields, once (`capture.message`). */
function keepMessage({ store, threadId }: TurnRun, capture: Capture) {
  const row = capture.message();
  if (row !== undefined)
    store.transaction(() => store.saveContinuation(threadId, row));
}

/**
 * The text and reasoning items a model's reply streams into, each completed with its continuation
 * rows.
 */
function replyText(
  run: TurnRun,
  state: TurnState,
  capture: Capture,
  keep: (characters: number) => boolean,
) {
  const { store, threadId, turnId } = run;
  const record = (event: Parameters<Store["append"]>[1]) =>
    store.transaction(() => store.append(threadId, event));

  // The text or reasoning being streamed. An item starts with its first text, so a call that fails
  // at once leaves no empty item, and ends when the model moves on to something else.
  let open: {
    type: "agentMessage" | "reasoning";
    id: string;
    text: string;
  } | null = null;
  /** The open item's continuation rows, written with its completion. */
  let openRows: Continuation[] = [];
  /**
   * The spaces a text began with, held until its first other character starts its message, so no
   * message holds only spaces; what the model moves on to drops them.
   */
  let leading = "";
  const close = () => {
    leading = "";
    if (open === null) return;
    const item = open;
    const rows = openRows;
    store.transaction(() => {
      store.append(threadId, { type: "item/completed", turnId, item });
      for (const row of rows) store.saveContinuation(threadId, row);
    });
    open = null;
    openRows = [];
  };
  // Keep the run's mark with the turn, so a restart can settle the run from the visible reply.
  const silence = silenceFilter(run.routineRun, (mark) => {
    state.runMark = mark;
  });
  const writeParts = (parts: string[]) => {
    for (const part of parts) {
      close();
      write("agentMessage", part);
    }
  };
  /** At the end of the call's text: drops it when it is the whole reply, else streams it. */
  const settleText = () => {
    const { parts, silent } = silence.settle();
    if (silent) state.silenced = true;
    writeParts(parts);
  };
  const append = (type: "agentMessage" | "reasoning", delta: string) => {
    if (delta === "") return;
    // A text ends the reasoning before it, also one that is held.
    if (type === "agentMessage" && open?.type === "reasoning") close();
    const parts = type === "agentMessage" ? silence.hold(delta) : null;
    if (parts === null) write(type, delta);
    else writeParts(parts);
  };
  /** Streams `delta` into the open item of its type, or a new one. */
  const write = (type: "agentMessage" | "reasoning", delta: string) => {
    const opens = open?.type !== type;
    const text = opens && type === "agentMessage" ? leading + delta : delta;
    if (opens && type === "agentMessage" && text.trim() === "") {
      leading = text;
      return;
    }
    const item = opens ? start(type) : open;
    if (item === null || !keep(text.length)) return;
    item.text += text;
    openRows.push(...capture.given(item.id));
    store.stream(threadId, turnId, item.id, text);
  };
  /** Opens a new item of `type` after the open one, or null when the turn has no room for it. */
  const start = (type: "agentMessage" | "reasoning") => {
    close();
    const item = { type, id: randomUUID(), text: "" };
    if (!keep(JSON.stringify(item).length)) return null;
    if (type === "agentMessage") state.shown = true;
    open = item;
    capture.started(item.id);
    record({ type: "item/started", turnId, item: { ...item } });
    return item;
  };
  /** Keeps the rows that no item followed at a model call's end, with its latest item. */
  const keepLast = () => {
    const rows = capture.last();
    if (rows.length === 0) return;
    if (rows.every(({ itemId }) => itemId === open?.id)) openRows.push(...rows);
    else
      store.transaction(() => {
        for (const row of rows) store.saveContinuation(threadId, row);
      });
  };
  return {
    close,
    settleText,
    append,
    keepLast,
    /** Streams the text held when the stream broke off. */
    flush: () => writeParts(silence.flush()),
    /** A model call starts: its text is held until decided. */
    callStarted: () => {
      silence.callStarted();
      state.silenced = false;
      state.runMark = null;
    },
    // A reasoning part ends the text before it, so text after it is an item of its own that the
    // part's row goes before.
    reasoningStarted: (part: ReplyPart<"reasoning-start">) => {
      if (open?.type === "agentMessage") close();
      silence.partEnded();
      capture.reasoningStarted(part.id, part.providerMetadata);
    },
    reasoningDelta: (part: ReplyPart<"reasoning-delta">) => {
      append("reasoning", part.text);
      capture.reasoningDelta(
        part.id,
        part.providerMetadata,
        part.text,
        open?.type === "reasoning" ? open.id : null,
      );
    },
    // Its row goes with its item while that is still open; one without text waits for the next.
    reasoningEnded: (part: ReplyPart<"reasoning-end">) => {
      const row = capture.reasoningEnded(part.id, part.providerMetadata);
      if (row !== undefined && open?.id === row.itemId) openRows.push(row);
    },
  };
}

type ReplyPart<T extends TextStreamPart<ToolSet>["type"]> = Extract<
  TextStreamPart<ToolSet>,
  { type: T }
>;

/**
 * The turn's running calls and how each ends: its item with what the user sees of its output, and
 * what the model is sent of it within the step allowance.
 */
function callResults(
  run: TurnRun,
  model: ConfiguredModel,
  keep: (characters: number) => boolean,
) {
  const { store, threadId, turnId } = run;
  // Each running call's item, with the number of the model call in this turn that asked for it,
  // for a call the SDK refused what the model reads of why (`refusalOf`), and for a `call_tool` the
  // call as the model made it, which its item does not hold.
  const running = new Map<
    string,
    {
      item: ToolItem;
      step: number;
      refusal?: string;
      call?: NonNullable<ToolResult["call"]>;
    }
  >();
  /**
   * What the model reads of a call that did not run, always in the runner's words: why the SDK
   * refused it (`refusalOf`), or else why the runner did, such as input that nests too deep.
   */
  const refusalText = (toolCallId: string, error: unknown) =>
    running.get(toolCallId)?.refusal ?? errorText(error);
  /**
   * Ends a call: its item with what the user sees of its output, and what the model is sent as
   * its result, with a long output's file kept and indexed whole.
   */
  const complete = (
    toolCallId: string,
    outcome: ToolOutcome & {
      output: string;
      saved?: { file: AgentFile; data: Uint8Array; text: string };
    },
    status: ToolItem["status"],
    sent: Pick<ToolResult, "content" | "output">,
  ) => {
    const call = running.get(toolCallId);
    if (call === undefined) return;
    running.delete(toolCallId);
    const { item } = call;
    const { output, saved } = outcome;
    const result = clamp(outcome.result, 2000);
    const error = clamp(outcome.error, 2000);
    // Past the limit, the turn stops after this call. A shared file's card holds its name and path.
    keep(
      output.length +
        (result?.length ?? 0) +
        (error?.length ?? 0) +
        2 * (outcome.shared?.path.length ?? 0),
    );
    store.transaction(() => {
      store.append(threadId, {
        type: "item/completed",
        turnId,
        item: {
          ...item,
          status,
          output,
          ...(saved !== undefined && { outputFile: saved.file }),
          result,
          error,
          ...(outcome.target && {
            target: clamp(outcome.target, MAX_TARGET_LENGTH),
          }),
        },
      });
      if (saved !== undefined) {
        store.saveFile(run.host.agentId, saved.file, saved.data, threadId);
        store.indexText(threadId, item.id, saved.text);
      }
      store.saveToolResult(threadId, turnId, item.id, {
        ...sent,
        step: call.step,
        callId: toolCallId,
        ...(call.call !== undefined && { call: call.call }),
        ...recordOf(outcome, saved !== undefined),
      });
      if (outcome.shared !== undefined)
        shareFile(store, threadId, turnId, run.host.agentId, outcome.shared);
      changeLines(store, threadId, turnId, outcome.changes ?? [], item.id);
      if (status === "completed" && FILE_TOOLS.has(item.tool)) keepUse(item);
    });
  };

  /**
   * Keeps a skill or document a call used for the chat's checkpoint, written only when that changes
   * what is kept. Call inside a transaction.
   */
  const keepUse = (item: ToolItem) => {
    const used = store.used(threadId);
    const updated = withUse(used, item.tool, item.input);
    if (updated !== used) store.saveUsed(threadId, updated);
  };

  // The step allowance: this model call's outputs are sent in their first form, in call
  // order, while their total stays within it; the ones past it are sent as pointers.
  const allowance = stepAllowance(model);
  let stepSent = 0;
  let stepFull = false;
  /**
   * A page of `read_file` or `read_chat_item` that fits the step: at most half the allowance, so
   * the step's other outputs have room, and no more than is left of it, less room for the
   * wrapper, the neighbours `read_chat_item` lists and the line that says where to read on.
   */
  const pageSize = () =>
    Math.min(
      MAX_PAGE,
      Math.max(
        MIN_PAGE,
        Math.min(Math.floor(allowance / 2), allowance - stepSent) - PAGE_ROOM,
      ),
    );
  /** What the model is sent of a call's output: its first form while it fits the step, else a pointer. */
  const firstSent = (
    name: string,
    itemId: string,
    output: string,
    size: number,
    file: AgentFile | undefined,
    after: {
      note?: string;
      cut: boolean;
      failed: boolean;
      trusted: boolean;
    },
  ): Pick<ToolResult, "content" | "output"> => {
    const content = outputForModel(name, output, size, file, after);
    // The runner's note alone, with no output, is as short as a pointer's.
    if (size === 0 || (!stepFull && stepSent + content.length <= allowance)) {
      stepSent += content.length;
      return {
        content,
        output: { form: file === undefined ? "whole" : "preview", size },
      };
    }
    stepFull = true;
    return {
      content: outputPointer(name, size, itemId, file, after),
      output: { form: "pointer", size },
    };
  };

  /**
   * Ends a call that ran: a stopped one shows what it printed until then and the model hears it
   * was stopped; one a shutdown or a run's hour ended shows the same, and the model hears what it
   * hears of a call a lost process left, that it ended before it returned a result, which is true
   * and blames no one, unless the tool warns that what it started may still run, which the
   * model hears as the tool words it; any other keeps its whole output and sends the model its
   * first form or a pointer. Returns what the model is sent.
   */
  const endCall = async (
    toolCallId: string,
    name: string,
    itemId: string,
    outcome: ToolOutcome,
    status: ToolItem["status"],
    printed: string,
    computer: () => Promise<Computer>,
  ): Promise<string> => {
    if (status === "cancelled" || status === "interrupted") {
      const content =
        status === "cancelled" || outcome.notStopped
          ? outputForModel(
              name,
              outcome.forModel,
              outcome.forModel.length,
              undefined,
              {
                ...(outcome.note !== undefined && { note: outcome.note }),
                trusted: outcome.trusted === true,
              },
            )
          : NO_TOOL_RESULT;
      complete(toolCallId, { ...outcome, output: cut(printed) }, status, {
        content,
      });
      return content;
    }
    const ended = await keepOutput(
      {
        ...outcome,
        forModel: cut(outcome.forModel, OUTPUT_KEPT),
        output: outcome.output ?? printed,
      },
      status,
      itemId,
      computer,
    );
    const { saved } = ended.outcome;
    const sent = firstSent(
      name,
      itemId,
      saved === undefined ? ended.outcome.forModel : bodyPreview(saved.text),
      ended.size,
      saved?.file,
      {
        ...(outcome.note !== undefined && { note: outcome.note }),
        cut: cutBy(outcome),
        failed: ended.status === "failed",
        trusted: outcome.trusted === true,
      },
    );
    complete(
      toolCallId,
      { ...ended.outcome, cut: cutBy(outcome) },
      ended.status,
      sent,
    );
    return sent.content;
  };
  return {
    running,
    complete,
    /**
     * Ends a call the SDK refused before running it, such as an unknown tool or input that does not
     * fit; the model reads why.
     */
    refused: (toolCallId: string, error: unknown) => {
      const message = "The call did not fit the tool.";
      // The member reads that it never ran, as Claude Code says of steps that never ran.
      const shown = "Didn't run: the call did not fit the tool.";
      complete(
        toolCallId,
        { forModel: message, output: shown, result: null, error: shown },
        "failed",
        { content: refusalText(toolCallId, error) },
      );
    },
    pageSize,
    endCall,
    /** What the step has left of its allowance. */
    left: () => allowance - stepSent,
    /** A model call starts, with all of the allowance for its outputs. */
    stepStarted: () => {
      stepSent = 0;
      stepFull = false;
    },
  };
}

/**
 * Opens the card a call of a tool that asks the user makes, and returns the receipt the call
 * returns at once. Null when the tool asks nothing, or the card cannot open: then the call is
 * recorded and run like any other, which tells the model why.
 */
function ask(
  run: TurnRun,
  state: TurnState,
  keep: (characters: number) => boolean,
  capture: Capture,
  toolCallId: string,
  hostTool: Runnable | undefined,
  call: NonNullable<ToolResult["call"]>,
  input: Record<string, unknown>,
  invalid: boolean,
  rows: (itemId: string) => Continuation[],
): string | null {
  const { store, threadId, turnId } = run;
  const asks = hostTool?.request;
  if (asks === undefined || invalid) return null;
  const request: RequestItem = {
    type: "request",
    id: randomUUID(),
    request: asks(input),
    status: "open",
    answer: null,
  };
  const content = receipt(request);
  const opened =
    keep(JSON.stringify(request).length) &&
    openCard(
      store,
      threadId,
      turnId,
      request,
      {
        content,
        step: state.step,
        callId: toolCallId,
        call,
      },
      rows(request.id),
    );
  if (!opened) return null;
  capture.kept(request.id);
  return content;
}

/**
 * What the call that `item` shows runs with: the start of what it prints streams into the item.
 * `printed` ends that stream once the call returned, and gives all it printed, as far as the runner
 * keeps it. Synchronous, so the caller awaits the tool and records its end in one step.
 */
function toolCallOf(
  run: TurnRun,
  state: TurnState,
  item: ToolItem,
  signal: AbortSignal,
  given: Pick<ToolCall, "page" | "chats" | "react">,
): { call: ToolCall; printed: () => string; saved: Change[] } {
  const { store, threadId, turnId, host } = run;
  // The start of what the tool prints streams into the item; all of it, as far as the runner
  // keeps it, is what the user sees once the call ends.
  const streamed = ends();
  const printed = ends(OUTPUT_KEPT);
  // Output a tool still reports after it returned, as a stopped command may, is dropped.
  let running = true;
  const output = (chunk: string) => {
    if (!running) return;
    printed.push(chunk);
    const delta = streamed.push(chunk);
    if (delta !== "") store.stream(threadId, turnId, item.id, delta);
  };
  const saved: Change[] = [];
  const call: ToolCall = {
    agentId: host.agentId,
    features: host.features,
    computer:
      item.tool === "memory" || item.tool === "skill"
        ? async () =>
            withHistory(
              store,
              host.agentId,
              await host.computer(),
              false,
              saved,
            )
        : host.computer,
    recordInstall: async (folder, files, publish) =>
      recordInstall(
        store,
        host.agentId,
        await host.computer(),
        saved,
        folder,
        files,
        publish,
      ),
    signal,
    searchUrl: host.searchUrl,
    image: state.model.readsImages ? state.model.image : null,
    page: given.page,
    chats: given.chats,
    withdraw: (cardId) =>
      store.transaction(() => {
        const card = store.requestItem(threadId, cardId);
        if (card === undefined) return "missing";
        if (card.item.status !== "open") return "settled";
        settleCard(store, threadId, card, { status: "withdrawn" });
        return "withdrawn";
      }),
    // The output's start streams into the item, in one delta per chunk.
    output,
    command: (request) =>
      host.tasks.command({ ...request, signal, callId: item.id }),
    serverCall: (request) =>
      host.tasks.serverCall({ ...request, signal, callId: item.id }),
    stopTask: (taskId) => host.tasks.stop(taskId),
    react: given.react,
    post:
      host.post === undefined
        ? null
        : (text) => host.post?.(text, item.id) ?? null,
    routines: host.routines,
    connectors: host.connectors,
  };
  return {
    call,
    saved,
    printed: () => {
      running = false;
      return printed.text();
    },
  };
}

/** A call's status as kept: no member stopped a call a shutdown or a run's hour ended. */
function endStatus(
  run: TurnRun,
  status: ToolItem["status"],
): ToolItem["status"] {
  return status === "cancelled" &&
    (run.signal.reason === SHUTDOWN || run.signal.reason === RUN_TIME_LIMIT)
    ? "interrupted"
    : status;
}

/**
 * Follow the work a card, task or empty Send continued back to the member's message.
 * Only the member's own text can name a skill. Never search the rendered request,
 * which includes the agent's question and options, routine instructions and quotes.
 */
function namedByMember(
  { store, threadId, turnId }: TurnRun,
  callId: string,
  name: string,
) {
  const pattern = new RegExp(`(?:^|[^a-z0-9-])${name}(?![a-z0-9-])`, "i");
  const names = ({ text, file }: { text: string; file?: AgentFile }) =>
    pattern.test(
      file
        ? Buffer.from(store.storedFile(file.id)?.data ?? []).toString()
        : text,
    );
  let before: string | undefined = callId;
  // Bound the lookback even when a member keeps resuming the same work.
  for (let depth = 0; depth < 16; depth++) {
    const input = store.memberInput(threadId, turnId, before);
    if (!input) return false;
    if (input.item?.type === "userMessage")
      return (
        !input.item.deleted &&
        !input.item.fromThread &&
        (input.item.startedThread === undefined ||
          input.item.startedThread === threadId) &&
        names(input.item)
      );
    const answer = input.item?.type === "request" ? input.item.answer : null;
    if (answer?.type === "text" && names(answer)) return true;
    if (
      answer?.type === "answers" &&
      answer.answers.some((part) => part.type === "text" && names(part))
    )
      return true;
    turnId = input.turnId;
    before = input.item?.id;
  }
  return false;
}

/**
 * Adds the reaction `emoji` of a `react` call to the member's message the model call answers
 * (`target`), when the call is its whole response, by what it `answered`.
 */
function reactTo(
  run: TurnRun,
  state: TurnState,
  answered: { calls: number; worded: boolean; finished: boolean },
  target: Target | null,
  emoji: string,
): ReturnType<ToolCall["react"]> {
  const { store, host } = run;
  // A call that broke off may have lost more of its response than the stream showed.
  if (!answered.finished) return "broken";
  // A reaction is the whole response or none: a batch's other calls and text go on.
  if (answered.calls > 1 || answered.worded) return "mixed";
  const message = target;
  if (message === null) return "none";
  const outcome = store.transaction(() => {
    const found = store.item(message.threadId, message.itemId)?.item;
    if (found?.type !== "userMessage" || found.deleted) return "deleted";
    const reaction = {
      itemId: message.itemId,
      emoji,
      agentId: host.agentId,
      at: run.now(),
    };
    return store.react(message.threadId, message.turnId, reaction)
      ? "reacted"
      : "already";
  });
  if (outcome === "reacted" || outcome === "already") state.reacted = true;
  return outcome;
}

/**
 * Copies the files of the turn's waiting steers into the agent's computer, in the order sent, so
 * the claim that applies one finds them there. One that cannot be copied waits, and the steers
 * after it with it, so they keep their order; its own turn then fails saying so.
 */
async function copySteerFiles(run: TurnRun, copied: Set<string>) {
  const { store, threadId, turnId, host } = run;
  for (const item of steersOf(store, threadId, turnId)) {
    const files = messageFiles(item);
    if (files.length === 0 || copied.has(item.id)) continue;
    try {
      await copyFiles(store, host, files);
      copied.add(item.id);
    } catch (error) {
      if (!run.signal.aborted)
        console.error(`steer files not copied: ${errorText(error)}`);
      return;
    }
  }
}

/**
 * Claims, in one transaction, the deliveries that came since the last model call, then the member's
 * steers, each once its files are `copied`, as many as fit `room`.
 */
function claimWaiting(run: TurnRun, room: number, copied: Set<string>) {
  const { store, threadId, turnId } = run;
  return store.transaction(() => {
    const answers = claimDeliveries(store, threadId, turnId, {
      atStart: false,
      room,
      first: false,
    });
    const steers = applySteers(
      store,
      threadId,
      turnId,
      room - answers.used,
      (item) => copied.has(item.id) || messageFiles(item).length === 0,
      (message) => run.host.joined?.(message),
      run.now(),
    );
    return {
      count: answers.count + steers.count,
      used: answers.used + steers.used,
      kept: steers.kept,
    };
  });
}

/**
 * Holds a model call's text while all of it may still be the whole reply
 * `SILENT_REPLY`, so the member never sees the word: `hold` takes each delta and gives what
 * to stream (null: the delta itself), `settle` decides at the call's text end, `flush` gives what a
 * broken stream left held. Each part, the text between reasoning parts, streams as its own item.
 * A routine's run can also start its reply with a mark, which stays out of the stream even
 * when split across deltas or reasoning parts.
 */
function silenceFilter(
  routineRun: boolean,
  mark: (value: "quiet" | "failed") => void,
) {
  let parts: string[] = [];
  let text = "";
  let deciding = false;
  let newPart = true;
  const release = (ending: boolean) => {
    if (!deciding) return [];
    const lead = routineRun ? RUN_LEAD.exec(text) : null;
    if (!ending && (lead?.[0] === text || mayBeMarker(text, routineRun)))
      return [];
    const held = parts;
    parts = [];
    deciding = false;
    if (lead === null) return held;
    mark(lead[1]?.toUpperCase() === FAILED_RUN ? "failed" : "quiet");
    // Every earlier part still held was part of the mark. Only this delta can have text after it.
    const after = text.slice(lead[0].length);
    return after === "" ? [] : [after];
  };
  return {
    /** A model call starts: its text is held until decided. */
    callStarted() {
      parts = [];
      text = "";
      deciding = true;
      newPart = true;
    },
    /** A reasoning part starts, so the text after it is a part of its own. */
    partEnded() {
      newPart = true;
    },
    hold(delta: string): string[] | null {
      if (!deciding) return null;
      text += delta;
      if (newPart) parts.push(delta);
      else parts[parts.length - 1] += delta;
      newPart = false;
      return release(false);
    },
    settle(): { parts: string[]; silent: boolean } {
      const silent = deciding && parts.length > 0 && isSilentReply(text);
      const held = release(true);
      return { parts: silent ? [] : held, silent };
    },
    flush: () => release(true),
  };
}

/** Only a whole mark, with any punctuation attached to it. Leave the reply's own punctuation. */
const RUN_LEAD = new RegExp(
  `^\\s*(${FAILED_RUN}|${SILENT_REPLY})(?:[:.,;\\-–—]|(?=\\s|$))\\s*`,
  "i",
);

/** Whether the next delta could still complete a mark or leave a silent reply. */
function mayBeMarker(text: string, routineRun: boolean): boolean {
  const upper = text.trimStart().toUpperCase();
  return (
    SILENT_REPLY.startsWith(upper) ||
    (routineRun ? FAILED_RUN.startsWith(upper) : isSilentReply(text))
  );
}

/** A digest of a request's system messages and tool definitions, as continuation rows keep it. */
function prefixDigest(
  instructions: SystemModelMessage[],
  tools: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([instructions, tools]))
    .digest("base64url");
}

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type StreamPart =
  Awaited<ReturnType<WrapStream>>["stream"] extends ReadableStream<infer P>
    ? P
    : never;

/**
 * A stream wrapper that calls `started` as each model call starts and hands `see` each part of its
 * stream as it passes, before the SDK runs the call's tools, which it does once the call ended.
 */
function watched(
  started: () => void,
  see: (part: StreamPart) => void,
): WrapStream {
  return async ({ doStream }) => {
    started();
    const result = await doStream();
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            see(part);
            controller.enqueue(part);
          },
        }),
      ),
    };
  };
}

/** A member's message as a reaction reaches it: its item, and the thread and turn that hold it. */
type Target = { threadId: string; turnId: string; itemId: string };

/**
 * The member's message a model call's `react` reacts to: the latest input its request held, when
 * the running turn answers it. That is a message of the running turn, the one it started with or a
 * steer that joined it, or in a thread's first turn the message the member started the thread with,
 * which its chat holds. None when the request ends with an answer to a card, or holds no
 * message the turn answers, as on a wake or an empty Send, so a reaction never lands on an earlier
 * turn's message.
 */
function reactionTarget(
  store: Store,
  threadId: string,
  turnId: string,
  request: ChatRequest,
): Target | null {
  const itemId = request.latest?.itemId;
  if (itemId === undefined) return null;
  const own = store.item(threadId, itemId);
  if (own !== undefined)
    return own.turnId === turnId && own.item.type === "userMessage"
      ? { threadId, turnId, itemId }
      : null;
  const fork = store.fork(threadId);
  if (fork?.itemId !== itemId || store.firstTurn(threadId)?.id !== turnId)
    return null;
  const started = store.item(fork.chatId, itemId);
  return started?.item.type === "userMessage" &&
    started.item.startedThread === threadId
    ? { threadId: fork.chatId, turnId: started.turnId, itemId }
    : null;
}

/**
 * After the provider dropped parts of a request as no longer matching the chat, which only
 * Anthropic reports (`input_transformations`) and the runner's rule should leave none to
 * drop: logs each, naming a place in the request and why, never content, and in the same
 * transaction deletes the chat's `bound` rows but the model call's own (turn `turnId`, `step`),
 * so the dropped data is not sent again.
 */
function keepDrops(
  store: Store,
  threadId: string,
  turnId: string,
  step: number,
  metadata: ProviderMetadata | undefined,
): void {
  const transformations = metadata?.anthropic?.inputTransformations;
  if (!Array.isArray(transformations) || transformations.length === 0) return;
  store.transaction(() => {
    for (const entry of transformations)
      if (isRecord(entry))
        console.error(
          `continuation data dropped by the provider: chat ${threadId}, ${entry.type} at ${entry.path} (${entry.reason})`,
        );
    store.dropped(threadId, turnId, step);
  });
}

/**
 * Whether a failed call was the provider refusing the continuation data it was sent: a 400 with
 * Anthropic's diagnosis header, or a body with its text "Invalid `signature` in `thinking` block",
 * which live tests showed a corrupt signature brings even under `drop_block` and OpenRouter passes
 * on inside its own envelope. Anthropic advises matching only the sentence after it, "The block
 * is bound to a different conversation", for a block whose earlier content changed; the text
 * matched also covers a signature that is itself corrupt. Deleting every row of the model is right
 * for both: what was refused would be refused again, and a request without any thinking blocks is
 * always accepted.
 */
function refusedContinuation(error: unknown): boolean {
  if (!APICallError.isInstance(error) || error.statusCode !== 400) return false;
  return (
    error.responseHeaders?.["anthropic-thinking-prefix-mismatch"] !==
      undefined ||
    /invalid `?signature`? in `?thinking`? block/i.test(
      error.responseBody ?? "",
    )
  );
}

/**
 * The rest of a call's result record: its body (a saved one's file holds it instead), the runner's
 * note, whether a cap cut it, and an image it returned.
 */
function recordOf(
  outcome: ToolOutcome,
  savedAsFile: boolean,
): Pick<ToolResult, "result" | "note" | "cut" | "image"> {
  return {
    ...(!savedAsFile && { result: outcome.forModel }),
    ...(outcome.note !== undefined && { note: outcome.note }),
    ...(outcome.cut === true && { cut: true }),
    ...(outcome.image !== undefined && { image: outcome.image }),
  };
}

/** Whether a cap left out part of an output: the computer's on a stream, or the runner's on the result. */
function cutBy(outcome: ToolOutcome): boolean {
  return outcome.cut === true || outcome.forModel.length > 2 * OUTPUT_KEPT;
}

/**
 * What of the chat `threadId` the request shows whole, which `search_chats` leaves out:
 * every item from the first one it holds from the store on, and the member's latest input when a
 * checkpoint repeats it, which a stored message's position never is.
 */
function shownBy(request: ChatRequest, threadId: string): Shown {
  const { from, repeated } = heldItems(request);
  return { threadId, from, latest: repeated };
}

/** The agent's chats as the search tools reach them, from the chat `shown` is of. */
function chatsOf(
  store: Store,
  host: Host,
  threadId: string,
  base: ChatRequest,
): Chats {
  const { agentId, features } = host;
  const within = features.conversationSearch ? undefined : threadId;
  return {
    threadId,
    search: (terms, limit) =>
      store.searchChats(agentId, terms, limit, shownBy(base, threadId)),
    item: (itemId) => store.chatItem(agentId, itemId, within),
    neighbours: (thread, itemId, count) =>
      store.neighbours(thread, itemId, count, within),
    fileText: (fileId) =>
      Buffer.from(store.storedFile(fileId)?.data ?? []).toString(),
    modelResult: (itemId) => store.modelResult(itemId),
  };
}

/** Runs one tool call; a failure the tool did not foresee becomes a failed call, not a failed turn. */
async function runTool(
  hostTool: Runnable,
  input: unknown,
  call: Parameters<HostTool["run"]>[1],
  byUser: () => boolean,
): Promise<{ outcome: ToolOutcome; status: ToolItem["status"] }> {
  // Who stopped it: the member's Stop, or the turn reaching the most it keeps.
  const stopped = (): ToolOutcome => ({
    forModel: "",
    note: byUser()
      ? "The user stopped this call."
      : "The runner stopped this call: the turn reached the most it can keep.",
    result: null,
    error: null,
  });
  try {
    const outcome = await hostTool.run(input, call);
    if (call.signal.aborted)
      return {
        outcome: outcome.notStopped ? outcome : stopped(),
        status: "cancelled",
      };
    return { outcome, status: outcome.error === null ? "completed" : "failed" };
  } catch (error) {
    if (call.signal.aborted) return { outcome: stopped(), status: "cancelled" };
    const message = errorText(error);
    return {
      outcome: {
        forModel: message,
        output: message,
        result: null,
        error: message,
      },
      status: "failed",
    };
  }
}

/**
 * A call's whole output (what the model gets, before it is wrapped), kept whole or, when longer
 * than `MAX_BODY_LENGTH`, saved once as a file in the agent's computer and kept with the chat as
 * an attachment is: the item then holds the preview of what the user sees. A file that
 * cannot be written fails the call, which says so.
 */
async function keepOutput(
  outcome: ToolOutcome & { output: string },
  status: ToolItem["status"],
  itemId: string,
  computer: () => Promise<Computer>,
): Promise<{
  outcome: ToolOutcome & {
    output: string;
    saved?: { file: AgentFile; data: Uint8Array; text: string };
  };
  status: ToolItem["status"];
  size: number;
}> {
  const text = outcome.forModel;
  if (text.length <= MAX_BODY_LENGTH)
    return { outcome, status, size: text.length };
  const data = new TextEncoder().encode(text);
  const file: AgentFile = {
    id: randomUUID(),
    name: `${itemId}.txt`,
    path: `/workspace/outputs/${itemId}.txt`,
    size: data.length,
    mediaType: "text/plain",
  };
  try {
    await (await computer()).writeFile(file.path, data);
  } catch (error) {
    console.error(`output not saved: ${errorText(error)}`);
    const message =
      "The output was too long to send whole and could not be saved in the computer.";
    return {
      outcome: {
        forModel: message,
        output: message,
        result: null,
        error: message,
      },
      status: "failed",
      size: message.length,
    };
  }
  return {
    outcome: {
      ...outcome,
      output: bodyPreview(outcome.output),
      saved: { file, data, text },
    },
    status,
    size: text.length,
  };
}

/** Keeps a file the agent shared and adds its card to the turn. Call inside a transaction. */
function shareFile(
  store: Store,
  threadId: string,
  turnId: string,
  agentId: string,
  shared: NonNullable<ToolOutcome["shared"]>,
): void {
  const file: AgentFile = {
    id: randomUUID(),
    name: shared.name,
    path: shared.path,
    size: shared.data.length,
    mediaType: shared.mediaType,
  };
  store.saveFile(agentId, file, shared.data, threadId);
  const item: Item = { type: "sharedFile", id: randomUUID(), file };
  store.appendComplete(threadId, turnId, item);
}

/**
 * Adds a line to the turn for each change to the agent's memory or skills: after the tool call
 * that made it, naming that call's item (`callId`), since calls of one step end in any order and
 * the window cannot tell which made a line from its place; or after the turn's end for a background
 * review's. Call inside a transaction.
 */
export function changeLines(
  store: Store,
  threadId: string,
  turnId: string,
  changes: Change[],
  callId?: string,
): void {
  for (const change of changes) {
    const item: Item = {
      ...change,
      id: randomUUID(),
      ...(callId !== undefined && { callId }),
    };
    store.appendComplete(threadId, turnId, item);
  }
}

/** The text cut to the protocol's limit for its field. */
function clamp<T extends string | null>(text: T, length: number): T {
  return (text?.slice(0, length) ?? null) as T;
}

/**
 * The deepest a tool call's input may nest. SQLite's JSON functions read at most 1,000 levels and a
 * tool's input needs a few, so this leaves the stored events readable everywhere.
 */
const MAX_INPUT_DEPTH = 100;

/**
 * A model call's input as the runner keeps it: an object, or none (`{}`) with why the call is
 * refused when it nests past `MAX_INPUT_DEPTH`.
 */
function modelInput(input: unknown): {
  input: Record<string, unknown>;
  refused: Error | null;
} {
  if (depthOf(input) > MAX_INPUT_DEPTH)
    return {
      input: {},
      refused: new Error(
        `The input nests deeper than ${MAX_INPUT_DEPTH} levels.`,
      ),
    };
  return { input: isRecord(input) ? input : {}, refused: null };
}

/** How deep a JSON value nests: 0 for a scalar, 1 for an object or array of scalars. */
function depthOf(value: unknown): number {
  let deepest = 0;
  const stack: [unknown, number][] = [[value, 0]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [current, depth] = next;
    if (typeof current !== "object" || current === null) continue;
    deepest = Math.max(deepest, depth + 1);
    for (const child of Object.values(current)) stack.push([child, depth + 1]);
  }
  return deepest;
}

/**
 * What a model's call `part` runs and shows: the tool it names, its input (`given`, as the runner
 * keeps it) and its item's title, and why it does not run (`refused`) when the SDK or the runner
 * (`tooDeep`) refused it before. A `call_tool` is the routine or connector tool it
 * names, resolved and checked against that tool's own schema before its
 * card, its row or its run, which all show that tool (`unwrap`): a copy of its input is checked and
 * sent, and the call as the model made it is kept apart (`call`) for replay, unchanged. A tool
 * whose schema the runner cannot check runs with its item's server marked `unchecked`. One the
 * bridge refuses runs as a call that fails at once with the bridge's refusal, so its output goes
 * through the step allowance like any other. A `call_tool` naming no tool keeps the ID it gave as
 * its item's tool when that ID holds only a tool name's characters, else `call_tool`.
 */
function calledTool(
  part: Pick<
    Extract<TextStreamPart<ToolSet>, { type: "tool-call" }>,
    "toolName" | "input" | "invalid"
  >,
  given: Record<string, unknown>,
  tooDeep: Error | null,
  offered: Record<string, HostTool>,
  host: Host,
): {
  name: string;
  tool: Runnable | undefined;
  input: Record<string, unknown>;
  title: string;
  refused: Error | null;
  /** The call as the model made it. */
  made: NonNullable<ToolResult["call"]>;
  /** The same, kept apart for a call whose item shows another tool, and its size in characters. */
  call?: NonNullable<ToolResult["call"]>;
  callSize: number;
  unwrap?: { name: string; tool: Runnable; input: Record<string, unknown> };
} {
  const { toolName } = part;
  const refused =
    part.invalid === true ? new Error("refused by the SDK") : tooDeep;
  if (toolName !== CALL_TOOL) {
    const name = clamp(toolName, 128);
    const tool = offered[toolName];
    return {
      name,
      tool,
      input: given,
      title:
        tool === undefined || refused !== null
          ? `Use ${name}`
          : tool.title(given),
      refused,
      made: { tool: name, input: given },
      callSize: 0,
    };
  }
  const call = {
    tool: CALL_TOOL,
    input: tooDeep === null ? part.input : given,
  };
  const callSize = JSON.stringify(call.input)?.length ?? 0;
  const { tool, refusal, input } = resolveTool(
    host,
    given.id,
    isRecord(given.input) ? structuredClone(given.input) : {},
  );
  const name = tool === undefined ? idOf(given.id) : tool.id;
  const title = tool === undefined ? "Use a connector tool" : titleOf(tool.id);
  if (refused !== null)
    return {
      name,
      tool: tool?.tool,
      input,
      title,
      refused,
      made: call,
      call,
      callSize,
    };
  const runs: Runnable =
    tool !== undefined && refusal === undefined
      ? tool.tool
      : {
          title: () => title,
          ...(tool?.tool.server !== undefined && { server: tool.tool.server }),
          run: async () =>
            refusal ?? { forModel: "", result: null, error: title },
        };
  return {
    name,
    tool: runs,
    input,
    title: runs.title(input),
    refused: null,
    made: call,
    call,
    callSize,
    unwrap: { name, tool: runs, input },
  };
}

/** A routine call through the bridge still goes through its native Zod schema. */
function resolveTool(host: Host, id: unknown, input: Record<string, unknown>) {
  if (host.features.routines && typeof id === "string") {
    const routine = routineTools.get(id);
    if (routine) {
      const tool = { id, tool: routine };
      const parsed = routine.inputSchema.safeParse(input);
      return parsed.success
        ? { tool, input: parsed.data }
        : {
            tool,
            input,
            refusal: failed(
              "Didn't run: the input did not fit the tool.",
              invalidInput(parsed.error),
            ),
          };
    }
  }
  return { input, ...resolveCall(host.connectors(), id, input) };
}

/** A `call_tool`'s ID as its item's tool, when it holds only a tool name's characters. */
function idOf(id: unknown): string {
  return typeof id === "string" &&
    id.length <= MAX_TOOL_ID &&
    /^[A-Za-z0-9_.-]+$/.test(id)
    ? id
    : CALL_TOOL;
}

/**
 * What the model reads of a call the SDK refused before running it (`error`; undefined for a call
 * it runs): for input that does not fit the tool's schema, each field that failed and the rule it
 * broke, as Zod or the schema's own message words it, so it can fix the call; for a name no
 * tool has, the tools there are. The text is the runner's, read unwrapped, so it names fields by
 * the schema's names and never repeats a name, key or value the call gave, which the SDK's own
 * messages do.
 */
function refusalOf(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  if (NoSuchToolError.isInstance(error))
    return `No tool has that name, so nothing ran. Your tools: ${(error.availableTools ?? []).join(", ")}.`;
  const cause =
    InvalidToolInputError.isInstance(error) &&
    TypeValidationError.isInstance(error.cause)
      ? error.cause.cause
      : undefined;
  if (!(cause instanceof z.core.$ZodError))
    return "The call's input could not be read, so nothing ran.";
  return invalidInput(cause);
}

function invalidInput(cause: z.core.$ZodError): string {
  const lines = cause.issues.map(
    (issue) =>
      `- ${fieldOf(issue.path)}: ${issue.code === "unrecognized_keys" ? "it has fields the tool does not take." : issue.message}`,
  );
  return `The call did not fit the tool's input, so nothing ran:\n${lines.join("\n")}`;
}

/**
 * A field's path as the schema names it, such as `questions[4].header`; a key that is no plain
 * name, which only the call can have chosen, stands as `[…]`.
 */
function fieldOf(path: PropertyKey[]): string {
  const named = path.map((key, index) =>
    typeof key === "number"
      ? `[${key}]`
      : typeof key === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
        ? `${index === 0 ? "" : "."}${key}`
        : "[…]",
  );
  return named.join("") || "the input";
}

/** The thread's last activity once the turn ended: a silent turn shows none. */
function activityAfter(
  ending: TurnEnding,
  before: number,
  completedAt: number,
): number {
  return ending.status === "completed" && ending.silent ? before : completedAt;
}

/**
 * Ends a turn: completes every item it left open (with the text streamed into it in this process,
 * a running tool call as cancelled or interrupted, and a summary as failed), then the turn, without
 * its items, then clears the thread's active turn, and when it was interrupted gives back to waiting
 * the deliveries no request of it carried, and after Stop gives the member's waiting follow-ups back
 * to them, all in one transaction. Also settles turns a lost process left behind, whose open items
 * lost what streamed into them.
 */
export function finishTurn(
  store: Store,
  threadId: string,
  turnId: string,
  ending: TurnEnding,
  completedAt: number,
): void {
  const stopped =
    ending.status === "interrupted" && ending.reason === "user_cancelled"
      ? "cancelled"
      : "interrupted";
  store.transaction(() => {
    for (const item of store.openItems(turnId)) {
      store.append(threadId, {
        type: "item/completed",
        turnId,
        item:
          item.type === "toolCall"
            ? { ...item, status: stopped }
            : item.type === "compaction"
              ? { ...item, status: "failed" }
              : item,
      });
    }
    // The item events delivered the items already, so the turn is read without them.
    const header = store.turnHeader(turnId)?.turn;
    const thread = store.thread(threadId);
    if (header === undefined || thread === undefined)
      throw new Error(`no turn ${turnId}`);
    const turn = wokeKept(store, header, ending);
    store.append(threadId, {
      type: "turn/completed",
      turn: { ...turn, ...ending, completedAt },
    });
    // The turn's last reply, if it has one, is the thread's newest message.
    const reply = store.lastReply(turnId);
    store.append(threadId, {
      type: "thread/updated",
      thread: {
        ...thread,
        activeTurnId: null,
        failed: failedAfter(thread, ending),
        lastActivityAt: activityAfter(
          ending,
          thread.lastActivityAt,
          completedAt,
        ),
        ...(reply !== undefined && {
          lastMessage: lastMessage("agent", reply),
          replies: thread.replies + 1,
          repliers: withReplier(thread.repliers, "agent"),
        }),
      },
    });
    if (ending.status === "interrupted")
      giveBack(store, threadId, turnId, stopped);
  });
}

/** A failed thread waits on the member until opened. */
function failedAfter(thread: Thread, ending: TurnEnding): boolean {
  return (
    thread.failed ||
    (thread.ownerChatId !== undefined && ending.status === "failed")
  );
}

/**
 * The turn as it ends: an interrupted one without the items it gives back in its `woke`, which
 * goes once none is left, since the next wake names them; so one delivery never shows two markers.
 */
function wokeKept(
  store: Store,
  turn: Omit<Turn, "items">,
  ending: TurnEnding,
): Omit<Turn, "items"> {
  if (turn.woke === undefined || ending.status !== "interrupted") return turn;
  const returned = store.unsentItems(turn.id);
  const { woke, ...rest } = turn;
  const kept = woke.filter(({ itemId }) => !returned.includes(itemId));
  return kept.length > 0 ? { ...rest, woke: kept } : rest;
}

/** What an interrupted turn gives back as it ends; inside its transaction. */
function giveBack(
  store: Store,
  threadId: string,
  turnId: string,
  stopped: "cancelled" | "interrupted",
): void {
  // Stopped or lost before its model saw them, its deliveries wait again, so the next turn, or a
  // wake, carries them; a turn that failed keeps them, so a failing turn wakes no other.
  store.unclaimUnsent(turnId);
  // Stop leaves the member in charge: what they sent that waits goes back to their input field.
  // Any other end leaves it waiting, to start the next turn.
  if (stopped === "cancelled") returnFollowUps(store, threadId);
}

/**
 * What the user sees of a failed call: a code and a fixed message, never the provider's body. The
 * log gets the error's class, the HTTP status and the code, never the provider's text, which can
 * hold a key or the chat's content.
 */
function turnError(error: unknown): TurnError {
  const mapped = mapError(error);
  console.error(`model call failed: ${failureOf(error)}, ${mapped.code}`);
  return mapped;
}

function mapError(cause: unknown): TurnError {
  if (cause instanceof Stalled) {
    return {
      code: "provider_unreachable",
      message: "The model provider stopped responding.",
    };
  }
  if (!APICallError.isInstance(cause)) {
    return {
      code: "internal_error",
      message: "Something went wrong in the runner.",
    };
  }
  const status = cause.statusCode;
  if (outOfCredit(cause)) {
    return {
      code: "provider_out_of_credit",
      message:
        "The model provider's account is out of credit. Add credit there, then try again.",
    };
  }
  if (status === 401 || status === 403) {
    return {
      code: "provider_auth_failed",
      message: "The model provider did not accept the key.",
    };
  }
  if (status === 429) {
    return {
      code: "provider_rate_limited",
      message: "The model provider is limiting requests. Try again shortly.",
    };
  }
  if (isOverflow(cause)) {
    return {
      code: "context_too_long",
      message: "This chat is too long for the model.",
    };
  }
  if (status === undefined) {
    return {
      code: "provider_unreachable",
      message: "The model provider could not be reached.",
    };
  }
  return {
    code: "provider_error",
    message: "The model provider returned an error.",
  };
}
