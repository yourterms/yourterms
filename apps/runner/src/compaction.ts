// Compaction: the pointer pass, the summary, the rule for a summary request that does not fit, the
// summary after a pause and what the context meter shows (the runner's README, "Compaction"). The
// pass turns old tool outputs into one-line pointers with no model call; a summary replaces the chat
// before a kept part of whole rounds with a checkpoint the model writes, and rebuilds the start of
// the prompt with the current memory, skills and date. This file holds the rules; the loop
// (loop.ts) decides when they run and the store keeps what they decide.
import { randomUUID } from "node:crypto";
import type { ReasoningEffort, Thread } from "@yourterms/protocol";
import {
  APICallError,
  type LanguageModel,
  type ModelMessage,
  type SystemModelMessage,
  streamText,
  type ToolSet,
} from "ai";
import {
  type Baseline,
  type ConfiguredModel,
  type Counts,
  callSettings,
  charactersOf,
  characterTrigger,
  contextLimit,
  countsOf,
  estimate,
  logCall,
  supportsEffort,
  tokensOf,
} from "./counting.ts";
import { failureOf, patient, refusedForCredit } from "./model-call.ts";
import {
  type ChatRequest,
  dateOf,
  inertTags,
  isStartNotice,
  leftOutOutput,
  outputPointer,
  type Position,
  type Prompts,
  type Request,
  resultsInOrder,
  withoutContinuation,
} from "./prompt.ts";
import type { Clock, Models } from "./runner.ts";
import type { Store } from "./store.ts";

/**
 * The newest tool outputs a pointer pass leaves in the form already sent, whatever their size:
 * mid-turn the agent is usually working on its last few results.
 */
export const KEEP_NEWEST = 5;
/**
 * The shortest output, in characters, a pointer pass turns into its pointer: a shorter one, such as
 * "Mail sent, ID 781", says what happened in about the room its pointer would take.
 */
const POINTER_FROM = 2_000;
/**
 * How long without a model call leaves the provider's cache cold: the next turn starts with a
 * pointer pass, and a chat is summarised in the background once it has passed.
 */
export const IDLE_MS = 60 * 60 * 1000;
/**
 * The fewest tokens a chat holds after the pointer pass for a summary after a pause: a starting
 * point, to tune on what real summaries remove (the runner's README, "After a pause").
 */
const PAUSE_SUMMARY_FROM = 60_000;
/**
 * How much of the newest chat a summary keeps as it is, in whole rounds, so no tool call is kept
 * without its result.
 */
const KEPT_TOKENS = 15_000;

/**
 * The tokens of whole rounds a summary keeps: 15,000, or a quarter of the limit for a window so
 * small that 15,000 would leave no room (the small windows tests and hand trials use).
 */
export function keptTokens(model: ConfiguredModel): number {
  return Math.min(KEPT_TOKENS, Math.floor(contextLimit(model) / 4));
}

/** A prefix built from current sources, with their versions at the start of the read. */
export type Rebuilt = {
  prefix: SystemModelMessage[];
  connectors: string;
  learningRevision: number;
};

/**
 * One compaction with a summary, as stored: the requests after it start with `prefix`, then
 * `checkpoint` as a user message, then `latest` when the summary covered the member's latest
 * input, then the chat from `cut` on (prompt.ts).
 */
export type Compaction = {
  /** The first message kept, or the place just after the chat when none is. */
  cut: Position;
  /**
   * The checkpoint text, the summary, what was live when it was written (state.ts) and the kept
   * part's introduction.
   */
  checkpoint: string;
  /** The revision of the skill files read for this checkpoint, independent of later prefixes. */
  checkpointRevision?: number;
  /** The member's latest message or answer, whole, with its introduction, when before the cut. */
  latest?: string;
  /** The item `latest` repeats, present with it. */
  latestId?: string;
  /** The start of the prompt, rebuilt from current sources. */
  prefix: SystemModelMessage[];
  /** The model `prefix` was built for. */
  prefixModel: string;
  /** The fingerprint of the connector catalogue `prefix` was built from (bridge.ts). */
  connectors: string;
  /** Absent on checkpoints written before call inspection. */
  learningRevision?: number;
  /** The turn it happened in: notices of that turn and earlier ones are no longer sent. */
  turnId: string;
  /**
   * The start notice of the turn the summary happened in (a wake's or an empty Send's), when the cut
   * lies inside that turn: it holds rules for the rest of the turn, such as when a wake may end
   * without a reply, so every request sends it after the checkpoint for as long as the compaction
   * stands, whatever turns come after. Absent otherwise.
   */
  notice?: string;
  /** When it was stored. */
  at: number;
};

// ---- The pointer pass ----

/**
 * Turns the tool outputs `request` sends whole or as a preview, of 2,000 characters or more, into
 * their pointers, except the newest `newest` outputs and, while its results are not yet sent, the
 * model call `unsent`. An output before a summary's cut is not sent, so it stays as it is. Call
 * inside a transaction, so the choice is stored before the next request and a restart sends the
 * same bytes. Returns how many it changed. The continuation data bound to what it changed goes in
 * the same transaction: every later model call's (`Store.rewroteResult`).
 */
export function pointerPass(
  store: Store,
  threadId: string,
  request: ChatRequest,
  {
    newest,
    unsent,
  }: { newest: number; unsent?: { turnId: string; step: number } },
): number {
  const sent = new Set(request.results.map(({ itemId }) => itemId));
  const outputs = store
    .toolOutputs(threadId, store.compaction(threadId)?.cut.turnId)
    .filter(({ itemId }) => sent.has(itemId));
  const kept = new Set(
    (newest > 0 ? outputs.slice(-newest) : []).map(({ itemId }) => itemId),
  );
  let changed = 0;
  let first: { turnId: string; step: number } | undefined;
  for (const output of outputs) {
    if (
      output.form === "pointer" ||
      output.size < POINTER_FROM ||
      kept.has(output.itemId) ||
      (output.turnId === unsent?.turnId && output.step === unsent.step)
    )
      continue;
    store.savePointer(
      threadId,
      output.itemId,
      outputPointer(
        output.tool,
        output.size,
        output.itemId,
        output.file,
        output,
      ),
    );
    first ??= output;
    changed++;
  }
  if (first !== undefined)
    store.rewroteResult(threadId, first.turnId, first.step);
  return changed;
}

// ---- The kept part ----

/** Whether a message belongs to the round before it: a call's results, or the images it returned. */
function followsRound(message: ModelMessage): boolean {
  return (
    message.role === "tool" ||
    (message.role === "user" &&
      typeof message.content !== "string" &&
      message.content.some((part) => part.type === "image"))
  );
}

/**
 * Where each stored unit of the chat starts: a round (one model reply with its tool calls, their
 * results and images) or a member's message. A checkpoint, a repeated message and a notice start
 * none, so the kept part never starts at one.
 */
function unitStarts(request: ChatRequest): number[] {
  return request.messages.flatMap((message, index) =>
    request.positions[index] !== null && !followsRound(message) ? [index] : [],
  );
}

const tokensIn = (messages: ModelMessage[], model: ConfiguredModel) =>
  tokensOf(countsOf(messages, model), model);

/**
 * Where the kept part of `request` starts: the newest round always, then earlier whole rounds and
 * the member's messages between them, newest first, while they fit `keptTokens`.
 */
function keptStart(request: ChatRequest, model: ConfiguredModel): number {
  const starts = unitStarts(request);
  const newestRound = starts.findLast(
    (index) => request.messages[index]?.role === "assistant",
  );
  if (newestRound === undefined) return request.messages.length;
  let start = newestRound;
  let kept = tokensIn(request.messages.slice(start), model);
  for (const index of starts.filter((at) => at < newestRound).reverse()) {
    const more = tokensIn(request.messages.slice(index, start), model);
    if (kept + more > keptTokens(model)) break;
    kept += more;
    start = index;
  }
  return start;
}

/** Whether a stored message of the chat lies before `index`: something a summary would replace. */
function storedBefore(request: ChatRequest, index: number): boolean {
  return request.positions
    .slice(0, index)
    .some((position) => position !== null);
}

// ---- The summary ----

export type SummaryRun = {
  store: Store;
  threadId: string;
  turnId: string;
  /**
   * The chat's request as stored now, after any pointer pass, as the turn's model is sent it,
   * with its continuation data, which the kept part is measured with and the summary request
   * leaves out.
   */
  request: ChatRequest;
  /** Rebuild for a different reader or after a deletion. */
  reread: (model: string) => ChatRequest;
  /** The turn's model, whose limit sizes the kept part. */
  model: ConfiguredModel;
  /** The selected model, or a larger previous model for earlier history only. */
  summarizer: {
    model: Exclude<LanguageModel, string>;
    entry: ConfiguredModel;
    /** A previous model may summarise at most through this turn. */
    through?: string;
    effort?: ReasoningEffort;
    clock: Clock;
  };
  /** The tools as last sent, without `execute`, so a call the model makes runs nothing. */
  tools: ToolSet | undefined;
  /** Their characters as JSON. */
  toolCharacters: number;
  prompts: Pick<
    Prompts,
    | "compact"
    | "checkpoint"
    | "kept"
    | "latestMessage"
    | "wake"
    | "resume"
    | "continued"
  >;
  /** The checkpoint's block on what was live (state.ts). */
  state: () => Promise<string>;
  rebuildPrefix: () => Promise<Rebuilt>;
  /** Aborted by Stop. */
  signal: AbortSignal;
  now: () => number;
  /** Shows the chat line also when nothing lies before the kept part (Compact). */
  always: boolean;
  /** A summary after a pause, outside any turn: the chat shows no line for it. */
  background?: true;
};

export type SummaryOutcome =
  | { outcome: "compacted" }
  /** Nothing lies before the kept part, so there is nothing to summarise. */
  | { outcome: "nothing" }
  /**
   * The summary failed, twice or once for want of credit (`attempts`), or Stop ended it; `error` is
   * the last call's error, if any.
   */
  | { outcome: "failed"; error: unknown };

/**
 * Only a smaller model may need its predecessor to condense earlier history. A stop, a failed
 * turn or a message posted since that call can introduce work the previous provider has never
 * seen. Require the previous call to be the last turn before this one (the last turn for a
 * background summary). A new branch has an inherited prefix, no call and no earlier local turn.
 */
export function summarizerOf(
  store: Store,
  threadId: string,
  model: ConfiguredModel,
  models: Models,
  cacheKey: string,
  clock: Clock,
  effort?: ReasoningEffort,
  current?: { turnId: string; branch?: ChatRequest["branchSource"] },
): SummaryRun["summarizer"] {
  const usage = store.usage(threadId);
  const branch = usage ? undefined : current?.branch;
  const previous = usage?.baseline ?? branch;
  const through = usage?.turnId ?? branch?.id;
  const entry =
    models.list.find(
      (candidate) =>
        through !== undefined &&
        candidate.id === previous?.modelId &&
        contextLimit(candidate) > contextLimit(model) &&
        supportsEffort(candidate, previous.effort) &&
        store.latestTurnId(threadId, current?.turnId) === usage?.turnId &&
        (!branch || store.inspections.hasReply(branch.threadId, branch.id)),
    ) ?? model;
  return {
    model: models.languageModel(entry.id, cacheKey),
    clock,
    entry,
    effort: entry.id === model.id ? effort : previous?.effort,
    through: entry.id === model.id ? undefined : through,
  };
}

// A checkpoint and the input repeated with it have no position but belong to the
// stored history. The rest are turn or thread notices.
function inHistory(request: ChatRequest, index: number) {
  return (
    Boolean(request.positions[index]) ||
    (request.checkpoint && index === 0) ||
    index === request.repeated
  );
}

// Stripping notices can leave an assistant message first or merge separate turns.
function separateReply(chat: ChatRequest, message: ModelMessage) {
  const previous = chat.messages.at(-1)?.role;
  if (
    message.role === "assistant" &&
    (previous === undefined || previous === "assistant")
  ) {
    chat.messages.push({
      role: "user",
      content: "Runner notice. Earlier turn follows.",
    });
    chat.positions.push(null);
  }
}

function historyForSummary(run: SummaryRun, request: ChatRequest, end: number) {
  // Images and answers each occupy one message even when replaced by a notice.
  // Size the cut for the new model, but render those older items for their reader.
  return request.positions.some(
    (p, index) => index < end && (p?.notice || p?.delivery !== undefined),
  )
    ? run.reread(run.summarizer.entry.id)
    : request;
}

/**
 * On a handoff, send only stored history to the previous model. The current prefix, tool
 * catalogue and turn notices can all contain fresh information, including a routine's edited
 * instructions. Keep the checkpoint and its repeated input. Remap their positions along with the
 * member's latest input so the cut, overflow handling and inspection all use the same messages.
 */
function summaryInput(run: SummaryRun, request: ChatRequest) {
  const start = keptStart(request, run.model);
  const { through } = run.summarizer;
  if (!through) return { request, start };
  const chat: ChatRequest = {
    ...request,
    instructions: [],
    messages: [],
    positions: [],
    latest: null,
    repeated: undefined,
  };
  // A chat without an assistant round would otherwise be summarised in full.
  const end = Math.min(
    start,
    request.positions.findLastIndex((p) => p?.turnId === through) + 1,
  );
  const earlier = historyForSummary(run, request, end);
  let kept = 0;
  for (const index of request.messages.keys()) {
    if (!inHistory(request, index)) continue;
    const source = index < end ? earlier : request;
    const message = source.messages[index] as ModelMessage;
    // Label starts only in the summary so the cut stays on the first kept item.
    if (index < end) separateReply(chat, message);
    const at = chat.messages.length;
    if (index === request.repeated) chat.repeated = at;
    if (index === request.latest?.index)
      chat.latest = { ...request.latest, index: at };
    chat.messages.push(message);
    chat.positions.push(source.positions[index] ?? null);
    if (index < end) kept = chat.messages.length;
  }
  return { request: chat, start: kept };
}

/**
 * Summarises the chat before its kept part, with the chat line "Compacting context…" from the
 * summary call's start. A failed summary is asked for once more, unless the provider refused it for
 * want of credit; an accepted one is stored
 * in one transaction with the line's end, and a failed one stores nothing. Stop leaves the line
 * open for the turn's end to close as failed.
 */
export async function summarise(run: SummaryRun): Promise<SummaryOutcome> {
  const { store, threadId, turnId } = run;
  const { request, start } = summaryInput(run, run.request);
  const nothing = !storedBefore(request, start);
  if (nothing && !run.always) return { outcome: "nothing" };
  const id = randomUUID();
  const line = (
    status: "running" | "completed" | "failed",
    nothing = false,
  ) => {
    // A summary after a pause shows none: no turn holds it, and the member is away.
    if (run.background) return;
    store.append(threadId, {
      type: status === "running" ? "item/started" : "item/completed",
      turnId,
      item: {
        type: "compaction",
        id,
        status,
        ...(nothing && { nothingToSummarise: true as const }),
      },
    });
  };
  store.transaction(() => line("running"));
  if (nothing) {
    // The member's Compact found nothing to summarise, which the line says.
    store.transaction(() => line("completed", true));
    return { outcome: "nothing" };
  }
  const source = run.summarizer.through
    ? { ...run, request, tools: undefined, toolCharacters: 0 }
    : run;
  const outcome = await attempts(source, start, (empty) =>
    line("completed", empty),
  );
  if (outcome.outcome === "failed" && !run.signal.aborted)
    store.transaction(() => line("failed"));
  return outcome;
}

/**
 * Run the next turn's pointer pass after a pause. Return the resulting request, the number
 * of outputs changed and whether the chat is still worth a background summary. An early
 * summary marked `due` runs whatever the pass removed. Otherwise measure the chat after the
 * pass and summarise at 60,000 tokens or half the model's limit, whichever is less.
 */
export function passAfterPause(
  store: Store,
  threadId: string,
  {
    reread,
    model,
    toolCharacters,
    baseline,
    due,
  }: {
    /** Whether a summary follows whatever the pass removed. */
    due: boolean;
    /** The chat's request as stored now, as the next turn on `model` would send it. */
    reread: () => ChatRequest;
    model: ConfiguredModel;
    toolCharacters: number;
    /** The chat's baseline (`Usage`), which the estimate starts from while it applies. */
    baseline: Baseline | undefined;
  },
): { request: ChatRequest; passed: number; worth: boolean } {
  const { before, passed } = store.transaction(() => {
    const before = reread();
    const passed = pointerPass(store, threadId, before, {
      newest: KEEP_NEWEST,
    });
    return { before, passed };
  });
  const request = passed === 0 ? before : reread();
  return {
    request,
    passed,
    worth:
      due ||
      estimate(request, toolCharacters, model, baseline) >=
        Math.min(PAUSE_SUMMARY_FROM, contextLimit(model) / 2),
  };
}

/**
 * Up to two attempts at a summary, each one request on the wire, the second never after a refusal for
 * want of credit; an accepted one is stored with `end`. Stop leaves the line for the turn's end to
 * close.
 */
async function attempts(
  run: SummaryRun,
  from: number,
  end: (nothing?: boolean) => void,
): Promise<SummaryOutcome> {
  let { request } = run;
  let start = from;
  const fitting = {
    instruction: run.prompts.compact,
    summarizer: run.summarizer.entry,
    toolCharacters: run.toolCharacters,
  };
  let summaryRequest = summaryRequestOf(request, start, fitting);
  const headings = headingsOf(run.prompts.compact);
  let error: unknown;
  for (const _ of [1, 2]) {
    ({ request, start, summaryRequest } = current(
      run,
      { request, start, summaryRequest },
      fitting,
    ));
    if (request !== run.request && !storedBefore(request, start)) {
      run.store.transaction(() => end(true));
      return { outcome: "nothing" };
    }
    const failure = await attempt(run, request, start, summaryRequest, {
      headings,
      end,
    });
    if (failure === null) return { outcome: "compacted" };
    if (failure !== undefined) {
      error = failure;
      // Refused as too long although the estimate let it through: it does not fit, so the next
      // attempt is made to fit in two thirds of what was refused.
      if (isOverflow(failure))
        summaryRequest = summaryRequestOf(request, start, {
          ...fitting,
          refused: summaryRequest,
        });
    }
    // Stop leaves the line for the turn's end to close.
    if (run.signal.aborted) return { outcome: "failed", error: undefined };
    // An account out of credit refuses every attempt alike: no second one is made.
    if (refusedForCredit(error)) return { outcome: "failed", error };
  }
  return { outcome: "failed", error };
}

/**
 * One summary attempt: null once its summary is kept; the error its request failed with, logged
 * unless Stop aborted it; undefined for a summary that came back but was not kept.
 */
async function attempt(
  run: SummaryRun,
  request: ChatRequest,
  start: number,
  summaryRequest: ReturnType<typeof summaryRequestOf>,
  { headings, end }: { headings: string[]; end: () => void },
): Promise<unknown> {
  try {
    const summary = await summaryOf(run, request, summaryRequest, headings);
    return summary !== null &&
      (await keep(run, request, start, summary, end, summaryRequest.leftOut))
      ? null
      : undefined;
  } catch (failure) {
    if (!run.signal.aborted) logFailure(failure);
    return failure;
  }
}

/**
 * A summary attempt's request, its kept part and its summary request, read again when a message was
 * deleted since the request was built, so the attempt never sends it.
 */
function current(
  run: SummaryRun,
  attempt: {
    request: ChatRequest;
    start: number;
    summaryRequest: ReturnType<typeof summaryRequestOf>;
  },
  fitting: Parameters<typeof summaryRequestOf>[2],
) {
  if (attempt.request.builtAt === run.store.deletions) return attempt;
  const { request, start } = summaryInput(run, run.reread(run.model.id));
  return {
    request,
    start,
    summaryRequest: summaryRequestOf(request, start, fitting),
  };
}

/**
 * Stores the compaction an accepted summary makes, in one transaction with `end`, the line's end.
 * Stop or the removal of one of the source turns invalidates the attempt.
 */
async function keep(
  run: SummaryRun,
  request: ChatRequest,
  start: number,
  summary: string,
  end: () => void,
  leftOut: LeftOut | undefined,
): Promise<boolean> {
  if (run.signal.aborted) return false;
  const [rebuilt, state] = await Promise.all([
    run.rebuildPrefix(),
    run.state(),
  ]);
  if (run.signal.aborted) return false;
  // A deleted source may include the cut itself. A dangling cut would read every earlier turn.
  if (
    request.builtAt !== run.store.deletions &&
    [...request.dates.keys()].some((id) => !run.store.turnHeader(id))
  )
    return false;
  const compaction = compactionOf(
    run,
    request,
    start,
    summary,
    rebuilt,
    state,
    leftOut,
  );
  run.store.transaction(() => {
    run.store.saveCompaction(run.threadId, compaction);
    // A checkpoint can include freshly read files, even after a pause with no new turn.
    // Only the next successful reply can establish a new handoff boundary.
    const usage = run.store.usage(run.threadId);
    if (usage?.turnId)
      run.store.saveUsage(run.threadId, { ...usage, turnId: undefined });
    // What the chat sends no longer holds what came before the cut, which bound data needs.
    run.store.summarised(run.threadId, compaction.cut.turnId);
    end();
  });
  return true;
}

/** The compaction a summary makes of `request`, its kept part starting at `start`. */
function compactionOf(
  run: SummaryRun,
  request: ChatRequest,
  start: number,
  summary: string,
  rebuilt: Rebuilt,
  state: string,
  leftOut: LeftOut | undefined,
): Compaction {
  const { prompts } = run;
  const kept = start < request.messages.length;
  const checkpoint = [
    prompts.checkpoint,
    // A summary that quotes the runner's tags can neither end its block nor fake one of them.
    `<compacted-summary>\n${inertTags(summary)}\n</compacted-summary>`,
    // Said by the runner, so it holds whether or not the summary names the span.
    ...(leftOut === undefined ? [] : [notCovered(leftOut)]),
    ...(state === "" ? [] : [state]),
    ...(kept ? [prompts.kept] : []),
  ].join("\n\n");
  const { latest } = request;
  const repeat = latest !== null && latest.index < start ? latest : undefined;
  return {
    // The first kept item's ID, when the message holds one, lets a fork tell whether its message
    // is at or after the cut (Store.saveFork).
    cut: kept
      ? (({ turnId, index, itemId }: Position) => ({
          turnId,
          index,
          ...(itemId !== undefined && { itemId }),
        }))(request.positions[start] as Position)
      : {
          turnId: run.turnId,
          index: request.positions.filter(
            (position) => position?.turnId === run.turnId,
          ).length,
        },
    checkpoint,
    // Both reads started together. A prefix refresh leaves the checkpoint's files in place.
    checkpointRevision: rebuilt.learningRevision,
    // The member's latest input stays whole, as the chat sent it, with its introduction; one
    // an earlier checkpoint repeated is repeated as it was, introduction and all. The runner
    // refused it above the step allowance, which is at most half the free window, so it fits.
    ...(repeat !== undefined && {
      latest:
        request.positions[repeat.index] === null
          ? repeat.text
          : `${prompts.latestMessage}\n\n${repeat.text}`,
      ...(repeat.itemId !== undefined && { latestId: repeat.itemId }),
    }),
    ...rebuilt,
    prefixModel: run.model.id,
    turnId: run.turnId,
    ...(noticeOf(request, start, run) ?? {}),
    at: run.now(),
  };
}

/**
 * The start notice the request sent for the turn the summary happens in, when the cut `start` lies
 * inside that turn after its first message, where the request no longer sends the turn's own
 * notice (`startNotice` in prompt.ts): the nearest one before the cut, as long as the messages
 * before it are still that turn's or the runner's. A cut at the turn's first message keeps the
 * whole turn, whose notice the request sends again in its place.
 */
function noticeOf(
  request: ChatRequest,
  start: number,
  run: SummaryRun,
): { notice: string } | undefined {
  const cut = request.positions[start];
  if (
    cut === null ||
    cut === undefined ||
    cut.turnId !== run.turnId ||
    cut.index === 0
  )
    return undefined;
  for (let index = start - 1; index >= 0; index--) {
    const position = request.positions[index];
    if (position !== null && position?.turnId !== run.turnId) return undefined;
    const content = request.messages[index]?.content;
    if (
      position === null &&
      typeof content === "string" &&
      isStartNotice(content, run.prompts)
    )
      return { notice: content };
  }
  return undefined;
}

/**
 * The summary request: the chat before the kept part, the previous checkpoint included, then the
 * instruction, made to fit the summarizer. When it does not fit, every tool output in it
 * becomes a pointer that warns the call may have had effects, the newest included, and the images
 * calls returned are left out; when it still does not, the oldest exchanges after the previous
 * checkpoint are left out, never that checkpoint or the member's latest message or answer, and a
 * note in their place names the span, for the summary to say it does not cover it.
 */
export function summaryRequestOf(
  request: ChatRequest,
  start: number,
  {
    instruction,
    summarizer,
    toolCharacters,
    refused,
  }: {
    instruction: string;
    summarizer: ConfiguredModel;
    toolCharacters: number;
    /**
     * A request for the same summary the provider refused as too long: the provider's limit is
     * not known and one retry is left, so this one is made at most two thirds of it.
     */
    refused?: Request;
  },
): Request & { leftOut?: LeftOut } {
  const { instructions } = request;
  const build = (messages: ModelMessage[]): Request => ({
    instructions,
    messages: [...messages, { role: "user", content: instruction }],
  });
  const { below, characters } = fitLimits(summarizer, toolCharacters, refused);
  const rest = countsOf(
    [...instructions, { role: "user", content: instruction }],
    summarizer,
  );
  // The chat as the turn sent it, measured with its continuation data for the kept part, but
  // without that data, which a summary request sends none of.
  const chat = withoutContinuation(request.messages.slice(0, start));
  const { total, set, present } = tally(
    chat,
    { ...rest, tool: rest.tool + toolCharacters },
    summarizer,
  );
  const fits = () =>
    tokensOf(total, summarizer) < below && total.chat + total.tool < characters;
  if (fits()) return build(chat);
  // The chat by place, so a left-out exchange is found by its messages' places.
  const resultOf = resultsInOrder(request);
  for (const [index, message] of chat.entries()) {
    const slot = withPointers(message, resultOf);
    if (slot !== message) set(index, slot);
  }
  if (fits()) return build(present());
  const starts = unitStarts(request).filter((index) => index < start);
  const latest = request.latest?.index;
  let first: number | undefined;
  let span: LeftOut | undefined;
  const omitted = new Set<number>();
  for (const [order, from] of starts.entries()) {
    const to = starts[order + 1] ?? start;
    // The unit that holds the member's latest message or answer is never left out.
    if (latest !== undefined && latest >= from && latest < to) continue;
    for (let index = from; index < to; index++) {
      set(index, null);
      omitted.add(index);
    }
    first ??= from;
    span = spanOf(request, first, from, omitted);
    set(first, { role: "user", content: leftOutNote(span) });
    if (fits()) break;
  }
  return { ...build(present()), ...(span !== undefined && { leftOut: span }) };
}

/**
 * What a summary request must stay under: the summarizer's token limit and, behind OpenRouter, its
 * character trigger (`characterTrigger`); after a refusal, also at most two thirds of the refused
 * request in both.
 */
function fitLimits(
  summarizer: ConfiguredModel,
  toolCharacters: number,
  refused: Request | undefined,
): { below: number; characters: number } {
  const shrunk = (size: number) => Math.floor((size * 2) / 3) + 1;
  if (refused === undefined)
    return {
      below: contextLimit(summarizer),
      characters: characterTrigger(summarizer) ?? Number.POSITIVE_INFINITY,
    };
  return {
    below: Math.min(
      contextLimit(summarizer),
      shrunk(estimate(refused, toolCharacters, summarizer, undefined)),
    ),
    characters: Math.min(
      characterTrigger(summarizer) ?? Number.POSITIVE_INFINITY,
      shrunk(charactersOf(refused, toolCharacters)),
    ),
  };
}

/**
 * `messages` as slots a summary request is made of, each counted once, and `total`, their counts
 * with `rest`'s: `set` replaces a slot, or leaves it out with null, and updates the total.
 */
function tally(messages: ModelMessage[], rest: Counts, model: ConfiguredModel) {
  const none = { chat: 0, tool: 0, images: 0 };
  const total = { ...rest };
  const slots: (ModelMessage | null)[] = [];
  const counted: Counts[] = [];
  const set = (index: number, slot: ModelMessage | null) => {
    const before = counted[index] ?? none;
    const after = slot === null ? none : countsOf([slot], model);
    total.chat += after.chat - before.chat;
    total.tool += after.tool - before.tool;
    total.images += after.images - before.images;
    slots[index] = slot;
    counted[index] = after;
  };
  for (const [index, message] of messages.entries()) set(index, message);
  return {
    total,
    set,
    present: () => slots.filter((slot) => slot !== null),
  };
}

/** The exchanges a summary request leaves out: their span by date, and the first item's ID. */
type LeftOut = {
  from: string;
  to: string;
  firstItemId: string;
  omitted: Set<number>;
};

function spanOf(
  request: ChatRequest,
  first: number,
  last: number,
  omitted: Set<number>,
): LeftOut {
  const day = (index: number) => {
    const turnId = request.positions[index]?.turnId;
    const date = turnId === undefined ? undefined : request.dates.get(turnId);
    return date === undefined ? "?" : dateOf(date);
  };
  return {
    from: day(first),
    to: day(last),
    firstItemId: request.positions[first]?.itemId ?? "",
    omitted,
  };
}

/** What the checkpoint says of exchanges its summary request left out, whatever the summary says. */
function notCovered({ from, to, firstItemId }: LeftOut): string {
  // How to reach the span, or what to do when it cannot be reached, is the checkpoint text's.
  return `This summary does not cover the conversation from ${from} to ${to}, which was too long to include when it was written; it begins at the item ID ${firstItemId}.`;
}

/**
 * A message as a summary request that does not fit sends it: a call's results as pointers with a
 * warning, the images calls returned left out (null), anything else as it is.
 */
function withPointers(
  message: ModelMessage,
  resultOf: ReturnType<typeof resultsInOrder>,
): ModelMessage | null {
  if (message.role === "tool")
    return {
      ...message,
      content: message.content.map((part) => leftOut(part, resultOf)),
    };
  return followsRound(message) ? null : message;
}

/** A tool result as a summary request that does not fit sends it: its pointer with a warning. */
function leftOut<Part extends { type: string }>(
  part: Part,
  resultOf: ReturnType<typeof resultsInOrder>,
): Part {
  if (part.type !== "tool-result") return part;
  const result = part as Part & {
    toolCallId: string;
    toolName: string;
    output: unknown;
  };
  const sent = resultOf(result.toolCallId);
  // A request's answer is the member's own words, not a tool's output: it stays as it is.
  if (sent?.output === undefined) return part;
  return {
    ...result,
    output: {
      type: "text",
      value: leftOutOutput(result.toolName, sent.output.size, sent.itemId),
    },
  };
}

/**
 * The notice that stands for the exchanges left out of a summary request: their span by date, and
 * the ID of the first item left out, where `read_chat_item` starts reading them back.
 */
function leftOutNote({ from, to, firstItemId }: LeftOut): string {
  // A tag of the runner's own, which outside content cannot write (`outsideContent`).
  return `<conversation_left_out from="${from}" to="${to}" first_item_id="${firstItemId}">This part of the conversation is left out of this request because the request was too long.</conversation_left_out>`;
}

/**
 * One summary call: the summary request to the summarizer with its output cap and nothing else
 * set. Returns the summary, or null when the call ended at its cap or wrote no text.
 */
async function summaryOf(
  run: SummaryRun,
  chat: ChatRequest,
  request: ReturnType<typeof summaryRequestOf>,
  headings: string[],
): Promise<string | null> {
  const result = streamText({
    model: patient(run.summarizer.model, {
      retries: 0,
      clock: run.summarizer.clock,
      fresh: () => chat.builtAt === run.store.deletions,
      inspect: (params) =>
        run.store.inspections.start(
          {
            kind: "summary",
            threadId: run.threadId,
            turnId: run.turnId,
            model: run.summarizer.entry,
            request: chat,
            ...(request.leftOut && {
              omit: {
                indices: request.leftOut.omitted,
                note: leftOutNote(request.leftOut),
              },
            }),
          },
          params,
          run.now,
        ),
    }),
    instructions: request.instructions,
    messages: request.messages,
    allowSystemInMessages: true,
    ...(run.tools !== undefined && { tools: run.tools }),
    ...callSettings(run.summarizer.entry, run.summarizer.effort),
    // Each attempt is one request on the wire; the contract allows two.
    maxRetries: 0,
    abortSignal: run.signal,
    // The SDK would print the whole error, request included; the log gets its class only.
    onError: () => {},
  });
  let text = "";
  let finish: string | null = null;
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type === "text-delta") text += part.text;
    if (part.type === "finish-step")
      logCall({
        chatId: run.threadId,
        kind: "summary",
        modelId: run.summarizer.entry.id,
        estimate: estimate(
          request,
          run.toolCharacters,
          run.summarizer.entry,
          undefined,
        ),
        usage: part.usage,
      });
    if (part.type === "finish") finish = part.finishReason;
  }
  if (run.signal.aborted || finish === null) return null;
  return accepted(text, finish, headings);
}

/** The summary a finished call wrote, or null with a log line when it is not one. */
function accepted(
  text: string,
  finish: string,
  headings: string[],
): string | null {
  if (finish === "content-filter") {
    console.error("compaction failed: a content filter cut the summary");
    return null;
  }
  if (finish === "length") {
    console.error("compaction failed: the summary reached its output cap");
    return null;
  }
  if (text.trim() === "") {
    console.error("compaction failed: the summary was empty");
    return null;
  }
  // A refusal, an answer to the member or text a content filter cut lacks the summary's parts.
  let next = 0;
  for (const line of text.split("\n"))
    if (titleOf(line) === headings[next]) next++;
  if (next < headings.length) {
    console.error("compaction failed: the summary lacks its headings");
    return null;
  }
  return text.trim();
}

/**
 * The headings a summary must have, in order: those of the instruction, as `titleOf` reads them,
 * so a summary that numbers or marks them otherwise, or writes them in other case, still has them.
 */
function headingsOf(instruction: string): string[] {
  return instruction
    .split("\n")
    .filter((line) => line.startsWith("#"))
    .map(titleOf);
}

/** A line as a title: lowercase, without the marks around it and the number before it. */
function titleOf(line: string): string {
  return line.toLowerCase().replace(/^[#*\s]*(?:\d+[.)]\s*)?|[#*\s]*$/g, "");
}

/** One log line with the error's class and HTTP status, never the provider's text. */
function logFailure(error: unknown): void {
  console.error(`compaction failed: ${failureOf(error)}`);
}

// ---- The meter ----

/**
 * The thread's `context` for `model`: `tokens` against its limit, the model's published window,
 * the room it keeps for the reply, the window less the most our route lets the model read (none
 * where the published window holds the input alone, as Google's), and our output cap.
 * `characters` are those of the request as sent with its reply so far, the tool definitions'
 * included, which the limit behind OpenRouter counts. The agent's `compactAt` is not in it: the
 * client applies it, so changing it writes only the agent.
 */
export function contextOf(
  characters: number,
  model: ConfiguredModel,
  tokens: number,
): NonNullable<Thread["context"]> {
  const window = model.publishedWindow ?? model.contextWindow;
  return {
    tokens,
    limit: limitFor(characters, model, tokens),
    window,
    reply: Math.max(0, window - (model.contextWindow - model.maxTokens)),
    output: model.maxTokens,
  };
}

/**
 * The meter's limit, the chat's effective compaction point for its model: the token limit, or, when
 * OpenRouter's character limit is nearer, the tokens at which the chat compacts at its
 * present characters per token, so `tokens ÷ limit` is the character share and reaches 1 where
 * compaction starts.
 */
function limitFor(
  characters: number,
  model: ConfiguredModel,
  tokens: number,
): number {
  const limit = contextLimit(model);
  const trigger = characterTrigger(model);
  if (trigger === undefined || tokens === 0) return limit;
  const share = characters / trigger;
  return share > tokens / limit
    ? Math.max(1, Math.floor(tokens / share))
    : limit;
}

// ---- After a provider's "too long" ----

/**
 * Wording that names a context bound being exceeded, as DeepSeek Harness's classifier matches it,
 * and Anthropic's and Google's own. OpenAI's ("Your input exceeds the context window of this
 * model", `context_length_exceeded`) and Mistral's ("too large for model with … maximum context
 * length") match the classifier's.
 */
const OVERFLOW_WORDING = [
  /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i,
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i,
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i,
  /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i,
  /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i,
  // Anthropic's own API: "prompt is too long: 1000125 tokens > 1000000 maximum".
  /\bprompt is too long:/i,
  // Google's Gemini API: "The input token count (1048590) exceeds the maximum number of tokens
  // allowed (1048576)."
  /\binput token count\b.{0,40}\bexceeds the maximum number of tokens allowed\b/i,
];

/** Whether a failed model call was the provider refusing a request too long for the model. */
export function isOverflow(error: unknown): boolean {
  if (!APICallError.isInstance(error)) return false;
  const body = error.responseBody ?? "";
  return (
    error.statusCode === 413 || OVERFLOW_WORDING.some((test) => test.test(body))
  );
}
