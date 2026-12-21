// The messages between the desktop app (the client) and the runner. README.md next to this
// package explains each one; this file is the exact shape, validated at both ends.
import * as z from "zod";

/** Raised on every change that an older client or runner could not safely ignore. */
export const PROTOCOL_VERSION = 57;

/**
 * The oldest protocol version this side still speaks: the app refuses a host older than it, and
 * the host an app (README, Versions). Older hosts cannot open a saved skill for reading.
 * Older clients still expect direct memory edits and skill uploads.
 */
export const MIN_PROTOCOL_VERSION: number = 57;

/** The longest message a user can send, in UTF-16 code units (about 1 MB of text). */
export const MAX_TEXT_LENGTH = 1_000_000;

/** The longest title of a thread, in UTF-16 code units: room for 72 graphemes of emoji. */
export const MAX_TITLE_LENGTH = 1000;
/** The longest `target` of a tool call, as the runner cuts it. */
export const MAX_TARGET_LENGTH = 200;
/** The most bytes of an MCP server's icon the host keeps. */
export const MAX_ICON_BYTES = 32 * 1024;

/** The most bytes a file can have to be attached to a message or shared by an agent (10 MiB). */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * The most missed events a `thread/subscribe` replays, and the most bytes of them; past either it
 * answers with a fresh snapshot instead.
 */
export const REPLAY_EVENTS = 2000;
export const REPLAY_BYTES = 4 * 1024 * 1024;

/** The longest `lastMessage` of a thread, in UTF-16 code units. */
export const MAX_LAST_MESSAGE_LENGTH = 200;

/**
 * The fewest tokens an agent's chats may be set to compact at (`compactAt`): room for the prompt,
 * the part a summary keeps and some work between summaries.
 */
const MIN_COMPACT_AT = 50_000;

/** The most threads on a chat's messages one `thread/onChat` page holds. */
export const MAX_LISTED_THREADS = 50;

/** The most recent branches returned alongside each source message. */
export const MAX_THREAD_LINKS = 3;

/** The most threads one page of `thread/search` holds. */
export const MAX_TITLE_MATCHES = 5;

/** The most ended background tasks a page of `task/list` holds; the first adds every running one. */
export const MAX_LISTED_TASKS = 100;

/** The most matches a page of `message/search` holds, and the most its `total` counts. */
const MAX_SEARCH_MATCHES = 50;
export const MAX_SEARCH_TOTAL = 1000;

/** The longest `message/search` query, and the longest excerpt of a match, in UTF-16 code units. */
export const MAX_QUERY_LENGTH = 500;
/** The shortest word `message/search` looks for; shorter ones are left out of the query. */
export const MIN_SEARCH_WORD = 2;
const MAX_EXCERPT_LENGTH = 300;

/** The most rows a page of `activity/list` holds. */
export const MAX_ACTIVITY_PAGE = 50;
/** The most open cards one page of `request/list` gives. */
export const MAX_REQUEST_PAGE = 50;
/** The unread count of the Activity tab counts up to this many rows, so it never reads all history. */
export const MAX_UNREAD_ACTIVITY = 100;

/** An agent's unread messages are counted up to this many, so a count never reads all history. */
export const MAX_UNREAD_MESSAGES = 100;

/** An agent's open sign-in requests are counted up to this many, so a read never grows with them. */
export const MAX_SIGN_INS = 100;

/** The most routines one agent has (Grok Bot's limit). */
export const MAX_ROUTINES = 50;
/**
 * The most runs a routine's history keeps, newest first: weeks of an hourly routine.
 * Dropping a history entry leaves the routine's thread intact.
 */
export const MAX_ROUTINE_RUNS = 200;
/** The most runs one page of `routine/runs` gives, as the Routines tab shows them. */
export const ROUTINE_RUNS_PAGE = 20;
/** Activity offers Pause from this many consecutive scheduled failures. */
export const PAUSE_AFTER_FAILURES = 3;
/** The longest name of a routine, in UTF-16 code units. */
export const MAX_ROUTINE_NAME = 80;
/** The longest instruction a routine holds, in UTF-16 code units. */
export const MAX_ROUTINE_INSTRUCTION = 4000;

/** The most files one message can attach. */
export const MAX_ATTACHMENTS = 10;

/** The longest an agent's `MEMORY.md` can be written, in UTF-16 code units. */
export const MAX_MEMORY_LENGTH = 4000;

/** The standing job a member can give an agent, in UTF-16 code units. */
export const MAX_INSTRUCTIONS_LENGTH = 4000;

/**
 * The longest a member's message or a tool's output is kept whole in an item, in UTF-16 code
 * units: a longer one is saved as a file and the item holds its preview.
 */
export const MAX_BODY_LENGTH = 32_768;

/** How much of each end of a long body its preview keeps, in UTF-16 code units. */
const PREVIEW_END = 4000;

/**
 * A long text's preview: its first and last 4,000 characters with a line between that says how
 * many were left out; a text of up to 8,000 characters is its own preview.
 */
export function bodyPreview(text: string): string {
  if (text.length <= 2 * PREVIEW_END) return text;
  const left = text.length - 2 * PREVIEW_END;
  return `${text.slice(0, PREVIEW_END)}\n\n[… ${left} characters left out …]\n\n${text.slice(-PREVIEW_END)}`;
}

const id = z.string().min(1).max(128);
/** Milliseconds since the Unix epoch. */
const timestamp = z.int().nonnegative();
/**
 * When the runner began an item, by its clock: the time of its first event, which every later form
 * of the item keeps, so a client can say when something happened inside a turn or after it, such as
 * how long a run of work took or when a background review saved. The store sets it as it records
 * the item, so the runner's own code builds items without it.
 */
const itemAt = { at: timestamp.optional() };
/**
 * On a change to memory or a skill: a background review made it, after its turn had ended, so a
 * client shows it apart from that turn, after the turn `after`, the thread's latest when it was
 * recorded (its own, or a later one such as a thread's message sent to the chat meanwhile). The
 * store sets it from the order of events: a change that starts in a turn already completed.
 */
const byReview = { review: z.object({ after: id }).optional() };
const title = z.string().min(1).max(MAX_TITLE_LENGTH);
const messageText = z.string().min(1).max(MAX_TEXT_LENGTH);
const tokenCount = z.int().nonnegative();

// ---- Runner and models ----

/**
 * What a client says of itself in `runner/status`: the desktop app sends both on a connection's
 * first call, and neither on its pings.
 */
const runnerStatusParams = z.object({
  /** The app's release version, `YYYY.M.N`; a checkout's app says `0.0.0`. */
  appVersion: z
    .string()
    .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/)
    .optional(),
  protocolVersion: z.int().positive().optional(),
});

export const runnerStatus = z.object({
  protocolVersion: z.int().positive(),
  runnerVersion: z.string().min(1).max(64),
  /**
   * What this host can do that an older host lacks, by name: an app shows such a feature only
   * when its host lists the name. Plain strings, so an app passes over names newer than itself.
   * Absent, as from a host of protocol 50 or older, it lists none.
   */
  capabilities: z.array(z.string().min(1).max(64)).max(256).optional(),
  /** Stable for the runner's stored state; a new value means every cached ID is void. */
  runnerId: id,
  /** New for every runner process. */
  processId: id,
  /** Whether some model can accept a turn now. */
  modelReady: z.boolean(),
});

/** A language the member can fix for the agent in the app: Dutch, French or English. */
export const language = z.enum(["nl", "fr", "en"]);

/** An explicit effort. Omit it for the provider's default. `none` asks to disable reasoning. */
export const reasoningEffort = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const model = z.object({
  id,
  displayName: z.string().min(1).max(200),
  /** Efforts offered by this model on this route, least first. Absent for default only. */
  efforts: z.array(reasoningEffort).optional(),
  /**
   * Its context window in tokens, as a thread's `context.window` and the size the app labels it
   * by: the maker's published window where the route's smaller figure is only how the provider
   * splits input and reply, otherwise the route's own. What a chat may hold is under
   * `contextLimit`.
   */
  contextWindow: z.int().positive(),
  /**
   * The tokens at which a chat on it compacts on its own by default: the window less its output
   * cap and a reserve for counting error. An agent's `compactAt` takes effect only below it.
   */
  contextLimit: z.int().positive(),
  /**
   * The inference provider its requests go to: a stable `id`, such as `openrouter`, and the
   * `name` the member reads, such as "OpenRouter". The app's model picker has a section per
   * provider, as VS Code's does.
   */
  provider: z.object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(200),
  }),
  /** Whether it reads images. */
  readsImages: z.boolean(),
  /** The day its provider retires it, `YYYY-MM-DD`; null while none is announced. */
  retiresOn: z.iso.date().nullable(),
  /**
   * Whether it is switched on for the host's model pickers (`model/setShown`): an aggregator's
   * models, OpenRouter's, start switched off, every other provider's on.
   */
  shown: z.boolean(),
  /**
   * Whether an agent can run on it: false where its route refuses an agent's requests, which carry
   * tools (GPT-6.2 Sol on OpenAI's Chat Completions), so `agent/create` and `agent/update` refuse
   * it.
   */
  forAgents: z.boolean(),
});

/** A route includes its provider. Keep the resolved choice even when an alias later changes. */
export const modelSelection = z.strictObject({
  modelId: id,
  effort: reasoningEffort.optional(),
  aliasId: id.optional(),
});

export type ModelSelection = z.infer<typeof modelSelection>;

/** Copy all three fields, clearing a former effort or alias on a switch. */
export function selectionOf({
  modelId,
  effort,
  aliasId,
}: ModelSelection): ModelSelection {
  return { modelId, effort, aliasId };
}

/** Keep the workspace picker and its updates bounded. */
export const MAX_MODEL_ALIASES = 100;
export const MAX_ALIAS_NAME = 64;
export const MAX_ALIAS_DESCRIPTION = 1024;
const aliasDetails = {
  name: z.string().trim().min(1).max(MAX_ALIAS_NAME),
  description: z.string().trim().max(MAX_ALIAS_DESCRIPTION),
};
const aliasTarget = modelSelection.omit({ aliasId: true });
export const modelAlias = z.object({
  id,
  ...aliasDetails,
  ...aliasTarget.shape,
});
export type ModelAlias = z.infer<typeof modelAlias>;

/** The most models one `model/setShown` switches. */
const MAX_SHOWN_MODELS = 1000;

/** An agent includes its main chat. A routine can inherit the agent's default for new work. */
const aliasImpact = z.object({
  kind: z.enum(["agent", "thread", "routine"]),
  id,
  name: title,
  agentId: id,
  agentName: title,
  inherited: z.boolean(),
  archived: z.boolean(),
  /** A pending answer will reach the model through a reference to its original card. */
  adaptAnswer: z.boolean(),
  /** The queued message cannot fit. Keep this choice, detached from the upgraded alias. */
  blocked: z.boolean(),
});
export type AliasImpact = z.infer<typeof aliasImpact>;
export const MAX_ALIAS_IMPACT = 25;
const aliasRevision = z.string().regex(/^[0-9a-f]{64}$/);
const aliasCursor = z.object({
  source: z.enum(["thread", "routine"]),
  id,
  skip: z.int().min(0).max(MAX_ROUTINES),
  revision: aliasRevision,
});

/**
 * A model provider whose API key the owner sets in the app (`provider/setKey`). `key` is the
 * source of the key its calls use: `saved`, set in the app and kept in the host's vault;
 * `environment`, the host's environment, as a development checkout's `just up` passes it; null,
 * none, so its models are not offered. `environmentKey` says whether the environment has a key
 * for it, which its calls use once no key is saved.
 */
export const modelProvider = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  key: z.enum(["saved", "environment"]).nullable(),
  environmentKey: z.boolean(),
});

const modelList = z.object({
  models: z.array(model),
  defaultModelId: id.nullable(),
  providers: z.array(modelProvider),
  aliases: z.array(modelAlias).max(MAX_MODEL_ALIASES),
});

/** The longest API key `provider/setKey` takes, in characters. */
export const MAX_API_KEY_LENGTH = 4096;

/** An API key as the app sends it: printable ASCII without spaces, as every provider's keys are. */
const apiKey = z
  .string()
  .max(MAX_API_KEY_LENGTH)
  .regex(/^[\x21-\x7e]+$/);

// ---- Agents and files ----

/**
 * The colours an agent's avatar can have, in the order a new agent's colour follows, so neighbours
 * in a list differ.
 */
export const agentColor = z.enum([
  "amber",
  "iris",
  "olive",
  "berry",
  "teal",
  "clay",
  "violet",
  "lime",
  "rose",
  "sea",
  "stone",
  "orchid",
]);

const compactAt = z.int().min(MIN_COMPACT_AT);

const instructions = z.string().max(MAX_INSTRUCTIONS_LENGTH);
const agentFeatures = z.object({
  memory: z.boolean(),
  skills: z.boolean(),
  learning: z.boolean(),
  routines: z.boolean(),
  conversationSearch: z.boolean(),
});
export type AgentFeatures = z.infer<typeof agentFeatures>;
export const DEFAULT_AGENT_FEATURES: AgentFeatures = {
  memory: true,
  skills: true,
  learning: true,
  routines: true,
  conversationSearch: true,
};

export const agent = z.object({
  id,
  name: title,
  /** Its avatar's colour; the initials on it come from `name`, drawn by the client. */
  color: agentColor,
  /** The agent's chat: its one main thread, made with the agent and deleted with it. */
  chatId: id,
  /** The main chat's choice and the default for new work. */
  ...modelSelection.shape,
  /**
   * The tokens at which its chat and threads compact on their own, when below their model's limit;
   * null compacts at the limit, which keeps the most context. A thread's `context.limit` is its
   * model's, so a client applies this one to the meter itself.
   */
  compactAt: compactAt.nullable(),
  features: agentFeatures,
  /**
   * The member's primary agent, which a new message starts on: while the host has agents,
   * one that is not archived is, and it cannot be hidden, archived or deleted.
   */
  primary: z.boolean(),
  pinned: z.boolean(),
  /** Hidden from the list of agents; it works on as before. */
  hidden: z.boolean(),
  /** Archived: its chat is archived, read-only, and its background tasks stopped. */
  archived: z.boolean(),
  /**
   * How many messages of its chat came after the member's read position there, counted up to
   * `MAX_UNREAD_MESSAGES`: each turn of the chat that said something to the member, a reply,
   * a result posted from a thread, a routine's post or a turn that failed; not a silent turn or one
   * the member stopped. Reading the chat (`agent/open`, `agent/update` with `unread: false`, the
   * member's own message there) moves the position to its end; Mark as unread to before its
   * newest message.
   */
  unread: z.int().nonnegative().max(MAX_UNREAD_MESSAGES),
  /** The newest of those unread messages is a turn that failed. */
  failed: z.boolean(),
  /**
   * Its open sign-in requests, counted up to `MAX_SIGN_INS`: one for each connection that came to need
   * the member to sign in, until it connects or is removed. Requests, as cards are.
   */
  signIns: z.int().nonnegative().max(MAX_SIGN_INS),
  createdAt: timestamp,
});

/** A skill in the agent's computer, from its `SKILL.md`; the name is also its folder's name. */
export const skill = z.object({
  /** Agent Skills rules: lowercase letters, digits and single hyphens between them. */
  name: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, {
      message:
        "Use lowercase letters and digits, with single hyphens between them.",
    }),
  description: z.string().min(1).max(1024),
});

/** A page can end on a candidate folder whose name or header makes it ineligible. */
const skillCursor = z.string().regex(/^[a-z0-9-]{1,64}$/);

/** Only a complete file can be opened or downloaded outside the viewer. */
const knowledgePreview = z.object({
  text: z.string().max(MAX_TEXT_LENGTH),
  truncated: z.boolean(),
});

/** One agent save. Paths are relative to its home. Null means the file did not exist. */
const learningChange = z.object({
  id: z.int().positive(),
  at: timestamp,
  automatic: z.boolean(),
  undone: z.boolean(),
  files: z
    .array(
      z.object({
        path: z.string(),
        before: z.string().nullable(),
        after: z.string().nullable(),
      }),
    )
    .min(1),
});

/** The longest name of an MCP server, and of a tool it lists, as the MCP specification allows a tool's. */
export const MAX_MCP_SERVER_NAME = 64;
export const MAX_MCP_TOOL_NAME = 128;
/** The longest tool a call names: a connector tool's ID, its server's name, a dot and its own name. */
export const MAX_TOOL_ID = MAX_MCP_SERVER_NAME + 1 + MAX_MCP_TOOL_NAME;

/** An MCP server's name, unique per agent; the agent sees it in its tools' names. */
const mcpServerName = z
  .string()
  .max(MAX_MCP_SERVER_NAME)
  .regex(/^[A-Za-z0-9_-]+$/, {
    message: "Use only letters, digits, - and _.",
  });
const mcpUrl = z.url({ protocol: /^https?$/ }).max(2048);
const mcpCommand = {
  /** The program to run in the agent's computer, such as `npx`. */
  command: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(64),
};
/** Header or environment variable names with their values: write-only, never sent back. */
const secretValues = z.record(z.string().min(1).max(256), z.string().max(8192));

/** A server the agent proposes in a Connect card: no secrets, which only the member enters. */
export const mcpServerProposal = z.object({
  name: mcpServerName,
  transport: z.discriminatedUnion("type", [
    z.object({ type: z.literal("http"), url: mcpUrl }),
    z.object({ type: z.literal("stdio"), ...mcpCommand }),
  ]),
});

/** How many bytes the base64 after a `data:` URL's comma decodes to. */
function decodedSize(url: string): number {
  const base64 = url.slice(url.indexOf(",") + 1);
  return (base64.length / 4) * 3 - (base64.match(/=*$/)?.[0].length ?? 0);
}

/** An MCP server connected to one agent, as the app sees it: secret values left out. */
export const mcpServer = z.object({
  id,
  agentId: id,
  name: mcpServerName,
  transport: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("http"),
      url: mcpUrl,
      /** The names of the headers sent on every request. */
      headerNames: z.array(z.string().min(1).max(256)),
      /** The member's own OAuth client, or null when the host registers itself. */
      oauthClientId: z.string().min(1).max(1024).nullable(),
    }),
    z.object({
      type: z.literal("stdio"),
      ...mcpCommand,
      /** The names of the environment variables set for the program. */
      envNames: z.array(z.string().min(1).max(256)),
    }),
  ]),
  /**
   * The server's icon from its metadata (MCP's `icons`), as a base64 `data:` URL of a PNG, JPEG,
   * WebP, GIF or SVG image of at most `MAX_ICON_BYTES`; null when it gives none the host could use.
   */
  icon: z
    .string()
    .max(Math.ceil(MAX_ICON_BYTES / 3) * 4 + 64)
    .regex(
      /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
    )
    .refine((url) => decodedSize(url) <= MAX_ICON_BYTES, {
      error: `An icon has at most ${MAX_ICON_BYTES} bytes.`,
    })
    .nullable(),
  /** The outcome of the host's last attempt to connect, kept across restarts. */
  state: z.enum(["connected", "needs_sign_in", "failed"]),
  /** Why the last attempt failed, safe to show; null unless `state` is `failed`. */
  error: z.string().min(1).max(2000).nullable(),
  /** The tools the server listed at its last connection; empty before the first. */
  tools: z.array(
    z.object({
      name: z.string().min(1).max(MAX_MCP_TOOL_NAME),
      description: z.string(),
      /** The member's switch; a tool that is off is not offered to the agent. */
      enabled: z.boolean(),
    }),
  ),
  createdAt: timestamp,
});

/** A file attached to a message or shared by an agent, kept by the runner as it was then. */
export const file = z.object({
  id,
  /** The file's name, without a folder. */
  name: z.string().min(1).max(255),
  /** Where the file is in the agent's computer, such as `/workspace/report.pdf`. */
  path: z.string().min(1).max(4096),
  /** In bytes. */
  size: z.int().nonnegative().max(MAX_FILE_BYTES),
  /** Such as `application/pdf`; `application/octet-stream` when unknown. */
  mediaType: z.string().min(1).max(255),
});

// ---- Threads, turns, items ----

/** A message of a thread: the thread's ID and the message's item ID. */
const messageRef = z.object({ threadId: id, itemId: id });

/**
 * The items of a chat a thread can hang on (Continue in thread): a message, the member's or the
 * agent's, or the item of a system line: a Compact's `compaction`, a wake's `wake`, a
 * background review's change (`isThreadParent` says which).
 */
export const THREAD_PARENT_TYPES = [
  "userMessage",
  "agentMessage",
  "compaction",
  "wake",
  "memoryChanged",
  "skillChanged",
  "skillNotCleared",
  "routine",
] as const;

/** An item a thread can hang on (`THREAD_PARENT_TYPES`). */
export type ThreadParentItem = Extract<
  Item,
  { type: (typeof THREAD_PARENT_TYPES)[number] }
>;

/**
 * Who settled a card: the member's name as their app named them when they answered or closed it,
 * bounded as an agent's name is, which a client cuts between graphemes to fit; absent when it named
 * none. One member per host for now, so a name, not an ID.
 */
const settledBy = title;

/**
 * Whether a thread can hang on the item of `turn`, the one rule thread creation, the chat's pages and
 * the app's toolbar share: any message, and the item of each system line, the line's own point of
 * the chat: a compaction as the line of a Compact the member started (`compact`) that ended
 * completed, having summarised or found nothing to, never one a turn ran on its own, which shows no
 * line; a wake once its turn ended still holding what woke it (`woke`), which a turn stopped before
 * its model saw them gives back; a background review's first change (`review`) in its turn, the one
 * anchor of the review's one line, never a change of a call, which its row shows inside the run;
 * and a routine's own line, whose thread the host makes.
 */
export function isThreadParent(
  item: Item,
  turn: Pick<Turn, "compact" | "status" | "woke" | "items">,
): item is ThreadParentItem {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
      return true;
    case "compaction":
      return (
        item.status === "completed" &&
        turn.compact === true &&
        turn.status === "completed"
      );
    case "wake":
      return turn.status !== "inProgress" && turn.woke !== undefined;
    case "routine":
      return true;
    case "memoryChanged":
    case "skillChanged":
    case "skillNotCleared":
      return (
        item.review !== undefined &&
        turn.items.find((each) => "review" in each && each.review !== undefined)
          ?.id === item.id
      );
    default:
      return false;
  }
}

export const thread = z.object({
  id,
  /**
   * A fresh thread or branch starts with its opening line and gets a short title from the host
   * unless the member renamed it. A routine thread takes its routine's name.
   */
  title,
  /** The agent the thread belongs to. */
  agentId: id,
  /** The selection for this thread's next turn, independent of any turn in progress. */
  ...modelSelection.shape,
  pinned: z.boolean(),
  archived: z.boolean(),
  /** The turn in progress, if any; a thread runs one turn at a time. */
  activeTurnId: id.nullable(),
  /**
   * How many of the thread's cards are open: its `request` items with `status: "open"`, wherever
   * their turn lies (the snapshot's `live` holds them).
   */
  openCards: z.int().nonnegative(),
  /**
   * How many of `openCards` are questions, a card of several counting once; the others ask for the
   * member's approval (Connect).
   */
  openQuestions: z.int().nonnegative(),
  /**
   * How many of the thread's background tasks run: its `task` items with `status: "running"`,
   * wherever their turn lies (the snapshot's `live` holds them).
   */
  runningTasks: z.int().nonnegative(),
  /**
   * How full the chat is for `modelId`, in tokens: the chat's count against `limit`, the count at
   * which the runner compacts it. Present once the runner has measured the chat, after its first
   * model call.
   */
  context: z
    .object({
      tokens: tokenCount,
      /**
       * The count at which the chat compacts for its model: the token limit, or the tokens at which
       * a nearer character limit is reached at the chat's present characters per token. It
       * compacts at its agent's `compactAt` when that is lower.
       */
      limit: z.int().positive(),
      /**
       * The model's context window as its maker publishes it, on every route: the total a client
       * shows the count against, so every number it shows shares one base.
       */
      window: z.int().positive(),
      /**
       * The room the window keeps for the model's reply: the window less the most the route lets
       * the model read, 0 where the published window holds the input alone. The rest of the window
       * past `limit` is the runner's safety margin.
       */
      reply: z.int().nonnegative(),
      /**
       * The most the runner lets a reply be (its output cap). Where `reply` passes it, the rest of
       * `reply` is the provider's own reserve, which no reply of the runner's uses.
       */
      output: z.int().positive(),
    })
    .optional(),
  /**
   * The newest message of the thread on one line, cut to `MAX_LAST_MESSAGE_LENGTH`: the member's
   * as a turn starts with it, the agent's last reply as plain text, its Markdown marks dropped, as a
   * turn ends with one; null before any.
   */
  lastMessage: z
    .object({
      author: z.enum(["member", "agent"]),
      text: z.string().min(1).max(MAX_LAST_MESSAGE_LENGTH),
    })
    .nullable(),
  createdAt: timestamp,
  /** When the thread last started or ended a turn; rename, pin, archive and move leave it alone. */
  lastActivityAt: timestamp,
  /** The agent's main chat. Absent on the chat itself. A source may be another thread or go away. */
  ownerChatId: id.optional(),
  /** The conversation and message continued here. Null on a main chat or without a source. */
  parent: messageRef.nullable(),
  /**
   * The thread's messages: each of the member's and each reply a turn ended with. What the line
   * under a thread's parent message counts.
   */
  replies: z.int().nonnegative(),
  /**
   * Who wrote those messages, the most recent first, each once: `member`, and `agent` for the
   * thread's agent. What the line under a thread's parent message shows.
   */
  repliers: z.array(z.enum(["member", "agent"])).max(2),
  /**
   * Where the thread's unread replies start: the turn of its oldest reply whose Activity row is
   * unread, null when none is. The host keeps it with the rows, whatever page of Activity a
   * client holds, so the thread line's unread dot and the pane's New line outlast a reconnect.
   */
  unreadFrom: id.nullable(),
  /**
   * Whether the thread has a reply in Activity (a reply, or a result posted without one, of a turn
   * the member did not stop), which Mark as unread marks; false for a chat. The host keeps it with
   * the rows, as `unreadFrom`.
   */
  hasReply: z.boolean(),
  /**
   * A thread whose turn failed, or whose background task failed on its own, since the
   * member last opened it (`thread/open`); always false for a chat, whose failure its agent's
   * `failed` says. A wake reporting the task leaves it.
   */
  failed: z.boolean(),
  /**
   * For a chat, how many fresh threads and branches are `failed` and not archived, kept by the host,
   * so a client counts them without holding every one (`thread/onChat` with `failed` pages them);
   * 0 for any thread outside the main chat.
   */
  failedThreads: z.int().nonnegative(),
  /**
   * A routine's thread: the routine's ID. Every run of the routine is a turn in it, and
   * so is whatever the member writes there; it hangs on the routine's own message in the chat
   * (the `routine` item) and starts clean, without the chat. Its title is the
   * routine's name.
   */
  routineId: id.optional(),
  /**
   * The card it opened last, which its line's mark says: a question card (one or several questions)
   * or a Connect card, open, or how it was settled with `answer`, a one-line preview of the answers
   * given in order (the options picked by their labels, a typed answer's first line), null for none
   * or a Connect card's; absent before its first card. The host keeps it as that card changes;
   * settling an older card leaves it.
   */
  card: z
    .object({
      kind: z.enum(["question", "connect"]),
      status: z.enum(["open", "answered", "closed", "withdrawn"]),
      answer: z.string().max(MAX_LAST_MESSAGE_LENGTH).nullable(),
      /** Who answered or closed it, as the card's `by`. */
      by: settledBy.optional(),
    })
    .optional(),
});

const question = z.string().min(1).max(2000);
const options = z
  .array(z.object({ id, label: z.string().min(1).max(200) }))
  .min(1)
  .max(20);

/**
 * One question of a card of several: its `header`, the chip that names it, at most 12
 * characters as Claude Code's, and whether several of its options may be chosen.
 */
const cardQuestion = z.object({
  header: z.string().min(1).max(12),
  question,
  options,
  multiSelect: z.boolean(),
});

/** What the agent asks of the member; approvals add a kind later. */
export const requestContent = z.discriminatedUnion("kind", [
  /** One question with one answer to click or type. */
  z.object({ kind: z.literal("question"), question, options }),
  /**
   * Related questions answered together, in one card as Claude Code and Codex ask them: an
   * `ask_user` call with several, or with one whose options may be chosen several at once.
   */
  z.object({
    kind: z.literal("questions"),
    questions: z.array(cardQuestion).min(1).max(4),
  }),
  /** A Connect card: the member adds the server, with any secrets, and signs in to it. */
  z.object({ kind: z.literal("connect"), server: mcpServerProposal }),
]);

const optionAnswer = z.object({ type: z.literal("option"), optionId: id });
const textAnswer = z.object({ type: z.literal("text"), text: messageText });
const serverAnswer = z.object({ type: z.literal("server"), serverId: id });

/** The answer to one question of several: the options chosen, the member's own text, or none. */
const questionAnswer = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("options"),
    optionIds: z.array(id).min(1).max(20),
  }),
  z.object({
    type: z.literal("text"),
    text: z.string().min(1).max(MAX_BODY_LENGTH),
  }),
  z.object({ type: z.literal("skipped") }),
]);

/** A card of several questions' answers, one per question in their order. */
const answersAnswer = z.object({
  type: z.literal("answers"),
  answers: z.array(questionAnswer).min(1).max(4),
});

/**
 * The member's answer: an option or text to a question, one answer per question to a card of
 * several, the added server to a Connect card.
 */
export const requestAnswer = z.discriminatedUnion("type", [
  optionAnswer,
  textAnswer,
  answersAnswer,
  serverAnswer,
]);

/**
 * The agent's request to the member, a card; `item/updated` replaces it when it is answered,
 * closed or withdrawn.
 */
export const requestItem = z.object({
  type: z.literal("request"),
  id,
  ...itemAt,
  request: requestContent,
  /**
   * `closed`: the member closed it unanswered, alone or with Close all (a question skipped, a
   * Connect card declined); `withdrawn`: the agent withdrew it (`withdraw_card`).
   */
  status: z.enum(["open", "answered", "closed", "withdrawn"]),
  /**
   * Set when `status` is `answered`. A text answer longer than `MAX_BODY_LENGTH` is saved as
   * `file`, and `text` is its preview, as for a member's message.
   */
  answer: z
    .discriminatedUnion("type", [
      optionAnswer,
      textAnswer.extend({ file: file.optional() }),
      answersAnswer,
      serverAnswer,
    ])
    .nullable(),
  /** Who answered or closed it; absent while open, once withdrawn, or with no name given. */
  by: settledBy.optional(),
});

/**
 * Work running in the background: a command, started so or moved there at its
 * move point, or a call to an MCP server, moved there after 2 minutes; a line in the chat while it
 * runs, kept current by `item/updated`.
 */
const taskItem = z.object({
  type: z.literal("task"),
  id,
  ...itemAt,
  kind: z.enum(["command", "serverCall"]),
  /** What it does in plain words, the title of the call that started it. */
  title,
  /**
   * A command's: where its output goes in the agent's computer, from its start:
   * `/workspace/outputs/<id>.log`. Null for a server call.
   */
  log: z.string().min(1).max(4096).nullable(),
  /**
   * `completed` and `failed` by a command's exit code or a server call's answer; `stopped` as
   * `stoppedBy` says; `lost`: the runner restarted, lost touch with the command or lost the
   * connection to the server, so how it ended is unknown; the agent's notice says what is known.
   */
  status: z.enum(["running", "completed", "failed", "stopped", "lost"]),
  /**
   * Set when `status` is `stopped`: by the member (`task/stop`, `task/stopAll`), by the agent
   * (`stop_task`), at its time limit, past a command's output limit, at a server call's idle limit,
   * or because its chat was archived; null on a stopped task when what stopped it is not known.
   */
  stoppedBy: z
    .enum([
      "user",
      "agent",
      "time_limit",
      "output_limit",
      "idle_limit",
      "archived",
    ])
    .nullable(),
  /** A command's, set when `status` is `completed` or `failed`; null for a server call. */
  exitCode: z.int().nullable(),
  startedAt: timestamp,
  /** Null while it runs. */
  endedAt: timestamp.nullable(),
  /**
   * Set on a `lost` command the agent's computer could not confirm stopped, so it may still run:
   * `task/stop` and `task/stopAll` try again, and the item loses it once a stop is confirmed.
   */
  unconfirmedStop: z.literal(true).optional(),
  /**
   * The `toolCall` item that started it or moved it to the background, so a client can show it with
   * that call when other items came between.
   */
  callId: id.optional(),
});

/** How a sender showed when a message was forwarded: a name (empty for a member without one) and colour. */
const author = z.object({
  name: z.string().max(MAX_TITLE_LENGTH),
  color: agentColor,
});

/** A forwarded message as frozen, without a quote of its own (`forwardedMessage`). */
const quote = z.object({
  /** Who wrote it: the member, or the agent whose conversation it was in. */
  sender: z.enum(["member", "agent"]),
  /** How its sender showed then, so a later rename or new colour changes nothing here. */
  author,
  /** The agent whose conversation it was in, with its name and colour as they were then. */
  agent: agent.pick({ id: true, name: true, color: true }),
  /** Where the original is, which a client opens while it is still there. */
  threadId: id,
  turnId: id,
  itemId: id,
  /** The original was in a thread of the agent’s main chat. */
  inThread: z.boolean(),
  /** Its text, whole: an agent's reply is its texts joined by a blank line, as Copy text copies it. */
  text: z.string(),
  /** When it was sent: for a reply, when its first text began. */
  at: timestamp,
});

/**
 * A message forwarded with `turn/start`'s `forward`, frozen as it was then: who wrote
 * it, its text, when and where, so a later deletion of the original changes nothing here. A
 * forwarded forward keeps the message it quoted as `forwarded`, one level deep. Its files are the
 * forwarding message's `attachments`, copies made for the agent it went to; they belong to the
 * innermost quote.
 */
const forwardedMessage = quote.extend({ forwarded: quote.optional() });

/** What a member's message holds, sent or waiting. */
const message = {
  /** The message, or its preview when it was saved as `file`; empty once `deleted`. */
  text: z.string().max(MAX_TEXT_LENGTH),
  /** The files sent with the message, copied into the agent's computer; absent when none. */
  attachments: z.array(file).min(1).max(MAX_ATTACHMENTS).optional(),
  /**
   * A message longer than `MAX_BODY_LENGTH` is saved as this file, which `file/read` returns
   * whole, and `text` is its preview (`bodyPreview`); absent otherwise.
   */
  file: file.optional(),
  /** The message it forwards, after `text`, the member's note; absent on any other message. */
  forwarded: forwardedMessage.optional(),
  /**
   * The member deleted it (`message/delete`): `text` is empty and `attachments`, `file`
   * and `forwarded` are gone, so its ID and place are all that stay.
   */
  deleted: z.literal(true).optional(),
};

/**
 * A member's message sent while a turn ran, in that turn. While `waiting`, a `steer`
 * joins that turn at its next step, as a `userMessage` with `steered`, and a `queue`, or a steer
 * left when the turn ends, starts a turn of its own. `item/updated` replaces it when it is
 * `sent` (it joined a turn or started one), `withdrawn` by the member, `returned` by Stop or Edit,
 * so it is not sent and the app offers it back, or `dismissed` once the member sends a new message
 * in the chat.
 */
const followUpItem = z.object({
  type: z.literal("followUp"),
  id,
  ...itemAt,
  /** The client's ID for the `turn/start` that sent it, as a turn has its submission's. */
  submissionId: id,
  mode: z.enum(["steer", "queue"]),
  /** The sending connection's language (`runner/setLanguage`), for its own turn. */
  language: language.nullable(),
  ...message,
  status: z.enum(["waiting", "sent", "withdrawn", "returned", "dismissed"]),
  /**
   * Once `sent`, the item it became: the `userMessage` in the turn it joined or started, or the
   * follow-up Send now moved it to.
   */
  sentAs: id.optional(),
  /**
   * In a thread the member sent it to the chat as well (`alsoToChat`), which it
   * goes to once it is `sent`, as the message it became; never when withdrawn or returned.
   */
  alsoToChat: z.literal(true).optional(),
});

export const item = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("userMessage"),
    id,
    ...itemAt,
    ...message,
    /** Sent while the turn ran and joined it here, after the step it waited for (a steer). */
    steered: z.literal(true).optional(),
    /** In a thread: the member sent it to the chat as well (`alsoToChat`), as a message there. */
    alsoInChat: z.literal(true).optional(),
    /**
     * In a chat: the member's reply in the thread `fromThread.threadId`, sent to the chat as well;
     * `fromThread.itemId` is the reply in the thread. It is no message to the chat's agent: no
     * turn answers it, and the agent reads it as part of the chat.
     */
    fromThread: messageRef.optional(),
    /**
     * In a chat: the member sent it with Start a thread (`thread/start` with `chat`), as the
     * first message of this thread, which hangs on it and answers it. No turn of the chat answers
     * it, and the chat's agent reads it as a record of that thread.
     */
    startedThread: id.optional(),
  }),
  /** Its text grows by `thread/delta` notifications until `item/completed` gives the final text. */
  z.object({
    type: z.literal("agentMessage"),
    id,
    ...itemAt,
    text: z.string(),
    /**
     * In a chat: a result the agent posted from the thread `fromThread.threadId` with
     * `post_to_chat`, whose call is `fromThread.itemId`; part of the chat's context from then on.
     */
    fromThread: messageRef.optional(),
    /**
     * In a chat: a run's result sent from the routine's thread as a quote, the last
     * message of a copy of the run's turn, its work and its reply without its cards, posted once the
     * turn ends with something for the member and never changed after. The routine's name as it was
     * then, the run, the routine's thread (`threadId`) and the run's turn and reply there (`turnId`,
     * `itemId`), which the quote opens the thread at.
     */
    routine: z
      .object({
        id,
        runId: id,
        name: z.string().min(1).max(MAX_ROUTINE_NAME),
        threadId: id.optional(),
        turnId: id.optional(),
        itemId: id.optional(),
        /** The member started the run, with Test or Run now. */
        manual: z.enum(["test", "runNow"]).optional(),
      })
      .optional(),
  }),
  /** The model's reasoning as the provider shows it; grows by `thread/delta` like a reply. */
  z.object({
    type: z.literal("reasoning"),
    id,
    ...itemAt,
    text: z.string(),
  }),
  z.object({
    type: z.literal("toolCall"),
    id,
    ...itemAt,
    /** The tool's name, such as `shell` or `web_search`, or an MCP server's tool's ID, such as `notes.echo`. */
    tool: z.string().min(1).max(MAX_TOOL_ID),
    /** What the call does in plain words, written for the user, such as "Read notes.md". */
    title: z.string().min(1).max(MAX_TITLE_LENGTH),
    /** The arguments the model gave the tool. */
    input: z.record(z.string(), z.unknown()),
    /**
     * A call to a tool of the agent's MCP server `id`, as at the call: the name the member gave the
     * server, the title the server gives itself if any, and the tool's name to show (its title, or
     * its name in words). The server writes `title` and `tool`; `name` is the member's.
     */
    server: z
      .object({
        id,
        name: mcpServerName,
        title: z.string().min(1).max(64).optional(),
        tool: z.string().min(1).max(MAX_MCP_TOOL_NAME),
        /** The tool's status text while a call runs and after, from the Apps SDK's `_meta`. */
        invoking: z.string().min(1).max(64).optional(),
        invoked: z.string().min(1).max(64).optional(),
        /**
         * The runner sent the input without checking it against the tool's input schema, which it
         * cannot read (an unsupported JSON Schema version, or a broken schema); the server checks it.
         */
        unchecked: z.literal(true).optional(),
      })
      .optional(),
    /**
     * What the call works on, as the runner names it from the input the tool took: a file's name, a
     * query, a command's description; a chat's or a task's title once the call found it. Absent when
     * the tool names nothing or the call was refused before it ran.
     */
    target: z.string().min(1).max(MAX_TARGET_LENGTH).optional(),
    /** A `read_file` call that reads this skill's SKILL.md: the agent uses the skill. */
    skill: skill.shape.name.optional(),
    status: z.enum([
      "running",
      "completed",
      "failed",
      /** Stopped by the user. */
      "cancelled",
      /** The runner process ended while it ran. */
      "interrupted",
    ]),
    /**
     * While it runs, the start of what the tool prints, growing by `thread/delta`; once it ended,
     * what the tool returned, or its preview (`bodyPreview`) when that was saved as `outputFile`.
     */
    output: z.string(),
    /** What the tool returned, when longer than `MAX_BODY_LENGTH`: `file/read` returns it whole. */
    outputFile: file.optional(),
    /** A short summary once it succeeded, such as "Exit code 0" or "5 results". */
    result: z.string().max(2000).nullable(),
    /** Why it failed, safe to show, such as "Exit code 1" or "No file at /workspace/a.txt". */
    error: z.string().max(2000).nullable(),
  }),
  /** A file the agent shared with `share_file`, for the user to open or download. */
  z.object({ type: z.literal("sharedFile"), id, ...itemAt, file }),
  requestItem,
  taskItem,
  followUpItem,
  /**
   * The runner condensing the chat's earlier part to free up context: "Compacting context…" while
   * `running`, then "Context compacted", or that it was not compacted (`failed`, also after Stop).
   */
  z.object({
    type: z.literal("compaction"),
    id,
    ...itemAt,
    status: z.enum(["running", "completed", "failed"]),
    /**
     * Present, with `completed`, when a Compact found nothing old enough to summarise: older tool
     * output may still have been shortened, but no summary was written.
     */
    nothingToSummarise: z.literal(true).optional(),
  }),
  /**
   * Where a turn the runner started for what woke the agent begins, after the deliveries it claimed
   * (`woke`): the point of the chat a thread on the wake's line starts from.
   */
  z.object({ type: z.literal("wake"), id, ...itemAt }),
  /**
   * The agent or a background review changed `MEMORY.md`: the line "Memory updated". `callId` is
   * the `toolCall` item that made the change, absent for a background review's.
   */
  z.object({
    type: z.literal("memoryChanged"),
    id,
    ...itemAt,
    ...byReview,
    callId: id.optional(),
    /** The save behind this line. Absent on older lines. */
    learningId: learningChange.shape.id.optional(),
  }),
  /**
   * A routine's own line in its agent's chat: a system line its thread hangs on, added
   * when the routine is saved and again whenever it has no thread there. It holds only the routine's
   * ID, so the app words it from the routine as it is now (its name, schedule and state); silent
   * under the notification rules, and never deleted.
   */
  z.object({
    type: z.literal("routine"),
    id,
    ...itemAt,
    routineId: id,
  }),
  /** The agent or a background review created or updated a skill: "Skill 'x' created". */
  z.object({
    type: z.literal("skillChanged"),
    id,
    ...itemAt,
    ...byReview,
    callId: id.optional(),
    /** The save behind this line. Absent on older lines. */
    learningId: learningChange.shape.id.optional(),
    name: skill.shape.name,
    change: z.enum(["created", "updated"]),
  }),
  /**
   * A background review could not remove from a skill something the member asked it to forget,
   * such as text in a file it cannot rewrite: the line says the skill may still hold it.
   */
  z.object({
    type: z.literal("skillNotCleared"),
    id,
    ...itemAt,
    ...byReview,
    callId: id.optional(),
    name: skill.shape.name,
  }),
]);

export const turnError = z.object({
  code: z.enum([
    "provider_auth_failed",
    "provider_rate_limited",
    "provider_out_of_credit",
    "provider_unreachable",
    "context_too_long",
    "provider_error",
    "internal_error",
  ]),
  /** Safe to show to the user: no credentials, paths outside the project or raw provider bodies. */
  message: z.string().min(1).max(2000),
});

const turnFields = {
  id,
  /** The client's ID for the submission that created this turn. */
  submissionId: id,
  /** The selection fixed when this turn was accepted. */
  ...modelSelection.shape,
  startedAt: timestamp,
  /**
   * On a turn the runner started without a member's message to deliver what came (a wake): the
   * items whose news it claimed as it started, in the order they came, each a background `task`
   * that ended or a `request` the member answered or closed, by its turn and ID in this thread.
   * Absent on every other turn.
   */
  woke: z
    .array(z.object({ turnId: id, itemId: id }))
    .min(1)
    .optional(),
  /** On a turn `thread/compact` started: the member's Compact, whatever items it came to hold. */
  compact: z.literal(true).optional(),
  /**
   * On a turn `turn/resume` started, the member's empty Send, which has no member's message:
   * `stopped` when it goes on with a reply the member stopped, `continued` after any other turn.
   */
  resumed: z.enum(["stopped", "continued"]).optional(),
};

const completedTurn = z.object({
  ...turnFields,
  status: z.literal("completed"),
  /**
   * Present when the turn ended before the model had finished: `output_limit` when the model
   * reached its output limit or the turn the most it keeps, `step_limit` when a host turn's model
   * still asked for tools at its last allowed call.
   */
  incomplete: z
    .object({ reason: z.enum(["output_limit", "step_limit"]) })
    .optional(),
  /**
   * The agent ended the turn without a reply on purpose: a wake with nothing to report, or a
   * turn whose response was a reaction (`reaction/added`). The turn holds no reply and marks
   * nothing unread. Its work, if any, is its items.
   */
  silent: z.literal(true).optional(),
  /**
   * On a silent turn: its response was the agent's reaction, so it ended with the `react` call that
   * added it, not with the reply `NO_REPLY`. Clients need not read it; the runner replays the turn
   * by it. Absent on a silent turn from before reactions.
   */
  reacted: z.literal(true).optional(),
  /**
   * The agent marked its result as needing no attention. The reply stays in the routine's thread.
   */
  quiet: z.literal(true).optional(),
  /** The turn completed, but the agent reported that the routine's job failed. */
  runFailed: z.literal(true).optional(),
  completedAt: timestamp,
});
const failedTurn = z.object({
  ...turnFields,
  status: z.literal("failed"),
  error: turnError,
  completedAt: timestamp,
});
const interruptedTurn = z.object({
  ...turnFields,
  status: z.literal("interrupted"),
  /** `user_cancelled` is a Stop and shows as Stopped; anything else shows as Interrupted. */
  reason: z.enum(["user_cancelled", "process_lost", "time_limit"]),
  completedAt: timestamp,
});

/** The user's message first, then the runner's items in order. */
const items = z.array(item);

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * Whether `text` is one standard Unicode emoji: a single grapheme that is a recommended emoji
 * (RGI), such as "👍", "❤️" (U+2764 U+FE0F), "👍🏽" or "👩‍💻", and no other text.
 */
export function isEmoji(text: string): boolean {
  return (
    [...graphemes.segment(text)].length === 1 && /^\p{RGI_Emoji}$/v.test(text)
  );
}

/**
 * An emoji reaction to a member's message: one record of the message, the emoji, who reacted and
 * when, stored apart from the message, as Teams keeps one record for people and agents. Only the
 * agent reacts so far, with its `react` tool; a person's reaction will name them instead of
 * `agentId`.
 */
export const reaction = z.object({
  /** The member's message, a `userMessage` of the turn that carries the reaction. */
  itemId: id,
  /** The emoji itself, not a name for it (`isEmoji`). */
  emoji: z.string().max(64).refine(isEmoji),
  /** The agent that reacted. */
  agentId: id,
  at: timestamp,
});

/**
 * The reactions to the turn's messages, in the order they were added; absent when there are
 * none. `reaction/added` adds one, also to a turn already ended.
 */
const reactions = { reactions: z.array(reaction).min(1).optional() };

export const turn = z.discriminatedUnion("status", [
  z.object({
    ...turnFields,
    status: z.literal("inProgress"),
    items,
    ...reactions,
  }),
  completedTurn.extend({ items, ...reactions }),
  failedTurn.extend({ items, ...reactions }),
  interruptedTurn.extend({ items, ...reactions }),
]);

/**
 * A turn as `turn/completed` carries it: how it ended, without its items, which the item events
 * delivered already.
 */
export const endedTurn = z.discriminatedUnion("status", [
  completedTurn,
  failedTurn,
  interruptedTurn,
]);

/** The durable events of one thread, each stored and numbered by the runner. */
export const threadEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thread/updated"), thread }),
  z.object({ type: z.literal("turn/started"), turn }),
  z.object({ type: z.literal("item/started"), turnId: id, item }),
  z.object({ type: z.literal("item/completed"), turnId: id, item }),
  z.object({ type: z.literal("turn/completed"), turn: endedTurn }),
  /**
   * An item changed after it started: a request answered, closed or withdrawn, a background task
   * ended, a follow-up sent, withdrawn, returned, dismissed or made a steer, a member's message or
   * follow-up deleted. Its item replaces the client's copy in the turn `turnId`, whichever turn
   * that is.
   */
  z.object({ type: z.literal("item/updated"), turnId: id, item }),
  /** A reaction to a message of the turn `turnId`, whichever turn that is. */
  z.object({ type: z.literal("reaction/added"), turnId: id, reaction }),
]);

/** Where the turns before a page start: give it to `thread/turns`; null when there are none. */
const earlier = z.string().min(1).max(128).nullable();

/**
 * The kinds of item that can be live (`whenLive`): an open card, a running background task, a
 * waiting or returned follow-up.
 */
const liveItem = z.discriminatedUnion("type", [
  requestItem,
  taskItem,
  followUpItem,
]);

export const threadSnapshot = z.object({
  thread,
  /** The latest turns, in the order they started: a page, bounded in bytes. */
  turns: z.array(turn),
  earlier,
  /**
   * The thread's live items (`whenLive`) with their turns, in the order they started, also those
   * whose turn is before `turns`; the client keeps them current from their item events.
   */
  live: z.array(z.object({ turnId: id, item: liveItem })),
  /** The `seq` of the last event this snapshot includes. */
  asOfSeq: z.int().positive(),
  /**
   * Recent threads on the messages of `turns`, and those their messages came from (`fromThread`):
   * what their lines and marks show. Later changes come as each thread's `thread/updated`.
   */
  threads: z.array(thread),
  /** The source message as it is now, or null without one. */
  parent: item.nullable(),
});

/** A message `message/search` found, newest first in its page. */
const messageMatch = z.object({
  /** The agent whose chat or thread holds it. */
  agentId: id,
  /** The thread that holds it: the agent's chat, or another of its threads. */
  threadId: id,
  turnId: id,
  itemId: id,
  /** Who wrote it: the member (a `userMessage`) or the agent (an `agentMessage`). */
  author: z.enum(["member", "agent"]),
  /** For a thread, its title as it is now; null for the chat. */
  thread: title.nullable(),
  /** The message on one line around its first match, about 240 characters, `…` where it is cut. */
  excerpt: z.string().max(MAX_EXCERPT_LENGTH),
  /** When it started: the chronology the matches are ordered by. */
  at: timestamp,
});

/** One run of a routine. Its history keeps up to `MAX_ROUTINE_RUNS` runs. */
export const routineRun = z.object({
  id,
  routineId: id,
  /** A scheduled run's time, or when the member started it. */
  at: timestamp,
  /** The member started it, with Test or with Run now on a time that did not run, not the schedule. */
  manual: z.enum(["test", "runNow"]).optional(),
  /**
   * `running` while the run's turn is active, then `completed` or `failed`. A `missed` time
   * has a reason (`missed`) and can be taken later by another run (`rerun`).
   */
  status: z.enum(["running", "completed", "failed", "missed"]),
  /** Completed, and the agent marked that nothing in it needed the member. */
  quiet: z.literal(true).optional(),
  /** It ended with a card open for the member, in the routine's thread: a fact of how it ended. */
  asked: z.literal(true).optional(),
  /**
   * How it ended without a first line of its own, as a code the app words: Stop (`stopped`),
   * stopped at its hour (`timeLimit`), the host stopped mid-run (`hostStopped`), the turn's most
   * steps (`stepLimit`) or the model's output limit (`outputLimit`), or no reply (`noReply`).
   */
  end: z
    .enum([
      "stopped",
      "timeLimit",
      "hostStopped",
      "stepLimit",
      "outputLimit",
      "noReply",
    ])
    .optional(),
  /**
   * Why a `missed` time did not run: the host was `off`, the run before was still going (`busy`), it
   * waited for the member's answer to a card (`waiting`), its agent was archived
   * (`archived`), or a connection of its agent needs the member to sign in again (`signIn`),
   * after which its newest such time runs.
   */
  missed: z.enum(["off", "busy", "waiting", "archived", "signIn"]).optional(),
  /**
   * A `missed` line whose time a later run took: the member's Run now, or the host's run of a time
   * held for a sign-in once nothing held it. That run's ID; the line is not run again.
   */
  rerun: id.optional(),
  /** A `failed` run the hourly caps refused, which started nothing. */
  capped: z.literal(true).optional(),
  /** A missed line that stands for every time from `at` to this one, which came in one go past 20. */
  until: timestamp.optional(),
  /**
   * The first line of the run's final reply that has plain text, the reason it failed or
   * why it never started. Text before a later tool call is progress. A later turn never
   * changes the result. Null while the run is active, for a missed time and for a run that
   * ended without a reply or error message, including any run with `end`.
   */
  result: z.string().max(MAX_LAST_MESSAGE_LENGTH).nullable(),
  /**
   * The routine's thread the run took its turn in, and that turn (`turnId`), which the history
   * opens at; null when it never started or its thread was deleted.
   */
  threadId: id.nullable(),
  turnId: id.nullable(),
  /**
   * Its quote in the agent's chat (`agentMessage.routine`), kept when only the routine's thread
   * is deleted. Null for a run that sent none or once the chat is reset.
   */
  message: messageRef.nullable(),
});

/**
 * A routine, as Grok Bot's: an instruction the agent runs on a schedule, each run a turn of its
 * thread on its own line in the agent's chat, made and changed by the agent in chat.
 */
export const routine = z.object({
  /** The choice for new work, absent when the agent supplies the default. */
  selection: modelSelection.optional(),
  /** Its existing thread takes precedence while that thread exists. */
  threadSelection: modelSelection.optional(),
  id,
  agentId: id,
  /** Its thread, on its own message in its agent's chat; null until it has one. */
  threadId: id.nullable(),
  name: z.string().min(1).max(MAX_ROUTINE_NAME),
  /** What the agent does on each run. */
  instruction: z.string().min(1).max(MAX_ROUTINE_INSTRUCTION),
  /** When it runs in words, as the agent saved it, such as "Every Monday at 9:00". */
  when: z.string().min(1).max(200),
  /**
   * The same in one of three forms, in `timeZone`: a cron expression of five fields, "once
   * YYYY-MM-DD HH:MM", which runs once and ends, or "every N weeks from YYYY-MM-DD HH:MM", counted
   * from that first date.
   */
  schedule: z.string().min(1).max(200),
  /** The IANA time zone its schedule runs in, the host's when it was saved, such as "Europe/Brussels". */
  timeZone: z.string().min(1).max(64),
  /**
   * The agent reports every result (`every`) or only new findings or new reasons to act since
   * the last result shown in chat (`attention`). The host quotes replies unless the run failed or
   * the agent marked it quiet. The history keeps every run.
   */
  report: z.enum(["every", "attention"]),
  paused: z.boolean(),
  createdAt: timestamp,
  /**
   * Its next scheduled run; null while paused, and once the one time of a schedule that runs once
   * has passed, run or missed. Its agent archived, it is not due: it runs again once the agent is
   * restored.
   */
  nextRunAt: timestamp.nullable(),
  /** Its newest run; null before its first. */
  lastRun: routineRun.nullable(),
  /** It reached an hourly cap: Test and Run now are refused until the hour moves on. */
  capped: z.literal(true).optional(),
  /**
   * Its schedule runs once and that time has passed, whether it ran or was missed (its history
   * says which): it is kept, with its history, and no scheduled run comes; Test still runs it.
   */
  finished: z.literal(true).optional(),
  /**
   * How many of its scheduled runs failed in a row since one last completed, which the Routines tab
   * shows; a run the member stopped, a failed Test or Run now and a missed time count for nothing.
   * Absent while none has.
   */
  failing: z.int().positive().optional(),
  /**
   * A card in its thread waits for the member's answer, one a run opened or one a turn of the
   * member's did: no run starts, Test and Run now included, until it is answered or closed; the
   * card never expires.
   */
  waiting: z.literal(true).optional(),
});

/**
 * A row of the Activity tab, as Slack's Activity: something that happened in one of an agent's
 * threads that the member would otherwise miss.
 */
export const activity = z.object({
  /** Rises with each new row, so the newest row has the highest; the cursor of `activity/list` and `activity/read`. */
  id: z.int().positive(),
  /**
   * Which event of the desktop README's Notifications made it: `reply`, a turn of a thread ended
   * with a reply, but not a routine run's own turn, whose reply is its quote; `question` and
   * `connect`, the agent opened a card, in its chat or a thread; `signIn`, a connection of the agent
   * needs the member to sign in; `task`,
   * background work failed on its own: it failed, was lost, or was stopped at a limit or by a cause
   * the runner does not know; `run`, a routine's run failed or could not start, one row per run,
   * none for one the member stopped. Which events make a row is the desktop README's
   * Notifications.
   */
  kind: z.enum(["reply", "question", "connect", "signIn", "task", "run"]),
  agentId: id,
  /**
   * Where it happened: the agent's chat, or a thread on one of its messages or a run's; a sign-in's
   * and a run's that never started, the agent's chat.
   */
  threadId: id,
  /**
   * What to show: the turn and the item, the reply (or the result it posted to the chat without
   * one), the card or the task; null for a `signIn` and a `run`, which open the agent's details.
   */
  turnId: id.nullable(),
  itemId: id.nullable(),
  /** For a thread, its title as it is now; null for the chat. */
  thread: title.nullable(),
  /**
   * On one line, cut to `MAX_LAST_MESSAGE_LENGTH`: the reply, the question, the server's name, the
   * work's title, or a run's failure with its cause and fix.
   */
  text: z.string().min(1).max(MAX_LAST_MESSAGE_LENGTH),
  /** A `question` row of a card of several questions: how many it asks; absent otherwise. */
  questions: z.int().min(2).max(4).optional(),
  /**
   * A `run` row: its routine, and `inRow`, its `failing` as the row is made, at least 1: a failed
   * Test or Run now, which `failing` does not count, takes the count it found, or 1.
   */
  routine: z
    .object({
      id,
      name: z.string().min(1).max(MAX_ROUTINE_NAME),
      inRow: z.int().positive(),
      /** Why this failure no longer offers Pause. A past streak stays past even if another starts. */
      inactive: z.enum(["paused", "ended", "past", "deleted"]).optional(),
    })
    .optional(),
  /** A `signIn` row: the connection to sign in to again. */
  serverId: id.optional(),
  /** A settled card's: who answered or closed it, as the card's `by`. */
  by: settledBy.optional(),
  /**
   * A task's end: `failed`, `stopped` (at a limit), `interrupted` (stopped, by a cause the runner
   * does not know) or `lost`; a card's once it is settled: `answered`, `closed` (skipped or declined)
   * or `withdrawn`; a sign-in's once the connection connected again: `answered`; null for a
   * reply, a run or an open request.
   */
  status: z
    .enum([
      "failed",
      "stopped",
      "interrupted",
      "lost",
      "answered",
      "closed",
      "withdrawn",
    ])
    .nullable(),
  at: timestamp,
  /** The member opened its thread, or marked it read, since it happened. */
  read: z.boolean(),
});

/** How many rows of the Activity tab are unread, counted up to `MAX_UNREAD_ACTIVITY`. */
const unreadActivity = z.int().nonnegative().max(MAX_UNREAD_ACTIVITY);

/**
 * Which rows went read: the row `id`, which the member saw arrive; or the unread rows up to
 * `through` (an activity `id`), of the thread `threadId` the member opened, or of every thread with
 * null (Mark all as read).
 */
const activityRead = z.union([
  z.object({ id: z.int().positive() }),
  z.object({ threadId: id.nullable(), through: z.int().nonnegative() }),
]);

/** Where the next page of `message/search` starts. */
const searchCursor = z.string().regex(/^[1-9][0-9]{0,14}$/);

// ---- Methods ----

/** One attempt on the wire. Unknown values stay null, including unconfirmed settings. */
const count = z.int().nonnegative();
const reported = z.string().min(1).max(256);
export const contextCall = z.object({
  id: z.int().positive(),
  kind: z.enum(["reply", "summary", "review", "title"]),
  startedAt: timestamp,
  durationMs: count.nullable(),
  status: z.enum(["running", "finished", "failed"]),
  requested: z.object({
    provider: reported,
    model: reported,
    effort: reported.nullable(),
  }),
  confirmed: z.object({
    provider: reported.nullable(),
    model: reported.nullable(),
    effort: reported.nullable(),
  }),
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  reasoningTokens: count.nullable(),
  cacheRead: count.nullable(),
  cacheWrite: count.nullable(),
  /** Request content bytes, before the provider's framing. */
  bytes: count,
});

/** One source in the request or an action and its result. Deleted or unavailable text is null. */
export const contextPart = z.object({
  kind: z.enum([
    "instructions",
    "memory",
    "skills",
    "history",
    "summary",
    "tools",
    "action",
    "result",
    "cut",
    "other",
  ]),
  source: reported,
  bytes: count,
  text: z.string().nullable(),
});

/** The params or result of a method that has none. */
export const empty = z.object({});

/** The result of an accepted submission; a repeat of it returns the same IDs. */
export const submissionAccepted = z.object({ threadId: id, turnId: id });

/** Where a Stop landed: on a submission the runner never accepted, or on a turn. */
export const stopOutcome = z.discriminatedUnion("outcome", [
  /** The submission was not accepted, and a later send of it is refused with `submission_withdrawn`. */
  z.object({ outcome: z.literal("withdrawn") }),
  /** The turn is being stopped; its outcome arrives as `turn/completed`. */
  z.object({ outcome: z.literal("stopping"), threadId: id, turnId: id }),
]);

/** Files from `file/upload` to send with a message, each with its own name. */
const attachmentIds = z.array(id).min(1).max(MAX_ATTACHMENTS);

/**
 * A sent message's parameters, `shape` with its `text` and `attachments`: text, or files alone with
 * an empty text, as Slack sends them. Two shapes rather than a check, so the JSON Schema
 * says it too. With `strict`, a field the method does not have is refused, not dropped.
 */
function withFiles<T extends z.ZodRawShape>(shape: T, strict = false) {
  const message = (strict ? z.strictObject : z.object)({
    ...shape,
    text: messageText,
    attachments: attachmentIds.optional(),
  });
  return z.union([
    message,
    message.extend({ text: z.literal(""), attachments: attachmentIds }),
  ]);
}

/** `turn/start`'s fields beside its text and files. */
const turnStart = {
  submissionId: id,
  threadId: id,
  turnId: id.optional(),
  queue: z.literal(true).optional(),
  /** The follow-up offered back that this message sends again, which alone it settles. */
  returnedId: id.optional(),
  /**
   * In a thread, also send the message to the agent's main chat. Refused in that chat.
   */
  alsoToChat: z.literal(true).optional(),
  /**
   * Forward message…: the message sends this message of a host's thread, frozen as
   * `forwarded`, with `text` as the member's note and copies of its files as `attachments`, to an
   * agent's chat; `member` is how the member shows now in the client, frozen where they wrote it.
   * Refused with `invalid_params` outside the main chat or with files of its own.
   */
  forward: messageRef.extend({ member: author }).optional(),
  /**
   * A forward sent again (after Stop gave it back, or its turn failed): the forward of this thread
   * with that item ID, a message or a follow-up, whose card and files this message carries again,
   * with `text` as its whole note, whatever became of the original since. Refused with
   * `invalid_params` with files of its own or with `forward`, and `not_found` for another item.
   */
  forwardAgain: id.optional(),
};

/** A file's bytes in base64, at most `MAX_FILE_BYTES` of them. */
const fileData = z.base64().max(Math.ceil(MAX_FILE_BYTES / 3) * 4);

/** Requests from the client to the runner: the method name, its params and its result. */
export const clientRequests = {
  /** A turn's calls, newest first. Without a turn ID, the latest reply attempt in this thread. */
  "thread/calls": {
    params: z.object({
      threadId: id,
      turnId: id.optional(),
      before: z.int().positive().optional(),
    }),
    result: z.object({
      turnId: id.nullable(),
      calls: z.array(contextCall).max(32),
      before: z.int().positive().nullable(),
    }),
  },
  /** The context behind a particular call, in order, and any actions it took. */
  "thread/call": {
    params: z.object({
      threadId: id,
      callId: z.int().positive(),
      after: count.optional(),
    }),
    result: z.object({
      parts: z.array(contextPart).max(64),
      after: count.nullable(),
    }),
  },
  "runner/status": { params: runnerStatusParams, result: runnerStatus },
  /** The language the agent helps the member in; null lets the agent choose. */
  "runner/setLanguage": {
    params: z.object({ language: language.nullable() }),
    result: empty,
  },
  "model/createAlias": {
    params: z.strictObject({ ...aliasDetails, ...aliasTarget.shape }),
    result: z.object({ alias: modelAlias }),
  },
  /** Rename or describe an alias. Changing its target requires an upgrade. */
  "model/updateAlias": {
    params: z.strictObject({ id, ...aliasDetails }),
    result: z.object({ alias: modelAlias }),
  },
  /** Fails if an agent, thread or routine is still assigned to the alias. */
  "model/deleteAlias": { params: z.strictObject({ id }), result: empty },
  /** A main chat's model is set by agent/update. */
  "thread/setModel": {
    params: z.strictObject({ threadId: id, selection: modelSelection }),
    result: z.object({ thread }),
  },
  /** Apply to the routine and its thread. Null restores the agent's default. */
  "routine/setModel": {
    params: z.strictObject({
      routineId: id,
      selection: modelSelection.nullable(),
    }),
    result: z.object({ routine }),
  },
  "model/list": { params: empty, result: modelList },
  /** Retiring model IDs saved separately from agent defaults, excluding archived work. */
  "model/retirements": {
    params: empty,
    result: z.object({ threads: z.array(id), routines: z.array(id) }),
  },
  /**
   * Saves the provider's API key in the host's vault in place of the one before, or removes it
   * with null. Every connection hears `model/listChanged` before the answer.
   */
  "provider/setKey": {
    params: z.object({
      providerId: z.string().min(1).max(64),
      key: apiKey.nullable(),
    }),
    result: empty,
  },
  /**
   * Switches the models on or off for the host's model pickers; answers with them as they are now.
   * Every connection hears them as `model/updated`.
   */
  "model/setShown": {
    params: z.object({
      modelIds: z.array(id).min(1).max(MAX_SHOWN_MODELS),
      shown: z.boolean(),
    }),
    result: z.object({ models: z.array(model) }),
  },
  /** Review the next page of current assignments, including archived work. */
  "model/previewAlias": {
    params: z.strictObject({
      alias: modelAlias.strict(),
      after: aliasCursor.optional(),
    }),
    result: z.object({
      items: z.array(aliasImpact).max(MAX_ALIAS_IMPACT),
      next: aliasCursor.nullable(),
      revision: aliasRevision,
      providerChange: z.boolean(),
      smallerContext: z.boolean(),
      losesImages: z.boolean(),
    }),
  },
  /** Pass the last preview page's revision. Existing matching threads move by default. */
  "model/upgradeAlias": {
    params: z.strictObject({
      alias: modelAlias.strict(),
      revision: aliasRevision,
      includeThreads: z.boolean().optional(),
    }),
    result: z.object({ alias: modelAlias }),
  },
  /**
   * The main chats and the threads working, waiting on a card or running a background task.
   * The chat's `failedThreads` counts unopened failures even after a thread leaves this list.
   * See `thread/onChat` for the paged list that includes idle threads.
   */
  "thread/list": {
    params: z.object({ archived: z.boolean() }),
    result: z.object({ threads: z.array(thread) }),
  },
  "thread/subscribe": {
    params: z.object({
      threadId: id,
      afterSeq: z.int().nonnegative().nullable(),
    }),
    /**
     * A snapshot when `afterSeq` is null, or when the events after it pass `REPLAY_EVENTS` or
     * `REPLAY_BYTES`; null when the runner replays from `afterSeq`, with `lastSeq`, the event the
     * replay ends with, so a client knows when it has caught up.
     */
    result: z.union([
      z.object({ snapshot: threadSnapshot }),
      z.object({ snapshot: z.null(), lastSeq: z.int().nonnegative() }),
    ]),
  },
  /**
   * The page of turns before `before`, a thread's `earlier` cursor; or the page that ends with the
   * turn `through`, as opening a search match far back needs, or with the turn that holds an item.
   */
  "thread/turns": {
    params: z.union([
      z.object({ threadId: id, before: z.string().min(1).max(128) }),
      z.object({ threadId: id, through: id }),
      /** The page that ends with the turn holding the item `holding`, used to open a branch's original message. */
      z.object({ threadId: id, holding: id }),
    ]),
    /** `threads` as a snapshot's, for these turns. */
    result: z.object({
      turns: z.array(turn),
      earlier,
      threads: z.array(thread),
    }),
  },
  /**
   * The threads `threadIds` as they are now, for headers a client holds that changed while it was
   * away (a reply or a read in a thread it was not subscribed to); one deleted since is left out.
   * With `itemIds`, refresh the recent branches of those messages, as on a page of turns.
   */
  "thread/headers": {
    params: z.union([
      z.object({ threadIds: z.array(id).min(1).max(MAX_LISTED_THREADS) }),
      z.object({ itemIds: z.array(id).min(1).max(MAX_LISTED_THREADS) }),
    ]),
    result: z.object({ threads: z.array(thread) }),
  },
  /**
   * A page of the agent's threads at any depth, most recent activity first (the Threads list):
   * `MAX_LISTED_THREADS` of them after `after`, the cursor of the page before, and the cursor for
   * the next page, null after the last.
   */
  "thread/onChat": {
    params: z.object({
      chatId: id,
      after: z.string().min(1).max(256).nullable(),
      /** Only failed, unarchived threads outside routines (the chat's `failedThreads`). */
      failed: z.literal(true).optional(),
    }),
    result: z.object({
      threads: z.array(thread),
      next: z.string().min(1).max(256).nullable(),
    }),
  },
  "thread/unsubscribe": { params: z.object({ threadId: id }), result: empty },
  /**
   * Deletes the thread with its history, its files, its background tasks and its search entries,
   * for good; a branch also leaves the line under its source message. What the thread sent to the chat
   * stays there. An agent's chat goes only with its agent or `agent/resetChat`.
   */
  "thread/delete": { params: z.object({ threadId: id }), result: empty },
  /**
   * Sends the first message of a fresh thread or a branch (`parent`). With `chat`,
   * the member starts a thread by posting its opening message to the chat.
   */
  "thread/start": {
    params: withFiles(
      {
        submissionId: id,
        /** The agent the thread is for. */
        agentId: id,
        /** Override the source thread's choice or, for a fresh thread, the agent default. */
        selection: modelSelection.optional(),
        /**
         * Continue in thread from a message of this agent, through that message. Omit both this
         * and `chat` for fresh work, which starts without a transcript.
         */
        parent: messageRef.optional(),
        /** With `parent`: the message goes to the chat as well, as a message of its own there. */
        alsoToChat: z.literal(true).optional(),
        /**
         * Start a thread, in place of `parent`: the agent's chat the message goes to
         * as the first message of the new thread. The thread hangs on it there and its agent answers
         * it; no turn of the chat does (`startedThread`).
         */
        chat: id.optional(),
      },
      true,
    ),
    result: submissionAccepted,
  },
  /**
   * A message sent while the turn `turnId` ran, as the member saw it, is a follow-up: of that turn
   * while it runs, a steer or with `queue` a queued message; given back when Stop ended it; and
   * otherwise a message of its own. The result names the turn that holds it.
   */
  "turn/start": {
    params: z.union([
      withFiles(turnStart),
      // A forward without a note, as Slack sends one, and one sent again.
      z.object({
        ...turnStart,
        text: z.literal(""),
        attachments: attachmentIds.optional(),
        forward: turnStart.forward.unwrap(),
      }),
      z.object({
        ...turnStart,
        text: z.literal(""),
        attachments: attachmentIds.optional(),
        forwardAgain: id,
      }),
    ]),
    result: submissionAccepted,
  },
  /** Send now: a waiting queued message joins the turn `turnId` at its next step, if it still runs. */
  "followUp/steer": {
    params: z.object({ threadId: id, itemId: id, turnId: id }),
    result: empty,
  },
  /** The member withdraws a waiting or returned follow-up: Withdraw and Remove. */
  "followUp/withdraw": {
    params: z.object({ threadId: id, itemId: id }),
    result: empty,
  },
  /**
   * Edit: a waiting follow-up is `returned`, so it is not sent, for the app to copy into its input
   * field; a repeat after a lost answer succeeds again.
   */
  "followUp/return": {
    params: z.object({ threadId: id, itemId: id }),
    result: empty,
  },
  /**
   * The member deletes their own sent message, a `userMessage` of the thread, in the chat or a
   * thread, also while a turn runs: it becomes `deleted` wherever it was sent, and the
   * agent is no longer sent it from its next request on. A repeat succeeds again.
   */
  "message/delete": {
    params: z.object({ threadId: id, itemId: id }),
    result: empty,
  },
  "turn/interrupt": {
    /** A turn by its ID, or the turn of a submission whose answer the client does not have yet. */
    params: z.union([
      z.object({ threadId: id, turnId: id }),
      z.object({ submissionId: id }),
    ]),
    result: stopOutcome,
  },
  /**
   * An empty Send: a turn without a message, in which the agent goes on from where the thread
   * stands, a reply the member stopped included. Fails with `thread_busy` while a turn runs.
   */
  "turn/resume": {
    params: z.object({ threadId: id }),
    result: submissionAccepted,
  },
  "thread/update": {
    params: z.strictObject({
      threadId: id,
      /** The member's title (Rename thread): the host never replaces it with one it makes. */
      title: title.optional(),
      /**
       * Mark as unread marks the thread’s newest reply in Activity unread again, so
       * `unreadFrom` points at that reply.
       */
      unread: z.literal(true).optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
    }),
    result: z.object({ thread }),
  },
  /**
   * Starts a turn that compacts the thread: the pointer pass, then a summary. Fails with
   * `thread_busy` while a turn runs.
   */
  "thread/compact": {
    params: z.object({ threadId: id }),
    result: submissionAccepted,
  },

  /**
   * The messages that hold every word of `query` (of `MIN_SEARCH_WORD` characters or more), each as
   * a word or the start of one, in any case and with or without accents: of the agent `agentId`
   * (its chat and its other threads), or of every thread. Newest first, `limit` at a time; `before`
   * is the `next` of the page before.
   */
  "message/search": {
    params: z.object({
      query: z.string().min(1).max(MAX_QUERY_LENGTH),
      agentId: id.optional(),
      before: searchCursor.optional(),
      limit: z.int().min(1).max(MAX_SEARCH_MATCHES),
    }),
    result: z.object({
      matches: z.array(messageMatch).max(MAX_SEARCH_MATCHES),
      /**
       * How many messages match in all, counted up to `MAX_SEARCH_TOTAL`, on the first page; null
       * on a page after it.
       */
      total: z.int().nonnegative().max(MAX_SEARCH_TOTAL).nullable(),
      /** The cursor for the page after this one; null on the last page. */
      next: searchCursor.nullable(),
    }),
  },

  /**
   * The threads whose title holds every word of `query`, as `message/search` matches a
   * message's words: of the agent `agentId`, or of every agent. Newest thread first, `limit` at a
   * time; `before` is the `next` of the page before.
   */
  "thread/search": {
    params: z.object({
      query: z.string().min(1).max(MAX_QUERY_LENGTH),
      agentId: id.optional(),
      before: searchCursor.optional(),
      limit: z.int().min(1).max(MAX_TITLE_MATCHES),
    }),
    result: z.object({
      threads: z.array(thread).max(MAX_TITLE_MATCHES),
      /** The cursor for the page after this one; null on the last page. */
      next: searchCursor.nullable(),
    }),
  },

  "agent/list": {
    params: empty,
    result: z.object({ agents: z.array(agent) }),
  },
  /**
   * Creates an agent, its computer and its empty chat; fails, with no agent, when the computer
   * cannot be made.
   */
  "agent/create": {
    params: z.strictObject({
      name: title,
      instructions: instructions.optional(),
      /** The colour after the newest agent's when absent. */
      color: agentColor.optional(),
      /**
       * When absent, the default if it is shown and can run an agent, else the first model in
       * `model/list` that is and can (the README's `agent/create`).
       */
      selection: modelSelection.optional(),
    }),
    result: z.object({ agent }),
  },
  /**
   * Changes what is given; `primary: true` makes it the primary agent in place of the one before.
   * Hiding or archiving the primary agent fails.
   */
  "agent/update": {
    params: z.strictObject({
      agentId: id,
      /** Replace the standing document. An empty string clears it. */
      instructions: instructions.optional(),
      /** Only the named controls change. */
      features: agentFeatures.partial().strict().optional(),
      name: title.optional(),
      color: agentColor.optional(),
      selection: modelSelection.optional(),
      /** Where its chat and threads compact on their own, from each one's next request. */
      compactAt: compactAt.nullable().optional(),
      pinned: z.boolean().optional(),
      hidden: z.boolean().optional(),
      archived: z.boolean().optional(),
      /**
       * `false` reads its chat to the end; `true`, Mark as unread, puts the read position before
       * the chat's newest message, and fails with `invalid_params` when the chat has none.
       */
      unread: z.boolean().optional(),
      primary: z.literal(true).optional(),
    }),
    result: z.object({ agent }),
  },
  /** The member opened the agent: its chat is read to the end, so it is no longer unread or failed. */
  "agent/open": {
    params: z.object({ agentId: id }),
    result: z.object({ agent }),
  },
  /**
   * The member opened the thread, also again while it shows: it is no longer
   * `failed`, which a `thread/updated` tells every client.
   */
  "thread/open": {
    params: z.object({ threadId: id }),
    result: empty,
  },
  /**
   * The Activity tab's rows, newest first, `limit` at a time; `before` is the `next` of the page
   * before. `unread` counts the unread rows as `activity/updated` does.
   */
  "activity/list": {
    params: z.object({
      before: z.int().positive().optional(),
      limit: z.int().min(1).max(MAX_ACTIVITY_PAGE),
    }),
    result: z.object({
      activities: z.array(activity).max(MAX_ACTIVITY_PAGE),
      /** The cursor for the page after this one; null on the last page. */
      next: z.int().positive().nullable(),
      unread: unreadActivity,
    }),
  },
  /**
   * Marks rows read: the one row the member saw arrive (`id`); or those of the thread the member
   * opened (`threadId`), or all with Mark all as read (null), up to `through`, so one that arrived
   * since the member looked stays unread.
   */
  "activity/read": {
    params: activityRead,
    result: z.object({ unread: unreadActivity }),
  },
  /**
   * Resets the agent's chat, as Grok Bot does: the chat and every thread of the agent are deleted,
   * with their files and background tasks, and the agent gets a new empty chat (`chatId`). Its memory, skills, settings and the files in its computer stay. Fails with
   * `thread_busy` while a turn of its chat or threads runs.
   */
  "agent/resetChat": {
    params: z.object({ agentId: id }),
    result: z.object({ agent }),
  },
  /**
   * Removes the agent's computer, then deletes the agent, its threads and its files; fails for the
   * primary agent.
   */
  "agent/delete": {
    params: z.object({ agentId: id }),
    result: empty,
  },
  /** Keeps a file for a later `thread/start` or `turn/start` to attach. */
  "file/upload": {
    params: z.object({
      agentId: id,
      name: file.shape.name,
      /** Such as the browser's `File.type`; empty when unknown. */
      mediaType: z.string().max(255),
      data: fileData,
    }),
    result: z.object({ file }),
  },
  /** An attached or shared file's bytes, as they were when it was attached or shared. */
  "file/read": {
    params: z.object({ fileId: id }),
    result: z.object({ file, data: z.base64() }),
  },
  /**
   * Answers one of the thread's open requests; the answer reaches the agent as a message, in its
   * running turn or in one it wakes for.
   */
  "request/answer": {
    params: z.object({
      threadId: id,
      requestId: id,
      answer: requestAnswer,
      /** The member's name as their app shows it, which the card keeps. */
      by: settledBy.optional(),
    }),
    result: empty,
  },
  /** The member closes one open request unanswered; the agent is told so as a message. */
  "request/close": {
    params: z.object({ threadId: id, requestId: id, by: settledBy.optional() }),
    result: empty,
  },
  /**
   * Close all: the member closes unanswered the requests the client listed, those still open,
   * never one asked since; in one go, so each thread's agent wakes once for them.
   */
  "request/closeAll": {
    params: z.object({
      requests: z
        .array(z.object({ threadId: id, requestId: id }))
        .min(1)
        .max(MAX_REQUEST_PAGE),
      by: settledBy.optional(),
    }),
    result: empty,
  },
  /**
   * The open cards of the threads `threadIds` that are not archived, in the order asked, at most
   * `MAX_REQUEST_PAGE` a page: what the desktop's Close all reads for the threads it lists.
   * `thread` is a thread's title, null for a chat.
   */
  "request/list": {
    /** `after`: the `next` of the page before; absent for the first page. */
    params: z.object({
      threadIds: z.array(id).min(1).max(MAX_LISTED_THREADS),
      after: z.int().nonnegative().optional(),
    }),
    result: z.object({
      /** The `after` of the next page; null on the last. */
      next: z.int().nonnegative().nullable(),
      requests: z.array(
        z.object({
          threadId: id,
          thread: title.nullable(),
          turnId: id,
          item: requestItem,
        }),
      ),
    }),
  },
  /** The agent's routines, oldest first, each with its next and its newest run. */
  "routine/list": {
    params: z.object({ agentId: id }),
    result: z.object({ routines: z.array(routine).max(MAX_ROUTINES) }),
  },
  /**
   * A page of the routine's run history, newest first: the first `ROUTINE_RUNS_PAGE`, or
   * those after the run `before` (the last of the page before); `more` while older runs follow.
   */
  "routine/runs": {
    params: z.object({ routineId: id, before: id.optional() }),
    result: z.object({
      runs: z.array(routineRun).max(ROUTINE_RUNS_PAGE),
      more: z.boolean(),
    }),
  },
  /** Pause or Resume: a resumed routine waits for its next scheduled time. */
  "routine/update": {
    params: z.object({ routineId: id, paused: z.boolean() }),
    result: z.object({ routine }),
  },
  /**
   * Test and Run now each start a real turn in the routine's thread.
   * Fails with `thread_busy` while a run of the routine runs; a run past the hourly caps is
   * recorded failed and returned so.
   */
  "routine/run": {
    params: z.object({
      routineId: id,
      /** Run now on this missed line, which then names the run it started (`rerun`). */
      missedRunId: id.optional(),
    }),
    result: z.object({ run: routineRun }),
  },
  /**
   * Deletes the routine, its history and its thread. Quotes already in chat stay there.
   * Fails with `thread_busy` while a run is in progress.
   */
  "routine/delete": {
    params: z.object({ routineId: id }),
    result: empty,
  },
  /**
   * The member stops one of the thread's background tasks; the agent is told so. Answers once it
   * ended; a task that already ended stays as it is.
   */
  "task/stop": {
    params: z.object({ threadId: id, taskId: id }),
    result: empty,
  },
  /** Stop all: the member stops every running background task of the thread. */
  "task/stopAll": {
    params: z.object({ threadId: id }),
    result: empty,
  },
  /**
   * A page of the thread's background tasks, newest first: the first (`after` null) every running
   * one and the newest `MAX_LISTED_TASKS` ended, each later one the next `MAX_LISTED_TASKS` ended
   * before the task `after`, the cursor `next` gives; `next` is null after the last page.
   */
  "task/list": {
    params: z.object({ threadId: id, after: id.nullable() }),
    result: z.object({
      tasks: z.array(z.object({ turnId: id, item: taskItem })),
      next: id.nullable(),
    }),
  },
  /**
   * What a background command printed so far, from its log in the agent's computer; a log longer
   * than `MAX_BODY_LENGTH` as its preview (`bodyPreview`). Fails with `not_found` for a server call,
   * which has no log, and once a command's log is gone.
   */
  "task/output": {
    params: z.object({ threadId: id, taskId: id }),
    result: z.object({ output: z.string() }),
  },
  /** The member's standing Instructions, empty until set. */
  "instructions/read": {
    params: z.object({ agentId: id }),
    result: z.object({ text: instructions }),
  },
  /** The agent's `MEMORY.md` as it is now; empty when there is none. */
  "memory/read": {
    params: z.object({ agentId: id }),
    result: knowledgePreview,
  },
  /** Memory and skill changes newest first, with bounded previews. Pass next as before. */
  "learning/list": {
    params: z.object({ agentId: id, before: z.int().positive().optional() }),
    result: z.object({
      changes: z.array(learningChange),
      next: z.int().positive().nullable(),
    }),
  },
  /** Undo the whole save only while all the affected files match it. */
  "learning/undo": {
    params: z.object({ agentId: id, id: z.int().positive() }),
    result: empty,
  },
  /** One page starting after the last folder examined, or just the named skill. */
  "skill/list": {
    params: z.object({
      agentId: id,
      after: skillCursor.optional(),
      name: skill.shape.name.optional(),
    }),
    result: z.object({ skills: z.array(skill), next: skillCursor.optional() }),
  },
  /** The named skill's SKILL.md, including the front matter. */
  "skill/read": {
    params: z.object({ agentId: id, name: skill.shape.name }),
    result: knowledgePreview,
  },
  "skill/remove": {
    params: z.object({ agentId: id, name: skill.shape.name }),
    result: empty,
  },
  "mcpServer/list": {
    params: z.object({ agentId: id }),
    result: z.object({ servers: z.array(mcpServer) }),
  },
  /** Saves the server, tries to connect, and answers with the outcome. */
  "mcpServer/add": {
    params: z.object({
      agentId: id,
      name: mcpServerName,
      transport: z.discriminatedUnion("type", [
        z.object({
          type: z.literal("http"),
          url: mcpUrl,
          headers: secretValues,
          /** The member's own OAuth client: its ID, and a secret for a confidential client. */
          oauthClient: z
            .object({
              id: z.string().min(1).max(1024),
              secret: z.string().min(1).max(8192).nullable(),
            })
            .nullable(),
        }),
        z.object({
          type: z.literal("stdio"),
          ...mcpCommand,
          env: secretValues,
        }),
      ]),
    }),
    result: z.object({ server: mcpServer }),
  },
  /** Disconnects the server and deletes it with its secrets and tokens. */
  "mcpServer/remove": {
    params: z.object({ serverId: id }),
    result: empty,
  },
  "mcpServer/setTool": {
    params: z.object({
      serverId: id,
      tool: z.string().min(1).max(MAX_MCP_TOOL_NAME),
      enabled: z.boolean(),
    }),
    result: z.object({ server: mcpServer }),
  },
  /** Starts a browser sign-in that redirects to the app's one-shot loopback listener. */
  "mcpServer/signIn": {
    params: z.object({ serverId: id, redirectUri: z.url().max(2048) }),
    result: z.object({ authorizationUrl: z.url().max(8192) }),
  },
  /** Relays the redirect's query parameters; the host exchanges the code and connects. */
  "mcpServer/signInCallback": {
    params: z.object({
      serverId: id,
      code: z.string().min(1).max(4096),
      state: z.string().min(1).max(1024),
      /** The redirect's `iss` parameter, or null when it had none. */
      iss: z.string().min(1).max(2048).nullable(),
    }),
    result: z.object({ server: mcpServer }),
  },
} as const;

/** Notifications from the runner to the client. */
export const runnerNotifications = {
  "thread/event": z.object({
    threadId: id,
    seq: z.int().positive(),
    event: threadEvent,
  }),
  /**
   * Text streamed into an open item, sent only to the thread's subscribers and never stored: the
   * client sets the item's `text` (a `toolCall`'s `output`) to its first `offset` UTF-16 code units
   * followed by `delta`, and drops a delta for an item it does not hold or with `offset` past the
   * text's end.
   */
  "thread/delta": z.object({
    threadId: id,
    turnId: id,
    itemId: id,
    offset: z.int().nonnegative(),
    delta: z.string().min(1),
  }),
  /** An agent was created, renamed or changed state; sent to every connection. */
  "agent/updated": z.object({
    agent,
    /** Discard open reply inspections for this agent after clearing memory or removing a skill. */
    sourcesErased: z.literal(true).optional(),
  }),
  /** Models were switched on or off (`model/setShown`), each as it is now; sent to every connection. */
  "model/updated": z.object({ models: z.array(model) }),
  /**
   * A provider key or workspace alias changed. What `model/list` answers now, and
   * whether a model can take a turn; sent to every connection.
   */
  "model/listChanged": modelList.extend({
    modelReady: z.boolean(),
  }),
  /** An agent was deleted with its threads; sent to every connection. */
  "agent/deleted": z.object({ agentId: id }),
  /**
   * A routine was made, changed, ran or got its next time; sent to every connection, as an agent's
   * change is.
   */
  "routine/updated": z.object({
    routine,
    /** The run that started, ended or was recorded with this change, for an open history. */
    run: routineRun.optional(),
  }),
  /** A member or the agent deleted a routine. Agent deletion sends only `agent/deleted`. */
  "routine/deleted": z.object({ agentId: id, routineId: id }),
  /**
   * A thread was deleted (`thread/delete`, or with its agent's chat by `agent/resetChat`); sent to
   * every connection. `parent` is the message it hung on, as the thread's own, so a client can
   * drop what it kept for a reply on that message.
   */
  "thread/deleted": z.object({ threadId: id, parent: messageRef.nullable() }),
  /**
   * The Activity tab changed: a row was `added`, a row `changed` (a card's, read, as the card was
   * settled; a reply's, unread, by Mark as unread), rows went `read`, or rows went with their thread
   * or agent; `unread` is the count after it. Sent to every connection.
   */
  "activity/updated": z.object({
    unread: unreadActivity,
    added: activity.optional(),
    changed: activity.optional(),
    read: activityRead.optional(),
  }),
  /**
   * The member deleted a message (`message/delete`): each place it was sent, so a client lets go
   * of what it shows of it, such as a search match; sent to every connection.
   */
  "message/deleted": z.object({ messages: z.array(messageRef).min(1) }),
} as const;

/** The `error.code` of a failed request: JSON-RPC's own codes, then the runner's. */
export const errorCodes = {
  parse_error: -32700,
  invalid_request: -32600,
  method_not_found: -32601,
  invalid_params: -32602,
  internal_error: -32603,
  not_found: -32001,
  thread_busy: -32002,
  thread_archived: -32003,
  submission_conflict: -32004,
  model_unavailable: -32005,
  submission_withdrawn: -32006,
  request_closed: -32007,
  sign_in_failed: -32008,
  text_too_long: -32009,
  not_waiting: -32010,
  follow_ups_full: -32011,
  primary_agent: -32012,
  app_outdated: -32013,
  key_refused: -32014,
  key_unchecked: -32015,
  learning_conflict: -32016,
  alias_name_taken: -32017,
  alias_in_use: -32018,
  alias_limit: -32019,
  alias_busy: -32020,
} as const;

/**
 * What a repeated submission must match to count as the same one: everything except its ID.
 * The runner stores a digest of this string with the accepted submission, so the receipt keeps
 * none of the message's words, and compares it on a repeat; equal digests return the first
 * outcome, different ones fail with `submission_conflict`.
 */
export function submissionPayload(
  submission:
    | { method: "thread/start"; params: ThreadStartParams }
    | { method: "turn/start"; params: TurnStartParams },
): string {
  const { method, params } = submission;
  const attachments = params.attachments ?? [];
  const alsoToChat = params.alsoToChat === true;
  return method === "thread/start"
    ? JSON.stringify([
        method,
        params.agentId,
        params.text,
        attachments,
        params.parent ?? null,
        alsoToChat,
        params.chat ?? null,
        // Keep receipts from before selections valid.
        ...(params.selection === undefined
          ? []
          : [selectionOf(params.selection)]),
      ])
    : JSON.stringify([
        method,
        params.threadId,
        params.text,
        attachments,
        params.turnId ?? null,
        params.queue === true,
        alsoToChat,
        forwardPayload(params),
      ]);
}

/** A send's forward in its payload, by its fields in a fixed order; null without one. */
function forwardPayload({
  forward,
  forwardAgain,
}: TurnStartParams): string[] | null {
  if (forward !== undefined)
    return [
      "forward",
      forward.threadId,
      forward.itemId,
      forward.member.name,
      forward.member.color,
    ];
  return forwardAgain === undefined ? null : ["forwardAgain", forwardAgain];
}

// ---- Types ----

export type RunnerStatus = z.infer<typeof runnerStatus>;
export type ContextCall = z.infer<typeof contextCall>;
export type ContextPart = z.infer<typeof contextPart>;
export type Language = z.infer<typeof language>;
export type Model = z.infer<typeof model>;
export type ReasoningEffort = z.infer<typeof reasoningEffort>;
export type ModelProvider = z.infer<typeof modelProvider>;
export type Agent = z.infer<typeof agent>;
export type AgentColor = z.infer<typeof agentColor>;
export type AgentFile = z.infer<typeof file>;
export type ForwardedMessage = z.infer<typeof forwardedMessage>;
export type Thread = z.infer<typeof thread>;

/**
 * Fresh, branched and routine threads identify the main chat that owns them.
 */
export const isThread = (thread: Pick<Thread, "ownerChatId">): boolean =>
  thread.ownerChatId !== undefined;
export type MessageRef = z.infer<typeof messageRef>;
export type Item = z.infer<typeof item>;
export type Turn = z.infer<typeof turn>;
export type EndedTurn = z.infer<typeof endedTurn>;
export type TurnError = z.infer<typeof turnError>;
export type Reaction = z.infer<typeof reaction>;
export type ThreadEvent = z.infer<typeof threadEvent>;
export type ThreadSnapshot = z.infer<typeof threadSnapshot>;
export type RequestContent = z.infer<typeof requestContent>;
export type RequestAnswer = z.infer<typeof requestAnswer>;
export type CardQuestion = z.infer<typeof cardQuestion>;
export type QuestionAnswer = z.infer<typeof questionAnswer>;
export type RequestItem = z.infer<typeof requestItem>;
export type TaskItem = z.infer<typeof taskItem>;
export type LiveItem = z.infer<typeof liveItem>;
export type FollowUpItem = z.infer<typeof followUpItem>;
export type Skill = z.infer<typeof skill>;
export type LearningChange = z.infer<typeof learningChange>;
export type McpServer = z.infer<typeof mcpServer>;
export type McpServerProposal = z.infer<typeof mcpServerProposal>;
export type MessageMatch = z.infer<typeof messageMatch>;
export type Activity = z.infer<typeof activity>;
export type Routine = z.infer<typeof routine>;
export type RoutineRun = z.infer<typeof routineRun>;
export type ActivityRead = z.infer<typeof activityRead>;
export type ErrorCode = keyof typeof errorCodes;

export type ClientMethod = keyof typeof clientRequests;
export type ClientParams<M extends ClientMethod> = z.infer<
  (typeof clientRequests)[M]["params"]
>;
export type ClientResult<M extends ClientMethod> = z.infer<
  (typeof clientRequests)[M]["result"]
>;
export type RunnerNotificationMethod = keyof typeof runnerNotifications;
export type RunnerNotificationParams<M extends RunnerNotificationMethod> =
  z.infer<(typeof runnerNotifications)[M]>;
/** One notification from the runner: its method and its params. */
export type RunnerNotification = {
  [M in RunnerNotificationMethod]: {
    method: M;
    params: RunnerNotificationParams<M>;
  };
}[RunnerNotificationMethod];
export type ThreadEventParams = RunnerNotificationParams<"thread/event">;
export type ThreadDeltaParams = RunnerNotificationParams<"thread/delta">;
type ThreadStartParams = ClientParams<"thread/start">;
type TurnStartParams = ClientParams<"turn/start">;

/**
 * The item when it is live, else null: live is an item's status, such as an open card, never a
 * second record. Every item type answers here, so a new one does not
 * compile until it says whether it can be live; one that can joins `liveItem`, and then the runner's
 * checkpoint (apps/runner/src/state.ts) and the desktop's live list, each a `switch` over `LiveItem`
 * ending in `unhandled`, do not compile until they handle it.
 */
export function whenLive(item: Item): LiveItem | null {
  switch (item.type) {
    case "request":
      return item.status === "open" ? item : null;
    case "task":
      return item.status === "running" ? item : null;
    // A returned one stays offered back, also after a restart, until the member settles it.
    case "followUp":
      return item.status === "waiting" || item.status === "returned"
        ? item
        : null;
    // A tool call and a compaction run only within their turn, which settles them when it ends.
    case "toolCall":
    case "compaction":
    case "wake":
    case "userMessage":
    case "agentMessage":
    case "reasoning":
    case "sharedFile":
    case "memoryChanged":
    case "skillChanged":
    case "skillNotCleared":
    case "routine":
      return null;
    default:
      return unhandled(item);
  }
}

/** The default of a `switch` over every kind of a union: it does not compile while a kind is left. */
export function unhandled(value: never): never {
  throw new Error(`Unhandled kind: ${JSON.stringify(value)}`);
}
