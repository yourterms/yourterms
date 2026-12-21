// A member deletes their own message: it leaves the chat and what the agent is sent from the next
// request on, at one cache miss for every deletion before it; one outside the context changes no
// request bytes; a deleted parent keeps its thread, whose next request no longer carries it; search
// and read_chat_item no longer find it; and no table of the runner keeps its words.
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorCodes, type Item, type Turn } from "@yourterms/protocol";
import { APICallError } from "ai";
import type { MockLanguageModelV4 } from "ai/test";
import { expect, test, vi } from "vitest";
import { config } from "./config.ts";
import { Client, manualClock, RequestFailed } from "./fixtures/client.ts";
import {
  reply as answer,
  callTool,
  home,
  replyOf,
  useHost,
} from "./fixtures/host.ts";
import {
  messages,
  type ScriptedCall,
  scriptedModel,
  testModel,
} from "./fixtures/scripted-model.ts";
import { DELETED_MESSAGE, loadPrompts } from "./prompt.ts";

const host = useHost("deletion-test");

const prompts = loadPrompts(config.promptSlots);

/** The window of the thread tests' host: half its limit is about 48,000 characters. */
const HOST = { contextWindow: 37_910, maxTokens: 3_000 };

/** A host runner on plain-process computers, with its first agent's chat subscribed. */
async function start(model: MockLanguageModelV4, time = manualClock()) {
  const runner = await host.launch(model, {
    models: [
      testModel("scripted", "Scripted", HOST.contextWindow, HOST.maxTokens),
      testModel("large", "Large", 10_000_000),
    ],
    clock: time,
  });
  const client = await Client.connect(runner.socketPath);
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("the host made no first agent");
  await client.request("thread/subscribe", {
    threadId: agent.chatId,
    afterSeq: null,
  });
  const send = async (
    threadId: string,
    text: string,
    extra: { alsoToChat?: true; attachments?: string[] } = {},
  ) =>
    (
      await client.request("turn/start", {
        submissionId: crypto.randomUUID(),
        threadId,
        text,
        ...extra,
      })
    ).turnId;
  const reply = async (itemId: string, text: string) => {
    const started = await client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId: agent.id,
      text,
      parent: { threadId: agent.chatId, itemId },
    });
    await client.request("thread/subscribe", {
      threadId: started.threadId,
      afterSeq: null,
    });
    return started;
  };
  const remove = (threadId: string, itemId: string) =>
    client.request("message/delete", { threadId, itemId });
  return {
    runner,
    client,
    time,
    agent,
    chatId: agent.chatId,
    send,
    reply,
    remove,
    ended: (turnId: string): Promise<Turn> => client.endedTurn(turnId),
  };
}

/** A summary the runner accepts: the instruction's ten headings, in order. */
const SUMMARY = [
  "## 1. Primary request and intent",
  "## 2. Key concepts",
  "## 3. Documents, files and data",
  "## 4. Errors and fixes",
  "## 5. Problem solving",
  "## 6. Unverified",
  "## 7. All user messages",
  "## 8. Pending tasks",
  "## 9. Current work",
  "## 10. Next step",
]
  .map((heading) => `${heading}\n- (none)`)
  .join("\n\n");

/** The member's message a turn starts with. */
function messageOf(turn: Turn): Extract<Item, { type: "userMessage" }> {
  const [message] = turn.items;
  if (message?.type !== "userMessage") throw new Error("no message");
  return message;
}

/**
 * The runner's tables that hold `words` in a text column, read from its database file once the
 * runner closed it. The search indexes are contentless, so they hold no text to read.
 */
function tablesHolding(words: string): string[] {
  const db = new DatabaseSync(join(home, "runner.db"), { readOnly: true });
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'",
      )
      .all() as { name: string }[];
    return tables.flatMap(({ name }) => {
      // The search indexes' own tables hold integers past JavaScript's.
      const rows = db.prepare(`SELECT * FROM "${name}"`);
      rows.setReadBigInts(true);
      const holds = (rows.all() as object[]).some((row) =>
        Object.values(row).some(
          (value) => typeof value === "string" && value.includes(words),
        ),
      );
      return holds ? [name] : [];
    });
  } finally {
    db.close();
  }
}

test("a message inside the context leaves the next request, and the deletions before it cost that request one cache miss", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, chatId, send, remove, ended } = await start(model);
  const sent: string[] = [];
  let before: ScriptedCall | undefined;
  for (const [text, reply] of [
    ["My password is hunter2-swordfish.", "Noted."],
    ["And the PIN word is quokka-lantern.", "Noted too."],
    ["Thanks.", "Welcome."],
  ] as const) {
    const turnId = await send(chatId, text);
    before = await answer(nextCall, reply);
    sent.push(messageOf(await ended(turnId)).id);
  }
  if (before === undefined) throw new Error("no request");

  await remove(chatId, sent[0] as string);
  await remove(chatId, sent[1] as string);
  // A repeat changes nothing more.
  await remove(chatId, sent[1] as string);
  const next = await send(chatId, "What next?");
  const after = await answer(nextCall, "This.");
  await ended(next);

  // Both leave the next request, each a line in its place, so the rest of it stays as it was.
  const deleted = new Set<string>([
    "My password is hunter2-swordfish.",
    "And the PIN word is quokka-lantern.",
  ]);
  expect(JSON.stringify(after.prompt)).not.toContain("hunter2-swordfish");
  expect(JSON.stringify(after.prompt)).not.toContain("quokka-lantern");
  expect(messages(after).slice(0, before.prompt.length)).toEqual(
    messages(before).map(([role, text]) => [
      role,
      deleted.has(text) ? DELETED_MESSAGE : text,
    ]),
  );
  // One miss: the request after it starts with it again, byte for byte.
  const later = await send(chatId, "And then?");
  const afterThat = await answer(nextCall, "That.");
  await ended(later);
  expect(JSON.stringify(afterThat.prompt.slice(0, after.prompt.length))).toBe(
    JSON.stringify(after.prompt),
  );

  // Every client hears each deletion, the repeat too.
  expect(client.deletedMessages).toEqual([
    [{ threadId: chatId, itemId: sent[0] }],
    [{ threadId: chatId, itemId: sent[1] }],
    [{ threadId: chatId, itemId: sent[1] }],
  ]);
  // The chat shows it deleted; no table keeps its words, the log and the receipts included.
  const { snapshot } = await client.request("thread/subscribe", {
    threadId: chatId,
    afterSeq: null,
  });
  expect(snapshot?.turns[0]?.items[0]).toEqual({
    type: "userMessage",
    id: sent[0],
    at: expect.any(Number),
    text: "",
    deleted: true,
  });
  await client.close();
  await runner.close();
  expect(tablesHolding("hunter2-swordfish")).toEqual([]);
  expect(tablesHolding("quokka-lantern")).toEqual([]);
});

test("a message outside the context changes no request bytes", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, chatId, send, remove, ended } = await start(model);
  // Two messages of 4,000 tokens: the kept part, a quarter of the limit, holds only the second.
  const ids: string[] = [];
  for (const [text, reply] of [
    [`gone-early ${"a".repeat(16_000)}`, "Read a."],
    ["b".repeat(16_000), "Read b."],
  ] as const) {
    const turnId = await send(chatId, text);
    await answer(nextCall, reply);
    ids.push(messageOf(await ended(turnId)).id);
  }
  const { turnId: compact } = await client.request("thread/compact", {
    threadId: chatId,
  });
  await answer(nextCall, SUMMARY);
  await ended(compact);
  const first = await send(chatId, "And now?");
  const beforeCall = await answer(nextCall, "Now this.");
  await ended(first);
  expect(JSON.stringify(beforeCall.prompt)).not.toContain("gone-early");

  await remove(chatId, ids[0] as string);
  const second = await send(chatId, "More?");
  const afterCall = await answer(nextCall, "More.");
  await ended(second);
  expect(
    JSON.stringify(afterCall.prompt.slice(0, beforeCall.prompt.length)),
  ).toBe(JSON.stringify(beforeCall.prompt));
  await client.close();
  await runner.close();
  expect(tablesHolding("gone-early")).toEqual([]);
});

test("the message a checkpoint repeats is inside the context: deleting it takes the repeat out", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, agent, chatId, send, remove, ended } =
    await start(model);
  writeFileSync(
    join(home, "computers", agent.id, "workspace", "big.txt"),
    "x".repeat(20_000),
  );
  const early = await send(chatId, "Hello.");
  await answer(nextCall, "Hi.");
  await ended(early);
  // Each read returns about 1,500 tokens, so the rounds after the message pass the kept part's
  // 6,000: the summary covers the message, and the checkpoint repeats it whole.
  const turnId = await send(
    chatId,
    "Read big.txt; the vault code is otter-ember.",
  );
  for (let read = 0; read < 6; read++)
    await callTool(nextCall, "read_file", { path: "big.txt" });
  await answer(nextCall, "Done.");
  const message = messageOf(await ended(turnId));
  const { turnId: compact } = await client.request("thread/compact", {
    threadId: chatId,
  });
  await answer(nextCall, SUMMARY);
  await ended(compact);
  const next = await send(chatId, "Next.");
  const repeated = await answer(nextCall, "Ok.");
  await ended(next);
  expect(messages(repeated)).toContainEqual([
    "user",
    `${prompts.latestMessage}\n\nRead big.txt; the vault code is otter-ember.`,
  ]);

  await remove(chatId, message.id);
  const after = await send(chatId, "Again.");
  const without = await answer(nextCall, "Ok again.");
  await ended(after);
  expect(JSON.stringify(without.prompt)).not.toContain("otter-ember");
  expect(
    messages(without).some(([, text]) =>
      text.startsWith(prompts.latestMessage),
    ),
  ).toBe(false);
  await client.close();
  await runner.close();
  expect(tablesHolding("otter-ember")).toEqual([]);
});

test("a deleted parent shows deleted and keeps its thread, whose next request no longer carries it", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, chatId, send, reply, remove, ended } =
    await start(model);
  const first = await send(
    chatId,
    "Plan the trip; my passport is no. K-trilobite.",
  );
  await answer(nextCall, "Here is the plan.");
  const parent = messageOf(await ended(first));
  const started = await reply(parent.id, "Make it shorter.");
  await answer(nextCall, "Shorter.");
  await ended(started.turnId);

  await remove(chatId, parent.id);
  const { snapshot: listed } = await client.request("thread/subscribe", {
    threadId: chatId,
    afterSeq: null,
  });
  expect(
    listed?.threads.find(({ id }) => id === started.threadId),
  ).toMatchObject({
    parent: { threadId: chatId, itemId: parent.id },
    replies: 2,
  });
  const next = await send(started.threadId, "And cheaper.");
  const call = await answer(nextCall, "Cheaper.");
  await ended(next);
  const chat = messages(call).filter(([role]) => role !== "system");
  expect(chat).toEqual([
    ["user", DELETED_MESSAGE],
    ["user", prompts.fork],
    ["user", "Make it shorter."],
    ["assistant", "Shorter."],
    ["user", "And cheaper."],
  ]);
  // A deleted message that never had a thread takes none.
  const other = await send(chatId, "Something else.");
  await answer(nextCall, "Noted.");
  const unthreaded = messageOf(await ended(other));
  await remove(chatId, unthreaded.id);
  await expect(
    client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId: String((await client.request("agent/list", {})).agents[0]?.id),
      text: "Another.",
      parent: { threadId: chatId, itemId: unthreaded.id },
    }),
  ).rejects.toMatchObject({
    code: errorCodes.invalid_params,
    message: "That message was deleted. Start the thread from another message.",
  });
  await client.close();
  await runner.close();
  expect(tablesHolding("K-trilobite")).toEqual([]);
});

test("a thread's first message, deleted, takes its title, its line's count and its copy in the chat with it", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, chatId, send, reply, remove, ended } =
    await start(model);
  const first = await send(chatId, "Draft a note.");
  await answer(nextCall, "Here it is.");
  const started = await reply(
    replyOf(await ended(first)).id,
    "Sign it as Marguerite-Hollow.",
  );
  await answer(nextCall, "Signed.");
  const message = messageOf(await ended(started.turnId));
  const next = await send(started.threadId, "Thanks.", { alsoToChat: true });
  await answer(nextCall, "Welcome.");
  const shared = messageOf(await ended(next));

  await remove(started.threadId, message.id);
  // Deleting the chat's copy deletes the message in the thread too.
  const copy = (
    await client.request("thread/subscribe", {
      threadId: chatId,
      afterSeq: null,
    })
  ).snapshot?.turns
    .flatMap(({ items }) => items)
    .find(
      (item) =>
        item.type === "userMessage" && item.fromThread?.itemId === shared.id,
    );
  if (copy === undefined) throw new Error("no copy in the chat");
  await remove(chatId, copy.id);

  const { snapshot: chat } = await client.request("thread/subscribe", {
    threadId: chatId,
    afterSeq: null,
  });
  expect(chat?.threads.find(({ id }) => id === started.threadId)).toMatchObject(
    {
      title: "Thread",
      replies: 2,
      repliers: ["agent"],
      lastMessage: { author: "agent", text: "Welcome." },
    },
  );
  const { snapshot } = await client.request("thread/subscribe", {
    threadId: started.threadId,
    afterSeq: null,
  });
  expect(snapshot?.turns.map(({ items }) => items[0])).toEqual([
    {
      type: "userMessage",
      id: message.id,
      at: expect.any(Number),
      text: "",
      deleted: true,
    },
    {
      type: "userMessage",
      id: shared.id,
      at: expect.any(Number),
      text: "",
      deleted: true,
      alsoInChat: true,
    },
  ]);
  await client.close();
  await runner.close();
  expect(tablesHolding("Marguerite-Hollow")).toEqual([]);
});

test("search and read_chat_item no longer find it, and the files sent with it go", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agent, chatId, send, reply, remove, ended } =
    await start(model);
  const first = await send(chatId, "Hello.");
  await answer(nextCall, "Hi.");
  const { file } = await client.request("file/upload", {
    agentId: agent.id,
    name: "notes.txt",
    mediaType: "text/plain",
    data: Buffer.from("notes").toString("base64"),
  });
  // In a thread, so the chat's requests do not hold it and its search would find it.
  const started = await reply(
    replyOf(await ended(first)).id,
    "The code word is zebracorn.",
  );
  await answer(nextCall, "Noted.");
  const message = messageOf(await ended(started.turnId));
  const withFile = await send(started.threadId, "Here are my notes.", {
    attachments: [file.id],
  });
  await answer(nextCall, "Got them.");
  const filed = messageOf(await ended(withFile));
  const copied = join(
    home,
    "computers",
    agent.id,
    "workspace",
    "attachments",
    file.id,
  );
  expect(existsSync(copied)).toBe(true);
  const search = () =>
    client.request("message/search", { query: "zebracorn", limit: 10 });
  expect((await search()).total).toBe(1);

  await remove(started.threadId, message.id);
  await remove(started.threadId, filed.id);
  expect((await search()).total).toBe(0);
  expect(existsSync(copied)).toBe(false);
  await expect(
    client.request("file/read", { fileId: file.id }),
  ).rejects.toBeInstanceOf(RequestFailed);

  // The chat's agent searches for it and reads it by its ID.
  const asked = await send(chatId, "Find the code word.");
  await callTool(nextCall, "search_chats", { query: "zebracorn" });
  await callTool(nextCall, "read_chat_item", { id: message.id });
  const last = await answer(nextCall, "It is gone.");
  await ended(asked);
  const [searched, read] = messages(last)
    .filter(([role]) => role === "tool")
    .map(([, text]) => text);
  expect(searched).toContain("Nothing matched any of those words.");
  expect(read).toContain(
    "The user deleted that message; it can no longer be read.",
  );
});

test("a message sent while a turn ran, deleted, takes the follow-up it was with it", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, chatId, send, remove, ended } = await start(model);
  const first = await send(chatId, "Start.");
  const running = await nextCall();
  await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId: chatId,
    text: "Queued: the alarm code is heron-basalt.",
    turnId: first,
    queue: true,
  });
  running.text("Started.");
  running.finish("stop");
  await ended(first);
  const woke = await client.otherTurn(chatId, [first]);
  await answer(nextCall, "Alarm noted.");
  const message = messageOf(await ended(woke));

  await remove(chatId, message.id);
  const { snapshot } = await client.request("thread/subscribe", {
    threadId: chatId,
    afterSeq: null,
  });
  expect(
    snapshot?.turns[0]?.items.find((item) => item.type === "followUp"),
  ).toMatchObject({
    status: "sent",
    sentAs: message.id,
    text: "",
    deleted: true,
  });
  // Not a message of the member's: refused.
  await expect(
    remove(chatId, replyOf(snapshot?.turns[0] as Turn).id),
  ).rejects.toMatchObject({ code: errorCodes.not_found });
  await client.close();
  await runner.close();
  expect(tablesHolding("heron-basalt")).toEqual([]);
});

test("a request waiting to be asked again is built again once a message in it was deleted", async () => {
  const { model, nextCall } = scriptedModel();
  const { time, chatId, send, remove, ended } = await start(model);
  const first = await send(chatId, "The safe opens with plum-vortex.");
  await answer(nextCall, "Noted.");
  const message = messageOf(await ended(first));
  const next = await send(chatId, "Next.");
  (await nextCall()).refuse(
    new APICallError({
      message: "Overloaded",
      url: "http://127.0.0.1:9/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 503,
    }),
  );
  await vi.waitFor(() => expect(time.pending()).toContain(500));
  await remove(chatId, message.id);
  time.advance(500);
  const again = await answer(nextCall, "Next it is.");
  await ended(next);
  expect(JSON.stringify(again.prompt)).not.toContain("plum-vortex");
  expect(messages(again)).toContainEqual(["user", DELETED_MESSAGE]);
});

test("a thread's title and last message go by the message that gave them: a long one's whole title, not another message's same words, not a rename", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, agent, chatId, send, reply, remove, ended } =
    await start(model);
  const first = await send(chatId, "Draft a note.");
  await answer(nextCall, "Here it is.");
  const parent = replyOf(await ended(first));
  // Its title, from the whole message, holds words its saved preview leaves out.
  const long = `x${" ".repeat(40_000)}ocelot-title words`;
  await client.request("agent/update", {
    agentId: agent.id,
    selection: { modelId: "large" },
  });
  const started = await reply(parent.id, long);
  await answer(nextCall, "Read.");
  const message = messageOf(await ended(started.turnId));
  for (const answerText of ["One.", "Two."]) {
    const turnId = await send(started.threadId, "Same words.");
    await answer(nextCall, answerText);
    await ended(turnId);
  }
  const sameFirst = messageOf(
    (
      await client.request("thread/subscribe", {
        threadId: started.threadId,
        afterSeq: null,
      })
    ).snapshot?.turns[1] as Turn,
  );
  await remove(started.threadId, message.id);
  await remove(started.threadId, sameFirst.id);
  // Another thread, renamed, keeps its name when its first message goes.
  const second = await send(chatId, "Another.");
  await answer(nextCall, "Yes.");
  const renamed = await reply(
    replyOf(await ended(second)).id,
    "Call this one Budget.",
  );
  await answer(nextCall, "Ok.");
  const renamedMessage = messageOf(await ended(renamed.turnId));
  await client.request("thread/update", {
    threadId: renamed.threadId,
    title: "Budget",
  });
  await remove(renamed.threadId, renamedMessage.id);

  const { snapshot } = await client.request("thread/subscribe", {
    threadId: chatId,
    afterSeq: null,
  });
  const titleOf = (id: string) =>
    snapshot?.threads.find((thread) => thread.id === id)?.title;
  expect(titleOf(started.threadId)).toBe("Thread");
  expect(titleOf(renamed.threadId)).toBe("Budget");
  await client.close();
  await runner.close();
  expect(tablesHolding("ocelot-title")).toEqual([]);
  // The second "Same words." is still the thread's last message in the events that showed it.
  const db = new DatabaseSync(join(home, "runner.db"), { readOnly: true });
  const shown = db
    .prepare(
      "SELECT count(*) AS n FROM events WHERE thread_id = ? AND event ->> '$.thread.lastMessage.text' = 'Same words.'",
    )
    .get(started.threadId) as { n: number };
  db.close();
  expect(shown.n).toBeGreaterThan(0);
});

// Ownership once followed the words: a message in the same words as the last message before it
// left that one owning the preview, so deleting it blanked the newer message's in the events.
test("a last message in the same words as the one before it is its own message's, so deleting the earlier one leaves it", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, chatId, send, remove, ended } = await start(model);
  const first = await send(chatId, "Ok.");
  await answer(nextCall, "NO_REPLY");
  const message = messageOf(await ended(first));
  const second = await send(chatId, "Ok.");
  await answer(nextCall, "NO_REPLY");
  await ended(second);
  await remove(chatId, message.id);
  await client.close();
  await runner.close();
  const db = new DatabaseSync(join(home, "runner.db"), { readOnly: true });
  // From the second message's `thread/updated`, just before its turn's start, on.
  const blank = db
    .prepare(
      `SELECT count(*) AS n FROM events WHERE thread_id = ? AND type = 'thread/updated'
         AND seq >= (SELECT seq FROM events WHERE thread_id = ? AND type = 'turn/started'
           AND event ->> '$.turn.id' = ?) - 1
         AND event ->> '$.thread.lastMessage.text' IS NULL`,
    )
    .get(chatId, chatId, second) as { n: number };
  db.close();
  expect(blank.n).toBe(0);
});

test("a file two messages share goes only with the last of them, and one whose removal failed is removed at the next start", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, agent, chatId, send, remove, ended } =
    await start(model);
  const upload = async (name: string) =>
    (
      await client.request("file/upload", {
        agentId: agent.id,
        name,
        mediaType: "text/plain",
        data: Buffer.from(name).toString("base64"),
      })
    ).file;
  const shared = await upload("shared.txt");
  const sentWith = async (text: string, fileId: string) => {
    const turnId = await send(chatId, text, { attachments: [fileId] });
    await answer(nextCall, "Got it.");
    return messageOf(await ended(turnId)).id;
  };
  const one = await sentWith("First with it.", shared.id);
  const two = await sentWith("Second with it.", shared.id);
  const attachments = join(
    home,
    "computers",
    agent.id,
    "workspace",
    "attachments",
  );
  await remove(chatId, one);
  expect(existsSync(join(attachments, shared.id))).toBe(true);
  await expect(
    client.request("file/read", { fileId: shared.id }),
  ).resolves.toMatchObject({ file: { id: shared.id } });
  await remove(chatId, two);
  expect(existsSync(join(attachments, shared.id))).toBe(false);

  // The computer refuses the removal: the deletion stands, and its folder waits for the next start.
  const kept = await upload("kept.txt");
  const three = await sentWith("Third.", kept.id);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  chmodSync(attachments, 0o555);
  await remove(chatId, three);
  chmodSync(attachments, 0o755);
  logged.mockRestore();
  expect(existsSync(join(attachments, kept.id))).toBe(true);
  await expect(
    client.request("file/read", { fileId: kept.id }),
  ).rejects.toBeInstanceOf(RequestFailed);
  await client.close();
  await runner.close();
  await start(scriptedModel().model);
  await vi.waitFor(() =>
    expect(existsSync(join(attachments, kept.id))).toBe(false),
  );
});
