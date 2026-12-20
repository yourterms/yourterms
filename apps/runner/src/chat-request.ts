// A chat's request to its model, built from the store: the prefix (the prompts, the agent's memory,
// skills and connectors) and the turns with their notices. A turn, a background review, the summary
// after a pause and the meter all read it.

import {
  type AgentFeatures,
  type Item,
  isThreadParent,
  type Language,
  type MessageRef,
  type Thread,
  type Turn,
} from "@yourterms/protocol";
import type { SystemModelMessage } from "ai";
import { type Catalogue, connectorNotice } from "./bridge.ts";
import type { Rebuilt } from "./compaction.ts";
import type { Computer } from "./computer-types.ts";
import type { ConfiguredModel } from "./counting.ts";
import { memoryBlock } from "./memory.ts";
import {
  assembleRequest,
  renderNotices,
  reportsInChat,
  requestPrefix,
  systemText,
} from "./prompt.ts";
import { RequestError } from "./request-error.ts";
import type { Core } from "./runner.ts";
import { checkpointSkill, skillDirectory } from "./skills.ts";
import { stateForCheckpoint, withoutCheckpointSkills } from "./state.ts";
import type { Store, TurnInContext } from "./store.ts";

export type ChatRequests = ReturnType<typeof chatRequests>;

/** Snapshot at the start of a reply, including a queued message, wake or scheduled run. */
export type AgentSetup = { features: AgentFeatures; instructions: string };

export function chatRequests({
  store,
  prompts,
  host,
  locale,
}: Pick<Core, "store" | "prompts" | "host"> & { locale: string }) {
  function featuresOf(agentId: string): AgentFeatures {
    const agent = store.agent(agentId);
    if (agent === undefined) throw new Error(`no agent ${agentId}`);
    return agent.features;
  }

  function setupOf(agentId: string): AgentSetup {
    return {
      features: featuresOf(agentId),
      instructions: store.instructions(agentId),
    };
  }

  /**
   * A chat's prefix from current sources: the prompt texts loaded at start with the language part
   * `language` picks, the agent's memory and skills read from its computer now, the connector list
   * of `catalogue` (bridge.ts) and the date of `startedAt`, with the catalogue's fingerprint.
   */
  async function prefixFrom(
    thread: Thread,
    startedAt: number,
    language: Language | null,
    catalogue: Catalogue,
    { features, instructions }: AgentSetup,
  ): Promise<Rebuilt> {
    const prefix = requestPrefix({
      base: systemText(prompts, language, instructions),
      memoryAndSkills:
        features.memory || features.skills
          ? await memoryAndSkills(
              await host.computers.forAgent(thread.agentId),
              features,
            )
          : "",
      connectors: catalogue.directory,
      startedAt,
      locale,
    });
    return { prefix, connectors: catalogue.fingerprint };
  }

  /**
   * The language whose part the chat's prefix in use holds, the member's latest choice there, for
   * work no connection started; null, the agent's choice, when it holds none. It looks for the part
   * alone, so a prefix written before a release of the base prompt or computer text still reads.
   */
  function languageOf(threadId: string): Language | null {
    const base = (store.compaction(threadId)?.prefix ??
      store.prefix(threadId))?.[0]?.content;
    const fixed = Object.keys(prompts.language).filter(
      (key): key is Language => key !== "auto",
    );
    return (
      fixed.find((language) => base?.includes(prompts.language[language])) ??
      null
    );
  }

  /**
   * Makes the chat's prefix right for a turn on `model` in `language`: built from its first turn
   * at the chat's first request, and rebuilt when the prefix in use starts with another base text than
   * `systemText` gives now (another language, prompt, Instructions or enabled stores)
   * or was built for another model (`Store.prefixModel`), so the language and a new
   * base prompt reach open chats and a model switch refreshes the directory. A rebuild takes the inputs
   * the prefix in use was built from (the first turn's, or its compaction's) with the agent's
   * memory, skills and connector `catalogue` read now, and replaces that prefix, so the next
   * request misses the provider's cache once; the same choice on the same model leaves its bytes
   * as they are.
   */
  async function preparePrefix(
    thread: Thread,
    model: ConfiguredModel,
    language: Language | null,
    catalogue: Catalogue,
    setup: AgentSetup,
  ): Promise<void> {
    const stored = store.prefix(thread.id);
    const compaction = store.compaction(thread.id);
    const inUse = compaction?.prefix ?? stored;
    const fork = forkedFirst(thread.id);
    const chosen = fork ? languageOf(thread.id) : language;
    if (
      inUse !== undefined &&
      (fork || store.prefixModel(thread.id) === model.id) &&
      matchesSetup(inUse, chosen, setup)
    )
      return;
    // Built from its compaction's inputs, or else its first turn's, which only a build reads.
    const source =
      compaction === undefined
        ? store.firstTurn(thread.id)
        : { startedAt: compaction.at };
    if (source === undefined) throw new Error(`no turns in ${thread.id}`);
    const { prefix, connectors } = await prefixFrom(
      thread,
      source.startedAt,
      language,
      catalogue,
      setup,
    );
    store.transaction(() =>
      stored === undefined
        ? store.savePrefix(thread.id, prefix, model.id, connectors)
        : store.replacePrefix(
            thread.id,
            prefix,
            model.id,
            connectors,
            compaction && !setup.features.skills
              ? withoutCheckpointSkills(compaction.checkpoint)
              : undefined,
          ),
    );
  }

  /**
   * The request for the thread's chat as it is now, from its stored prefix, or its newest
   * compaction's (`preparePrefix` first), with what `model` returned for continuing it when the
   * request goes to that model in a turn. A running turn's (`through`) ends with that turn, so a
   * message a thread sends to the chat meanwhile joins from the chat's next turn on. It only
   * reads: a turn's notices are stored as it starts (`storeNotices`).
   */
  function requestOf(
    thread: Thread,
    model?: string,
    inheritedOnly = false,
    through?: string,
    features = featuresOf(thread.agentId),
  ) {
    const prefix = store.prefix(thread.id);
    if (prefix === undefined) throw new Error(`no prefix for ${thread.id}`);
    // Only the turns from the compaction's cut on are sent, so only those are read.
    const compaction = store.compaction(thread.id);
    const from = compaction?.cut.turnId;
    const turns = withNotices(
      startedBy(thread, store.turnsInContext(thread.id, from, model, through)),
      leadOf(thread, features),
      (turnId) => store.runNotice(turnId),
    );
    const builtAt = store.deletions;
    const request = assembleRequest(
      prefix,
      inheritedOnly ? turns.filter(({ inherited }) => inherited) : turns,
      store.toolResults(thread.id, from),
      store.claimedDeliveries(thread.id, from),
      (file) => {
        const stored = store.storedFile(file.id);
        if (stored === undefined) throw new Error(`no file ${file.id}`);
        return Buffer.from(stored.data).toString();
      },
      prompts,
      features,
      compaction,
      model === undefined
        ? undefined
        : store.continuations(thread.id, model, from),
    );
    return { ...request, builtAt };
  }

  function routineLead(routineId: string): string | undefined {
    const routine = store.routine(routineId);
    if (!routine) return undefined;
    return [
      prompts.routine,
      `The routine: ${JSON.stringify(routine.name)}, ID ${routine.id}. Reports in the chat: ${reportsInChat(routine.report)}.`,
      `The routine’s saved instruction, as a JSON string: ${JSON.stringify(routine.instruction)}`,
    ].join("\n\n");
  }

  /**
   * A thread's notice before its first turn of its own, none for a chat: for a routine's thread the
   * routine's text, name, ID and instruction as it is now; for a thread on a message the one
   * replying to it began, and for one started with its own message the one that
   * says so (`Prompts.fork`, `Prompts.forkStarted`). A thread on a background review's line is told
   * the changes the line names (`Prompts.forkReview`), which no message of the chat holds; a wake's
   * line is the deliveries the thread inherits last.
   */
  function leadOf(thread: Thread, features: AgentFeatures): string | undefined {
    if (thread.routineId !== undefined) return routineLead(thread.routineId);
    if (thread.parent === null) return undefined;
    const { threadId, itemId } = thread.parent;
    const found = store.message(threadId, itemId);
    const top = found?.item;
    if (top?.type === "userMessage" && top.startedThread === thread.id)
      return prompts.forkStarted;
    if (found === undefined || !isReviewChange(found.item)) return prompts.fork;
    const changes = store
      .reviewChanges(found.turnId)
      .filter(isReviewChange)
      .filter((item) =>
        item.type === "memoryChanged" ? features.memory : features.skills,
      );
    if (changes.length === 0) return prompts.fork;
    return [prompts.fork, prompts.forkReview, ...changes.map(changeLine)].join(
      "\n",
    );
  }

  /**
   * Stores the notices of the thread's turns that have none, the new turn's among them, as they
   * are rendered now, so no later request rewrites them. Runs as a turn starts, before its
   * first request.
   */
  function storeNotices(thread: Thread): void {
    const from = store.compaction(thread.id)?.cut.turnId;
    // Only the notices are stored, so no lead is needed.
    const sent = withNotices(
      store.turnHeadersInContext(thread.id, from),
      undefined,
    );
    // A fork's chat keeps its own: the thread stores only its turns' notices.
    store.transaction(() => {
      for (const { turn, notices, stored, inherited } of sent)
        if (!stored && !inherited) store.saveNotices(turn.id, notices);
    });
  }

  /**
   * Whether the prefix in use stays for a turn on `model` in `language` (`preparePrefix`): a fork's
   * first request can keep the language and model it inherits. The member's Instructions
   * and enabled stores must match even when branching from a much older message.
   */
  function matchesSetup(
    inUse: SystemModelMessage[],
    language: Language | null,
    setup: AgentSetup,
  ): boolean {
    // Only the runner writes the opening tags, even when the block is empty. Text inside
    // one cannot impersonate another store (outsideContent in prompt.ts).
    const knowledge = inUse[1]?.content ?? "";
    return (
      inUse[0]?.content === systemText(prompts, language, setup.instructions) &&
      knowledge.includes('<outside_content source="memory">') ===
        setup.features.memory &&
      knowledge.includes('<outside_content source="skills">') ===
        setup.features.skills
    );
  }

  /**
   * Stores with the turn, at its start, the notice of a changed connector catalogue (bridge.ts):
   * the catalogue last shown to the model is the one of the latest connector notice its requests
   * send, or else of the prefix in use, a compaction's included, which stands for the notices of
   * the turns up to it, each known by its fingerprint; when `catalogue`'s differs, the notice holds
   * the whole list now. Its requests send it at the turn's start in the user's role.
   */
  function storeConnectors(
    thread: Thread,
    turnId: string,
    catalogue: Catalogue,
  ): void {
    const compaction = store.compaction(thread.id);
    const shown =
      store.lastConnectorNotice(thread.id, compaction?.turnId) ??
      store.prefixConnectors(thread.id);
    if (shown === catalogue.fingerprint) return;
    store.transaction(() =>
      store.saveConnectorNotice(
        thread.id,
        turnId,
        connectorNotice(catalogue, shown),
        catalogue.fingerprint,
      ),
    );
  }

  /** Whether the thread is a fork that has made no model call yet. */
  function forkedFirst(threadId: string): boolean {
    return (
      store.fork(threadId) !== undefined && store.usage(threadId) === undefined
    );
  }

  /**
   * The key a thread's requests reach the provider's cache by: its chat's ID for a thread on a
   * message, whose first request repeats the chat's bytes, else its own.
   */
  function cacheKeyOf(threadId: string): string {
    return store.fork(threadId)?.chatId ?? threadId;
  }

  /** A checkpoint's block on what was live, each skill used read from the agent's computer now. */
  async function checkpointState(
    threadId: string,
    model: ConfiguredModel,
    features: AgentFeatures,
  ) {
    const thread = store.thread(threadId);
    if (thread === undefined) throw new Error(`no thread ${threadId}`);
    const { agentId } = thread;
    const used = store.used(threadId);
    const live = store.liveInChat(threadId).map(({ item }) => item);
    return stateForCheckpoint(
      live,
      store.undelivered(threadId),
      features.skills ? used : { ...used, skills: [] },
      {
        skill: async (name, limit) => {
          try {
            const computer = await host.computers.forAgent(agentId);
            return await checkpointSkill(computer, name, limit);
          } catch {
            // A skill removed since it was used is named without its text.
            return null;
          }
        },
        ratio: model.ratios.chat,
      },
    );
  }
  return {
    setupOf,
    matchesSetup,
    prefixFrom,
    languageOf,
    preparePrefix,
    requestOf,
    storeNotices,
    storeConnectors,
    forkedFirst,
    cacheKeyOf,
    checkpointState,
  };
}

/** The agent's saved memory and bounded skills directory at the time of this rebuild or review. */
export async function memoryAndSkills(
  computer: Computer,
  features: AgentFeatures,
  review = false,
): Promise<string> {
  const [memory, skills] = await Promise.all([
    features.memory ? memoryBlock(computer, review) : "",
    features.skills ? skillDirectory(computer, review) : "",
  ]);
  return [memory, skills].filter(Boolean).join("\n\n");
}

/**
 * The turns with their notices: stored ones as first sent, and for a turn without (one not
 * started yet) rendered from this process's prompt texts.
 */
function withNotices<T extends Omit<Turn, "items">>(
  turns: TurnInContext<T>[],
  lead: string | undefined,
  runNotice: (turnId: string) => string | undefined = () => undefined,
) {
  return turns.map((context, index) => {
    const previous = turns[index - 1];
    // A thread's first turn of its own in the request starts with the thread's notice
    // (`leadOf`): after what it inherits, or after its own checkpoint. A run's turn starts with
    // its own notice, after the routine's text when it is the first turn the request sends.
    const forked =
      !context.inherited && (previous === undefined || previous.inherited);
    const leads = [
      forked ? lead : undefined,
      runNotice(context.turn.id),
    ].filter((each) => each !== undefined);
    return {
      turn: context.turn,
      notices: context.notices ?? renderNotices(previous, context),
      ...(leads.length > 0 && { lead: leads.join("\n\n") }),
      ...(context.connectors !== null && { connectors: context.connectors }),
      stored: context.notices !== null,
      inherited: context.inherited,
    };
  });
}

/**
 * The turns a thread reads, with the message that started it as the member's message to
 * answer: the chat's agent reads it as a record of the thread, but the thread is where it is
 * answered.
 */
function startedBy(thread: Thread, turns: TurnInContext[]): TurnInContext[] {
  const started = (item: Item) =>
    item.type === "userMessage" && item.startedThread === thread.id;
  return turns.map((context) => {
    if (!context.inherited || !context.turn.items.some(started)) return context;
    const items = context.turn.items.map((item) => {
      if (item.type !== "userMessage" || !started(item)) return item;
      const { startedThread: _, ...message } = item;
      return message;
    });
    return { ...context, turn: { ...context.turn, items } };
  });
}

/**
 * The item `parent` names in the chat, if a thread can hang on it: the same rule as the chat's
 * pages (`threadsOf`), so a compaction only as a Compact's line.
 */
export function parentItem(store: Store, parent: MessageRef) {
  const message = store.message(parent.threadId, parent.itemId);
  const header = message && store.turnHeader(message.turnId)?.turn;
  if (message === undefined || header === undefined)
    throw new RequestError(
      "not_found",
      "That message could not be found. Choose another message to reply to.",
    );
  // A review's line hangs on its first change alone, so only a change reads the turn's changes.
  const items = isReviewChange(message.item)
    ? store.reviewChanges(message.turnId)
    : [];
  if (!isThreadParent(message.item, { ...header, items }))
    throw new RequestError(
      "invalid_params",
      "Start a thread from a message in the agent's chat, with Reply in thread.",
    );
  return message;
}

/** A change a background review made, the item of its system line (`isThreadParent`). */
export function isReviewChange(
  item: Item,
): item is Extract<
  Item,
  { type: "memoryChanged" | "skillChanged" | "skillNotCleared" }
> {
  return (
    (item.type === "memoryChanged" ||
      item.type === "skillChanged" ||
      item.type === "skillNotCleared") &&
    item.review !== undefined
  );
}

/** A review's change as its line names it, for a thread on that line. */
function changeLine(
  change: Extract<
    Item,
    { type: "memoryChanged" | "skillChanged" | "skillNotCleared" }
  >,
): string {
  switch (change.type) {
    case "memoryChanged":
      return "- Memory updated";
    case "skillChanged":
      return `- Skill "${change.name}" ${change.change}`;
    case "skillNotCleared":
      return `- Skill "${change.name}" may still hold something the user asked to forget`;
  }
}
