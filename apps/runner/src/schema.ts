// The runner's database schema: the tables and indexes a new database is made with (`SCHEMA`), at
// version `SCHEMA_VERSION`, and the storage steps that bring a member's database from the baseline
// on to it (`STEPS`). The store (store.ts) opens the database and reads and writes it.
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * The oldest version a host carries forward: the schema of the first releases, which members'
 * databases start at. A database older than it, which only a development machine holds, is moved
 * aside (`Store`'s constructor). Never changed, nor its fixture (fixtures/version-62.sql).
 */
export const BASELINE_VERSION = 62;

/**
 * The storage steps, in order: `STEPS[i]` takes a database from version `BASELINE_VERSION + i` to
 * the next, in the transaction that takes it to `SCHEMA_VERSION`, and `SCHEMA` makes the same
 * change for a new database. A change of the schema is a new step at the end, with its test on the
 * database the version before it left (the README's Storage); a step is never changed once merged.
 */
export const STEPS: string[] = [];

/** The schema's version, one more than the baseline for each step. */
export const SCHEMA_VERSION = BASELINE_VERSION + STEPS.length;

/**
 * Registers the SQL functions the store's queries and the steps call on `db`, the store's
 * connection or a test's that replays the steps: `has_text`, a reply's text as `lastReply` counts
 * it, for a thread's repliers (`repliersOf`).
 */
export function withFunctions(db: DatabaseSync): void {
  db.function("has_text", { deterministic: true }, (text) =>
    typeof text === "string" && text.trim() !== "" ? 1 : 0,
  );
}

/**
 * The `user_version` of the SQLite file at `path`, 0 when there is none, read without writing to
 * the file or its write-ahead log, so a file a host refuses stays exactly as it was: from the
 * header (byte 60, sqlite.org/fileformat.html) while no log holds later commits, else through a
 * read-only connection, which never checkpoints. The log is looked for beside the file a symlink
 * leads to, where SQLite keeps it. A file another process holds is waited for as `locked` in
 * store.ts waits, then refused.
 */
export function storedVersion(path: string): number {
  if (!existsSync(path)) return 0;
  const wal = `${realpathSync(path)}-wal`;
  if (!existsSync(wal) || statSync(wal).size === 0) {
    const header = Buffer.alloc(64);
    const file = openSync(path, "r");
    try {
      readSync(file, header, 0, 64, 0);
    } finally {
      closeSync(file);
    }
    return header.readInt32BE(60);
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return (db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
  } catch (error) {
    if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY
    throw new Error(`Another runner is using ${path}.`, { cause: error });
  } finally {
    db.close();
  }
}

/**
 * A thread's `repliers` as JSON text for the thread whose ID the SQL `thread` gives, by the rule
 * the live updates follow (`withReplier`): the member when a message of theirs that started a turn
 * stays, not a copy sent from a thread, one that started a thread nor one sent into a running turn;
 * the agent when a turn that ended had a reply with text (`has_text`, JavaScript's trim, as
 * `lastReply` reads it), not a result posted from a thread; the one written later first. Each reads
 * its index (`events_opening_messages`, `items_agent_replies`) newest first and stops at the first
 * that counts. `has_text` is `withFunctions`'s.
 */
export const repliersOf = (thread: string) => `(SELECT CASE
    WHEN member IS NULL AND agent IS NULL THEN '[]'
    WHEN agent IS NULL THEN '["member"]'
    WHEN member IS NULL THEN '["agent"]'
    WHEN member > agent THEN '["member","agent"]'
    ELSE '["agent","member"]' END
  FROM (SELECT
    (SELECT seq FROM events
       WHERE thread_id = ${thread} AND type = 'turn/started'
         AND event ->> '$.turn.items[0].type' = 'userMessage'
         AND event ->> '$.turn.items[0].deleted' IS NULL
         AND event ->> '$.turn.items[0].fromThread' IS NULL
         AND event ->> '$.turn.items[0].startedThread' IS NULL
       ORDER BY seq DESC LIMIT 1) AS member,
    (SELECT items.start_seq FROM items
       JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
       JOIN turns ON turns.id = items.turn_id
       WHERE items.thread_id = ${thread} AND items.type = 'agentMessage' AND items.link IS NULL
         AND turns.turn ->> '$.status' <> 'inProgress'
         AND has_text(events.event ->> '$.item.text')
       ORDER BY items.n DESC LIMIT 1) AS agent))`;

/**
 * `Thread.unreadFrom` for the thread whose ID the SQL `thread` gives: the turn of its oldest
 * reply row unread, NULL when none is, read from `activity_unread_replies`.
 */
export const unreadFromOf = (thread: string) => `(SELECT activity ->> '$.turnId'
  FROM activity WHERE thread_id = ${thread} AND read = 0 AND activity ->> '$.kind' = 'reply'
  ORDER BY n LIMIT 1)`;

export const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

-- The log, and the views kept from it: each thread, its turns without their items, and the item
-- index. A thread's turns are in the order they started by rowid, which turns_by_thread's entries
-- end with, so its latest turn and a page of its turns are read from the index without a sort.
CREATE TABLE events (
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  event TEXT NOT NULL,
  PRIMARY KEY (thread_id, seq)
) STRICT;
-- A member's messages that started a turn and count for the thread's repliers (repliersOf): not
-- a deleted one, a copy from a thread nor one that started a thread.
CREATE INDEX events_opening_messages ON events (thread_id, seq)
  WHERE type = 'turn/started' AND event ->> '$.turn.items[0].type' = 'userMessage'
    AND event ->> '$.turn.items[0].deleted' IS NULL
    AND event ->> '$.turn.items[0].fromThread' IS NULL
    AND event ->> '$.turn.items[0].startedThread' IS NULL;

-- Each thread as the protocol's Thread. The threads on a chat's messages are indexed by the chat
-- and by the message; the thread list reads the threads not on a message, which leaves out a quiet
-- routine run's thread (Thread.quiet), and the busy ones on a message or quiet; Waiting on you
-- reads each chat's failed threads on its messages, newest first, a page at a time.
CREATE TABLE threads (id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL, thread TEXT NOT NULL) STRICT;
CREATE INDEX threads_by_agent ON threads (thread ->> '$.agentId');
CREATE INDEX threads_by_activity ON threads (thread ->> '$.archived', thread ->> '$.lastActivityAt' DESC, id);
CREATE INDEX threads_working ON threads (thread ->> '$.agentId')
  WHERE thread ->> '$.activeTurnId' IS NOT NULL;
CREATE INDEX threads_on_messages ON threads (
  thread ->> '$.parent.threadId', thread ->> '$.lastActivityAt' DESC, id
) WHERE thread ->> '$.parent' IS NOT NULL;
CREATE INDEX threads_by_message ON threads (thread ->> '$.parent.itemId')
  WHERE thread ->> '$.parent' IS NOT NULL;
CREATE INDEX threads_not_on_messages ON threads (
  thread ->> '$.archived', thread ->> '$.lastActivityAt' DESC, id
) WHERE thread ->> '$.parent' IS NULL AND thread ->> '$.quiet' IS NULL;
CREATE INDEX threads_busy ON threads (thread ->> '$.archived')
  WHERE (thread ->> '$.parent' IS NOT NULL OR thread ->> '$.quiet' IS NOT NULL)
    AND (thread ->> '$.activeTurnId' IS NOT NULL
      OR thread ->> '$.openCards' > 0 OR thread ->> '$.runningTasks' > 0);
CREATE INDEX threads_failed ON threads (
  thread ->> '$.parent.threadId', thread ->> '$.lastActivityAt' DESC, id
) WHERE thread ->> '$.parent' IS NOT NULL AND thread ->> '$.failed'
  AND NOT (thread ->> '$.archived');

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn TEXT NOT NULL
) STRICT;
CREATE INDEX turns_by_thread ON turns (thread_id);

-- The item index: an item's row points at the event of its first form (start_seq) and of its
-- current form (seq); n is the order items started, which the search index's rows match, and never
-- comes back after a deletion (AUTOINCREMENT), so a compaction's or a request's order stays before
-- every item stored after it; live is whether its current form is live (whenLive); at is when it
-- started, by the runner's clock, which the app's search orders and dates by; link is the item
-- that holds the same message of the member's (linkOf), which a deletion follows, and deleted the
-- deletion's number once the member deleted it (0 while not), the latest of which items_deleted
-- holds last, so the runner reads it at start in one step. The said items that stay
-- (items_shown) are a message's neighbours; the agent's replies that are no result posted from a
-- thread (items_agent_replies) count for the thread's repliers. A thread's cards in the order they opened
-- (items_requests) say which is its newest, which its line marks.
CREATE TABLE items (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  type TEXT NOT NULL,
  start_seq INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  live INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL DEFAULT 0,
  link TEXT,
  deleted INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX items_by_turn ON items (turn_id);
CREATE INDEX items_by_thread ON items (thread_id);
CREATE INDEX items_said ON items (thread_id, n) WHERE type IN ('userMessage', 'agentMessage', 'toolCall');
CREATE INDEX items_live ON items (thread_id, n) WHERE live = 1;
CREATE INDEX items_tasks ON items (thread_id, n) WHERE type = 'task';
CREATE INDEX items_requests ON items (thread_id, n) WHERE type = 'request';
CREATE INDEX items_by_link ON items (link) WHERE link IS NOT NULL;
CREATE INDEX items_deleted ON items (deleted) WHERE deleted > 0;
CREATE INDEX items_shown ON items (thread_id, n)
  WHERE type IN ('userMessage', 'agentMessage', 'toolCall') AND deleted = 0;
CREATE INDEX items_agent_replies ON items (thread_id, n)
  WHERE type = 'agentMessage' AND link IS NULL;

-- The search index: each message's text and each tool output's under its chat's agent,
-- with rowid the item's n, and each chat's title as one row, with rowid the thread's rowid.
CREATE VIRTUAL TABLE search USING fts5(
  agent, message, output,
  content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE titles USING fts5(
  agent, title, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
);
-- The messages alone for \`message/search\`, with prefix indexes for word starts of 2 and 3
-- characters, so a short start reads one list of rows instead of the rows of every word it starts,
-- and each row's agent as one token (its ID without hyphens), so the scope is one list too.
CREATE VIRTUAL TABLE messages USING fts5(
  agent, text, prefix = '2 3',
  content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
);
-- The titles of the threads on a message alone, for \`thread/search\`, with prefix indexes and each
-- row's agent as one token as \`messages\` has, so a page walks no chat's title.
CREATE VIRTUAL TABLE thread_titles USING fts5(
  agent, title, prefix = '2 3',
  content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
);

-- Submission receipts, which keep a digest of their payload, never its text (digestOf), and the
-- withdrawals of submissions a Stop reached first.
CREATE TABLE submissions (
  id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL
) STRICT;
CREATE INDEX submissions_by_thread ON submissions (thread_id);
CREATE TABLE withdrawals (id TEXT PRIMARY KEY) STRICT;

-- The host's agents, their files (thread_id null for an upload not yet sent) and their MCP
-- servers, whose secrets are in the vault (vault.ts); and the models the member
-- switched on or off for the app's model pickers (model/setShown), one row each, a model without a
-- row being as its catalogue entry starts (startsHidden).
CREATE TABLE agents (id TEXT PRIMARY KEY, agent TEXT NOT NULL) STRICT;
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  file TEXT NOT NULL,
  data BLOB NOT NULL,
  thread_id TEXT
) STRICT;
CREATE INDEX files_by_thread ON files (thread_id);
CREATE INDEX files_by_agent ON files (agent_id);
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  server TEXT NOT NULL
) STRICT;
CREATE INDEX mcp_servers_by_agent ON mcp_servers (agent_id);
CREATE TABLE shown_models (model_id TEXT PRIMARY KEY, shown INTEGER NOT NULL) STRICT;

-- What each chat's requests to the model are built from: its prefix and the skills and documents
-- the agent used (Used), with the model it was built for, which sizes its skills list; each prefix
-- that replaced it (replacePrefix), with the order of the newest item then (n), as compactions
-- have, so a thread started later on an older message takes the prefix that message was sent
-- with; the fingerprint of the connector catalogue each prefix and revision was built from, in
-- step with them (n -1 for the first, a revision's n); each turn's notices, and the notice of a
-- changed connector list a turn sent at its start with its catalogue's fingerprint and the turn's
-- place (n, its row in turns); what each tool call returned (ToolResult); its compactions
-- (Compaction), each with the order of the newest item when it was stored (n), so a thread started
-- later on an older message finds the one its message was sent with; its latest model call's
-- numbers (Usage), with the chats whose pause after that call is not settled yet, by its time, which
-- a runner's start reads to count each pause again; what providers returned for continuing it
-- (Continuation), with the order of the first stored item its call's request held and the message
-- a checkpoint repeated in it, which say which deletions it was bound to; and what reaches the
-- agent of its cards and tasks (Delivery), with the indexes of what a claim can take, at a turn's
-- start or during it, of the waiting ones by item, and of those not yet sent to the model, which
-- the fit check of a new model reads.
CREATE TABLE prefixes (thread_id TEXT PRIMARY KEY, instructions TEXT NOT NULL, used TEXT, model TEXT) STRICT;
CREATE TABLE prefix_revisions (
  thread_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  instructions TEXT NOT NULL,
  model TEXT
) STRICT;
CREATE INDEX prefix_revisions_by_thread ON prefix_revisions (thread_id, n);
CREATE TABLE prefix_connectors (
  thread_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  fingerprint TEXT NOT NULL
) STRICT;
CREATE INDEX prefix_connectors_by_thread ON prefix_connectors (thread_id, n);
CREATE TABLE turn_contexts (turn_id TEXT PRIMARY KEY, notices TEXT) STRICT;
CREATE TABLE turn_connectors (
  turn_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  notice TEXT NOT NULL,
  fingerprint TEXT NOT NULL
) STRICT;
CREATE INDEX turn_connectors_by_thread ON turn_connectors (thread_id, n);
CREATE TABLE tool_results (
  item_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  content TEXT NOT NULL,
  step INTEGER NOT NULL,
  call TEXT,
  image BLOB,
  image_type TEXT,
  turn_id TEXT,
  form TEXT,
  size INTEGER,
  call_id TEXT,
  result TEXT,
  note TEXT,
  cut INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX tool_results_by_turn ON tool_results (thread_id, turn_id);
CREATE TABLE compactions (thread_id TEXT NOT NULL, compaction TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX compactions_by_thread ON compactions (thread_id);
CREATE TABLE usage (thread_id TEXT PRIMARY KEY, usage TEXT NOT NULL) STRICT;
CREATE INDEX usage_unsettled ON usage (usage ->> '$.calledAt', thread_id)
  WHERE usage ->> '$.calledAt' IS NOT NULL AND usage ->> '$.pauseSettled' IS NULL;
CREATE TABLE continuations (
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  part INTEGER NOT NULL,
  rule TEXT NOT NULL,
  model TEXT NOT NULL,
  item_id TEXT NOT NULL,
  prefix TEXT NOT NULL,
  data TEXT NOT NULL,
  held_from INTEGER,
  held_latest TEXT,
  PRIMARY KEY (turn_id, step, part)
) STRICT;
CREATE INDEX continuations_by_thread ON continuations (thread_id, model);
CREATE INDEX continuations_by_item ON continuations (item_id, model);
CREATE TABLE deliveries (
  n INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  text TEXT NOT NULL,
  server_id TEXT,
  words INTEGER NOT NULL,
  held INTEGER NOT NULL,
  language TEXT,
  turn_id TEXT,
  after_item TEXT,
  sent INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX deliveries_waiting ON deliveries (thread_id) WHERE turn_id IS NULL;
CREATE INDEX deliveries_claimable ON deliveries (thread_id)
  WHERE turn_id IS NULL AND held = 0;
CREATE INDEX deliveries_claimable_mid_turn ON deliveries (thread_id)
  WHERE turn_id IS NULL AND held = 0 AND server_id IS NULL;
CREATE INDEX deliveries_waiting_by_item ON deliveries (item_id) WHERE turn_id IS NULL;
CREATE INDEX deliveries_by_turn ON deliveries (turn_id);
CREATE INDEX deliveries_unsent ON deliveries (thread_id) WHERE sent = 0;

-- Each command's log while its file is in the agent's computer, with its size once its task
-- ended, and each chat's finished logs' total.
CREATE TABLE logs (
  n INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  item_id TEXT NOT NULL UNIQUE,
  bytes INTEGER
) STRICT;
CREATE INDEX logs_by_thread ON logs (thread_id, n);
CREATE INDEX logs_unfinished ON logs (n) WHERE bytes IS NULL;
CREATE TABLE log_totals (thread_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL) STRICT;

-- The last turn each chat's background review started after (review.ts).
CREATE TABLE reviews (thread_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL) STRICT;

-- Threads on a message. Each fork: its chat and the message's item, the fork's cut, which its
-- requests read the chat up to by reference; whether they still send the chat's continuation data
-- (inherit), and the system messages and tools those were last checked against (checked). The
-- thread's own pointers for the chat's tool outputs are rows of fork_pointers, so a pointer pass in
-- the thread leaves the chat's bytes as they are. A thread started with its own message while its
-- chat's turn ran leaves that turn out (fork_unfinished), so it never reads what the turn adds
-- after it began. A thread whose title is still a placeholder, the first line of its first message
-- or "Greeting", has a row of placeholder_titles with how many of the member's messages joined it
-- since, up to three, the last asked for a title; the row goes once a model gives a real title or
-- the member renames the thread.
CREATE TABLE forks (
  thread_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  inherit INTEGER NOT NULL DEFAULT 1,
  checked TEXT
) STRICT;
CREATE UNIQUE INDEX forks_by_message ON forks (chat_id, item_id);
CREATE TABLE fork_pointers (
  thread_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (thread_id, item_id)
) STRICT;
CREATE TABLE fork_unfinished (thread_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL) STRICT;
CREATE TABLE placeholder_titles (thread_id TEXT PRIMARY KEY, tried INTEGER NOT NULL) STRICT;

-- The Activity tab's rows: each the protocol's Activity without its id (n), its thread's title
-- and read, kept from the log by #noteActivity and deleted with their thread. n never comes back
-- after a deletion (AUTOINCREMENT), so a read up to a row cannot reach a newer one. Pages read by n
-- and the unread count from the partial index, so neither reads more as history grows. A card's row
-- is found by its item, which settling the card writes to (#settleActivity); a thread's unread
-- replies, oldest first, say where they start (unreadFromOf), and its newest read reply is what
-- Mark as unread marks.
CREATE TABLE activity (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  activity TEXT NOT NULL
) STRICT;
CREATE INDEX activity_by_thread ON activity (thread_id);
CREATE INDEX activity_unread ON activity (n) WHERE read = 0;
CREATE INDEX activity_by_item ON activity (thread_id, activity ->> '$.itemId');
CREATE INDEX activity_unread_replies ON activity (thread_id, n)
  WHERE read = 0 AND activity ->> '$.kind' = 'reply';
CREATE INDEX activity_read_replies ON activity (thread_id, n)
  WHERE read = 1 AND activity ->> '$.kind' = 'reply';

-- What deleting a member's message needs: the files each message references (attachments), the
-- copies in agents' computers still to remove (removals), and which item gave each span of a
-- thread's title and last message (thread_texts), several for a title made from several messages.
CREATE TABLE attachments (
  file_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY (file_id, item_id)
) STRICT;
CREATE INDEX attachments_by_item ON attachments (item_id);
CREATE TABLE removals (
  agent_id TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (agent_id, path)
) STRICT;
CREATE TABLE thread_texts (
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_seq INTEGER NOT NULL,
  item_id TEXT
) STRICT;
CREATE INDEX thread_texts_by_span ON thread_texts (thread_id, kind, from_seq);
CREATE INDEX thread_texts_by_item ON thread_texts (item_id) WHERE item_id IS NOT NULL;

-- The reactions to members' messages, one row per message, emoji and author, kept from their
-- reaction/added events as the other views are.
CREATE TABLE reactions (
  n INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (item_id, emoji, agent_id)
) STRICT;
CREATE INDEX reactions_by_turn ON reactions (turn_id);

-- Routines: each with its agent and its next scheduled time, null while paused, so the scheduler
-- finds the next due one in the partial index routines_due, however many routines and runs there
-- are; each routine's runs, the newest MAX_ROUTINE_RUNS that ended kept beside a running one, each
-- with its thread and first turn while it has them, so a deletion lets go of the thread and a turn's
-- end finds its run, and the running ones in a partial index of their own, which a restart settles;
-- each run thread's notice as its run started, its routine and run, the summary a quiet run posted
-- once it needed the member, and whether its run waits on a card, so its line and message follow
-- the thread until it no longer does (run_notices), kept as long as the thread is, whatever happens
-- to the routine or its history, with the runs that wait on a card the member has not answered,
-- which hold their routine, in a partial index; when each run of the last hour started
-- (routine_starts), which the hourly caps count, also across a restart and an agent's deletion; and
-- what a routine keeps apart from its history (routine_state): its streak, the scheduled failure
-- its later failures fold into until a run completes, and the last result of its runs that showed
-- in the chat, with that run's time, which a run's notice names.
CREATE TABLE routines (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  routine TEXT NOT NULL,
  next_at INTEGER
) STRICT;
CREATE INDEX routines_by_agent ON routines (agent_id);
CREATE INDEX routines_due ON routines (next_at) WHERE next_at IS NOT NULL;
CREATE TABLE routine_runs (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  routine_id TEXT NOT NULL,
  thread_id TEXT,
  turn_id TEXT,
  status TEXT NOT NULL,
  run TEXT NOT NULL
) STRICT;
CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, n);
CREATE INDEX routine_runs_by_thread ON routine_runs (thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX routine_runs_running ON routine_runs (n) WHERE status = 'running';
CREATE TABLE run_notices (
  thread_id TEXT PRIMARY KEY,
  notice TEXT NOT NULL,
  routine_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  summary_id TEXT,
  waiting INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX run_notices_waiting ON run_notices (routine_id) WHERE waiting = 1;
CREATE TABLE routine_starts (
  n INTEGER PRIMARY KEY,
  routine_id TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX routine_starts_by_routine ON routine_starts (routine_id, at);
CREATE INDEX routine_starts_at ON routine_starts (at);
CREATE TABLE routine_state (
  routine_id TEXT PRIMARY KEY,
  streak TEXT,
  shown TEXT
) STRICT;
`;
