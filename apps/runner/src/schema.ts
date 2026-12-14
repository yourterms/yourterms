// The runner's database schema: the tables and indexes a new database is made with (`SCHEMA`), and
// the steps that bring a database from the baseline version on to it (`MIGRATIONS`). The store
// (store.ts) opens the database and reads and writes it.

/**
 * The indexes of what a claim of deliveries can take, at a turn's start or during it, so neither
 * walks past the held deliveries or the finished connections' it skips, and of the waiting ones by
 * item, to release a held one. Version 31's step.
 */
const DELIVERY_INDEXES = `
CREATE INDEX deliveries_claimable ON deliveries (thread_id)
  WHERE turn_id IS NULL AND held = 0;
CREATE INDEX deliveries_claimable_mid_turn ON deliveries (thread_id)
  WHERE turn_id IS NULL AND held = 0 AND server_id IS NULL;
CREATE INDEX deliveries_waiting_by_item ON deliveries (item_id) WHERE turn_id IS NULL;`;

/**
 * Threads on a message, version 32's step. Each fork: its chat and the message's
 * item, the fork's cut, which its requests read the chat up to by reference; whether they still
 * send the chat's continuation data (inherit), and the system messages and tools those were last
 * checked against (checked). The thread's own pointers for the chat's tool outputs are rows of
 * fork_pointers, so a pointer pass in the thread leaves the chat's bytes as they are. A chat keeps
 * every compaction, each with the order of the newest item when it was stored (n), so a thread
 * started later on an older message finds the one its message was sent with. The threads on a
 * chat's messages are indexed by the chat and by the message.
 */
const THREADS = `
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
ALTER TABLE compactions ADD COLUMN n INTEGER NOT NULL DEFAULT 0;
CREATE INDEX threads_on_messages ON threads (
  thread ->> '$.parent.threadId', thread ->> '$.lastActivityAt' DESC, id
) WHERE thread ->> '$.parent' IS NOT NULL;
CREATE INDEX threads_by_message ON threads (thread ->> '$.parent.itemId')
  WHERE thread ->> '$.parent' IS NOT NULL;
CREATE INDEX threads_not_on_messages ON threads (
  thread ->> '$.archived', thread ->> '$.lastActivityAt' DESC, id
) WHERE thread ->> '$.parent' IS NULL;
CREATE INDEX threads_busy ON threads (thread ->> '$.archived')
  WHERE thread ->> '$.parent' IS NOT NULL AND (thread ->> '$.activeTurnId' IS NOT NULL
    OR thread ->> '$.openCards' > 0 OR thread ->> '$.runningTasks' > 0);`;

/** The tables and indexes deleting a member's message adds, in the schema and in its step. */
const DELETION_ITEM_INDEXES = `
CREATE INDEX items_by_link ON items (link) WHERE link IS NOT NULL;
CREATE INDEX items_shown ON items (thread_id, n)
  WHERE type IN ('userMessage', 'agentMessage', 'toolCall') AND deleted = 0;`;
const DELETION_TABLES = `${DELETION_ITEM_INDEXES}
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
  item_id TEXT,
  PRIMARY KEY (thread_id, kind, from_seq)
) STRICT;
CREATE INDEX thread_texts_by_item ON thread_texts (item_id) WHERE item_id IS NOT NULL;`;

/**
 * A member deletes their own message, version 34's step: each item's `link`, the
 * item that holds the same message, which a deletion follows (`linkOf`), and `deleted`, the
 * deletion's number once deleted, with an index of the said items that stay (`items_shown`); the
 * files each message references (`attachments`) and the copies in agents' computers still to
 * remove (`removals`); which item gave each span of a thread's title and last message
 * (`thread_texts`); what each continuation row's request held (`held_from`, `held_latest`); and
 * receipts that keep a digest of their payload, never its text (`digestOf`). Earlier rows count
 * as holding everything from the start.
 */
const DELETION = `
ALTER TABLE items ADD COLUMN link TEXT;
ALTER TABLE items ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
UPDATE items SET link = (SELECT event ->> '$.item.sentAs' FROM events
  WHERE events.thread_id = items.thread_id AND events.seq = items.seq)
  WHERE type = 'followUp';
UPDATE items SET link = (SELECT event ->> '$.turn.items[0].fromThread.itemId' FROM events
  WHERE events.thread_id = items.thread_id AND events.seq = items.seq
    AND events.type = 'turn/started')
  WHERE type = 'userMessage';
${DELETION_TABLES}
INSERT OR IGNORE INTO attachments (file_id, item_id)
  SELECT file.value ->> '$.id', items.id FROM items
    JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq,
    json_each(events.event, iif(events.type = 'turn/started',
      '$.turn.items[0].attachments', '$.item.attachments')) AS file
  WHERE items.type IN ('userMessage', 'followUp');
INSERT OR IGNORE INTO attachments (file_id, item_id)
  SELECT events.event ->> iif(events.type = 'turn/started',
      '$.turn.items[0].file.id', '$.item.file.id') AS file_id, items.id FROM items
    JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
  WHERE items.type IN ('userMessage', 'followUp') AND file_id IS NOT NULL;
ALTER TABLE continuations ADD COLUMN held_from INTEGER DEFAULT 0;
ALTER TABLE continuations ADD COLUMN held_latest TEXT;
ALTER TABLE submissions RENAME COLUMN payload TO digest;
UPDATE submissions SET digest = payload_digest(digest);`;

/**
 * The Activity tab's rows, version 33's step: each the protocol's Activity
 * without its id (n), its thread's title and read, kept from the log by #noteActivity and deleted
 * with their thread. n never comes back after a deletion (AUTOINCREMENT), so a read up to a row
 * cannot reach a newer one. Pages read by n and the unread count from the partial index, so neither
 * reads more as history grows.
 */
const ACTIVITY = `
CREATE TABLE activity (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  activity TEXT NOT NULL
) STRICT;
CREATE INDEX activity_by_thread ON activity (thread_id);
CREATE INDEX activity_unread ON activity (n) WHERE read = 0;`;

/**
 * The item index, under `name`: an item's row points at the event of its first form (start_seq)
 * and of its current form (seq); n is the order items started, which the search index's rows
 * match, and never comes back after a deletion (AUTOINCREMENT), so a compaction's or a request's
 * order stays before every item stored after it; live is whether its current form is live
 * (whenLive); at is when it started, by the runner's clock, which the app's search orders
 * and dates by; link is the item that holds the same message of the member's (linkOf), which a
 * deletion follows, and deleted the deletion's number once the member deleted it (0 while not).
 */
const ITEMS = (name: string) => `
CREATE TABLE ${name} (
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
) STRICT;`;
const ITEM_INDEXES = `
CREATE INDEX items_by_turn ON items (turn_id);
CREATE INDEX items_by_thread ON items (thread_id);
CREATE INDEX items_said ON items (thread_id, n) WHERE type IN ('userMessage', 'agentMessage', 'toolCall');
CREATE INDEX items_live ON items (thread_id, n) WHERE live = 1;
CREATE INDEX items_tasks ON items (thread_id, n) WHERE type = 'task';`;

/**
 * Each prefix that replaced a chat's own (`replacePrefix`), with the order of the newest item when
 * it did (n), as compactions have: a revision is never changed, so a thread started later on an
 * older message takes the prefix that message was sent with.
 */
const PREFIX_REVISIONS = `
CREATE TABLE prefix_revisions (
  thread_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  instructions TEXT NOT NULL
) STRICT;
CREATE INDEX prefix_revisions_by_thread ON prefix_revisions (thread_id, n);`;

/**
 * The chats and threads whose pause after their latest model call is not settled yet, by the
 * time of that call, which a runner's start reads to count each pause again.
 */
const USAGE_UNSETTLED = `
CREATE INDEX usage_unsettled ON usage (usage ->> '$.calledAt', thread_id)
  WHERE usage ->> '$.calledAt' IS NOT NULL AND usage ->> '$.pauseSettled' IS NULL;`;

/**
 * Version 35's step: items' n never comes back after a deletion, which needs the table made
 * again, and starts above every order a compaction or a request recorded; prefix revisions; and
 * the index of unsettled pauses.
 */
const ITEMS_KEPT = `
${ITEMS("items_next")}
INSERT INTO items_next SELECT n, id, thread_id, turn_id, type, start_seq, seq, live, at, link, deleted
  FROM items;
DROP TABLE items;
ALTER TABLE items_next RENAME TO items;
${ITEM_INDEXES}
${DELETION_ITEM_INDEXES}
INSERT INTO sqlite_sequence (name, seq) SELECT 'items', 0
  WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'items');
UPDATE sqlite_sequence SET seq = max(seq, (SELECT coalesce(max(n), 0) FROM compactions),
  (SELECT coalesce(max(held_from), 0) FROM continuations)) WHERE name = 'items';
${PREFIX_REVISIONS}
${USAGE_UNSETTLED}`;

/**
 * Version 36's step: the thread fields threads on a message added, `parent` and `replies`, in each
 * stored header and each `thread/updated` event that lacks them, as version 30's chats do, which
 * version 32's step left as they were. A header without `parent` is a chat's, so it gets null.
 * Its `replies`, missing or left null by a turn that counted from a missing one, is what the
 * runner counts: its member's messages and the finished turns that ended with a reply. Every
 * event of the thread missing it takes the header's, which the latest one held then.
 */
const THREAD_FIELDS = `
UPDATE threads SET thread = json_set(thread, '$.parent', json('null'))
  WHERE json_type(thread, '$.parent') IS NULL;
UPDATE threads SET thread = json_set(thread, '$.replies',
  (SELECT count(*) FROM items WHERE items.thread_id = threads.id AND items.type = 'userMessage'
     AND items.deleted = 0)
  + (SELECT count(DISTINCT items.turn_id) FROM items
     JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
     JOIN turns ON turns.id = items.turn_id
     WHERE items.thread_id = threads.id AND items.type = 'agentMessage'
       AND turns.turn ->> '$.status' <> 'inProgress'
       AND trim(events.event ->> '$.item.text', char(32, 9, 10, 11, 12, 13)) <> ''))
  WHERE json_type(thread, '$.replies') IS NOT 'integer';
UPDATE events SET event = json_set(event, '$.thread.parent', json('null'))
  WHERE type = 'thread/updated' AND json_type(event, '$.thread.parent') IS NULL;
UPDATE events SET event = json_set(event, '$.thread.replies',
  (SELECT thread ->> '$.replies' FROM threads WHERE threads.id = events.thread_id))
  WHERE type = 'thread/updated' AND json_type(event, '$.thread.replies') IS NOT 'integer';`;

/**
 * The model each prefix was built for, which sizes its skills list, so a turn on another model
 * rebuilds it; null in a row from before, which the next turn rebuilds. Version 37's step.
 */
const PREFIX_MODELS = `
ALTER TABLE prefixes ADD COLUMN model TEXT;
ALTER TABLE prefix_revisions ADD COLUMN model TEXT;`;

/**
 * Version 37's step: the model is the agent's setting, no longer each chat's. Each agent takes its
 * chat's model, and each of its threads on another model takes the agent's, without its meter,
 * which was counted for the other model and is counted again as a client subscribes to the thread;
 * the changed header is the thread's next `thread/updated`, so a client resuming from the sequence
 * before it hears of it.
 */
const MOVED = `thread ->> '$.agentId' IS NOT NULL AND thread ->> '$.modelId' IS NOT
    (SELECT agent ->> '$.modelId' FROM agents WHERE agents.id = threads.thread ->> '$.agentId')`;
const MOVED_HEADER = `json_remove(json_set(thread, '$.modelId',
  (SELECT agent ->> '$.modelId' FROM agents WHERE agents.id = threads.thread ->> '$.agentId')),
  '$.context')`;
const AGENT_MODEL = `${PREFIX_MODELS}
UPDATE agents SET agent = json_set(agent, '$.modelId',
  (SELECT thread ->> '$.modelId' FROM threads WHERE threads.id = agents.agent ->> '$.chatId'));
INSERT INTO events (thread_id, seq, type, event)
  SELECT id, last_seq + 1, 'thread/updated',
    json_object('type', 'thread/updated', 'thread', json(${MOVED_HEADER}))
  FROM threads WHERE ${MOVED};
UPDATE threads SET thread = ${MOVED_HEADER}, last_seq = last_seq + 1 WHERE ${MOVED};`;

/**
 * The indexes a thread's repliers are read from (`repliersOf`), holding only what can count: the
 * turns a member's message started, not a deleted one, a copy from a thread nor one that started a
 * thread, and the agent's
 * messages, not a result posted from a thread (its `link`). The agent's index is on the item
 * index, not the events, because SQLite's JSON functions refuse an item nested past 1,000 levels.
 */
const REPLIER_INDEXES = `
CREATE INDEX IF NOT EXISTS events_opening_messages ON events (thread_id, seq)
  WHERE type = 'turn/started' AND event ->> '$.turn.items[0].type' = 'userMessage'
    AND event ->> '$.turn.items[0].deleted' IS NULL
    AND event ->> '$.turn.items[0].fromThread' IS NULL
    AND event ->> '$.turn.items[0].startedThread' IS NULL;
CREATE INDEX IF NOT EXISTS items_agent_replies ON items (thread_id, n)
  WHERE type = 'agentMessage' AND link IS NULL;`;

/**
 * A thread's `repliers` as JSON text for the thread whose ID the SQL `thread` gives, by the rule
 * the live updates follow (`withReplier`): the member when a message of theirs that started a turn
 * stays, not a copy sent from a thread, one that started a thread nor one sent into a running turn; the agent when a turn
 * that ended had a reply with text (`has_text`, JavaScript's trim, as `lastReply` reads it), not a
 * result posted from a thread; the one written later first. Each reads its index newest first and
 * stops at the first that counts. `has_text` is the store's (`Store`'s constructor).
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
 * Version 38's step, after the agent's model (37): each agent with `default` loses its avatar
 * letter, as initials now come from the name, `default` becomes `primary` and it gains `failed`,
 * not set; each thread header without `repliers` gains them and `openQuestions`, counted from the
 * item index, and each `thread/updated` event lacking them takes the header's, its questions no
 * more than its open cards.
 */
const DESKTOP_FEEDBACK = `${REPLIER_INDEXES}
UPDATE agents SET agent = json_remove(
  json_set(agent, '$.primary', agent -> '$.default', '$.failed', json('false')),
  '$.default', '$.avatar')
  WHERE json_type(agent, '$.default') IS NOT NULL;
UPDATE threads SET thread = json_set(thread,
  '$.repliers', json(${repliersOf("threads.id")}),
  '$.openQuestions', (SELECT count(*) FROM items
    JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
    WHERE items.thread_id = threads.id AND items.live = 1 AND items.type = 'request'
      AND events.event ->> '$.item.request.kind' = 'question'))
  WHERE json_type(thread, '$.repliers') IS NULL;
UPDATE events SET event = json_set(event,
  '$.thread.repliers',
    json((SELECT thread -> '$.repliers' FROM threads WHERE threads.id = events.thread_id)),
  '$.thread.openQuestions', min(event ->> '$.thread.openCards',
    (SELECT thread ->> '$.openQuestions' FROM threads WHERE threads.id = events.thread_id)))
  WHERE type = 'thread/updated' AND json_type(event, '$.thread.repliers') IS NULL;`;

/** The deliveries not yet sent to the model, by thread: the fit check of a new model reads them. */
const UNSENT_DELIVERIES = `
CREATE INDEX IF NOT EXISTS deliveries_unsent ON deliveries (thread_id) WHERE sent = 0;`;

/**
 * Version 39's step: the repliers' indexes hold only what can count (code review of 4 Dec 2026),
 * a result posted from a thread linked to the item it came from as new ones are,
 * the unsent deliveries get an index, and stored previews become the plain text a reply's would
 * now be: each thread whose last message is the agent's takes it again from its newest reply
 * with text (`plain_line`, the store's), and so do the `thread/updated` events that held the old
 * one, and each Activity reply row takes its reply's.
 */
const PLAIN_PREVIEWS = `
UPDATE items SET link = (SELECT events.event ->> '$.item.fromThread.itemId' FROM events
    WHERE events.thread_id = items.thread_id AND events.seq = items.seq)
  WHERE type = 'agentMessage';
DROP INDEX IF EXISTS items_agent_messages;
DROP INDEX IF EXISTS events_opening_messages;
DROP INDEX IF EXISTS items_agent_replies;
${REPLIER_INDEXES}
${UNSENT_DELIVERIES}
CREATE TEMP TABLE previews AS SELECT id, thread ->> '$.lastMessage.text' AS old,
  coalesce(plain_line((SELECT events.event ->> '$.item.text' FROM items
    JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
    JOIN turns ON turns.id = items.turn_id
    WHERE items.thread_id = threads.id AND items.type = 'agentMessage'
      AND turns.turn ->> '$.status' <> 'inProgress' AND has_text(events.event ->> '$.item.text')
    ORDER BY items.n DESC LIMIT 1)), thread ->> '$.lastMessage.text') AS new
  FROM threads WHERE thread ->> '$.lastMessage.author' = 'agent';
UPDATE events SET event = json_set(event, '$.thread.lastMessage.text',
    (SELECT new FROM previews WHERE previews.id = events.thread_id))
  WHERE type = 'thread/updated' AND event ->> '$.thread.lastMessage.author' = 'agent'
    AND event ->> '$.thread.lastMessage.text' =
      (SELECT old FROM previews WHERE previews.id = events.thread_id);
UPDATE threads SET thread = json_set(thread, '$.lastMessage.text',
    (SELECT new FROM previews WHERE previews.id = threads.id))
  WHERE id IN (SELECT id FROM previews);
DROP TABLE previews;
UPDATE activity SET activity = json_set(activity, '$.text', coalesce(plain_line(
    (SELECT events.event ->> '$.item.text' FROM items
      JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
      WHERE items.id = activity.activity ->> '$.itemId')), activity ->> '$.text'))
  WHERE activity ->> '$.kind' = 'reply';`;

/** The unread reply rows by thread, oldest first: where each thread's unread replies start. */
const UNREAD_REPLIES = `
CREATE INDEX IF NOT EXISTS activity_unread_replies ON activity (thread_id, n)
  WHERE read = 0 AND activity ->> '$.kind' = 'reply';`;

/**
 * `Thread.unreadFrom` for the thread whose ID the SQL `thread` gives: the turn of its oldest
 * reply row unread, NULL when none is, read from `activity_unread_replies`.
 */
export const unreadFromOf = (thread: string) => `(SELECT activity ->> '$.turnId'
  FROM activity WHERE thread_id = ${thread} AND read = 0 AND activity ->> '$.kind' = 'reply'
  ORDER BY n LIMIT 1)`;

/**
 * Version 40's step: where each thread's unread replies start (`Thread.unreadFrom`), kept by the
 * host rather than worked out from a client's page of Activity, with the index it is read from,
 * filled into each stored header and each `thread/updated` event, as version 38's step filled the
 * repliers.
 */
const UNREAD_FROM = `${UNREAD_REPLIES}
UPDATE threads SET thread = json_set(thread, '$.unreadFrom', ${unreadFromOf("threads.id")});
UPDATE events SET event = json_set(event, '$.thread.unreadFrom',
    json((SELECT thread -> '$.unreadFrom' FROM threads WHERE threads.id = events.thread_id)))
  WHERE type = 'thread/updated';`;

/**
 * A finished task makes no Activity row any more: those stored before go.
 */
const FAILED_TASK_ROWS = `DELETE FROM activity
  WHERE activity ->> '$.kind' = 'task' AND activity ->> '$.status' = 'completed';`;

/**
 * The open cards of every thread, in the order asked, for `request/list` as version 42 read it: it
 * read as many rows as cards were open, however long the agents' history. Version 44 dropped it.
 */
const OPEN_REQUESTS = `
CREATE INDEX IF NOT EXISTS items_open_requests ON items (n) WHERE live = 1 AND type = 'request';`;

/** A card's Activity row by its item, which settling the card writes to (`#settleActivity`). */
const ACTIVITY_BY_ITEM = `
CREATE INDEX IF NOT EXISTS activity_by_item ON activity (thread_id, activity ->> '$.itemId');`;

/**
 * Cards settled before their rows said how (as Answered on a question's row): each row
 * takes its card's status as the card's current item holds it, so none looks pending.
 */
const SETTLED_CARDS = `${ACTIVITY_BY_ITEM}
UPDATE activity SET activity = json_set(activity, '$.status', (
    SELECT events.event ->> '$.item.status' FROM items
    JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
    WHERE items.thread_id = activity.thread_id AND items.id = activity.activity ->> '$.itemId'))
  WHERE activity ->> '$.kind' IN ('question', 'connect') AND activity ->> '$.status' IS NULL
    AND (SELECT events.event ->> '$.item.status' FROM items
      JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq
      WHERE items.thread_id = activity.thread_id AND items.id = activity.activity ->> '$.itemId')
      IN ('answered', 'closed', 'withdrawn');`;

/**
 * The failed threads on each chat's messages, newest first (`thread/onChat` with `failed`), so
 * Waiting on you reads them a page at a time whatever their number. Version 44's step.
 */
const THREADS_FAILED = `
CREATE INDEX IF NOT EXISTS threads_failed ON threads (
  thread ->> '$.parent.threadId', thread ->> '$.lastActivityAt' DESC, id
) WHERE thread ->> '$.parent' IS NOT NULL AND thread ->> '$.failed'
  AND NOT (thread ->> '$.archived');`;

/**
 * Whether the thread `threads.id`, on a message, waits on the member with a failure: step 44. An
 * unread row of background work that failed; an unread reply row of a turn of its own that failed,
 * whatever came after it; or a latest turn that failed with no reply row, read or not, since
 * nothing says whether the member saw it.
 */
const FAILED_BEFORE = `thread ->> '$.parent' IS NOT NULL AND (
    EXISTS (SELECT 1 FROM activity WHERE activity.thread_id = threads.id AND read = 0
      AND activity ->> '$.kind' = 'task')
    OR EXISTS (SELECT 1 FROM activity JOIN turns ON turns.id = activity ->> '$.turnId'
      WHERE activity.thread_id = threads.id AND activity.read = 0
        AND activity ->> '$.kind' = 'reply' AND turns.turn ->> '$.status' = 'failed')
    OR EXISTS (SELECT 1 FROM (SELECT id, turn ->> '$.status' AS status FROM turns
        WHERE turns.thread_id = threads.id ORDER BY seq DESC LIMIT 1) AS latest
      WHERE latest.status = 'failed' AND NOT EXISTS (SELECT 1 FROM activity
        WHERE activity.thread_id = threads.id AND activity ->> '$.kind' = 'reply'
          AND activity ->> '$.turnId' = latest.id)))`;

/**
 * Version 44's step: each thread's `failed` mark, kept by the host so the window reads it apart
 * from its page of Activity (`FAILED_BEFORE`), and each chat's count of them (`failedThreads`),
 * counted for every chat in one pass over the failed threads' index. Both are filled into each
 * stored header and each `thread/updated` event, as version 40's step filled `unreadFrom`. Close
 * all reads the listed threads' cards from `items_live` now, so the agent-wide index of open cards
 * goes.
 */
const THREAD_FAILED = `${THREADS_FAILED}
DROP INDEX IF EXISTS items_open_requests;
UPDATE threads SET thread = json_set(thread, '$.failed',
  json(CASE WHEN ${FAILED_BEFORE} THEN 'true' ELSE 'false' END), '$.failedThreads', 0);
UPDATE threads SET thread = json_set(thread, '$.failedThreads', counts.n)
  FROM (SELECT thread ->> '$.parent.threadId' AS chat, count(*) AS n
    FROM threads INDEXED BY threads_failed
    WHERE thread ->> '$.parent' IS NOT NULL AND thread ->> '$.failed'
      AND NOT (thread ->> '$.archived')
    GROUP BY chat) AS counts
  WHERE threads.id = counts.chat;
UPDATE events SET event = json_set(event,
    '$.thread.failed', json((SELECT thread -> '$.failed' FROM threads WHERE threads.id = events.thread_id)),
    '$.thread.failedThreads', (SELECT thread ->> '$.failedThreads' FROM threads WHERE threads.id = events.thread_id))
  WHERE type = 'thread/updated';`;

/**
 * Version 45's step: each agent's `compactAt`, null, so its chats compact at their model's limit
 * as before.
 */
const COMPACT_AT = `
UPDATE agents SET agent = json_set(agent, '$.compactAt', NULL);`;

/**
 * Version 46's step: a thread's meter carries the room for the reply and counts against the
 * model's published window, so its rows add up on one base. A stored meter cannot be given that
 * without the catalogue, so each stored header and `thread/updated` event goes without its meter,
 * which is counted again as a client subscribes to the thread (`countMeter` in runner.ts).
 */
const METER_REPLY = `
UPDATE threads SET thread = json_remove(thread, '$.context')
  WHERE json_type(thread, '$.context') IS NOT NULL;
UPDATE events SET event = json_remove(event, '$.thread.context')
  WHERE type = 'thread/updated' AND json_type(event, '$.thread.context') IS NOT NULL;`;

/**
 * Version 47's step: the models the member switched on or off for the app's model pickers
 * (`model/setShown`), one row each; a model without a row is as its catalogue entry starts
 * (`startsHidden`), so a new one takes that. Per host until firms and their settings exist.
 * `IF NOT EXISTS`, as the tests bring a current database marked as an older version through it.
 */
const SHOWN_MODELS = `
CREATE TABLE IF NOT EXISTS shown_models (model_id TEXT PRIMARY KEY, shown INTEGER NOT NULL) STRICT;`;

/**
 * Start a thread: a fork started while its chat's turn ran leaves that turn out, so the
 * thread never reads what the turn adds after it began.
 */
const FORK_UNFINISHED = `
CREATE TABLE IF NOT EXISTS fork_unfinished (thread_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL) STRICT;`;

/**
 * Version 48's step, Start a thread: the forks' unfinished turns (`FORK_UNFINISHED`), and the
 * repliers' index leaving out a chat's message that started a thread, as it leaves out a copy.
 */
const STARTED_THREADS = `${FORK_UNFINISHED}
DROP INDEX IF EXISTS events_opening_messages;
DROP INDEX IF EXISTS items_agent_replies;
${REPLIER_INDEXES}`;

/**
 * Version 49's step: a background task that failed on its own no longer marks its agent failed
 * (the agent heard of it and handled it), so the marks earlier hosts left for one go.
 * A mark stays where the agent's chat has a failed turn since its latest turn on the member's
 * message (one without `woke`, `compact` or `resumed`, which clears the mark as it starts): that
 * turn set it. Any other mark came from a task.
 */
const TASK_FAILURES = `
UPDATE agents SET agent = json_set(agent, '$.failed', json('false'))
  WHERE agent ->> '$.failed' = 1 AND NOT EXISTS (
    SELECT 1 FROM turns failed
      WHERE failed.thread_id = agents.agent ->> '$.chatId'
        AND failed.turn ->> '$.status' = 'failed'
        AND failed.seq >= coalesce((
          SELECT max(message.seq) FROM turns message
            WHERE message.thread_id = failed.thread_id
              AND message.turn ->> '$.woke' IS NULL
              AND message.turn ->> '$.compact' IS NULL
              AND message.turn ->> '$.resumed' IS NULL), 0));`;

/**
 * Version 50's step: the reactions to members' messages, one row per message, emoji and author,
 * apart from the message, kept from their `reaction/added` events as the other views are.
 */
const REACTIONS = `
CREATE TABLE IF NOT EXISTS reactions (
  n INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (item_id, emoji, agent_id)
) STRICT;
CREATE INDEX IF NOT EXISTS reactions_by_turn ON reactions (turn_id);`;

/**
 * Version 51's step, thread titles: the threads on a message whose title is still a
 * placeholder, the first line of their first message or "Greeting", with how many of the member's
 * messages joined the thread since, up to three, the last asked for a title; a row goes once a
 * model gives a real title or the member renames the thread, and a thread from before has none, so
 * its title stays. A made title comes from each message its call read, so `thread_texts` keeps
 * several sources for one change: its key moves to an index. Mark as unread finds a thread's newest
 * reply row read in an index of read reply rows (`activity_read_replies`), as its newest unread one
 * in `activity_unread_replies`, however many card and task rows the thread has, and each header
 * and `thread/updated` event gets `hasReply`, whether such a row exists. `thread/search` reads a
 * titles index of its own (`thread_titles`) that holds only the threads on a message, with prefix
 * indexes and each row's agent as one token as `messages` has, so a page walks no chat's title.
 */
const THREAD_TITLES = `
CREATE TABLE IF NOT EXISTS placeholder_titles (thread_id TEXT PRIMARY KEY, tried INTEGER NOT NULL) STRICT;
CREATE TABLE thread_sources (
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_seq INTEGER NOT NULL,
  item_id TEXT
) STRICT;
INSERT INTO thread_sources SELECT thread_id, kind, from_seq, item_id FROM thread_texts;
DROP TABLE thread_texts;
ALTER TABLE thread_sources RENAME TO thread_texts;
CREATE INDEX thread_texts_by_span ON thread_texts (thread_id, kind, from_seq);
CREATE INDEX thread_texts_by_item ON thread_texts (item_id) WHERE item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS activity_read_replies ON activity (thread_id, n)
  WHERE read = 1 AND activity ->> '$.kind' = 'reply';
UPDATE threads SET thread = json_set(thread, '$.hasReply', json(CASE WHEN EXISTS (
    SELECT 1 FROM activity WHERE activity.thread_id = threads.id
      AND activity ->> '$.kind' = 'reply') THEN 'true' ELSE 'false' END));
UPDATE events SET event = json_set(event, '$.thread.hasReply',
    json((SELECT thread -> '$.hasReply' FROM threads WHERE threads.id = events.thread_id)))
  WHERE type = 'thread/updated';
CREATE VIRTUAL TABLE IF NOT EXISTS thread_titles USING fts5(
  agent, title, prefix = '2 3',
  content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
);
INSERT INTO thread_titles (rowid, agent, title)
  SELECT rowid, replace(coalesce(thread ->> '$.agentId', ''), '-', ''), thread ->> '$.title'
  FROM threads WHERE thread ->> '$.parent' IS NOT NULL;`;

/**
 * Version 52's step, routines: each routine with its agent and its next
 * scheduled time, null while paused, so the scheduler finds the next due one in the partial index
 * `routines_due`, however many routines and runs there are; each routine's runs, the newest
 * `MAX_ROUTINE_RUNS` that ended kept beside a running one, each with its thread and first turn while
 * it has them, so a deletion lets go of the thread and a turn's end finds its run, and the running
 * ones in a partial index of their own, which a restart settles; each run thread's notice as its run
 * started, its routine and run, the summary a quiet run posted once it needed the member, and
 * whether its run waits on a card, so its line and message follow the thread until it no longer
 * does (`run_notices`), kept as long as the thread is, whatever happens to the routine or its history;
 * and when each run of the last hour started (`routine_starts`), which the hourly caps count, also
 * across a restart and an agent's deletion. A quiet run's thread, on no message (`Thread.quiet`),
 * is in the thread list only while it is busy.
 */
const ROUTINES = `
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  routine TEXT NOT NULL,
  next_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS routines_by_agent ON routines (agent_id);
CREATE INDEX IF NOT EXISTS routines_due ON routines (next_at) WHERE next_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS routine_runs (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  routine_id TEXT NOT NULL,
  thread_id TEXT,
  turn_id TEXT,
  status TEXT NOT NULL,
  run TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS routine_runs_by_routine ON routine_runs (routine_id, n);
CREATE INDEX IF NOT EXISTS routine_runs_by_thread ON routine_runs (thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS routine_runs_running ON routine_runs (n) WHERE status = 'running';
CREATE TABLE IF NOT EXISTS run_notices (
  thread_id TEXT PRIMARY KEY,
  notice TEXT NOT NULL,
  routine_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  summary_id TEXT,
  waiting INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS routine_starts (
  n INTEGER PRIMARY KEY,
  routine_id TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS routine_starts_by_routine ON routine_starts (routine_id, at);
CREATE INDEX IF NOT EXISTS routine_starts_at ON routine_starts (at);
DROP INDEX IF EXISTS threads_not_on_messages;
CREATE INDEX threads_not_on_messages ON threads (
  thread ->> '$.archived', thread ->> '$.lastActivityAt' DESC, id
) WHERE thread ->> '$.parent' IS NULL AND thread ->> '$.quiet' IS NULL;
DROP INDEX IF EXISTS threads_busy;
CREATE INDEX threads_busy ON threads (thread ->> '$.archived')
  WHERE (thread ->> '$.parent' IS NOT NULL OR thread ->> '$.quiet' IS NOT NULL)
    AND (thread ->> '$.activeTurnId' IS NOT NULL
      OR thread ->> '$.openCards' > 0 OR thread ->> '$.runningTasks' > 0);`;

/**
 * What a routine keeps apart from its history of 20 lines, which a new database has too: its
 * streak, the scheduled failure its later failures fold into until a run completes, and the last
 * result of its runs that showed in the chat, with that run's time, which a run's notice names; so
 * neither ends when the history drops its line. The runs that wait on a card the member has not
 * answered, which hold their routine, in a partial index of their own.
 */
const ROUTINE_STATE = `
CREATE TABLE IF NOT EXISTS routine_state (
  routine_id TEXT PRIMARY KEY,
  streak TEXT,
  shown TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS run_notices_waiting ON run_notices (routine_id) WHERE waiting = 1;`;

/**
 * Version 53's step: `ROUTINE_STATE`, filled from the history as it stands, and each routine's
 * next time chosen again now that a list or range of hours runs once across a daylight-saving
 * change, as a single time does (`fixedTimeRule` in schedule.ts). A next time saved under the old
 * rule could be the second instance of an autumn change's repeated hour, or skip the time after a
 * spring change's gap. When it is still ahead, it becomes the first time after the step ran, never
 * one before the routine's last save or resume, which no column keeps: a slot may be skipped, none
 * is made up (`routine_next_at`, the store's function, `reconciledNext`). One already passed stays,
 * for the start's rule on times the host was off at.
 */
const ROUTINE_TIMES = `${ROUTINE_STATE}
INSERT OR REPLACE INTO routine_state (routine_id, streak, shown)
  SELECT id,
    (SELECT CASE WHEN status = 'failed' THEN run END FROM routine_runs
      WHERE routine_runs.routine_id = routines.id
        AND (status = 'completed' OR (status = 'failed' AND run ->> '$.manual' IS NULL))
      ORDER BY n DESC LIMIT 1),
    (SELECT json_object('at', run -> '$.at', 'result', run ->> '$.result') FROM routine_runs
      WHERE routine_runs.routine_id = routines.id
        AND status IN ('completed', 'failed') AND run ->> '$.message' IS NOT NULL
        AND run ->> '$.result' IS NOT NULL
      ORDER BY n DESC LIMIT 1)
  FROM routines;
UPDATE routines SET routine = json_remove(routine, '$.capped', '$.waiting');
UPDATE routines SET next_at = routine_next_at(routine ->> '$.schedule', routine ->> '$.timeZone', next_at)
WHERE next_at IS NOT NULL;`;

/**
 * Version 54's step changes no data: the version keeps a runner of version 53 or older, which cannot
 * read a turn interrupted with `time_limit` (a routine's run stopped at its hour), from opening the
 * database.
 */
const RUN_TIME_LIMITS = "";

/**
 * Version 55's step, for the connector bridge: the fingerprint of the connector catalogue each
 * prefix and prefix revision was built from, in step with `prefixes` (n -1) and `prefix_revisions`
 * (their n), as a compaction keeps its own in its record; and the notice of a changed connector
 * list a turn sends at its start, with its catalogue's fingerprint and the turn's place (n, its row
 * in `turns`), so a chat's latest is one indexed read. None for what was stored before the bridge.
 * `IF NOT EXISTS`, as the tests bring a current database marked as an older version through it.
 */
const TURN_CONNECTORS = `
CREATE TABLE IF NOT EXISTS prefix_connectors (
  thread_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  fingerprint TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS prefix_connectors_by_thread ON prefix_connectors (thread_id, n);
CREATE TABLE IF NOT EXISTS turn_connectors (
  turn_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  notice TEXT NOT NULL,
  fingerprint TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS turn_connectors_by_thread ON turn_connectors (thread_id, n);`;

/**
 * The schema a new database is created with, at version `SCHEMA_VERSION`. A database from version
 * `BASELINE_VERSION` on is brought to it by the steps after its version (`MIGRATIONS`, each from
 * the version before it), keeping its data; an older one holds only chats from before the
 * agents-only app and is moved aside (`Store`'s constructor).
 */
export const SCHEMA_VERSION = 55;
export const BASELINE_VERSION = 30;
export const MIGRATIONS: Record<number, string> = {
  31: DELIVERY_INDEXES,
  32: THREADS,
  33: ACTIVITY,
  34: DELETION,
  35: ITEMS_KEPT,
  36: THREAD_FIELDS,
  37: AGENT_MODEL,
  38: DESKTOP_FEEDBACK,
  39: PLAIN_PREVIEWS,
  40: UNREAD_FROM,
  41: FAILED_TASK_ROWS,
  42: OPEN_REQUESTS,
  43: SETTLED_CARDS,
  44: THREAD_FAILED,
  45: COMPACT_AT,
  46: METER_REPLY,
  47: SHOWN_MODELS,
  48: STARTED_THREADS,
  49: TASK_FAILURES,
  50: REACTIONS,
  51: THREAD_TITLES,
  52: ROUTINES,
  53: ROUTINE_TIMES,
  54: RUN_TIME_LIMITS,
  55: TURN_CONNECTORS,
};
export const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

-- The log, and the views kept from it: each thread, its turns without their items (with the
-- seq of their turn/started), and the item index (ITEMS).
CREATE TABLE events (
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  event TEXT NOT NULL,
  PRIMARY KEY (thread_id, seq)
) STRICT;
CREATE TABLE threads (id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL, thread TEXT NOT NULL) STRICT;
CREATE INDEX threads_by_agent ON threads (thread ->> '$.agentId');
CREATE INDEX threads_by_activity ON threads (thread ->> '$.archived', thread ->> '$.lastActivityAt' DESC, id);
CREATE INDEX threads_working ON threads (thread ->> '$.agentId')
  WHERE thread ->> '$.activeTurnId' IS NOT NULL;
CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX turns_by_thread ON turns (thread_id);
${ITEMS("items")}
${ITEM_INDEXES}
${REPLIER_INDEXES}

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

CREATE TABLE submissions (
  id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL
) STRICT;
CREATE INDEX submissions_by_thread ON submissions (thread_id);
CREATE TABLE withdrawals (id TEXT PRIMARY KEY) STRICT;
CREATE TABLE projects (id TEXT PRIMARY KEY, project TEXT NOT NULL) STRICT;

-- The host's agents, their files (thread_id null for an upload not yet sent) and their MCP
-- servers, whose secrets have a column of their own that no view reads.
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

-- What each chat's requests to the model are built from: its prefix and the skills and documents
-- the agent used (Used), each turn's project instructions and notices, what each tool call
-- returned (ToolResult), its compactions (Compaction), its latest model call's numbers (Usage),
-- what providers returned for continuing it (Continuation) and what reaches the agent of its
-- cards and tasks (Delivery).
CREATE TABLE prefixes (thread_id TEXT PRIMARY KEY, instructions TEXT NOT NULL, used TEXT) STRICT;
CREATE TABLE turn_contexts (turn_id TEXT PRIMARY KEY, project_instructions TEXT NOT NULL, notices TEXT) STRICT;
CREATE TABLE tool_results (
  item_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  content TEXT NOT NULL,
  step INTEGER,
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
CREATE TABLE compactions (thread_id TEXT NOT NULL, compaction TEXT NOT NULL) STRICT;
CREATE INDEX compactions_by_thread ON compactions (thread_id);
CREATE TABLE usage (thread_id TEXT PRIMARY KEY, usage TEXT NOT NULL) STRICT;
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
  -- The order of the first stored item its call's request held, and the message a checkpoint
  -- repeated in it, which say which deletions it was bound to.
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
CREATE INDEX deliveries_waiting ON deliveries (thread_id) WHERE turn_id IS NULL;${DELIVERY_INDEXES}
CREATE INDEX deliveries_by_turn ON deliveries (turn_id);
${UNSENT_DELIVERIES}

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
${THREADS}${THREADS_FAILED}${FORK_UNFINISHED}
${ACTIVITY}${ACTIVITY_BY_ITEM}
${UNREAD_REPLIES}
${DELETION_TABLES}
${PREFIX_REVISIONS}
${USAGE_UNSETTLED}
${PREFIX_MODELS}
${SHOWN_MODELS}
${REACTIONS}
${THREAD_TITLES}
${ROUTINES}
${ROUTINE_STATE}
${TURN_CONNECTORS}
`;
