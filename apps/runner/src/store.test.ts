// The runner's database through `Store`, on a temporary file: what the views and the live items
// hold against what the log holds, and what deleting a chat leaves.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  Activity,
  Agent,
  Item,
  RequestItem,
  Routine,
  RoutineRun,
  TaskItem,
  Thread,
  ThreadDeltaParams,
  ThreadEventParams,
  Turn,
} from "@yourterms/protocol";
import {
  DEFAULT_AGENT_FEATURES,
  MAX_ROUTINE_RUNS,
  MAX_SIGN_INS,
} from "@yourterms/protocol";
import { describe, expect, test, vi } from "vitest";
import { home, useHost } from "./fixtures/host.ts";
import { scriptedModel } from "./fixtures/scripted-model.ts";
import { claimDeliveries } from "./requests.ts";
import {
  BASELINE_VERSION,
  repliersOf,
  SCHEMA_VERSION,
  STEPS,
  withFunctions,
} from "./schema.ts";
import { lastMessage, Store } from "./store.ts";
import { Secret, Vault } from "./vault.ts";

const { startHost } = useHost("store-test");

const NOW = Date.UTC(2026, 11, 1);

function agent(id: string): Agent {
  return {
    id,
    name: "Assistant",
    color: "amber",
    chatId: `chat-${id}`,
    modelId: "scripted",
    compactAt: null,
    features: DEFAULT_AGENT_FEATURES,
    primary: true,
    pinned: false,
    hidden: false,
    archived: false,
    unread: 0,
    failed: false,
    signIns: 0,
    createdAt: NOW,
  };
}

function thread(id: string, agentId = "a"): Thread {
  return {
    id,
    title: "Hello",
    agentId,
    modelId: "scripted",
    pinned: false,
    archived: false,
    activeTurnId: null,
    openCards: 0,
    openQuestions: 0,
    runningTasks: 0,
    lastMessage: null,
    createdAt: NOW,
    lastActivityAt: NOW,
    parent: null,
    replies: 0,
    repliers: [],
    unreadFrom: null,
    hasReply: false,
    failed: false,
    failedThreads: 0,
  };
}

function turn(id: string): Turn {
  return {
    id,
    submissionId: `submission-${id}`,
    modelId: "scripted",
    items: [{ type: "userMessage", id: `message-${id}`, text: "Hello there" }],
    startedAt: NOW,
    status: "inProgress",
  };
}

/** The question card `id`, open unless `status` says how it was settled. */
function card(
  id: string,
  status: RequestItem["status"] = "open",
  question = `${id}?`,
): RequestItem {
  return {
    type: "request",
    id,
    request: { kind: "question", question, options: [] },
    status,
    answer: null,
  };
}

/** The routine "routine" of the agent "a", with `change`. */
function routine(change: Partial<Routine> = {}): Routine {
  return {
    id: "routine",
    agentId: "a",
    threadId: null,
    name: "Invoices",
    instruction: "List the open invoices.",
    when: "Every 5 minutes",
    schedule: "*/5 * * * *",
    timeZone: "Europe/Brussels",
    report: "every",
    paused: false,
    createdAt: NOW,
    nextRunAt: NOW,
    lastRun: null,
    ...change,
  };
}

/** A delivery of the card or task `itemId`, unclaimed and not held, with `change`. */
function delivery(
  itemId: string,
  change: Partial<Parameters<Store["saveDelivery"]>[1]> = {},
): Parameters<Store["saveDelivery"]>[1] {
  return {
    itemId,
    text: "x",
    serverId: null,
    words: false,
    held: false,
    language: null,
    ...change,
  };
}

/** The store's clock in `storeWithTurn`, which every item it records starts at (`at`). */
const AT = 1_000;

/** A store whose thread `t` has the turn `u` running, and the events and deltas it sent. */
function storeWithTurn() {
  const sent: ThreadEventParams[] = [];
  const deltas: ThreadDeltaParams[] = [];
  const store = new Store(
    join(home, "runner.db"),
    (params) => sent.push(params),
    (params) => deltas.push(params),
    () => AT,
  );
  store.transaction(() => {
    store.append("t", { type: "thread/updated", thread: thread("t") });
    store.append("t", { type: "turn/started", turn: turn("u") });
  });
  return { store, sent, deltas };
}

const failure = new Error("failed before commit");

/**
 * Runs `change` with every store it opens unable to grow its database past `pages`, as on a full
 * disk: the store's connection is the only one that sets its pragmas this way.
 */
function withPageLimit<T>(pages: number, change: () => T): T {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql.includes("PRAGMA busy_timeout"))
      exec.call(this, `PRAGMA max_page_count = ${pages}`);
  };
  try {
    return change();
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
}

/**
 * What the statements the store prepares while `read` runs do: each line of their query plans, as
 * SQLite explains them, and the rows they return.
 */
function readsOf(read: () => void): {
  plans: string[];
  rows: Record<string, unknown>[];
} {
  const prepare = DatabaseSync.prototype.prepare;
  const plans: string[] = [];
  const rows: Record<string, unknown>[] = [];
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    const explained = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all() as {
      detail: string;
    }[];
    plans.push(...explained.map(({ detail }) => detail));
    const statement = prepare.call(this, sql);
    const { get, all } = statement;
    statement.get = ((...values: SQLInputValue[]) => {
      const row = Reflect.apply(get, statement, values);
      if (row !== undefined) rows.push(row);
      return row;
    }) as typeof get;
    statement.all = ((...values: SQLInputValue[]) => {
      const found = Reflect.apply(all, statement, values);
      rows.push(...found);
      return found;
    }) as typeof all;
    return statement;
  };
  try {
    read();
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
  return { plans, rows };
}

/**
 * How many rows the statements the store prepares while `read` runs visit: each row a statement's
 * scan reaches counts once, whatever its filters then keep, so a page that walks past rows it
 * does not return counts them.
 */
function visitsOf(read: () => void): number {
  const prepare = DatabaseSync.prototype.prepare;
  let visits = 0;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    this.function("visit", { deterministic: false }, (_id: unknown) => {
      visits++;
      return 1;
    });
    return prepare.call(this, sql.replaceAll("WHERE ", "WHERE visit(id) AND "));
  };
  try {
    read();
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
  return visits;
}

/**
 * `count` failed threads on the chat `chat`'s messages, all at the same time, written into a new
 * store's database before the store opens it; their IDs in order.
 */
function tiedOnChat(count: number): string[] {
  open().close();
  const ids = Array.from(
    { length: count },
    (_, i) => `t${String(i).padStart(5, "0")}`,
  );
  const db = new DatabaseSync(join(home, "runner.db"));
  const insert = db.prepare(
    "INSERT INTO threads (id, last_seq, thread) VALUES (?, 0, ?)",
  );
  db.exec("BEGIN");
  for (const id of ids)
    insert.run(
      id,
      JSON.stringify({
        ...thread(id),
        lastActivityAt: NOW,
        failed: true,
        ownerChatId: "chat",
        parent: { threadId: "chat", itemId: `m-${id}` },
      }),
    );
  db.exec("COMMIT");
  db.close();
  return ids;
}

/**
 * `count` held deliveries and as many of finished connections, which a claim during a turn skips,
 * then an answer it can take. Call inside a transaction.
 */
function skippedBacklog(store: Store, threadId: string, count: number): void {
  for (let n = 0; n < count; n++) {
    store.saveDelivery(threadId, delivery(`held-${n}`, { held: true }));
    store.saveDelivery(
      threadId,
      delivery(`connected-${n}`, { serverId: "server" }),
    );
  }
  store.saveDelivery(threadId, delivery("answer"));
}

/** A line of the routine "routine"'s history. */
const runLine = (id: string, status: "running" | "missed"): RoutineRun => ({
  id,
  routineId: "routine",
  at: NOW,
  status,
  result: null,
  threadId: null,
  turnId: null,
  message: null,
});

/** Saves `count` missed lines, `missed-0` first. */
function missedLines(store: Store, count: number): void {
  for (let n = 0; n < count; n++)
    store.saveRun(runLine(`missed-${n}`, "missed"));
}

/** Saves `count` quiet runs that completed and showed nothing in the chat, `quiet-0` first. */
function quietLines(store: Store, count: number): void {
  for (let n = 0; n < count; n++)
    store.saveRun({
      ...runLine(`quiet-${n}`, "missed"),
      status: "completed",
      result: "No invoice is overdue.",
      quiet: true,
    });
}

/** Every line of the routine "routine"'s history, newest first. */
const allRuns = (store: Store) => store.runs("routine", MAX_ROUTINE_RUNS).runs;

/**
 * The version fixtures/version-62.sql is at, written here rather than read from
 * `BASELINE_VERSION`, so raising the baseline fails the tests instead of relabelling the fixture.
 */
const FIXTURE_VERSION = 62;

/**
 * Makes the database a host of `version` left, at the store's path: a member's database at the
 * baseline (fixtures/version-62.sql) taken through the steps up to `version`, on a connection with
 * the store's SQL functions, and marked with the version those steps reach.
 */
function databaseAt(version: number): void {
  // Not defensive, so the full-text tables' shadow tables take their rows.
  const db = new DatabaseSync(join(home, "runner.db"), { defensive: false });
  withFunctions(db);
  db.exec(
    readFileSync(new URL("fixtures/version-62.sql", import.meta.url), "utf8"),
  );
  const steps = STEPS.slice(0, version - FIXTURE_VERSION);
  for (const step of steps) db.exec(step);
  db.exec(`PRAGMA user_version = ${FIXTURE_VERSION + steps.length}`);
  db.close();
}

/** A version-62 routine in the fixture's chat. Its next time was a column of its own. */
function routineAt62() {
  databaseAt(62);
  const db = new DatabaseSync(join(home, "runner.db"));
  const { agentId, chatId } = db
    .prepare(
      "SELECT id AS agentId, agent ->> '$.chatId' AS chatId FROM agents WHERE agent ->> '$.primary'",
    )
    .get() as { agentId: string; chatId: string };
  const {
    threadId: _,
    nextRunAt,
    lastRun: __,
    ...saved
  } = routine({ agentId });
  db.prepare("INSERT INTO routines VALUES ('routine', ?, ?, ?)").run(
    agentId,
    JSON.stringify(saved),
    nextRunAt,
  );
  return { db, agentId, chatId };
}

/**
 * The SQL text's tokens without its comments and spacing, each quoted string or name whole, so
 * `ALTER TABLE`'s rewrite of a table's text (the new column after a comma before its closing
 * parenthesis) reads as the same table written in one statement.
 */
function tokensOf(sql: string | null): string[] | undefined {
  return sql
    ?.match(
      /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\w$.]+|\S/g,
    )
    ?.filter((token) => !token.startsWith("--") && !token.startsWith("/*"));
}

/**
 * The schema of the database at `path`, and its version: every object (table, index, trigger,
 * view, full-text table) by the tokens of the text that made it, so each of its clauses counts
 * (types, defaults, collations, generated expressions, keys, CHECK and other constraints, an
 * index's expressions and WHERE); each ordinary table also by what SQLite reads of it (its kind,
 * columns and foreign keys), and each index by its columns.
 */
function schemaOf(path: string) {
  const db = new DatabaseSync(path);
  const all = (sql: string) => db.prepare(sql).all();
  const objects = (
    all(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name",
    ) as {
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }[]
  ).map(({ type, name, tbl_name, sql }) => {
    const table = type === "table" && !sql?.startsWith("CREATE VIRTUAL TABLE");
    return {
      type,
      name,
      on: tbl_name,
      tokens: tokensOf(sql),
      ...(table && {
        kind: all(`SELECT * FROM pragma_table_list('${name}')`),
        columns: all(`SELECT * FROM pragma_table_xinfo('${name}')`),
        foreignKeys: all(`SELECT * FROM pragma_foreign_key_list('${name}')`),
      }),
      ...(type === "index" && {
        columns: all(`SELECT * FROM pragma_index_xinfo('${name}')`),
      }),
    };
  });
  const version = db.prepare("PRAGMA user_version").get();
  db.close();
  return { objects, version };
}

/** Each file's bytes, or null for one that does not exist. */
function filesAt(paths: string[]): (Buffer | null)[] {
  return paths.map((path) => (existsSync(path) ? readFileSync(path) : null));
}

/**
 * Puts at `path` the database `make` builds, its commits all still in its write-ahead log, as a
 * host that stopped without closing it leaves it: its file's own header still says version 0.
 */
function withPendingLog(path: string, make: (db: DatabaseSync) => void) {
  const scratch = join(home, "scratch.db");
  const db = new DatabaseSync(scratch, { defensive: false });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
  make(db);
  copyFileSync(scratch, path);
  copyFileSync(`${scratch}-wal`, `${path}-wal`);
  db.close();
  rmSync(scratch);
}

/**
 * Makes the vault and its key in `home`, then puts in its place a vault a newer host wrote, version
 * 1, with that commit still in its write-ahead log: at `vault.db`, or at `file` with `vault.db` a
 * symlink to it.
 */
function newerVault(file = "vault.db"): void {
  new Vault(home).close();
  rmSync(join(home, "vault.db"));
  withPendingLog(join(home, file), (db) =>
    db.exec(`
      CREATE TABLE credentials (id TEXT PRIMARY KEY, sealed BLOB NOT NULL) STRICT;
      PRAGMA user_version = 1;
    `),
  );
  if (file !== "vault.db")
    symlinkSync(join(home, file), join(home, "vault.db"));
}

/** The store over the database in `home`. */
function open(): Store {
  return new Store(
    join(home, "runner.db"),
    () => {},
    () => {},
  );
}

describe("store", () => {
  // The app's search (`message/search`): the number it gives is capped, and only a first page
  // counts, so paging on reads one page's rows.
  test("searchMessages caps its count, counts only when asked, and pages on below a row, newest first", () => {
    const { store } = storeWithTurn();
    store.transaction(() => {
      for (const n of [1, 2, 3])
        store.append("t", {
          type: "item/completed",
          turnId: "u",
          item: { type: "agentMessage", id: `r${n}`, text: `Zebra ${n}` },
        });
    });
    const first = store.searchMessages(["zeb"], null, null, 10, 2);
    expect(first.total).toBe(2);
    expect(first.found.map(({ item }) => item.id)).toEqual(["r3", "r2", "r1"]);
    const reads = readsOf(() => {
      const next = store.searchMessages(
        ["zeb"],
        null,
        first.found[0]?.n ?? 0,
        1,
        null,
      );
      expect(next).toMatchObject({
        total: null,
        found: [{ item: { id: "r2" } }],
      });
    });
    // No count, and one read of the full-text index that starts below the row and walks it newest
    // first (FTS5's flags 64 and 128: by rowid, descending), so the limit ends it after one page,
    // however many messages match.
    expect(reads.plans.filter((line) => line.includes("messages"))).toEqual([
      "SCAN messages VIRTUAL TABLE INDEX 192:M2<",
    ]);
    store.close();
  });

  // The app's search for threads by title (`thread/search`): a common word matches the title
  // of most threads, so a page must not rank or sort every match before its limit.
  test("searchTitles reads only threads on a message, newest first from its cursor, a page's headers however many titles or chats match, across agents, by a short start or deep in", () => {
    const store = open();
    store.transaction(() => {
      // Chats titled alike, newer than every thread, which the title search must never read.
      for (let n = 1; n <= 300; n++)
        store.append(`c${n}`, {
          type: "thread/updated",
          thread: { ...thread(`c${n}`, `a${n % 2}`), title: `VAT chat ${n}` },
        });
      for (let n = 1; n <= 200; n++)
        store.append(`t${n}`, {
          type: "thread/updated",
          thread: {
            ...thread(`t${n}`, `a${n % 2}`),
            title: `Brouwer BV VAT return ${n}`,
            ownerChatId: "c1",
            parent: { threadId: "c1", itemId: `m${n}` },
            // The oldest threads saw the latest activity, which orders nothing here.
            lastActivityAt: NOW - n,
          },
        });
      for (let n = 301; n <= 1300; n++)
        store.append(`c${n}`, {
          type: "thread/updated",
          thread: { ...thread(`c${n}`, "a1"), title: `VAT chat ${n}` },
        });
    });
    const ids = (found: { thread: Thread }[]) =>
      found.map(({ thread }) => thread.id);
    expect(ids(store.searchTitles(["vat", "brou"], "a0", null, 3))).toEqual([
      "t200",
      "t198",
      "t196",
    ]);
    const first = store.searchTitles(["va"], null, null, 3);
    expect(ids(first)).toEqual(["t200", "t199", "t198"]);
    const deep = store.searchTitles(["re"], null, null, 191).at(-1)?.n ?? 0;
    const pages = [
      () => store.searchTitles(["va"], null, first.at(-1)?.n ?? 0, 2),
      () => store.searchTitles(["vat"], "a1", first.at(-1)?.n ?? 0, 2),
      // Deep in: below the tenth thread.
      () => store.searchTitles(["re"], null, deep, 3),
    ];
    const read = pages.map((page) => readsOf(() => page()));
    expect(ids(pages[0]?.() ?? [])).toEqual(["t197", "t196"]);
    expect(ids(pages[1]?.() ?? [])).toEqual(["t197", "t195"]);
    expect(ids(pages[2]?.() ?? [])).toEqual(["t9", "t8", "t7"]);
    for (const { plans, rows } of read) {
      // One walk of the thread titles' index below the cursor, newest first (FTS5's flags 64 and
      // 128: by rowid, descending), each thread read by its row number: no sort, no chat read.
      expect(plans).toEqual([
        "SCAN thread_titles VIRTUAL TABLE INDEX 192:M2<",
        "SEARCH threads USING INTEGER PRIMARY KEY (rowid=?)",
      ]);
      expect(rows.length).toBeLessThanOrEqual(3);
    }
    store.close();
  });

  // Mark as unread: a thread's cards and tasks also make Activity rows, so finding its newest
  // reply must not walk them.
  test("unreadReply finds the thread's newest reply row in the indexes of reply rows alone, and says when the thread has none", () => {
    const store = open();
    const onMessage = {
      ...thread("t", "a"),
      ownerChatId: "c",
      parent: { threadId: "c", itemId: "m" },
    };
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: onMessage });
      store.append("t", { type: "turn/started", turn: turn("u") });
    });
    expect(store.transaction(() => store.unreadReply("t"))).toBe(false);
    store.transaction(() => {
      store.append("t", {
        type: "item/completed",
        turnId: "u",
        item: { type: "agentMessage", id: "r", text: "Done." },
      });
      for (let n = 1; n <= 200; n++)
        store.append("t", {
          type: "item/started",
          turnId: "u",
          item: card(`card-${n}`),
        });
      store.append("t", {
        type: "turn/completed",
        turn: {
          id: "u",
          submissionId: "submission-u",
          modelId: "scripted",
          startedAt: NOW,
          status: "completed",
          completedAt: NOW,
        },
      });
      store.readActivity({ threadId: null, through: 1_000 });
    });
    const reads = readsOf(() =>
      expect(store.transaction(() => store.unreadReply("t"))).toBe(true),
    );
    expect(reads.plans.filter((line) => line.includes("activity"))).toEqual(
      expect.arrayContaining([
        "SEARCH activity USING INDEX activity_unread_replies (thread_id=?)",
        "SEARCH activity USING INDEX activity_read_replies (thread_id=?)",
      ]),
    );
    expect(reads.plans.filter((line) => /SCAN activity/.test(line))).toEqual(
      [],
    );
    expect(store.activities(null, 1)[0]).toMatchObject({
      kind: "reply",
      read: false,
    });
    store.close();
  });

  // The Activity tab: its count and pages read no more as history grows, and a row
  // goes out only with the events of a transaction that committed.
  test("Activity rows: the unread count stops at its cap, pages and reads use the indexes, a rolled-back row is never sent, and an ID never comes back after a deletion", () => {
    const added: Activity[] = [];
    const store = new Store(
      join(home, "runner.db"),
      () => {},
      () => {},
      () => NOW,
      (activity) => added.push(activity),
    );
    const question = (n: number) => card(`card-${n}`, "open", `Question ${n}?`);
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t", "a") });
      store.append("t", { type: "turn/started", turn: turn("u") });
      for (let n = 1; n <= 120; n++)
        store.append("t", {
          type: "item/started",
          turnId: "u",
          item: question(n),
        });
    });
    expect(added).toHaveLength(120);
    expect(added.at(-1)).toEqual({
      id: 120,
      kind: "question",
      agentId: "a",
      threadId: "t",
      turnId: "u",
      itemId: "card-120",
      thread: null,
      text: "Question 120?",
      status: null,
      at: NOW,
      read: false,
    });
    expect(() =>
      store.transaction(() => {
        store.append("t", {
          type: "item/started",
          turnId: "u",
          item: question(0),
        });
        throw failure;
      }),
    ).toThrow(failure);
    expect(added).toHaveLength(120);

    const reads = readsOf(() => {
      expect(store.unreadActivity()).toBe(100);
      expect(store.activities(51, 2).map(({ id }) => id)).toEqual([50, 49]);
      store.transaction(() =>
        store.readActivity({ threadId: "t", through: 60 }),
      );
      store.transaction(() =>
        store.readActivity({ threadId: null, through: 110 }),
      );
    });
    expect(reads.rows.length).toBeLessThan(5);
    // The count walks the unread rows' index up to its cap; nothing reads the whole table.
    expect(reads.plans.filter((line) => /^SCAN activity$/.test(line))).toEqual(
      [],
    );
    expect(store.unreadActivity()).toBe(10);
    expect(store.activities(null, 1)[0]?.read).toBe(false);
    expect(store.activities(111, 1)[0]?.read).toBe(true);
    // The one row the member saw arrive, and no other.
    store.transaction(() => store.readActivity({ id: 119 }));
    expect(store.activities(121, 3).map(({ id, read }) => [id, read])).toEqual([
      [120, false],
      [119, true],
      [118, false],
    ]);
    // A task's end is one row, made by the update that ends it; a later update of the ended task,
    // or a stop by the member, makes none.
    const task = (id: string, change: Partial<TaskItem>): TaskItem => ({
      type: "task",
      id,
      kind: "command",
      title: `Export ${id}`,
      log: null,
      status: "running",
      stoppedBy: null,
      exitCode: null,
      startedAt: NOW,
      endedAt: null,
      ...change,
    });
    const ended = { status: "lost", endedAt: NOW } as const;
    store.transaction(() => {
      for (const id of ["k1", "k2"])
        store.append("t", {
          type: "item/started",
          turnId: "u",
          item: task(id, {}),
        });
      store.append("t", {
        type: "item/updated",
        turnId: "u",
        item: task("k1", { ...ended, unconfirmedStop: true }),
      });
      store.append("t", {
        type: "item/updated",
        turnId: "u",
        item: task("k1", ended),
      });
      store.append("t", {
        type: "item/updated",
        turnId: "u",
        item: task("k2", {
          status: "stopped",
          stoppedBy: "user",
          endedAt: NOW,
        }),
      });
    });
    expect(added.slice(120)).toEqual([
      expect.objectContaining({
        kind: "task",
        text: "Export k1",
        status: "lost",
      }),
    ]);
    store.transaction(() => store.deleteThread("t"));
    expect([store.unreadActivity(), store.activities(null, 10)]).toEqual([
      0,
      [],
    ]);

    // After the deletion a new row takes a new ID, so a read up to an old row leaves it unread;
    // a text whose first grapheme is longer than a row holds still makes a row, cut between code
    // points.
    const long = `a${"\u0301".repeat(250)}`;
    store.transaction(() => {
      store.append("t2", { type: "thread/updated", thread: thread("t2", "a") });
      store.append("t2", { type: "turn/started", turn: turn("u2") });
      store.append("t2", {
        type: "item/started",
        turnId: "u2",
        item: {
          type: "request",
          id: "card-long",
          request: { kind: "question", question: long, options: [] },
          status: "open",
          answer: null,
        },
      });
    });
    const [fresh] = store.activities(null, 1);
    expect(fresh?.id).toBe(122);
    expect(fresh?.text).toBe(long.slice(0, 200));
    store.transaction(() =>
      store.readActivity({ threadId: null, through: 121 }),
    );
    expect(store.unreadActivity()).toBe(1);
    store.close();
  });

  // A rolled-back transaction once left its delta in the live item, so a snapshot showed text the
  // log never held, and a rolled-back completion left the item closed for every later delta.
  test("a transaction that rolls back leaves the live items as they were, and the text streams on from its offset", () => {
    const { store, sent, deltas } = storeWithTurn();
    // As the store records it, with when it started.
    const reply = { type: "agentMessage" as const, id: "r", text: "", at: AT };
    store.transaction(() =>
      store.append("t", { type: "item/started", turnId: "u", item: reply }),
    );
    store.stream("t", "u", "r", "Kept");
    const delivered = sent.length;

    expect(() =>
      store.transaction(() => {
        store.append("t", {
          type: "item/started",
          turnId: "u",
          item: { type: "reasoning", id: "x", text: "" },
        });
        throw failure;
      }),
    ).toThrow(failure);
    expect(() =>
      store.transaction(() => {
        store.append("t", {
          type: "item/completed",
          turnId: "u",
          item: { ...reply, text: "Kept and done" },
        });
        throw failure;
      }),
    ).toThrow(failure);

    expect(sent.length).toBe(delivered);
    expect(store.lastSeq("t")).toBe(delivered);
    const shown = () => store.latestTurns("t").turns[0]?.items.slice(1);
    expect(shown()).toEqual([{ ...reply, text: "Kept" }]);
    expect(store.openItems("u")).toEqual(shown());
    expect(() => store.stream("t", "u", "x", "Never")).toThrow(
      "stream into item x, which is not open",
    );
    // The item is still open, so the turn streams on from where it was.
    store.stream("t", "u", "r", ", then more");
    expect(shown()).toEqual([{ ...reply, text: "Kept, then more" }]);
    expect(deltas).toEqual([
      { threadId: "t", turnId: "u", itemId: "r", offset: 0, delta: "Kept" },
      {
        threadId: "t",
        turnId: "u",
        itemId: "r",
        offset: 4,
        delta: ", then more",
      },
    ]);
    store.close();

    // A process that ends unexpectedly takes the streamed text with it.
    const reopened = open();
    expect(reopened.openItems("u")).toEqual([reply]);
    reopened.close();
  });

  // A change that awaits would commit before its awaits ran, so the type refuses one that returns a
  // promise; the type check (`just check`) fails on the marked line once it takes one.
  test("a transaction returns its change's value and refuses a change that returns a promise", () => {
    const { store } = storeWithTurn();
    expect(store.transaction(() => "kept")).toBe("kept");
    // @ts-expect-error: a change that returns a promise.
    store.transaction(async () => {});
    const later = false as boolean;
    const nothing = (): void => {};
    // @ts-expect-error: a change that returns a promise on one path and void on the other.
    store.transaction(() => (later ? Promise.resolve() : nothing()));
    store.close();
  });

  test("only an open item that streams takes a delta, and never inside a transaction", () => {
    const { store, deltas } = storeWithTurn();
    store.transaction(() => {
      store.append("t", {
        type: "item/started",
        turnId: "u",
        item: { type: "agentMessage", id: "r", text: "" },
      });
      store.append("t", {
        type: "item/started",
        turnId: "u",
        item: { type: "memoryChanged", id: "m" },
      });
    });

    expect(() =>
      store.transaction(() => store.stream("t", "u", "r", "Hi")),
    ).toThrow("stream inside a transaction");
    expect(() => store.stream("t", "u", "message-u", "Hi")).toThrow(
      "stream into item message-u, which is not open",
    );
    expect(() => store.stream("t", "u", "m", "Hi")).toThrow(
      "stream into a memoryChanged item",
    );
    store.transaction(() =>
      store.append("t", {
        type: "item/completed",
        turnId: "u",
        item: { type: "agentMessage", id: "r", text: "" },
      }),
    );
    expect(() => store.stream("t", "u", "r", "Hi")).toThrow(
      "stream into item r, which is not open",
    );
    expect(deltas).toEqual([]);
    store.close();
  });

  // On a full disk SQLite ends a transaction itself, and a ROLLBACK after it once hid the error
  // and skipped resetting the live items.
  test("a transaction SQLite rolled back itself on a full disk keeps its own error and leaves the live items as they were", () => {
    storeWithTurn().store.close();
    const probe = new DatabaseSync(join(home, "runner.db"));
    const { page_count } = probe.prepare("PRAGMA page_count").get() as {
      page_count: number;
    };
    probe.close();
    withPageLimit(page_count, () => {
      const store = open();
      const reply = {
        type: "agentMessage" as const,
        id: "r",
        text: "a".repeat(100_000),
      };
      expect(() =>
        store.transaction(() =>
          store.append("t", { type: "item/started", turnId: "u", item: reply }),
        ),
      ).toThrow("database or disk is full");
      expect(store.openInProcess("u")).toEqual([]);
      expect(store.lastSeq("t")).toBe(2);
      store.close();
    });
  });

  test("a rolled-back completion keeps the open items in the order they started", () => {
    const { store } = storeWithTurn();
    const item = (id: string) => ({
      type: "agentMessage" as const,
      id,
      text: "",
    });
    store.transaction(() => {
      store.append("t", { type: "item/started", turnId: "u", item: item("a") });
      store.append("t", { type: "item/started", turnId: "u", item: item("b") });
    });
    expect(() =>
      store.transaction(() => {
        store.append("t", {
          type: "item/completed",
          turnId: "u",
          item: item("a"),
        });
        throw failure;
      }),
    ).toThrow(failure);

    expect(store.openInProcess("u").map(({ id }) => id)).toEqual(["a", "b"]);
    store.close();
  });

  // SQLite's JSON functions refuse JSON nested past 1,000 levels; a chat holding such a tool call
  // could not be opened.
  test("an item nested deeper than SQLite's JSON functions read is read like any other", () => {
    const { store } = storeWithTurn();
    let input: Record<string, unknown> = {};
    for (let level = 0; level < 1100; level++) input = { next: input };
    const call = {
      type: "toolCall" as const,
      id: "c",
      tool: "shell",
      title: "Run",
      input,
      status: "running" as const,
      output: "",
      result: null,
      error: null,
      at: AT,
    };
    store.transaction(() => {
      store.append("t", { type: "item/started", turnId: "u", item: call });
      store.saveTurnContext("u");
    });
    store.close();
    // Compared as JSON: the test framework's own comparison recurses too deep for this input.
    const json = (value: unknown) => JSON.stringify(value);
    const completed = { ...call, status: "completed" as const, output: "ok" };
    const reopened = open();
    expect(json(reopened.openItems("u"))).toBe(json([call]));
    reopened.transaction(() => {
      reopened.append("t", {
        type: "item/completed",
        turnId: "u",
        item: completed,
      });
      reopened.saveToolResult("t", "u", "c", {
        content: "ok",
        step: 1,
        callId: "c",
        output: { form: "whole", size: 2 },
      });
    });

    expect(json(reopened.latestTurns("t").turns[0]?.items[1])).toBe(
      json(completed),
    );
    expect(json(reopened.item("t", "c")?.item)).toBe(json(completed));
    expect(json(reopened.turnsInContext("t")[0]?.turn.items[1])).toBe(
      json(call),
    );
    expect(json(reopened.neighbours("t", "message-u", 1).after)).toBe(
      json([completed]),
    );
    expect(
      reopened.toolOutputs("t").map(({ itemId, tool }) => [itemId, tool]),
    ).toEqual([["c", "shell"]]);
    reopened.close();
  });

  test("an item's neighbours are the nearest messages and tool calls, passing over reasoning and messages without text", () => {
    const { store } = storeWithTurn();
    const said = (
      type: "agentMessage" | "reasoning",
      id: string,
      text: string,
    ) => {
      const item = { type, id, text };
      store.append("t", { type: "item/started", turnId: "u", item });
      store.append("t", { type: "item/completed", turnId: "u", item });
    };
    store.transaction(() => {
      said("agentMessage", "before", "Before");
      said("reasoning", "thinking", "Thinking");
      said("agentMessage", "empty", "");
      said("agentMessage", "target", "Target");
      said("reasoning", "more", "More thinking");
      said("agentMessage", "lost", "");
      said("agentMessage", "after", "After");
    });

    const ids = (items: Item[]) => items.map(({ id }) => id);
    const one = store.neighbours("t", "target", 1);
    expect([ids(one.before), ids(one.after)]).toEqual([["before"], ["after"]]);
    const two = store.neighbours("t", "target", 2);
    expect([ids(two.before), ids(two.after)]).toEqual([
      ["message-u", "before"],
      ["after"],
    ]);
    store.close();
  });

  test("deleting a chat leaves nothing of it in any table, and its agent's own records stay", () => {
    const store = open();
    const data = new Uint8Array([1, 2, 3]);
    const file = (id: string) => ({
      id,
      name: `${id}.txt`,
      path: `/workspace/attachments/${id}/${id}.txt`,
      size: data.length,
      mediaType: "text/plain",
    });
    store.transaction(() => {
      store.saveAgent(agent("a"));
      store.addMcpServer(
        {
          id: "s",
          agentId: "a",
          name: "notes",
          createdAt: NOW,
          transport: { type: "stdio", command: "node", args: [], envNames: [] },
          state: "connected",
          error: null,
          tools: [],
          off: [],
        },
        {
          url: new Secret(null),
          headers: new Secret({}),
          env: new Secret({}),
          clientSecret: new Secret(null),
          oauth: new Secret({}),
        },
      );
      store.saveFile("a", file("upload"), data, null); // not sent yet: the agent's
      store.append("t", { type: "thread/updated", thread: thread("t", "a") });
      store.append("t", { type: "turn/started", turn: turn("u") });
      store.append("t", {
        type: "item/started",
        turnId: "u",
        item: {
          type: "toolCall",
          id: "c",
          tool: "shell",
          title: "Run",
          input: {},
          output: "",
          result: null,
          error: null,
          status: "running",
        },
      });
      // A steer with a file, which the message's references hold.
      store.appendComplete("t", "u", {
        type: "userMessage",
        id: "m",
        text: "Here.",
        attachments: [file("sent")],
        steered: true,
      });
      store.saveTurnContext("u");
      store.saveNotices("u", []);
      store.saveConnectorNotice(
        "t",
        "u",
        "Runner notice, not a message from the user: your connectors changed.",
        "{}",
      );
      store.saveReceipt("submission-u", {
        digest: "[]",
        threadId: "t",
        turnId: "u",
      });
      store.saveFile("a", file("sent"), data, "t");
      store.saveToolResult("t", "u", "c", {
        content: "ok",
        step: 0,
        callId: "c",
      });
      const rebuilt = { prefix: [], connectors: "{}", learningRevision: 0 };
      store.savePrefix("t", "scripted", rebuilt);
      store.replacePrefix("t", "scripted", rebuilt);
      store.saveUsed("t", { skills: ["invoices"], documents: [] });
      store.saveCompaction("t", {
        cut: { turnId: "u", index: 0 },
        checkpoint: "Summary",
        prefix: [],
        prefixModel: "scripted",
        connectors: "c",
        turnId: "u",
        at: NOW,
      });
      store.saveUsage("t", { baseline: null, tools: 0, calledAt: null });
      store.saveContinuation("t", {
        turnId: "u",
        step: 1,
        part: 0,
        rule: "bound",
        model: "m",
        itemId: "c",
        prefix: "p",
        data: { call: { google: { thoughtSignature: "s" } } },
        held: { from: 0, latest: null, builtAt: 0 },
      });
      store.saveReviewedTurn("t", "u");
      store.saveDelivery("t", delivery("r", { text: "Answer", words: true }));
      store.saveLog("t", "k");
      store.logEnded("k", 3);
      // An Activity row: a card the agent opened in it.
      store.append("t", {
        type: "item/started",
        turnId: "u",
        item: {
          type: "request",
          id: "card",
          request: { kind: "question", question: "Which?", options: [] },
          status: "open",
          answer: null,
        },
      });
      store.react("t", "u", {
        itemId: "m",
        emoji: "👍",
        agentId: "a",
        at: NOW,
      });
      // As a thread on a message of another chat, with its own pointer for one of the chat's outputs.
      store.saveFork("t", "chat", "message");
      store.savePointer("t", "chat-output", "Pointer");
      // As a routine's run: the routine and its history are the agent's.
      store.saveRoutine(routine());
      store.saveRun(
        {
          id: "run",
          routineId: "routine",
          at: NOW,
          status: "completed",
          result: "3 open invoices",
          threadId: "t",
          turnId: "u",
          message: { threadId: "chat", itemId: "message" },
        },
        "u",
      );
      store.saveRunNotice("u", "The run's notice.");
      store.recordStart("routine", NOW, NOW - 60 * 60_000);
    });

    store.transaction(() => store.deleteThread("t"));
    // The run keeps its line in the history and its quote in the chat, without the thread or its
    // turn there, which a later run's notice reads.
    expect(allRuns(store)).toEqual([
      expect.objectContaining({
        threadId: null,
        turnId: null,
        message: { threadId: "chat", itemId: "message" },
      }),
    ]);
    store.close();

    const db = new DatabaseSync(join(home, "runner.db"));
    const tables = db
      .prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string; sql: string }[];
    const virtual = tables
      .filter(({ sql }) => sql.startsWith("CREATE VIRTUAL TABLE"))
      .map(({ name }) => name);
    // A full-text index's shadow tables hold its pages, counted through the index itself.
    const counts = Object.fromEntries(
      tables
        .filter(({ name }) => !virtual.some((v) => name.startsWith(`${v}_`)))
        .map(({ name }) => [
          name,
          (
            db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as {
              n: number;
            }
          ).n,
        ]),
    );
    db.close();
    expect(counts).toEqual({
      meta: 1,
      agents: 1,
      agent_instructions: 0,
      mcp_servers: 1,
      files: 1,
      withdrawals: 0,
      events: 0,
      threads: 0,
      turns: 0,
      items: 0,
      search: 0,
      messages: 0,
      titles: 0,
      submissions: 0,
      turn_contexts: 0,
      tool_results: 0,
      turn_connectors: 0,
      prefix_connectors: 0,
      prefixes: 0,
      prefix_revisions: 0,
      compactions: 0,
      usage: 0,
      model_calls: 0,
      call_versions: 0,
      continuations: 0,
      deliveries: 0,
      logs: 0,
      log_totals: 0,
      reviews: 0,
      learning_changes: 0,
      learning_boundary: 0,
      forks: 0,
      fork_pointers: 0,
      fork_unfinished: 0,
      placeholder_titles: 0,
      activity: 0,
      attachments: 0,
      thread_texts: 0,
      thread_titles: 0,
      reactions: 0,
      reads: 0,
      // The agent's: what deleted messages' files left in its computer, none here.
      removals: 0,
      // The host's, of no chat.
      shown_models: 0,
      model_aliases: 0,
      alias_upgrade_pages: 0,
      // The agent's routine, its run's line and its start, which the hourly cap counts.
      routines: 1,
      routine_runs: 1,
      routine_starts: 1,
      // Its last shown result: none, as its one run completed with no shown result kept.
      routine_state: 0,
      run_turns: 0,
      said_turns: 0,
    });
  });

  test("an MCP server's secrets leave the vault when it is removed or its agent is deleted, and only once the change commits", () => {
    const store = open();
    const server = (id: string, agentId: string) =>
      store.addMcpServer(
        {
          id,
          agentId,
          name: id,
          createdAt: NOW,
          transport: { type: "stdio", command: "node", args: [], envNames: [] },
          state: "connected",
          error: null,
          tools: [],
          off: [],
        },
        {
          url: new Secret(null),
          headers: new Secret({}),
          env: new Secret({ TOKEN: `token-${id}` }),
          clientSecret: new Secret(null),
          oauth: new Secret({}),
        },
      );
    store.transaction(() => {
      store.saveAgent(agent("a"));
      store.saveAgent(agent("b"));
      server("s1", "a");
      server("s2", "a");
      server("s3", "b");
    });
    expect(() =>
      store.transaction(() => {
        store.deleteMcpServer("s3");
        throw new Error("rolled back");
      }),
    ).toThrow("rolled back");
    store.transaction(() => store.saveAgent(agent("c")));
    expect(store.mcpSecrets("s3")?.env.reveal()).toEqual({
      TOKEN: "token-s3",
    });

    store.transaction(() => store.deleteMcpServer("s3"));
    store.transaction(() => store.deleteAgent("a"));
    store.close();
    const reopened = open();
    expect(["s1", "s2", "s3"].map((id) => reopened.mcpSecrets(id))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    reopened.close();
  });

  // Bound continuation data is bound to what its call's request held: a deletion takes the
  // rows of the calls that held the message and no other, and a late row bound to it is not kept.
  test("deleting a message takes the bound rows of the calls that held it, and refuses a late one", () => {
    const store = open();
    const reply = (id: string) => ({
      type: "agentMessage" as const,
      id,
      text: "Reply.",
    });
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t") });
      store.append("t", { type: "turn/started", turn: turn("u") });
      store.appendComplete("t", "u", reply("first"));
      store.append("t", { type: "turn/started", turn: turn("v") });
      store.appendComplete("t", "v", reply("second"));
    });
    const from = (itemId: string) => store.orderOf(itemId) ?? null;
    const row = (
      itemId: string,
      turnId: string,
      step: number,
      held: { from: number | null; builtAt: number },
    ) => ({
      turnId,
      step,
      part: 0,
      rule: "bound" as const,
      model: "m",
      itemId,
      prefix: "p",
      data: { call: { google: { thoughtSignature: itemId } } },
      held: { ...held, latest: null },
    });
    store.transaction(() => {
      // The first call's request held the first message; the second's started after a summary
      // past it, at the second message.
      store.saveContinuation(
        "t",
        row("first", "u", 0, { from: from("message-u"), builtAt: 0 }),
      );
      store.saveContinuation(
        "t",
        row("second", "v", 0, { from: from("message-v"), builtAt: 0 }),
      );
    });
    store.transaction(() => store.deleteMessage("t", "message-u"));
    expect([...store.continuations("t", "m").keys()]).toEqual(["second"]);
    // Rows of calls built before that deletion: one whose request held the message is not kept.
    store.transaction(() => {
      store.saveContinuation(
        "t",
        row("second", "v", 1, { from: from("message-u"), builtAt: 0 }),
      );
      store.saveContinuation(
        "t",
        row("second", "v", 2, { from: from("message-v"), builtAt: 0 }),
      );
    });
    expect(store.continuations("t", "m").get("second")).toHaveLength(2);
    store.close();
  });

  // A thread deleted after the chat's summary gave its items' numbers to the chat's next messages,
  // at or below the summary's, so a thread on one of them missed it. A change of the chat's
  // language replaced its prefix in place, so a thread on an older message read the new one.
  test("a thread on a message starts from the compaction and the prefix that message was sent with, whatever was deleted or replaced after it", () => {
    const store = open();
    const prefix = (text: string) => [
      { role: "system" as const, content: text },
    ];
    const rebuilt = (text: string, learningRevision: number) => ({
      prefix: prefix(text),
      connectors: "c",
      learningRevision,
    });
    const said = (threadId: string, turnId: string, id: string) =>
      store.append(threadId, {
        type: "item/completed",
        turnId,
        item: { type: "agentMessage", id, text: "An answer." },
      });
    const on = (id: string, itemId: string) => {
      store.append(id, {
        type: "thread/updated",
        thread: { ...thread(id, "a"), parent: { threadId: "chat", itemId } },
      });
      store.saveFork(id, "chat", itemId);
    };
    store.transaction(() => {
      store.append("chat", {
        type: "thread/updated",
        thread: thread("chat", "a"),
      });
      store.append("chat", { type: "turn/started", turn: turn("c1") });
      store.savePrefix("chat", "scripted", rebuilt("Before", 1));
      said("chat", "c1", "early");
      // The member's message of the next turn went out with the replaced prefix.
      store.append("chat", { type: "turn/started", turn: turn("c2") });
      store.replacePrefix("chat", "scripted", rebuilt("After", 2));
      said("chat", "c2", "later");
      store.append("other", {
        type: "thread/updated",
        thread: thread("other", "a"),
      });
      store.append("other", { type: "turn/started", turn: turn("o1") });
      said("other", "o1", "o-answer");
      // A result a thread posted, which went out with the request after the summary.
      store.append("chat", {
        type: "item/completed",
        turnId: "c2",
        item: {
          type: "agentMessage",
          id: "posted",
          text: "A result.",
          fromThread: { threadId: "other", itemId: "call" },
        },
      });
      store.saveCompaction("chat", {
        cut: { turnId: "c2", index: 0 },
        checkpoint: "Summary",
        ...rebuilt("Summarised", 3),
        prefixModel: "scripted",
        turnId: "c2",
        at: NOW,
      });
      store.deleteThread("other");
      said("chat", "c2", "newest");
      // A new prefix after the summary, which the summary's own stays before.
      store.replacePrefix("chat", "scripted", rebuilt("Replaced", 4));
      on("on-early", "early");
      on("on-message", "message-c2");
      on("on-newest", "newest");
      on("on-posted", "posted");
    });
    expect(store.compaction("on-posted")?.checkpoint).toBe("Summary");
    expect(store.prefix("on-early")).toEqual({
      prefix: prefix("Before"),
      learningRevision: 1,
    });
    expect(store.prefix("on-message")).toEqual({
      prefix: prefix("After"),
      learningRevision: 2,
    });
    expect(store.compaction("on-message")).toBeUndefined();
    expect(store.compaction("on-newest")).toMatchObject({
      checkpoint: "Summary",
      ...rebuilt("Summarised", 3),
    });
    expect(store.compaction("chat")).toMatchObject(rebuilt("Replaced", 4));
    store.close();
  });

  // A review's changes are stored once it ends, after a later turn may have compacted the chat; a
  // thread on its line starts from the chat the review read.
  test.each([
    ["a message", turn("c2")],
    ["a Compact", { ...turn("c2"), items: [], compact: true as const }],
  ])(
    "a fork on a review's change starts from the compaction its reviewed turn had, not one a later turn of %s stored",
    (_, later) => {
      const store = open();
      const prefix = [{ role: "system" as const, content: "Prefix" }];
      store.transaction(() => {
        store.append("chat", {
          type: "thread/updated",
          thread: thread("chat", "a"),
        });
        store.append("chat", { type: "turn/started", turn: turn("c1") });
        store.saveTurnContext("c1");
        store.savePrefix("chat", "scripted", {
          prefix,
          connectors: "c",
          learningRevision: 0,
        });
        store.append("chat", {
          type: "item/completed",
          turnId: "c1",
          item: { type: "agentMessage", id: "answer", text: "An answer." },
        });
        store.append("chat", {
          type: "turn/completed",
          turn: { ...turn("c1"), status: "completed", completedAt: NOW },
        });
        store.append("chat", { type: "turn/started", turn: later });
        store.saveTurnContext("c2");
        if (later.compact)
          store.append("chat", {
            type: "item/started",
            turnId: "c2",
            item: { type: "compaction", id: "compacting", status: "running" },
          });
        store.saveCompaction("chat", {
          cut: { turnId: "c2", index: 0 },
          checkpoint: "Later summary",
          prefix,
          prefixModel: "scripted",
          connectors: "c",
          turnId: "c2",
          at: NOW,
        });
        store.append("chat", {
          type: "item/started",
          turnId: "c1",
          item: { type: "memoryChanged", id: "change" },
        });
        store.append("fork", {
          type: "thread/updated",
          thread: {
            ...thread("fork", "a"),
            ownerChatId: "chat",
            parent: { threadId: "chat", itemId: "change" },
          },
        });
        store.saveFork("fork", "chat", "change");
      });
      expect(store.compaction("fork")).toBeUndefined();
      expect(store.turnsInContext("fork").map(({ turn }) => turn.id)).toEqual([
        "c1",
      ]);
      store.close();
    },
  );

  // Continue in thread checks a review's change against the turn's review changes alone, without
  // reading the turn's other items; a change a call made in the turn is none.
  test("a turn's review changes are those recorded after it ended, in order, read by their kind alone", () => {
    const store = open();
    store.transaction(() => {
      store.append("chat", {
        type: "thread/updated",
        thread: thread("chat", "a"),
      });
      store.append("chat", { type: "turn/started", turn: turn("c1") });
      store.append("chat", {
        type: "item/started",
        turnId: "c1",
        item: { type: "memoryChanged", id: "by-call", callId: "call" },
      });
      store.append("chat", {
        type: "turn/completed",
        turn: { ...turn("c1"), status: "completed", completedAt: NOW },
      });
      store.append("chat", {
        type: "item/started",
        turnId: "c1",
        item: { type: "memoryChanged", id: "first" },
      });
      store.append("chat", {
        type: "item/started",
        turnId: "c1",
        item: {
          type: "skillChanged",
          id: "second",
          name: "tables",
          change: "created",
        },
      });
    });
    const { plans } = readsOf(() =>
      expect(store.reviewChanges("c1").map(({ id }) => id)).toEqual([
        "first",
        "second",
      ]),
    );
    expect(plans.join("\n")).not.toMatch(/SCAN items\b/);
    store.close();
  });

  // A wake may claim a delivery after what woke it, before its first model call; a thread on its
  // line inherits only what woke it, as the line shows.
  test("a fork on a wake's item inherits the deliveries that woke it, not one the wake claimed after", () => {
    const store = open();
    const deliver = (itemId: string) => {
      store.saveDelivery(
        "chat",
        delivery(itemId, { text: `News of ${itemId}` }),
      );
      const pending = store.nextDelivery("chat", true);
      if (pending === undefined) throw new Error("no delivery");
      store.claimDelivery(pending.n, "w1", pending.text);
    };
    store.transaction(() => {
      store.append("chat", {
        type: "thread/updated",
        thread: thread("chat", "a"),
      });
      store.append("chat", { type: "turn/started", turn: turn("c1") });
      store.saveTurnContext("c1");
      deliver("task");
      store.append("chat", {
        type: "turn/started",
        turn: {
          ...turn("w1"),
          items: [{ type: "wake", id: "wake-w1" }],
          woke: [{ turnId: "c1", itemId: "task" }],
        },
      });
      store.saveTurnContext("w1");
      deliver("answer");
      store.append("fork", {
        type: "thread/updated",
        thread: {
          ...thread("fork", "a"),
          ownerChatId: "chat",
          parent: { threadId: "chat", itemId: "wake-w1" },
        },
      });
      store.saveFork("fork", "chat", "wake-w1");
    });
    const ids = (threadId: string) =>
      store
        .claimedDeliveries(threadId)
        .get("w1")
        ?.map(({ itemId }) => itemId);
    expect(ids("chat")).toEqual(["task", "answer"]);
    expect(ids("fork")).toEqual(["task"]);
    store.close();
  });

  test("a message page reads only its most recent branches, while the flat list can reach them all", () => {
    const store = open();
    store.transaction(() => {
      for (const id of ["one", "two", "three", "four", "five"])
        store.append(id, {
          type: "thread/updated",
          thread: {
            ...thread(id),
            ownerChatId: "chat",
            parent: { threadId: "chat", itemId: "message" },
            lastActivityAt: NOW + id.length,
          },
        });
    });
    const read = readsOf(() =>
      expect(
        store
          .threadsOnMessages(["message"], [])
          .map(({ id }) => id)
          .toSorted(),
      ).toEqual(["five", "four", "three"]),
    );
    expect(
      read.plans.filter((line) => line.startsWith("SCAN threads")),
    ).toEqual([]);
    expect(store.threadsOnChat("chat", null, 50)).toHaveLength(5);
    store.close();
  });

  test("nested branches keep the pointers at their source message through later passes and deletion", () => {
    const { store } = storeWithTurn();
    const output = (id: string) => {
      const content = id.repeat(1_000);
      store.appendComplete("t", "u", {
        type: "toolCall",
        id,
        tool: "shell",
        title: "Run",
        input: {},
        output: content,
        result: null,
        error: null,
        status: "completed",
      });
      store.saveToolResult("t", "u", id, {
        content,
        step: 1,
        callId: id,
        output: { form: "whole", size: content.length },
      });
    };
    store.transaction(() => {
      output("red");
      output("blue");
      output("green");
      store.appendComplete("t", "u", {
        type: "agentMessage",
        id: "answer",
        text: "Read.",
      });
      store.saveFork("middle", "t", "answer");
      store.savePointer("middle", "red", "Red pointer");
      store.append("middle", { type: "turn/started", turn: turn("m") });
      store.saveFork("leaf", "middle", "message-m");
      store.append("leaf", { type: "turn/started", turn: turn("l") });
    });
    const forms = (threadId: string) =>
      store.toolOutputs(threadId).map(({ form }) => form);
    const leaf = () => {
      expect(store.toolResults("leaf").get("red")?.content).toBe("Red pointer");
      expect(forms("leaf")).toEqual(["pointer", "whole", "whole"]);
      expect(
        store
          .searchChats("a", [{ words: ["red"], prefix: true }], 5, {
            threadId: "leaf",
            from: "message-u",
            latest: undefined,
          })
          .map(({ item }) => item.id),
      ).toEqual(["red"]);
    };
    leaf();
    store.transaction(() => {
      store.savePointer("middle", "blue", "Blue pointer");
      store.savePointer("t", "green", "Green pointer");
    });
    leaf();
    expect(forms("middle")).toEqual(["pointer", "pointer", "whole"]);
    expect(forms("t")).toEqual(["whole", "whole", "pointer"]);
    store.transaction(() => {
      store.detachBranches("middle");
      store.deleteThread("middle");
    });
    leaf();
    store.transaction(() => store.savePointer("leaf", "blue", "Leaf pointer"));
    expect(forms("leaf")).toEqual(["pointer", "pointer", "whole"]);
    expect(forms("t")).toEqual(["whole", "whole", "pointer"]);
    store.close();
  });

  test("a lookup limited to a branch can read its inherited items and neighbours only through each source message", () => {
    const store = open();
    store.transaction(() => {
      store.append("chat", { type: "thread/updated", thread: thread("chat") });
      store.append("chat", { type: "turn/started", turn: turn("first") });
      store.appendComplete("chat", "first", card("question"));
      store.append("chat", { type: "turn/started", turn: turn("cut") });
      store.append("chat", { type: "turn/started", turn: turn("later") });
      store.append("chat", {
        type: "item/updated",
        turnId: "first",
        item: {
          ...card("question"),
          status: "answered",
          answer: { type: "text", text: "Later answer" },
        },
      });
      store.append("branch", {
        type: "thread/updated",
        thread: {
          ...thread("branch"),
          ownerChatId: "chat",
          parent: { threadId: "chat", itemId: "message-cut" },
        },
      });
      store.saveFork("branch", "chat", "message-cut");
      store.append("branch", { type: "turn/started", turn: turn("next") });
      store.saveFork("nested", "branch", "message-next");
    });
    expect(store.chatItem("a", "message-cut", "nested")?.item.id).toBe(
      "message-cut",
    );
    expect(store.chatItem("a", "message-later", "nested")).toBeUndefined();
    expect(store.chatItem("a", "question", "nested")).toBeUndefined();
    expect(store.chatItem("a", "question")?.item).toMatchObject({
      answer: { text: "Later answer" },
    });
    expect(store.chatItem("a", "message-later")?.item.id).toBe("message-later");
    expect(store.neighbours("chat", "message-cut", 3, "nested")).toMatchObject({
      before: [{ id: "message-first" }],
      after: [],
    });
    store.close();
  });

  // A fork's every model step scanned every agent's tool results, and walked the chat's turns
  // after its message; the thread list read every idle thread on a message, and a later page of a
  // chat's threads walked past the pages before it.
  test("a fork's request reads, the thread list, a later page of a chat's threads and of unsettled pauses each read one index range", () => {
    const store = open();
    store.transaction(() => {
      store.append("chat", {
        type: "thread/updated",
        thread: thread("chat", "a"),
      });
      store.append("chat", { type: "turn/started", turn: turn("c1") });
      store.saveTurnContext("c1");
      store.append("chat", { type: "turn/started", turn: turn("c2") });
      store.saveTurnContext("c2");
      for (const [id, busy] of [
        ["fork", { activeTurnId: "f1" }],
        ["idle", {}],
        ["waiting", { openCards: 1 }],
      ] as const)
        store.append(id, {
          type: "thread/updated",
          thread: {
            ...thread(id, "a"),
            ...busy,
            ownerChatId: "chat",
            parent: { threadId: "chat", itemId: `message-c1` },
            lastActivityAt: NOW + id.length,
          },
        });
      store.saveFork("fork", "chat", "message-c1");
      store.append("fork", { type: "turn/started", turn: turn("f1") });
      store.saveTurnContext("f1");
    });
    const request = readsOf(() => {
      expect(store.turnsInContext("fork").map(({ turn }) => turn.id)).toEqual([
        "c1",
        "f1",
      ]);
      store.toolResults("fork");
      store.toolOutputs("fork");
    });
    const list = readsOf(() =>
      expect(store.threads(false).map(({ id }) => id)).toEqual([
        "waiting",
        "fork",
        "chat",
      ]),
    );
    store.transaction(() => {
      for (const [id, calledAt, settled] of [
        ["b", NOW, false],
        ["a", NOW, false],
        ["settled", NOW, true],
        ["later", NOW + 1, false],
      ] as const)
        store.saveUsage(id, {
          baseline: null,
          tools: 0,
          calledAt,
          ...(settled && { pauseSettled: true }),
        });
    });
    const pauses = readsOf(() =>
      expect(
        store
          .unsettledPauses({ calledAt: NOW, threadId: "a" }, 2)
          .map(({ threadId }) => threadId),
      ).toEqual(["b", "later"]),
    );
    const page = readsOf(() =>
      expect(
        store
          .threadsOnChat("chat", { at: NOW + "fork".length, id: "fork" }, 1)
          .map(({ id }) => id),
      ).toEqual(["idle"]),
    );
    expect(
      [...request.plans, ...list.plans, ...page.plans].filter((line) =>
        /^SCAN (turns|tool_results|threads)\b/.test(line),
      ),
    ).toEqual([]);
    // A search by thread alone still visits every output, even those before the cut.
    expect(request.plans).not.toContain(
      "SEARCH tool_results USING INDEX tool_results_by_turn (thread_id=?)",
    );
    expect(request.plans).toContain(
      "SEARCH turns USING INDEX turns_by_thread (thread_id=? AND rowid>? AND rowid<?)",
    );
    expect(list.plans).toContain(
      "SEARCH threads USING INDEX threads_busy (<expr>=?)",
    );
    expect(pauses.plans).toEqual([
      "SEARCH usage USING INDEX usage_unsettled (<expr>>?)",
    ]);
    expect(page.plans).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/threads_on_chat \(<expr>=\? AND <expr><\?\)/),
      ]),
    );
    store.close();
  });

  // Code review: a page of a chat's threads after a cursor walked past every thread tied at the
  // cursor's time. A later page now seeks its index on both of the cursor's keys (`pageAfter`).
  test.each([100, 10_000])(
    "a later page of a chat's threads visits about one page, with %i threads tied at the same time",
    (count) => {
      const ids = tiedOnChat(count);
      const store = open();
      // The last page, after the 51st thread from the end, of all the chat's threads and of its
      // failed ones.
      const after = { at: NOW, id: ids.at(-51) ?? "" };
      const reads = [
        () => store.threadsOnChat("chat", after, 50),
        () => store.threadsOnChat("chat", after, 50, true),
      ];
      for (const read of reads) {
        expect(read().map(({ id }) => id)).toEqual(ids.slice(-50));
        // At most a page from each of its two ranges.
        expect(visitsOf(read)).toBeLessThanOrEqual(102);
      }
      const { plans } = readsOf(() => {
        for (const read of reads) read();
      });
      expect(plans).toEqual(
        expect.arrayContaining([
          "SEARCH threads USING INDEX threads_on_chat (<expr>=? AND <expr>=? AND id>?)",
          "SEARCH threads USING INDEX threads_failed (<expr>=? AND <expr>=? AND id>?)",
        ]),
      );
      expect(plans.filter((line) => line.startsWith("SCAN threads"))).toEqual(
        [],
      );
      store.close();
    },
  );

  // A file a thread's message took and a later message sent to the chat as well stayed the
  // thread's, so deleting the thread took the bytes and the computer's copy from the chat's copy.
  test("deleting a thread leaves a file another thread's message references, which becomes that thread's", () => {
    const store = open();
    const file = {
      id: "f",
      name: "a.txt",
      path: "/workspace/attachments/f/a.txt",
      size: 1,
      mediaType: "text/plain",
    };
    const withFile = (id: string): Turn => ({
      ...turn(id),
      items: [
        {
          type: "userMessage",
          id: `message-${id}`,
          text: "Here.",
          attachments: [file],
        },
      ],
    });
    store.transaction(() => {
      store.append("child", {
        type: "thread/updated",
        thread: thread("child", "a"),
      });
      store.append("child", { type: "turn/started", turn: withFile("c") });
      store.saveFile("a", file, new Uint8Array([1]), "child");
      store.append("chat", {
        type: "thread/updated",
        thread: thread("chat", "a"),
      });
      store.append("chat", { type: "turn/started", turn: withFile("s") });
    });
    expect(store.threadFiles("child")).toEqual([]);
    store.transaction(() => store.deleteThread("child"));
    expect(store.storedFile("f")?.file).toEqual(file);
    expect(store.threadFiles("chat")).toEqual([file]);
    store.close();
  });

  // A long-running task stayed out of the newest 100, and the panel lost it with its Stop all.
  test("a chat's task list holds every running task and the newest ended ones, newest first, and pages through the older ended ones", () => {
    const { store } = storeWithTurn();
    const task = (id: string, running: boolean): TaskItem => ({
      type: "task",
      id,
      kind: "command",
      title: id,
      log: `/workspace/outputs/${id}.log`,
      status: running ? "running" : "completed",
      stoppedBy: null,
      exitCode: running ? null : 0,
      startedAt: NOW,
      endedAt: running ? null : NOW,
    });
    store.transaction(() => {
      for (const [id, running] of [
        ["old-running", true],
        ...Array.from(
          { length: 101 },
          (_, n) => [`ended-${n}`, false] as const,
        ),
        ["new-running", true],
      ] as const) {
        const item = task(id, running);
        store.append("t", { type: "item/started", turnId: "u", item });
        store.append("t", { type: "item/completed", turnId: "u", item });
      }
    });

    const first = store.tasksInChat("t", 100, null);
    const listed = first.tasks.map(({ item }) => item.id);
    expect(listed).toHaveLength(102);
    expect(listed.slice(0, 2)).toEqual(["new-running", "ended-100"]);
    expect(listed.at(-2)).toBe("ended-1");
    expect(listed.at(-1)).toBe("old-running");
    // Show more: the next page holds the ended task left out, and no running one again.
    expect(first.next).toBe("ended-1");
    const { plans } = readsOf(() => {
      const more = store.tasksInChat("t", 100, first.next);
      expect(more.tasks.map(({ item }) => item.id)).toEqual(["ended-0"]);
      expect(more.next).toBeNull();
    });
    // It seeks to the cursor in the thread's tasks, not past the newer ones.
    expect(plans).toContain(
      "SEARCH items USING INDEX items_tasks (thread_id=? AND n<?)",
    );
    store.close();
  });

  test("waiting threads page by ID across claims without loading delivery bodies or chat history", () => {
    const store = open();
    store.transaction(() => {
      store.saveDelivery("a", delivery("one"));
      store.saveDelivery("a", delivery("two"));
      store.saveDelivery("b", delivery("held", { held: true }));
      store.saveDelivery("c", delivery("three"));
      store.saveDelivery("d", delivery("four"));
    });
    expect(store.waitingThreads("", 2)).toEqual(["a", "c"]);
    store.transaction(() =>
      claimDeliveries(store, "a", "turn", {
        atStart: true,
        room: 20,
        first: true,
      }),
    );
    const { rows, plans } = readsOf(() =>
      expect(store.waitingThreads("c", 2)).toEqual(["d"]),
    );
    expect(rows).toEqual([{ thread_id: "d" }]);
    expect(plans.filter((line) => /SCAN |TEMP B-TREE/.test(line))).toEqual([]);
    store.close();
  });

  // A turn's claims, a long answer's release and a restart's reads once read every delivery or
  // item ever stored, so their cost grew with the runner's age.
  test("claims, releases and a restart's reads of deliveries and tasks search an index, and a claim reads no body past the first that does not fit", () => {
    const store = open();
    store.transaction(() => {
      for (const card of ["one", "two", "three", "four"])
        store.saveDelivery(
          "t1",
          delivery(card, {
            text: "x".repeat(100),
            words: true,
            held: card === "four",
          }),
        );
    });
    const claim = readsOf(() =>
      store.transaction(() =>
        claimDeliveries(store, "t1", "turn", {
          atStart: true,
          room: 150,
          first: false,
        }),
      ),
    );
    expect(claim.rows.filter((row) => "text" in row)).toHaveLength(2);
    const { plans } = readsOf(() => {
      store.transaction(() => store.releaseDelivery("t1", "four"));
      store.heldDeliveries();
      store.runningTaskItems();
    });
    expect(
      [...claim.plans, ...plans].filter((line) => /^SCAN \w+$/.test(line)),
    ).toEqual([]);
    store.close();
  });

  // A claim during a turn walked past every held delivery and finished connection's before the
  // first it could take, and a release past every waiting delivery of the chat.
  test("a claim during a turn and a release read through indexes of what they can take, past a large skipped backlog", () => {
    const store = open();
    store.transaction(() => skippedBacklog(store, "t1", 1000));
    const claim = readsOf(() =>
      store.transaction(() =>
        claimDeliveries(store, "t1", "turn", {
          atStart: false,
          room: 1000,
          first: false,
        }),
      ),
    );
    expect(claim.rows.filter((row) => "text" in row)).toEqual([
      expect.objectContaining({ item_id: "answer" }),
    ]);
    const release = readsOf(() =>
      store.transaction(() => store.releaseDelivery("t1", "held-999")),
    );
    expect([...claim.plans, ...release.plans]).toEqual(
      expect.arrayContaining([
        "SEARCH deliveries USING INDEX deliveries_claimable_mid_turn (thread_id=?)",
        "SEARCH deliveries USING INDEX deliveries_waiting_by_item (item_id=?)",
      ]),
    );
    store.close();
  });

  // A card stays open while Compact turns follow it, so it can lie before the latest page.
  test("a chat's live items are found wherever their turn lies, and an item that settles leaves them", () => {
    const { store } = storeWithTurn();
    // As the store records it, with when it started.
    const asked = { ...card("r"), at: AT };
    // Over 4 MiB of turns after the card's, so the latest page holds only those.
    const long = "x".repeat(3 * 1024 * 1024);
    store.transaction(() => {
      store.append("t", { type: "item/started", turnId: "u", item: asked });
      store.append("t", { type: "item/completed", turnId: "u", item: asked });
      for (const id of ["v", "w"]) {
        store.append("t", { type: "turn/started", turn: turn(id) });
        store.append("t", {
          type: "item/completed",
          turnId: id,
          item: { type: "agentMessage", id: `reply-${id}`, text: long },
        });
      }
    });
    expect(store.latestTurns("t").turns.map(({ id }) => id)).toEqual(["w"]);
    expect(store.liveInChat("t")).toEqual([{ turnId: "u", item: asked }]);
    expect(store.openCards("t")).toBe(1);

    store.transaction(() =>
      store.append("t", {
        type: "item/updated",
        turnId: "u",
        item: { ...asked, status: "closed" },
      }),
    );
    expect(store.liveInChat("t")).toEqual([]);
    expect(store.openCards("t")).toBe(0);
    store.close();
  });

  // Development databases are not carried over a change of the schema: an older one is kept
  // aside, not read.
  // An item's number orders it against the compactions and requests stored with numbers, so a
  // number freed by a deletion is never given again.
  test("an item's number never comes back after a deletion", () => {
    const path = join(home, "runner.db");
    const store = open();
    const message = (id: string) => ({
      type: "agentMessage" as const,
      id,
      text: id,
    });
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t") });
      store.append("t", { type: "turn/started", turn: turn("u") });
      store.appendComplete("t", "u", message("gone"));
    });
    store.transaction(() => store.deleteThread("t"));
    store.transaction(() => {
      store.append("t2", { type: "thread/updated", thread: thread("t2") });
      store.append("t2", { type: "turn/started", turn: turn("u2") });
      store.appendComplete("t2", "u2", message("new"));
    });
    store.close();
    // The deleted thread's items held the first numbers; a table that reused them would start
    // again at 1 once it was empty.
    const db = new DatabaseSync(path);
    const { n } = db.prepare("SELECT min(n) AS n FROM items").get() as {
      n: number;
    };
    expect(n).toBeGreaterThan(2);
    db.close();
  });

  test("version 65 keeps the original chat's pointer and a branch's own pointer on different outputs", () => {
    databaseAt(65);
    const db = new DatabaseSync(join(home, "runner.db"));
    db.exec(`
      INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq)
        SELECT 'one', thread_id, id, 'toolCall', 6, 7 FROM turns;
      INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq)
        SELECT 'two', thread_id, id, 'toolCall', 8, 9 FROM turns;
      INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq)
        SELECT 'answer', thread_id, id, 'agentMessage', 10, 11 FROM turns;
      INSERT INTO tool_results (item_id, thread_id, turn_id, step, content, form, size, call_id)
        SELECT 'one', thread_id, id, 1, 'Chat pointer', 'pointer', 3000, 'one' FROM turns;
      INSERT INTO tool_results (item_id, thread_id, turn_id, step, content, form, size, call_id)
        SELECT 'two', thread_id, id, 2, 'Original', 'whole', 3000, 'two' FROM turns;
      INSERT INTO forks (thread_id, chat_id, item_id)
        SELECT 'branch', thread_id, 'answer' FROM turns;
      INSERT INTO fork_pointers VALUES ('branch', 'two', 'Branch pointer');
    `);
    db.close();
    const store = open();
    store.transaction(() => {
      store.append("branch", { type: "turn/started", turn: turn("new") });
      store.saveFork("nested", "branch", "message-new");
    });
    expect(store.toolResults("nested").get("one")?.content).toBe(
      "Chat pointer",
    );
    expect(store.toolResults("nested").get("two")?.content).toBe(
      "Branch pointer",
    );
    store.close();
  });

  test("an existing branch keeps its history, ownership and replay when another branch starts on its source", () => {
    databaseAt(FIXTURE_VERSION);
    const db = new DatabaseSync(join(home, "runner.db"));
    db.exec(`
      INSERT INTO threads (id, last_seq, thread)
        SELECT 'existing', 1, json_set(thread, '$.id', 'existing', '$.parent',
          json_object('threadId', threads.id, 'itemId', items.id))
        FROM threads JOIN items ON items.thread_id = threads.id WHERE items.type = 'userMessage';
      INSERT INTO events (thread_id, seq, type, event)
        SELECT id, 1, 'thread/updated', json_object('type', 'thread/updated', 'thread', json(thread))
        FROM threads WHERE id = 'existing';
      INSERT INTO forks (thread_id, chat_id, item_id)
        SELECT 'existing', thread_id, id FROM items WHERE type = 'userMessage';
    `);
    db.close();
    const store = open();
    const fork = store.fork("existing");
    if (!fork) throw new Error("Missing branch");
    const { chatId, itemId } = fork;
    expect(store.eventsAfter("existing", 0)[0]?.event).toMatchObject({
      type: "thread/updated",
      thread: { ownerChatId: chatId, parent: { threadId: chatId, itemId } },
    });
    expect(store.threadsOnChat(chatId, null, 50)).toMatchObject([
      { id: "existing" },
    ]);
    store.transaction(() => store.saveFork("second", chatId, itemId));
    expect(store.turnsInContext("existing")[0]?.turn.items).toMatchObject([
      { text: "Hello." },
    ]);
    store.close();
  });

  test("a prefix from before inspection has no known learning revision", () => {
    databaseAt(69);
    const store = open();
    const assistant = store.agents().find(({ name }) => name === "Assistant");
    expect(store.prefix(assistant?.chatId ?? "")).toMatchObject({
      prefix: expect.any(Array),
      learningRevision: undefined,
    });
    store.close();
  });

  // An update must not lose a member's agents and chats: a database any host from the baseline on
  // left is carried forward by the steps after its version, to the schema a new database gets, so a
  // change of the schema without its step fails here.
  test.each(
    Array.from(
      { length: SCHEMA_VERSION - FIXTURE_VERSION + 1 },
      (_, i) => FIXTURE_VERSION + i,
    ),
  )(
    "a database at version %i opens with its agents and chats, on a new database's schema",
    (version) => {
      databaseAt(version);
      const store = open();
      const [bea, assistant] = store.agents();
      expect([bea?.name, assistant?.name]).toEqual(["Bea", "Assistant"]);
      expect(assistant?.features).toEqual({
        memory: true,
        skills: true,
        learning: true,
        routines: true,
        conversationSearch: true,
      });
      expect(store.instructions(assistant?.id ?? "")).toBe("");
      expect(store.modelAliases()).toEqual([]);
      expect(assistant?.modelId).toBe("scripted");
      expect(store.thread(assistant?.chatId ?? "")?.modelId).toBe("scripted");
      expect(store.latestTurns(assistant?.chatId ?? "").turns).toEqual([
        expect.objectContaining({
          status: "completed",
          modelId: "scripted",
          items: expect.arrayContaining([
            expect.objectContaining({ type: "userMessage", text: "Hello." }),
            expect.objectContaining({ type: "agentMessage", text: "Hi." }),
          ]),
        }),
      ]);
      expect(
        store.searchMessages(["hello"], null, null, 10, null).found,
      ).toMatchObject([{ item: { text: "Hello." } }]);
      store.close();
      mkdirSync(join(home, "new"));
      new Store(
        join(home, "new", "runner.db"),
        () => {},
        () => {},
      ).close();
      expect(schemaOf(join(home, "runner.db"))).toEqual(
        schemaOf(join(home, "new", "runner.db")),
      );
    },
  );

  test("version 62 keeps a read chat read, its reply markable and an archived schedule off the timer", () => {
    const { db, agentId, chatId } = routineAt62();
    db.prepare(
      `UPDATE agents SET agent = json_set(agent, '$.unread', json('false'), '$.archived', json('true'))
       WHERE id = ?`,
    ).run(agentId);
    db.prepare(
      "UPDATE threads SET thread = json_set(thread, '$.archived', json('true')) WHERE id = ?",
    ).run(chatId);
    db.prepare("INSERT INTO mcp_servers VALUES ('mail', ?, ?)").run(
      agentId,
      JSON.stringify({
        id: "mail",
        agentId,
        name: "Mail",
        state: "needs_sign_in",
        createdAt: NOW,
        transport: {
          type: "http",
          url: "https://example.org/",
          headerNames: [],
          oauthClientId: null,
        },
        error: null,
        tools: [],
        off: [],
      }),
    );
    db.close();
    const store = open();
    expect(store.agent(agentId)).toMatchObject({ unread: 0, signIns: 1 });
    expect(store.activities(null, 1)).toMatchObject([
      {
        kind: "signIn",
        threadId: chatId,
        serverId: "mail",
        text: "Mail",
        status: null,
        read: false,
      },
    ]);
    expect(store.nextDue()).toBeUndefined();
    const saved = store.agent(agentId) as Agent;
    store.transaction(() => {
      store.saveAgent({ ...saved, archived: false });
      store.settleSignIn({ id: "mail", agentId }, "answered");
      store.markUnread(chatId);
    });
    expect(store.agent(agentId)).toMatchObject({
      unread: 1,
      failed: false,
      signIns: 0,
    });
    expect(store.nextDue()).toBe(NOW);
    store.close();
  });

  test("version 62 carries one unread message over, skipping a stopped turn after a failure", async () => {
    databaseAt(62);
    const db = new DatabaseSync(join(home, "runner.db"));
    db.exec(`
      INSERT INTO events SELECT id, 9, 'turn/completed',
        '{"type":"turn/completed","turn":{"id":"failure","status":"failed","error":{"message":"Failed."}}}'
        FROM threads WHERE last_seq = 8;
      INSERT INTO events SELECT id, 10, 'item/completed',
        '{"type":"item/completed","turnId":"stopped","item":{"id":"part","type":"agentMessage","text":"Partial"}}'
        FROM threads WHERE last_seq = 8;
      INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq)
        SELECT 'part', id, 'stopped', 'agentMessage', 10, 10 FROM threads WHERE last_seq = 8;
      INSERT INTO events SELECT id, 11, 'turn/completed',
        '{"type":"turn/completed","turn":{"id":"stopped","status":"interrupted","reason":"user_cancelled"}}'
        FROM threads WHERE last_seq = 8;
      UPDATE threads SET last_seq = 11 WHERE last_seq = 8;
      UPDATE agents SET agent = json_set(agent, '$.failed', json('true')) WHERE agent ->> '$.primary';
    `);
    db.close();
    const { client } = await startHost(scriptedModel().model);
    const [bea, assistant] = (await client.request("agent/list", {})).agents;
    expect(bea).toMatchObject({ unread: 0, failed: false });
    expect(assistant).toMatchObject({ unread: 1, failed: true });
    const agentId = assistant?.id ?? "";
    expect(
      (await client.request("agent/open", { agentId })).agent,
    ).toMatchObject({
      unread: 0,
      failed: false,
    });
    expect(
      (await client.request("agent/update", { agentId, unread: true })).agent,
    ).toMatchObject({
      unread: 1,
      failed: true,
    });
  });

  test("version 62 keeps each run's own thread, notice and reply, and a waiting card holds future runs", () => {
    const { db, agentId, chatId } = routineAt62();
    const parent = { threadId: chatId, itemId: "summary" };
    const visible = {
      ...thread("visible", agentId),
      parent,
      run: { routineId: "routine", at: NOW },
    };
    const quiet = {
      ...thread("quiet", agentId),
      title: "Invoices",
      quiet: true,
      openCards: 1,
      openQuestions: 1,
      run: { routineId: "routine", at: NOW + 1 },
    };
    const addThread = db.prepare("INSERT INTO threads VALUES (?, 3, ?)");
    addThread.run(quiet.id, JSON.stringify(quiet));
    addThread.run(visible.id, JSON.stringify(visible));
    db.exec(`
      INSERT INTO events SELECT id, 1, 'thread/updated',
        json_object('type', 'thread/updated', 'thread', json(thread))
        FROM threads WHERE id IN ('visible', 'quiet');
      INSERT INTO turns VALUES ('first', 'visible', '{"id":"first","status":"completed"}'),
        ('asking', 'quiet', '{"id":"asking","status":"completed"}');
      INSERT INTO events VALUES ('visible', 2, 'item/completed',
        '{"type":"item/completed","turnId":"first","item":{"id":"reply","type":"agentMessage","text":"Paid."}}');
      INSERT INTO events SELECT thread_id, 3, 'turn/completed',
        json_object('type', 'turn/completed', 'turn', json(turn))
        FROM turns WHERE thread_id IN ('visible', 'quiet');
      INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq, live)
        VALUES ('reply', 'visible', 'first', 'agentMessage', 2, 2, 0),
               ('question', 'quiet', 'asking', 'request', 2, 2, 1);
      INSERT INTO run_notices VALUES ('visible', 'Check the invoices.', 'routine', 'paid', NULL, 0),
        ('quiet', 'Ask first.', 'routine', 'waiting', NULL, 1);
      INSERT INTO routine_state VALUES ('routine', NULL, '{"at":${NOW},"result":"Paid."}');
    `);
    db.prepare("INSERT INTO events VALUES ('quiet', 2, 'item/started', ?)").run(
      JSON.stringify({
        type: "item/started",
        turnId: "asking",
        item: card("question"),
      }),
    );
    const run = {
      id: "paid",
      routineId: "routine",
      at: NOW,
      threadId: "visible",
      message: parent,
      status: "completed",
      result: "Paid.",
    };
    db.prepare(`INSERT INTO routine_runs (id, routine_id, thread_id, turn_id, status, run)
       VALUES ('paid', 'routine', 'visible', 'first', 'completed', ?)`).run(
      JSON.stringify(run),
    );
    db.prepare(`INSERT INTO routine_runs (id, routine_id, thread_id, turn_id, status, run)
       VALUES ('waiting', 'routine', 'quiet', 'asking', 'completed', ?)`).run(
      JSON.stringify({
        ...run,
        id: "waiting",
        at: NOW + 1,
        threadId: "quiet",
        result: "Waiting for your answer.",
        message: null,
      }),
    );
    const summary = {
      type: "agentMessage",
      id: "summary",
      text: "",
      routine: { id: "routine", runId: "paid", name: "Invoices" },
    };
    const put = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?)");
    put.run(
      chatId,
      9,
      "item/completed",
      JSON.stringify({ type: "item/completed", turnId: "post", item: summary }),
    );
    put.run(
      chatId,
      10,
      "item/updated",
      JSON.stringify({
        type: "item/updated",
        turnId: "post",
        item: { ...summary, text: run.result },
      }),
    );
    db.prepare(`INSERT INTO items (id, thread_id, turn_id, type, start_seq, seq)
       VALUES ('summary', ?, 'post', 'agentMessage', 9, 10)`).run(chatId);
    db.prepare("UPDATE threads SET last_seq = 10 WHERE id = ?").run(chatId);
    db.close();

    const store = open();
    expect(store.routine("routine")).toMatchObject({
      threadId: null,
      nextRunAt: NOW,
      lastRun: { id: "waiting", asked: true },
    });
    expect(store.nextDue()).toBe(NOW);
    expect(allRuns(store)).toMatchObject([
      {
        threadId: "quiet",
        turnId: "asking",
        result: "Waiting for your answer.",
      },
      { ...run, turnId: "first" },
    ]);
    expect(store.lastShown("routine")).toEqual({ at: NOW, result: "Paid." });
    expect(store.runOfTurn("first")).toEqual({ ...run, turnId: "first" });
    expect(store.runNotice("first")).toBe("Check the invoices.");
    expect(store.runNotice("asking")).toBe("Ask first.");
    const link = { threadId: "visible", turnId: "first", itemId: "reply" };
    expect(store.eventsAfter(chatId, 8)).toMatchObject([
      { event: { item: { text: "", routine: link } } },
      { event: { item: { text: "Paid.", routine: link } } },
    ]);
    expect(store.thread("visible")).toMatchObject({
      parent,
      routineId: "routine",
    });
    expect(store.searchTitles(["invoices"], agentId, null, 2)).toMatchObject([
      { thread: { id: "quiet", routineId: "routine" } },
    ]);
    expect(store.eventsAfter("quiet", 0)[0]?.event).toEqual({
      type: "thread/updated",
      thread: store.thread("quiet"),
    });
    expect(store.openRequestsIn(["quiet"], 0, 1).requests).toMatchObject([
      { thread: "Invoices", item: { id: "question" } },
    ]);
    expect(store.routineWaiting("routine")).toBe(true);
    store.transaction(() =>
      store.append("quiet", {
        type: "item/updated",
        turnId: "asking",
        item: card("question", "closed"),
      }),
    );
    expect(store.routineWaiting("routine")).toBe(false);
    expect(store.threads(false).map(({ id }) => id)).not.toContain("quiet");
    store.close();
  });

  test("a database older than the baseline is moved aside, and a new one opens in its place", () => {
    const path = join(home, "runner.db");
    const old = new DatabaseSync(path);
    old.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE agents (id TEXT PRIMARY KEY, agent TEXT NOT NULL) STRICT;
      INSERT INTO agents (id, agent) VALUES ('a1', '{}');
      PRAGMA user_version = ${BASELINE_VERSION - 1};
    `);
    old.close();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = open();
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      `storage version ${BASELINE_VERSION - 1} is older than ${BASELINE_VERSION}, the oldest this host carries forward: moved to ${path}.bak, its agents and chats not carried over; starting a new database`,
    );
    logged.mockRestore();
    expect(store.agents()).toEqual([]);
    store.close();
    const kept = new DatabaseSync(`${path}.bak`);
    expect(kept.prepare("PRAGMA user_version").get()).toEqual({
      user_version: BASELINE_VERSION - 1,
    });
    expect(kept.prepare("SELECT id FROM agents").all()).toEqual([{ id: "a1" }]);
    kept.close();
    const fresh = new DatabaseSync(path);
    expect(fresh.prepare("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    fresh.close();
  });

  // A refusal leaves every file as it was, a write-ahead log of commits not yet in the file
  // included, so going back to the newer host, or to the update's backup, loses nothing: no file is
  // moved, made or checkpointed before every check that can refuse has passed.
  test.each([
    {
      case: "a newer database",
      make: () =>
        withPendingLog(join(home, "runner.db"), (db) =>
          db.exec(`
            CREATE TABLE agents (id TEXT PRIMARY KEY, agent TEXT NOT NULL) STRICT;
            INSERT INTO agents (id, agent) VALUES ('a1', '{}');
            PRAGMA user_version = ${SCHEMA_VERSION + 1};
          `),
        ),
      refusal: `${join(home, "runner.db")} is at storage version ${SCHEMA_VERSION + 1}, which a newer host wrote; this host knows up to ${SCHEMA_VERSION}. Run that version of the host or a later one; the database is left as it is.`,
    },
    {
      case: "a newer vault",
      make: () => {
        withPendingLog(join(home, "runner.db"), (db) =>
          db.exec(
            readFileSync(
              new URL("fixtures/version-62.sql", import.meta.url),
              "utf8",
            ),
          ),
        );
        newerVault();
      },
      refusal: `${join(home, "vault.db")} is at storage version 1, which a newer host wrote; this host knows up to 0. Run that version of the host or a later one; the vault is left as it is.`,
    },
    {
      case: "an old database, a backup, a newer vault",
      make: () => {
        withPendingLog(join(home, "runner.db"), (db) =>
          db.exec(`PRAGMA user_version = ${BASELINE_VERSION - 1}`),
        );
        const backup = new DatabaseSync(join(home, "runner.db.bak"));
        backup.exec(`PRAGMA user_version = ${BASELINE_VERSION - 2}`);
        backup.close();
        newerVault();
      },
      refusal: `${join(home, "vault.db")} is at storage version 1, which a newer host wrote; this host knows up to 0. Run that version of the host or a later one; the vault is left as it is.`,
    },
    // SQLite keeps the log beside the file a symlink leads to.
    {
      case: "a newer database through a symlink",
      make: () => {
        withPendingLog(join(home, "data.db"), (db) =>
          db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`),
        );
        symlinkSync(join(home, "data.db"), join(home, "runner.db"));
      },
      refusal: `${join(home, "runner.db")} is at storage version ${SCHEMA_VERSION + 1}, which a newer host wrote`,
    },
    {
      case: "a newer vault through a symlink",
      make: () => {
        databaseAt(FIXTURE_VERSION);
        newerVault("vault-data.db");
      },
      refusal: `${join(home, "vault.db")} is at storage version 1, which a newer host wrote`,
    },
  ])(
    "$case is refused, and every file is left byte for byte",
    ({ make, refusal }) => {
      make();
      const files = [
        "runner.db",
        "runner.db-wal",
        "runner.db.bak",
        "data.db",
        "data.db-wal",
        "vault.db",
        "vault.db-wal",
        "vault-data.db",
        "vault-data.db-wal",
        "vault.key",
      ].map((name) => join(home, name));
      const before = filesAt(files);
      expect(() => open()).toThrow(refusal);
      expect(filesAt(files)).toEqual(before);
    },
  );

  // A log an earlier backup left must not attach to the database moved into its name.
  test("a database moved aside replaces every file of an earlier backup", () => {
    const path = join(home, "runner.db");
    withPendingLog(`${path}.bak`, (db) =>
      db.exec(`
        CREATE TABLE old (x INTEGER) STRICT;
        INSERT INTO old (x) VALUES (60);
        PRAGMA user_version = 60;
      `),
    );
    const older = new DatabaseSync(path);
    older.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE old (x INTEGER) STRICT;
      INSERT INTO old (x) VALUES (61);
      PRAGMA user_version = 61;
    `);
    older.close();
    vi.spyOn(console, "error").mockImplementation(() => {});
    open().close();
    vi.restoreAllMocks();
    const kept = new DatabaseSync(`${path}.bak`);
    expect(kept.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 61,
    });
    expect(kept.prepare("SELECT x FROM old").all()).toEqual([{ x: 61 }]);
    kept.close();
  });

  // Two starts on one home take turns: the second reads nothing, moves nothing and makes no vault
  // key while the first holds the runner's lock, then waits for it as a restart waits for a runner
  // that is stopping, and opens the database as the first left it.
  test("a start waits for one in progress and decides on what it left", async () => {
    const path = join(home, "runner.db");
    const older = new DatabaseSync(path);
    older.exec(`
      CREATE TABLE agents (id TEXT PRIMARY KEY, agent TEXT NOT NULL) STRICT;
      PRAGMA user_version = ${BASELINE_VERSION - 1};
    `);
    older.close();
    // The first start, in progress: it holds the lock while it works.
    const first = new DatabaseSync(join(home, "runner.lock"));
    first.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
    const second = spawn(
      process.execPath,
      [join(import.meta.dirname, "fixtures", "start.ts"), path],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let output = "";
    // Its "starting" line, however long a loaded machine takes to start Node (`vi.waitFor` gave up
    // after a second), or how it ended without one.
    const starting = new Promise<void>((resolve, reject) => {
      second.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("starting")) resolve();
      });
      second.once("close", (code, signal) =>
        reject(
          new Error(
            `the second start ended with ${signal ?? `exit code ${code}`} before "starting", having printed ${JSON.stringify(output)}`,
          ),
        ),
      );
    });
    const exited = once(second, "exit");
    await starting;
    // Time in which a start that does not wait for the lock would read the version, make a key
    // and move the database; one that waits does nothing.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(join(home, "vault.key"))).toBe(false);
    expect(existsSync(`${path}.bak`)).toBe(false);
    // What the first start leaves: the old database moved aside and a member's at version 62.
    renameSync(path, `${path}.bak`);
    databaseAt(FIXTURE_VERSION);
    first.close();
    const [code] = await exited;
    expect(code).toBe(0);
    expect(JSON.parse(output.slice(output.indexOf("{")))).toEqual({
      agents: ["Bea", "Assistant"],
    });
    const kept = new DatabaseSync(`${path}.bak`);
    expect(kept.prepare("PRAGMA user_version").get()).toEqual({
      user_version: BASELINE_VERSION - 1,
    });
    kept.close();
  });

  // Code review of 4 Dec 2026: the repliers walked a thread's whole history when nothing counted.
  test("a thread's repliers are read from the indexes of turn-opening messages and agent messages", () => {
    open().close();
    const db = new DatabaseSync(join(home, "runner.db"));
    db.function("has_text", (text) => Number(String(text).trim() !== ""));
    const plan = (
      db
        .prepare(`EXPLAIN QUERY PLAN SELECT ${repliersOf("'t'")} AS repliers`)
        .all() as { detail: string }[]
    )
      .map(({ detail }) => detail)
      .join("\n");
    db.close();
    expect(plan).toContain("events_opening_messages");
    expect(plan).toContain("items_agent_replies");
  });

  // Code review of 4 Dec 2026: an archived default stayed primary, no flag made none primary, and a
  // host whose agents were all archived got no usable agent.
  test("a host whose agents are all archived starts with a new first agent beside them, its primary", async () => {
    const save = (agents: Agent[]) => {
      const store = open();
      store.transaction(() => {
        for (const one of agents) {
          store.saveAgent(one);
          if (store.thread(one.chatId) === undefined)
            store.append(one.chatId, {
              type: "thread/updated",
              thread: thread(one.chatId, one.id),
            });
        }
      });
      store.close();
    };
    const list = async () => {
      const { runner, client } = await startHost(scriptedModel().model);
      const { agents } = await client.request("agent/list", {});
      await client.close();
      await runner.close();
      return agents;
    };
    save(
      ["a", "b", "c"].map((id) => ({
        ...agent(id),
        primary: false,
        archived: true,
      })),
    );
    const agents = await list();
    expect(agents.filter(({ archived }) => archived)).toHaveLength(3);
    expect(agents.find(({ archived }) => !archived)).toMatchObject({
      name: "Assistant",
      primary: true,
    });
  });

  // A change to memory or a skill is a background review's when it starts after its turn
  // completed, by the order of events and not the clock, so a change in the completion's millisecond
  // during the turn stays the turn's; the mark names the thread's latest turn when it was recorded,
  // which the app places the line after, a thread's message sent to the chat meanwhile included.
  test("a change is a background review's by the order of events, after the thread's latest turn", () => {
    const { store } = storeWithTurn();
    store.transaction(() => {
      store.appendComplete("t", "u", {
        type: "memoryChanged",
        id: "m1",
        callId: "c",
      });
      store.append("t", {
        type: "turn/completed",
        turn: { ...turn("u"), status: "completed", completedAt: AT },
      });
      store.appendComplete("t", "u", { type: "memoryChanged", id: "m2" });
      store.append("t", { type: "turn/started", turn: turn("v") });
      store.append("t", {
        type: "turn/completed",
        turn: { ...turn("v"), status: "completed", completedAt: AT },
      });
    });
    const { plans } = readsOf(() =>
      store.transaction(() =>
        store.appendComplete("t", "u", { type: "memoryChanged", id: "m3" }),
      ),
    );
    const changes = store
      .latestTurns("t")
      .turns[0]?.items.filter(({ type }) => type === "memoryChanged");
    expect(changes).toEqual([
      { type: "memoryChanged", id: "m1", callId: "c", at: AT },
      { type: "memoryChanged", id: "m2", at: AT, review: { after: "u" } },
      { type: "memoryChanged", id: "m3", at: AT, review: { after: "v" } },
    ]);
    // The mark reads the thread's latest turn as the end of its range in `turns_by_thread`: no
    // sort, however many turns the thread holds.
    expect(plans).toContain(
      "SEARCH turns USING INDEX turns_by_thread (thread_id=? AND rowid<?)",
    );
    expect(plans.filter((line) => line.includes("TEMP B-TREE"))).toEqual([]);
  });

  // The runner reads the latest deletion's number as it starts: the last entry of its index, not a
  // walk of every item, however many items the database holds.
  test("a store opens reading the latest deletion as the last entry of its index", () => {
    const { store } = storeWithTurn();
    store.transaction(() => {
      store.append("t", { type: "turn/started", turn: turn("v") });
      store.deleteMessage("t", "message-u");
      store.deleteMessage("t", "message-v");
    });
    store.close();
    let deletions = 0;
    const opening = readsOf(() => {
      const reopened = open();
      deletions = reopened.deletions;
      reopened.close();
    });
    expect(deletions).toBe(2);
    expect(opening.plans.filter((line) => line.includes("items"))).toEqual([
      "SEARCH items USING COVERING INDEX items_deleted (deleted>?)",
    ]);
  });

  // request/list (Close all) reads the open cards of the threads it lists from their live
  // items and each one's thread by its key, so its cost follows those threads' open cards, never a
  // thread's history or another thread's cards.
  test("the listed threads' open cards are read from their live items, each thread by its key", () => {
    const store = open();
    store.transaction(() => {
      for (const [id, agentId] of [
        ["t1", "a"],
        ["t2", "b"],
      ] as const) {
        store.append(id, {
          type: "thread/updated",
          thread: thread(id, agentId),
        });
        store.append(id, { type: "turn/started", turn: turn(`u-${id}`) });
      }
      store.appendComplete("t1", "u-t1", card("q1"));
      store.appendComplete("t2", "u-t2", card("other"));
      store.appendComplete("t1", "u-t1", card("q2"));
      store.appendComplete("t1", "u-t1", card("settled", "closed"));
      store.appendComplete("t1", "u-t1", card("q3"));
    });
    // Pages of two: the listed thread's open cards only, in the order asked, then the rest.
    const first = store.openRequestsIn(["t1"], 0, 2);
    expect(first.requests.map(({ item }) => item.id)).toEqual(["q1", "q2"]);
    const rest = store.openRequestsIn(["t1"], first.next ?? -1, 2);
    expect([rest.requests.map(({ item }) => item.id), rest.next]).toEqual([
      ["q3"],
      null,
    ]);
    expect(
      store
        .openRequestsIn(["t1", "t2"], 0, 50)
        .requests.map(({ item }) => item.id),
    ).toEqual(["q1", "other", "q2", "q3"]);
    const { plans } = readsOf(() => store.openRequestsIn(["t1"], 0, 50));
    store.close();
    // Only seeks: the listed IDs, each one's live items, its events and its thread by key, the
    // order of a few open cards sorted apart.
    const byKey = /^SEARCH threads USING INDEX \S+ \(id=\?\)$/;
    expect(plans).toEqual([
      expect.stringMatching(byKey),
      "LIST SUBQUERY 1",
      "SCAN json_each VIRTUAL TABLE INDEX 1:",
      "REUSE LIST SUBQUERY 1",
      "SEARCH items USING INDEX items_live (thread_id=? AND n>?)",
      expect.stringMatching(
        /^SEARCH events USING INDEX \S+ \(thread_id=\? AND seq=\?\)$/,
      ),
      "USE TEMP B-TREE FOR ORDER BY",
      // Each listed thread's title, by its key.
      expect.stringMatching(byKey),
    ]);
  });

  // A row is a record, so a settled card's row stays with its outcome, and it is read however
  // the card was settled (an answer, Skip or Close all, the agent's withdrawal), so the unread
  // count holds only what still needs the member.
  test("settling a card, by anyone, marks its row read and sends it changed with the count after", () => {
    const sent: [Activity, string, number][] = [];
    const store: Store = new Store(
      join(home, "runner.db"),
      () => {},
      () => {},
      () => NOW,
      (row, change) => sent.push([row, change, store.unreadActivity()]),
    );
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t", "a") });
      store.append("t", { type: "turn/started", turn: turn("u") });
      for (const id of ["answered", "closed", "withdrawn", "open"])
        store.append("t", {
          type: "item/started",
          turnId: "u",
          item: card(id, "open"),
        });
    });
    expect(store.unreadActivity()).toBe(4);
    sent.length = 0;
    for (const status of ["answered", "closed", "withdrawn"] as const)
      store.transaction(() =>
        store.append("t", {
          type: "item/updated",
          turnId: "u",
          item: card(status, status),
        }),
      );
    expect(
      sent.map(([row, change, unread]) => [
        row.itemId,
        row.status,
        row.read,
        change,
        unread,
      ]),
    ).toEqual([
      ["answered", "answered", true, "changed", 3],
      ["closed", "closed", true, "changed", 2],
      ["withdrawn", "withdrawn", true, "changed", 1],
    ]);
    // The rows stay, newest first, each with how it ended; only the open card's counts.
    expect(
      store
        .activities(null, 10)
        .map(({ itemId, status, read }) => [itemId, status, read]),
    ).toEqual([
      ["open", null, false],
      ["withdrawn", "withdrawn", true],
      ["closed", "closed", true],
      ["answered", "answered", true],
    ]);
    store.close();
  });

  // Settling a card finds its row by its item's index, never the thread's history.
  test("settling a card finds its row by its index", () => {
    const store = open();
    const card = (id: string, status: "open" | "answered") => ({
      type: "request" as const,
      id,
      request: {
        kind: "question" as const,
        question: `${id}?`,
        options: [{ id: "1", label: "Yes" }],
      },
      status,
      answer:
        status === "answered"
          ? { type: "option" as const, optionId: "1" }
          : null,
    });
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t", "a") });
      store.append("t", { type: "turn/started", turn: turn("u") });
      store.appendComplete("t", "u", card("answered", "open"));
      store.appendComplete("t", "u", card("open", "open"));
    });
    const { plans } = readsOf(() =>
      store.transaction(() =>
        store.append("t", {
          type: "item/updated",
          turnId: "u",
          item: card("answered", "answered"),
        }),
      ),
    );
    expect(plans).toContainEqual(
      expect.stringContaining("USING INDEX activity_by_item"),
    );
    store.close();
  });

  // A reaction is a row of its own, which a page carries on its message's turn, once per author
  // and emoji, and which goes with the message.
  test("a page carries the reactions on the message's turn until the message is deleted", () => {
    const store = open();
    const heart = { itemId: "m", emoji: "❤️", agentId: "a", at: NOW };
    const coder = { ...heart, emoji: "👩‍💻" };
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t", "a") });
      store.append("t", {
        type: "turn/started",
        turn: {
          ...turn("u"),
          items: [{ type: "userMessage", id: "m", text: "Thanks!" }],
        },
      });
      expect(store.react("t", "u", heart)).toBe(true);
      expect(store.react("t", "u", heart)).toBe(false);
      expect(store.react("t", "u", coder)).toBe(true);
    });
    expect(store.latestTurns("t").turns[0]?.reactions).toEqual([heart, coder]);

    store.transaction(() => store.deleteMessage("t", "m"));
    expect(store.latestTurns("t").turns[0]).not.toHaveProperty("reactions");
    store.close();
  });

  // The host keeps where a thread's unread replies start: the unread dot and New line came from
  // the window's page of Activity, so a reconnect that loaded only the newest rows lost them.
  test("a thread's unread replies start at its oldest reply row unread, carried by its thread/updated as rows arrive and go read", () => {
    const { store, sent } = storeWithTurn();
    const onMessage = {
      ...thread("t", "a"),
      ownerChatId: "c",
      parent: { threadId: "c", itemId: "m" },
    };
    const replyTurn = (id: string) => {
      store.append("t", { type: "turn/started", turn: turn(id) });
      const item = {
        type: "agentMessage" as const,
        id: `reply-${id}`,
        text: "Done.",
      };
      store.append("t", { type: "item/started", turnId: id, item });
      store.append("t", { type: "item/completed", turnId: id, item });
      const { items: _, ...ended } = turn(id);
      store.append("t", {
        type: "turn/completed",
        turn: { ...ended, status: "completed", completedAt: NOW },
      });
      // The caller's header, read before the turn ended, says nothing of the reply's row.
      store.append("t", { type: "thread/updated", thread: onMessage });
    };
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: onMessage });
      store.append("t", {
        type: "turn/completed",
        turn: { ...turn("u"), status: "completed", completedAt: NOW },
      });
    });
    const header = () => {
      const last = sent.findLast(
        ({ event }) => event.type === "thread/updated",
      );
      return last?.event.type === "thread/updated" ? last.event.thread : null;
    };
    store.transaction(() => replyTurn("v"));
    store.transaction(() => replyTurn("w"));
    expect(header()?.unreadFrom).toBe("v");
    expect(store.thread("t")?.unreadFrom).toBe("v");
    const [newest, oldest] = store.activities(null, 2);
    if (!newest || !oldest) throw new Error("no rows");
    // Reading the oldest row moves the start to the next; reading the thread's rows clears it.
    const before = sent.length;
    store.transaction(() => store.readActivity({ id: oldest.id }));
    expect(sent.length).toBe(before + 1);
    expect(header()?.unreadFrom).toBe("w");
    const { plans } = readsOf(() =>
      store.transaction(() =>
        store.readActivity({ threadId: "t", through: newest.id }),
      ),
    );
    expect(header()?.unreadFrom).toBeNull();
    expect(plans.join("\n")).toContain("activity_unread_replies");
    // A read that changes no start sends no header.
    const after = sent.length;
    store.transaction(() =>
      store.readActivity({ threadId: null, through: newest.id }),
    );
    expect(sent.length).toBe(after);
    store.close();
  });

  test("a pending answer from before model upgrades is counted in UTF-16 units without changing it", () => {
    databaseAt(FIXTURE_VERSION);
    const db = new DatabaseSync(join(home, "runner.db"));
    db.prepare(
      "INSERT INTO deliveries (thread_id, item_id, text, words, held) VALUES ('old', 'card', ?, 1, 0)",
    ).run("A🌍");
    db.close();
    const store = open();
    expect(store.longestUnsentAnswer("old")).toBe(3);
    expect(store.nextDelivery("old", true)?.text).toBe("A🌍");
    store.close();
  });

  test("an alias preview reads assigned headers by alias and ID without scanning unrelated work", () => {
    const store = open();
    store.saveAgent(agent("a"));
    const selection = { modelId: "scripted", aliasId: "writing" };
    store.saveRoutine(routine({ selection }));
    store.transaction(() =>
      store.append("t", {
        type: "thread/updated",
        thread: { ...thread("t"), ...selection },
      }),
    );
    const { plans, rows } = readsOf(() => {
      store.aliasUses("writing", "thread", "t", 1);
      store.aliasUses("writing", "routine", "routine", 1);
    });
    expect(rows.map(({ id }) => id)).toEqual(["t", "routine"]);
    expect(plans.join("\n")).toContain("threads_by_alias");
    expect(plans.join("\n")).toContain("routines_by_alias");
    expect(plans.join("\n")).not.toMatch(/SCAN |TEMP B-TREE/);
    store.close();
  });

  // Code review of 4 Dec 2026: the fit check of a new model read every delivery ever sent.
  test("the fit check of a new model reads the unsent deliveries' index, past a large sent history", () => {
    const store = open();
    store.transaction(() => {
      for (let n = 0; n < 500; n++)
        store.saveDelivery(
          "t",
          delivery(`sent-${n}`, { text: "x".repeat(50), words: true }),
        );
      store.saveDelivery(
        "t",
        delivery("waiting", { text: "y".repeat(80), words: true }),
      );
    });
    store.close();
    const db = new DatabaseSync(join(home, "runner.db"));
    db.exec(
      "UPDATE deliveries SET turn_id = 'old', sent = 1 WHERE item_id LIKE 'sent-%'",
    );
    db.close();
    const again = open();
    const { plans, rows } = readsOf(() =>
      expect(again.longestUnsentAnswer("t")).toBe(80),
    );
    again.close();
    expect(plans.join("\n")).toContain("deliveries_by_size");
    expect(rows).toHaveLength(1);
  });

  // Code review of 4 Dec 2026: a wake that failed before its request kept the answer it claimed
  // unsent, so a smaller model was refused for good though later requests carried that answer.
  test("a request of the thread marks every delivery claimed in it sent, a failed turn's too", () => {
    const store = open();
    store.transaction(() => {
      store.saveDelivery(
        "t",
        delivery("answer", { text: "z".repeat(90), words: true }),
      );
      const pending = store.nextDelivery("t", true);
      if (pending === undefined) throw new Error("no delivery");
      store.claimDelivery(pending.n, "failed", pending.text);
    });
    expect(store.longestUnsentAnswer("t")).toBe(90);
    store.transaction(() => store.markSent("t"));
    expect(store.longestUnsentAnswer("t")).toBe(0);
    store.close();
  });

  // A sign-in that failed on its way took the server through `failed`, which dropped the agent's
  // count and its routines' hold, and its return to `needs_sign_in` added a second request.
  test("a connection's sign-in is one request, counted until it is settled, whatever state the server passes through", () => {
    const store = open();
    const server = { id: "s1", agentId: "a", name: "oauth" };
    store.transaction(() => {
      store.saveAgent(agent("a"));
      store.append("chat-a", {
        type: "thread/updated",
        thread: thread("chat-a", "a"),
      });
      store.noteSignIn(server);
      store.noteSignIn(server);
    });
    expect(store.agent("a")?.signIns).toBe(1);
    const rows = store.activities(null, 10);
    expect(rows.filter(({ kind }) => kind === "signIn")).toHaveLength(1);
    store.transaction(() => store.settleSignIn(server, "answered"));
    expect(store.agent("a")?.signIns).toBe(0);
    store.close();
  });

  // An agent's read counted every open sign-in it had, and finding one connection's request scanned
  // the agent's others; the count stops at its cap and the lookup reads that connection's entry.
  test("an agent's sign-ins are counted up to their cap, and one connection's request is found by its own entry", () => {
    const store = open();
    store.transaction(() => {
      store.saveAgent(agent("a"));
      store.append("chat-a", {
        type: "thread/updated",
        thread: thread("chat-a", "a"),
      });
      for (const n of Array.from({ length: MAX_SIGN_INS + 50 }, (_, n) => n))
        store.noteSignIn({ id: `s${n}`, agentId: "a", name: `server ${n}` });
    });
    expect(store.agent("a")?.signIns).toBe(MAX_SIGN_INS);
    const newest = store.activities(null, 1);
    const reads = readsOf(() =>
      store.transaction(() =>
        store.noteSignIn({ id: "s7", agentId: "a", name: "server 7" }),
      ),
    );
    expect(reads.plans).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /USING INDEX activity_sign_ins \(<expr>=\? AND <expr>=\?\)/,
        ),
      ]),
    );
    // Its request is open already, so none is added.
    expect(store.activities(null, 1)).toEqual(newest);
    store.close();
  });

  // Reading an agent counted its sign-ins from every connection's record, and finding the next due
  // routine checked each archived agent's routine before it; both read only what they count.
  test("an agent's read and the next due routine read neither its connections nor archived agents' routines", () => {
    const store = open();
    store.transaction(() => {
      store.saveAgent(agent("a"));
      store.saveAgent({ ...agent("b"), primary: false, archived: true });
      store.saveRoutine(
        routine({ id: "archived", agentId: "b", nextRunAt: NOW }),
      );
      store.saveRoutine(routine({ nextRunAt: NOW + 1 }));
    });
    const reads = readsOf(() => {
      store.agent("a");
      expect(store.nextDue()).toBe(NOW + 1);
      expect(store.dueRoutines(NOW + 1, 50, []).map(({ id }) => id)).toEqual([
        "routine",
      ]);
    });
    expect(
      reads.plans.filter((line) => /mcp_servers|CORRELATED/.test(line)),
    ).toEqual([]);
    expect(reads.plans).toEqual(
      expect.arrayContaining([
        expect.stringContaining("USING INDEX activity_sign_ins"),
        expect.stringContaining("USING INDEX routines_due"),
      ]),
    );
    store.close();
  });

  // A routine's history keeps its newest lines, read a page at a time; the oldest goes as a new one
  // comes, and the routine's thread, which holds every run, stays.
  test("a routine's history pages from a run, and its oldest line goes past its limit", () => {
    const store = open();
    const lines = Array.from(
      { length: MAX_ROUTINE_RUNS },
      (_, n): RoutineRun => ({
        ...runLine(`run-${n}`, "missed"),
        at: NOW + n,
        status: "completed",
        result: "Nothing is overdue.",
        threadId: `t-${n}`,
      }),
    );
    // Runs can arrive out of order when the host wakes. The oldest goes even if saved last.
    for (const line of lines.toReversed()) store.saveRun(line);
    const first = store.runs("routine", 20);
    expect(first.runs.map(({ id }) => id)).toEqual(
      lines
        .slice(-20)
        .reverse()
        .map(({ id }) => id),
    );
    expect(first.more).toBe(true);
    const last = store.runs("routine", 20, `run-${19}`);
    expect(last).toEqual({
      runs: lines.slice(0, 19).reverse(),
      more: false,
    });
    store.saveRun({ ...runLine("newest", "missed"), at: NOW + 1000 });
    expect(store.runById("run-0")).toBeUndefined();
    expect(store.runs("routine", 1).runs[0]?.id).toBe("newest");
    store.close();
  });

  // Opening a conversation walked all of its Activity rows to leave out those that open the agent's
  // details; it reads its unread rows that open in it from their index.
  test("opening a conversation reads its rows from the index of unread rows that open in it", () => {
    const store = open();
    const reads = readsOf(() =>
      store.transaction(() =>
        store.readActivity({ threadId: "chat", through: 1_000 }),
      ),
    );
    expect(reads.plans).toEqual(
      expect.arrayContaining([
        expect.stringContaining("USING INDEX activity_unread_in_place"),
      ]),
    );
    expect(
      reads.plans.filter((line) =>
        /SCAN activity|activity_by_thread/.test(line),
      ),
    ).toEqual([]);
    store.close();
  });

  // The last result shown in the chat outlives the history's lines, so as many quiet runs as the
  // history holds, which showed nothing, keep the last result that did show.
  test("a routine's last shown result outlives its history's limit", () => {
    const store = open();
    store.saveRoutine(routine({ report: "attention" }));
    const shown: RoutineRun = {
      ...runLine("shown", "missed"),
      status: "completed",
      result: "2 invoices are overdue.",
    };
    store.saveRun(shown);
    store.saveShown("routine", shown);
    quietLines(store, MAX_ROUTINE_RUNS);
    expect(allRuns(store).map(({ id }) => id)).not.toContain("shown");
    expect(store.lastShown("routine")).toEqual(shown);
    store.close();
  });

  // A run whose turn ignored its stop at the hour still runs while later times add their lines:
  // the history's limit takes the oldest ended lines, never the running one its end needs.
  test("a routine's history keeps its running run's line past its limit of lines", () => {
    const store = open();
    store.saveRoutine(routine());
    store.saveRun(runLine("running", "running"));
    // A missed time's line for each slot of the history.
    missedLines(store, MAX_ROUTINE_RUNS);
    const runs = allRuns(store);
    expect(runs).toHaveLength(MAX_ROUTINE_RUNS);
    expect(runs.at(-1)?.id).toBe("running");
    expect(runs[0]?.id).toBe(`missed-${MAX_ROUTINE_RUNS - 1}`);
    store.close();
  });
});

// Code review of 4 Dec 2026: the host flattened and cut the reply before the app parsed it, so a
// long bold phrase kept its marks, a fenced block ran on and a cut link showed its target.
test("an agent's last message is its plain text, taken from the whole reply before it is cut between graphemes", () => {
  const bold = `**${"A long bold phrase ".repeat(20).trim()}**`;
  expect(lastMessage("agent", bold)?.text).toBe(
    "A long bold phrase ".repeat(20).trim().slice(0, 200).trim(),
  );
  expect(
    lastMessage("agent", "Steps:\n- book the movers\n- tell the landlord")
      ?.text,
  ).toBe("Steps: book the movers tell the landlord");
  expect(
    lastMessage("agent", "```sh\nnpm test\nnpm run lint\n```\nThen push.")
      ?.text,
  ).toBe("npm test Then push.");
  expect(
    lastMessage(
      "agent",
      `Read [the circular](https://example.com/${"x".repeat(300)}) first.`,
    )?.text,
  ).toBe("Read the circular first.");
  expect(lastMessage("agent", `${"é".repeat(199)}👩‍💼`)?.text).toBe(
    "é".repeat(199),
  );
  // The member's words are shown as written.
  expect(lastMessage("member", "**as typed**")?.text).toBe("**as typed**");
});
