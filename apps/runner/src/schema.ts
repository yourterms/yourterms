// The runner's database schema: the tables and indexes a new database is made with (`SCHEMA`), at
// version `SCHEMA_VERSION`. The store (store.ts) opens the database and reads and writes it.

/**
 * The schema's version. A database at an older version is moved aside and a new one takes its
 * place (`Store`'s constructor); one at a newer version is refused.
 */
export const SCHEMA_VERSION = 63;

/**
 * A thread's `repliers` as JSON text for the thread whose ID the SQL `thread` gives, by the rule
 * the live updates follow (`withReplier`): the member when a message of theirs that started a turn
 * stays, not a copy sent from a thread, one that started a thread nor one sent into a running turn;
 * the agent when a turn that ended had a reply with text (`has_text`, JavaScript's trim, as
 * `lastReply` reads it), not a result posted from a thread; the one written later first. Each reads
 * its index (`events_opening_messages`, `items_agent_replies`) newest first and stops at the first
 * that counts. `has_text` is the store's (`Store`'s constructor).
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
-- and by the message; the thread list reads the threads not on a message nor a routine's
-- (Thread.routineId), and the busy ones on a message or a routine's; a routine finds its thread by
-- its ID; Waiting on you reads each chat's failed threads on its messages, newest first, a page at
-- a time.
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
) WHERE thread ->> '$.parent' IS NULL AND thread ->> '$.routineId' IS NULL;
CREATE INDEX threads_busy ON threads (thread ->> '$.archived')
  WHERE (thread ->> '$.parent' IS NOT NULL OR thread ->> '$.routineId' IS NOT NULL)
    AND (thread ->> '$.activeTurnId' IS NOT NULL
      OR thread ->> '$.openCards' > 0 OR thread ->> '$.runningTasks' > 0);
CREATE INDEX threads_by_routine ON threads (thread ->> '$.routineId')
  WHERE thread ->> '$.routineId' IS NOT NULL;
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

-- Unread messages from a read position: each turn that said something to the member, with the order
-- of its end in its thread and whether it failed (said_turns, Store.#said), and each conversation
-- the member read, with the order of the newest event it had then (reads), so an agent's unread
-- messages are its chat's said turns after that position, read from their index alone.
CREATE TABLE said_turns (
  turn_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  failed INTEGER NOT NULL
) STRICT;
CREATE INDEX said_turns_by_thread ON said_turns (thread_id, seq);
CREATE TABLE reads (thread_id TEXT PRIMARY KEY, seq INTEGER NOT NULL) STRICT;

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
-- servers, whose secrets have a column of their own that no view reads; and the models the member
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
  server TEXT NOT NULL,
  secrets TEXT NOT NULL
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
-- A sign-in's open rows by their agent and connection, which its capped count reads and one
-- connection's request is found and settled by, so none reads the agent's connections or its other
-- requests; and each conversation's unread rows that open in it, which opening it reads, so the
-- rows that open the agent's details are never scanned again.
CREATE INDEX activity_sign_ins
  ON activity (activity ->> '$.agentId', activity ->> '$.serverId')
  WHERE activity ->> '$.kind' = 'signIn' AND activity ->> '$.status' IS NULL;
CREATE INDEX activity_unread_in_place ON activity (thread_id, n)
  WHERE read = 0 AND activity ->> '$.turnId' IS NOT NULL;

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

-- Routines: each with its agent, its next scheduled time, null while paused, and whether its agent
-- is archived (archived, which the agent's save keeps), so the scheduler finds the next due one in
-- the partial index routines_due, however many routines, runs and archived agents there are; each routine's runs, the newest MAX_ROUTINE_RUNS that ended kept beside a running one, each
-- with the routine's thread and the run's turn there while they have them, so a deletion lets go of
-- the thread and a turn's end finds its run (routine_runs_by_turn), and the running ones in a
-- partial index of their own, which a restart settles; the notice each run's turn started with
-- (run_turns), kept as long as its turn is, whatever happens to the routine or its history; when
-- each run of the last hour started (routine_starts), which the hourly caps count, also across a
-- restart and an agent's deletion; and the last result of its runs that showed in the chat, kept
-- apart from its history (routine_state), which a run's notice names.
CREATE TABLE routines (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  routine TEXT NOT NULL,
  next_at INTEGER,
  archived INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX routines_by_agent ON routines (agent_id);
CREATE INDEX routines_due ON routines (next_at) WHERE next_at IS NOT NULL AND archived = 0;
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
CREATE INDEX routine_runs_by_turn ON routine_runs (turn_id) WHERE turn_id IS NOT NULL;
CREATE TABLE run_turns (turn_id TEXT PRIMARY KEY, notice TEXT NOT NULL) STRICT;
CREATE TABLE routine_starts (
  n INTEGER PRIMARY KEY,
  routine_id TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX routine_starts_by_routine ON routine_starts (routine_id, at);
CREATE INDEX routine_starts_at ON routine_starts (at);
CREATE TABLE routine_state (routine_id TEXT PRIMARY KEY, shown TEXT) STRICT;
`;
