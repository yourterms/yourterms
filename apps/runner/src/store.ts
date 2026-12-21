// The runner's database: one SQLite file per runner, in its home.
//
// The events table is the log. Each thread is its ordered events, numbered 1, 2, 3, … The threads
// and turns tables are views built from those events, and the items table is an index onto them:
// `append` writes an event and applies it to the views in the same transaction, so a view never
// disagrees with the log and could be rebuilt from it. The one rewrite of the log is a member's
// message they delete (`deleteMessage`): the events that carried it are rewritten to hold it
// deleted, so the log keeps none of its words. Agents, files, MCP servers,
// submission receipts and withdrawals are plain tables; none is a thread event, and neither is what
// each chat's requests to the model are built from (prefixes, turn_contexts, turn_connectors, tool_results,
// compactions, usage, continuations and deliveries), nor are the logs of background tasks in the
// agents' computers. The activity table, the Activity tab's rows, is kept from the log as the views
// are, with whether the member has read each.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import {
  type Activity,
  type ActivityRead,
  type Agent,
  type AgentFile,
  type AliasImpact,
  type EndedTurn,
  type FollowUpItem,
  type Item,
  isThread,
  type Language,
  type LearningChange,
  type LiveItem,
  MAX_LAST_MESSAGE_LENGTH,
  MAX_ROUTINE_RUNS,
  MAX_SIGN_INS,
  MAX_THREAD_LINKS,
  MAX_TITLE_LENGTH,
  MAX_UNREAD_ACTIVITY,
  MAX_UNREAD_MESSAGES,
  type McpServer,
  type MessageRef,
  type ModelAlias,
  type ModelSelection,
  PAUSE_AFTER_FAILURES,
  plainText,
  type Reaction,
  type RequestItem,
  type Routine,
  type RoutineRun,
  selectionOf,
  type TaskItem,
  THREAD_PARENT_TYPES,
  type Thread,
  type ThreadDeltaParams,
  type ThreadEvent,
  type ThreadEventParams,
  type Turn,
  unhandled,
  whenLive,
} from "@yourterms/protocol";
import type { JSONValue, ProviderMetadata, SystemModelMessage } from "ai";
import type { Compaction, Rebuilt } from "./compaction.ts";
import type { ContinuationRule, Usage } from "./counting.ts";
import { Inspections } from "./inspection.ts";
import {
  BASELINE_VERSION,
  repliersOf,
  SCHEMA,
  SCHEMA_VERSION,
  STEPS,
  storedVersion,
  unreadFromOf,
  withFunctions,
} from "./schema.ts";
import type { Used } from "./state.ts";
import { Secret, Vault } from "./vault.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const LEARNING_AGE = 30 * 24 * 60 * 60_000;

/** `text` on one line, cut to `MAX_LAST_MESSAGE_LENGTH` between graphemes. */
function oneLine(text: string): string {
  let cut = "";
  for (const { segment } of graphemes.segment(
    text.replace(/\s+/g, " ").trim(),
  )) {
    if (cut.length + segment.length > MAX_LAST_MESSAGE_LENGTH) break;
    cut += segment;
  }
  return cut;
}

/**
 * A thread's `lastMessage` on one line, cut to its limit between graphemes: the member's text as
 * written, the agent's Markdown as plain text, taken from the whole reply before it is cut.
 */
export function lastMessage(
  author: "member" | "agent",
  text: string,
): Thread["lastMessage"] {
  const cut = oneLine(author === "agent" ? plainText(text) : text);
  return cut === "" ? null : { author, text: cut };
}

/**
 * Whether a member's message counted as one of its thread's `replies`: one of the thread's own
 * that started a turn (`startsTurn`), sent or queued, or was steered into one; a copy a thread sent to its chat and a message that started a thread count none.
 * Sending and deleting both follow it.
 */
function countsAsReply(
  message: Extract<Item, { type: "userMessage" }>,
  startsTurn: boolean,
): boolean {
  return (
    (startsTurn || message.steered === true) &&
    message.fromThread === undefined &&
    message.startedThread === undefined
  );
}

/** A thread's `repliers` once `author` wrote its newest message: `author` first, each once. */
export function withReplier(
  repliers: Thread["repliers"],
  author: "member" | "agent",
): Thread["repliers"] {
  return [author, ...repliers.filter((other) => other !== author)];
}

/** A thread just made `at`: no turn, card, task, message or reply yet. */
export function newThread(
  fields: Pick<
    Thread,
    | "id"
    | "title"
    | "agentId"
    | "modelId"
    | "archived"
    | "parent"
    | "ownerChatId"
  >,
  at: number,
): Thread {
  return {
    ...fields,
    pinned: false,
    activeTurnId: null,
    openCards: 0,
    openQuestions: 0,
    runningTasks: 0,
    lastMessage: null,
    createdAt: at,
    lastActivityAt: at,
    replies: 0,
    repliers: [],
    unreadFrom: null,
    hasReply: false,
    failed: false,
    failedThreads: 0,
  };
}

/**
 * A thread's first title, shown at once until a made one replaces it (as Hermes's): the first
 * line of its first message, at most 48 graphemes; a longer line is cut at its last word that fits,
 * or at 47 graphemes when that word starts in its first half, with "…" after it. A grapheme that
 * would not fit the title's length limit, such as one stacked with thousands of combining marks,
 * ends it.
 */
export function titleOf(text: string): string {
  const line = (text.trim().split("\n", 1)[0] ?? "").replace(/\s+/g, " ");
  const segments = [...graphemes.segment(line)].map(({ segment }) => segment);
  if (segments.length <= 48 && line.length <= MAX_TITLE_LENGTH)
    return line || "New chat";
  let title = "";
  for (const segment of segments.slice(0, 47)) {
    if (title.length + segment.length >= MAX_TITLE_LENGTH) break;
    title += segment;
  }
  const word = title.lastIndexOf(" ");
  return `${(word > title.length / 2 ? title.slice(0, word) : title).trimEnd()}…`;
}

/** A routine's row: the routine without its next time and newest run, and its next time. */
type RoutineRow = { routine: string; next_at: number | null };
type FailureStreak = { count: number; first: number | null };
type ActivityRoutine = {
  paused: number;
  next_at: number | null;
  streak?: FailureStreak;
};

/** An event as the readers select it, to take its item with `carried`. */
type Carrier = { type: string; event: string };

/**
 * The item an event carries whole, from `events` joined on an item's `seq` or `start_seq`: the
 * user's message a turn starts with, or the item of an item event. Read in JavaScript, because
 * SQLite's JSON functions refuse JSON nested past 1,000 levels.
 */
function carried({ type, event }: Carrier): Item {
  const parsed = JSON.parse(event);
  return type === "turn/started" ? parsed.turn.items[0] : parsed.item;
}

/** A line that says the agent changed its memory or a skill. */
function isChange(
  item: Item,
): item is Extract<
  Item,
  { type: "memoryChanged" | "skillChanged" | "skillNotCleared" }
> {
  return (
    item.type === "memoryChanged" ||
    item.type === "skillChanged" ||
    item.type === "skillNotCleared"
  );
}

/** Whether an item is live, as its index row keeps it. */
const isLive = (item: Item) => (whenLive(item) === null ? 0 : 1);

/**
 * The item that holds the same message as `item`, which its index row keeps (`link`): the item a
 * follow-up was sent as, for a chat's copy of a thread's message that message (or the follow-up
 * it was while it waited), and for a result posted from a thread the item there it came from, so
 * the repliers' index leaves it out (`items_agent_replies`); null for any other item.
 */
function linkOf(item: Item): string | null {
  if (item.type === "followUp") return item.sentAs ?? null;
  if (item.type === "userMessage" || item.type === "agentMessage")
    return item.fromThread?.itemId ?? null;
  return null;
}

/** The item types a thread can hang on, as an SQL list. */
const PARENT_TYPES = THREAD_PARENT_TYPES.map((type) => `'${type}'`).join(", ");

/** The types of the lines that say the agent changed its memory or a skill, as an SQL list. */
const CHANGE_TYPES = "'memoryChanged', 'skillChanged', 'skillNotCleared'";

/** Tools whose output only repeats the chats, which the search index holds already. */
const UNINDEXED_TOOLS = new Set(["search_chats", "read_chat_item"]);

/**
 * Each conversation in the request, starting here and following only its source links.
 * Every link has its own last turn, last item, and possibly a turn still running when
 * the branch started. Stop as soon as the preceding source is before the checkpoint.
 * A branch never visits its siblings or the newer turns in any source.
 */
const SOURCES = `WITH RECURSIVE sources(source_id, last_turn, cut, unfinished, inherit, through_item, depth) AS (
  SELECT $thread, ${Number.MAX_SAFE_INTEGER}, NULL, NULL, 1, ${Number.MAX_SAFE_INTEGER}, 0
  UNION ALL
  SELECT forks.chat_id, point.rowid, items.n, fork_unfinished.turn_id,
    sources.inherit AND forks.inherit, forks.through_item, sources.depth + 1
  FROM sources JOIN forks ON forks.thread_id = sources.source_id
    JOIN items ON items.id = forks.item_id JOIN turns AS point ON point.id = items.turn_id
    LEFT JOIN fork_unfinished ON fork_unfinished.thread_id = forks.thread_id
  WHERE point.rowid >= coalesce((SELECT rowid FROM turns WHERE id = $from), 0)
)`;

/** The nearest pointer for this output, as each source had it when the branch split off. */
const POINTER = `(SELECT p.rowid FROM sources AS holder CROSS JOIN fork_pointers AS p
  WHERE p.thread_id = holder.source_id AND p.item_id = tool_results.item_id
    AND p.n <= holder.through_item
  ORDER BY holder.depth LIMIT 1)`;

/** Only the inherited portion of a source counts as the conversation's own history. */
const SOURCE_ITEM = `source_id = items.thread_id AND items.turn_id IS NOT unfinished
  AND (sources.cut IS NULL OR items.n <= sources.cut AND turns.rowid <= last_turn)`;

/** One range of turns_by_thread per source. Only read the turns the request needs. */
const HISTORY = `${SOURCES}, history AS (
  SELECT turns.id AS history_id, sources.* FROM sources CROSS JOIN turns
  WHERE turns.thread_id = source_id AND turns.id IS NOT unfinished
    AND turns.rowid >= coalesce((SELECT rowid FROM turns WHERE id = $from), 0)
    AND turns.rowid <= min(last_turn,
      coalesce((SELECT rowid FROM turns WHERE id = $through), ${Number.MAX_SAFE_INTEGER}))
)`;

/**
 * The branches affected by deleting a source (?1). For a single message, start only
 * with the branches whose cutoff includes it (?2). Deletion has to reach their copies
 * of a checkpoint and any continuation data bound to the removed history.
 */
function descendants(ofMessage: boolean): string {
  return `WITH RECURSIVE children(id) AS (
    SELECT thread_id FROM forks WHERE chat_id = ?1
      ${ofMessage ? "AND (SELECT n FROM items WHERE items.id = forks.item_id) >= ?2" : ""}
    UNION ALL
    SELECT forks.thread_id FROM children JOIN forks ON forks.chat_id = children.id
  ) SELECT id FROM children`;
}

/**
 * The bound on the order of what the chat `$chat` stored (a compaction's or a prefix revision's
 * `n`) before the request that first carried its message `$item` was built: stored before it, the
 * request was built from it. The agent's own reply came from that request, so the bound is its
 * order; the member's message, or a message a thread sent to the chat, went out with the first
 * request after it, which a compaction or a new prefix at its turn's start may precede, so the
 * bound is the first message or tool call after it. A background review's change, stored after
 * later turns may have run, stands for the chat the review read as its turn ended, so its bound is
 * the first item of any kind after that turn's own items, a Compact's line included.
 */
const SENT_BEFORE = `SELECT CASE
  WHEN message.type = 'agentMessage' AND NOT EXISTS (
    SELECT 1 FROM events WHERE events.thread_id = message.thread_id AND events.seq = message.seq
      AND events.event ->> '$.item.fromThread' IS NOT NULL)
  THEN message.n
  WHEN message.type = 'userMessage' AND EXISTS (
    SELECT 1 FROM events WHERE events.thread_id = message.thread_id AND events.seq = message.start_seq
      AND events.event ->> '$.turn.items[0].startedThread' = $thread)
  THEN message.n
  WHEN message.type IN (${CHANGE_TYPES}) THEN coalesce(
    (SELECT min(later.n) FROM items AS later
     WHERE later.thread_id = $chat AND later.type NOT IN (${CHANGE_TYPES})
       AND later.n > coalesce((SELECT max(own.n) FROM items AS own
         WHERE own.turn_id = message.turn_id AND own.type NOT IN (${CHANGE_TYPES})), message.n)),
    9223372036854775807)
  ELSE coalesce(
    (SELECT min(later.n) FROM items AS later INDEXED BY items_said
     WHERE later.thread_id = $chat AND later.n > message.n
       AND later.type IN ('userMessage', 'agentMessage', 'toolCall')),
    9223372036854775807)
  END
  FROM items AS message WHERE message.id = $item`;

/** `text` as an FTS5 string, so nothing the model or the member wrote is query syntax. */
function quoted(text: string): string {
  return `"${text.replaceAll('"', '""')}"`;
}

/**
 * The FTS5 query for the rows whose `column` holds every one of `words` as a word or the start of
 * one: of the agent `agentId`, its ID one token without hyphens, or of every agent for null.
 */
function everyWordStart(
  column: string,
  words: string[],
  agentId: string | null,
): string {
  const every = words.map((word) => `${quoted(word)} *`).join(" AND ");
  const scope =
    agentId === null
      ? ""
      : `agent : ${quoted(agentId.replaceAll("-", ""))} AND `;
  return `${scope}${column} : (${every})`;
}

/** The most a page of turns holds, in bytes of JSON, unless its one turn is larger. */
const PAGE_BYTES = 4 * 1024 * 1024;
/** Leave room under the line limit for MAX_THREAD_LINKS branch headers per message. */
const PAGE_ITEMS = 128;

/**
 * An accepted submission's receipt: the digest of its payload (`digestOf`), which a repeat must
 * match, so the receipt keeps none of the message's words, and the thread and turn it made.
 */
type Receipt = { digest: string; threadId: string; turnId: string };

/**
 * What a thread's next `thread/updated` takes its texts from (`textsFrom`): the items a title set
 * anew comes from, none for the member's rename, and the message a new last message comes from.
 */
type Texts = { title?: string[]; preview?: string };

/** The digest a receipt keeps of a submission's payload (`submissionPayload`). */
export function digestOf(payload: string): string {
  return createHash("sha256").update(payload).digest("base64");
}

/**
 * What reaches the agent of a card the member answered or closed (requests.ts) or of a background
 * task that ended (tasks.ts), stored before it is sent: the card's or the task's item; the user
 * message the model reads, or for a finished connection the
 * server it added (`serverId`), whose message is written when a turn claims it, from what that
 * turn's tools are (fixed at its start, so their definitions stay cached);
 * whether it holds the member's own words (an answer to a question, which a summary keeps whole as
 * their latest input); whether it is held until a long answer's
 * file is in the agent's computer, or a task's notice until a deletion of its chat failed; and the language of the connection it came from, for a turn it
 * wakes.
 */
type Delivery = {
  itemId: string;
  text: string;
  /** A text answer's length before adding the question and any saved file's path. */
  answerSize?: number;
  serverId: string | null;
  words: boolean;
  held: boolean;
  language: Language | null;
};

/** A delivery waiting for a turn (`Store.nextDelivery`), by its row number. */
type Pending = Pick<Delivery, "itemId" | "text" | "serverId"> & {
  n: number;
};

/**
 * A delivery a turn claimed, as its requests send it: after the results of the tool call `after`,
 * the turn's last call when it was claimed, or at the turn's start for null.
 */
export type Claimed = Pick<Delivery, "itemId" | "text" | "words"> & {
  after: string | null;
  n?: number;
  pointer?: true;
};

/** What a tool call returned to the model, and the number of the model call in its turn that asked. */
export type ToolResult = {
  /** The text the model is sent as the call's result. */
  content: string;
  /** The number of the model call in its turn that asked for it. */
  step: number;
  /**
   * For a tool's own output (not a text the runner wrote, such as a placeholder or a request's
   * answer): the form `content` sends it in, and its length in characters. `whole` is the output
   * itself, `preview` its preview with its size and the file it is saved as, `pointer` one
   * line that says how to read it back.
   */
  output?: { form: "whole" | "preview" | "pointer"; size: number };
  /** The ID the model was sent the call with. */
  callId: string;
  /**
   * The result the model was given, before it was wrapped: for a tool's own output kept whole, so
   * it can be read back whatever form it is sent in; a long one's file holds it instead.
   */
  result?: string;
  /** The runner's own note on the result, sent after its wrapper (tools.ts, `ToolOutcome`). */
  note?: string;
  /** Whether a cap left out part of the output before it was kept. */
  cut?: boolean;
  /**
   * The tool and input the model called it with, for an item that holds another: a request item,
   * which holds no call, and a `call_tool`, whose item holds the connector tool it ran (bridge.ts).
   */
  call?: { tool: string; input: unknown };
  /** An image after the call's results. Null preserves its place when this reader cannot use it. */
  image?: ToolImage | null;
};

export type ToolImage = { mediaType: string; data: Uint8Array };

/**
 * What a provider returned with one part of a model call for continuing the chat: Claude's
 * thinking signatures, Gemini's thought signatures, OpenRouter's reasoning details. Later requests
 * to the same model send it back as it came (prompt.ts), until a rewrite deletes it.
 */
export type Continuation = {
  turnId: string;
  /** The model call of the turn it came with, and the part's place in that call's stream. */
  step: number;
  part: number;
  /** Which rewrites delete it (`ContinuationRule`). */
  rule: ContinuationRule;
  /** The model that returned it, which alone is sent it. */
  model: string;
  /**
   * The item it is sent with: its own; for a part without text the item that followed it in its
   * model call, or when none did the one before it.
   */
  itemId: string;
  /**
   * A digest of the system messages and tool definitions of the request it came back from
   * (`prefixDigest`): Claude binds its thinking to them as to the messages, so `bound` data goes
   * once they change.
   */
  prefix: string;
  data: ContinuationData;
  /**
   * What the request it came back from held: the order of its first stored item (null for none),
   * the message its checkpoint repeated, and the store's deletions when it was built.
   */
  held: { from: number | null; latest: string | null; builtAt: number };
};

/**
 * What a continuation row sends: a reasoning part, placed before its item's own content (after it
 * for a part that ended its model call, `after`), with that many characters of the item's text (a
 * reasoning item's; 0 for any other) and the provider's data; a tool call's provider data; or
 * fields of the item's assistant message, which the OpenAI-compatible adapter drops and the
 * transport hook keeps (config.ts).
 */
export type ContinuationData =
  | { reasoning: number; options: ProviderMetadata; after?: true }
  | { call: ProviderMetadata }
  | { message: Record<string, JSONValue> };

/** A tool's output as `toolOutputs` lists it, for the pointer pass (compaction.ts). */
type ToolOutput = {
  itemId: string;
  turnId: string;
  step: number;
  tool: string;
  /** Where a long output is saved in the agent's computer. */
  file: { path: string } | undefined;
  form: "whole" | "preview" | "pointer";
  size: number;
  /** Whether the call failed, and whether a cap cut its output: a pointer keeps both. */
  failed: boolean;
  cut: boolean;
  /** The runner's note on it, which a pointer keeps, as it may name a task. */
  note?: string;
};

/** An item of an agent's chats as `search_chats` and `read_chat_item` see it. */
export type ChatItem = {
  item: Item;
  threadId: string;
  /** The chat's title. */
  title: string;
  /** Whether the conversation is a thread of the agent’s main chat. */
  onMessage: boolean;
  /** When the item's turn started. */
  startedAt: number;
  /** For a search: the item is its chat's first message, found because the chat's title matched. */
  titleMatch?: true;
};

/**
 * A part of a search, as `search_chats` reads the model's query: a word, a phrase of several words
 * in order, or with `prefix` a word start (a phrase's last word). Its words hold only letters and
 * digits, as the index splits text.
 */
export type SearchTerm = { words: string[]; prefix: boolean };

/**
 * Where a page of a chat's threads starts: after the thread with latest activity `at` and ID `id`,
 * the last of the page before; null for the first page.
 */
export type Cursor = { at: number; id: string } | null;

/**
 * A page of `select`, a query over one index ordered by time, newest first, and then ID that names
 * them `at` and `id` and ends in its WHERE clause: at most `$limit` rows after the cursor. After a
 * cursor it reads two ranges, each in the index's order from where it starts: the rows at the
 * cursor's time after its ID, then those before its time, so the rows before the cursor, also those
 * tied with it, are never visited.
 */
function pageAfter(select: string, after: Cursor): string {
  const order = "at DESC, id";
  if (after === null) return `${select} ORDER BY ${order} LIMIT $limit`;
  return `SELECT * FROM (${select} AND at = $at AND id > $id ORDER BY id LIMIT $limit)
    UNION ALL
    SELECT * FROM (${select} AND at < $at ORDER BY ${order} LIMIT $limit)
    ORDER BY ${order} LIMIT $limit`;
}

/**
 * What of the current chat its request shows whole, which a search leaves out, so a question is
 * not found as its own answer: its items from `from` on, apart from a tool output sent as a
 * preview or pointer, and the member's latest input a checkpoint repeats.
 */
export type Shown = {
  threadId: string;
  /** The first item the request holds from the store; undefined when it holds none. */
  from: string | undefined;
  /** The item a checkpoint repeats as the member's latest input; undefined when it repeats none. */
  latest: string | undefined;
};

/**
 * An MCP server as stored: what `McpServer` shows, the server's own title, each listed tool with its
 * title and input schema, and the names of the tools the member switched off, kept across
 * reconnects. The title and icon come with the first connection that gives them, so a record from
 * before has none.
 */
export type McpServerRecord = Omit<McpServer, "tools" | "icon"> & {
  title?: string;
  icon?: string;
  tools: {
    name: string;
    title?: string;
    /** The Apps SDK's status text while a call runs (`openai/toolInvocation/invoking`) and after. */
    invoking?: string;
    invoked?: string;
    description: string;
    inputSchema: unknown;
  }[];
  off: string[];
};

/** An MCP server's secrets, kept in the vault and sealed (`Secret`), so no result or event carries them. */
export type McpSecrets = {
  /** A remote server's address as the member gave it, with any credentials in it; null for a local program. */
  url: Secret<string | null>;
  headers: Secret<Record<string, string>>;
  env: Secret<Record<string, string>>;
  clientSecret: Secret<string | null>;
  oauth: Secret<McpOAuth>;
};

/** What a browser sign-in left: the registered client, the tokens and where the server's sign-in was found. */
export type McpOAuth = {
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  /** When the access token expires, by the runner's clock. */
  expiresAt?: number;
  discovery?: OAuthDiscoveryState;
};

/** An item of an agent's chats as a search ranks it: where its current form is, not the form. */
type ChatItemRow = {
  id: string;
  thread_id: string;
  turn_id: string;
  seq: number;
  title: string;
  on_message: number;
  started_at: number;
};

/** Turns in the order they started, and the cursor for the ones before them, if any. */
type TurnPage = { turns: Turn[]; earlier: string | null };

/** A turn with the notices appended before it as they were first sent (null until its first request). */
export type TurnInContext<T extends Omit<Turn, "items"> = Turn> = {
  turn: T;
  notices: string[] | null;
  /** The notice of a changed connector list sent at its start (bridge.ts); null for none. */
  connectors: string | null;
  /** Where this turn belongs and how far into its source the branch reads. */
  sourceId: string;
  cut: number | null;
  final: boolean;
  inherited: boolean;
};

/** What an Activity row says, before it is stored. */
type ActivityRow = Pick<
  Activity,
  | "kind"
  | "text"
  | "questions"
  | "status"
  | "turnId"
  | "itemId"
  | "routine"
  | "serverId"
>;
/** What a card or a task says, without the turn the event names. */
type ItemRow = Omit<ActivityRow, "turnId">;

/**
 * The Activity row of a card the agent opens: a question, a card of several as one row with its
 * questions in order, or a Connect card's server.
 */
function cardRow({ id, request }: RequestItem): ItemRow {
  switch (request.kind) {
    case "question":
      return {
        kind: "question",
        text: request.question,
        status: null,
        itemId: id,
      };
    case "questions":
      return {
        kind: "question",
        text: request.questions.map(({ question }) => question).join(" "),
        ...(request.questions.length > 1 && {
          questions: request.questions.length,
        }),
        status: null,
        itemId: id,
      };
    case "connect":
      return {
        kind: "connect",
        text: request.server.name,
        status: null,
        itemId: id,
      };
  }
}

/**
 * Why a run that failed without a line of its own stopped, and what to do, for its Activity row:
 * each names its cause and its fix.
 */
const RUN_ENDS: Record<NonNullable<RoutineRun["end"]>, string> = {
  stopped: "Stopped.",
  timeLimit: "Stopped after an hour. Split the task into runs.",
  hostStopped: "Host stopped. Check the thread before retrying.",
  stepLimit: "Step limit reached. Split the work into smaller runs.",
  outputLimit: "Reply cut short. Ask for a shorter report.",
  noReply: "No reply. Check the work in the thread.",
};

/**
 * A card as its thread's line marks it: open, or how it was settled with the answer as the
 * member gave it, the options picked by their labels or the text's first line; none for a
 * Connect card's server.
 */
function cardOf(card: RequestItem): NonNullable<Thread["card"]> {
  const { request, answer } = card;
  const labels = (ids: string[], options: { id: string; label: string }[]) =>
    options.flatMap(({ id, label }) => (ids.includes(id) ? [label] : []));
  const given =
    answer?.type === "option" && request.kind === "question"
      ? labels([answer.optionId], request.options)
      : answer?.type === "text"
        ? [firstLine(answer.text)]
        : answer?.type === "answers" && request.kind === "questions"
          ? answer.answers.flatMap((each, index) =>
              each.type === "options"
                ? labels(
                    each.optionIds,
                    request.questions[index]?.options ?? [],
                  )
                : each.type === "text"
                  ? [firstLine(each.text)]
                  : [],
            )
          : [];
  return {
    kind: request.kind === "connect" ? "connect" : "question",
    status: card.status,
    answer: given.length === 0 ? null : (preview(given.join(", ")) ?? null),
    ...(card.by !== undefined && { by: card.by }),
  };
}

/**
 * A typed answer's first line that holds text, as a card's mark shows it, split at every line break
 * Unicode has (LF, CR, CRLF, the line and paragraph separators, and the others `\v`, `\f` and NEL).
 */
const firstLine = (text: string) =>
  text
    .split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/)
    .find((line) => line.trim() !== "") ?? "";

/**
 * An Activity row's text on one line, cut to `MAX_LAST_MESSAGE_LENGTH`: between graphemes as a
 * thread's last message is, or between code points when even the first grapheme is longer.
 */
function preview(text: string): string | undefined {
  const cut = oneLine(text);
  if (cut !== "") return cut;
  let points = "";
  for (const point of text.replace(/\s+/g, " ").trim()) {
    if (points.length + point.length > MAX_LAST_MESSAGE_LENGTH) break;
    points += point;
  }
  return points === "" ? undefined : points;
}

/** How a task's end can come without the member or the agent stopping it. */
const endsOnItsOwn = new Set<TaskItem["stoppedBy"]>([
  null,
  "time_limit",
  "output_limit",
  "idle_limit",
]);

/**
 * Whether a task's end is a failure no one chose: it failed, was lost or was stopped at a limit,
 * not stopped by the member or the agent. Such an end marks its agent failed when it is its chat's
 * and makes an Activity row; a finished task makes neither, as the chat's reply says it.
 */
export function failedOnItsOwn(
  task: TaskItem,
): task is TaskItem & { status: "failed" | "stopped" | "lost" } {
  return (
    task.status !== "running" &&
    task.status !== "completed" &&
    endsOnItsOwn.has(task.stoppedBy)
  );
}

/** The Activity row of a task that failed on its own, as the agent hears of it; null otherwise. */
function taskEndRow(task: TaskItem): ItemRow | null {
  if (!failedOnItsOwn(task)) return null;
  return {
    kind: "task",
    text: task.title,
    // A stop of no known cause is no limit's.
    status:
      task.status === "stopped" && task.stoppedBy === null
        ? "interrupted"
        : task.status,
    itemId: task.id,
  };
}

/**
 * A member's message, or a follow-up that held it, as stored (`#messageCopies`): its thread
 * and turn, its index row's order and the events of its first and current forms, and that form.
 */
type Copy = {
  threadId: string;
  turnId: string;
  n: number;
  startSeq: number;
  seq: number;
  item: Extract<Item, { type: "userMessage" | "followUp" }>;
};

/**
 * A member's message or follow-up as its deletion leaves it: `deleted`, without its
 * text, files, saved file or the message it forwarded; a follow-up still waiting or offered back is
 * withdrawn with it, so it is never sent.
 */
function deletedForm(item: Copy["item"]): Copy["item"] {
  const { attachments: _, file: __, forwarded: ___, ...kept } = item;
  const gone = { ...kept, text: "", deleted: true as const };
  return gone.type === "followUp" &&
    (gone.status === "waiting" || gone.status === "returned")
    ? { ...gone, status: "withdrawn" }
    : gone;
}

/** The title of a thread whose first message, which gave it its title, was deleted. */
const UNTITLED_THREAD = "Thread";

/**
 * The source of a branch, the message’s item ID (the fork’s cut) and
 * turn, the message's place in the order items started (`n`), and whether the thread's requests
 * still send the chat's continuation data.
 */
type Fork = {
  chatId: string;
  itemId: string;
  turnId: string;
  n: number;
  inherit: boolean;
  /** The chat's turn the fork leaves out, running as it started (`fork_unfinished`). */
  unfinished: string | null;
};

/**
 * Opens the SQLite file at `path`, runs `setup`, and takes an exclusive lock on it, held while the
 * connection is open; the operating system drops it when the process ends, also when it is killed.
 * The wait lets a runner that is just stopping finish before a new one gives up.
 */
function locked(path: string, setup = ""): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA locking_mode = EXCLUSIVE;
      ${setup}
      BEGIN EXCLUSIVE; COMMIT;
    `);
  } catch (error) {
    db.close();
    const busy = (error as { errcode?: number }).errcode === 5; // SQLITE_BUSY
    if (!busy) throw error;
    throw new Error(`Another runner is using ${path}.`, { cause: error });
  }
  return db;
}

/** A model provider's key's ID in the vault, which no MCP server's (a UUID) or the check row can take. */
const modelKeyId = (provider: string) => `model-key:${provider}`;

/** Only explicit choices move. A routine inheriting its agent's model follows it as before. */
export type AliasMove = Pick<AliasImpact, "id" | "kind"> & { detach: boolean };

export type AliasUpgrade = {
  alias: ModelAlias;
  from: ModelSelection;
  allowance: number;
};

export class Store {
  /**
   * The one-runner lock: `runner.lock` beside the database, taken before the database or the vault
   * is read and held until the store closes, so starts on one home take turns and each decides on
   * the files as the one before it left them.
   */
  readonly #home: DatabaseSync;
  readonly #db: DatabaseSync;
  /** The credentials vault beside the database (vault.ts), which holds the MCP servers' secrets. */
  readonly #vault: Vault;
  readonly #onEvent: (params: ThreadEventParams) => void;
  readonly #onDelta: (params: ThreadDeltaParams) => void;
  readonly #onActivity: (
    activity: Activity,
    change: "added" | "changed",
  ) => void;
  readonly #onSourcesErased: (agentId: string) => void;
  /** The runner's clock, for when each item started. */
  readonly #now: () => number;
  /** Events appended in the open transaction; they go to `onEvent` once it commits. */
  #pending: ThreadEventParams[] = [];
  /** Activity rows the open transaction added or changed; they go to `onActivity` after its events. */
  #pendingActivity: [Activity, "added" | "changed"][] = [];
  /** Servers whose secrets leave the vault once the open transaction commits. */
  #vaultDeletes: string[] = [];
  /** Each turn's last reply the open transaction looked up (`#lastReplyItem`). */
  #replies = new Map<string, { id: string; text: string } | undefined>();
  /**
   * Items started and not yet completed in this process, by turn and then by item in the order
   * they started, with the text streamed into them so far (`stream`), which only this copy holds:
   * the item's index row and events are written when it starts and when it completes, so a delta
   * costs the same however long its turn is. A turn is here only while it has open items.
   */
  readonly #open = new Map<string, Map<string, Item>>();
  /** What undoes the open transaction's changes to `#open`, in the order they were made. */
  #undo: (() => void)[] = [];
  /** How many deletions of a member's message the database holds, the latest's number. */
  #deletions = 0;
  /** A removed source leaves no item row to check when an earlier request finishes. */
  #sourceRemoved = 0;
  readonly inspections: Inspections;
  /** The items the next change of a thread's title or last message comes from (`textsFrom`). */
  #texts: Texts = {};

  /**
   * Opens the database and takes its lock; `onEvent` hears each event after it is stored,
   * `onDelta` each delta `stream` adds to an open item, and `onActivity` each Activity row an event
   * made, after the transaction's events. A new database gets the schema. One at an older
   * version gets the storage steps after its own, all in one transaction, so a step that fails
   * leaves it as it was. One older than the baseline, which only a development machine holds, is
   * moved aside to `<path>.bak`, with its WAL files, and a new one takes its place: its agents and
   * chats are not carried over. One at a newer version is refused before the vault opens and left
   * as it is. The vault opens beside it with the key file the owner set (`vaultKey`), or its
   * generated one, and a key that is missing or does not open it is refused.
   */
  constructor(
    path: string,
    onEvent: (params: ThreadEventParams) => void,
    onDelta: (params: ThreadDeltaParams) => void,
    now: () => number = Date.now,
    onActivity: (
      activity: Activity,
      change: "added" | "changed",
    ) => void = () => {},
    vaultKey?: string,
    onSourcesErased: (agentId: string) => void = () => {},
  ) {
    this.#onEvent = onEvent;
    this.#onDelta = onDelta;
    this.#onActivity = onActivity;
    this.#onSourcesErased = onSourcesErased;
    this.#now = now;
    this.#home = locked(join(dirname(path), "runner.lock"));
    // Read without writing, so a database or vault this host refuses stays exactly as it was.
    let version: number;
    try {
      version = storedVersion(path);
      if (version > SCHEMA_VERSION)
        throw new Error(
          `${path} is at storage version ${version}, which a newer host wrote; this host knows up to ${SCHEMA_VERSION}. Run that version of the host or a later one; the database is left as it is.`,
        );
      // The vault's own refusals come before a database older than the baseline is moved aside.
      this.#vault = new Vault(dirname(path), vaultKey);
    } catch (error) {
      this.#home.close();
      throw error;
    }
    try {
      if (version > 0 && version < BASELINE_VERSION) {
        // Every file of an earlier backup goes first, so none of its log attaches to this one.
        for (const suffix of ["", "-wal", "-shm"])
          rmSync(`${path}.bak${suffix}`, { force: true });
        for (const suffix of ["", "-wal", "-shm"])
          if (existsSync(path + suffix))
            renameSync(path + suffix, `${path}.bak${suffix}`);
        console.error(
          `storage version ${version} is older than ${BASELINE_VERSION}, the oldest this host carries forward: moved to ${path}.bak, its agents and chats not carried over; starting a new database`,
        );
        version = 0;
      }
      this.#db = locked(
        path,
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
      );
    } catch (error) {
      this.#vault.close();
      this.#home.close();
      throw error;
    }
    withFunctions(this.#db);
    try {
      if (version === 0)
        this.transaction(() => {
          this.#db.exec(SCHEMA);
          this.#db
            .prepare("INSERT INTO meta (key, value) VALUES ('runner_id', ?)")
            .run(randomUUID());
          this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        });
      else if (version < SCHEMA_VERSION) {
        console.error(
          `storage version ${version}: taking it through the storage steps to ${SCHEMA_VERSION}`,
        );
        this.transaction(() => {
          for (const step of STEPS.slice(version - BASELINE_VERSION))
            this.#db.exec(step);
          this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        });
      }
    } catch (error) {
      // The creation or the steps rolled back; the locks go with the connections.
      this.#vault.close();
      this.#db.close();
      this.#home.close();
      throw error;
    }
    this.inspections = new Inspections(this.#db, this);
    this.#deletions = (
      this.#db
        .prepare(
          "SELECT coalesce(max(deleted), 0) AS latest FROM items WHERE deleted > 0",
        )
        .get() as { latest: number }
    ).latest;
  }

  /**
   * How many of the member's messages were deleted, which a request records as it is built
   * (`ChatRequest.builtAt`): one built before the latest deletion is built again before it is sent.
   */
  get deletions(): number {
    return this.#deletions;
  }

  close(): void {
    this.#db.close();
    this.#vault.close();
    this.#home.close();
  }

  /**
   * Removes committed servers' secrets from the vault in one vault commit, after making the commit
   * that removed the servers durable, so a power loss cannot bring back a server whose secrets are
   * gone. Best effort: a failure is logged and leaves encrypted rows no server refers to, which is
   * harmless.
   */
  #removeSecrets(ids: string[]): void {
    try {
      const { busy, log, checkpointed } = this.#db
        .prepare("PRAGMA wal_checkpoint(FULL)")
        .get() as { busy: number; log: number; checkpointed: number };
      if (busy !== 0 || log !== checkpointed)
        throw new Error("The checkpoint did not finish.");
      this.#vault.delete(ids);
    } catch (error) {
      console.error("removing secrets from the vault failed:", error);
    }
  }

  /**
   * Runs `change` in one transaction; its events are sent only after it commits. One that rolls
   * back leaves the open items as they were before it. `change` may not return a promise, which
   * would commit before its awaits ran: the type refuses one whose return type holds a promise.
   */
  transaction<T>(
    change: () => [Extract<T, PromiseLike<unknown>>] extends [never]
      ? T
      : never,
  ): T {
    this.#db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = change();
      this.#db.exec("COMMIT");
    } catch (error) {
      // SQLite has rolled back already after some errors, such as a full disk.
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      this.#vaultDeletes = [];
      this.#pending = [];
      this.#texts = {};
      this.#pendingActivity = [];
      this.#replies.clear();
      for (const undo of this.#undo.reverse()) undo();
      this.#undo = [];
      throw error;
    }
    this.#undo = [];
    this.#replies.clear();
    const removed = this.#vaultDeletes;
    this.#vaultDeletes = [];
    if (removed.length > 0) this.#removeSecrets(removed);
    const committed = this.#pending;
    const activities = this.#pendingActivity;
    this.#pending = [];
    this.#pendingActivity = [];
    for (const params of committed) this.#onEvent(params);
    for (const [activity, change] of activities) {
      // A refused run and the schedule moving past it commit together.
      if (activity.routine && activity.routine.inRow >= PAUSE_AFTER_FAILURES)
        this.#markFailure(activity.routine);
      this.#onActivity(activity, change);
    }
    return result;
  }

  /**
   * Appends the thread's next event and applies it to the views. An item event that opens or
   * settles a card, or starts or ends a background task, is followed by the thread with its
   * `openCards` and `runningTasks` counted again. Call inside `transaction`.
   */
  append(threadId: string, event: ThreadEvent): void {
    const recount = "item" in event && this.#changesCount(event.item);
    this.#record(threadId, event);
    this.#noteActivity(threadId, event, recount);
    if (event.type === "item/updated")
      this.#settleActivity(threadId, event.item);
    if (recount) this.#recount(threadId, event.item);
  }

  /**
   * The server `server` needs the member to sign in again: a request, whose Activity row in its
   * agent's chat offers Reconnect, unless one is open for it already, as after a sign-in that failed
   * on its way, so one connection is one request. Call inside a transaction.
   */
  noteSignIn(server: Pick<McpServerRecord, "id" | "agentId" | "name">): void {
    const chatId = this.agent(server.agentId)?.chatId;
    if (chatId === undefined || this.#signInOpen(server)) return;
    this.#addActivity(chatId, {
      kind: "signIn",
      text: server.name,
      status: null,
      turnId: null,
      itemId: null,
      serverId: server.id,
    });
  }

  /** Whether the connection's sign-in request is open: one entry of `activity_sign_ins`. */
  #signInOpen(server: Pick<McpServerRecord, "id" | "agentId">): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM activity INDEXED BY activity_sign_ins
           WHERE activity ->> '$.agentId' = ? AND activity ->> '$.serverId' = ?
             AND activity ->> '$.kind' = 'signIn' AND activity ->> '$.status' IS NULL`,
        )
        .get(server.agentId, server.id) !== undefined
    );
  }

  /**
   * How many sign-in requests are open for the agent, up to `MAX_SIGN_INS`: read from its open ones
   * alone (`activity_sign_ins`), at most that many, so it costs the same however many it has.
   */
  #openSignIns(agentId: string): number {
    const { count } = this.#db
      .prepare(
        `SELECT count(*) AS count FROM (
           SELECT 1 FROM activity INDEXED BY activity_sign_ins
           WHERE activity ->> '$.agentId' = ? AND activity ->> '$.kind' = 'signIn'
             AND activity ->> '$.status' IS NULL
           LIMIT ?)`,
      )
      .get(agentId, MAX_SIGN_INS) as { count: number };
    return count;
  }

  /**
   * Moves the agent's open sign-in requests to its new chat `chatId`, as a reset leaves the old one,
   * so a request lives until its connection connects or is removed, whatever the chat. Call inside a
   * transaction.
   */
  moveSignIns(agentId: string, chatId: string): void {
    this.#db
      .prepare(
        `UPDATE activity INDEXED BY activity_sign_ins
         SET thread_id = ?1, activity = json_set(activity, '$.threadId', ?1)
         WHERE activity ->> '$.agentId' = ?2 AND activity ->> '$.kind' = 'signIn'
           AND activity ->> '$.status' IS NULL`,
      )
      .run(chatId, agentId);
  }

  /**
   * The server `server` connected again (`answered`) or was removed (`closed`): its open sign-in
   * request is settled and read, as a card's is, which every app hears `changed`. Call inside a
   * transaction.
   */
  settleSignIn(
    server: Pick<McpServerRecord, "id" | "agentId">,
    status: "answered" | "closed",
  ): void {
    const rows = this.#db
      .prepare(
        `UPDATE activity INDEXED BY activity_sign_ins
         SET activity = json_set(activity, '$.status', ?), read = 1
         WHERE activity ->> '$.agentId' = ? AND activity ->> '$.kind' = 'signIn'
           AND activity ->> '$.serverId' = ? AND activity ->> '$.status' IS NULL
         RETURNING n, thread_id, activity`,
      )
      .all(status, server.agentId, server.id) as {
      n: number;
      thread_id: string;
      activity: string;
    }[];
    for (const row of rows)
      this.#pendingActivity.push([
        {
          id: row.n,
          ...(JSON.parse(row.activity) as Omit<
            Activity,
            "id" | "thread" | "read"
          >),
          thread: null,
          read: true,
        },
        "changed",
      ]);
  }

  /**
   * A card settled: its Activity row says how (Answered on the question's row) and is
   * read, whoever settled it and wherever, so the unread count holds only
   * what still needs the member; every app hears the row `changed`.
   */
  #settleActivity(threadId: string, item: Item): void {
    if (item.type !== "request" || item.status === "open") return;
    const row = this.#db
      .prepare(
        `UPDATE activity INDEXED BY activity_by_item
         SET activity = json_patch(activity, ?), read = 1
         WHERE thread_id = ? AND activity ->> '$.itemId' = ?
           AND activity ->> '$.kind' IN ('question', 'connect')
         RETURNING n, activity`,
      )
      // A patch drops a key given null, so a card settled without a name keeps no `by`.
      .get(
        JSON.stringify({ status: item.status, by: item.by ?? null }),
        threadId,
        item.id,
      ) as { n: number; activity: string } | undefined;
    const thread = this.thread(threadId);
    if (row === undefined || thread === undefined) return;
    this.#changedRow(row, thread, true);
  }

  /** The stored Activity row `n` of `thread` changed: every app hears it after the transaction. */
  #changedRow(
    { n, activity }: { n: number; activity: string },
    thread: Thread,
    read: boolean,
  ): void {
    this.#pendingActivity.push([
      {
        id: n,
        ...(JSON.parse(activity) as Omit<Activity, "id" | "thread" | "read">),
        thread: this.#threadName(thread),
        read,
      },
      "changed",
    ]);
  }

  /**
   * Appends an item complete when it starts, such as a line in the transcript: its `item/started`
   * and `item/completed`, then the counts as `append` does. Call inside `transaction`.
   */
  appendComplete(threadId: string, turnId: string, item: Item): void {
    const recount = this.#changesCount(item);
    const started = { type: "item/started" as const, turnId, item };
    this.#record(threadId, started);
    this.#noteActivity(threadId, started, recount);
    this.#record(threadId, { type: "item/completed", turnId, item });
    if (recount) this.#recount(threadId, item);
  }

  /** Whether `item`, as an event now carries it, opens or closes a card or a running task. */
  #changesCount(item: Item): boolean {
    if (item.type !== "request" && item.type !== "task") return false;
    const row = this.#db
      .prepare("SELECT live FROM items WHERE id = ?")
      .get(item.id) as { live: number } | undefined;
    return (row?.live ?? 0) !== isLive(item);
  }

  /**
   * Marks a thread failed, as its background task failed on its own, until the member
   * opens it (`thread/open`). Call inside `transaction`.
   */
  failThread(threadId: string): void {
    const thread = this.thread(threadId);
    if (thread?.ownerChatId === undefined || thread.failed) return;
    this.append(threadId, {
      type: "thread/updated",
      thread: { ...thread, failed: true },
    });
  }

  /** Appends the thread with its open cards and running tasks counted from the item index. */
  #recount(threadId: string, item: Item): void {
    const thread = this.thread(threadId);
    if (thread === undefined) throw new Error(`no thread ${threadId}`);
    this.#record(threadId, {
      type: "thread/updated",
      thread: {
        ...thread,
        openCards: this.openCards(threadId),
        openQuestions: this.openQuestions(threadId),
        runningTasks: this.runningTasks(threadId),
        // Its newest card, by the order cards opened: settling an older one leaves it.
        ...(item.type === "request" &&
          this.#newestCard(threadId) === item.id && { card: cardOf(item) }),
      },
    });
  }

  /** The ID of the card the thread opened last, one step into `items_requests`. */
  #newestCard(threadId: string): string | undefined {
    const row = this.#db
      .prepare(
        `SELECT id FROM items INDEXED BY items_requests WHERE thread_id = ? AND type = 'request'
         ORDER BY n DESC LIMIT 1`,
      )
      .get(threadId) as { id: string } | undefined;
    return row?.id;
  }

  /**
   * Appends `event` as the thread's next and applies it. A `thread/updated` carries where the
   * thread's unread replies start as the Activity rows say now (`unreadFrom`), whatever header its
   * caller read, so the turn's end that follows its reply's row carries that row.
   */
  #record(threadId: string, appended: ThreadEvent, counted = false): void {
    if (!this.#db.isTransaction)
      throw new Error("append outside a transaction");
    const before =
      appended.type === "thread/updated" ? this.thread(threadId) : undefined;
    // A chat's count of failed threads is the store's (`#countFailed`), whatever header the caller
    // read.
    // An item carries when it started (`at`), the store's, so each of its forms keeps the first.
    const event: ThreadEvent =
      appended.type === "thread/updated"
        ? {
            ...appended,
            thread: {
              ...appended.thread,
              unreadFrom: this.#unreadFrom(threadId),
              hasReply: this.#hasReply(threadId),
              ...(!counted && {
                failedThreads: before?.failedThreads ?? 0,
              }),
            },
          }
        : appended.type === "turn/started"
          ? {
              ...appended,
              turn: {
                ...appended.turn,
                items: appended.turn.items.map((item) =>
                  this.#stamped(item, threadId),
                ),
              },
            }
          : appended.type === "turn/completed" ||
              appended.type === "reaction/added"
            ? appended
            : {
                ...appended,
                item: this.#stamped(appended.item, threadId, appended.turnId),
              };
    if (event.type === "thread/updated")
      this.#countFailed(before, event.thread, -1);
    const seq = this.lastSeq(threadId) + 1;
    this.#db
      .prepare(
        "INSERT INTO events (thread_id, seq, type, event) VALUES (?, ?, ?, ?)",
      )
      .run(threadId, seq, event.type, JSON.stringify(event));
    this.#apply(threadId, seq, event);
    this.#db
      .prepare("UPDATE threads SET last_seq = ? WHERE id = ?")
      .run(seq, threadId);
    this.#pending.push({ threadId, seq, event });
    if (event.type === "thread/updated")
      this.#countFailed(before, event.thread, 1);
  }

  /**
   * The item as an event of the turn `turnId` records it: with when it started, its index row's
   * time or now for an item starting here; a change to memory or a skill that starts in a turn already
   * completed is a background review's (`review`), by the order of events, recorded after the
   * thread's latest turn.
   */
  #stamped(item: Item, threadId: string, turnId?: string): Item {
    const row = this.#db
      .prepare("SELECT at FROM items WHERE id = ?")
      .get(item.id) as { at: number } | undefined;
    const copy: Item = {
      ...item,
      at: row === undefined ? this.#now() : row.at,
    };
    if (isChange(copy) && turnId !== undefined && this.#turnEnded(turnId))
      copy.review = { after: this.latestTurnId(threadId) ?? turnId };
    return copy;
  }

  /** Whether the turn has completed, as its row holds it. */
  #turnEnded(turnId: string): boolean {
    const row = this.#db
      .prepare("SELECT turn ->> '$.status' AS status FROM turns WHERE id = ?")
      .get(turnId) as { status: string } | undefined;
    return row !== undefined && row.status !== "inProgress";
  }

  /** Routine failures belong to Activity. Only unopened failures in ordinary threads count here. */
  #failedOnChat(thread: Thread | undefined): string | null {
    return thread?.ownerChatId &&
      thread.routineId === undefined &&
      thread.failed &&
      !thread.archived
      ? thread.ownerChatId
      : null;
  }

  /**
   * Moves the chat's `failedThreads` as a thread on its messages comes into it (`step` 1) or leaves
   * it (-1): the count stays the host's, so a client counts failed threads without holding
   * each. The chat's update comes before the thread's own when it leaves and after when it comes,
   * so a client that counts the thread while it holds its header and the chat's count for the rest
   * (`waitingIn` in the desktop app) never counts it twice or not at all on the way.
   */
  #countFailed(
    before: Thread | undefined,
    after: Thread | undefined,
    step: -1 | 1,
  ): void {
    const was = this.#failedOnChat(before);
    const is = this.#failedOnChat(after);
    const chatId = step < 0 ? was : is;
    if (was === is || chatId === null) return;
    const chat = this.thread(chatId);
    if (chat === undefined) return;
    this.#record(
      chat.id,
      {
        type: "thread/updated",
        thread: {
          ...chat,
          failedThreads: Math.max(chat.failedThreads + step, 0),
        },
      },
      true,
    );
  }

  /**
   * Adds the Activity row `event` makes, if any: what the member would otherwise miss in
   * an agent's threads. A turn of a thread that ends with a reply, unless the member
   * stopped it; a card the agent opens, in the chat or a thread; and background work that ends on
   * its own, which the agent hears of, not stopped by the member or the agent. The chat's own
   * replies are not rows: the agent's unread mark is theirs, as a Slack DM's unread is its own and
   * not Activity's. What the member is looking at the app marks read as it arrives.
   */
  #noteActivity(threadId: string, event: ThreadEvent, ends: boolean): void {
    const row = this.#activityRow(threadId, event, ends);
    if (row !== null) this.#addActivity(threadId, row);
  }

  /** Stores the Activity row `row` of the thread `threadId`, which every app hears `added`. */
  #addActivity(threadId: string, row: ActivityRow, runNumber?: number): void {
    const thread = this.thread(threadId);
    // A reply is Markdown; a question, a server's name or a task's title is shown as it is.
    const text = preview(row.kind === "reply" ? plainText(row.text) : row.text);
    if (!thread?.agentId || !text) return;
    const activity = {
      ...row,
      text,
      agentId: thread.agentId,
      threadId,
      at: this.#now(),
    };
    const stored =
      runNumber === undefined ? activity : { ...activity, runNumber };
    const { lastInsertRowid } = this.#db
      .prepare("INSERT INTO activity (thread_id, activity) VALUES (?, ?)")
      .run(threadId, JSON.stringify(stored));
    this.#pendingActivity.push([
      {
        id: Number(lastInsertRowid),
        ...activity,
        thread: this.#threadName(thread),
        read: false,
      },
      "added",
    ]);
  }

  /**
   * What the Activity row of `event` says, or null when it makes none (`#noteActivity`); `ends`
   * says an item event takes a task from running to ended.
   */
  #activityRow(
    threadId: string,
    event: ThreadEvent,
    ends: boolean,
  ): ActivityRow | null {
    switch (event.type) {
      case "turn/completed":
        // A run's own turn reaches the member through its quote in the chat, a message there, or
        // its failure row (`saveRun`); every other turn of a routine's thread, a wake or an answer
        // to the member, is a thread's reply like any, for its followers (the owner).
        return this.runOfTurn(event.turn.id) === undefined
          ? this.#replyRow(threadId, event.turn)
          : null;
      case "item/started":
        return event.item.type === "request"
          ? { ...cardRow(event.item), turnId: event.turnId }
          : null;
      // Only the update that ends a running task: a later one, such as a confirmed stop, makes none.
      case "item/updated": {
        const row =
          event.item.type === "task" && ends ? taskEndRow(event.item) : null;
        return row && { ...row, turnId: event.turnId };
      }
      default:
        return null;
    }
  }

  /**
   * A turn of a thread that ended with a reply, unless the member stopped it: its
   * reply, else a result it posted to the chat without one, which a silent wake's row is:
   * silence covers only the reply's text.
   */
  #replyRow(threadId: string, turn: EndedTurn): ActivityRow | null {
    const stopped =
      turn.status === "interrupted" && turn.reason === "user_cancelled";
    if (stopped || this.thread(threadId)?.ownerChatId === undefined)
      return null;
    const said = this.#lastReplyItem(turn.id) ?? this.#postedIn(turn.id);
    return said === undefined
      ? null
      : {
          kind: "reply",
          text: said.text,
          status: null,
          turnId: turn.id,
          itemId: said.id,
        };
  }

  /** The text of the turn's last completed `post_to_chat` call, with the call's ID. */
  #postedIn(turnId: string): { id: string; text: string } | undefined {
    const rows = this.#db
      .prepare(
        `SELECT items.id, events.type, events.event FROM items
         JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
         WHERE items.turn_id = ? AND items.type = 'toolCall' ORDER BY items.n DESC`,
      )
      .all(turnId) as Carrier[];
    for (const row of rows) {
      const item = carried(row);
      if (
        item.type === "toolCall" &&
        item.tool === "post_to_chat" &&
        item.status === "completed" &&
        typeof item.input.text === "string"
      )
        return { id: item.id, text: item.input.text };
    }
    return undefined;
  }

  /** How Activity names a thread of a chat (`isThread`): by its title; null for a chat. */
  #threadName(thread: Thread): string | null {
    return isThread(thread) ? thread.title : null;
  }

  /** Activity's rows before the row `before` (from the newest without it), newest first. */
  activities(before: number | null, limit: number): Activity[] {
    const rows = this.#db
      .prepare(
        `SELECT n, read, activity, threads.thread AS thread
         FROM activity JOIN threads ON threads.id = activity.thread_id
         WHERE n < ? ORDER BY n DESC LIMIT ?`,
      )
      .all(before ?? Number.MAX_SAFE_INTEGER, limit) as {
      n: number;
      read: number;
      activity: string;
      thread: string;
    }[];
    // Each thread's name and each failing routine's schedule and streak read once for the page.
    const names = new Map<string, string | null>();
    const routines = new Map<string, ActivityRoutine | null>();
    return rows.map((row) => {
      const thread = JSON.parse(row.thread) as Thread;
      if (!names.has(thread.id)) names.set(thread.id, this.#threadName(thread));
      const activity = JSON.parse(row.activity);
      if (activity.routine) {
        this.#markFailure(activity.routine, routines, activity.runNumber);
        delete activity.runNumber;
      }
      return {
        id: row.n,
        ...activity,
        thread: names.get(thread.id) ?? null,
        read: row.read === 1,
      };
    });
  }

  /**
   * A new failure belongs to the current streak. On a later page, only its run number can
   * place it after the last completion and inside the retained history. Times can tie.
   */
  #markFailure(
    routine: NonNullable<Activity["routine"]>,
    page?: Map<string, ActivityRoutine | null>,
    runNumber?: number,
  ): void {
    let current = page?.get(routine.id);
    if (current === undefined) {
      current =
        (this.#db
          .prepare(
            "SELECT routine ->> '$.paused' AS paused, next_at FROM routines WHERE id = ?",
          )
          .get(routine.id) as ActivityRoutine | undefined) ?? null;
      page?.set(routine.id, current);
    }
    if (current === null) {
      routine.inactive = "deleted";
      return;
    }
    if (routine.inRow < PAUSE_AFTER_FAILURES) return;
    if (page) {
      current.streak ??= this.#failureStreak(routine.id);
      const { count, first } = current.streak;
      if (
        count < PAUSE_AFTER_FAILURES ||
        first === null ||
        (runNumber ?? 0) < first
      ) {
        routine.inactive = "past";
        return;
      }
    }
    if (current.paused) routine.inactive = "paused";
    else if (current.next_at === null) routine.inactive = "ended";
  }

  /** How many rows are unread, counted up to `MAX_UNREAD_ACTIVITY`. */
  unreadActivity(): number {
    const row = this.#db
      .prepare(
        "SELECT count(*) AS count FROM (SELECT 1 FROM activity WHERE read = 0 LIMIT ?)",
      )
      .get(MAX_UNREAD_ACTIVITY) as { count: number };
    return row.count;
  }

  /**
   * Marks read the row `id`, or the unread rows up to `through`, of the thread `threadId` or of
   * every thread; resolves whether any was unread. A thread whose unread replies now start
   * elsewhere, or nowhere, gets its `thread/updated`. Call inside `transaction`.
   */
  readActivity(read: ActivityRead): boolean {
    const [scope, values] =
      "id" in read
        ? ["n = ?", [read.id]]
        : read.threadId === null
          ? ["n <= ?", [read.through]]
          : // Opening a conversation reads its unread rows that open in it, not a sign-in's or a
            // run failure's, which open the agent's details, found from an index of those alone.
            [
              `n IN (SELECT n FROM activity INDEXED BY activity_unread_in_place
                 WHERE thread_id = ? AND n <= ? AND read = 0
                   AND activity ->> '$.turnId' IS NOT NULL)`,
              [read.threadId, read.through],
            ];
    const replied = this.#db
      .prepare(
        `SELECT DISTINCT thread_id AS threadId FROM activity
         WHERE read = 0 AND activity ->> '$.kind' = 'reply' AND ${scope}`,
      )
      .all(...values) as { threadId: string }[];
    const { changes } = this.#db
      .prepare(`UPDATE activity SET read = 1 WHERE read = 0 AND ${scope}`)
      .run(...values);
    for (const { threadId } of replied) {
      const thread = this.thread(threadId);
      if (thread && thread.unreadFrom !== this.#unreadFrom(threadId))
        this.#record(threadId, { type: "thread/updated", thread });
    }
    return Number(changes) > 0;
  }

  /**
   * Mark as unread: the thread's newest reply row is unread again, which every app hears as the row
   * `changed`, and the thread's `thread/updated` moves its `unreadFrom` there. The newest read reply
   * row and the newest unread one each come from an index of those rows alone
   * (`activity_read_replies`, `activity_unread_replies`), however many card and task rows the thread
   * has. Resolves false when the thread has no reply row, such as after only a silent turn or one the
   * member stopped. Call inside `transaction`.
   */
  unreadReply(threadId: string): boolean {
    // `INDEXED BY`, since SQLite would otherwise walk the thread's rows of every kind.
    const newest = (read: "0" | "1") =>
      this.#db
        .prepare(
          `SELECT n, activity FROM activity
             INDEXED BY ${read === "0" ? "activity_unread_replies" : "activity_read_replies"}
           WHERE thread_id = ? AND read = ${read} AND activity ->> '$.kind' = 'reply'
           ORDER BY n DESC LIMIT 1`,
        )
        .get(threadId) as { n: number; activity: string } | undefined;
    const unread = newest("0");
    const read = newest("1");
    const thread = this.thread(threadId);
    if (thread === undefined || (unread === undefined && read === undefined))
      return false;
    if (read === undefined || (unread !== undefined && unread.n > read.n))
      return true;
    this.#db.prepare("UPDATE activity SET read = 0 WHERE n = ?").run(read.n);
    this.#changedRow(read, thread, false);
    if (thread.unreadFrom !== this.#unreadFrom(threadId))
      this.#record(threadId, { type: "thread/updated", thread });
    return true;
  }

  /**
   * Whether the thread has a reply row in Activity (`Thread.hasReply`), unread or read, each looked
   * up in its index of reply rows alone.
   */
  #hasReply(threadId: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM activity INDEXED BY activity_unread_replies
           WHERE thread_id = ?1 AND read = 0 AND activity ->> '$.kind' = 'reply'
           UNION ALL SELECT 1 FROM activity INDEXED BY activity_read_replies
           WHERE thread_id = ?1 AND read = 1 AND activity ->> '$.kind' = 'reply' LIMIT 1`,
        )
        .get(threadId) !== undefined
    );
  }

  /** Where the thread's unread replies start (`Thread.unreadFrom`), from its Activity rows. */
  #unreadFrom(threadId: string): string | null {
    const row = this.#db
      .prepare(`SELECT ${unreadFromOf("?")} AS turnId`)
      .get(threadId) as { turnId: string | null };
    return row.turnId;
  }

  /**
   * Streams `delta` into an open item of this process: an `agentMessage` or `reasoning` item's
   * text, or a `toolCall`'s output. Only the open copy grows, and `onDelta` sends it with its offset
   * (protocol 11's `thread/delta`); nothing is stored, so a process that ends unexpectedly loses what
   * streamed into an unfinished item. Outside a transaction, whose rollback could not take
   * back a delta already sent.
   */
  stream(
    threadId: string,
    turnId: string,
    itemId: string,
    delta: string,
  ): void {
    if (this.#db.isTransaction) throw new Error("stream inside a transaction");
    const item = this.#open.get(turnId)?.get(itemId);
    if (item === undefined)
      throw new Error(`stream into item ${itemId}, which is not open`);
    let offset: number;
    if (item.type === "toolCall") {
      offset = item.output.length;
      item.output += delta;
    } else if (item.type === "agentMessage" || item.type === "reasoning") {
      offset = item.text.length;
      item.text += delta;
    } else throw new Error(`stream into a ${item.type} item`);
    this.#onDelta({ threadId, turnId, itemId, offset, delta });
  }

  /**
   * Records which items the thread's new title or last message comes from (`textsFrom`), so
   * deleting one reaches every event that holds it; one from no member's message comes from
   * none. A title set anew, made or the member's, and a last message from a message named, start
   * their own span even in the same words as before, so the earlier message no longer owns them.
   */
  #spans(
    threadId: string,
    seq: number,
    before: { title: string; last: string } | undefined,
    thread: Thread,
  ): void {
    const texts = this.#texts;
    this.#texts = {};
    const span = (kind: "title" | "preview", itemIds: string[]) => {
      const insert = this.#db.prepare(
        "INSERT INTO thread_texts (thread_id, kind, from_seq, item_id) VALUES (?, ?, ?, ?)",
      );
      if (itemIds.length === 0) insert.run(threadId, kind, seq, null);
      for (const itemId of itemIds) insert.run(threadId, kind, seq, itemId);
    };
    if (texts.title !== undefined || before?.title !== thread.title)
      span("title", texts.title ?? []);
    if (
      texts.preview !== undefined ||
      before?.last !== JSON.stringify(thread.lastMessage)
    )
      span("preview", texts.preview === undefined ? [] : [texts.preview]);
  }

  #apply(threadId: string, seq: number, event: ThreadEvent): void {
    switch (event.type) {
      case "thread/updated": {
        const before = this.#db
          .prepare(
            "SELECT thread ->> '$.title' AS title, thread -> '$.lastMessage' AS last FROM threads WHERE id = ?",
          )
          .get(threadId) as { title: string; last: string } | undefined;
        this.#spans(threadId, seq, before, event.thread);
        this.#db
          .prepare(
            `INSERT INTO threads (id, last_seq, thread) VALUES (?, 0, ?)
             ON CONFLICT (id) DO UPDATE SET thread = excluded.thread`,
          )
          .run(threadId, JSON.stringify(event.thread));
        // The title's one row in each index, rewritten only when the title changed: `titles` for
        // every thread, `thread_titles` for every thread outside the main chat (`searchTitles`).
        if (before?.title !== event.thread.title) {
          this.#deleteTitle(threadId);
          this.#db
            .prepare(
              `INSERT INTO titles (rowid, agent, title)
               SELECT rowid, thread ->> '$.agentId', thread ->> '$.title'
               FROM threads WHERE id = ?`,
            )
            .run(threadId);
          this.#db
            .prepare(
              `INSERT INTO thread_titles (rowid, agent, title)
               SELECT rowid, replace(thread ->> '$.agentId', '-', ''), thread ->> '$.title'
               FROM threads WHERE id = ? AND thread ->> '$.ownerChatId' IS NOT NULL`,
            )
            .run(threadId);
        }
        return;
      }
      case "turn/started": {
        const { items, ...turn } = event.turn;
        this.#db
          .prepare("INSERT INTO turns (id, thread_id, turn) VALUES (?, ?, ?)")
          .run(turn.id, threadId, JSON.stringify(turn));
        // The index reads a turn's item from `$.turn.items[0]` alone.
        if (items.length > 1)
          throw new Error(`turn ${turn.id} starts with more than one item`);
        for (const item of items) {
          this.#insertItem(threadId, turn.id, item, seq);
          this.#index(threadId, item);
        }
        return;
      }
      case "item/started":
        this.#insertItem(threadId, event.turnId, event.item, seq);
        this.#applyOpen(event);
        return;
      case "item/completed":
      case "item/updated":
        this.#applyOpen(event);
        this.#saveItem(threadId, event.turnId, event.item, seq);
        if (event.type === "item/completed") this.#index(threadId, event.item);
        return;
      case "turn/completed":
        this.#db
          .prepare("UPDATE turns SET turn = ? WHERE id = ?")
          .run(JSON.stringify(event.turn), event.turn.id);
        if (this.#said(event.turn))
          this.#db
            .prepare(
              `INSERT INTO said_turns (turn_id, thread_id, seq, failed) VALUES (?, ?, ?, ?)
               ON CONFLICT (turn_id) DO UPDATE SET seq = excluded.seq, failed = excluded.failed`,
            )
            .run(
              event.turn.id,
              threadId,
              seq,
              event.turn.status === "failed" ? 1 : 0,
            );
        return;
      case "reaction/added": {
        const { itemId, emoji, agentId, at } = event.reaction;
        this.#db
          .prepare(
            "INSERT INTO reactions (thread_id, turn_id, item_id, emoji, agent_id, at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(threadId, event.turnId, itemId, emoji, agentId, at);
        return;
      }
      default:
        unhandled(event);
    }
  }

  /**
   * Applies an item event to the open items, keeping what undoes it until the transaction ends: an
   * item opens when it starts, as a copy `stream` grows, and closes when it completes or a request
   * changes. Undoing a close puts the same object back where it was, with its text so far.
   */
  #applyOpen(
    event: Extract<
      ThreadEvent,
      {
        type: "item/started" | "item/completed" | "item/updated";
      }
    >,
  ): void {
    const { turnId } = event;
    const { id } = event.item;
    const open = this.#open.get(turnId) ?? new Map<string, Item>();
    const before = [...open];
    if (event.type === "item/started")
      open.set(id, structuredClone(event.item));
    else if (!open.delete(id)) return;
    this.#keepOpen(turnId, open);
    this.#undo.push(() => {
      open.clear();
      for (const [key, item] of before) open.set(key, item);
      this.#keepOpen(turnId, open);
    });
  }

  /** Keeps the turn's open items, or forgets the turn once it has none. */
  #keepOpen(turnId: string, open: Map<string, Item>): void {
    if (open.size === 0) this.#open.delete(turnId);
    else this.#open.set(turnId, open);
  }

  /** A copy of the item while it is open in this process. */
  #openItem(turnId: string, itemId: string): Item | undefined {
    const live = this.#open.get(turnId)?.get(itemId);
    return live === undefined ? undefined : structuredClone(live);
  }

  /** Indexes an item that starts at the event `seq`, its first and current form. */
  #insertItem(threadId: string, turnId: string, item: Item, seq: number): void {
    this.#db
      .prepare(
        "INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq, live, at, link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        item.id,
        threadId,
        turnId,
        item.type,
        seq,
        seq,
        isLive(item),
        item.at ?? this.#now(),
        linkOf(item),
      );
    this.#refer(item);
  }

  /** Records the files a member's message or follow-up references, which its deletion goes by. */
  #refer(item: Item): void {
    if (item.type !== "userMessage" && item.type !== "followUp") return;
    for (const file of [
      ...(item.attachments ?? []),
      ...(item.file ? [item.file] : []),
    ])
      this.#db
        .prepare(
          "INSERT OR IGNORE INTO attachments (file_id, item_id) VALUES (?, ?)",
        )
        .run(file.id, item.id);
  }

  /**
   * Points the item's index row at the event `seq`, its current form, and says whether that form
   * is live. An item that event starts gets its row there.
   */
  #saveItem(threadId: string, turnId: string, item: Item, seq: number): void {
    this.#db
      .prepare(
        `INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq, live, at, link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, live = excluded.live, link = excluded.link`,
      )
      .run(
        item.id,
        threadId,
        turnId,
        item.type,
        seq,
        seq,
        isLive(item),
        item.at ?? this.#now(),
        linkOf(item),
      );
    this.#refer(item);
  }

  /**
   * Adds a message's text, or a tool call's output, to the search index under the thread's agent.
   * A body saved as a file is indexed whole where it is saved (`indexText`), not as its preview.
   * The search tools' own outputs only repeat what is indexed already, so they are left out.
   */
  #index(threadId: string, item: Item): void {
    if (item.type === "userMessage" && item.file === undefined)
      this.indexText(threadId, item.id, item.text);
    else if (item.type === "agentMessage")
      this.indexText(threadId, item.id, item.text);
    else if (
      item.type === "toolCall" &&
      item.outputFile === undefined &&
      !UNINDEXED_TOOLS.has(item.tool)
    )
      this.indexText(threadId, item.id, item.output);
  }

  /**
   * Indexes `text` as the item's, for `search_chats`: a tool call's or a background task's as
   * output, a message's as message, which `message/search` finds too. Call inside a transaction.
   */
  indexText(threadId: string, itemId: string, text: string): void {
    if (text === "") return;
    this.#db
      .prepare(
        `INSERT INTO messages (rowid, agent, text)
         SELECT items.n, replace(threads.thread ->> '$.agentId', '-', ''), ?1
         FROM items JOIN threads ON threads.id = items.thread_id
         WHERE items.id = ?2 AND threads.id = ?3 AND items.type NOT IN ('toolCall', 'task')`,
      )
      .run(text, itemId, threadId);
    this.#db
      .prepare(
        `INSERT INTO search (rowid, agent, message, output)
         SELECT items.n, threads.thread ->> '$.agentId',
           iif(items.type IN ('toolCall', 'task'), NULL, ?1),
           iif(items.type IN ('toolCall', 'task'), ?1, NULL)
         FROM items JOIN threads ON threads.id = items.thread_id
         WHERE items.id = ?2 AND threads.id = ?3`,
      )
      .run(text, itemId, threadId);
  }

  #deleteTitle(threadId: string): void {
    for (const index of ["titles", "thread_titles"])
      this.#db
        .prepare(
          `DELETE FROM ${index} WHERE rowid = (SELECT rowid FROM threads WHERE id = ?)`,
        )
        .run(threadId);
  }

  /** The turn's items in the order they started, open ones with their text so far. */
  #items(turnId: string): Item[] {
    return this.#read("items.turn_id = ? ORDER BY items.n", turnId).map(
      ({ item }) => item,
    );
  }

  /**
   * The items the SQL `where` (with its `params`) selects of `items` joined to their current
   * events, as clients see them: open ones with their text so far.
   */
  #read(
    where: string,
    ...params: SQLInputValue[]
  ): { threadId: string; turnId: string; n: number; item: Item }[] {
    return this.#readFrom("items", where, ...params);
  }

  /**
   * The changes a background review made to the turn's memory or skills, in their order: the first is
   * the anchor of the review's line (`isThreadParent`). Reads those items alone, not the turn's.
   */
  reviewChanges(turnId: string): Item[] {
    return this.#read(
      `items.turn_id = ? AND items.type IN (${CHANGE_TYPES}) ORDER BY items.n`,
      turnId,
    )
      .map(({ item }) => item)
      .filter((item) => isChange(item) && item.review !== undefined);
  }

  /** `#read` from `items` as `from` names it, such as with the index a query must seek in. */
  #readFrom(
    from: string,
    where: string,
    ...params: SQLInputValue[]
  ): { threadId: string; turnId: string; n: number; item: Item }[] {
    const rows = this.#db
      .prepare(
        `SELECT items.id, items.thread_id, items.turn_id, items.n, events.type, events.event
         FROM ${from} JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
         WHERE ${where}`,
      )
      .all(...params) as (Carrier & {
      id: string;
      thread_id: string;
      turn_id: string;
      n: number;
    })[];
    return rows.map((row) => ({
      threadId: row.thread_id,
      turnId: row.turn_id,
      n: row.n,
      item: this.#openItem(row.turn_id, row.id) ?? carried(row),
    }));
  }

  /**
   * The turn's items a request to the model is built from, in the order they started, open ones
   * with their text so far: only the kinds a request is built from (prompt.ts, a wake's item for
   * what the wake claimed after it), a tool call in its
   * first form, which holds all the model sent, and the reasoning that has continuation rows of
   * `model`, whose text goes back with them; none without a model.
   */
  #modelItems(
    turnId: string,
    model: string | null,
    cut: number | null,
  ): Item[] {
    const rows = this.#db
      .prepare(
        `SELECT items.id, events.type, events.event FROM items
         JOIN events ON events.thread_id = items.thread_id
           AND events.seq = iif(items.type = 'toolCall', items.start_seq, items.seq)
         WHERE items.turn_id = $turn AND ($cut IS NULL OR items.n <= $cut)
           AND (items.type IN ('userMessage', 'agentMessage', 'toolCall', 'request', 'wake')
             OR items.type = 'reasoning' AND EXISTS (SELECT 1 FROM continuations
               WHERE continuations.turn_id = items.turn_id
                 AND continuations.item_id = items.id AND continuations.model = $model))
         ORDER BY items.n`,
      )
      .all({ turn: turnId, model, cut }) as (Carrier & { id: string })[];
    return rows.map((row) => this.#openItem(turnId, row.id) ?? carried(row));
  }

  /** A turn's row with its items. */
  #turnOf(row: string, turnId: string): Turn {
    const reactions = this.#db
      .prepare(
        "SELECT item_id, emoji, agent_id, at FROM reactions WHERE turn_id = ? ORDER BY n",
      )
      .all(turnId) as {
      item_id: string;
      emoji: string;
      agent_id: string;
      at: number;
    }[];
    return {
      ...JSON.parse(row),
      items: this.#items(turnId),
      ...(reactions.length > 0 && {
        reactions: reactions.map((row) => ({
          itemId: row.item_id,
          emoji: row.emoji,
          agentId: row.agent_id,
          at: row.at,
        })),
      }),
    };
  }

  /**
   * Adds the reaction to a message of the turn `turnId` with its `reaction/added`, or nothing when
   * its author already reacted to the message with that emoji. Call inside `transaction`.
   */
  react(threadId: string, turnId: string, reaction: Reaction): boolean {
    const known = this.#db
      .prepare(
        "SELECT 1 FROM reactions WHERE item_id = ? AND emoji = ? AND agent_id = ?",
      )
      .get(reaction.itemId, reaction.emoji, reaction.agentId);
    if (known !== undefined) return false;
    this.append(threadId, { type: "reaction/added", turnId, reaction });
    return true;
  }

  // ---- Reading ----

  runnerId(): string {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = 'runner_id'")
      .get();
    return (row as { value: string }).value;
  }

  /** The `seq` of the thread's last event, or 0 for a thread that does not exist. */
  lastSeq(threadId: string): number {
    const row = this.#db
      .prepare("SELECT last_seq FROM threads WHERE id = ?")
      .get(threadId);
    return row === undefined ? 0 : (row as { last_seq: number }).last_seq;
  }

  thread(id: string): Thread | undefined {
    const row = this.#db
      .prepare("SELECT thread FROM threads WHERE id = ?")
      .get(id);
    return row === undefined
      ? undefined
      : JSON.parse((row as { thread: string }).thread);
  }

  /**
   * Main chats and busy threads, most recent activity first, ties by ID. The chat counts
   * failures, so idle threads can stay out of both index ranges.
   */
  threads(archived: boolean): Thread[] {
    const rows = this.#db
      .prepare(
        `SELECT thread, lastActivityAt, id FROM (
           SELECT thread, thread ->> '$.lastActivityAt' AS lastActivityAt, id
           FROM threads INDEXED BY threads_main
           WHERE thread ->> '$.archived' = ?1 AND thread ->> '$.ownerChatId' IS NULL
           UNION ALL
           SELECT thread, thread ->> '$.lastActivityAt', id FROM threads INDEXED BY threads_busy
           WHERE thread ->> '$.archived' = ?1
             AND thread ->> '$.ownerChatId' IS NOT NULL
             AND (thread ->> '$.activeTurnId' IS NOT NULL OR thread ->> '$.openCards' > 0
               OR thread ->> '$.runningTasks' > 0))
         ORDER BY lastActivityAt DESC, id`,
      )
      .all(archived ? 1 : 0) as { thread: string }[];
    return rows.map((row) => JSON.parse(row.thread));
  }

  /** A turn without its items, which reads none of them. */
  turnHeader(
    id: string,
  ): { threadId: string; turn: Omit<Turn, "items"> } | undefined {
    const row = this.#db
      .prepare("SELECT thread_id, turn FROM turns WHERE id = ?")
      .get(id) as { thread_id: string; turn: string } | undefined;
    return row === undefined
      ? undefined
      : { threadId: row.thread_id, turn: JSON.parse(row.turn) };
  }

  turn(id: string): { threadId: string; turn: Turn } | undefined {
    const row = this.#db
      .prepare("SELECT thread_id, turn FROM turns WHERE id = ?")
      .get(id) as { thread_id: string; turn: string } | undefined;
    return row === undefined
      ? undefined
      : { threadId: row.thread_id, turn: this.#turnOf(row.turn, id) };
  }

  /** One item of the thread, as clients see it, and its turn. */
  item(
    threadId: string,
    itemId: string,
  ): { turnId: string; item: Item } | undefined {
    const [found] = this.#read(
      "items.id = ? AND items.thread_id = ?",
      itemId,
      threadId,
    );
    return found && { turnId: found.turnId, item: found.item };
  }

  /** The thread's latest page of turns. */
  latestTurns(threadId: string): TurnPage {
    return this.#page(threadId, Number.MAX_SAFE_INTEGER);
  }

  /** The page before the cursor `before`, or undefined when it is not one of the thread's. */
  turnsBefore(threadId: string, before: string): TurnPage | undefined {
    const row = this.#db
      .prepare("SELECT rowid FROM turns WHERE id = ? AND thread_id = ?")
      .get(before, threadId) as { rowid: number } | undefined;
    return row === undefined ? undefined : this.#page(threadId, row.rowid);
  }

  /**
   * The page that ends with the turn `through`, for opening a search match far back, or undefined
   * when that turn is not one of the thread's.
   */
  turnsThrough(threadId: string, through: string): TurnPage | undefined {
    const row = this.#db
      .prepare("SELECT rowid FROM turns WHERE id = ? AND thread_id = ?")
      .get(through, threadId) as { rowid: number } | undefined;
    return row === undefined ? undefined : this.#page(threadId, row.rowid + 1);
  }

  /**
   * The page that ends with the turn that holds the item `itemId`, or undefined
   * when the thread holds no such item.
   */
  turnsHolding(threadId: string, itemId: string): TurnPage | undefined {
    const row = this.#db
      .prepare("SELECT turn_id FROM items WHERE id = ? AND thread_id = ?")
      .get(itemId, threadId) as { turn_id: string } | undefined;
    return row === undefined
      ? undefined
      : this.turnsThrough(threadId, row.turn_id);
  }

  /** Turns started before the one at `belowRowid`, newest first until the page is full. */
  #page(threadId: string, belowRowid: number): TurnPage {
    const rows = this.#db
      .prepare(
        "SELECT id, turn FROM turns WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC",
      )
      .iterate(threadId, belowRowid) as Iterable<{ id: string; turn: string }>;
    const newestFirst: Turn[] = [];
    let bytes = 0;
    let items = 0;
    for (const row of rows) {
      const turn = this.#turnOf(row.turn, row.id);
      items += turn.items.length;
      bytes += Buffer.byteLength(JSON.stringify(turn));
      const oldest = newestFirst.at(-1);
      // The cursor is the oldest turn on the page: the next page ends just before it.
      if (oldest !== undefined && (bytes > PAGE_BYTES || items > PAGE_ITEMS))
        return { turns: newestFirst.reverse(), earlier: oldest.id };
      newestFirst.push(turn);
    }
    return { turns: newestFirst.reverse(), earlier: null };
  }

  /**
   * The thread's turns in the order they started, as its requests to the model see them: from the
   * turn `from` on, or every turn, up to the turn `through`, or the newest, each with the items a
   * request to `model` (or to none) is built from (`#modelItems`).
   */
  turnsInContext(
    threadId: string,
    from?: string,
    model?: string,
    through?: string,
  ): TurnInContext[] {
    return this.turnHeadersInContext(threadId, from, through).map(
      (context) => ({
        ...context,
        turn: {
          ...context.turn,
          // The turn a fork cuts at its message ends there: how it went on is not the thread's.
          ...(context.final && {
            silent: undefined,
            reacted: undefined,
          }),
          items: this.#modelItems(context.turn.id, model ?? null, context.cut),
        } as Turn,
      }),
    );
  }

  /** `turnsInContext` without the turns' items, which reads none of them. */
  turnHeadersInContext(
    threadId: string,
    from?: string,
    through?: string,
  ): TurnInContext<Omit<Turn, "items">>[] {
    const rows = this.#db
      .prepare(
        `${HISTORY}
         SELECT turns.thread_id, turns.turn, turn_contexts.notices, cut,
           turns.rowid = last_turn AS final, turn_connectors.notice AS connectors
         FROM history JOIN turns ON turns.id = history_id
           JOIN turn_contexts ON turn_contexts.turn_id = turns.id
           LEFT JOIN turn_connectors ON turn_connectors.turn_id = turns.id
         ORDER BY turns.rowid`,
      )
      .all({
        thread: threadId,
        from: from ?? null,
        through: through ?? null,
      }) as {
      thread_id: string;
      turn: string;
      cut: number | null;
      final: number;
      notices: string | null;
      connectors: string | null;
    }[];
    return rows.map((row) => ({
      turn: JSON.parse(row.turn),
      notices: row.notices === null ? null : JSON.parse(row.notices),
      connectors: row.connectors,
      sourceId: row.thread_id,
      cut: row.cut,
      final: row.final === 1,
      inherited: row.thread_id !== threadId,
    }));
  }

  /**
   * The ID of the thread's latest turn, optionally before another turn. Each entry of
   * `turns_by_thread` ends with the turn's rowid, so the lookup needs no sort.
   */
  latestTurnId(threadId: string, before?: string): string | undefined {
    const row = this.#db
      .prepare(
        "SELECT id FROM turns WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(
        threadId,
        before === undefined ? Number.MAX_SAFE_INTEGER : this.#turnRow(before),
      ) as { id: string } | undefined;
    return row?.id;
  }

  /** The thread's first turn: its ID and when it started. */
  firstTurn(threadId: string): { id: string; startedAt: number } | undefined {
    const row = this.#db
      .prepare(
        `SELECT turns.id, turns.turn ->> '$.startedAt' AS started_at
         FROM turns JOIN turn_contexts ON turn_contexts.turn_id = turns.id
         WHERE turns.thread_id = ? ORDER BY turns.rowid LIMIT 1`,
      )
      .get(threadId) as { id: string; started_at: number } | undefined;
    return row === undefined
      ? undefined
      : { id: row.id, startedAt: row.started_at };
  }

  /**
   * Turns still in progress, which after a restart are turns a lost process left behind: each is
   * its thread's active turn.
   */
  turnsInProgress(): { threadId: string; turnId: string }[] {
    const rows = this.#db
      .prepare(
        `SELECT id, thread ->> '$.activeTurnId' AS turn_id FROM threads
         WHERE thread ->> '$.activeTurnId' IS NOT NULL`,
      )
      .all() as { id: string; turn_id: string }[];
    return rows.map((row) => ({ threadId: row.id, turnId: row.turn_id }));
  }

  /**
   * The turn's items that this process started and has not completed, with the text they have so
   * far, from the open items alone: for the text a reconnecting client is sent again.
   */
  openInProcess(turnId: string): Item[] {
    return [...(this.#open.get(turnId)?.values() ?? [])].map((item) =>
      structuredClone(item),
    );
  }

  /**
   * The turn's items that were started and not completed, in the order they started: those whose
   * current form is their `item/started`. One this process holds open has the text streamed into
   * it so far; one a lost process left has its first form, without that text. Found by the
   * turn alone, which a turn ID names in every chat, so the read stays within the turn.
   */
  openItems(turnId: string): Item[] {
    return this.#read(
      "items.turn_id = ? AND events.type = 'item/started' ORDER BY items.n",
      turnId,
    ).map(({ item }) => item);
  }

  /**
   * The open cards of the threads `threadIds` not archived, in the order asked, `limit` of them
   * after the cursor `after`, with each thread’s title (null for a chat):
   * `request/list`. It reads those threads' live items (`items_live`), never a thread's history,
   * and `next` is the cursor of the page after, null on the last.
   */
  openRequestsIn(
    threadIds: string[],
    after: number,
    limit: number,
  ): {
    requests: {
      threadId: string;
      thread: string | null;
      turnId: string;
      item: RequestItem;
    }[];
    next: number | null;
  } {
    const found = this.#readFrom(
      "items INDEXED BY items_live JOIN threads ON threads.id = items.thread_id",
      `items.thread_id IN (SELECT value FROM json_each(?)) AND items.live = 1
       AND items.type = 'request' AND items.n > ? AND NOT (threads.thread ->> '$.archived')
       ORDER BY items.n LIMIT ?`,
      JSON.stringify(threadIds),
      after,
      limit + 1,
    );
    const page = found.slice(0, limit);
    const titles = new Map<string, string | null>();
    const requests = page.flatMap(({ threadId, turnId, item }) => {
      if (item.type !== "request") return [];
      if (!titles.has(threadId)) {
        const thread = this.thread(threadId);
        titles.set(
          threadId,
          thread !== undefined && isThread(thread) ? thread.title : null,
        );
      }
      return [{ threadId, thread: titles.get(threadId) ?? null, turnId, item }];
    });
    return {
      requests,
      next: found.length > limit ? (page.at(-1)?.n ?? null) : null,
    };
  }

  /** The thread's `request` item with that ID, and the turn that asked it. */
  requestItem(
    threadId: string,
    itemId: string,
  ): { turnId: string; item: RequestItem } | undefined {
    const found = this.item(threadId, itemId);
    return found?.item.type === "request"
      ? { turnId: found.turnId, item: found.item }
      : undefined;
  }

  /**
   * What a call answered, or what a turn continued when it had no message. An empty
   * Send points to the preceding turn with no item, so look there from its end.
   * A steer replaces the initial message. An answer supersedes it if delivered
   * between that message and the call. Both index ranges cover only one turn.
   */
  memberInput(
    threadId: string,
    turnId: string,
    before?: string,
  ): { turnId: string; item?: Item } | undefined {
    const end =
      before === undefined ? Number.MAX_SAFE_INTEGER : this.orderOf(before);
    if (end === undefined) return undefined;
    const message = this.#db
      .prepare(
        `SELECT id, n FROM items WHERE turn_id = ? AND type = 'userMessage'
         AND n < ? ORDER BY n DESC LIMIT 1`,
      )
      .get(turnId, end) as { id: string; n: number } | undefined;
    const answer = this.#db
      .prepare(
        `SELECT item_id FROM deliveries
         LEFT JOIN items ON items.id = deliveries.after_item
         WHERE deliveries.turn_id = ? AND words = 1
           AND coalesce(items.n, 0) >= ? AND coalesce(items.n, 0) < ?
         ORDER BY deliveries.n DESC LIMIT 1`,
      )
      .get(turnId, message?.n ?? 0, end) as { item_id: string } | undefined;
    const id = answer?.item_id ?? message?.id;
    if (id !== undefined) return this.item(threadId, id);
    const turn = this.turnHeader(turnId)?.turn;
    if (turn?.resumed) {
      const previous = this.latestTurnId(threadId, turnId);
      return previous === undefined ? undefined : { turnId: previous };
    }
    const wake = turn?.woke?.at(-1);
    if (wake) {
      const task = this.item(threadId, wake.itemId);
      return task?.item.type === "task" ? task : undefined;
    }
    const fork = this.fork(threadId);
    if (!fork || this.firstTurn(threadId)?.id !== turnId) return undefined;
    const first = this.item(fork.chatId, fork.itemId);
    return first?.item.type === "userMessage" &&
      first.item.startedThread === threadId
      ? first
      : undefined;
  }

  /**
   * The running background tasks of every thread, with their threads and turns, from the same
   * index: what a runner before this one left running.
   */
  runningTaskItems(): { threadId: string; turnId: string; item: TaskItem }[] {
    return this.#read(
      "items.live = 1 AND items.type = 'task' ORDER BY items.thread_id, items.n",
    ).flatMap(({ threadId, turnId, item }) =>
      item.type === "task" ? [{ threadId, turnId, item }] : [],
    );
  }

  /** The text of the turn's last reply that has any, for its thread's `lastMessage`. */
  lastReply(turnId: string): string | undefined {
    return this.#lastReplyItem(turnId)?.text;
  }

  /**
   * The text the turn's model ended with: its last reply with text, unless a tool call came after it,
   * which makes that reply progress the model wrote before it went on, not its answer.
   */
  finalReply(turnId: string): string | undefined {
    const rows = this.#read(
      "items.turn_id = ? AND items.type IN ('agentMessage', 'toolCall') ORDER BY items.n DESC",
      turnId,
    );
    for (const { item } of rows) {
      if (item.type === "toolCall") return undefined;
      if (item.type === "agentMessage" && item.text.trim() !== "")
        return item.text;
    }
    return undefined;
  }

  /**
   * The turn's last reply that has any text. A transaction keeps what it found, so its turn's end
   * reads it once for the thread's `lastMessage` and its Activity row.
   */
  #lastReplyItem(turnId: string): { id: string; text: string } | undefined {
    if (this.#replies.has(turnId)) return this.#replies.get(turnId);
    const found = this.#findLastReply(turnId);
    if (this.#db.isTransaction) this.#replies.set(turnId, found);
    return found;
  }

  #findLastReply(turnId: string): { id: string; text: string } | undefined {
    const rows = this.#read(
      "items.turn_id = ? AND items.type = 'agentMessage' ORDER BY items.n DESC",
      turnId,
    );
    for (const { item } of rows) {
      if (item.type === "agentMessage" && item.text.trim() !== "")
        return { id: item.id, text: item.text };
    }
    return undefined;
  }

  /**
   * A page of the thread's background tasks with their turns, newest first, from the partial index
   * `items_tasks` (the Background work tab): the first (`after` null) every running one and
   * the newest `ended` that ended, each later one the next `ended` that ended before the task
   * `after`; `next` is the cursor for the page after, null after the last.
   */
  tasksInChat(
    threadId: string,
    ended: number,
    after: string | null,
  ): { tasks: { turnId: string; item: TaskItem }[]; next: string | null } {
    const tasks =
      "items.thread_id = ? AND items.type = 'task' AND items.live = ?";
    const newest = "ORDER BY items.n DESC LIMIT ?";
    // A later page seeks to the cursor's place among the thread's tasks, rather than reading past
    // the newer ones or the thread's other items (SQLite would take `n` as the rowid of any item).
    const finished =
      after === null
        ? this.#read(`${tasks} ${newest}`, threadId, 0, ended + 1)
        : this.#readFrom(
            "items INDEXED BY items_tasks",
            `${tasks} AND items.n < (SELECT n FROM items WHERE id = ?) ${newest}`,
            threadId,
            0,
            after,
            ended + 1,
          );
    // A thread runs at most 20 tasks at once (MAX_RUNNING_TASKS), so -1, no limit, reads few.
    const running =
      after === null ? this.#read(`${tasks} ${newest}`, threadId, 1, -1) : [];
    const page = finished.slice(0, ended);
    const rows = [...running, ...page].sort((a, b) => b.n - a.n);
    return {
      tasks: rows.flatMap(({ turnId, item }) =>
        item.type === "task" ? [{ turnId, item }] : [],
      ),
      next: finished.length > ended ? (page.at(-1)?.item.id ?? null) : null,
    };
  }

  /**
   * The thread's live items with their turns, in the order they started, wherever their turn lies:
   * one read of the partial index `items_live`.
   */
  liveInChat(threadId: string): { turnId: string; item: LiveItem }[] {
    return this.#read(
      "items.thread_id = ? AND items.live = 1 ORDER BY items.n",
      threadId,
    ).flatMap(({ turnId, item }) => {
      const live = whenLive(item);
      return live === null ? [] : [{ turnId, item: live }];
    });
  }

  /**
   * The follow-ups the turn holds, whatever their status, each in its first form, as it was sent;
   * found by the turn's ID.
   */
  followUpsIn(turnId: string): FollowUpItem[] {
    const rows = this.#db
      .prepare(
        `SELECT events.type, events.event FROM items
         JOIN events ON events.thread_id = items.thread_id AND events.seq = items.start_seq
         WHERE items.turn_id = ? AND items.type = 'followUp' ORDER BY items.n`,
      )
      .all(turnId) as Carrier[];
    return rows.flatMap((row) => {
      const item = carried(row);
      return item.type === "followUp" ? [item] : [];
    });
  }

  /** How many of the thread's cards are open, from the same index. */
  openCards(threadId: string): number {
    return this.#liveCount(threadId, "request");
  }

  /**
   * How many of the thread's open cards are questions, one or several on a card, from the same
   * index and their events.
   */
  openQuestions(threadId: string): number {
    const { count } = this.#db
      .prepare(
        `SELECT count(*) AS count FROM items
         JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
         WHERE items.thread_id = ? AND items.live = 1 AND items.type = 'request'
           AND events.event ->> '$.item.request.kind' IN ('question', 'questions')`,
      )
      .get(threadId) as { count: number };
    return count;
  }

  /** How many of the thread's background tasks run, from the same index. */
  runningTasks(threadId: string): number {
    return this.#liveCount(threadId, "task");
  }

  #liveCount(threadId: string, type: LiveItem["type"]): number {
    const { count } = this.#db
      .prepare(
        "SELECT count(*) AS count FROM items WHERE thread_id = ? AND live = 1 AND type = ?",
      )
      .get(threadId, type) as { count: number };
    return count;
  }

  /**
   * What of the agent's chats matches any of `terms`, ignoring case and accents, at most `limit` of
   * each kind (`search_chats`): first the chats whose title matches, best first, each as its first
   * message, the current chat left out; then messages and tool outputs, best first, a message ranked
   * as if it matched four times as well as a tool output, without what the current request shows
   * whole (`shown`).
   */
  searchChats(
    agentId: string,
    terms: SearchTerm[],
    limit: number,
    shown: Shown,
  ): ChatItem[] {
    if (terms.length === 0) return [];
    const any = terms
      .map(
        ({ words, prefix }) =>
          `${quoted(words.join(" "))}${prefix ? " *" : ""}`,
      )
      .join(" OR ");
    const agent = `agent : ${quoted(agentId)}`;
    // Ranked and limited first; only the items kept are read (`#chatItem`). A thread started with
    // its own message is that message, which gave the title, also before a reply, unless it
    // was deleted; then, as any thread, its first message that stays.
    const titles = this.#db
      .prepare(
        `SELECT items.id, items.thread_id, items.turn_id, items.seq,
           threads.thread ->> '$.title' AS title,
           threads.thread ->> '$.ownerChatId' IS NOT NULL AS on_message, turns.turn ->> '$.startedAt' AS started_at
         FROM titles JOIN threads ON threads.rowid = titles.rowid
           JOIN items ON items.n = coalesce(
             (SELECT items.n FROM forks JOIN items ON items.id = forks.item_id
              WHERE forks.thread_id = threads.id AND items.type = 'userMessage'
                AND items.deleted = 0
                AND EXISTS (SELECT 1 FROM events WHERE events.thread_id = items.thread_id
                  AND events.seq = items.start_seq
                  AND events.event ->> '$.turn.items[0].startedThread' = threads.id)),
             (SELECT n FROM items WHERE thread_id = threads.id AND deleted = 0
               AND type IN ('userMessage', 'agentMessage') ORDER BY n LIMIT 1))
           JOIN turns ON turns.id = items.turn_id
         WHERE titles MATCH ? AND threads.id != ? ORDER BY titles.rank LIMIT ?`,
      )
      .all(
        `${agent} AND title : (${any})`,
        shown.threadId,
        limit,
      ) as ChatItemRow[];
    // The `ifnull` keeps an item when the request holds no item from the store, so a missing bound
    // leaves nothing out.
    const items = this.#db
      .prepare(
        `${SOURCES}
         SELECT items.id, items.thread_id, items.turn_id, items.seq,
           threads.thread ->> '$.title' AS title,
           threads.thread ->> '$.ownerChatId' IS NOT NULL AS on_message, turns.turn ->> '$.startedAt' AS started_at
         FROM search JOIN items ON items.n = search.rowid
           JOIN threads ON threads.id = items.thread_id JOIN turns ON turns.id = items.turn_id
           LEFT JOIN tool_results ON tool_results.item_id = items.id
           LEFT JOIN sources ON ${SOURCE_ITEM}
         WHERE search MATCH $query AND NOT ifnull(
           source_id IS NOT NULL AND (
             (items.n >= (SELECT n FROM items WHERE id = $first)
               AND (items.type NOT IN ('toolCall', 'task') OR tool_results.form IS 'whole'
                 AND ${POINTER} IS NULL))
             OR items.id IS $latest),
           0)
         ORDER BY bm25(search, 0, 4, 1) LIMIT $limit`,
      )
      .all({
        query: `${agent} AND {message output} : (${any})`,
        thread: shown.threadId,
        from: null,
        first: shown.from ?? null,
        latest: shown.latest ?? null,
        limit,
      }) as ChatItemRow[];
    return [
      ...titles.map((row) => ({
        ...this.#chatItem(row, true),
        titleMatch: true as const,
      })),
      ...items.map((row) => this.#chatItem(row, true)),
    ];
  }

  /**
   * The messages that hold every one of `words` as a word or the start of one, ignoring case and
   * accents (`message/search`): of the agent `agentId`, its chat and its other threads, or of every
   * thread for null. Newest first, at most `limit` of them before the row number `before`, each
   * with its row number (the cursor for the ones after it) and when it started; and with `most`,
   * how many match in all, counted up to `most`, so counting stops there however many match.
   */
  searchMessages(
    words: string[],
    agentId: string | null,
    before: number | null,
    limit: number,
    most: number | null,
  ): {
    found: (ChatItem & {
      n: number;
      turnId: string;
      agentId: string;
      at: number;
    })[];
    total: number | null;
  } {
    const query = everyWordStart("text", words, agentId);
    const counted =
      most === null
        ? null
        : (
            this.#db
              .prepare(
                "SELECT count(*) AS total FROM (SELECT 1 FROM messages WHERE messages MATCH ? LIMIT ?)",
              )
              .get(query, most) as { total: number }
          ).total;
    const rows = this.#db
      .prepare(
        `SELECT items.n, items.id, items.thread_id, items.turn_id, items.seq, items.at,
           threads.thread ->> '$.title' AS title, threads.thread ->> '$.agentId' AS agent_id,
           threads.thread ->> '$.ownerChatId' IS NOT NULL AS on_message,
           turns.turn ->> '$.startedAt' AS started_at
         FROM messages JOIN items ON items.n = messages.rowid
           JOIN threads ON threads.id = items.thread_id JOIN turns ON turns.id = items.turn_id
         WHERE messages MATCH ? AND messages.rowid < ? ORDER BY messages.rowid DESC LIMIT ?`,
      )
      .all(query, before ?? Number.MAX_SAFE_INTEGER, limit) as (ChatItemRow & {
      n: number;
      at: number;
      agent_id: string;
    })[];
    return {
      found: rows.map((row) => ({
        ...this.#chatItem(row),
        n: row.n,
        turnId: row.turn_id,
        agentId: row.agent_id,
        at: row.at,
      })),
      total: counted,
    };
  }

  /**
   * The threads whose title holds every one of `words` as a word or the start of one,
   * ignoring case and accents (`thread/search`): of the agent `agentId`, or of every agent for
   * null. Newest thread first, by the row number of `thread_titles` (the thread's), which is also
   * the cursor: `limit` of those before the row `before`, or the newest. That index holds the
   * threads outside the main chat, with prefix indexes and each agent as one token, and is walked in
   * that order down from the cursor and stops at the limit, so a page reads `limit` headers however
   * many titles match, in one agent or across them, and however deep its cursor.
   */
  searchTitles(
    words: string[],
    agentId: string | null,
    before: number | null,
    limit: number,
  ): { thread: Thread; n: number }[] {
    const rows = this.#db
      .prepare(
        `SELECT threads.thread, thread_titles.rowid AS n FROM thread_titles
           JOIN threads ON threads.rowid = thread_titles.rowid
         WHERE thread_titles MATCH ? AND thread_titles.rowid < ?
         ORDER BY thread_titles.rowid DESC LIMIT ?`,
      )
      .all(
        everyWordStart("title", words, agentId),
        before ?? Number.MAX_SAFE_INTEGER,
        limit,
      ) as { thread: string; n: number }[];
    return rows.map((row) => ({ thread: JSON.parse(row.thread), n: row.n }));
  }

  /**
   * With cross-conversation search off, an inherited item must also be in the history
   * the branch read. A card answered after the cutoff would give away that later answer.
   */
  chatItem(
    agentId: string,
    itemId: string,
    within?: string,
  ): ChatItem | undefined {
    const row = this.#db
      .prepare(
        `${SOURCES}
         SELECT items.id, items.thread_id, items.turn_id, items.seq,
           threads.thread ->> '$.title' AS title,
           threads.thread ->> '$.ownerChatId' IS NOT NULL AS on_message, turns.turn ->> '$.startedAt' AS started_at
         FROM items JOIN threads ON threads.id = items.thread_id JOIN turns ON turns.id = items.turn_id
         WHERE items.id = $item AND threads.thread ->> '$.agentId' = $agent
           AND ($thread IS NULL OR EXISTS (SELECT 1 FROM sources WHERE ${SOURCE_ITEM} AND
             (cut IS NULL OR items.type IN ('userMessage', 'agentMessage')
               OR items.type IN ('toolCall', 'request')
                 AND items.seq < (SELECT start_seq FROM items WHERE n = sources.cut))))`,
      )
      .get({
        item: itemId,
        agent: agentId,
        thread: within ?? null,
        from: null,
      }) as ChatItemRow | undefined;
    return row === undefined
      ? undefined
      : this.#chatItem(row, within === undefined);
  }

  /**
   * Up to `count` messages and tool calls of the item's chat on each side of it, in order, as
   * stored (an open one without the text it has so far). A message without text, such as a reply
   * a lost process left empty, is passed over and does not count. The partial index `items_said`
   * holds just these kinds, so the walk reads no other item.
   */
  neighbours(
    threadId: string,
    itemId: string,
    count: number,
    within?: string,
  ): { before: Item[]; after: Item[] } {
    // Limit both index walks at the same point as the item itself. Avoid walking
    // all subsequent messages when an old source item is read.
    const source =
      within !== undefined && within !== threadId
        ? (this.#db
            .prepare(`${SOURCES}
          SELECT cut, unfinished, last_turn FROM sources WHERE source_id = $source`)
            .get({ thread: within, source: threadId, from: null }) as
            | { cut: number; unfinished: string | null; last_turn: number }
            | undefined)
        : undefined;
    if (within !== undefined && within !== threadId && source === undefined)
      return { before: [], after: [] };
    const side = (comparison: "<" | ">", order: "DESC" | "ASC") => {
      const rows = this.#db
        .prepare(
          `SELECT events.type, events.event FROM items INDEXED BY items_shown
             JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
           WHERE items.thread_id = ?
             AND items.type IN ('userMessage', 'agentMessage', 'toolCall') AND items.deleted = 0
             AND items.n ${comparison} (SELECT n FROM items WHERE id = ?)
             AND items.n <= ? AND items.turn_id IS NOT ?
             AND (SELECT rowid FROM turns WHERE id = items.turn_id) <= ?
           ORDER BY items.n ${order}`,
        )
        .iterate(
          threadId,
          itemId,
          source?.cut ?? Number.MAX_SAFE_INTEGER,
          source?.unfinished ?? null,
          source?.last_turn ?? Number.MAX_SAFE_INTEGER,
        ) as Iterable<Carrier>;
      const found: Item[] = [];
      for (const row of rows) {
        if (found.length === count) break;
        const item = carried(row);
        if (item.type !== "toolCall" && "text" in item && item.text === "")
          continue;
        found.push(item);
      }
      return found;
    };
    return { before: side("<", "DESC").reverse(), after: side(">", "ASC") };
  }

  /**
   * The item a search ranked, read from its event, open ones with their text so far. For the
   * agent's tools (`inThread`), a message that started a thread is that thread's first, read
   * with what follows it there, while the thread exists.
   */
  #chatItem(row: ChatItemRow, inThread = false): ChatItem {
    const stored = () => {
      const event = this.#db
        .prepare(
          "SELECT type, event FROM events WHERE thread_id = ? AND seq = ?",
        )
        .get(row.thread_id, row.seq) as Carrier;
      return carried(event);
    };
    const item = this.#openItem(row.turn_id, row.id) ?? stored();
    const started =
      inThread &&
      item.type === "userMessage" &&
      item.startedThread !== undefined
        ? this.thread(item.startedThread)
        : undefined;
    return {
      item,
      threadId: started?.id ?? row.thread_id,
      title: started?.title ?? row.title,
      onMessage: started !== undefined || row.on_message === 1,
      startedAt: row.started_at,
    };
  }

  /**
   * Whether the thread's events after `seq`, as stored and sent, take at most `bytes`: it reads
   * them in order only until they pass it.
   */
  eventsWithin(threadId: string, seq: number, bytes: number): boolean {
    const rows = this.#db
      .prepare(
        "SELECT length(CAST(event AS BLOB)) AS bytes FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq",
      )
      .iterate(threadId, seq) as Iterable<{ bytes: number }>;
    let total = 0;
    for (const row of rows) {
      total += row.bytes;
      if (total > bytes) return false;
    }
    return true;
  }

  /** Every event of the thread after `seq`, in order. */
  eventsAfter(threadId: string, seq: number): ThreadEventParams[] {
    const rows = this.#db
      .prepare(
        "SELECT seq, event FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq",
      )
      .all(threadId, seq) as { seq: number; event: string }[];
    return rows.map((row) => ({
      threadId,
      seq: row.seq,
      event: JSON.parse(row.event),
    }));
  }

  // ---- Submissions ----

  receipt(submissionId: string): Receipt | undefined {
    const row = this.#db
      .prepare(
        "SELECT digest, thread_id, turn_id FROM submissions WHERE id = ?",
      )
      .get(submissionId) as
      | { digest: string; thread_id: string; turn_id: string }
      | undefined;
    return row === undefined
      ? undefined
      : { digest: row.digest, threadId: row.thread_id, turnId: row.turn_id };
  }

  saveReceipt(submissionId: string, receipt: Receipt): void {
    this.#db
      .prepare(
        "INSERT INTO submissions (id, digest, thread_id, turn_id) VALUES (?, ?, ?, ?)",
      )
      .run(submissionId, receipt.digest, receipt.threadId, receipt.turnId);
  }

  /** Whether a Stop withdrew the submission before the runner accepted it. */
  withdrawn(submissionId: string): boolean {
    return (
      this.#db
        .prepare("SELECT 1 FROM withdrawals WHERE id = ?")
        .get(submissionId) !== undefined
    );
  }

  saveWithdrawal(submissionId: string): void {
    this.#db
      .prepare("INSERT OR IGNORE INTO withdrawals (id) VALUES (?)")
      .run(submissionId);
  }

  // ---- Agents and their files ----

  /** Every agent, oldest first. */
  /** Whether the host has an agent that is not archived, read up to the first one found. */
  hasActiveAgent(): boolean {
    return (
      this.#db
        .prepare(
          "SELECT 1 FROM agents WHERE NOT (agent ->> '$.archived') LIMIT 1",
        )
        .get() !== undefined
    );
  }

  agents(): Agent[] {
    const rows = this.#db
      .prepare("SELECT agent FROM agents ORDER BY agent ->> '$.createdAt', id")
      .all() as { agent: string }[];
    return rows.map((row) => this.#withMarks(JSON.parse(row.agent)));
  }

  agent(id: string): Agent | undefined {
    const row = this.#db
      .prepare("SELECT agent FROM agents WHERE id = ?")
      .get(id) as { agent: string } | undefined;
    return row === undefined
      ? undefined
      : this.#withMarks(JSON.parse(row.agent));
  }

  /** Saves the agent; its marks are its chat's, worked out as it is read (`#withMarks`). */
  saveAgent(agent: Agent): void {
    const { unread: _, failed: __, signIns: ___, ...kept } = agent;
    this.#db
      .prepare(
        `INSERT INTO agents (id, agent) VALUES (?, ?)
         ON CONFLICT (id) DO UPDATE SET agent = excluded.agent`,
      )
      .run(agent.id, JSON.stringify(kept));
    // Its routines follow its archive flag, which leaves an archived agent's out of `routines_due`.
    this.#db
      .prepare(
        "UPDATE routines SET archived = ?1 WHERE agent_id = ?2 AND archived != ?1",
      )
      .run(agent.archived ? 1 : 0, agent.id);
  }

  /**
   * The agent with its chat's marks: its unread messages, the chat's turns said after the
   * member's read position there (`reads`), from the index `said_turns_by_thread`, counted up to
   * `MAX_UNREAD_MESSAGES`, and whether the newest of them failed; and its sign-in requests still
   * open (`#openSignIns`).
   */
  #withMarks(stored: Omit<Agent, "unread" | "failed" | "signIns">): Agent {
    const read = this.#readSeq(stored.chatId);
    const said = this.#db
      .prepare(
        `SELECT failed FROM said_turns INDEXED BY said_turns_by_thread
         WHERE thread_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?`,
      )
      .all(stored.chatId, read, MAX_UNREAD_MESSAGES) as { failed: number }[];
    const signIns = this.#openSignIns(stored.id);
    return {
      ...stored,
      unread: said.length,
      failed: said[0]?.failed === 1,
      signIns,
    };
  }

  /** Whether the ended turn said something to the member: a reply, a post, or its failure. */
  #said(turn: EndedTurn): boolean {
    if ("silent" in turn) return false;
    if (turn.status === "failed") return true;
    if (turn.status === "interrupted" && turn.reason === "user_cancelled")
      return false;
    return this.#lastReplyItem(turn.id) !== undefined;
  }

  /** The order of the newest event the conversation had when the member last read it; 0 if never. */
  #readSeq(threadId: string): number {
    const row = this.#db
      .prepare("SELECT seq FROM reads WHERE thread_id = ?")
      .get(threadId) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** The member read the conversation to its end. */
  read(threadId: string): void {
    this.#db
      .prepare(
        `INSERT INTO reads (thread_id, seq) SELECT id, last_seq FROM threads WHERE id = ?
         ON CONFLICT (thread_id) DO UPDATE SET seq = excluded.seq`,
      )
      .run(threadId);
  }

  /**
   * Mark as unread: the read position goes to just before the conversation's newest message, so
   * it counts one; false when it has none.
   */
  markUnread(threadId: string): boolean {
    const newest = this.#newestSaid(threadId);
    if (newest === undefined) return false;
    this.#db
      .prepare(
        `INSERT INTO reads (thread_id, seq) VALUES (?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET seq = excluded.seq`,
      )
      .run(threadId, newest.seq - 1);
    return true;
  }

  /** Whether the conversation has a message to mark unread (`markUnread`). */
  canMarkUnread(threadId: string): boolean {
    return this.#newestSaid(threadId) !== undefined;
  }

  #newestSaid(threadId: string): { seq: number } | undefined {
    return this.#db
      .prepare(
        `SELECT seq FROM said_turns INDEXED BY said_turns_by_thread
         WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`,
      )
      .get(threadId) as { seq: number } | undefined;
  }

  /** Read separately so agent lists and notifications never carry the document. */
  instructions(agentId: string): string {
    const row = this.#db
      .prepare("SELECT text FROM agent_instructions WHERE agent_id = ?")
      .get(agentId) as { text: string } | undefined;
    return row?.text ?? "";
  }

  saveInstructions(agentId: string, text: string): void {
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO agent_instructions (agent_id, text) VALUES (?, ?)",
      )
      .run(agentId, text);
  }

  /** The IDs of the agent's threads, its chat among them. */
  agentThreads(agentId: string): string[] {
    const rows = this.#db
      .prepare("SELECT id FROM threads WHERE thread ->> '$.agentId' = ?")
      .all(agentId) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Deletes the agent with its threads, their events and everything kept for them. */
  deleteAgent(id: string): void {
    for (const threadId of this.agentThreads(id)) this.deleteThread(threadId);
    const servers = this.#db
      .prepare("SELECT id FROM mcp_servers WHERE agent_id = ?")
      .all(id) as { id: string }[];
    for (const server of servers) this.#vaultDeletes.push(server.id);
    for (const statement of [
      "DELETE FROM files WHERE agent_id = ?",
      "DELETE FROM mcp_servers WHERE agent_id = ?",
      "DELETE FROM removals WHERE agent_id = ?",
      "DELETE FROM learning_changes WHERE agent_id = ?",
      "DELETE FROM learning_boundary WHERE agent_id = ?",
      "DELETE FROM routine_runs WHERE routine_id IN (SELECT id FROM routines WHERE agent_id = ?)",
      "DELETE FROM routine_state WHERE routine_id IN (SELECT id FROM routines WHERE agent_id = ?)",
      "DELETE FROM routines WHERE agent_id = ?",
      "DELETE FROM agent_instructions WHERE agent_id = ?",
      "DELETE FROM agents WHERE id = ?",
    ])
      this.#db.prepare(statement).run(id);
  }

  /**
   * A branch starts with its source's checkpoint, if any, before it stores any of its own.
   * Keep that exact copy (prefix included) when removing the branch, even if its source has
   * since moved on. Replace only a descendant's first, lost checkpoint at its original order.
   * Later forks on its early replies must still find it. Independent summaries stay in place.
   */
  #detachCheckpoints(id: string): void {
    const inherited = this.#db
      .prepare(
        `SELECT compaction FROM (
           SELECT compaction FROM compactions WHERE thread_id = ?1 ORDER BY rowid LIMIT 1
         ) JOIN turns ON turns.id = compaction ->> '$.turnId' WHERE turns.thread_id != ?1`,
      )
      .get(id) as { compaction: string } | undefined;
    const branches = descendants(false);
    const removed = `(compaction ->> '$.cut.turnId' IN (SELECT id FROM turns WHERE thread_id = ?1)
      OR compaction ->> '$.turnId' IN (SELECT id FROM turns WHERE thread_id = ?1))`;
    if (inherited)
      this.#db
        .prepare(
          `UPDATE compactions SET compaction = ?2 WHERE rowid IN (
             SELECT (SELECT rowid FROM compactions WHERE thread_id = child.id ORDER BY rowid LIMIT 1)
             FROM (${branches}) AS child
           ) AND ${removed}`,
        )
        .run(id, inherited.compaction);
    this.#db
      .prepare(
        `DELETE FROM compactions WHERE thread_id IN (${branches}) AND ${removed}`,
      )
      .run(id);
  }

  /**
   * Deleting one conversation leaves its branches intact. Remove links to it and any
   * retained inputs from it. Splice its own source into the history so earlier work
   * survives too. The UI links only to an actual source message, never a substitute.
   * Skip this for a reset or deleting an agent, where all its conversations go.
   */
  detachBranches(id: string): void {
    const children = this.#db
      .prepare("SELECT thread_id, item_id FROM forks WHERE chat_id = ?")
      .all(id) as { thread_id: string; item_id: string }[];
    if (children.length === 0) return;
    this.#sourceRemoved = ++this.#deletions;
    this.#detachCheckpoints(id);
    const branches = descendants(false);
    for (const statement of [
      `DELETE FROM continuations WHERE thread_id IN (${branches}) AND rule = 'bound'`,
      `DELETE FROM fork_pointers WHERE thread_id IN (${branches})
         AND item_id IN (SELECT id FROM items WHERE thread_id = ?1)`,
      `UPDATE compactions SET compaction = json_remove(compaction, '$.latest', '$.latestId')
         WHERE thread_id IN (${branches})
           AND compaction ->> '$.latestId' IN (SELECT id FROM items WHERE thread_id = ?1)`,
    ])
      this.#db.prepare(statement).run(id);
    const previous = this.fork(id);
    // Keep only this branch's visible pointers to surviving outputs. The next generation
    // will continue to read them through the child's link.
    if (previous)
      this.#db
        .prepare(
          `INSERT INTO fork_pointers (thread_id, item_id, content, n)
           SELECT forks.thread_id, p.item_id, p.content, p.n
           FROM forks JOIN fork_pointers AS p ON p.thread_id = forks.chat_id
             JOIN items ON items.id = p.item_id
           WHERE forks.chat_id = ? AND p.n <= forks.through_item AND items.thread_id != forks.chat_id
           ON CONFLICT DO NOTHING`,
        )
        .run(id);
    for (const { thread_id: child, item_id: item } of children) {
      this.#untitle(child, item);
      const thread = this.thread(child);
      if (thread?.parent?.threadId === id)
        this.append(child, {
          type: "thread/updated",
          thread: { ...thread, parent: null },
        });
      this.#db
        .prepare("DELETE FROM fork_unfinished WHERE thread_id = ?")
        .run(child);
      if (previous === undefined) {
        this.#db.prepare("DELETE FROM forks WHERE thread_id = ?").run(child);
      } else {
        this.#db
          .prepare(
            `UPDATE forks SET chat_id = ?, item_id = ?, inherit = 0,
               through_item = (SELECT through_item FROM forks WHERE thread_id = ?)
             WHERE thread_id = ?`,
          )
          .run(previous.chatId, previous.itemId, id, child);
        if (previous.unfinished !== null)
          this.#db
            .prepare(
              "INSERT INTO fork_unfinished (thread_id, turn_id) VALUES (?, ?)",
            )
            .run(child, previous.unfinished);
      }
    }
  }

  /**
   * Deletes the thread with its events, its search entries, its files and everything kept for its
   * requests. Call inside a transaction.
   */
  deleteThread(id: string): void {
    this.#countFailed(this.thread(id), undefined, -1);
    this.#deleteTitle(id);
    for (const statement of [
      "DELETE FROM search WHERE rowid IN (SELECT n FROM items WHERE thread_id = ?)",
      "DELETE FROM messages WHERE rowid IN (SELECT n FROM items WHERE thread_id = ?)",
      "DELETE FROM attachments WHERE item_id IN (SELECT id FROM items WHERE thread_id = ?)",
      "DELETE FROM items WHERE thread_id = ?",
      "DELETE FROM thread_texts WHERE thread_id = ?",
      "DELETE FROM turn_contexts WHERE turn_id IN (SELECT id FROM turns WHERE thread_id = ?)",
      "DELETE FROM turn_connectors WHERE thread_id = ?",
      "DELETE FROM prefix_connectors WHERE thread_id = ?",
      "DELETE FROM tool_results WHERE thread_id = ?",
      // A file another thread's message references, as the chat's copy of a message the thread
      // sent there, becomes that thread's.
      `UPDATE files SET thread_id = (SELECT items.thread_id FROM attachments
           JOIN items ON items.id = attachments.item_id WHERE attachments.file_id = files.id)
         WHERE thread_id = ?1 AND id IN (SELECT file_id FROM attachments)`,
      "DELETE FROM files WHERE thread_id = ?",
      "DELETE FROM prefixes WHERE thread_id = ?",
      "DELETE FROM prefix_revisions WHERE thread_id = ?",
      "DELETE FROM compactions WHERE thread_id = ?",
      "DELETE FROM usage WHERE thread_id = ?",
      "DELETE FROM model_calls WHERE thread_id = ?",
      "DELETE FROM call_versions WHERE thread_id = ?",
      "DELETE FROM continuations WHERE thread_id = ?",
      "DELETE FROM reviews WHERE thread_id = ?",
      "DELETE FROM forks WHERE thread_id = ?",
      "DELETE FROM fork_unfinished WHERE thread_id = ?",
      "DELETE FROM fork_pointers WHERE thread_id = ?",
      "DELETE FROM placeholder_titles WHERE thread_id = ?",
      "DELETE FROM deliveries WHERE thread_id = ?",
      "DELETE FROM logs WHERE thread_id = ?",
      "DELETE FROM log_totals WHERE thread_id = ?",
      "DELETE FROM submissions WHERE thread_id = ?",
      "DELETE FROM events WHERE thread_id = ?",
      "DELETE FROM activity WHERE thread_id = ?",
      "DELETE FROM reactions WHERE turn_id IN (SELECT id FROM turns WHERE thread_id = ?)",
      "DELETE FROM run_turns WHERE turn_id IN (SELECT id FROM turns WHERE thread_id = ?)",
      // A routine's run keeps its line in the history without the thread.
      `UPDATE routine_runs SET thread_id = NULL, turn_id = NULL,
         run = json_set(run, '$.threadId', NULL, '$.turnId', NULL) WHERE thread_id = ?`,
      "DELETE FROM turns WHERE thread_id = ?",
      "DELETE FROM said_turns WHERE thread_id = ?",
      "DELETE FROM reads WHERE thread_id = ?",
      "DELETE FROM threads WHERE id = ?",
    ])
      this.#db.prepare(statement).run(id);
  }

  // ---- Thread titles ----

  /**
   * How many of the member's messages a title was asked from, while the thread's title is a
   * placeholder a made title may replace; undefined once it is not.
   */
  placeholderTries(threadId: string): number | undefined {
    const row = this.#db
      .prepare("SELECT tried FROM placeholder_titles WHERE thread_id = ?")
      .get(threadId) as { tried: number } | undefined;
    return row?.tried;
  }

  /** The thread's title is a placeholder, asked of `tried` messages so far. */
  keepPlaceholder(threadId: string, tried: number): void {
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO placeholder_titles (thread_id, tried) VALUES (?, ?)",
      )
      .run(threadId, tried);
  }

  /** The thread's title is no placeholder any more: a model's or the member's. */
  dropPlaceholder(threadId: string): void {
    this.#db
      .prepare("DELETE FROM placeholder_titles WHERE thread_id = ?")
      .run(threadId);
  }

  // ---- MCP servers ----

  /** The agent's MCP servers, oldest first. */
  mcpServers(agentId: string): McpServerRecord[] {
    const rows = this.#db
      .prepare(
        "SELECT server FROM mcp_servers WHERE agent_id = ? ORDER BY server ->> '$.createdAt', rowid",
      )
      .all(agentId) as { server: string }[];
    return rows.map((row) => JSON.parse(row.server));
  }

  mcpServer(id: string): McpServerRecord | undefined {
    const row = this.#db
      .prepare("SELECT server FROM mcp_servers WHERE id = ?")
      .get(id) as { server: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.server);
  }

  /**
   * Adds the server, its secrets to the vault first, written through to disk, so a stop or a power
   * loss between the two leaves at most secrets without a server, encrypted and harmless.
   */
  addMcpServer(server: McpServerRecord, secrets: McpSecrets): void {
    this.#vault.put(server.id, secrets);
    this.#db
      .prepare(
        "INSERT INTO mcp_servers (id, agent_id, server) VALUES (?, ?, ?)",
      )
      .run(server.id, server.agentId, JSON.stringify(server));
  }

  /** Saves a server that exists; its secrets stay. */
  saveMcpServer(server: McpServerRecord): void {
    this.#db
      .prepare("UPDATE mcp_servers SET server = ? WHERE id = ?")
      .run(JSON.stringify(server), server.id);
  }

  mcpSecrets(id: string): McpSecrets | undefined {
    return this.#vault.get(id) as McpSecrets | undefined;
  }

  /** Replaces the server's OAuth state in the vault; nothing once the server was removed. */
  saveMcpOAuth(id: string, oauth: McpOAuth): void {
    const secrets = this.mcpSecrets(id);
    if (secrets !== undefined)
      this.#vault.put(id, { ...secrets, oauth: new Secret(oauth) });
  }

  /**
   * Removes the server, and its secrets from the vault once the transaction commits and is on disk
   * (`#removeSecrets`). Call inside `transaction`.
   */
  deleteMcpServer(id: string): void {
    this.#db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
    this.#vaultDeletes.push(id);
  }

  /** The API key saved in the app for the model provider `provider` (`provider/setKey`). */
  modelKey(provider: string): Secret<string> | undefined {
    return this.#vault.get(modelKeyId(provider))?.key as
      | Secret<string>
      | undefined;
  }

  /** Keeps the provider's API key in the vault in place of the one before, or removes it with null. */
  saveModelKey(provider: string, key: Secret<string> | null): void {
    if (key === null) this.#vault.delete([modelKeyId(provider)]);
    else this.#vault.put(modelKeyId(provider), { key });
  }

  /** Keeps a file of the agent's, of the chat `threadId` or, for an upload not yet sent, of none. */
  saveFile(
    agentId: string,
    file: AgentFile,
    data: Uint8Array,
    threadId: string | null,
  ): void {
    this.#db
      .prepare(
        "INSERT INTO files (id, agent_id, file, data, thread_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(file.id, agentId, JSON.stringify(file), data, threadId);
  }

  /** Makes uploads sent with a message the chat's files, unless an earlier message took them. */
  claimFiles(threadId: string, files: AgentFile[]): void {
    for (const file of files)
      this.#db
        .prepare(
          "UPDATE files SET thread_id = ? WHERE id = ? AND thread_id IS NULL",
        )
        .run(threadId, file.id);
  }

  /** A file's record without its bytes. */
  fileRecord(id: string): { agentId: string; file: AgentFile } | undefined {
    const row = this.#db
      .prepare("SELECT agent_id, file FROM files WHERE id = ?")
      .get(id) as { agent_id: string; file: string } | undefined;
    return row === undefined
      ? undefined
      : { agentId: row.agent_id, file: JSON.parse(row.file) };
  }

  /**
   * The chat's files that go with it, without their bytes: those no other thread's message
   * references (`deleteThread`).
   */
  threadFiles(threadId: string): AgentFile[] {
    const rows = this.#db
      .prepare(
        `SELECT file FROM files WHERE thread_id = ?1 AND NOT EXISTS (
           SELECT 1 FROM attachments JOIN items ON items.id = attachments.item_id
           WHERE attachments.file_id = files.id AND items.thread_id != ?1)`,
      )
      .all(threadId) as { file: string }[];
    return rows.map((row) => JSON.parse(row.file));
  }

  storedFile(
    id: string,
  ): { agentId: string; file: AgentFile; data: Uint8Array } | undefined {
    const row = this.#db
      .prepare("SELECT agent_id, file, data FROM files WHERE id = ?")
      .get(id) as
      | { agent_id: string; file: string; data: Uint8Array }
      | undefined;
    return row === undefined
      ? undefined
      : { agentId: row.agent_id, file: JSON.parse(row.file), data: row.data };
  }

  // ---- What requests to the model start with ----

  /** Records a turn's context row, which its notices fill later; call where the turn is accepted. */
  saveTurnContext(turnId: string): void {
    this.#db
      .prepare("INSERT INTO turn_contexts (turn_id) VALUES (?)")
      .run(turnId);
  }

  /** Stores the notices appended before a turn, at the first request that sends them. */
  saveNotices(turnId: string, notices: string[]): void {
    this.#db
      .prepare("UPDATE turn_contexts SET notices = ? WHERE turn_id = ?")
      .run(JSON.stringify(notices), turnId);
  }

  /**
   * Stores the notice of a changed connector list the thread's turn sends at its start, with the
   * fingerprint of the catalogue it lists (bridge.ts).
   */
  saveConnectorNotice(
    threadId: string,
    turnId: string,
    notice: string,
    fingerprint: string,
  ): void {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO turn_connectors (turn_id, thread_id, n, notice, fingerprint)
         VALUES (?1, ?2, (SELECT rowid FROM turns WHERE id = ?1), ?3, ?4)`,
      )
      .run(turnId, threadId, notice, fingerprint);
  }

  /**
   * The fingerprint of the thread's latest connector notice its requests send, after the turn
   * `after` (a compaction's, whose prefix stands for the notices up to it): its own, then the
   * latest inherited notice through the branch points. Reads one indexed range per source.
   */
  lastConnectorNotice(threadId: string, after?: string): string | undefined {
    const from = after === undefined ? 0 : this.#turnRow(after);
    const own = this.#db
      .prepare(
        `SELECT fingerprint FROM turn_connectors WHERE thread_id = ? AND n > ?
         ORDER BY n DESC LIMIT 1`,
      )
      .get(threadId, from) as { fingerprint: string } | undefined;
    if (own !== undefined) return own.fingerprint;
    const inherited = this.#db
      .prepare(
        `${SOURCES}
         SELECT fingerprint FROM sources JOIN turn_connectors ON thread_id = source_id
         WHERE cut IS NOT NULL AND n > $start AND n <= last_turn AND turn_id IS NOT unfinished
         ORDER BY n DESC LIMIT 1`,
      )
      .get({ thread: threadId, from: after ?? null, start: from }) as
      | { fingerprint: string }
      | undefined;
    return inherited?.fingerprint;
  }

  /** The turn's row in `turns`, which orders turns as they started; 0 for none. */
  #turnRow(turnId: string): number {
    const row = this.#db
      .prepare("SELECT rowid FROM turns WHERE id = ?")
      .get(turnId) as { rowid: number } | undefined;
    return row?.rowid ?? 0;
  }

  /** The system messages and their learning revision, absent on pre-inspection snapshots. */
  prefix(threadId: string) {
    const row = this.#db
      .prepare(
        `SELECT coalesce((SELECT instructions FROM prefix_revisions WHERE thread_id = ?1
           ORDER BY n DESC, rowid DESC LIMIT 1), instructions) AS instructions,
           (SELECT learning_revision FROM prefix_connectors WHERE thread_id = ?1
           ORDER BY n DESC, rowid DESC LIMIT 1) AS revision
         FROM prefixes WHERE thread_id = ?1`,
      )
      .get(threadId) as
      | { instructions: string; revision: number | null }
      | undefined;
    if (row === undefined) return;
    return {
      prefix: JSON.parse(row.instructions) as SystemModelMessage[],
      learningRevision: row.revision ?? undefined,
    };
  }

  /**
   * Records what a tool call returned to the model, for the chat's later requests: first when the
   * call starts, then again with its result.
   */
  saveToolResult(
    threadId: string,
    turnId: string,
    itemId: string,
    {
      content,
      step,
      output,
      callId,
      call,
      image,
      result,
      note,
      cut,
    }: ToolResult,
  ): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO tool_results
           (item_id, thread_id, turn_id, content, step, form, size, call_id, call, image, image_type,
            result, note, cut)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        itemId,
        threadId,
        turnId,
        content,
        step,
        output?.form ?? null,
        output?.size ?? null,
        callId,
        call === undefined ? null : JSON.stringify(call),
        image?.data ?? null,
        image?.mediaType ?? null,
        result ?? null,
        note ?? null,
        cut === true ? 1 : 0,
      );
  }

  /**
   * The record of the result a tool call's model was given, as kept before it was wrapped: its
   * body (absent for one saved as a file) and the runner's note
   * (`ToolResult`).
   */
  modelResult(itemId: string): Pick<ToolResult, "result" | "note"> | undefined {
    const row = this.#db
      .prepare("SELECT result, note FROM tool_results WHERE item_id = ?")
      .get(itemId) as
      | { result: string | null; note: string | null }
      | undefined;
    if (row === undefined) return undefined;
    return {
      ...(row.result !== null && { result: row.result }),
      ...(row.note !== null && { note: row.note }),
    };
  }

  // ---- Logs ----

  /**
   * Records the log a `shell` command writes in the agent's computer as it starts; a command that
   * ends before its move point drops it (`deleteLog`), a background task's stays.
   */
  saveLog(threadId: string, itemId: string): void {
    this.#db
      .prepare("INSERT INTO logs (thread_id, item_id) VALUES (?, ?)")
      .run(threadId, itemId);
  }

  /** Records the size of a task's log once the task ended, and adds it to its chat's total. */
  logEnded(itemId: string, bytes: number): void {
    const row = this.#db
      .prepare(
        "UPDATE logs SET bytes = ? WHERE item_id = ? AND bytes IS NULL RETURNING thread_id",
      )
      .get(bytes, itemId) as { thread_id: string } | undefined;
    if (row !== undefined) this.#addLogBytes(row.thread_id, bytes);
  }

  #addLogBytes(threadId: string, bytes: number): void {
    this.#db
      .prepare(
        `INSERT INTO log_totals (thread_id, bytes) VALUES (?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET bytes = bytes + excluded.bytes`,
      )
      .run(threadId, bytes);
  }

  /** The bytes of the chat's finished logs together. */
  logTotal(threadId: string): number {
    const row = this.#db
      .prepare("SELECT bytes FROM log_totals WHERE thread_id = ?")
      .get(threadId) as { bytes: number } | undefined;
    return row?.bytes ?? 0;
  }

  /** The chats whose finished logs together pass `bytes`. */
  overBudget(bytes: number): string[] {
    const rows = this.#db
      .prepare("SELECT thread_id FROM log_totals WHERE bytes > ?")
      .all(bytes) as { thread_id: string }[];
    return rows.map((row) => row.thread_id);
  }

  /** The chat's oldest finished logs, at most `limit`, with their sizes. */
  oldestLogs(
    threadId: string,
    limit: number,
  ): { itemId: string; bytes: number }[] {
    const rows = this.#db
      .prepare(
        "SELECT item_id, bytes FROM logs WHERE thread_id = ? AND bytes IS NOT NULL ORDER BY n LIMIT ?",
      )
      .all(threadId, limit) as { item_id: string; bytes: number }[];
    return rows.map((row) => ({ itemId: row.item_id, bytes: row.bytes }));
  }

  /** The tasks of the thread whose logs are in the agent's computer, the oldest first, with each finished one's size. */
  logs(threadId: string): { itemId: string; bytes: number | null }[] {
    const rows = this.#db
      .prepare("SELECT item_id, bytes FROM logs WHERE thread_id = ? ORDER BY n")
      .all(threadId) as { item_id: string; bytes: number | null }[];
    return rows.map((row) => ({ itemId: row.item_id, bytes: row.bytes }));
  }

  /**
   * The logs whose command has not ended, of every thread: what a runner that starts finds a
   * process before it left running (tasks.ts).
   */
  unfinishedLogs(): { threadId: string; itemId: string }[] {
    const rows = this.#db
      .prepare(
        "SELECT thread_id, item_id FROM logs WHERE bytes IS NULL ORDER BY n",
      )
      .all() as { thread_id: string; item_id: string }[];
    return rows.map((row) => ({
      threadId: row.thread_id,
      itemId: row.item_id,
    }));
  }

  /**
   * Forgets a log deleted from the agent's computer: its row, its bytes in its chat's total and
   * what of it the search index holds.
   */
  deleteLog(itemId: string): void {
    const row = this.#db
      .prepare("DELETE FROM logs WHERE item_id = ? RETURNING thread_id, bytes")
      .get(itemId) as { thread_id: string; bytes: number | null } | undefined;
    if (row?.bytes != null) this.#addLogBytes(row.thread_id, -row.bytes);
    this.#db
      .prepare(
        "DELETE FROM search WHERE rowid = (SELECT n FROM items WHERE id = ? AND type = 'task')",
      )
      .run(itemId);
  }

  // ---- Deliveries ----

  /** Stores a delivery for the thread, waiting for a turn to claim it. */
  saveDelivery(threadId: string, delivery: Delivery): void {
    this.#db
      .prepare(
        "INSERT INTO deliveries (thread_id, item_id, text, server_id, words, held, language, answer_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        threadId,
        delivery.itemId,
        delivery.text,
        delivery.serverId,
        delivery.words ? 1 : 0,
        delivery.held ? 1 : 0,
        delivery.language,
        delivery.words ? (delivery.answerSize ?? delivery.text.length) : null,
      );
  }

  /**
   * The first of the thread's deliveries a turn can claim now, in the order stored: unclaimed and
   * not held, and a finished connection's only at a turn's start (`atStart`). One at a time, so a
   * claim reads no body past the first that does not fit.
   */
  nextDelivery(threadId: string, atStart: boolean): Pending | undefined {
    const row = this.#db
      .prepare(
        atStart
          ? `SELECT n, item_id, text, server_id FROM deliveries INDEXED BY deliveries_claimable
             WHERE thread_id = ? AND turn_id IS NULL AND held = 0
             ORDER BY n LIMIT 1`
          : `SELECT n, item_id, text, server_id FROM deliveries INDEXED BY deliveries_claimable_mid_turn
             WHERE thread_id = ? AND turn_id IS NULL AND held = 0 AND server_id IS NULL
             ORDER BY n LIMIT 1`,
      )
      .get(threadId) as
      | { n: number; item_id: string; text: string; server_id: string | null }
      | undefined;
    return row === undefined
      ? undefined
      : {
          n: row.n,
          itemId: row.item_id,
          text: row.text,
          serverId: row.server_id,
        };
  }

  /**
   * Gives the delivery `n` to the turn with the text its model reads, after the turn's last tool
   * call, whose results every request of the turn sends, or at its start when it has made none:
   * after a wake's `wake` item when the wake claims it after what woke it, so a thread on the
   * wake's line inherits only that. A claimed delivery is the turn's history, so nothing
   * claims it again.
   */
  claimDelivery(n: number, turnId: string, text: string): void {
    this.#db
      .prepare(
        `UPDATE deliveries SET turn_id = ?, text = ?,
           after_item = (SELECT id FROM items
                         WHERE turn_id = ? AND type IN ('toolCall', 'request', 'wake')
                         ORDER BY n DESC LIMIT 1)
         WHERE n = ?`,
      )
      .run(turnId, text, turnId, n);
  }

  /** The characters of the deliveries the turn claimed so far. */
  claimedLength(turnId: string): number {
    const { length } = this.#db
      .prepare(
        "SELECT coalesce(sum(length(text)), 0) AS length FROM deliveries WHERE turn_id = ?",
      )
      .get(turnId) as { length: number };
    return length;
  }

  /**
   * Records that a request of the thread went to the model, carrying every delivery claimed in it
   * so far: the turn's own, and one a turn that failed before its request had claimed, which later
   * requests read in its history (code review of 4 Dec 2026).
   */
  markSent(threadId: string): void {
    this.#db
      .prepare(
        "UPDATE deliveries SET sent = 1 WHERE thread_id = ? AND sent = 0 AND turn_id IS NOT NULL",
      )
      .run(threadId);
  }

  /** The items whose deliveries the turn claimed and no request of it sent yet. */
  unsentItems(turnId: string): string[] {
    return (
      this.#db
        .prepare(
          "SELECT item_id FROM deliveries WHERE turn_id = ? AND sent = 0 ORDER BY n",
        )
        .all(turnId) as { item_id: string }[]
    ).map(({ item_id }) => item_id);
  }

  /**
   * Gives the deliveries the turn claimed and no request of it carried back to waiting, a finished
   * connection's to be written again when a turn claims it; for a turn interrupted before its
   * model saw them.
   */
  unclaimUnsent(turnId: string): void {
    this.#db
      .prepare(
        `UPDATE deliveries SET turn_id = NULL, after_item = NULL,
           text = iif(server_id IS NULL, text, '')
         WHERE turn_id = ? AND sent = 0`,
      )
      .run(turnId);
  }

  /**
   * Lets a turn claim a held delivery, with `text` in place of its own when given; a held one is
   * unclaimed, so only the waiting deliveries of its item are read.
   */
  releaseDelivery(threadId: string, cardId: string, text?: string): void {
    this.#db
      .prepare(
        `UPDATE deliveries INDEXED BY deliveries_waiting_by_item SET held = 0, text = coalesce(?, text)
         WHERE thread_id = ? AND turn_id IS NULL AND item_id = ?`,
      )
      .run(text ?? null, threadId, cardId);
  }

  /** The deliveries held, unclaimed: for a long answer's file, or a task's while its chat is deleted. */
  heldDeliveries(): { threadId: string; cardId: string }[] {
    const rows = this.#db
      .prepare(
        "SELECT thread_id, item_id FROM deliveries WHERE turn_id IS NULL AND held = 1",
      )
      .all() as { thread_id: string; item_id: string }[];
    return rows.map((row) => ({
      threadId: row.thread_id,
      cardId: row.item_id,
    }));
  }

  /**
   * The language of the newest delivery of the thread a turn can claim, for the turn it wakes, or
   * undefined when none waits.
   */
  waitingDelivery(threadId: string): { language: Language | null } | undefined {
    const row = this.#db
      .prepare(
        "SELECT language FROM deliveries WHERE thread_id = ? AND turn_id IS NULL AND held = 0 ORDER BY n DESC LIMIT 1",
      )
      .get(threadId) as { language: Language | null } | undefined;
    return row === undefined ? undefined : { language: row.language };
  }

  /**
   * An upgrade may need to point at a pending answer. Read its length from the index, including
   * answers claimed but not yet sent, without reading any body.
   */
  longestUnsentAnswer(threadId: string): number {
    const row = this.#db
      .prepare(
        `SELECT answer_size FROM deliveries WHERE sent = 0 AND words = 1 AND thread_id = ?
         ORDER BY answer_size DESC LIMIT 1`,
      )
      .get(threadId) as { answer_size: number } | undefined;
    return row?.answer_size ?? 0;
  }

  /** Merge the two live indexes in thread order. Claiming work can remove a thread between pages. */
  waitingThreads(after: string, limit: number): string[] {
    const rows = this.#db
      .prepare(
        `SELECT thread_id FROM deliveries INDEXED BY deliveries_claimable
         WHERE turn_id IS NULL AND held = 0 AND thread_id > ?
         UNION
         SELECT thread_id FROM items INDEXED BY items_live
         WHERE live = 1 AND type = 'followUp' AND thread_id > ?
         ORDER BY thread_id LIMIT ?`,
      )
      .all(after, after, limit) as { thread_id: string }[];
    return rows.map((row) => row.thread_id);
  }

  /**
   * The cards of the thread settled by the member and its background tasks that ended whose
   * delivery no turn has claimed yet, which a checkpoint still lists, in the order settled.
   */
  undelivered(threadId: string): (RequestItem | TaskItem)[] {
    const rows = this.#db
      .prepare(
        "SELECT item_id FROM deliveries WHERE thread_id = ? AND turn_id IS NULL ORDER BY n",
      )
      .all(threadId) as { item_id: string }[];
    return rows.flatMap(({ item_id }) => {
      const item = this.item(threadId, item_id)?.item;
      return item?.type === "request" || item?.type === "task" ? [item] : [];
    });
  }

  /**
   * The deliveries the thread's turns claimed, by turn in the order claimed, for the turns from
   * `from` on, or of every turn.
   */
  claimedDeliveries(
    threadId: string,
    from?: string,
    allowance?: number,
  ): Map<string, Claimed[]> {
    const rows = this.#db
      .prepare(
        `${HISTORY}
         SELECT n, turn_id, item_id, iif(answer_size > $room, NULL, text) AS text, words, after_item FROM history
           JOIN deliveries ON deliveries.turn_id = history_id
         WHERE cut IS NULL OR after_item IS NULL
           OR (SELECT n FROM items WHERE id = after_item) < cut
         ORDER BY n`,
      )
      .all({
        thread: threadId,
        from: from ?? null,
        room: allowance ?? null,
      }) as {
      turn_id: string;
      item_id: string;
      text: string | null;
      n: number;
      words: number;
      after_item: string | null;
    }[];
    const claimed = new Map<string, Claimed[]>();
    for (const row of rows) {
      const delivery = {
        n: row.n,
        itemId: row.item_id,
        ...(row.text === null && { pointer: true as const }),
        text:
          row.text ??
          `The user's answer is too long to include here. Read the full answer with read_chat_item using ID ${row.item_id}, following its page offsets.`,
        words: row.words === 1,
        after: row.after_item,
      };
      const turn = claimed.get(row.turn_id);
      if (turn === undefined) claimed.set(row.turn_id, [delivery]);
      else turn.push(delivery);
    }
    return claimed;
  }

  /**
   * What the thread's tool calls returned to the model, by item ID, for the calls of the turns from
   * `from` on, or of every turn.
   */
  toolResults(
    threadId: string,
    from?: string,
    readImages = true,
  ): Map<string, ToolResult> {
    const rows = this.#db
      .prepare(
        `${HISTORY}
         SELECT tool_results.item_id, coalesce(fork_pointers.content, tool_results.content) AS content,
           step, iif(fork_pointers.content IS NULL, form, 'pointer') AS form, size, call_id, call,
           iif($images, image, NULL) AS image, image_type
         FROM history CROSS JOIN tool_results ON tool_results.thread_id = source_id AND tool_results.turn_id = history_id
           LEFT JOIN fork_pointers ON fork_pointers.rowid = ${POINTER}
         WHERE history.cut IS NULL OR (SELECT n FROM items WHERE id = tool_results.item_id) <= history.cut`,
      )
      .all({
        thread: threadId,
        from: from ?? null,
        images: readImages ? 1 : 0,
      }) as {
      item_id: string;
      content: string;
      step: number;
      form: "whole" | "preview" | "pointer" | null;
      size: number | null;
      call_id: string;
      call: string | null;
      image: Uint8Array | null;
      image_type: string | null;
    }[];
    return new Map(
      rows.map((row) => [
        row.item_id,
        {
          content: row.content,
          step: row.step,
          ...(row.form !== null &&
            row.size !== null && {
              output: { form: row.form, size: row.size },
            }),
          callId: row.call_id,
          ...(row.call !== null && { call: JSON.parse(row.call) }),
          ...(row.image_type !== null && {
            image:
              row.image === null
                ? null
                : { mediaType: row.image_type, data: row.image },
          }),
        },
      ]),
    );
  }

  /**
   * Saves the thread's first prefix and the versions it read. Call inside a transaction.
   */
  savePrefix(
    threadId: string,
    model: string,
    { prefix, connectors, learningRevision }: Rebuilt,
  ): void {
    this.#db
      .prepare(
        "INSERT INTO prefixes (thread_id, instructions, model) VALUES (?, ?, ?)",
      )
      .run(threadId, JSON.stringify(prefix), model);
    this.#db
      .prepare(
        "INSERT INTO prefix_connectors (thread_id, n, fingerprint, learning_revision) VALUES (?, -1, ?, ?)",
      )
      .run(threadId, connectors, learningRevision);
  }

  /**
   * The fingerprint of the connector catalogue the prefix in use was built from (bridge.ts): its
   * newest compaction's, else its newest revision's, else its first's, read in step with them;
   * undefined while the thread has no prefix.
   */
  prefixConnectors(threadId: string): string | undefined {
    const compaction = this.compaction(threadId);
    if (compaction !== undefined) return compaction.connectors;
    const row = this.#db
      .prepare(
        `SELECT fingerprint FROM prefix_connectors WHERE thread_id = ?
         ORDER BY n DESC, rowid DESC LIMIT 1`,
      )
      .get(threadId) as { fingerprint: string } | undefined;
    return row?.fingerprint;
  }

  /**
   * The model the prefix in use was built for: its newest compaction's, else its newest
   * revision's, else its first; null while the thread has no prefix.
   */
  prefixModel(threadId: string): string | null {
    const compaction = this.compaction(threadId);
    if (compaction !== undefined) return compaction.prefixModel;
    const row = this.#db
      .prepare(
        `SELECT coalesce((SELECT json_array(model) FROM prefix_revisions WHERE thread_id = ?1
           ORDER BY n DESC, rowid DESC LIMIT 1), json_array(model)) ->> 0 AS model
         FROM prefixes WHERE thread_id = ?1`,
      )
      .get(threadId) as { model: string | null } | undefined;
    return row?.model ?? null;
  }

  /**
   * Replaces the prefix the thread's requests start with from now on: its newest compaction's,
   * by a copy of that compaction with the new prefix, when it has one, else its own, by a new
   * revision (`PREFIX_REVISIONS` in schema.ts). Neither changes what earlier requests were built from, which a
   * thread on an older message starts from (`saveFork`). `model` is the model it was built for.
   * Call inside a transaction.
   */
  replacePrefix(
    threadId: string,
    model: string,
    rebuilt: Rebuilt,
    checkpoint?: string,
  ): void {
    const compaction = this.compaction(threadId);
    if (compaction !== undefined) {
      this.saveCompaction(threadId, {
        ...compaction,
        checkpoint: checkpoint ?? compaction.checkpoint,
        ...rebuilt,
        prefixModel: model,
      });
      return;
    }
    const n = (
      this.#db.prepare("SELECT coalesce(max(n), 0) AS n FROM items").get() as {
        n: number;
      }
    ).n;
    this.#db
      .prepare(
        "INSERT INTO prefix_revisions (thread_id, n, instructions, model) VALUES (?, ?, ?, ?)",
      )
      .run(threadId, n, JSON.stringify(rebuilt.prefix), model);
    this.#db
      .prepare(
        "INSERT INTO prefix_connectors (thread_id, n, fingerprint, learning_revision) VALUES (?, ?, ?, ?)",
      )
      .run(threadId, n, rebuilt.connectors, rebuilt.learningRevision);
  }

  /**
   * The thread's tool outputs from the turn `from` on (or all), in the order their calls started:
   * each call's item ID, tool, saved file, how it is sent now and its size, and the turn and model
   * call that asked for it. Only a tool's own outputs; a request's answer is not one.
   */
  toolOutputs(threadId: string, from?: string): ToolOutput[] {
    const rows = this.#db
      .prepare(
        `${HISTORY}
         SELECT tool_results.item_id, tool_results.turn_id, tool_results.step,
           iif(fork_pointers.content IS NULL, form, 'pointer') AS form, size, tool_results.cut,
           tool_results.note, started.type AS started_type, started.event AS started,
           current.type AS current_type, current.event AS current
         FROM history CROSS JOIN tool_results ON tool_results.thread_id = source_id AND tool_results.turn_id = history_id
           JOIN items ON items.id = tool_results.item_id
           JOIN events AS started ON started.thread_id = items.thread_id
             AND started.seq = items.start_seq
           JOIN events AS current ON current.thread_id = items.thread_id
             AND current.seq = items.seq
           LEFT JOIN fork_pointers ON fork_pointers.rowid = ${POINTER}
         WHERE form IS NOT NULL
           AND (history.cut IS NULL OR items.n <= history.cut)
         ORDER BY items.n`,
      )
      .all({
        thread: threadId,
        from: from ?? null,
      }) as {
      item_id: string;
      turn_id: string;
      step: number;
      form: "whole" | "preview" | "pointer";
      size: number;
      cut: number;
      note: string | null;
      started_type: string;
      started: string;
      current_type: string;
      current: string;
    }[];
    return rows.map((row) => {
      // Tool outputs are tool calls': the tool from the first form, the rest from the current one.
      const started = carried({
        type: row.started_type,
        event: row.started,
      });
      const current = carried({
        type: row.current_type,
        event: row.current,
      });
      if (started.type !== "toolCall" || current.type !== "toolCall")
        throw new Error(`tool output of a ${current.type} item`);
      return {
        failed: current.status === "failed",
        cut: row.cut === 1,
        itemId: row.item_id,
        turnId: row.turn_id,
        step: row.step,
        tool: started.tool,
        file: current.outputFile && { path: current.outputFile.path },
        form: row.form,
        size: row.size,
        ...(row.note !== null && { note: row.note }),
      };
    });
  }

  /** The original result and the pointer visible in this conversation, for earlier calls. */
  inspectedTool(threadId: string, itemId: string) {
    return this.#db
      .prepare(
        `${SOURCES}
         SELECT tool_results.call, tool_results.content, fork_pointers.content AS pointer
         FROM tool_results LEFT JOIN fork_pointers ON fork_pointers.rowid = ${POINTER}
         WHERE tool_results.item_id = $item`,
      )
      .get({ thread: threadId, item: itemId, from: null });
  }

  /** A pass changes only this conversation. The original bytes stay available to earlier forks. */
  savePointer(threadId: string, itemId: string, pointer: string): void {
    this.#db
      .prepare(
        `INSERT INTO fork_pointers (thread_id, item_id, content, n)
         VALUES (?, ?, ?, (SELECT seq FROM sqlite_sequence WHERE name = 'items'))`,
      )
      .run(threadId, itemId, pointer);
  }

  /** The skills and documents the agent used in the chat, for its checkpoint (state.ts). */
  used(threadId: string): Used {
    const row = this.#db
      .prepare("SELECT used FROM prefixes WHERE thread_id = ?")
      .get(threadId) as { used: string | null } | undefined;
    return row?.used == null
      ? { skills: [], documents: [] }
      : JSON.parse(row.used);
  }

  saveUsed(threadId: string, used: Used): void {
    this.#db
      .prepare("UPDATE prefixes SET used = ? WHERE thread_id = ?")
      .run(JSON.stringify(used), threadId);
  }

  // ---- Compaction ----

  /** The thread's newest compaction, which its requests are built from. */
  compaction(threadId: string): Compaction | undefined {
    const row = this.#db
      .prepare(
        "SELECT compaction FROM compactions WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(threadId) as { compaction: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.compaction);
  }

  /**
   * Adds the thread's new compaction, which its requests are built from from now on. The earlier
   * ones stay: a thread started later on an older message of the chat starts from the one that
   * message was sent with (`saveFork`). Call inside a transaction.
   */
  saveCompaction(threadId: string, compaction: Compaction): void {
    // A summary that ran while the member deleted the message it repeats does not repeat it.
    const { latest: _, latestId, ...rest } = compaction;
    const kept =
      latestId !== undefined && !this.standing([latestId]) ? rest : compaction;
    this.#db
      .prepare(
        `INSERT INTO compactions (thread_id, compaction, n)
         VALUES (?, ?, (SELECT coalesce(max(n), 0) FROM items))`,
      )
      .run(threadId, JSON.stringify(kept));
  }

  /**
   * A page of the chats and threads whose pause after their latest model call is not settled,
   * oldest call first, the first `limit` after `after` (the last of the page before), from one
   * range of `usage_unsettled`.
   */
  unsettledPauses(
    after: { calledAt: number; threadId: string } | null,
    limit: number,
  ): { calledAt: number; threadId: string }[] {
    const rows = this.#db
      .prepare(
        `SELECT thread_id, usage ->> '$.calledAt' AS called_at
         FROM usage INDEXED BY usage_unsettled
         WHERE usage ->> '$.calledAt' IS NOT NULL AND usage ->> '$.pauseSettled' IS NULL
           AND (called_at > $at OR called_at = $at AND thread_id > $id)
         ORDER BY called_at, thread_id LIMIT $limit`,
      )
      .all({
        at: after?.calledAt ?? Number.MIN_SAFE_INTEGER,
        id: after?.threadId ?? "",
        limit,
      }) as { thread_id: string; called_at: number }[];
    return rows.map((row) => ({
      calledAt: row.called_at,
      threadId: row.thread_id,
    }));
  }

  /** The numbers of the thread's latest model call, once it made one. */
  usage(threadId: string): Usage | undefined {
    const row = this.#db
      .prepare("SELECT usage FROM usage WHERE thread_id = ?")
      .get(threadId) as { usage: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.usage);
  }

  saveUsage(threadId: string, usage: Usage): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO usage (thread_id, usage) VALUES (?, ?)")
      .run(threadId, JSON.stringify(usage));
  }

  // ---- Continuation data ----

  /** Keeps a part's continuation data. Call inside a transaction. */
  saveContinuation(threadId: string, row: Continuation): void {
    // Bound to a request that held a message the member deleted since it was built: never sent.
    if (row.rule === "bound" && this.#heldGone(threadId, row)) return;
    this.#db
      .prepare(
        `INSERT INTO continuations
           (thread_id, turn_id, step, part, rule, model, item_id, prefix, data, held_from, held_latest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        row.turnId,
        row.step,
        row.part,
        row.rule,
        row.model,
        row.itemId,
        row.prefix,
        JSON.stringify(row.data),
        row.held.from,
        row.held.latest,
      );
  }

  /**
   * Whether the request `row` came back from held a message deleted after it was built: the
   * message its checkpoint repeated, or one of the thread's from its first stored item to the row's
   * item, or for a fork one of its chat's from there to the fork's message.
   */
  #heldGone(threadId: string, row: Continuation): boolean {
    const { from, latest, builtAt } = row.held;
    if (builtAt >= this.#deletions) return false;
    if (builtAt < this.#sourceRemoved) return true;
    const repeated =
      latest !== null &&
      this.#db
        .prepare("SELECT 1 FROM items WHERE id = ? AND deleted > ?")
        .get(latest, builtAt) !== undefined;
    return (
      repeated ||
      this.#db
        .prepare(
          `${SOURCES}
           SELECT 1 FROM sources JOIN items ON thread_id = source_id
           WHERE type = 'userMessage' AND deleted > $built AND n >= $start AND
             n <= coalesce(cut, (SELECT n FROM items WHERE id = $item))
           LIMIT 1`,
        )
        .get({
          built: builtAt,
          from: null,
          start: from,
          thread: threadId,
          item: row.itemId,
        }) !== undefined
    );
  }

  /** The order an item started in (`items.n`), which a request's continuation rows record. */
  orderOf(itemId: string): number | undefined {
    const row = this.#db
      .prepare("SELECT n FROM items WHERE id = ?")
      .get(itemId) as { n: number } | undefined;
    return row?.n;
  }

  /**
   * What the continuation rows `model` returned in the thread's turns from `from` on (or all)
   * send, by the item each is sent with, each item's in stream order. Only those rows are read.
   */
  continuations(
    threadId: string,
    model: string,
    from?: string,
  ): Map<string, ContinuationData[]> {
    const rows = this.#db
      .prepare(
        `${HISTORY}
         SELECT item_id, data FROM history JOIN continuations ON turn_id = history_id
         WHERE model = $model AND inherit AND
           (cut IS NULL OR (SELECT n FROM items WHERE id = continuations.item_id) <= cut)
         ORDER BY step, part`,
      )
      .all({
        thread: threadId,
        model,
        from: from ?? null,
      }) as {
      item_id: string;
      data: string;
    }[];
    const byItem = new Map<string, ContinuationData[]>();
    for (const row of rows) {
      const data: ContinuationData = JSON.parse(row.data);
      const item = byItem.get(row.item_id);
      if (item === undefined) byItem.set(row.item_id, [data]);
      else item.push(data);
    }
    return byItem;
  }

  /**
   * After a rewrite of the result of a call of model call `step` in turn `turnId` (a pointer pass
   * or overflow recovery): deletes the `bound` rows of every later model call of the chat. That
   * call's own parts precede the result, so they stay. Call inside a transaction.
   */
  rewroteResult(threadId: string, turnId: string, step: number): void {
    // A fork's rewrite of its chat's result leaves every later row of the chat unsent.
    if (this.turnHeader(turnId)?.threadId !== threadId)
      this.#inheritNone(threadId);
    this.#db
      .prepare(
        `DELETE FROM continuations WHERE thread_id = ? AND rule = 'bound' AND (
           (turn_id = ? AND step > ?) OR turn_id IN (
             SELECT id FROM turns WHERE thread_id = ?
               AND rowid > (SELECT rowid FROM turns WHERE id = ?)))`,
      )
      .run(threadId, turnId, step, threadId, turnId);
  }

  /**
   * After a stored summary whose kept part starts in turn `cutTurnId`: deletes every row of the
   * turns before it and every `bound` row. Rows of that turn before the cut stay until the chat or
   * a later summary goes, but are never sent, because a request starts at the cut. Call inside a
   * transaction.
   */
  summarised(threadId: string, cutTurnId: string): void {
    this.#inheritNone(threadId);
    this.#db
      .prepare(
        `DELETE FROM continuations WHERE thread_id = ? AND (rule = 'bound' OR turn_id IN (
           SELECT id FROM turns WHERE thread_id = ?
             AND rowid < (SELECT rowid FROM turns WHERE id = ?)))`,
      )
      .run(threadId, threadId, cutTurnId);
  }

  /**
   * Before a turn's first call on `model`: deletes the rows other models returned. Every turn
   * runs it, so the chat only ever holds one model's rows, and a chat that went from A to B and
   * back to A sends A none of what it returned before. Call inside a transaction.
   */
  switchedTo(threadId: string, model: string): void {
    // A fork stops sending the rows it inherits once one of them is another model's.
    this.#db
      .prepare(
        `${SOURCES}
         UPDATE forks SET inherit = 0 WHERE thread_id = $thread AND inherit = 1 AND EXISTS (
           SELECT 1 FROM sources JOIN continuations ON continuations.thread_id = source_id
             JOIN items ON items.id = continuations.item_id
           WHERE sources.inherit AND cut IS NOT NULL AND items.n <= cut AND continuations.model != $model)`,
      )
      .run({ thread: threadId, from: null, model });
    // Two index ranges, so a chat that holds only this model's rows costs no scan of them.
    this.#db
      .prepare("DELETE FROM continuations WHERE thread_id = ? AND model < ?")
      .run(threadId, model);
    this.#db
      .prepare("DELETE FROM continuations WHERE thread_id = ? AND model > ?")
      .run(threadId, model);
  }

  /**
   * Before a model call whose system messages and tool definitions have the digest `prefix`:
   * deletes the `bound` rows that came back from a request with others, such as before an MCP
   * server was added. Returns how many it deleted. Call inside a transaction.
   */
  reprefixed(threadId: string, prefix: string): number {
    // A fork stops sending the rows it inherits once one came back from a request with others:
    // checked once for each digest, against the rows up to its message alone.
    const stale = this.#db
      .prepare(
        `${SOURCES}
         SELECT EXISTS (
           SELECT 1 FROM sources JOIN continuations ON continuations.thread_id = source_id
             JOIN items ON items.id = continuations.item_id
           WHERE sources.inherit AND cut IS NOT NULL AND items.n <= cut
             AND continuations.rule = 'bound' AND continuations.prefix != $prefix) AS stale
         FROM forks WHERE thread_id = $thread AND inherit = 1 AND checked IS NOT $prefix`,
      )
      .get({ thread: threadId, from: null, prefix }) as
      | { stale: number }
      | undefined;
    if (stale !== undefined)
      this.#db
        .prepare(
          "UPDATE forks SET checked = ?, inherit = ? WHERE thread_id = ?",
        )
        .run(prefix, stale.stale === 1 ? 0 : 1, threadId);
    const inherited = stale?.stale === 1 ? 1 : 0;
    const deleted = this.#db
      .prepare(
        "DELETE FROM continuations WHERE thread_id = ? AND rule = 'bound' AND prefix != ?",
      )
      .run(threadId, prefix).changes;
    return Number(inherited) + Number(deleted);
  }

  /**
   * After the provider dropped `bound` data the request sent as no longer matching the chat:
   * deletes the chat's `bound` rows but those of the model call it answered with (`turnId`,
   * `step`), whose data is new, so the dropped data is not sent again. Call inside a transaction.
   */
  dropped(threadId: string, turnId: string, step: number): void {
    this.#inheritNone(threadId);
    this.#db
      .prepare(
        `DELETE FROM continuations WHERE thread_id = ? AND rule = 'bound'
           AND NOT (turn_id = ? AND step = ?)`,
      )
      .run(threadId, turnId, step);
  }

  /** Deletes the chat's rows of `model`, which the provider refused. Call inside a transaction. */
  refused(threadId: string, model: string): void {
    this.#inheritNone(threadId);
    this.#db
      .prepare("DELETE FROM continuations WHERE thread_id = ? AND model = ?")
      .run(threadId, model);
  }

  /** A fork's requests send none of its chat's continuation data from now on. */
  #inheritNone(threadId: string): void {
    this.#db
      .prepare("UPDATE forks SET inherit = 0 WHERE thread_id = ?")
      .run(threadId);
  }

  // ---- Deleting a member's message ----

  /**
   * Every item that holds the member's message `itemId` of the thread, that message first: the
   * follow-ups it was sent as, and its copy in the chat or the thread's message it copies, with
   * theirs, found by the items' links (`linkOf`). Undefined when the thread has no such message.
   */
  #messageCopies(threadId: string, itemId: string): Copy[] | undefined {
    const first = this.#copy(itemId);
    if (first?.threadId !== threadId || first.item.type !== "userMessage")
      return undefined;
    const found = new Map([[itemId, first]]);
    const queue = [first];
    for (let copy = queue.pop(); copy !== undefined; copy = queue.pop()) {
      const linked = this.#db
        .prepare("SELECT id FROM items WHERE link = ?")
        .all(copy.item.id) as { id: string }[];
      const link = linkOf(copy.item);
      for (const id of [
        ...linked.map((row) => row.id),
        ...(link === null ? [] : [link]),
      ]) {
        const other = found.has(id) ? undefined : this.#copy(id);
        if (other === undefined) continue;
        found.set(id, other);
        queue.push(other);
      }
    }
    return [...found.values()];
  }

  /** A member's message or follow-up by its item's ID, as stored. */
  #copy(itemId: string): Copy | undefined {
    const row = this.#db
      .prepare(
        `SELECT items.thread_id, items.turn_id, items.n, items.start_seq, items.seq, events.type, events.event
         FROM items JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
         WHERE items.id = ? AND items.type IN ('userMessage', 'followUp')`,
      )
      .get(itemId) as
      | (Carrier & {
          thread_id: string;
          turn_id: string;
          n: number;
          start_seq: number;
          seq: number;
        })
      | undefined;
    return row === undefined
      ? undefined
      : {
          threadId: row.thread_id,
          turnId: row.turn_id,
          n: row.n,
          startSeq: row.start_seq,
          seq: row.seq,
          item: carried(row) as Copy["item"],
        };
  }

  /**
   * Deletes the member's message `itemId` of the thread wherever it is (`#messageCopies`), each copy
   * becoming `deleted` (`deletedForm`): every event that carried it is rewritten to hold it so, and
   * `item/updated` tells clients; it leaves both search indexes; the files sent with it and a long
   * one's saved file go (the runner removes their copies in the agent's computer first); a
   * checkpoint that repeats it, the chat's or a thread's copy of it, no longer does; and the
   * continuation data bound to what came before it goes, the thread's after it and that of the
   * threads forked at or after it. A message already deleted stays as it is. What the agent's
   * requests read of it, by reference from the chat's items, is its deleted form from the next
   * request on. Returns each place the message was sent, or undefined when the thread has no such
   * message. Call inside a transaction.
   */
  deleteMessage(threadId: string, itemId: string): MessageRef[] | undefined {
    const all = this.#messageCopies(threadId, itemId);
    if (all === undefined) return undefined;
    const places = all.flatMap(({ threadId, item }) =>
      item.type === "userMessage" ? [{ threadId, itemId: item.id }] : [],
    );
    const copies = all.filter(({ item }) => item.deleted !== true);
    if (copies.length === 0) return places;
    const deletion = ++this.#deletions;
    for (const copy of copies) {
      const gone = deletedForm(copy.item);
      this.#rewriteCarriers(copy, gone);
      this.append(copy.threadId, {
        type: "item/updated",
        turnId: copy.turnId,
        item: gone,
      });
      this.#db
        .prepare("UPDATE items SET deleted = ? WHERE id = ?")
        .run(deletion, copy.item.id);
      this.#db.prepare("DELETE FROM search WHERE rowid = ?").run(copy.n);
      this.#db.prepare("DELETE FROM messages WHERE rowid = ?").run(copy.n);
      this.#db
        .prepare("DELETE FROM reactions WHERE item_id = ?")
        .run(copy.item.id);
      this.#forgetFiles(copy);
      // The thread, and a chat's threads that hold the chat up to their message, by their own copy.
      const holders = `SELECT ?1 UNION ALL SELECT * FROM (${descendants(false)})`;
      this.#db
        .prepare(
          `UPDATE compactions SET compaction = json_remove(compaction, '$.latest', '$.latestId')
           WHERE thread_id IN (${holders}) AND compaction ->> '$.latestId' = ?2`,
        )
        .run(copy.threadId, copy.item.id);
      // The bound data of the calls whose request held it: the thread's after it from a request
      // that started at or before it, its threads' from a request that started in the chat before
      // it, and any whose checkpoint repeated it. A call after a summary past it held none of it.
      this.#db
        .prepare(
          `DELETE FROM continuations WHERE thread_id = ?1 AND rule = 'bound' AND held_from <= ?2
             AND (SELECT n FROM items WHERE id = continuations.item_id) > ?2`,
        )
        .run(copy.threadId, copy.n);
      this.#db
        .prepare(
          `DELETE FROM continuations WHERE rule = 'bound' AND held_from <= ?2 AND thread_id IN (${descendants(true)})`,
        )
        .run(copy.threadId, copy.n);
      this.#db
        .prepare(
          `DELETE FROM continuations WHERE thread_id IN (${holders}) AND rule = 'bound'
             AND held_latest = ?2`,
        )
        .run(copy.threadId, copy.item.id);
    }
    for (const copy of copies) this.#afterDeletion(copy);
    return places;
  }

  /**
   * The files only `copy` referenced go, their bytes and, for the runner to remove once the
   * deletion commits, their folders in the agent's computer (`removals`); a file another message
   * still references stays.
   */
  #forgetFiles(copy: Copy): void {
    this.#db
      .prepare("DELETE FROM attachments WHERE item_id = ?")
      .run(copy.item.id);
    for (const file of [
      ...(copy.item.attachments ?? []),
      ...(copy.item.file === undefined ? [] : [copy.item.file]),
    ]) {
      const referenced = this.#db
        .prepare("SELECT 1 FROM attachments WHERE file_id = ?")
        .get(file.id);
      if (referenced !== undefined) continue;
      const stored = this.fileRecord(file.id);
      this.#db.prepare("DELETE FROM files WHERE id = ?").run(file.id);
      if (
        stored !== undefined &&
        file.path.startsWith("/workspace/attachments/")
      )
        this.#db
          .prepare(
            "INSERT OR IGNORE INTO removals (agent_id, path) VALUES (?, ?)",
          )
          .run(stored.agentId, posix.dirname(file.path));
    }
  }

  /** The agents with copies in their computers still to remove. */
  removalAgents(): string[] {
    const rows = this.#db
      .prepare("SELECT DISTINCT agent_id FROM removals")
      .all() as { agent_id: string }[];
    return rows.map((row) => row.agent_id);
  }

  /** The paths in the agent's computer still to remove, which a deleted message's files left. */
  removals(agentId: string): string[] {
    const rows = this.#db
      .prepare("SELECT path FROM removals WHERE agent_id = ?")
      .all(agentId) as { path: string }[];
    return rows.map((row) => row.path);
  }

  removed(agentId: string, path: string): void {
    this.#db
      .prepare("DELETE FROM removals WHERE agent_id = ? AND path = ?")
      .run(agentId, path);
  }

  /**
   * Rewrites the thread's events that carried `copy`, from its first form to its current one, to
   * carry `gone` instead: its turn's `turn/started` or its item events. Only events that hold its
   * ID as an item's are parsed.
   */
  #rewriteCarriers(copy: Copy, gone: Item): void {
    const rows = this.#db
      .prepare(
        `SELECT seq, event FROM events WHERE thread_id = ? AND seq BETWEEN ? AND ?
           AND type IN ('turn/started', 'item/started', 'item/completed', 'item/updated')
           AND instr(event, ?) > 0`,
      )
      .all(
        copy.threadId,
        copy.startSeq,
        copy.seq,
        `"id":${JSON.stringify(copy.item.id)}`,
      ) as { seq: number; event: string }[];
    for (const row of rows) {
      const event = JSON.parse(row.event) as ThreadEvent;
      if (event.type === "turn/started" && event.turn.items[0]?.id === gone.id)
        event.turn.items[0] = gone;
      else if (
        (event.type === "item/started" ||
          event.type === "item/completed" ||
          event.type === "item/updated") &&
        event.item.id === gone.id
      )
        event.item = gone;
      else continue;
      this.#db
        .prepare("UPDATE events SET event = ? WHERE thread_id = ? AND seq = ?")
        .run(JSON.stringify(event), copy.threadId, row.seq);
    }
  }

  /**
   * The thread once its message `copy` is deleted (`#clearTexts`): its current title `UNTITLED_THREAD`
   * when the message gave it, its current last message the newest of its messages that stay, and
   * its replies one less when the message started a turn; a thread the message started loses
   * the title it gave too. Its `thread/updated` follows when the thread changed.
   */
  #afterDeletion(copy: Copy): void {
    const thread = this.thread(copy.threadId);
    if (thread === undefined || copy.item.type !== "userMessage") return;
    // Another thread whose title the message gave: one it started, or a thread on it whose
    // made title read it as the message replied to.
    const others = this.#db
      .prepare(
        "SELECT DISTINCT thread_id FROM thread_texts WHERE item_id = ? AND thread_id != ?",
      )
      .all(copy.item.id, copy.threadId) as { thread_id: string }[];
    for (const other of others) this.#untitle(other.thread_id, copy.item.id);
    const current = this.#clearTexts(copy.threadId, copy.item.id);
    const newest = current.has("preview")
      ? this.#newestMessage(copy.threadId)
      : undefined;
    const title = current.has("title") ? UNTITLED_THREAD : thread.title;
    const last = newest === undefined ? thread.lastMessage : newest.text;
    const starts =
      this.#db
        .prepare(
          "SELECT 1 FROM events WHERE thread_id = ? AND seq = ? AND type = 'turn/started'",
        )
        .get(copy.threadId, copy.startSeq) !== undefined;
    const replies = countsAsReply(copy.item, starts)
      ? Math.max(0, thread.replies - 1)
      : thread.replies;
    const { repliers } = this.#db
      .prepare(`SELECT ${repliersOf("?")} AS repliers`)
      .get(copy.threadId, copy.threadId) as { repliers: string };
    const who: Thread["repliers"] = JSON.parse(repliers);
    if (
      title === thread.title &&
      last === thread.lastMessage &&
      replies === thread.replies &&
      who.join() === thread.repliers.join()
    )
      return;
    if (newest?.itemId !== undefined)
      this.textsFrom({ preview: newest.itemId });
    this.append(copy.threadId, {
      type: "thread/updated",
      thread: { ...thread, title, lastMessage: last, replies, repliers: who },
    });
  }

  /**
   * A thread whose title the member's message of another thread gave, once that message is
   * deleted: a thread it started, or one on it whose made title read it. The title goes,
   * as a thread's first message's does.
   */
  #untitle(threadId: string, itemId: string): void {
    const thread = this.thread(threadId);
    if (
      thread === undefined ||
      !this.#clearTexts(threadId, itemId).has("title")
    )
      return;
    this.append(threadId, {
      type: "thread/updated",
      thread: { ...thread, title: UNTITLED_THREAD },
    });
  }

  /**
   * Every `thread/updated` of the thread that held a title or last message the message `itemId`
   * gave (`thread_texts`) holds `UNTITLED_THREAD` or none instead, a rename's kept. Returns which
   * of the two the thread holds from it now.
   */
  #clearTexts(threadId: string, itemId: string): Set<"title" | "preview"> {
    const spans = this.#db
      .prepare(
        `SELECT kind, from_seq, (SELECT min(next.from_seq) FROM thread_texts AS next
           WHERE next.thread_id = texts.thread_id AND next.kind = texts.kind
             AND next.from_seq > texts.from_seq) AS to_seq
         FROM thread_texts AS texts WHERE item_id = ? AND thread_id = ?`,
      )
      .all(itemId, threadId) as {
      kind: "title" | "preview";
      from_seq: number;
      to_seq: number | null;
    }[];
    const current = new Set<"title" | "preview">();
    for (const span of spans) {
      const [path, value] =
        span.kind === "title"
          ? ["$.thread.title", UNTITLED_THREAD]
          : ["$.thread.lastMessage", null];
      this.#db
        .prepare(
          `UPDATE events SET event = json_set(event, ?, ?) WHERE thread_id = ?
             AND type = 'thread/updated' AND seq >= ? AND (? IS NULL OR seq < ?)`,
        )
        .run(path, value, threadId, span.from_seq, span.to_seq, span.to_seq);
      if (span.to_seq === null) current.add(span.kind);
    }
    return current;
  }

  /**
   * The thread's `lastMessage` from the newest of its messages with text that stays, and that
   * message's item.
   */
  #newestMessage(threadId: string): {
    text: Thread["lastMessage"];
    itemId?: string;
  } {
    const rows = this.#db
      .prepare(
        `SELECT items.id, events.type, events.event FROM items INDEXED BY items_shown
           JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
         WHERE items.thread_id = ?
           AND items.type IN ('userMessage', 'agentMessage', 'toolCall') AND items.deleted = 0
           AND items.type != 'toolCall'
         ORDER BY items.n DESC`,
      )
      .iterate(threadId) as Iterable<Carrier & { id: string }>;
    for (const row of rows) {
      const item = carried(row);
      if (item.type === "userMessage" && item.text !== "")
        return { text: lastMessage("member", item.text), itemId: row.id };
      if (item.type === "agentMessage" && item.text !== "")
        return { text: lastMessage("agent", item.text) };
    }
    return { text: null };
  }

  /**
   * Says which items the thread's next `thread/updated` takes its title or a new last message from,
   * so deleting one of them reaches it; one that changes either without being told comes from
   * none. A `title` given sets the title anew, so it comes from those items (none for the member's
   * rename) even when its words stay the same. Call inside the transaction, before that append.
   */
  textsFrom(texts: Texts): void {
    this.#texts = texts;
  }

  /** Whether each of the items is still stored and none is a member's message they deleted. */
  standing(itemIds: string[]): boolean {
    const found = this.#db.prepare(
      "SELECT 1 FROM items WHERE id = ? AND deleted = 0",
    );
    return itemIds.every((itemId) => found.get(itemId) !== undefined);
  }

  // ---- Threads on messages ----

  /** The thread's fork, when it hangs on a message of its agent's chat. */
  fork(threadId: string): Fork | undefined {
    const row = this.#db
      .prepare(
        `SELECT forks.chat_id, forks.item_id, items.turn_id, items.n, forks.inherit,
           fork_unfinished.turn_id AS unfinished
         FROM forks JOIN items ON items.id = forks.item_id
           LEFT JOIN fork_unfinished ON fork_unfinished.thread_id = forks.thread_id
         WHERE forks.thread_id = ?`,
      )
      .get(threadId) as
      | {
          chat_id: string;
          item_id: string;
          turn_id: string;
          n: number;
          inherit: number;
          unfinished: string | null;
        }
      | undefined;
    return row === undefined
      ? undefined
      : {
          chatId: row.chat_id,
          itemId: row.item_id,
          turnId: row.turn_id,
          n: row.n,
          inherit: row.inherit === 1,
          unfinished: row.unfinished,
        };
  }

  /**
   * A page of the threads on the chat's messages, most recent activity first, ties by ID, the
   * first `limit` after `after` (the last of the page before), from one range of
   * `threads_on_chat` read in order (`pageAfter`), so a later page reads no more than the
   * first.
   */
  threadsOnChat(
    chatId: string,
    after: Cursor,
    limit: number,
    failed = false,
  ): Thread[] {
    const onChat = failed
      ? `SELECT thread, thread ->> '$.lastActivityAt' AS at, id
      FROM threads INDEXED BY threads_failed
      WHERE thread ->> '$.ownerChatId' IS NOT NULL AND thread ->> '$.failed'
        AND thread ->> '$.routineId' IS NULL
        AND NOT (thread ->> '$.archived') AND thread ->> '$.ownerChatId' = $chat`
      : `SELECT thread, thread ->> '$.lastActivityAt' AS at, id
      FROM threads INDEXED BY threads_on_chat
      WHERE thread ->> '$.ownerChatId' IS NOT NULL AND thread ->> '$.ownerChatId' = $chat`;
    const rows = this.#db.prepare(pageAfter(onChat, after)).all({
      chat: chatId,
      limit,
      ...(after !== null && { at: after.at, id: after.id }),
    }) as { thread: string }[];
    return rows.map((row) => JSON.parse(row.thread));
  }

  /**
   * The threads on the messages `itemIds` and the threads `threadIds`, which messages a thread
   * sent to its chat name: what a page of a chat's turns shows of its threads. Indexed reads.
   */
  threadsOnMessages(itemIds: string[], threadIds: string[]): Thread[] {
    if (itemIds.length === 0 && threadIds.length === 0) return [];
    const rows = this.#db
      .prepare(
        `SELECT thread FROM json_each(?1) AS messages CROSS JOIN threads
         WHERE threads.id IN (
           SELECT id FROM threads INDEXED BY threads_by_message
           WHERE thread ->> '$.parent' IS NOT NULL AND thread ->> '$.parent.itemId' = messages.value
           ORDER BY thread ->> '$.lastActivityAt' DESC, id LIMIT ${MAX_THREAD_LINKS})
         UNION
         SELECT thread FROM threads WHERE id IN (SELECT value FROM json_each(?2))`,
      )
      .all(JSON.stringify(itemIds), JSON.stringify(threadIds)) as {
      thread: string;
    }[];
    return rows.map((row) => JSON.parse(row.thread));
  }

  /** The thread's files become the agent's again, as uploads no message holds. */
  releaseFiles(threadId: string): void {
    this.#db
      .prepare("UPDATE files SET thread_id = NULL WHERE thread_id = ?")
      .run(threadId);
  }

  /**
   * An item of the chat of a type a thread can hang on (`THREAD_PARENT_TYPES`):
   * its turn and item, and whether it is still open (a reply still streaming); undefined when the
   * chat has no such item with that ID.
   */
  message(
    chatId: string,
    itemId: string,
  ): { turnId: string; item: Item; open: boolean } | undefined {
    const [found] = this.#read(
      `items.id = ? AND items.thread_id = ? AND items.type IN (${PARENT_TYPES})`,
      itemId,
      chatId,
    );
    return (
      found && {
        turnId: found.turnId,
        item: found.item,
        open: this.#open.get(found.turnId)?.has(itemId) === true,
      }
    );
  }

  /**
   * Makes `threadId` a fork of the chat at its message `itemId`. The thread starts from the request
   * that carried the message, by reference: the prefix that request had (`SENT_BEFORE`) and the
   * skills and documents used are copied, and so is the compaction it was built from, its checkpoint
   * and what was live then with it. A branch from a routine replaces its instructions with
   * a history label, so it cannot reuse continuation data bound to the original request.
   * `unfinishedTurn`, the chat's turn running as a thread is started with its own message, is
   * left out of every read, and the prefix and compaction are those stored before it began. Call
   * inside a transaction.
   */
  saveFork(
    threadId: string,
    chatId: string,
    itemId: string,
    unfinishedTurn: string | null = null,
  ): void {
    // Stamp the split once. Even when the next reply has yet to arrive, later pointer passes
    // and prefix changes in the source stay out of this branch.
    const { through } = this.#db
      .prepare(
        `SELECT coalesce(min((SELECT seq FROM sqlite_sequence WHERE name = 'items'),
           coalesce((SELECT min(n) FROM items WHERE turn_id = $unfinished), (${SENT_BEFORE})) - 1), 0) AS through`,
      )
      .get({
        thread: threadId,
        chat: chatId,
        item: itemId,
        unfinished: unfinishedTurn,
      }) as { through: number };
    this.#db
      .prepare(
        `INSERT INTO forks (thread_id, chat_id, item_id, through_item, inherit)
         VALUES (?1, ?2, ?3, ?4, (SELECT thread ->> '$.routineId' FROM threads WHERE id = ?2) IS NULL)`,
      )
      .run(threadId, chatId, itemId, through);
    if (unfinishedTurn !== null)
      this.#db
        .prepare(
          "INSERT INTO fork_unfinished (thread_id, turn_id) VALUES (?, ?)",
        )
        .run(threadId, unfinishedTurn);
    const values = { thread: threadId, chat: chatId, through };
    this.#db
      .prepare(
        `INSERT INTO prefixes (thread_id, instructions, used, model)
         SELECT $thread, coalesce(revision ->> 0, instructions), used,
           iif(revision IS NULL, model, revision ->> 1)
         FROM prefixes, (SELECT (SELECT json_array(instructions, model) FROM prefix_revisions
             WHERE thread_id = $chat AND n <= $through
             ORDER BY n DESC, rowid DESC LIMIT 1) AS revision)
         WHERE thread_id = $chat`,
      )
      .run(values);
    // Inherit the connector fingerprint and learning revision from the same prefix.
    this.#db
      .prepare(
        `INSERT INTO prefix_connectors (thread_id, n, fingerprint, learning_revision)
         SELECT $thread, -1, fingerprint, learning_revision FROM prefix_connectors
         WHERE thread_id = $chat AND n <= $through
         ORDER BY n DESC, rowid DESC LIMIT 1`,
      )
      .run(values);
    const row = this.#db
      .prepare(
        `SELECT compaction FROM compactions WHERE thread_id = $chat AND n <= $through
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get({ chat: chatId, through }) as { compaction: string } | undefined;
    if (row !== undefined)
      this.saveCompaction(threadId, JSON.parse(row.compaction));
  }

  /** Check only current selections. One index probe per kind stops at the first match. */
  retiringModels(modelIds: string[]) {
    const uses = this.#db.prepare(`
      SELECT EXISTS (SELECT 1 FROM threads WHERE thread ->> '$.modelId' = $id
        AND thread ->> '$.ownerChatId' IS NOT NULL AND NOT (thread ->> '$.archived')) AS inThread,
        EXISTS (SELECT 1 FROM routines WHERE routine ->> '$.selection.modelId' = $id
          AND archived = 0) AS inRoutine`);
    const threads: string[] = [];
    const routines: string[] = [];
    for (const id of modelIds) {
      const row = uses.get({ id });
      if (row?.inThread) threads.push(id);
      if (row?.inRoutine) routines.push(id);
    }
    return { threads, routines };
  }

  /** The workspace's aliases, bounded by MAX_MODEL_ALIASES. */
  modelAliases(): ModelAlias[] {
    const rows = this.#db
      .prepare(
        "SELECT alias FROM model_aliases ORDER BY alias ->> '$.name' COLLATE NOCASE",
      )
      .all() as { alias: string }[];
    return rows.map(({ alias }) => JSON.parse(alias));
  }

  modelAlias(id: string): ModelAlias | undefined {
    const row = this.#db
      .prepare("SELECT alias FROM model_aliases WHERE id = ?")
      .get(id) as { alias: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.alias);
  }

  saveModelAlias(
    alias: ModelAlias,
    upgrade?: Omit<AliasUpgrade, "alias">,
  ): void {
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO model_aliases (id, alias, upgrade) VALUES (?, ?, ?)",
      )
      .run(
        alias.id,
        JSON.stringify(alias),
        upgrade ? JSON.stringify(upgrade) : null,
      );
  }

  /** One upgrade at a time. The allowance survives even if the host restarts without the model. */
  pendingAliasUpgrade(): AliasUpgrade | undefined {
    const row = this.#db
      .prepare(
        "SELECT alias, upgrade FROM model_aliases WHERE upgrade IS NOT NULL",
      )
      .get() as { alias: string; upgrade: string } | undefined;
    if (row)
      return { alias: JSON.parse(row.alias), ...JSON.parse(row.upgrade) };
  }

  stageAliasPage(choices: AliasMove[]): void {
    this.#db
      .prepare("INSERT INTO alias_upgrade_pages (choices) VALUES (?)")
      .run(JSON.stringify(choices));
  }

  hasAliasPages(): boolean {
    return !!this.#db
      .prepare("SELECT 1 FROM alias_upgrade_pages LIMIT 1")
      .get();
  }

  /** Remove a page in the same transaction that applies it, so a restart never replays it. */
  takeAliasPage(): AliasMove[] | undefined {
    const row = this.#db
      .prepare(
        "DELETE FROM alias_upgrade_pages WHERE n = (SELECT min(n) FROM alias_upgrade_pages) RETURNING choices",
      )
      .get() as { choices: string } | undefined;
    if (row) return JSON.parse(row.choices);
  }

  /**
   * During verification a change behind the cursor would escape the digest. Watch the inputs
   * only while yielding between pages, so ordinary messages pay nothing for alias upgrades.
   * Remember owners as we go so a rename never has to scan an agent's threads. Only an
   * unassigned routine inherits its agent's alias.
   */
  watchAlias(id: string, allowance: number) {
    const threadAlias =
      "(SELECT thread ->> '$.aliasId' FROM threads WHERE id = NEW.thread_id)";
    const followUpStatus = (row: "OLD" | "NEW") =>
      `(SELECT event ->> '$.item.status' FROM events WHERE thread_id = ${row}.thread_id AND seq = ${row}.seq)`;
    const routineAlias = (row: "OLD" | "NEW") =>
      `CASE WHEN ${row}.routine ->> '$.selection' IS NULL
         THEN (SELECT agent ->> '$.aliasId' FROM agents WHERE id = ${row}.agent_id)
         ELSE ${row}.routine ->> '$.selection.aliasId' END`;
    this.#db.exec(`
      CREATE TEMP TABLE reviewing (id TEXT PRIMARY KEY, allowance INTEGER);
      CREATE TEMP TABLE review_owners (id TEXT PRIMARY KEY);
      CREATE TEMP TRIGGER review_added AFTER INSERT ON threads BEGIN
        DELETE FROM reviewing WHERE id = NEW.thread ->> '$.aliasId';
      END;
      CREATE TEMP TRIGGER review_thread AFTER UPDATE OF thread ON threads
        WHEN OLD.thread ->> '$.aliasId' IS NOT NEW.thread ->> '$.aliasId'
          OR OLD.thread ->> '$.archived' IS NOT NEW.thread ->> '$.archived'
          OR (NEW.thread ->> '$.ownerChatId' IS NOT NULL
              AND OLD.thread ->> '$.title' IS NOT NEW.thread ->> '$.title')
      BEGIN
        DELETE FROM reviewing WHERE id IN (OLD.thread ->> '$.aliasId', NEW.thread ->> '$.aliasId');
      END;
      CREATE TEMP TRIGGER review_removed AFTER DELETE ON threads BEGIN
        DELETE FROM reviewing WHERE id = OLD.thread ->> '$.aliasId';
      END;
      CREATE TEMP TRIGGER review_queued AFTER INSERT ON items
        WHEN NEW.type = 'followUp' AND NEW.live AND ${followUpStatus("NEW")} = 'waiting'
      BEGIN
        DELETE FROM reviewing WHERE id = ${threadAlias};
      END;
      -- A live follow-up is waiting or returned. Deletion rewrites the old event as withdrawn.
      CREATE TEMP TRIGGER review_settled AFTER UPDATE OF seq ON items
        WHEN OLD.type = 'followUp' AND OLD.live
          AND ${followUpStatus("OLD")} != 'returned' AND ${followUpStatus("NEW")} != 'waiting'
      BEGIN
        DELETE FROM reviewing WHERE id = ${threadAlias};
      END;
      CREATE TEMP TRIGGER review_answer AFTER INSERT ON deliveries WHEN NEW.words BEGIN
        DELETE FROM reviewing WHERE NEW.answer_size > allowance AND id = ${threadAlias};
      END;
      CREATE TEMP TRIGGER review_sent AFTER UPDATE OF sent ON deliveries WHEN NEW.words BEGIN
        DELETE FROM reviewing WHERE NEW.answer_size > allowance AND id = ${threadAlias};
      END;
      CREATE TEMP TRIGGER review_owner AFTER UPDATE ON agents
        WHEN OLD.agent ->> '$.name' != NEW.agent ->> '$.name'
          OR OLD.agent ->> '$.archived' != NEW.agent ->> '$.archived'
        BEGIN DELETE FROM reviewing WHERE EXISTS (SELECT 1 FROM review_owners WHERE id = NEW.id); END;
      CREATE TEMP TRIGGER review_saved AFTER INSERT ON routines BEGIN
        DELETE FROM reviewing WHERE id = ${routineAlias("NEW")};
      END;
      CREATE TEMP TRIGGER review_routine AFTER UPDATE OF routine ON routines
        WHEN OLD.routine ->> '$.name' IS NOT NEW.routine ->> '$.name'
          OR OLD.routine -> '$.selection' IS NOT NEW.routine -> '$.selection'
      BEGIN
        DELETE FROM reviewing WHERE id IN (${routineAlias("OLD")}, ${routineAlias("NEW")});
      END;
      CREATE TEMP TRIGGER review_deleted AFTER DELETE ON routines BEGIN
        DELETE FROM reviewing WHERE id = ${routineAlias("OLD")};
      END;
    `);
    this.#db.prepare("INSERT INTO reviewing VALUES (?, ?)").run(id, allowance);
    const owner = this.#db.prepare(
      "INSERT OR IGNORE INTO review_owners VALUES (?)",
    );
    return {
      watchOwners: (items: AliasImpact[]) => {
        for (const { agentId } of items) owner.run(agentId);
      },
      changed: () => !this.#db.prepare("SELECT 1 FROM reviewing").get(),
      close: () =>
        this.#db.exec(`
        DROP TRIGGER review_added;
        DROP TRIGGER review_thread;
        DROP TRIGGER review_removed;
        DROP TRIGGER review_queued;
        DROP TRIGGER review_settled;
        DROP TRIGGER review_answer;
        DROP TRIGGER review_sent;
        DROP TRIGGER review_owner;
        DROP TRIGGER review_saved;
        DROP TRIGGER review_routine;
        DROP TRIGGER review_deleted;
        DROP TABLE review_owners;
        DROP TABLE reviewing;
      `),
    };
  }

  /** Only current choices keep an alias in use. A historical turn keeps its resolved selection. */
  modelAliasInUse(id: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 WHERE EXISTS (SELECT 1 FROM routines WHERE routine ->> '$.selection.aliasId' = $id)
         OR EXISTS (SELECT 1 FROM threads WHERE thread ->> '$.aliasId' = $id)`,
        )
        .get({ id }) !== undefined
    );
  }

  deleteModelAlias(id: string): void {
    this.#db.prepare("DELETE FROM model_aliases WHERE id = ?").run(id);
  }

  /** One indexed page of current assignments. Each main chat represents its agent as well. */
  aliasUses(
    aliasId: string,
    source: "thread" | "routine",
    first: string,
    limit: number,
  ) {
    return this.#db
      .prepare(
        source === "thread"
          ? `SELECT threads.id, thread ->> '$.title' AS name, agents.id AS agentId,
                  agent ->> '$.name' AS agentName, thread ->> '$.archived' AS archived,
                  threads.id = (agent ->> '$.chatId') AS main
           FROM threads JOIN agents ON agents.id = (thread ->> '$.agentId')
           WHERE thread ->> '$.aliasId' = ? AND threads.id >= ?
           ORDER BY threads.id LIMIT ?`
          : `SELECT routines.id, routine ->> '$.name' AS name, agents.id AS agentId,
                  agent ->> '$.name' AS agentName, agent ->> '$.archived' AS archived, 0 AS main
           FROM routines JOIN agents ON agents.id = routines.agent_id
           WHERE routine ->> '$.selection.aliasId' = ? AND routines.id >= ?
           ORDER BY routines.id LIMIT ?`,
      )
      .all(aliasId, first, limit) as {
      id: string;
      name: string;
      agentId: string;
      agentName: string;
      archived: number;
      main: number;
    }[];
  }

  /** An agent has at most MAX_ROUTINES. Preview only their names, without instructions or runs. */
  inheritedRoutines(agentId: string) {
    return this.#db
      .prepare(`SELECT id, routine ->> '$.name' AS name FROM routines
                WHERE agent_id = ? AND routine ->> '$.selection' IS NULL ORDER BY id`)
      .all(agentId) as { id: string; name: string }[];
  }

  // ---- Models switched on or off ----

  /** The models the member switched on (true) or off (false), by ID; others are as they start. */
  shownModels(): Map<string, boolean> {
    const rows = this.#db
      .prepare("SELECT model_id, shown FROM shown_models")
      .all() as { model_id: string; shown: number }[];
    return new Map(rows.map((row) => [row.model_id, row.shown === 1]));
  }

  /** Whether the member switched the model on (true) or off (false); undefined if neither. */
  shownModel(modelId: string): boolean | undefined {
    const row = this.#db
      .prepare("SELECT shown FROM shown_models WHERE model_id = ?")
      .get(modelId) as { shown: number } | undefined;
    return row === undefined ? undefined : row.shown === 1;
  }

  saveShownModels(modelIds: string[], shown: boolean): void {
    const save = this.#db.prepare(
      "INSERT OR REPLACE INTO shown_models (model_id, shown) VALUES (?, ?)",
    );
    this.transaction(() => {
      for (const modelId of modelIds) save.run(modelId, shown ? 1 : 0);
    });
  }

  // ---- Routines ----

  /** The agent's routines, oldest first, each with its next time and its newest run. */
  routines(agentId: string): Routine[] {
    const rows = this.#db
      .prepare(
        "SELECT routine, next_at FROM routines WHERE agent_id = ? ORDER BY rowid",
      )
      .all(agentId) as RoutineRow[];
    return rows.map((row) => this.#routineOf(row));
  }

  routine(id: string): Routine | undefined {
    const row = this.#db
      .prepare("SELECT routine, next_at FROM routines WHERE id = ?")
      .get(id) as RoutineRow | undefined;
    return row === undefined ? undefined : this.#routineOf(row);
  }

  /**
   * The routine with its next scheduled time (`nextRunAt`): only what the member or the agent set
   * (`storedOf`). Its newest run is kept apart, and what is worked out when it is read, such as
   * `capped` or `waiting`, is never stored, so it cannot outlive what it was worked out from.
   */
  saveRoutine(routine: Routine): void {
    const { nextRunAt } = routine;
    const kept = storedOf(routine);
    this.#db
      .prepare(
        `INSERT INTO routines (id, agent_id, routine, next_at, archived)
         VALUES (?1, ?2, ?3, ?4, coalesce((SELECT agent ->> '$.archived' FROM agents WHERE id = ?2), 0))
         ON CONFLICT (id) DO UPDATE SET routine = excluded.routine, next_at = excluded.next_at`,
      )
      .run(routine.id, routine.agentId, JSON.stringify(kept), nextRunAt);
  }

  /** Deletes the routine with its run history. */
  deleteRoutine(id: string): void {
    this.#db.prepare("DELETE FROM routine_runs WHERE routine_id = ?").run(id);
    this.#db.prepare("DELETE FROM routine_state WHERE routine_id = ?").run(id);
    this.#db.prepare("DELETE FROM routines WHERE id = ?").run(id);
  }

  /**
   * The routines due by `now`, soonest first, at most `limit`, but those `held`; an archived agent's
   * are not in the index `routines_due`, and are due again once it is restored.
   */
  dueRoutines(now: number, limit: number, held: string[]): Routine[] {
    const rows = this.#db
      .prepare(
        `SELECT routine, next_at FROM routines
         WHERE next_at IS NOT NULL AND next_at <= ?
           AND archived = 0 AND id NOT IN (SELECT value FROM json_each(?))
         ORDER BY next_at LIMIT ?`,
      )
      .all(now, JSON.stringify(held), limit) as RoutineRow[];
    return rows.map((row) => this.#routineOf(row));
  }

  /** Makes active agents' scheduled routines due at `now` for `Routines.dueNow`. */
  dueNow(now: number): void {
    this.#db
      .prepare(
        "UPDATE routines SET next_at = ? WHERE next_at IS NOT NULL AND archived = 0",
      )
      .run(now);
  }

  /**
   * The soonest next time of any routine but those `held`, one step into `routines_due`, which
   * leaves out an archived agent's.
   */
  nextDue(held: string[] = []): number | undefined {
    const row = this.#db
      .prepare(
        `SELECT next_at FROM routines WHERE next_at IS NOT NULL AND archived = 0
           AND id NOT IN (SELECT value FROM json_each(?))
         ORDER BY next_at LIMIT 1`,
      )
      .get(JSON.stringify(held)) as { next_at: number } | undefined;
    return row?.next_at;
  }

  /**
   * Saves a run, new or changed, a new one with the first turn it starts with. A new one drops the
   * routine's oldest ended runs past `MAX_ROUTINE_RUNS` lines, never a running one, so a history
   * never grows; a line saved again after its drop comes back as the newest. A run that comes to
   * fail, unless the member stopped it, is a failure for the routine's owner: one Activity row
   * with the number of consecutive failures. Dropping a history line leaves the thread intact.
   */
  saveRun(run: RoutineRun, turnId?: string): void {
    const before = this.#db
      .prepare("SELECT status FROM routine_runs WHERE id = ?")
      .get(run.id) as { status: string } | undefined;
    const changed = this.#db
      .prepare(
        "UPDATE routine_runs SET thread_id = ?, status = ?, run = ? WHERE id = ?",
      )
      .run(run.threadId, run.status, JSON.stringify(run), run.id);
    if (changed.changes === 0) this.#insertRun(run, turnId);
    if (
      run.status === "failed" &&
      before?.status !== "failed" &&
      run.end !== "stopped"
    )
      this.#noteRunFailure(run);
  }

  /**
   * The Activity row of the run `run` that failed or could not start, in its thread or its chat:
   * its result, which says why, else why its end stopped it and what to do (`RUN_ENDS`).
   */
  #noteRunFailure(run: RoutineRun): void {
    const row = this.#db
      .prepare(
        `SELECT n, routine ->> '$.name' AS name, agent ->> '$.chatId' AS chatId
         FROM routine_runs JOIN routines ON routines.id = routine_runs.routine_id
         JOIN agents ON agents.id = routines.agent_id WHERE routine_runs.id = ?`,
      )
      .get(run.id) as { n: number; name: string; chatId: string } | undefined;
    if (!row) return;
    const inRow = Math.max(this.failuresInRow(run.routineId), 1);
    this.#addActivity(
      run.threadId ?? row.chatId,
      {
        kind: "run",
        text: run.result ?? RUN_ENDS[run.end ?? "noReply"],
        status: null,
        turnId: null,
        itemId: null,
        routine: { id: run.routineId, name: row.name, inRow },
      },
      inRow >= PAUSE_AFTER_FAILURES ? row.n : undefined,
    );
  }

  #insertRun(run: RoutineRun, turnId: string | undefined): void {
    this.#db
      .prepare(
        "INSERT INTO routine_runs (id, routine_id, thread_id, turn_id, status, run) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        run.id,
        run.routineId,
        run.threadId,
        turnId ?? null,
        run.status,
        JSON.stringify(run),
      );
    // The oldest ended lines go; a running run's stays, for its end, and takes one of the slots.
    this.#db
      .prepare(
        `DELETE FROM routine_runs WHERE routine_id = ?1 AND status != 'running' AND n <= (
           SELECT n FROM routine_runs WHERE routine_id = ?1 AND status != 'running'
           ORDER BY n DESC LIMIT 1 OFFSET ?2 - (SELECT count(*) FROM routine_runs
             WHERE routine_id = ?1 AND status = 'running'))
`,
      )
      .run(run.routineId, MAX_ROUTINE_RUNS);
  }

  /**
   * Reset chat keeps the run history, but the new chat has no quotes. A quote can outlive
   * its routine's thread, and the last result shown can outlive its line in the history.
   */
  clearRoutineQuotes(agentId: string): void {
    this.#db
      .prepare(
        `UPDATE routine_runs SET run = json_set(run, '$.message', NULL)
         WHERE routine_id IN (SELECT id FROM routines WHERE agent_id = ?)
           AND run ->> '$.message' IS NOT NULL`,
      )
      .run(agentId);
    this.#db
      .prepare(
        "DELETE FROM routine_state WHERE routine_id IN (SELECT id FROM routines WHERE agent_id = ?)",
      )
      .run(agentId);
  }

  /**
   * The last result shown in the chat. Version 62 kept its time and text alone, even after the
   * run left the history.
   */
  lastShown(
    routineId: string,
  ): (Pick<RoutineRun, "at" | "result"> & Partial<RoutineRun>) | undefined {
    const row = this.#db
      .prepare("SELECT shown FROM routine_state WHERE routine_id = ?")
      .get(routineId) as { shown: string | null } | undefined;
    return row?.shown == null ? undefined : JSON.parse(row.shown);
  }

  /** The routine's run `run` shows in its chat as it now stands. */
  saveShown(routineId: string, run: RoutineRun): void {
    this.#db
      .prepare(
        `INSERT INTO routine_state (routine_id, shown) VALUES (?, ?)
         ON CONFLICT (routine_id) DO UPDATE SET shown = excluded.shown`,
      )
      .run(routineId, JSON.stringify(run));
  }

  /**
   * A card in any of the routine's threads holds its runs, including one left in a thread of a
   * single run before the upgrade. The partial index skips every thread with no open card.
   */
  routineWaiting(routineId: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM threads INDEXED BY threads_waiting_routine
           WHERE thread ->> '$.routineId' = ? AND thread ->> '$.openCards' > 0 LIMIT 1`,
        )
        .get(routineId) !== undefined
    );
  }

  /**
   * A page of the routine's runs, the one that ended last first: by `until`, for a line that stands
   * for several missed times, else `at`, so such a line comes after a run that started within its
   * span; at most `limit` after the run `before`, from the start without it, and whether more
   * follow. It sorts the routine's lines, at most `MAX_ROUTINE_RUNS`, so a page costs the same
   * however many pages came before.
   */
  runs(
    routineId: string,
    limit: number,
    before?: string,
  ): { runs: RoutineRun[]; more: boolean } {
    const rows = this.#db
      .prepare(
        `WITH lines AS (SELECT run, n, coalesce(run ->> '$.until', run ->> '$.at') AS ended
           FROM routine_runs WHERE routine_id = ?1)
         SELECT run FROM lines
         WHERE ?2 IS NULL OR (ended, n) < (SELECT ended, n FROM lines
           WHERE run ->> '$.id' = ?2)
         ORDER BY ended DESC, n DESC LIMIT ?3`,
      )
      .all(routineId, before ?? null, limit + 1) as { run: string }[];
    return {
      runs: rows.slice(0, limit).map((row) => JSON.parse(row.run)),
      more: rows.length > limit,
    };
  }

  /**
   * How many of the routine's scheduled runs failed in a row since one last completed, by the
   * history's order (`runs`), one line per run, a run the member stopped counting
   * for nothing, as it is no failure of the routine's: what its Routines tab shows. It reads the routine's at most `MAX_ROUTINE_RUNS` lines.
   */
  failuresInRow(routineId: string): number {
    return this.#failureStreak(routineId).count;
  }

  #failureStreak(routineId: string): FailureStreak {
    return this.#db
      .prepare(
        `SELECT count(*) AS count, min(n) AS first FROM routine_runs WHERE routine_id = ?1
           AND status = 'failed' AND run ->> '$.manual' IS NULL
           AND coalesce(run ->> '$.end', '') != 'stopped'
           AND n > coalesce((SELECT max(n) FROM routine_runs
             WHERE routine_id = ?1 AND status = 'completed'), 0)`,
      )
      .get(routineId) as FailureStreak;
  }

  /** The routine's run that ended last, completed or failed, by the history's order (`runs`). */
  lastEnded(routineId: string): RoutineRun | undefined {
    const row = this.#db
      .prepare(
        `SELECT run FROM routine_runs WHERE routine_id = ? AND status IN ('completed', 'failed')
         ORDER BY coalesce(run ->> '$.until', run ->> '$.at') DESC, n DESC LIMIT 1`,
      )
      .get(routineId) as { run: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.run);
  }

  /** The run whose turn is `turnId`, while its history keeps it. */
  runOfTurn(turnId: string): RoutineRun | undefined {
    const row = this.#db
      .prepare(
        "SELECT run FROM routine_runs INDEXED BY routine_runs_by_turn WHERE turn_id = ?",
      )
      .get(turnId) as { run: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.run);
  }

  /** Whether a run of the routine is running: one at a time. */
  routineRunning(routineId: string): boolean {
    return (
      this.#db
        .prepare(
          "SELECT 1 FROM routine_runs WHERE routine_id = ? AND status = 'running'",
        )
        .get(routineId) !== undefined
    );
  }

  /**
   * Every active run, with its turn and when that turn started, which a restart
   * settles and the run's hour counts from (`routine_runs_running`).
   */
  runningRuns(): {
    run: RoutineRun;
    turnId: string | null;
    startedAt: number | null;
  }[] {
    const rows = this.#db
      .prepare(
        `SELECT run, turn_id, turns.turn ->> '$.startedAt' AS started_at FROM routine_runs
         LEFT JOIN turns ON turns.id = turn_id WHERE status = 'running'`,
      )
      .all() as {
      run: string;
      turn_id: string | null;
      started_at: number | null;
    }[];
    return rows.map((row) => ({
      run: JSON.parse(row.run),
      turnId: row.turn_id,
      startedAt: row.started_at,
    }));
  }

  /** Keeps the notice a run's turn starts with, for as long as its thread is kept. */
  saveRunNotice(turnId: string, notice: string): void {
    this.#db
      .prepare("INSERT INTO run_turns (turn_id, notice) VALUES (?, ?)")
      .run(turnId, notice);
  }

  /** The notice of a run's turn; undefined for any other turn. */
  runNotice(turnId: string): string | undefined {
    const row = this.#db
      .prepare("SELECT notice FROM run_turns WHERE turn_id = ?")
      .get(turnId) as { notice: string } | undefined;
    return row?.notice;
  }

  /** A routine's run by its ID, while the history keeps it. */
  runById(runId: string): RoutineRun | undefined {
    const row = this.#db
      .prepare("SELECT run FROM routine_runs WHERE id = ?")
      .get(runId) as { run: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.run);
  }

  /** The item the chat's last message, its sidebar preview, comes from now. */
  previewSource(chatId: string): string | undefined {
    const row = this.#db
      .prepare(
        `SELECT item_id FROM thread_texts WHERE thread_id = ? AND kind = 'preview'
         ORDER BY from_seq DESC LIMIT 1`,
      )
      .get(chatId) as { item_id: string | null } | undefined;
    return row?.item_id ?? undefined;
  }

  /**
   * Counts a run's start at `at` for the hourly caps, and forgets the starts at or before `expired`,
   * which no cap counts any more.
   */
  recordStart(routineId: string, at: number, expired: number): void {
    this.#db.prepare("DELETE FROM routine_starts WHERE at <= ?").run(expired);
    this.#db
      .prepare("INSERT INTO routine_starts (routine_id, at) VALUES (?, ?)")
      .run(routineId, at);
  }

  /** How many runs of the routine, or of all with null, started after `since`, counted up to `limit`. */
  startsSince(routineId: string | null, since: number, limit: number): number {
    const row = this.#db
      .prepare(
        routineId === null
          ? "SELECT count(*) AS count FROM (SELECT 1 FROM routine_starts WHERE at > ?1 LIMIT ?2)"
          : "SELECT count(*) AS count FROM (SELECT 1 FROM routine_starts WHERE routine_id = ?3 AND at > ?1 LIMIT ?2)",
      )
      .get(since, limit, ...(routineId === null ? [] : [routineId])) as {
      count: number;
    };
    return row.count;
  }

  #routineOf({ routine, next_at }: RoutineRow): Routine {
    const kept = JSON.parse(routine) as StoredRoutine;
    const last = this.#db
      .prepare(
        `SELECT run FROM routine_runs WHERE routine_id = ?
         ORDER BY coalesce(run ->> '$.until', run ->> '$.at') DESC, n DESC LIMIT 1`,
      )
      .get(kept.id) as { run: string } | undefined;
    // A routine's own thread is newer than every thread a single run had before the upgrade.
    // Check just that newest entry and its parent. A run's old summary, a deleted thread or
    // a reset chat leaves the routine without a thread until its next run.
    const thread = this.#db
      .prepare(
        `SELECT newest.id, newest.thread FROM (
           SELECT id, thread FROM threads INDEXED BY threads_by_routine
           WHERE thread ->> '$.routineId' = ? ORDER BY rowid DESC LIMIT 1
         ) AS newest
         JOIN agents ON agents.id = newest.thread ->> '$.agentId'
         JOIN items ON items.id = newest.thread ->> '$.parent.itemId'
         WHERE items.type = 'routine' AND items.thread_id = agents.agent ->> '$.chatId'`,
      )
      .get(kept.id) as { id: string; thread: string } | undefined;
    return {
      ...kept,
      threadId: thread?.id ?? null,
      ...(thread && {
        threadSelection: selectionOf(JSON.parse(thread.thread)),
      }),
      nextRunAt: next_at,
      lastRun: last === undefined ? null : JSON.parse(last.run),
    };
  }

  // ---- Background reviews ----

  /** After publication, record the change and hide erased sources together. Tell open
   * viewers only after commit, once even if Undo removed both memory and a skill. */
  knowledgeChanged(
    agentId: string,
    erased: { memory?: boolean; skills?: boolean } = {},
    record?: () => void,
  ) {
    this.transaction(() => {
      record?.();
      this.fenceLearning(agentId);
      if (erased.memory) this.inspections.erase(agentId, "memory");
      if (erased.skills) this.inspections.erase(agentId, "skills");
    });
    if (erased.memory || erased.skills) this.#onSourcesErased(agentId);
  }

  /** Older messages, even in a parallel chat, must never teach a correction back. */
  fenceLearning(agentId: string): void {
    this.#db
      .prepare(
        `INSERT INTO learning_boundary VALUES (?, 1, (SELECT coalesce(max(n), 0) FROM items))
         ON CONFLICT(agent_id) DO UPDATE SET revision = revision + 1, through_item = excluded.through_item`,
      )
      .run(agentId);
  }

  learningBoundary(agentId: string): { revision: number; through: number } {
    const row = this.#db
      .prepare(
        "SELECT revision, through_item AS through FROM learning_boundary WHERE agent_id = ?",
      )
      .get(agentId) as { revision: number; through: number } | undefined;
    return row ?? { revision: 0, through: 0 };
  }

  /** Only a new member message in this chat can start fresh evidence for a review. */
  reviewInput(threadId: string, itemId: string, through: number): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM items WHERE id = ? AND thread_id = ? AND n > ?
           AND type = 'userMessage' AND link IS NULL AND deleted = 0`,
        )
        .get(itemId, threadId, through) !== undefined
    );
  }

  saveLearning(
    agentId: string,
    automatic: boolean,
    files: LearningChange["files"],
    versions: string,
  ): number {
    const { lastInsertRowid } = this.#db
      .prepare(
        `INSERT INTO learning_changes (agent_id, at, automatic, files, versions)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        agentId,
        this.#now(),
        Number(automatic),
        JSON.stringify(files),
        versions,
      );
    this.#db
      .prepare(
        `DELETE FROM learning_changes WHERE id = (
           SELECT id FROM learning_changes WHERE agent_id = ? ORDER BY id DESC LIMIT 1 OFFSET 50)`,
      )
      .run(agentId);
    return Number(lastInsertRowid);
  }

  /** Only previews travel to the desktop. Read one extra row to decide whether to offer more. */
  learningPage(agentId: string, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.#db
      .prepare(
        `SELECT id, at, automatic, undone, files FROM learning_changes
         WHERE agent_id = ? AND id < ? AND at > ? ORDER BY id DESC LIMIT 11`,
      )
      .all(agentId, before, this.#now() - LEARNING_AGE) as {
      id: number;
      at: number;
      automatic: number;
      undone: number;
      files: string;
    }[];
    const changes: LearningChange[] = rows.slice(0, 10).map((row) => ({
      id: row.id,
      at: row.at,
      automatic: Boolean(row.automatic),
      undone: Boolean(row.undone),
      files: JSON.parse(row.files),
    }));
    return {
      changes,
      next: rows.length > 10 ? (changes.at(-1)?.id ?? null) : null,
    };
  }

  learningVersions(agentId: string, id: number): string | null | undefined {
    const row = this.#db
      .prepare(
        "SELECT versions FROM learning_changes WHERE agent_id = ? AND id = ? AND at > ?",
      )
      .get(agentId, id, this.#now() - LEARNING_AGE) as
      | { versions: string | null }
      | undefined;
    return row?.versions;
  }

  markUndone(agentId: string, id: number): void {
    this.#db
      .prepare(
        "UPDATE learning_changes SET undone = 1, versions = NULL WHERE agent_id = ? AND id = ?",
      )
      .run(agentId, id);
  }

  expireLearning(): void {
    this.#db
      .prepare("DELETE FROM learning_changes WHERE at <= ?")
      .run(this.#now() - LEARNING_AGE);
  }

  /** The turn the thread's last background review started after, if it had one. */
  reviewedTurn(threadId: string): string | undefined {
    const row = this.#db
      .prepare("SELECT turn_id FROM reviews WHERE thread_id = ?")
      .get(threadId) as { turn_id: string } | undefined;
    return row?.turn_id;
  }

  /**
   * The member messages and the tool-calling model calls in the thread's turns after `afterTurnId`,
   * or in all its turns, which say whether a background review is due (review.ts).
   */
  reviewCounts(
    threadId: string,
    afterTurnId: string | undefined,
  ): { messages: number; steps: number } {
    const after = `SELECT id FROM turns WHERE thread_id = ?
      AND rowid > coalesce((SELECT rowid FROM turns WHERE id = ?), 0)`;
    const { messages } = this.#db
      .prepare(
        `SELECT count(*) AS messages FROM items
         WHERE type = 'userMessage' AND turn_id IN (${after})`,
      )
      .get(threadId, afterTurnId ?? null) as { messages: number };
    const { steps } = this.#db
      .prepare(
        `SELECT count(DISTINCT turn_id || ' ' || step) AS steps FROM tool_results
         WHERE thread_id = ? AND call IS NULL AND turn_id IN (${after})`,
      )
      .get(threadId, threadId, afterTurnId ?? null) as { steps: number };
    return { messages, steps };
  }

  saveReviewedTurn(threadId: string, turnId: string): void {
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO reviews (thread_id, turn_id) VALUES (?, ?)",
      )
      .run(threadId, turnId);
  }
}

/**
 * The fields of a routine the member or the agent set, the only ones stored: a flag worked out when
 * it is read (`capped`, `waiting`) is dropped.
 */
/** A routine's agent is not archived: what a due routine needs, beside its time. */
function storedOf(routine: StoredRoutine): StoredRoutine {
  const {
    id,
    agentId,
    selection,
    name,
    instruction,
    when,
    schedule,
    timeZone,
    report,
    paused,
    createdAt,
  } = routine;
  return {
    id,
    agentId,
    selection,
    name,
    instruction,
    when,
    schedule,
    timeZone,
    report,
    paused,
    createdAt,
  };
}

type StoredRoutine = Omit<
  Routine,
  | "threadId"
  | "nextRunAt"
  | "lastRun"
  | "capped"
  | "waiting"
  | "failing"
  | "finished"
>;
