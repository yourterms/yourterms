// The runner's database through `Store`, on a temporary file: what the views and the live items
// hold against what the log holds, and what deleting a chat leaves.
import { existsSync, readFileSync } from "node:fs";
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
import { MAX_ROUTINE_RUNS } from "@yourterms/protocol";
import { describe, expect, test, vi } from "vitest";
import { home, reply, useHost } from "./fixtures/host.ts";
import { scriptedModel } from "./fixtures/scripted-model.ts";
import { claimDeliveries } from "./requests.ts";
import { MIGRATIONS, repliersOf } from "./schema.ts";
import { digestOf, lastMessage, Store } from "./store.ts";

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
    primary: true,
    pinned: false,
    hidden: false,
    archived: false,
    unread: false,
    failed: false,
    createdAt: NOW,
  };
}

function thread(id: string, agentId: string | null): Thread {
  return {
    id,
    title: "Hello",
    projectId: null,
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

/**
 * The version 30 runner's database (fixtures/version-30.sql) taken through the steps up to
 * `version`, with the functions the store gives them, marked as that version.
 */
function databaseAt(version: number): DatabaseSync {
  // Not defensive, so the full-text tables' shadow tables take their rows.
  const old = new DatabaseSync(join(home, "runner.db"), { defensive: false });
  old.exec(
    readFileSync(new URL("fixtures/version-30.sql", import.meta.url), "utf8"),
  );
  old.function("payload_digest", (payload) => digestOf(String(payload)));
  old.function("has_text", (text) =>
    typeof text === "string" && text.trim() !== "" ? 1 : 0,
  );
  old.function("plain_line", (text) =>
    typeof text === "string" ? text : null,
  );
  for (let step = 31; step <= version; step++) old.exec(MIGRATIONS[step] ?? "");
  old.exec(`PRAGMA user_version = ${version}`);
  return old;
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
    store.append("t", { type: "thread/updated", thread: thread("t", null) });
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
      result: "Nothing needed your attention.",
    });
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
      store.saveTurnContext("u", "");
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
        { headers: {}, env: {}, clientSecret: null, oauth: {} },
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
      store.saveTurnContext("u", "");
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
      store.savePrefix("t", [], "scripted", "{}");
      store.replacePrefix("t", [], "scripted", "{}");
      store.saveUsed("t", { skills: ["invoices"], documents: [] });
      store.saveCompaction("t", {
        cut: { turnId: "u", index: 0 },
        checkpoint: "Summary",
        prefix: [],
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
          message: { threadId: "chat", itemId: "message" },
        },
        "u",
      );
      store.saveNotice("t", "The run's notice.", "routine", "run");
      store.recordStart("routine", NOW, NOW - 60 * 60_000);
    });

    store.transaction(() => store.deleteThread("t"));
    // The run keeps its line in the history, without the thread.
    expect(store.runs("routine")).toEqual([
      expect.objectContaining({ threadId: null, message: null }),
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
      mcp_servers: 1,
      files: 1,
      projects: 0,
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
      continuations: 0,
      deliveries: 0,
      logs: 0,
      log_totals: 0,
      reviews: 0,
      forks: 0,
      fork_pointers: 0,
      fork_unfinished: 0,
      placeholder_titles: 0,
      activity: 0,
      attachments: 0,
      thread_texts: 0,
      thread_titles: 0,
      reactions: 0,
      // The agent's: what deleted messages' files left in its computer, none here.
      removals: 0,
      // The host's, of no chat.
      shown_models: 0,
      // The agent's routine, its run's line and its start, which the hourly cap counts.
      routines: 1,
      routine_runs: 1,
      routine_starts: 1,
      // Its streak and last shown result: none, as its one run completed with no shown result kept.
      routine_state: 0,
      run_notices: 0,
    });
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
      store.append("t", { type: "thread/updated", thread: thread("t", null) });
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
      store.savePrefix("chat", prefix("Before"), "scripted");
      said("chat", "c1", "early");
      // The member's message of the next turn went out with the replaced prefix.
      store.append("chat", { type: "turn/started", turn: turn("c2") });
      store.replacePrefix("chat", prefix("After"), "scripted");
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
        prefix: prefix("Summarised"),
        turnId: "c2",
        at: NOW,
      });
      store.deleteThread("other");
      said("chat", "c2", "newest");
      // A new prefix after the summary, which the summary's own stays before.
      store.replacePrefix("chat", prefix("Replaced"), "scripted");
      on("on-early", "early");
      on("on-message", "message-c2");
      on("on-newest", "newest");
      on("on-posted", "posted");
    });
    expect(store.compaction("on-posted")?.checkpoint).toBe("Summary");
    expect(store.prefix("on-early")).toEqual(prefix("Before"));
    expect(store.prefix("on-message")).toEqual(prefix("After"));
    expect(store.compaction("on-message")).toBeUndefined();
    expect(store.compaction("on-newest")).toMatchObject({
      checkpoint: "Summary",
      prefix: prefix("Summarised"),
    });
    expect(store.compaction("chat")?.prefix).toEqual(prefix("Replaced"));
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
        store.saveTurnContext("c1", "");
        store.savePrefix("chat", prefix, "scripted");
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
        store.saveTurnContext("c2", "");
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

  // Reply in thread checks a review's change against the turn's review changes alone, without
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
      store.saveTurnContext("c1", "");
      deliver("task");
      store.append("chat", {
        type: "turn/started",
        turn: {
          ...turn("w1"),
          items: [{ type: "wake", id: "wake-w1" }],
          woke: [{ turnId: "c1", itemId: "task" }],
        },
      });
      store.saveTurnContext("w1", "");
      deliver("answer");
      store.append("fork", {
        type: "thread/updated",
        thread: {
          ...thread("fork", "a"),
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
      store.saveTurnContext("c1", "");
      store.append("chat", { type: "turn/started", turn: turn("c2") });
      store.saveTurnContext("c2", "");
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
            parent: { threadId: "chat", itemId: `message-c1` },
            lastActivityAt: NOW + id.length,
          },
        });
      store.saveFork("fork", "chat", "message-c1");
      store.append("fork", { type: "turn/started", turn: turn("f1") });
      store.saveTurnContext("f1", "");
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
        expect.stringMatching(
          /threads_on_messages \(<expr>=\? AND <expr><\?\)/,
        ),
      ]),
    );
    store.close();
  });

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

  // The agents-only app wiped every chat, so a database from before it is kept, not read.
  test("a database older than the baseline is moved aside, and a new one opens in its place", () => {
    const path = join(home, "runner.db");
    const old = new DatabaseSync(path);
    old.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE agents (id TEXT PRIMARY KEY, agent TEXT NOT NULL) STRICT;
      INSERT INTO agents (id, agent) VALUES ('a1', '{}');
      PRAGMA user_version = 27;
    `);
    old.close();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = open();
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      `storage version 27 is older than 30: moved to ${path}.bak, its agents and chats not carried over; starting a new database`,
    );
    logged.mockRestore();
    expect(store.agents()).toEqual([]);
    store.close();
    const kept = new DatabaseSync(`${path}.bak`);
    expect(kept.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 27,
    });
    expect(kept.prepare("SELECT id FROM agents").all()).toEqual([{ id: "a1" }]);
    kept.close();
    const fresh = new DatabaseSync(path);
    expect(fresh.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 55,
    });
    fresh.close();
  });

  // From the baseline on, a new version is a step that keeps the data, run in order: version 31
  // added the delivery claims' indexes, version 32 threads on a message, version 33 Activity's
  // rows, version 34 deletion's item links and receipts kept as digests, and version 35 item
  // numbers that never come back and prefix revisions, version 36 the thread fields version 32
  // added in the headers and events stored before it, version 37 the agent's model, and
  // version 38 the primary agent, no avatar letter, the failed mark, and a thread's repliers and
  // open questions. The database is one the version 30 runner wrote (fixtures/version-30.sql).
  test("a version 30 database is brought to the schema with its agent's chat kept, which opens, replays and takes a turn", async () => {
    const path = join(home, "runner.db");
    // Not defensive, so the full-text tables' shadow tables take their rows.
    const old = new DatabaseSync(path, { defensive: false });
    old.exec(
      readFileSync(new URL("fixtures/version-30.sql", import.meta.url), "utf8"),
    );
    const row = <Row>(sql: string) => old.prepare(sql).get() as Row;
    const { id: agentId, chatId } = row<{ id: string; chatId: string }>(
      "SELECT id, agent ->> '$.chatId' AS chatId FROM agents",
    );
    const { id: followUp, sentAs } = row<{ id: string; sentAs: string }>(
      "SELECT id, event ->> '$.item.sentAs' AS sentAs FROM items JOIN events ON events.thread_id = items.thread_id AND events.seq = items.seq WHERE items.type = 'followUp'",
    );
    const { id: fileId } = row<{ id: string }>("SELECT id FROM files");
    const { id: receipt, payload } = row<{ id: string; payload: string }>(
      "SELECT id, payload FROM submissions WHERE payload LIKE '%Later.%'",
    );
    const { chatModel } = row<{ chatModel: string }>(
      `SELECT thread ->> '$.modelId' AS chatModel FROM threads WHERE id = '${chatId}'`,
    );
    // A thread of the agent on another model than its chat's, with a meter counted for that model.
    old.exec(`INSERT INTO threads (id, last_seq, thread) SELECT 'other', 0,
      json_set(thread, '$.id', 'other', '$.modelId', 'large',
        '$.context', json('{"tokens":10,"limit":100,"window":200}'))
      FROM threads WHERE id = '${chatId}'`);
    old.close();

    const store = open();
    expect(
      store.agents().map(({ id, chatId, modelId }) => [id, chatId, modelId]),
    ).toEqual([[agentId, chatId, chatModel]]);
    // The thread on another model takes the agent's, and its meter waits for its next model call.
    const other = store.thread("other");
    expect(other?.modelId).toBe(chatModel);
    expect(other?.context).toBeUndefined();
    expect(store.thread(chatId)?.modelId).toBe(chatModel);
    expect(store.agents()[0]).toMatchObject({ primary: true, failed: false });
    expect(store.agents()[0]).not.toHaveProperty("avatar");
    expect(store.agents()[0]).not.toHaveProperty("default");
    expect(store.thread(chatId)).toMatchObject({
      repliers: ["agent", "member"],
      openQuestions: 0,
    });
    expect(
      store
        .latestTurns(chatId)
        .turns.map(({ items }) =>
          items.flatMap((item) =>
            item.type === "userMessage" || item.type === "agentMessage"
              ? [item.text]
              : [],
          ),
        ),
    ).toEqual([
      ["Hello.", "Hi."],
      ["Later.", "Got it."],
    ]);
    // A receipt keeps a digest of its payload from then on, not its text.
    expect(store.receipt(receipt)?.digest).toBe(digestOf(payload));
    store.close();
    const migrated = new DatabaseSync(path);
    expect(migrated.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 55,
    });
    // The follow-up's link and its file's references, which a deletion follows, are filled in:
    // the follow-up's and the message's it was sent as.
    expect(
      migrated.prepare("SELECT link FROM items WHERE id = ?").get(followUp),
    ).toEqual({ link: sentAs });
    expect(migrated.prepare("SELECT * FROM attachments").all()).toEqual([
      { file_id: fileId, item_id: followUp },
      { file_id: fileId, item_id: sentAs },
    ]);
    migrated.close();
    expect(existsSync(`${path}.bak`)).toBe(false);

    // A database that ran version 32's step without it, a turn there counting on from the missing
    // count and storing null, is mended the same way.
    const ran = new DatabaseSync(path);
    ran.exec(`
      UPDATE threads SET thread = json_remove(json_set(thread, '$.replies', json('null')), '$.parent');
      UPDATE events SET event = json_remove(event, '$.thread.parent', '$.thread.replies')
        WHERE type = 'thread/updated';
      ALTER TABLE prefixes DROP COLUMN model;
      ALTER TABLE prefix_revisions DROP COLUMN model;
      PRAGMA user_version = 35;
    `);
    ran.close();
    open().close();

    // A runner opens the chat as it was, replays its events and takes a turn on it, counting the
    // chat's two messages and two replies on.
    const { model, nextCall } = scriptedModel();
    const { runner, client } = await startHost(model);
    const { snapshot } = await client.request("thread/subscribe", {
      threadId: chatId,
      afterSeq: null,
    });
    expect(snapshot?.thread).toMatchObject({ parent: null, replies: 4 });
    expect(snapshot?.turns).toHaveLength(2);
    await client.request("thread/unsubscribe", { threadId: chatId });
    await client.request("thread/subscribe", { threadId: chatId, afterSeq: 0 });
    const replayed = client.events.flatMap(({ threadId, event }) =>
      threadId === chatId && event.type === "thread/updated"
        ? [event.thread]
        : [],
    );
    expect(replayed.length).toBeGreaterThan(0);
    expect(replayed.at(-1)).toMatchObject({
      parent: null,
      replies: 4,
      repliers: ["agent", "member"],
    });
    const { turnId } = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId: chatId,
      text: "And now?",
    });
    const call = await reply(nextCall, "Now.");
    await client.turnCompleted(turnId);
    expect(JSON.stringify(call.prompt)).toContain("Got it.");
    const { snapshot: after } = await client.request("thread/subscribe", {
      threadId: chatId,
      afterSeq: null,
    });
    expect(after?.thread.replies).toBe(6);
    // A client that last saw the moved thread at its sequence before the step hears of the change.
    await client.request("thread/subscribe", {
      threadId: "other",
      afterSeq: 0,
    });
    const moved = await client.event(
      ({ threadId, event }) =>
        threadId === "other" && event.type === "thread/updated",
    );
    expect(moved).toMatchObject({
      seq: 1,
      event: { thread: { modelId: chatModel } },
    });
    expect(moved.event).not.toHaveProperty("thread.context");
    await client.close();
    await runner.close();

    // The newest item's number does not come back once its chat is deleted.
    const reopened = new DatabaseSync(path);
    const { n: newest } = reopened
      .prepare("SELECT max(n) AS n FROM items")
      .get() as { n: number };
    reopened.close();
    const again = open();
    again.transaction(() => {
      again.deleteThread("other");
      again.deleteThread(chatId);
      again.append("new", {
        type: "thread/updated",
        thread: thread("new", agentId),
      });
      again.append("new", { type: "turn/started", turn: turn("v") });
    });
    again.close();
    const numbered = new DatabaseSync(path);
    const { n } = numbered
      .prepare("SELECT n FROM items WHERE id = 'message-v'")
      .get() as { n: number };
    expect(n).toBeGreaterThan(newest);
    numbered.close();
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
  test("a host settles the primary agent as it starts: the oldest open agent, shown, else a new first agent beside the archived ones", async () => {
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
    save([
      { ...agent("a"), archived: true },
      { ...agent("b"), primary: false, hidden: true, createdAt: NOW + 1 },
      { ...agent("c"), primary: false, createdAt: NOW + 2 },
    ]);
    expect(
      (await list()).map(({ id, primary, hidden }) => [id, primary, hidden]),
    ).toEqual([
      ["a", false, false],
      ["b", true, false],
      ["c", false, false],
    ]);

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

  // A database at version 36, from before the agent's model, or 37, with it, takes the steps after
  // its own, 37 then 38 or 38 alone.
  test.each([36, 37])(
    "a version %i database is brought to the schema: its agent primary on its chat's model, without its letter, its chat with repliers",
    (version) => {
      const path = join(home, "runner.db");
      const old = databaseAt(version);
      const { chatId, chatModel } = old
        .prepare(
          `SELECT agent ->> '$.chatId' AS chatId, (SELECT thread ->> '$.modelId' FROM threads
           WHERE threads.id = agents.agent ->> '$.chatId') AS chatModel FROM agents`,
        )
        .get() as { chatId: string; chatModel: string };
      old.close();

      const store = open();
      const [agent] = store.agents();
      expect(agent).toMatchObject({
        chatId,
        modelId: chatModel,
        primary: true,
        failed: false,
      });
      expect(agent).not.toHaveProperty("avatar");
      expect(agent).not.toHaveProperty("default");
      expect(agent?.compactAt).toBeNull();
      expect(store.thread(chatId)).toMatchObject({
        modelId: chatModel,
        repliers: ["agent", "member"],
        openQuestions: 0,
      });
      store.close();
      const migrated = new DatabaseSync(path);
      expect(migrated.prepare("PRAGMA user_version").get()).toEqual({
        user_version: 55,
      });
      migrated.close();
    },
  );

  // Code review: an item indexed before the index kept times (0) has no known start, so an update
  // of it carries none, never the epoch as its start.
  test("an item the index has no time for carries none when it is updated", () => {
    const { store } = storeWithTurn();
    store.transaction(() =>
      store.append("t", {
        type: "item/completed",
        turnId: "u",
        item: card("q"),
      }),
    );
    store.close();
    const old = new DatabaseSync(join(home, "runner.db"));
    old.exec("UPDATE items SET at = 0 WHERE id = 'q'");
    old.close();
    const reopened = open();
    reopened.transaction(() =>
      reopened.append("t", {
        type: "item/updated",
        turnId: "u",
        item: card("q", "closed"),
      }),
    );
    expect(
      reopened.latestTurns("t").turns[0]?.items.find(({ id }) => id === "q"),
    ).not.toHaveProperty("at");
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
      store.appendComplete("t", "u", { type: "memoryChanged", id: "m3" });
    });
    const changes = store
      .latestTurns("t")
      .turns[0]?.items.filter(({ type }) => type === "memoryChanged");
    expect(changes).toEqual([
      { type: "memoryChanged", id: "m1", callId: "c", at: AT },
      { type: "memoryChanged", id: "m2", at: AT, review: { after: "u" } },
      { type: "memoryChanged", id: "m3", at: AT, review: { after: "v" } },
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

  // Storage step 43: a card settled before its row said how kept a null status, so the row looked
  // pending; settling a card finds its row by its item's index, never the thread's history.
  test("version 43's step gives a settled card's row its status, and settling finds the row by its index", () => {
    const path = join(home, "runner.db");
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
    // As a runner before the status was written leaves it.
    const old = new DatabaseSync(path);
    old.exec(
      "UPDATE activity SET activity = json_set(activity, '$.status', NULL)",
    );
    old.exec("PRAGMA user_version = 42");
    old.close();

    open().close();
    const migrated = new DatabaseSync(path);
    expect(
      migrated
        .prepare(
          "SELECT activity ->> '$.itemId' AS item, activity ->> '$.status' AS status FROM activity ORDER BY n",
        )
        .all(),
    ).toEqual([
      { item: "answered", status: "answered" },
      { item: "open", status: null },
    ]);
    migrated.close();
  });

  // Storage step 44, on a database as a version 43 runner left it: a thread on a message starts
  // failed with unread failed work, an unread reply of a turn that failed, or a latest turn that
  // failed without a reply row; its chat counts the failed ones not archived; the agent-wide index
  // of open cards goes and the failed threads' index comes.
  test("version 44's step marks failed the threads with unread failed work or an unseen failed turn, counts them on their chat, and swaps the indexes", () => {
    const path = join(home, "runner.db");
    const old = databaseAt(43);
    const header = (id: string, change: object = {}) =>
      JSON.stringify({
        ...thread(id, "a"),
        failed: undefined,
        failedThreads: undefined,
        ...(id !== "chat" && {
          parent: { threadId: "chat", itemId: `m-${id}` },
        }),
        ...change,
      });
    const addThread = old.prepare(
      "INSERT INTO threads (id, last_seq, thread) VALUES (?, 1, ?)",
    );
    const addEvent = old.prepare(
      "INSERT INTO events (thread_id, seq, type, event) VALUES (?, 1, 'thread/updated', ?)",
    );
    const addTurn = old.prepare(
      "INSERT INTO turns (id, thread_id, turn, seq) VALUES (?, ?, ?, ?)",
    );
    const addRow = old.prepare(
      "INSERT INTO activity (thread_id, read, activity) VALUES (?, ?, ?)",
    );
    const ids = [
      "chat",
      "task-failed",
      "task-read",
      "reply-failed",
      "reply-seen",
      "silent-failed",
      "recovered",
      "archived-failed",
      "question-read",
      "older-reply",
    ];
    for (const id of ids) {
      const json = header(
        id,
        id === "archived-failed" ? { archived: true } : {},
      );
      addThread.run(id, json);
      addEvent.run(
        id,
        JSON.stringify({ type: "thread/updated", thread: JSON.parse(json) }),
      );
    }
    const turnOf = (id: string, thread: string, status: string, seq: number) =>
      addTurn.run(id, thread, JSON.stringify({ ...turn(id), status }), seq);
    const row = (kind: string, turnId: string, status: string | null) =>
      JSON.stringify({ kind, status, turnId, text: "Export" });
    addRow.run("task-failed", 0, row("task", "u0", "failed"));
    addRow.run("task-read", 1, row("task", "u0", "lost"));
    addRow.run("archived-failed", 0, row("task", "u0", "failed"));
    turnOf("u-reply-failed", "reply-failed", "failed", 2);
    addRow.run("reply-failed", 0, row("reply", "u-reply-failed", null));
    turnOf("u-reply-seen", "reply-seen", "failed", 2);
    addRow.run("reply-seen", 1, row("reply", "u-reply-seen", null));
    turnOf("u-silent-failed", "silent-failed", "failed", 2);
    turnOf("u-recovered-1", "recovered", "failed", 2);
    turnOf("u-recovered-2", "recovered", "completed", 4);
    // A read question row of the failed turn leaves its unread reply waiting.
    turnOf("u-question-read", "question-read", "failed", 2);
    addRow.run("question-read", 1, row("question", "u-question-read", null));
    addRow.run("question-read", 0, row("reply", "u-question-read", null));
    // A failed reply still unread waits, though a wake's turn succeeded after it.
    turnOf("u-older-reply-1", "older-reply", "failed", 2);
    addRow.run("older-reply", 0, row("reply", "u-older-reply-1", null));
    turnOf("u-older-reply-2", "older-reply", "completed", 4);
    const indexes = (db: DatabaseSync) =>
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as { name: string }[]
      ).map(({ name }) => name);
    expect(indexes(old)).toContain("items_open_requests");
    old.close();

    const migrated = open();
    expect(ids.map((id) => [id, migrated.thread(id)?.failed])).toEqual([
      ["chat", false],
      ["task-failed", true],
      ["task-read", false],
      ["reply-failed", true],
      ["reply-seen", false],
      ["silent-failed", true],
      ["recovered", false],
      ["archived-failed", true],
      ["question-read", true],
      ["older-reply", true],
    ]);
    expect(migrated.thread("chat")?.failedThreads).toBe(5);
    expect(
      migrated
        .threadsOnChat("chat", null, 50, true)
        .map(({ id }) => id)
        .toSorted(),
    ).toEqual([
      "older-reply",
      "question-read",
      "reply-failed",
      "silent-failed",
      "task-failed",
    ]);
    migrated.close();
    const raw = new DatabaseSync(path);
    expect(indexes(raw)).not.toContain("items_open_requests");
    expect(indexes(raw)).toContain("threads_failed");
    expect(
      raw
        .prepare(
          `SELECT thread_id AS id, event ->> '$.thread.failed' AS failed,
             event ->> '$.thread.failedThreads' AS count FROM events
           WHERE thread_id IN ('chat', 'task-failed') ORDER BY thread_id`,
        )
        .all(),
    ).toEqual([
      { id: "chat", failed: 0, count: 5 },
      { id: "task-failed", failed: 1, count: 0 },
    ]);
    raw.close();
  });

  // Storage step 45: every agent gets `compactAt`, null, so its chats compact at the limit as
  // before. A version 44 database is the current schema at version 44, since step 45 changes rows
  // only.
  test("version 45's step gives every agent a compactAt of null and changes nothing else of it", () => {
    const path = join(home, "runner.db");
    open().close();
    const old = new DatabaseSync(path);
    const { compactAt: _, ...before } = agent("a1");
    old
      .prepare("INSERT INTO agents (id, agent) VALUES (?, ?)")
      .run("a1", JSON.stringify(before));
    old.exec("PRAGMA user_version = 44");
    old.close();

    const store = open();
    expect(store.agent("a1")).toEqual({ ...before, compactAt: null });
    store.close();
  });

  // Storage step 49: a task that failed on its own no longer marks its agent, so the
  // marks an earlier host left for one go; a mark a failed chat turn set since the member's latest
  // message stays, also after a wake that reported a task.
  test("version 49's step clears the failed marks tasks left and keeps those of failed turns", () => {
    const path = join(home, "runner.db");
    const store = open();
    const failedTurn = (id: string, change: Partial<Turn> = {}) => ({
      ...turn(id),
      ...change,
      status: "failed" as const,
      error: { code: "provider_error" as const, message: "No reply" },
      completedAt: AT,
    });
    const done = (id: string, change: Partial<Turn> = {}) => ({
      ...turn(id),
      ...change,
      status: "completed" as const,
      completedAt: AT,
    });
    const woke = { woke: [{ turnId: "x", itemId: "task" }] };
    store.transaction(() => {
      for (const id of ["task", "turn", "old"]) {
        store.saveAgent({ ...agent(id), primary: id === "task", failed: true });
        store.append(`chat-${id}`, {
          type: "thread/updated",
          thread: thread(`chat-${id}`, id),
        });
      }
      // A task failed after a completed reply, and its wake completed.
      store.append("chat-task", { type: "turn/started", turn: turn("t1") });
      store.append("chat-task", { type: "turn/completed", turn: done("t1") });
      store.append("chat-task", {
        type: "turn/started",
        turn: { ...turn("t2"), ...woke },
      });
      store.append("chat-task", {
        type: "turn/completed",
        turn: done("t2", woke),
      });
      // The member's message failed, then a wake completed.
      store.append("chat-turn", { type: "turn/started", turn: turn("f1") });
      store.append("chat-turn", {
        type: "turn/completed",
        turn: failedTurn("f1"),
      });
      store.append("chat-turn", {
        type: "turn/started",
        turn: { ...turn("f2"), ...woke },
      });
      store.append("chat-turn", {
        type: "turn/completed",
        turn: done("f2", woke),
      });
      // A failed turn the member's next message cleared, then a task failed.
      store.append("chat-old", { type: "turn/started", turn: turn("o1") });
      store.append("chat-old", {
        type: "turn/completed",
        turn: failedTurn("o1"),
      });
      store.append("chat-old", { type: "turn/started", turn: turn("o2") });
      store.append("chat-old", { type: "turn/completed", turn: done("o2") });
    });
    store.close();
    const old = new DatabaseSync(path);
    old.exec("PRAGMA user_version = 48");
    old.close();

    const migrated = open();
    expect(migrated.agent("task")?.failed).toBe(false);
    expect(migrated.agent("turn")?.failed).toBe(true);
    expect(migrated.agent("old")?.failed).toBe(false);
    expect(migrated.agent("task")).toEqual({ ...agent("task"), failed: false });
    migrated.close();
  });

  // Storage step 50: a reaction is a row of its own, which a page carries on its message's turn,
  // once per author and emoji, and which goes with the message.
  test("version 50's step adds the reactions, which a page carries on the message's turn until the message is deleted", () => {
    const path = join(home, "runner.db");
    open().close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE reactions; PRAGMA user_version = 49");
    old.close();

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

  // Storage step 51: thread titles' tables, several sources per title change, the read
  // reply rows' index, each header's `hasReply`, and a titles index of threads on a message alone.
  // A version 50 database is the current schema without them.
  test("version 51's step keeps the title sources, lets a title come from two messages, and fills hasReply and the thread titles' index", () => {
    const path = join(home, "runner.db");
    const before = open();
    const onMessage = {
      ...thread("t", "a"),
      title: "Brouwer BV VAT return",
      parent: { threadId: "c", itemId: "m" },
    };
    before.transaction(() => {
      before.append("t", { type: "thread/updated", thread: onMessage });
      before.append("t", { type: "turn/started", turn: turn("u") });
      before.append("t", {
        type: "item/completed",
        turnId: "u",
        item: { type: "agentMessage", id: "r", text: "Done." },
      });
      before.append("t", {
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
      before.readActivity({ threadId: null, through: 1_000 });
    });
    before.close();
    const old = new DatabaseSync(path);
    old.exec(`DROP TABLE placeholder_titles; DROP TABLE thread_titles;
      DROP INDEX activity_read_replies;
      CREATE TABLE old_texts (thread_id TEXT NOT NULL, kind TEXT NOT NULL,
        from_seq INTEGER NOT NULL, item_id TEXT, PRIMARY KEY (thread_id, kind, from_seq)) STRICT;
      INSERT INTO old_texts SELECT thread_id, kind, from_seq, item_id FROM thread_texts;
      DROP TABLE thread_texts; ALTER TABLE old_texts RENAME TO thread_texts;
      CREATE INDEX thread_texts_by_item ON thread_texts (item_id) WHERE item_id IS NOT NULL;
      UPDATE threads SET thread = json_remove(thread, '$.hasReply');
      UPDATE events SET event = json_remove(event, '$.thread.hasReply')
        WHERE type = 'thread/updated';
      PRAGMA user_version = 50;`);
    const sources = old
      .prepare("SELECT count(*) AS n FROM thread_texts")
      .get() as { n: number };
    old.close();

    const store = open();
    expect(store.thread("t")?.hasReply).toBe(true);
    expect(
      store
        .eventsAfter("t", 0)
        .flatMap(({ event }) =>
          event.type === "thread/updated" ? [event.thread.hasReply] : [],
        ),
    ).toEqual([true]);
    expect(store.searchTitles(["brou"], "a", null, 5)).toHaveLength(1);
    expect(store.transaction(() => store.unreadReply("t"))).toBe(true);
    store.transaction(() => {
      store.textsFrom({ title: ["m", "message-u"] });
      store.append("t", {
        type: "thread/updated",
        thread: { ...onMessage, title: "Brouwer BV VAT check" },
      });
    });
    store.close();
    const after = new DatabaseSync(path, { readOnly: true });
    expect(
      after.prepare("SELECT count(*) AS n FROM thread_texts").get(),
    ).toEqual({ n: sources.n + 2 });
    after.close();
  });

  // Storage step 47: the models the member switched on or off. A version 46 database is the
  // current schema without the table.
  test("version 47's step adds the models switched on or off, none at first", () => {
    const path = join(home, "runner.db");
    open().close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE shown_models; PRAGMA user_version = 46");
    old.close();

    const store = open();
    expect(store.shownModels()).toEqual(new Map());
    store.saveShownModels(["a", "b"], true);
    store.saveShownModels(["b"], false);
    expect(store.shownModels()).toEqual(
      new Map([
        ["a", true],
        ["b", false],
      ]),
    );
    store.close();
  });

  // Storage step 46: a stored meter has no room for the reply, so each header and
  // `thread/updated` event goes without it until the thread's next model call. A version 45
  // database is the current schema at version 45.
  test("version 46's step drops every stored meter and changes nothing else of a thread or its replay", () => {
    const path = join(home, "runner.db");
    const store = open();
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t", null) });
      store.append("t", { type: "turn/started", turn: turn("u") });
    });
    const replay = store.eventsAfter("t", 0);
    store.close();
    const old = new DatabaseSync(path);
    const meter = `json('{"tokens":10,"limit":100,"window":200}')`;
    old.exec(`UPDATE threads SET thread = json_set(thread, '$.context', ${meter});
      UPDATE events SET event = json_set(event, '$.thread.context', ${meter})
        WHERE type = 'thread/updated';
      PRAGMA user_version = 45;`);
    old.close();

    const migrated = open();
    expect(migrated.thread("t")).toEqual(thread("t", null));
    // Each event at its own sequence, as it was before the meter was added.
    expect(migrated.eventsAfter("t", 0)).toEqual(replay);
    migrated.close();
  });

  // Storage step 41: a finished task makes no Activity row any more. A version 40 database
  // is the current schema at version 40, since step 41 changes rows only.
  test("version 41's step drops the Activity rows of finished tasks and keeps every other row", () => {
    const path = join(home, "runner.db");
    open().close();
    const old = new DatabaseSync(path);
    const insert = old.prepare(
      "INSERT INTO activity (n, thread_id, activity) VALUES (?, 't', ?)",
    );
    const rows: [number, string, string | null][] = [
      [1, "task", "completed"],
      [2, "task", "failed"],
      [3, "question", null],
      [4, "task", "completed"],
      [5, "reply", null],
      [6, "task", "lost"],
    ];
    for (const [n, kind, status] of rows)
      insert.run(n, JSON.stringify({ kind, status, text: "Export" }));
    old.exec("PRAGMA user_version = 40");
    old.close();

    open().close();
    const migrated = new DatabaseSync(path);
    expect(migrated.prepare("SELECT n FROM activity ORDER BY n").all()).toEqual(
      [{ n: 2 }, { n: 3 }, { n: 5 }, { n: 6 }],
    );
    migrated.close();
  });

  // Code review of 4 Dec 2026: an upgraded chat showed its stored preview's asterisks, which the
  // app no longer reads as Markdown, as on "**Yes, I saw…".
  test("version 39's step makes stored previews and Activity replies the plain text of their replies", () => {
    const reply =
      "**Yes, I saw the invoice** and filed it:\n\n- under December";
    const old = "**Yes, I saw the invoice** and filed it: - under December";
    const store = open();
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t", "a") });
      store.append("t", { type: "turn/started", turn: turn("u") });
      const item = {
        type: "agentMessage" as const,
        id: "reply-u",
        text: reply,
      };
      store.append("t", { type: "item/started", turnId: "u", item });
      store.append("t", { type: "item/completed", turnId: "u", item });
      const { items: _, ...ended } = turn("u");
      store.append("t", {
        type: "turn/completed",
        turn: { ...ended, status: "completed", completedAt: NOW },
      });
      store.append("t", {
        type: "thread/updated",
        thread: {
          ...thread("t", "a"),
          lastMessage: { author: "agent", text: old },
        },
      });
    });
    store.close();
    const db = new DatabaseSync(join(home, "runner.db"));
    db.prepare("INSERT INTO activity (thread_id, activity) VALUES (?, ?)").run(
      "t",
      JSON.stringify({ kind: "reply", itemId: "reply-u", text: old }),
    );
    db.exec("PRAGMA user_version = 38");
    db.close();

    const upgraded = open();
    const plain = "Yes, I saw the invoice and filed it: under December";
    expect(upgraded.thread("t")?.lastMessage).toEqual({
      author: "agent",
      text: plain,
    });
    upgraded.close();
    const after = new DatabaseSync(join(home, "runner.db"));
    const texts = (
      after
        .prepare(
          `SELECT event ->> '$.thread.lastMessage.text' AS text FROM events
           WHERE type = 'thread/updated' AND event ->> '$.thread.lastMessage' IS NOT NULL`,
        )
        .all() as { text: string }[]
    ).map(({ text }) => text);
    const activity = after
      .prepare("SELECT activity ->> '$.text' AS text FROM activity")
      .get() as { text: string };
    after.close();
    expect(texts).toEqual([plain]);
    expect(activity.text).toBe(plain);
  });

  // The host keeps where a thread's unread replies start: the unread dot and New line came from
  // the window's page of Activity, so a reconnect that loaded only the newest rows lost them.
  test("a thread's unread replies start at its oldest reply row unread, carried by its thread/updated as rows arrive and go read", () => {
    const { store, sent } = storeWithTurn();
    const onMessage = {
      ...thread("t", "a"),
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

  test("version 40's step fills each thread's unreadFrom into its header and its thread/updated events", () => {
    const store = open();
    store.transaction(() => {
      store.append("t", { type: "thread/updated", thread: thread("t", "a") });
    });
    store.close();
    const db = new DatabaseSync(join(home, "runner.db"));
    db.exec(`UPDATE threads SET thread = json_remove(thread, '$.unreadFrom');
      UPDATE events SET event = json_remove(event, '$.thread.unreadFrom');
      DROP INDEX activity_unread_replies;
      PRAGMA user_version = 39`);
    db.prepare("INSERT INTO activity (thread_id, activity) VALUES (?, ?)").run(
      "t",
      JSON.stringify({
        kind: "reply",
        turnId: "u",
        itemId: "r",
        text: "Done.",
      }),
    );
    db.close();
    const upgraded = open();
    expect(upgraded.thread("t")?.unreadFrom).toBe("u");
    upgraded.close();
    const after = new DatabaseSync(join(home, "runner.db"));
    const events = after
      .prepare(
        "SELECT event -> '$.thread.unreadFrom' AS unreadFrom FROM events WHERE type = 'thread/updated'",
      )
      .all();
    after.close();
    expect(events).toEqual([{ unreadFrom: '"u"' }]);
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
      expect(again.longestUnsentAnswer(["t"])).toBe(80),
    );
    again.close();
    expect(plans.join("\n")).toContain("deliveries_unsent");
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
    expect(store.longestUnsentAnswer(["t"])).toBe(90);
    store.transaction(() => store.markSent("t"));
    expect(store.longestUnsentAnswer(["t"])).toBe(0);
    store.close();
  });

  test("a database newer than the runner is refused and left as it was", () => {
    const path = join(home, "runner.db");
    const newer = new DatabaseSync(path);
    newer.exec("PRAGMA user_version = 56");
    newer.close();
    expect(() => open()).toThrow(
      "The database has schema version 56; this runner knows 55.",
    );
    const after = new DatabaseSync(path);
    expect(after.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 56,
    });
    after.close();
    expect(existsSync(`${path}.bak`)).toBe(false);
  });

  // Storage step 53: a next time saved before lists and ranges of hours counted as fixed times is
  // chosen again from the time the step runs, so it never comes before the routine's last save or
  // resume, which no column keeps; one already passed stays for the start's rule. In autumn the old
  // rule saved the repeated 02:30 after the first ran, which becomes 14:30; in spring, before the
  // gap, it saved 14:30, which becomes the gap's 03:00; resumed at 09:00 on that day, 14:30 stays.
  test.each([
    {
      name: "the autumn overlap",
      schedule: "30 2,14 * * *",
      migrated: Date.UTC(2026, 9, 25, 0, 45),
      saved: Date.UTC(2026, 9, 25, 1, 30),
      next: Date.UTC(2026, 9, 25, 13, 30),
    },
    {
      name: "the spring gap",
      schedule: "30 2,14 * * *",
      migrated: Date.UTC(2027, 2, 28, 0),
      saved: Date.UTC(2027, 2, 28, 12, 30),
      next: Date.UTC(2027, 2, 28, 1),
    },
    {
      name: "a resume after the spring gap",
      schedule: "30 2,14 * * *",
      migrated: Date.UTC(2027, 2, 28, 7, 30),
      saved: Date.UTC(2027, 2, 28, 12, 30),
      next: Date.UTC(2027, 2, 28, 12, 30),
    },
    {
      name: "a time already passed",
      schedule: "30 2,14 * * *",
      migrated: Date.UTC(2027, 2, 28, 13),
      saved: Date.UTC(2027, 2, 28, 12, 30),
      next: Date.UTC(2027, 2, 28, 12, 30),
    },
    {
      name: "an unreadable schedule",
      schedule: "0 9 * * 1#9",
      migrated: Date.UTC(2026, 10, 26),
      saved: Date.UTC(2026, 10, 30, 8),
      next: Date.UTC(2026, 10, 30, 8),
    },
  ])(
    "version 53's step chooses a routine's next time again for $name",
    ({ schedule, migrated, saved, next }) => {
      const path = join(home, "runner.db");
      const before = open();
      before.transaction(() => {
        before.saveRoutine(
          routine({ when: "Twice a day", schedule, nextRunAt: saved }),
        );
        before.saveRun({
          ...runLine("handled", "missed"),
          at: Date.UTC(2026, 9, 1),
        });
      });
      before.close();
      const old = new DatabaseSync(path);
      old.exec("PRAGMA user_version = 52");
      old.close();

      const store = new Store(
        path,
        () => {},
        () => {},
        () => migrated,
      );
      expect(store.routine("routine")?.nextRunAt).toBe(next);
      expect(store.runs("routine").map(({ id }) => id)).toEqual(["handled"]);
      store.close();
    },
  );

  // Step 53 fills what a routine keeps apart from its history from the lines it has: the scheduled
  // failure that began its streak, past a failed Test, and the last result shown in the chat.
  test("version 53's step keeps each routine's streak and last shown result from its history", () => {
    const path = join(home, "runner.db");
    const before = open();
    const shown = { threadId: "chat", itemId: "m" };
    before.transaction(() => {
      before.saveRoutine(routine({ report: "attention" }));
      before.saveRun({
        ...runLine("seen", "missed"),
        status: "completed",
        result: "2 invoices are overdue.",
        message: shown,
      });
      before.saveRun({
        ...runLine("failed", "missed"),
        status: "failed",
        result: "Not run: no model can run.",
        message: shown,
      });
      before.saveRun({
        ...runLine("test", "missed"),
        status: "failed",
        manual: "test",
        result: "Stopped.",
      });
    });
    before.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE routine_state; PRAGMA user_version = 52");
    old.close();

    const store = open();
    expect(store.streak("routine")?.id).toBe("failed");
    expect(store.lastShown("routine")).toEqual({
      at: NOW,
      result: "Not run: no model can run.",
    });
    store.close();
  });

  // The re-review of 8 Dec: what a routine keeps apart from its 20 lines outlives them. Twenty
  // missed times end no streak, and twenty quiet runs that showed nothing keep the last result
  // that did show.
  test("a routine's streak and last shown result outlive its history's limit", () => {
    const store = open();
    store.saveRoutine(routine({ report: "attention" }));
    const failed = {
      ...runLine("failed", "missed"),
      status: "failed" as const,
      result: "Not run: no model can run.",
    };
    store.saveRun(failed);
    missedLines(store, MAX_ROUTINE_RUNS);
    expect(store.runs("routine").map(({ id }) => id)).not.toContain("failed");
    expect(store.streak("routine")).toEqual(failed);

    store.saveShown("routine", NOW, "2 invoices are overdue.");
    quietLines(store, MAX_ROUTINE_RUNS);
    expect(store.streak("routine")).toBeUndefined();
    expect(store.lastShown("routine")).toEqual({
      at: NOW,
      result: "2 invoices are overdue.",
    });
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
    const runs = store.runs("routine");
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
