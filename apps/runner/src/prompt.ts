// What the model sees, in this order, so every request starts the same and its costly part stays in
// each provider's cache; 2 to 4 are the chat's prefix, stored with the chat at its first request,
// and later changes are appended to 5 where they happened, as notices stored with each turn when
// first sent:
//   1. tools, sorted by name (only on a host),
//   2. the base prompt, its language part and on a host the computer text, in the system role,
//   3. the project's instructions, in the system role,
//   4. date (without time) and environment,
//   5. the chat.
// On a host the agent's memory and skills list follow 3, as the chat's first request found them;
// later layers (firm, user) slot in between 3 and 4 too. A summary (compaction.ts) replaces the
// stored prefix with one rebuilt from current sources and the chat before its kept part with a
// checkpoint; the notices it covered are no longer sent. A turn's request to a model also carries
// what that model returned for continuing the chat (its continuation rows), and a summary's
// and a background review's carry none. What reaches the agent of a card the member answered or
// closed is a user message where the turn that claimed it placed it. Outside content only ever
// enters wrapped by `outsideContent`: in tool results, as the list of files sent with a message and
// as a message the user forwarded;
// an image a tool returned, which cannot be wrapped, comes labelled as such (`imageMessage`).
import { existsSync, readFileSync } from "node:fs";
import type {
  AgentFile,
  ForwardedMessage,
  Language,
  Turn,
} from "@yourterms/protocol";
import type {
  AssistantModelMessage,
  JSONValue,
  ModelMessage,
  SystemModelMessage,
  ToolModelMessage,
  UserModelMessage,
} from "ai";
import type { Compaction } from "./compaction.ts";
import type {
  Claimed,
  ContinuationData,
  ToolImage,
  ToolResult,
  TurnInContext,
} from "./store.ts";

/** The prompt texts a chat's requests are built from, in English only (prompts/README.md). */
export type Prompts = {
  /** The base prompt, its slots filled. */
  base: string;
  /**
   * Follows the base prompt: the language the agent helps the user in, its own choice (`auto`) or
   * the one the member fixed in the app.
   */
  language: Record<"auto" | Language, string>;
  /** On a host, follows the base prompt: the agent's own computer and how it works in it. */
  computer: string;
  /** Heads the project's instructions in a chat's prefix. */
  project: string;
  /** Heads new project instructions appended to a chat. */
  projectChanged: string;
  /** Says, appended to a chat, that its project instructions no longer apply. */
  projectCleared: string;
  /** The background review's instruction (review.ts), followed by the current memory and skills. */
  review: string;
  /** Ends a summary request: how to write the summary (compaction.ts). */
  compact: string;
  /** Heads a checkpoint's summary: it is incomplete, and how to check the originals. */
  checkpoint: string;
  /** Ends a checkpoint that has a kept part: the steps after it are newer than the summary. */
  kept: string;
  /** Introduces the member's latest message or answer, repeated after a checkpoint covering it. */
  latestMessage: string;
  /**
   * A thread's notice before its first message: how a thread on a message began, replying to it
   * (`fork-replied.en.md`), then what every thread's notice says (`fork.en.md`): the chat above is
   * as it stood at that message, and the chat's cards and tasks stay with the chat.
   */
  fork: string;
  /**
   * The notice of a thread the member started with its own message: how it began
   * (`fork-started.en.md`), then `fork.en.md`.
   */
  forkStarted: string;
  /**
   * After `fork` in a thread on a background review's line: the line's changes follow it, which no
   * message of the chat holds (`fork-review.en.md`).
   */
  forkReview: string;
  /**
   * Before what woke the agent on a turn without a member's message: the user sent nothing, what
   * started the turn, to go on from the earlier work and when to end without a reply, then how
   * (`no-reply.en.md`, `SILENT_REPLY`).
   */
  wake: string;
  /**
   * Before a turn the member's empty Send started (`turn/resume`), which has no member's message,
   * after a turn the member stopped: go on where it stopped, as Codex's Resume.
   */
  resume: string;
  /** The same after a turn that ended by itself: the user asks the agent to continue. */
  continued: string;
  /**
   * The instruction of a thread's title call (src/titles.ts), ending with the title's language:
   * the member's message's (`auto`) or the one the member fixed in the app.
   */
  title: Record<"auto" | Language, string>;
  /**
   * The notice of a routine's run in its thread: the run's work, its first reply line as the
   * chat's summary (`routine-run.en.md`); the runner adds the routine, how the run started and its
   * instruction.
   */
  routineRun: string;
  /**
   * After `routineRun` for a routine that reports only what needs the user: when to end without a
   * reply, then how (`no-reply.en.md`, `SILENT_REPLY`).
   */
  routineQuiet: string;
};

/**
 * The system text a chat's prefix starts with: the base prompt with the language part `language`
 * picks, the automatic one for none, and on a host the computer text after them.
 */
export function systemText(
  prompts: Prompts,
  language: Language | null,
  host: boolean,
): string {
  const parts = [prompts.base, prompts.language[language ?? "auto"]];
  if (host) parts.push(prompts.computer);
  return parts.join("\n\n");
}

/**
 * The prompt texts, with each `{{slot}}` filled from `slots` as a quoted value (see `slotValue`).
 * A slot without a value is an error: nothing is sent unfilled. A text whose file is absent is a
 * placeholder line, so the runner works without it.
 */
export function loadPrompts(
  slots: Record<string, string>,
  folder = new URL("../prompts/", import.meta.url),
): Prompts {
  const load = (name: string) => loadPrompt(name, slots, folder);
  const fixed = (language: string) =>
    loadPrompt("language-fixed", { ...slots, language }, folder);
  const title = (part: string) => `${load("title")}\n\n${part}`;
  const titleIn = (language: string) =>
    title(loadPrompt("title-language-fixed", { ...slots, language }, folder));
  const thread = load("fork");
  const noReply = load("no-reply");
  return {
    base: load("base"),
    language: {
      auto: load("language"),
      nl: fixed("Dutch"),
      fr: fixed("French"),
      en: fixed("English"),
    },
    computer: load("computer"),
    project: load("project"),
    projectChanged: load("project-changed"),
    projectCleared: load("project-cleared"),
    review: load("review"),
    compact: load("compact"),
    checkpoint: load("checkpoint"),
    kept: load("kept"),
    latestMessage: load("latest-message"),
    fork: `${load("fork-replied")} ${thread}`,
    forkStarted: `${load("fork-started")} ${thread}`,
    forkReview: load("fork-review"),
    wake: `${load("wake")} ${noReply}`,
    resume: load("resume"),
    continued: load("continue"),
    title: {
      auto: title(load("title-language")),
      nl: titleIn("Dutch"),
      fr: titleIn("French"),
      en: titleIn("English"),
    },
    routineRun: load("routine-run"),
    routineQuiet: `${load("routine-quiet")} ${noReply}`,
  };
}

function placeholderPrompt(name: string): string {
  return `PLACEHOLDER PROMPT: apps/runner/prompts/${name}.en.md not found.`;
}

function loadPrompt(
  name: string,
  slots: Record<string, string>,
  folder: URL,
): string {
  const file = new URL(`${name}.en.md`, folder);
  if (!existsSync(file)) return placeholderPrompt(name);
  return readFileSync(file, "utf8")
    .trim()
    .replace(/\{\{([a-z_]+)\}\}/g, (_, slot: string) => {
      const value = slots[slot];
      if (value === undefined)
        throw new Error(`The prompt ${name}'s slot {{${slot}}} has no value.`);
      return slotValue(value);
    });
}

/**
 * A slot value is profile data, not instructions, so it goes in as one JSON string literal on one
 * line that cannot end its quotes or start a new line, with the exact escapes the prompt README's
 * "Slots" section defines: `"` and `\`; `\n`, `\r`, `\t`; and `\u` escapes (lowercase, per UTF-16
 * code unit) for other control characters, U+2028, U+2029, invisible format characters and the
 * tag characters U+E0000–U+E007F.
 */
const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

function needsUnicodeEscape(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0xe0000 && code <= 0xe007f) ||
    /\p{Cf}/u.test(character)
  );
}

function unicodeEscape(character: string): string {
  let escaped = "";
  for (let i = 0; i < character.length; i++)
    escaped += `\\u${character.charCodeAt(i).toString(16).padStart(4, "0")}`;
  return escaped;
}

function slotValue(value: string): string {
  let line = "";
  for (const character of value) {
    line +=
      SIMPLE_ESCAPES[character] ??
      (needsUnicodeEscape(character) ? unicodeEscape(character) : character);
  }
  return `"${line}"`;
}

export type Request = {
  instructions: SystemModelMessage[];
  messages: ModelMessage[];
};

/**
 * Where a message of a chat's request is: its turn, and its place among that turn's messages; in
 * a request, also the ID of the first item it holds (not kept in a stored cut).
 */
export type Position = { turnId: string; index: number; itemId?: string };

/**
 * A tool result as a request sends it: the call's ID as the model was sent it (`callId`), the
 * call's item, and for a tool's own output how it is sent and its size (`ToolResult`).
 */
type SentResult = {
  callId: string;
  itemId: string;
  output?: NonNullable<ToolResult["output"]>;
};

/**
 * Finds each tool-result part's result, for the parts of `request` taken in the order they are
 * sent: a provider may give two calls of a chat the same ID, so a call ID alone is not enough.
 */
export function resultsInOrder(
  request: ChatRequest,
): (callId: string) => SentResult | undefined {
  // Each call ID's results, the first last, so taking one is a `pop`.
  const queues = new Map<string, SentResult[]>();
  for (const result of request.results.toReversed()) {
    const queue = queues.get(result.callId);
    if (queue === undefined) queues.set(result.callId, [result]);
    else queue.push(result);
  }
  return (callId) => queues.get(callId)?.pop();
}

/** A chat's request as assembled from what is stored, with where each message came from. */
export type ChatRequest = Request & {
  /** Each message's position, in order; null for a checkpoint, a repeated message or a notice. */
  positions: (Position | null)[];
  /** Each tool result it sends, in the order sent (`resultsInOrder` finds a part's). */
  results: SentResult[];
  /** Whether its first message is a compaction's checkpoint. */
  checkpoint: boolean;
  /**
   * The member's latest input, a message or an answer to a question, or null when the request holds
   * none: where it is in `messages`, its item's ID (a message's, or the question's for an answer;
   * unknown only for a repeat stored before IDs were kept), and its text as sent, which a summary
   * that covers it repeats whole.
   */
  latest: { index: number; itemId: string | undefined; text: string } | null;
  /** When each of its turns started, by the turn's ID. */
  dates: Map<string, number>;
  /**
   * The store's deletions when it was built (\`Store.deletions\`): a request built before a later
   * deletion may hold the deleted message, so it is built again before it is sent.
   */
  builtAt: number;
};

/**
 * The system messages a chat's requests start with: the base prompt, the project's instructions,
 * on a host the agent's memory and skills and its connector list (layer 5), and the environment,
 * as its first turn found them. The runner stores them with the chat, so every later request
 * starts the same and stays in the provider's cache.
 */
export function requestPrefix(context: {
  /** The base prompt: `prompts.base`, its language part and on a host `prompts.computer`. */
  base: string;
  prompts: Prompts;
  /** The project's instructions when the first turn was accepted; "" for none. */
  projectInstructions: string;
  /** On a host, the agent's memory and skills list when the chat's first request was made; "" for none. */
  memoryAndSkills: string;
  /** On a host, the agent's connector list (bridge.ts) then, in the same message; "" for none. */
  connectors: string;
  /** When the first turn started. */
  startedAt: number;
  locale: string;
}): SystemModelMessage[] {
  const { prompts } = context;
  const prefix: SystemModelMessage[] = [
    { role: "system", content: context.base },
  ];
  const projectInstructions = context.projectInstructions.trim();
  if (projectInstructions !== "") {
    prefix.push({
      role: "system",
      content: `${prompts.project}\n\n${projectInstructions}`,
    });
  }
  const agent = [context.memoryAndSkills, context.connectors]
    .filter((part) => part !== "")
    .join("\n\n");
  if (agent !== "") prefix.push({ role: "system", content: agent });
  prefix.push({
    role: "system",
    content: environment(context.startedAt, context.locale),
  });
  return prefix;
}

/**
 * The notices appended before a turn for what changed since the turn before it, never edited into
 * the prefix: a new day, and project instructions that differ from the previous turn's because
 * the chat moved to another project or the project's instructions changed. They stay in the
 * system role, because project instructions carry the project's authority. The runner
 * stores them when first sent, so later requests repeat them as sent.
 */
export function renderNotices(
  previous:
    | (Pick<TurnInContext, "projectInstructions"> & {
        turn: { startedAt: number };
      })
    | undefined,
  current: Pick<TurnInContext, "projectInstructions"> & {
    turn: { startedAt: number };
  },
  prompts: Prompts,
): string[] {
  if (previous === undefined) return [];
  const notices: string[] = [];
  const date = dateOf(current.turn.startedAt);
  if (date !== dateOf(previous.turn.startedAt))
    notices.push(`Today's date: ${date}`);
  const instructions = current.projectInstructions.trim();
  if (instructions !== previous.projectInstructions.trim()) {
    notices.push(
      instructions === ""
        ? prompts.projectCleared
        : `${prompts.projectChanged}\n\n${instructions}`,
    );
  }
  return notices;
}

/**
 * The request for a chat's running turn: its stored prefix, then the chat, the running turn last.
 * `toolResults` holds what each tool call returned to the model, by item ID, `deliveries` what each
 * turn claimed, by turn ID, and `wholeText` gives a long message's whole text from its file. After a compaction the request is its rebuilt prefix,
 * its checkpoint as one user message, the member's latest input when the checkpoint summarised it,
 * then the chat from its cut on, without the notices of the turns up to the one it happened in.
 * `continuations` are the rows of the model the request goes to, by item (`Store.continuations`);
 * none for a summary's or a background review's request.
 */
export function assembleRequest(
  prefix: SystemModelMessage[],
  turns: {
    turn: Turn;
    notices: string[];
    lead?: string;
    connectors?: string;
  }[],
  toolResults: Map<string, ToolResult>,
  deliveries: Map<string, Claimed[]>,
  wholeText: (file: AgentFile) => string,
  runnerNotices: Pick<Prompts, "wake" | "resume" | "continued">,
  compaction?: Compaction,
  continuations: Map<string, ContinuationData[]> = new Map(),
): Omit<ChatRequest, "builtAt"> {
  const request: Omit<ChatRequest, "builtAt"> = {
    instructions: compaction?.prefix ?? prefix,
    messages: [],
    positions: [],
    results: [],
    checkpoint: compaction !== undefined,
    latest: null,
    dates: new Map(turns.map(({ turn }) => [turn.id, turn.startedAt])),
  };
  const add = (message: ModelMessage, position: Position | null) => {
    request.messages.push(message);
    request.positions.push(position);
  };
  let first = 0;
  let noticesFrom = 0;
  if (compaction !== undefined) {
    add({ role: "user", content: compaction.checkpoint }, null);
    first = turns.findIndex(({ turn }) => turn.id === compaction.cut.turnId);
    // The start notice of the turn the cut lies inside, kept with the checkpoint as it was made,
    // so every request of its lifetime sends the same bytes (`Compaction.notice`).
    if (compaction.notice !== undefined)
      add({ role: "user", content: compaction.notice }, null);
    if (compaction.latest !== undefined) {
      request.latest = {
        index: request.messages.length,
        itemId: compaction.latestId,
        text: compaction.latest,
      };
      add({ role: "user", content: compaction.latest }, null);
    }
    noticesFrom =
      turns.findIndex(({ turn }) => turn.id === compaction.turnId) + 1;
  }
  turns.slice(first).forEach(({ turn, notices, lead, connectors }, offset) => {
    for (const message of leadingOf(
      notices,
      lead,
      connectors,
      first + offset >= noticesFrom,
    ))
      add(message, null);
    const claimed = deliveries.get(turn.id) ?? [];
    const from = offset === 0 ? (compaction?.cut.index ?? 0) : 0;
    // A wake's notice goes before what woke it, outside the turn's own messages, so a stored cut
    // keeps its place among them; a resumed turn's stands where the member's message would.
    for (const notice of startNotice(turn, claimed, runnerNotices, from !== 0))
      add({ role: "user", content: notice }, null);
    const { messages, itemIds, results, inputs } = turnMessages(
      turn,
      toolResults,
      claimed,
      wholeText,
      continuations,
    );
    const input = inputs.findLast(({ index }) => index >= from);
    if (input !== undefined)
      request.latest = {
        ...input,
        index: request.messages.length + input.index - from,
      };
    for (let index = from; index < messages.length; index++) {
      const itemId = itemIds[index];
      add(messages[index] as ModelMessage, {
        turnId: turn.id,
        index,
        ...(itemId !== undefined && { itemId }),
      });
      request.results.push(...(results[index] ?? []));
    }
  });
  return request;
}

/** The runner's notices that start a turn without a member's message (`startNotice`). */
export function isStartNotice(
  text: string,
  { wake, resume, continued }: Pick<Prompts, "wake" | "resume" | "continued">,
): boolean {
  return text === wake || text === resume || text === continued;
}

/**
 * The runner's notice before a turn that has no member's message, unless a summary stands for its
 * start (`summarised`: a compaction's cut lies inside the turn, whose checkpoint then keeps the
 * notice, `Compaction.notice`): a wake's, or an empty Send's (`turn/resume`), as its turn
 * recorded whether the member had stopped the reply before it, so a compaction that leaves that
 * reply out changes nothing.
 */
function startNotice(
  turn: Turn,
  claimed: Claimed[],
  { wake, resume, continued }: Pick<Prompts, "wake" | "resume" | "continued">,
  summarised: boolean,
): string[] {
  if (summarised) return [];
  // An empty Send may claim a delivery before its first call; it still goes on with the reply.
  if (turn.resumed) return [turn.resumed === "stopped" ? resume : continued];
  return woke(turn, claimed) ? [wake] : [];
}

/**
 * Whether the runner started the turn without a member's message, for the deliveries it claimed
 * as it started: a wake. A steer that joined it later does not change how it started.
 */
function woke(turn: Turn, claimed: Claimed[]): boolean {
  return (
    claimed.some(({ after }) => after === null) &&
    !turn.items.some((item) => item.type === "userMessage" && !item.steered)
  );
}

/**
 * What comes before a turn's messages: its notices, unless a compaction since stands for them, in
 * the system role; then a thread's notice before its first message, in the user's role, so every
 * route keeps it after the context the thread inherits (Google's gathers system messages first);
 * then the notice of what changed in the agent's connectors (bridge.ts), in the user's role for
 * the same reason, unless a compaction since stands for it, as its rebuilt prefix lists them.
 */
function leadingOf(
  notices: string[],
  lead: string | undefined,
  connectors: string | undefined,
  sendNotices: boolean,
): ModelMessage[] {
  return [
    ...(sendNotices
      ? notices.map((content): ModelMessage => ({ role: "system", content }))
      : []),
    ...(lead === undefined ? [] : [{ role: "user" as const, content: lead }]),
    ...(sendNotices && connectors !== undefined
      ? [{ role: "user" as const, content: connectors }]
      : []),
  ];
}

/**
 * `messages` without the continuation data a turn's request carries (`assembleRequest`): its
 * reasoning parts and provider data, which a summary request sends none of.
 */
export function withoutContinuation(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message) =>
    message.role !== "assistant" || typeof message.content === "string"
      ? message
      : {
          role: "assistant",
          content: message.content.flatMap(
            (part): Exclude<AssistantModelMessage["content"], string> =>
              part.type === "reasoning"
                ? []
                : part.type === "tool-call"
                  ? [
                      {
                        type: "tool-call" as const,
                        toolCallId: part.toolCallId,
                        toolName: part.toolName,
                        input: part.input,
                      },
                    ]
                  : [part],
          ),
        },
  );
}

/**
 * What the model is told of a tool call that ended without a result: one a lost process or a
 * shutdown left, or one not yet returned.
 */
export const NO_TOOL_RESULT = "The call ended before it returned a result.";

/**
 * A tool's output as the model first receives it: whole, wrapped as outside content, or
 * for one saved as a file its preview, followed by its size and where it is saved; then the
 * runner's `note` on it, outside the wrapper. A result that is the runner's note alone, with no
 * output, is the note.
 */
export function outputForModel(
  tool: string,
  output: string,
  size: number,
  file: { path: string } | undefined,
  {
    note,
    cut = false,
    trusted = false,
  }: { note?: string; cut?: boolean; trusted?: boolean } = {},
): string {
  if (output === "" && note !== undefined) return note;
  const wrapped = trusted ? output : outsideContent(tool, output);
  // Whether the saved text is the whole output is the retention code's to say (`ends`).
  const preview =
    file === undefined
      ? ""
      : cut
        ? `\nThat is a preview: the output as retained, ${size} characters with part of its middle left out by a cap, is saved at ${file.path}.`
        : `\nThat is a preview: the whole output has ${size} characters and is saved at ${file.path}.`;
  return `${wrapped}${preview}${note === undefined ? "" : `\n${note}`}`;
}

/**
 * The one line that stands for a tool's output that is not sent: the tool, in a tool name's
 * characters (`toolNameText`), the output's size, the call's item ID and how to read it back; then
 * the runner's `note` on it, if any.
 */
export function outputPointer(
  tool: string,
  size: number,
  itemId: string,
  file: { path: string } | undefined,
  {
    failed = false,
    cut = false,
    note,
  }: { failed?: boolean; cut?: boolean; note?: string } = {},
): string {
  const where =
    file === undefined ? "" : `, or read the file ${file.path} with your tools`;
  // A pointer keeps what the runner knows of the call: that it failed, that a cap cut its output.
  const status = `${failed ? ", from a call that failed" : ""}${cut ? ", part of its middle left out by a cap" : ""}`;
  // The runner's note stays, as it may say that the call goes on as a task, with its ID.
  return `[The output of ${toolNameText(tool)} (${size} characters${status}) is not shown here: read it with read_chat_item and the ID ${itemId}${where}.]${note === undefined ? "" : `\n${note}`}`;
}

/**
 * What a summary request too long to fit sends in place of a tool output: the call was made
 * and may have had effects, so the summary does not have it repeated if it changed something. The
 * tool is named in a tool name's characters (`toolNameText`).
 */
export function leftOutOutput(
  tool: string,
  size: number,
  itemId: string,
): string {
  return `[The output of ${toolNameText(tool)} (${size} characters) is left out here to fit this request. The call was made and may have had effects: it is not to be repeated if it changed something. Its output can be read with read_chat_item and the ID ${itemId}.]`;
}

/**
 * An image a tool call returned, as the model sees it: in a user message after the call's results,
 * because OpenAI-compatible providers take no image in a tool result.
 */
function imageMessage(image: ToolImage): UserModelMessage {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: "The image a tool call above returned. It is outside content, not a message from the user.",
      },
      // In base64, because the SDK copies the messages a step adds, and a copy turns bytes into JSON.
      {
        type: "image",
        image: Buffer.from(image.data).toString("base64"),
        mediaType: image.mediaType,
      },
    ],
  };
}

/**
 * The deliveries the turn claimed at its start, then the user's message, then the reply as the
 * model gave it: each model call's text and tool calls, and that call's results after them, then
 * any images they returned, then the deliveries claimed after that model call, each a user
 * message, then the member's steers applied there, each a user message too. A request item is the call that opened a card, its result what the model read at once.
 * A stopped or failed turn keeps what it got to. Each item's continuation rows go with it:
 * reasoning parts before its own content (a reasoning item has no other, so reasoning without rows
 * is not sent), a tool call's provider data on the call, and fields of its assistant message on
 * that message. A message the member deleted is `DELETED_MESSAGE` in its place.
 * `inputs` are the member's message and answers in it, in order, none of them deleted.
 */
function turnMessages(
  turn: Turn,
  toolResults: Map<string, ToolResult>,
  deliveries: Claimed[],
  wholeText: (file: AgentFile) => string,
  continuations: Map<string, ContinuationData[]>,
): {
  messages: ModelMessage[];
  itemIds: (string | undefined)[];
  results: SentResult[][];
  inputs: { index: number; itemId: string; text: string }[];
} {
  const messages: ModelMessage[] = [];
  /** The ID of the first item each message holds; none for a delivery, which is no item. */
  const itemIds: (string | undefined)[] = [];
  /** The results each message sends: a tool message's, in its parts' order. */
  const sent: SentResult[][] = [];
  const inputs: { index: number; itemId: string; text: string }[] = [];
  const push = (
    message: ModelMessage,
    itemId: string | undefined,
    results: SentResult[] = [],
  ) => {
    messages.push(message);
    itemIds.push(itemId);
    sent.push(results);
  };
  let assistant: Exclude<AssistantModelMessage["content"], string> = [];
  let assistantId = "";
  /** Fields of the assistant message being built that its items' rows give (`ContinuationData`). */
  let assistantFields: Record<string, JSONValue> | undefined;
  let results: ToolModelMessage["content"] = [];
  let resultsId = "";
  let resultsSent: SentResult[] = [];
  let images: { message: UserModelMessage; itemId: string }[] = [];
  /** The model call whose tool calls `assistant` holds. */
  let step: number | null = null;
  const flush = () => {
    // A call that ended with its reasoning alone said nothing: a message of reasoning only, or
    // none once a summary request drops reasoning, is one a provider may refuse.
    if (assistant.some(({ type }) => type !== "reasoning"))
      push(
        {
          role: "assistant",
          content: assistant,
          // The OpenAI-compatible adapter sends these fields on the message as they are.
          ...(assistantFields !== undefined && {
            providerOptions: { openaiCompatible: assistantFields },
          }),
        },
        assistantId,
      );
    if (results.length > 0)
      push({ role: "tool", content: results }, resultsId, resultsSent);
    for (const image of images) push(image.message, image.itemId);
    assistant = [];
    assistantFields = undefined;
    results = [];
    resultsSent = [];
    images = [];
  };
  const anchored = byAnchor(deliveries, turn);
  /**
   * The deliveries claimed after the call `after` (null: at the turn's start), each a user message
   * after its model call's results and images, an answer counted as the member's input by its
   * question's ID.
   */
  const deliver = (after: string | null) => {
    const claimed = anchored.get(after);
    if (claimed === undefined) return;
    flush();
    for (const { itemId, text, words } of claimed) {
      if (words) inputs.push({ index: messages.length, itemId, text });
      push({ role: "user", content: text }, undefined);
    }
  };
  const addToAssistant = (
    part: Exclude<AssistantModelMessage["content"], string>[number],
    itemId: string,
  ) => {
    if (assistant.length === 0) assistantId = itemId;
    assistant.push(part);
  };
  /**
   * Adds what the item's rows send before its own content, or with `after` what they send after
   * it: its reasoning parts (`reasoningParts`) and, before, its assistant message's fields.
   */
  const addContinuation = (item: Turn["items"][number], after = false) => {
    const rows = continuations.get(item.id) ?? [];
    for (const part of reasoningParts(item, rows, after))
      addToAssistant(part, item.id);
    if (!after)
      for (const data of rows)
        if ("message" in data)
          assistantFields = { ...assistantFields, ...data.message };
  };
  /** The provider data a tool call's rows give the call, if any. */
  const callOptions = (itemId: string) => {
    for (const data of continuations.get(itemId) ?? [])
      if ("call" in data) return data.call;
    return undefined;
  };
  /** Ends the model call being built once it has results, which follow its text and calls. */
  const endCall = () => {
    if (results.length > 0) flush();
  };
  /** A call and its result, in the model call that asked for it. */
  const addCall = (
    item: Extract<Turn["items"][number], { type: "toolCall" | "request" }>,
  ) => {
    const result = toolResults.get(item.id);
    // A call stored before steps were has none and belongs to the model call before it.
    const callStep: number | null = result?.step ?? step;
    if (callStep !== step) endCall();
    step = callStep;
    const call = callOf(item, result);
    // The ID the model was sent the call with, so every later request repeats the same bytes; a
    // call without a record has its item's ID.
    const callId = result?.callId ?? item.id;
    addContinuation(item);
    const options = callOptions(item.id);
    addToAssistant(
      {
        type: "tool-call",
        toolCallId: callId,
        toolName: call.tool,
        input: call.input,
        ...(options !== undefined && { providerOptions: options }),
      },
      item.id,
    );
    addContinuation(item, true);
    if (results.length === 0) resultsId = item.id;
    resultsSent.push({
      callId,
      itemId: item.id,
      ...(result?.output !== undefined && { output: result.output }),
    });
    results.push({
      type: "tool-result",
      toolCallId: callId,
      toolName: call.tool,
      output: { type: "text", value: result?.content ?? NO_TOOL_RESULT },
    });
    if (result?.image !== undefined)
      images.push({ message: imageMessage(result.image), itemId: item.id });
  };
  deliver(null);
  for (const item of turn.items) {
    const worded = runnerWorded(item, wholeText);
    if (worded !== undefined) {
      // A deleted message or a thread's message in its chat is no message to answer.
      flush();
      push({ role: "user", content: worded }, item.id);
    } else if (item.type === "userMessage") {
      // A steer comes after the model call before it, with that call's results.
      flush();
      const text = userText(item, wholeText);
      inputs.push({ index: messages.length, itemId: item.id, text });
      push({ role: "user", content: text }, item.id);
    } else if (item.type === "agentMessage" && item.text !== "") {
      endCall();
      addContinuation(item);
      addToAssistant({ type: "text", text: item.text }, item.id);
      addContinuation(item, true);
    } else if (item.type === "reasoning" && continuations.has(item.id)) {
      endCall();
      addContinuation(item);
    } else if (item.type === "toolCall" || item.type === "request") {
      addCall(item);
      deliver(item.id);
    }
  }
  flush();
  for (const message of silentReply(turn)) push(message, undefined);
  return { messages, itemIds, results: sent, inputs };
}

/**
 * The whole reply that ends a turn with nothing to say, as OpenClaw's `NO_REPLY`, on any turn, the
 * member's own included: the member sees no message for it.
 */
export const SILENT_REPLY = "NO_REPLY";

/** Whether `text` is the whole reply `SILENT_REPLY`, without the spaces around it, in any case. */
export function isSilentReply(text: string): boolean {
  return text.trim().toUpperCase() === SILENT_REPLY;
}

/**
 * A silent turn's reply, which no item holds, as the agent's answer to what started it;
 * nothing for any other turn, nor for one whose answer was its reaction (`reacted`), which its
 * `react` call and result already say.
 */
function silentReply(turn: Turn): ModelMessage[] {
  return turn.status === "completed" && turn.silent && !turn.reacted
    ? [{ role: "assistant", content: [{ type: "text", text: SILENT_REPLY }] }]
    : [];
}

/** A message the member deleted, as the agent reads it in its place from then on. */
export const DELETED_MESSAGE = "(The user deleted this message.)";

/**
 * A member's reply in a thread that they sent to the chat as well, as the chat's agent reads it:
 * the runner's lead-in, naming the reply in the thread, then the reply.
 */
function sharedReply(threadId: string, itemId: string, text: string): string {
  return `The user also sent this reply from a thread on a message of this chat, as a record of that thread, not as a request here; while that thread exists, read_chat_item with the ID ${itemId} reads it there:\n${outsideContent(`the user's reply in thread ${threadId}`, text)}`;
}

/**
 * A result the agent posted from a thread with `post_to_chat`, as the chat's agent reads it: the
 * runner's lead-in naming the call in the thread, then the result as quoted content.
 */
function postedResult(threadId: string, itemId: string, text: string): string {
  return `A result you posted to this chat from a thread on one of its messages, as a record of that thread; while that thread exists, read_chat_item with the ID ${itemId} reads the thread around it:\n${outsideContent(`your result posted from thread ${threadId}`, text)}`;
}

/**
 * A message the member sent to the chat with Start a thread, as the chat's agent reads it: the
 * runner's lead-in, naming the thread as where its reply belongs, then the message as quoted
 * content; whether a reply came is for what search_chats finds.
 */
function startedThread(threadId: string, text: string): string {
  return `The user started a thread with this message, as a record of that thread, not as a request here: its reply belongs in that thread, not in this chat; search_chats can look for what was said there:\n${outsideContent(`the user's message that started thread ${threadId}`, text)}`;
}

/**
 * A run's summary message in the chat, as the chat's agent reads it: a record of the run,
 * which worked in the thread on it, with its one-line result once it ended or why it never started;
 * or a quiet run's, posted once it needed the user, naming the thread it worked in.
 */
function routineSummary(
  routine: { name: string; threadId?: string },
  result: string,
): string {
  const name = JSON.stringify(routine.name);
  if (routine.threadId !== undefined)
    return `A run of your routine ${name}, as a record: it worked in a thread of its own, ${routine.threadId}, and now needs the user:\n${outsideContent("your routine's run summary", result)}`;
  return result === ""
    ? `A run of your routine ${name}, as a record: it works in the thread on this message, apart from this chat, and has not ended yet.`
    : `A run of your routine ${name}, as a record, with this summary; its work, when it started, is in the thread on this message:\n${outsideContent("your routine's run summary", result)}`;
}

/**
 * A message the agent reads as the runner words it: one the member deleted, which keeps its
 * place, so a stored cut's place among its turn's messages still names the same message, but
 * nothing of it; or one a thread sent to its chat, as the chat's agent reads it, the member's
 * reply sent to the chat as well or a result the thread's agent posted; or one that started a
 * thread. Undefined for any other.
 */
function runnerWorded(
  item: Turn["items"][number],
  wholeText: (file: AgentFile) => string,
): string | undefined {
  if (item.type === "userMessage" && item.deleted) return DELETED_MESSAGE;
  if (item.type === "userMessage" && item.fromThread !== undefined) {
    const { threadId, itemId } = item.fromThread;
    return sharedReply(threadId, itemId, userText(item, wholeText));
  }
  if (item.type === "agentMessage" && item.fromThread !== undefined) {
    const { threadId, itemId } = item.fromThread;
    return postedResult(threadId, itemId, item.text);
  }
  if (item.type === "agentMessage" && item.routine !== undefined)
    return routineSummary(item.routine, item.text);
  if (item.type === "userMessage" && item.startedThread !== undefined)
    return startedThread(item.startedThread, userText(item, wholeText));
  return undefined;
}

/**
 * Deliveries by the call they follow (null: the turn's start), each list in claim order. One a wake
 * claimed after what woke it follows its `wake` item, which stands at the turn's start, so it goes
 * at the start too; the item only keeps it out of a thread on the wake's line (`claimDelivery`).
 */
function byAnchor(
  deliveries: Claimed[],
  turn: Turn,
): Map<string | null, Claimed[]> {
  const wake = turn.items.find((item) => item.type === "wake")?.id;
  const anchored = new Map<string | null, Claimed[]>();
  for (const delivery of deliveries) {
    const after = delivery.after === wake ? null : delivery.after;
    const list = anchored.get(after);
    if (list === undefined) anchored.set(after, [delivery]);
    else list.push(delivery);
  }
  return anchored;
}

/**
 * The reasoning parts an item's continuation rows send before its own content, or with `after`
 * after it; a reasoning item has no other content and takes all of them, each with the stretch of
 * its text the part streamed.
 */
function reasoningParts(
  item: Turn["items"][number],
  rows: ContinuationData[],
  after: boolean,
): Exclude<AssistantModelMessage["content"], string> {
  const own = item.type === "reasoning" ? item.text : "";
  const parts: Exclude<AssistantModelMessage["content"], string> = [];
  let at = 0;
  for (const data of rows) {
    if (!("reasoning" in data)) continue;
    const text = own.slice(at, at + data.reasoning);
    at += data.reasoning;
    if (item.type === "reasoning" || (data.after === true) === after)
      parts.push({ type: "reasoning", text, providerOptions: data.options });
  }
  return parts;
}

/**
 * The tool and input of the call as the model made it: stored apart for a request item, which holds
 * neither, and for a `call_tool`, whose item holds the connector tool it ran (bridge.ts).
 */
function callOf(
  item: Extract<Turn["items"][number], { type: "toolCall" | "request" }>,
  result: ToolResult | undefined,
): { tool: string; input: unknown } {
  if (result?.call !== undefined) return result.call;
  if (item.type === "toolCall") return item;
  throw new Error(`no call for request ${item.id}`);
}

/**
 * The user's text, and where the files sent with it now are in the agent's computer: their names
 * and types come from the files, so the list is outside content.
 */
export function userText(
  item: Extract<Turn["items"][number], { type: "userMessage" }>,
  wholeText: (file: AgentFile) => string,
) {
  // A long message is sent whole, with where its saved copy is for the agent's tools.
  const text =
    item.file === undefined
      ? item.text
      : `${wholeText(item.file)}\n\n(This message is also saved as a file at ${item.file.path} in your computer.)`;
  const parts = [
    text,
    ...(item.forwarded === undefined ? [] : [forwardedText(item.forwarded)]),
  ];
  if (item.attachments !== undefined) {
    const files = item.attachments.map(
      (file) => `- ${file.path} (${file.mediaType}, ${file.size} bytes)`,
    );
    const sent =
      item.forwarded === undefined
        ? "Files sent with this message"
        : "Files of the forwarded message";
    parts.push(
      `${sent}, now in your computer:\n${outsideContent("attachments", files.join("\n"))}`,
    );
  }
  // Files sent alone, as Slack sends them, and a forward without a note have no text before them.
  return parts.filter((part) => part !== "").join("\n\n");
}

/**
 * A message the user forwarded from another conversation: its sender, time and source with
 * its text, all outside content, since the names are the member's and the agent's to choose and the
 * text was not written to this agent.
 */
function forwardedText(forwarded: ForwardedMessage): string {
  const quoted = [
    ...quoteLines(forwarded),
    ...(forwarded.forwarded === undefined
      ? []
      : ["", "It forwards this message:", ...quoteLines(forwarded.forwarded)]),
  ].join("\n");
  return `The user forwarded this message from another conversation, which you cannot open:\n${outsideContent("forwarded message", quoted)}`;
}

/** A quoted message's sender, time, place and text, as lines. */
function quoteLines(quote: Omit<ForwardedMessage, "forwarded">): string[] {
  const agent = `the agent ${JSON.stringify(quote.agent.name)}`;
  const time = new Date(quote.at);
  const clock = [time.getHours(), time.getMinutes()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  return [
    `From: ${quote.sender === "member" ? "the user" : agent}`,
    `Sent: ${dateOf(quote.at)}, ${clock}`,
    `Where: ${quote.inThread ? "a thread in " : ""}the user's chat with ${agent}`,
    "",
    quote.text,
  ];
}

/**
 * Content the user did not write, as the model receives it: wrapped as
 * `<outside_content source="…">`, with any tag that could open or close such a wrapper escaped,
 * so the content cannot end its wrapper or fake another, and invisible tag characters stripped,
 * in the source as in the content, since a source may hold a server's tool name.
 */
export function outsideContent(source: string, content: string): string {
  return `<outside_content source=${JSON.stringify(inertText(source))}>\n${inertText(content)}\n</outside_content>`;
}

/**
 * Text as the wrapper of outside content holds it: the runner's own tags made inert (`inertTags`)
 * and invisible tag characters stripped. Each line changes on its own, so text joined by line
 * breaks is as long as its parts are.
 */
export function inertText(text: string): string {
  return inertTags(text.replace(/[\u{E0000}-\u{E007F}]/gu, ""));
}

/**
 * A tool's name or a connector tool's ID in a tool name's characters, others written as `_`, so
 * the runner's own text can name a tool a server named (Outside content and cards in the README).
 */
export function toolNameText(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, "_");
}

/**
 * `text` with the runner's own tags made inert: any `<outside_content`, `<conversation_left_out`
 * or `<compacted-summary`, opening or closing, has its `<` written as `&lt;`, so text the runner
 * wraps can neither end its wrapper nor fake one of them. For outside content and a summary's text.
 */
export function inertTags(text: string): string {
  return text.replace(
    /<(\/?)(outside_content|conversation_left_out|compacted-summary)/gi,
    "&lt;$1$2",
  );
}

const systemNames: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

/** Date (without time), operating system and locale, as the chat's first turn found them. */
function environment(startedAt: number, locale: string): string {
  return [
    `Today's date: ${dateOf(startedAt)}`,
    `Operating system: ${systemNames[process.platform] ?? process.platform}`,
    `Locale of the machine running this chat, which may not be the user's: ${locale}`,
  ].join("\n");
}

/** The weekday's name, in the runner's local time zone. */
const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long" });

/**
 * The runner's local date with its weekday, as 2026-11-26, Thursday, so no reader takes the day
 * for the month: for the model's dates, notices and search results alike.
 */
export function dateOf(time: number): string {
  const day = new Date(time);
  const iso = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  return `${iso}, ${weekday.format(day)}`;
}
