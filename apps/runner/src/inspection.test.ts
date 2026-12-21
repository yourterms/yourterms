import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorCodes } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  callTool,
  home,
  reply,
  seedFile,
  send,
  sendInThread,
  toolSteps,
  useHost,
} from "./fixtures/host.ts";
import { scriptedModel, testModel } from "./fixtures/scripted-model.ts";

const { startHost } = useHost("inspection");

test("successive tool steps share their history and page through it in order", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId, runner } = await startHost(model);
  const sent = await send(client, agentId, "Read the files.");
  await toolSteps(nextCall, 38);
  await callTool(nextCall, "read_file", { path: "last.txt" });
  await reply(nextCall);
  await client.endedTurn(sent.turnId);
  const { calls } = await client.request("thread/calls", sent);
  const call = calls[1];
  if (!call) throw new Error("Missing tool step");
  const detail = { threadId: sent.threadId, callId: call.id };
  const first = await client.request("thread/call", detail);
  expect(first.parts).toHaveLength(64);
  if (first.after === null) throw new Error("Missing second page");
  const second = await client.request("thread/call", {
    ...detail,
    after: first.after,
  });
  expect(second.after).toBeNull();
  const actions = [...first.parts, ...second.parts].filter(
    (part) => part.kind === "action",
  );
  expect(actions.map((part) => part.text)).toEqual([
    ...Array(38).fill('{"path":"missing.txt"}'),
    '{"path":"last.txt"}',
  ]);
  await client.close();
  await runner.close();
  const db = new DatabaseSync(join(home, "runner.db"), { readOnly: true });
  try {
    // Include the page references so sharing cannot just move the cost.
    const row = db
      .prepare(`SELECT
      ((SELECT sum(octet_length(body)) FROM call_versions) +
       sum(octet_length(header) + octet_length(pages))) / count(*) AS bytes
      FROM model_calls`)
      .get();
    expect(row?.bytes).toBeLessThan(3 * 1024);
  } finally {
    db.close();
  }
});

test("an earlier call retains its settings, prefix and tool results, but no copy of a deleted message", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId, clock, runner } = await startHost(model, {
    models: [
      testModel("first", "First", 400_000),
      testModel("second", "Second", 400_000),
    ],
  });
  seedFile(agentId, "memory/MEMORY.md", "Remember Tuesday.");
  const sent = await send(client, agentId, "Read the meeting agenda.");
  const { threadId } = sent;
  const first = await callTool(nextCall, "read_file", { path: "agenda.txt" });
  const second = await nextCall();
  clock.advance(350);
  second.text("The agenda is missing.");
  second.finish("stop", { input: 345, output: 45 });
  const turn = await client.endedTurn(sent.turnId);
  const message = turn.items[0];
  if (!message) throw new Error("Missing message");
  seedFile(agentId, "memory/MEMORY.md", "Remember Thursday.");
  const newer = await send(client, agentId, "Done.", { modelId: "second" });
  await reply(nextCall);
  await client.endedTurn(newer.turnId);
  expect((await client.request("thread/calls", { threadId })).turnId).toBe(
    newer.turnId,
  );
  const { calls } = await client.request("thread/calls", sent);
  expect(calls).toHaveLength(2);
  const [last, opening] = calls;
  if (!last || !opening) throw new Error("Missing call");
  expect(last).toMatchObject({
    status: "finished",
    kind: "reply",
    requested: { provider: "test", model: "first", effort: null },
    confirmed: { provider: null, model: null, effort: null },
    durationMs: 350,
    inputTokens: 345,
    outputTokens: 45,
    cacheRead: null,
    cacheWrite: null,
  });
  const detail = (callId: number) =>
    client.request("thread/call", { threadId, callId });
  const openingParts = (await detail(opening.id)).parts;
  const parts = (await detail(last.id)).parts;
  const tools = openingParts.find((part) => part.kind === "tools");
  expect(tools?.text).toContain(first.definitions.read_file?.description);
  expect(openingParts.find((part) => part.kind === "action")?.text).toBe(
    '{"path":"agenda.txt"}',
  );
  const sentResult = second.prompt.find((message) => message.role === "tool")
    ?.content[0];
  if (sentResult?.type !== "tool-result" || sentResult.output.type !== "text")
    throw new Error("Missing result");
  expect(openingParts.find((part) => part.kind === "result")?.text).toBe(
    sentResult.output.value,
  );
  expect(parts.find((part) => part.kind === "result")?.text).toBe(
    sentResult.output.value,
  );
  expect(parts.find((part) => part.kind === "memory")?.text).toContain(
    "Remember Tuesday.",
  );
  expect(parts.find((part) => part.kind === "history")).toMatchObject({
    text: "Read the meeting agenda.",
    bytes: 24,
  });
  const clear = await send(client, agentId, "Forget the reminder.");
  await callTool(nextCall, "memory", {
    operations: [{ op: "remove", text: "Remember Thursday." }],
  });
  await reply(nextCall);
  await client.endedTurn(clear.turnId);
  expect(
    (await detail(last.id)).parts.find((part) => part.kind === "memory")?.text,
  ).toBeNull();
  await client.request("message/delete", { threadId, itemId: message.id });
  expect(
    (await detail(last.id)).parts.find((part) => part.kind === "history")?.text,
  ).toBeNull();
  await client.close();
  await runner.close();
  const db = new DatabaseSync(join(home, "runner.db"), { readOnly: true });
  try {
    expect(
      db
        .prepare("SELECT 1 FROM call_versions WHERE instr(body, ?) > 0")
        .get("The agenda is missing."),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});

test("a review shows its memory action and result in both calls until memory is cleared", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const sent = await send(client, agentId, "Use the blue ledger.");
  await toolSteps(nextCall, 10);
  await reply(nextCall);
  await client.endedTurn(sent.turnId);
  await callTool(nextCall, "memory", {
    operations: [{ op: "add", line: "Uses the blue ledger." }],
  });
  const { prompt } = await reply(nextCall);
  await client.event(
    ({ event }) =>
      event.type === "item/completed" && event.item.type === "memoryChanged",
  );
  const action = prompt.findLast((m) => m.role === "assistant")?.content[0];
  const result = prompt.findLast((m) => m.role === "tool")?.content[0];
  if (
    action?.type !== "tool-call" ||
    result?.type !== "tool-result" ||
    result.output.type !== "text"
  )
    throw new Error("Missing review tool call or result");

  const { calls } = await client.request("thread/calls", sent);
  const [followUp, first] = calls.filter((call) => call.kind === "review");
  if (!first || !followUp) throw new Error("Missing review call");
  const memoryParts = async (callId: number) => {
    const { parts } = await client.request("thread/call", {
      threadId: sent.threadId,
      callId,
    });
    return parts.filter(
      (p) =>
        (p.kind === "action" || p.kind === "result") &&
        p.source.endsWith("memory"),
    );
  };
  const input = { kind: "action", text: JSON.stringify(action.input) };
  const output = { kind: "result", text: result.output.value };
  expect(await memoryParts(first.id)).toMatchObject([
    { ...input, source: "Called memory" },
    { ...output, source: "Returned by memory" },
  ]);
  expect(await memoryParts(followUp.id)).toMatchObject([input, output]);

  const { changes } = await client.request("learning/list", { agentId });
  const save = changes[0];
  if (!save) throw new Error("Missing automatic save");
  await client.request("learning/undo", { agentId, id: save.id });
  const erased = [
    { kind: "action", text: null },
    { kind: "result", text: null },
  ];
  expect(await memoryParts(first.id)).toMatchObject(erased);
  expect(await memoryParts(followUp.id)).toMatchObject(erased);
});

test("the review includes fresh knowledge missing from the chat snapshot", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const first = await send(client, agentId, "Remember that I prefer charts.");
  await callTool(nextCall, "memory", {
    operations: [{ op: "add", line: "Prefers charts." }],
  });
  await reply(nextCall);
  await client.endedTurn(first.turnId);
  const sent = await send(client, agentId, "Prepare a report.");
  await toolSteps(nextCall, 9);
  await reply(nextCall);
  await client.endedTurn(sent.turnId);
  const { prompt } = await reply(nextCall, "NO_CHANGE");
  const { calls } = await client.request("thread/calls", sent);
  const review = calls.find((call) => call.kind === "review");
  if (!review) throw new Error("Missing review");
  const { parts } = await client.request("thread/call", {
    threadId: sent.threadId,
    callId: review.id,
  });
  const knowledge = parts.find((part) => part.kind === "memory")?.text;
  expect(knowledge).toContain("Prefers charts.");
  const last = prompt.at(-1)?.content[0];
  if (typeof last === "string" || last?.type !== "text")
    throw new Error("Missing review instructions");
  expect(last.text).toContain(knowledge);
});

test("a review after a settings change links repeated messages and tools only to the new evidence", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId, clock } = await startHost(model);
  const old = await send(client, agentId, "Try again.");
  await toolSteps(nextCall, 9);
  await reply(nextCall, "Earlier reply.");
  await client.endedTurn(old.turnId);
  await client.request("agent/update", {
    agentId,
    features: { memory: false },
  });

  // With no reply before the next day, the date notice falls inside the old prefix's length.
  const retry = await send(client, agentId, "Try again.");
  await nextCall();
  await client.request("turn/interrupt", retry);
  const [message] = (await client.endedTurn(retry.turnId)).items;
  clock.advance(24 * 60 * 60_000);
  const sent = await send(client, agentId, "Check the tools.");
  const step = await nextCall();
  step.toolCall("describe_tool", { id: "read_file" });
  step.toolCall("describe_tool", { id: "write_file" });
  step.finish("tool-calls");
  await reply(nextCall, "New reply.");
  await client.endedTurn(sent.turnId);
  const { prompt } = await reply(nextCall, "NO_CHANGE");
  const tools = prompt.find((message) => message.role === "tool");
  const { calls } = await client.request("thread/calls", sent);
  const review = calls.find((call) => call.kind === "review");
  if (!review || !message) throw new Error("Missing review or message");
  const detail = () =>
    client.request("thread/call", {
      threadId: sent.threadId,
      callId: review.id,
    });
  const { parts } = await detail();
  expect(parts.find((p) => p.source === "Date notice")?.text).toContain(
    "Today's date:",
  );
  expect(parts.filter((p) => p.kind === "history").map((p) => p.text)).toEqual([
    "Try again.",
    "Check the tools.",
    "New reply.",
  ]);
  expect(parts.filter((p) => p.kind === "action").map((p) => p.text)).toEqual([
    '{"id":"read_file"}',
    '{"id":"write_file"}',
  ]);
  expect(parts.filter((p) => p.kind === "result").map((p) => p.text)).toEqual(
    tools?.content.map((p) =>
      p.type === "tool-result" && p.output.type === "text"
        ? p.output.value
        : undefined,
    ),
  );
  await client.request("message/delete", {
    threadId: sent.threadId,
    itemId: message.id,
  });
  expect(
    (await detail()).parts.find((p) => p.kind === "history")?.text,
  ).toBeNull();
});

test("a call belongs to one thread even when it reads an inherited message", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const chat = await send(client, agentId, "A private brief.");
  await reply(nextCall);
  const turn = await client.endedTurn(chat.turnId);
  const item = turn.items[0];
  if (!item) throw new Error("Missing item");
  const thread = await sendInThread(
    client,
    agentId,
    chat.turnId,
    "Another draft.",
  );
  await reply(nextCall);
  await client.endedTurn(thread.turnId);
  const { calls } = await client.request("thread/calls", thread);
  const title = calls.find((call) => call.kind === "title");
  const main = calls.find((call) => call.kind === "reply");
  if (!title || !main) throw new Error("Missing background or reply call");
  const detail = (callId: number) =>
    client.request("thread/call", { threadId: thread.threadId, callId });
  await expect(
    client.request("thread/call", { threadId: chat.threadId, callId: main.id }),
  ).rejects.toMatchObject({ code: errorCodes.not_found });
  await expect(
    client.request("thread/calls", {
      threadId: chat.threadId,
      turnId: thread.turnId,
    }),
  ).rejects.toMatchObject({ code: errorCodes.not_found });
  expect(
    (await detail(title.id)).parts.find((part) => part.kind === "history")
      ?.text,
  ).toContain("A private brief.");
  expect(
    (await detail(main.id)).parts.find((part) => part.kind === "history")?.text,
  ).toBe("A private brief.");
  await client.request("message/delete", {
    threadId: chat.threadId,
    itemId: item.id,
  });
  expect(
    (await detail(title.id)).parts.find((part) => part.kind === "history")
      ?.text,
  ).toBeNull();
  expect(
    (await detail(main.id)).parts.find((part) => part.kind === "history")?.text,
  ).toBeNull();
});

test("a nested thread inherited the source thread's own opening message", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { agents } = await client.request("agent/list", {});
  const chat = agents[0]?.chatId;
  if (!chat) throw new Error("Missing chat");
  const text = "Original idea for the presentation.";
  const first = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId,
    chat,
    text,
  });
  await client.request("thread/subscribe", {
    threadId: first.threadId,
    afterSeq: null,
  });
  await reply(nextCall, "One possible design.");
  const answer = (await client.endedTurn(first.turnId)).items.find(
    (item) => item.type === "agentMessage",
  );
  if (!answer) throw new Error("Missing parent reply");
  const child = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId,
    text: "Try a second design.",
    parent: { threadId: first.threadId, itemId: answer.id },
  });
  await client.request("thread/subscribe", {
    threadId: child.threadId,
    afterSeq: null,
  });
  const call = await reply(nextCall);
  await client.endedTurn(child.turnId);
  expect(JSON.stringify(call.prompt)).toContain(text);
  const { calls } = await client.request("thread/calls", child);
  const main = calls.find((c) => c.kind === "reply");
  if (!main) throw new Error("Missing main reply");
  const detail = await client.request("thread/call", {
    threadId: child.threadId,
    callId: main.id,
  });
  expect(detail.parts.find((part) => part.kind === "history")?.text).toBe(text);
});

test("the top of a new thread is its original message, paged separately when large", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { agents } = await client.request("agent/list", {});
  const chat = agents[0]?.chatId;
  if (!chat) throw new Error("Missing chat");
  const text = "界".repeat(90_000);
  const { threadId, turnId } = await client.request("thread/start", {
    submissionId: crypto.randomUUID(),
    agentId,
    chat,
    text,
  });
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  const call = await reply(nextCall);
  await client.endedTurn(turnId);
  // The message in the chat only starts the thread. No reply was made in the chat.
  expect(await client.request("thread/calls", { threadId: chat })).toEqual({
    turnId: null,
    calls: [],
    before: null,
  });
  const { calls } = await client.request("thread/calls", { threadId, turnId });
  const callId = Number(calls.find((c) => c.kind === "reply")?.id);
  const first = await client.request("thread/call", { threadId, callId });
  expect(first.parts.every((p) => p.kind !== "history")).toBe(true);
  if (first.after === null) throw new Error("Missing message page");
  const second = await client.request("thread/call", {
    threadId,
    callId,
    after: first.after,
  });
  const part = call.prompt.at(-2)?.content[0];
  if (typeof part === "string" || part?.type !== "text")
    throw new Error("Missing top");
  expect(second.parts).toHaveLength(1);
  expect(second.parts[0]?.text === part.text).toBe(true);
  expect(second.parts[0]?.bytes).toBe(Buffer.byteLength(part.text));
  if (second.after === null) throw new Error("Missing notice page");
  const last = await client.request("thread/call", {
    threadId,
    callId,
    after: second.after,
  });
  expect(last.parts[0]?.source).toBe("Notice");
  expect(last.after).toBeNull();
});
