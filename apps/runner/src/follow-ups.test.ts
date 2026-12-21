// Steering through the protocol on a host: a message sent while a turn runs waits as a
// follow-up of it; a steer joins the turn at its next step, a queued one starts its own turn after
// it, what still waits when the turn ends starts the next turn, and Stop gives it back.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  errorCodes,
  type FollowUpItem,
  type Item,
  type Turn,
} from "@yourterms/protocol";
import type { MockLanguageModelV4 } from "ai/test";
import { expect, test } from "vitest";
import type { Computers } from "./computer-types.ts";
import type { Client } from "./fixtures/client.ts";
import {
  home,
  reply,
  send,
  setModel,
  shape,
  useHost,
  userTexts,
} from "./fixtures/host.ts";
import { localComputers } from "./fixtures/local-computers.ts";
import {
  type ScriptedCall,
  scriptedModel,
  testModel,
} from "./fixtures/scripted-model.ts";

const host = useHost("follow-ups-test");
// A model that reads 100,000 characters at once, beside one that reads 14,000.
const models = [
  testModel("scripted", "Scripted", 400_000),
  testModel("small", "Small", 30_000),
];
const startHost = (model: MockLanguageModelV4, computers?: Computers) =>
  host.startHost(model, { models, computers });

/**
 * Sends a message to the thread as the composer does while the turn `turnId` runs, as the member
 * sees it: a steer, or queued.
 */
function follow(
  client: Client,
  threadId: string,
  turnId: string,
  text: string,
  options: { queue?: true; attachments?: string[] } = {},
) {
  return client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    turnId,
    text,
    ...(options.attachments && { attachments: options.attachments }),
    ...(options.queue && { queue: options.queue }),
  });
}

/** Has the call run one shell command and ask for its result. */
function shell(call: ScriptedCall, command = "echo checked") {
  call.toolCall("shell", { command, description: "Check" });
  call.finish("tool-calls");
}

/** The thread's follow-ups as the latest events give them, in the order sent. */
function followUpsOf(client: Client, threadId: string): FollowUpItem[] {
  const found = new Map<string, FollowUpItem>();
  for (const { threadId: id, event } of client.events)
    if (
      id === threadId &&
      (event.type === "item/completed" || event.type === "item/updated") &&
      event.item.type === "followUp"
    )
      found.set(event.item.id, event.item);
  return [...found.values()];
}

/** The ID of the thread's follow-up with that text, once it is stored. */
function followUpId(client: Client, threadId: string, text: string) {
  return client.until(
    () => followUpsOf(client, threadId).find((item) => item.text === text)?.id,
  );
}

/** A turn's items as their types, a user message's with its text and whether it was steered. */
function itemsOf(turn: Turn) {
  return turn.items.map((item: Item) =>
    item.type === "userMessage"
      ? [item.type, item.text, item.steered === true]
      : item.type === "followUp"
        ? [item.type, item.text, item.status]
        : [item.type],
  );
}

/** The IDs of the thread's turns, from a fresh snapshot, and its live items. */
async function snapshotOf(client: Client, threadId: string) {
  const { snapshot } = await client.request("thread/subscribe", {
    threadId,
    afterSeq: null,
  });
  if (snapshot === null) throw new Error("no snapshot");
  return snapshot;
}

test("a steer sent while the model works joins the turn at its next step, after the call's results, shows there as sent during the turn, and is no reply of its own", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();

  expect(await follow(client, threadId, turnId, "Use 2026")).toEqual({
    threadId,
    turnId,
  });
  const { live } = await snapshotOf(client, threadId);
  expect(live).toMatchObject([
    {
      turnId,
      item: { type: "followUp", mode: "steer", status: "waiting" },
    },
  ]);
  shell(first);
  const second = await nextCall();
  expect(shape(second.prompt).slice(-3)).toEqual([
    ["assistant", ["tool-call"]],
    ["tool", ["tool-result"]],
    ["user", ["text"]],
  ]);
  expect(userTexts(second.prompt)).toEqual(["File my taxes", "Use 2026"]);
  second.text("Filing for 2026.");
  second.finish();

  const turn = await client.endedTurn(turnId);
  expect(itemsOf(turn)).toEqual([
    ["userMessage", "File my taxes", false],
    ["followUp", "Use 2026", "sent"],
    ["toolCall"],
    ["userMessage", "Use 2026", true],
    ["agentMessage"],
  ]);
  // The follow-up names the message it became.
  expect(turn.items[1]).toMatchObject({ sentAs: turn.items[3]?.id });
  expect((await snapshotOf(client, threadId)).live).toEqual([]);
  // The next turn's request repeats it where it joined.
  const next = await follow(client, threadId, turnId, "Thanks");
  const later = await reply(nextCall, "You're welcome.");
  expect(userTexts(later.prompt)).toEqual([
    "File my taxes",
    "Use 2026",
    "Thanks",
  ]);
  await client.turnCompleted(next.turnId);

  // Code review of 4 Dec 2026: a steer is no reply of its own, so once the messages that started
  // turns are deleted the member is no longer among the repliers, as the live count has it.
  expect((await snapshotOf(client, threadId)).thread.repliers).toEqual([
    "agent",
    "member",
  ]);
  const thanks = (await client.endedTurn(next.turnId)).items[0];
  for (const itemId of [turn.items[0]?.id, thanks?.id])
    await client.request("message/delete", { threadId, itemId: itemId ?? "" });
  expect((await snapshotOf(client, threadId)).thread.repliers).toEqual([
    "agent",
  ]);
});

test("a steer withdrawn while it waits never reaches the model, and cannot be withdrawn or sent again", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();
  await follow(client, threadId, turnId, "Use 2025");
  const itemId = await followUpId(client, threadId, "Use 2025");

  expect(
    await client.request("followUp/withdraw", { threadId, itemId }),
  ).toEqual({});
  expect(followUpsOf(client, threadId)).toMatchObject([
    { id: itemId, status: "withdrawn" },
  ]);
  await expect(
    client.request("followUp/withdraw", { threadId, itemId }),
  ).rejects.toMatchObject({ code: errorCodes.not_waiting });
  await expect(
    client.request("followUp/steer", { threadId, itemId, turnId }),
  ).rejects.toMatchObject({ code: errorCodes.not_waiting });
  await expect(
    client.request("followUp/withdraw", { threadId, itemId: "nope" }),
  ).rejects.toMatchObject({ code: errorCodes.not_found });
  shell(first);
  const second = await reply(nextCall, "Done.");
  expect(userTexts(second.prompt)).toEqual(["File my taxes"]);
  await client.turnCompleted(turnId);
  expect((await snapshotOf(client, threadId)).turns).toHaveLength(1);
});

test("steers still waiting when their turn ends each start a turn of their own, in the order sent, as if just sent", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  // The turn's last model call is under way: no step is left to apply them.
  const last = await nextCall();
  await follow(client, threadId, turnId, "And the VAT?");
  await follow(client, threadId, turnId, "And the payroll?");
  last.text("Filed.");
  last.finish();

  const vat = await client.otherTurn(threadId, [turnId]);
  // The second waits for a turn of its own: the first one's turn does not apply it.
  const shown = await nextCall();
  shell(shown);
  const call = await reply(nextCall, "VAT too.");
  expect(userTexts(call.prompt)).toEqual(["File my taxes", "And the VAT?"]);
  expect(itemsOf(await client.endedTurn(vat))).toEqual([
    ["userMessage", "And the VAT?", false],
    ["toolCall"],
    ["agentMessage"],
  ]);
  const payroll = await client.otherTurn(threadId, [turnId, vat]);
  const after = await reply(nextCall, "Payroll too.");
  expect(userTexts(after.prompt).at(-1)).toBe("And the payroll?");
  expect(itemsOf(await client.endedTurn(payroll))[0]).toEqual([
    "userMessage",
    "And the payroll?",
    false,
  ]);
  expect(itemsOf(await client.endedTurn(turnId))).toEqual([
    ["userMessage", "File my taxes", false],
    ["followUp", "And the VAT?", "sent"],
    ["followUp", "And the payroll?", "sent"],
    ["agentMessage"],
  ]);
});

test("Stop gives every waiting steer and queued message back to the input field, and starts no turn for them", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const held = await nextCall();
  await follow(client, threadId, turnId, "Use 2026");
  await follow(client, threadId, turnId, "Then the VAT", { queue: true });

  await client.request("turn/interrupt", { threadId, turnId });
  await client.turnCompleted(turnId);
  expect(held.aborted()).toBe(true);
  expect(followUpsOf(client, threadId)).toMatchObject([
    { text: "Use 2026", mode: "steer", status: "returned" },
    { text: "Then the VAT", mode: "queue", status: "returned" },
  ]);
  // They stay live, offered back, so an app that missed the event, or opens the chat later, still
  // shows them; the runner never moves them into an app.
  const snapshot = await snapshotOf(client, threadId);
  expect(snapshot.turns.map(({ id }) => id)).toEqual([turnId]);
  expect(snapshot.thread.activeTurnId).toBeNull();
  const [steered] = snapshot.live.map(({ item }) => item.id);
  if (steered === undefined) throw new Error("both stay live");
  expect(snapshot.live).toMatchObject([
    { turnId, item: { text: "Use 2026", status: "returned" } },
    { turnId, item: { text: "Then the VAT", status: "returned" } },
  ]);

  // Send names the one it sends again, which alone is settled; Remove settles the other.
  const again = await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    text: "Use 2026",
    returnedId: steered,
  });
  expect(followUpsOf(client, threadId)).toMatchObject([
    { text: "Use 2026", status: "dismissed" },
    { text: "Then the VAT", status: "returned" },
  ]);
  const call = await reply(nextCall, "2026 it is.");
  expect(userTexts(call.prompt)).toEqual(["File my taxes", "Use 2026"]);
  await client.turnCompleted(again.turnId);
  await client.request("followUp/withdraw", {
    threadId,
    itemId: await followUpId(client, threadId, "Then the VAT"),
  });
  expect(followUpsOf(client, threadId).at(-1)).toMatchObject({
    text: "Then the VAT",
    status: "withdrawn",
  });
  expect((await snapshotOf(client, threadId)).live).toEqual([]);
});

test("a queued message waits for the turn's end and starts its own turn; send now makes one a steer, and a removed one never runs", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();
  await follow(client, threadId, turnId, "Use 2026", { queue: true });
  await follow(client, threadId, turnId, "Then the VAT", { queue: true });
  await follow(client, threadId, turnId, "Never mind", { queue: true });
  await follow(client, threadId, turnId, "Fix the typo", { queue: true });
  const [now, later, removed, edited] = await client.until(() => {
    const items = followUpsOf(client, threadId);
    return items.length === 4 ? items.map(({ id }) => id) : undefined;
  });
  if (!now || !later || !removed || !edited) throw new Error("four follow-ups");

  await client.request("followUp/steer", { threadId, itemId: now, turnId });
  await client.request("followUp/withdraw", { threadId, itemId: removed });
  // Edit: it is not sent, and is offered back; asked again after a lost answer, it already is.
  for (const _ of [1, 2])
    await client.request("followUp/return", { threadId, itemId: edited });
  // Sent now in place: the same item, a steer of the turn it was sent during.
  expect(followUpsOf(client, threadId)).toMatchObject([
    { id: now, mode: "steer", status: "waiting" },
    { mode: "queue", status: "waiting" },
    { mode: "queue", status: "withdrawn" },
    { id: edited, mode: "queue", status: "returned" },
  ]);
  shell(first);
  const second = await reply(nextCall, "Filing for 2026.");
  // Sent now, it joined at the step; the queued one waits for the turn's end.
  expect(userTexts(second.prompt)).toEqual(["File my taxes", "Use 2026"]);
  const own = await client.otherTurn(threadId, [turnId]);
  const third = await reply(nextCall, "VAT next.");
  expect(userTexts(third.prompt)).toEqual([
    "File my taxes",
    "Use 2026",
    "Then the VAT",
  ]);
  await client.turnCompleted(own);
  // The queued one names the message that starts its own turn.
  const { sentAs } = followUpsOf(client, threadId)[1] ?? {};
  expect(sentAs).toBeDefined();
  expect((await snapshotOf(client, threadId)).turns[1]?.items[0]?.id).toBe(
    sentAs,
  );
  const snapshot = await snapshotOf(client, threadId);
  expect(snapshot.turns.map(({ id }) => id)).toEqual([turnId, own]);
  expect(snapshot.live).toMatchObject([
    { item: { id: edited, status: "returned" } },
  ]);
});

test("a steer and an answer that come during the same step both go in after its results, the answer first", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();
  first.toolCall("ask_user", {
    questions: [
      { header: "Question", question: "Which year?", options: ["2026"] },
    ],
  });
  first.finish("tool-calls");
  const second = await nextCall();
  const requestId = await client.until(
    () =>
      client.events.find(
        ({ event }) =>
          event.type === "item/completed" && event.item.type === "request",
      )?.event,
  );
  if (!("item" in requestId)) throw new Error("no card");
  await follow(client, threadId, turnId, "Hurry, please");
  await client.request("request/answer", {
    threadId,
    requestId: requestId.item.id,
    answer: { type: "option", optionId: "1" },
  });
  shell(second);
  const third = await reply(nextCall, "Done.");
  expect(shape(third.prompt).slice(-4)).toEqual([
    ["assistant", ["tool-call"]],
    ["tool", ["tool-result"]],
    ["user", ["text"]],
    ["user", ["text"]],
  ]);
  expect(userTexts(third.prompt).at(-2)).toContain(
    `Answer to your question ${requestId.item.id}`,
  );
  expect(userTexts(third.prompt).at(-1)).toBe("Hurry, please");
  await client.turnCompleted(turnId);
});

test("a steer joins a wake turn, and one left at a turn's end with an answer waiting starts a turn that takes the answer before it", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const asking = await nextCall();
  asking.toolCall("ask_user", {
    questions: [
      { header: "Question", question: "Which year?", options: ["2026"] },
    ],
  });
  asking.finish("tool-calls");
  await reply(nextCall, "I'll wait for the year.");
  await client.turnCompleted(turnId);
  const requestId = await client.until(
    () => followUpsOrCards(client).find((item) => item.type === "request")?.id,
  );

  // The answer wakes the agent; a steer sent meanwhile joins that wake turn at its next step.
  await client.request("request/answer", {
    threadId,
    requestId,
    answer: { type: "option", optionId: "1" },
  });
  const woken = await client.otherTurn(threadId, [turnId]);
  const wakeCall = await nextCall();
  await follow(client, threadId, woken, "Also the VAT");
  shell(wakeCall);
  const steered = await nextCall();
  expect(userTexts(steered.prompt).at(-1)).toBe("Also the VAT");

  // Asked again, then answered and steered during the wake turn's last call, which has no step
  // left for either: the steer's own turn takes the answer before its message, and no wake turn
  // runs apart.
  steered.toolCall("ask_user", {
    questions: [
      { header: "Question", question: "Quarterly?", options: ["Yes"] },
    ],
  });
  steered.finish("tool-calls");
  const last = await nextCall();
  const second = await client.until(
    () =>
      followUpsOrCards(client).filter((item) => item.type === "request")[1]?.id,
  );
  await client.request("request/answer", {
    threadId,
    requestId: second,
    answer: { type: "option", optionId: "1" },
  });
  await follow(client, threadId, woken, "And file it");
  last.text("Waiting for you.");
  last.finish();
  const own = await client.otherTurn(threadId, [turnId, woken]);
  const ownCall = await reply(nextCall, "Filing.");
  expect(userTexts(ownCall.prompt).slice(-2)).toEqual([
    expect.stringContaining(`Answer to your question ${second}`),
    "And file it",
  ]);
  const ownTurn = await client.endedTurn(own);
  expect(itemsOf(ownTurn)[0]).toEqual(["userMessage", "And file it", false]);
  const snapshot = await snapshotOf(client, threadId);
  expect(snapshot.turns.map(({ id }) => id)).toEqual([turnId, woken, own]);
});

/** Every follow-up and card of the client's events, latest form, in the order they started. */
function followUpsOrCards(client: Client) {
  const found = new Map<string, Item>();
  for (const { event } of client.events)
    if ("item" in event) found.set(event.item.id, event.item);
  return [...found.values()].filter(
    (item) => item.type === "followUp" || item.type === "request",
  );
}

// A follow-up must fit every model that may read it whole: the running turn's for a steer,
// and the agent's for its own turn, whose model is the agent's as that turn starts.
test("a follow-up is checked against each model that may read it: a steer against the running turn's too, Send now against the running turn's", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const call = await nextCall();
  const long = "x".repeat(20_000);

  // The running turn's model reads 100,000 characters at once; the agent is now on the small one,
  // which reads 14,000 and would run the message's own turn.
  await setModel(client, agentId, "small");
  await expect(follow(client, threadId, turnId, long)).rejects.toMatchObject({
    code: errorCodes.text_too_long,
  });
  await expect(
    follow(client, threadId, turnId, long, { queue: true }),
  ).rejects.toMatchObject({ code: errorCodes.text_too_long });
  expect(followUpsOf(client, threadId)).toEqual([]);
  await setModel(client, agentId, "scripted");
  await follow(client, threadId, turnId, long, { queue: true });
  // The accepted message needs its original model until it can start a turn of its own.
  await expect(setModel(client, agentId, "small")).rejects.toMatchObject({
    code: errorCodes.text_too_long,
  });
  call.text("Done.");
  call.finish();
  await client.turnCompleted(turnId);
  const own = await client.otherTurn(threadId, [turnId]);
  expect(userTexts((await reply(nextCall)).prompt).at(-1)).toBe(long);
  expect((await client.endedTurn(own)).modelId).toBe("scripted");
  await setModel(client, agentId, "small");

  // A queued message sent now is read by the running turn's model, which reads less.
  const small = await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    text: "Short",
  });
  const smallCall = await nextCall();
  await setModel(client, agentId, "scripted");
  const other = "y".repeat(20_000);
  // Enter: a steer is read by the running turn's small model, though its own model reads it.
  await expect(
    follow(client, threadId, small.turnId, other),
  ).rejects.toMatchObject({ code: errorCodes.text_too_long });
  await follow(client, threadId, small.turnId, other, { queue: true });
  const itemId = await followUpId(client, threadId, other);
  await expect(
    client.request("followUp/steer", {
      threadId,
      itemId,
      turnId: small.turnId,
    }),
  ).rejects.toMatchObject({ code: errorCodes.text_too_long });
  expect(followUpsOf(client, threadId).at(-1)).toMatchObject({
    id: itemId,
    mode: "queue",
    status: "waiting",
  });
  await client.request("followUp/withdraw", { threadId, itemId });
  smallCall.text("Done.");
  smallCall.finish();
  await client.turnCompleted(small.turnId);
});

test("steers that do not all fit what a step has left of its allowance join one per step, each whole and in order", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();
  // Two of 60,000 characters: the 100,000 a step may send holds one. Each is long enough to be
  // saved as a file, and the model reads it whole, with that file's path after it.
  await follow(client, threadId, turnId, "a".repeat(60_000));
  await follow(client, threadId, turnId, "b".repeat(60_000));
  shell(first);
  const second = await nextCall();
  const steers = (call: ScriptedCall) =>
    userTexts(call.prompt).flatMap((text) =>
      /^(a|b)\1{59999}\n\n\(This message is also saved as a file at /.test(text)
        ? [text[0]]
        : [],
    );
  expect(steers(second)).toEqual(["a"]);
  shell(second, "echo again");
  const third = await reply(nextCall, "Both read.");
  expect(steers(third)).toEqual(["a", "b"]);
  await client.turnCompleted(turnId);
});

test("a steer's files are in the agent's computer when it joins, and the model reads where", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();
  const { file } = await client.request("file/upload", {
    agentId,
    name: "receipt.txt",
    mediaType: "text/plain",
    data: Buffer.from("€ 12,50").toString("base64"),
  });
  await follow(client, threadId, turnId, "Add this one", {
    attachments: [file.id],
  });
  shell(first);
  const second = await reply(nextCall, "Added.");
  expect(userTexts(second.prompt).at(-1)).toContain(
    `Add this one\n\nFiles sent with this message, now in your computer:\n<outside_content source="attachments">\n- ${file.path}`,
  );
  expect(
    readFileSync(
      join(home, "computers", agentId, file.path.replace(/^\//, "")),
      "utf8",
    ),
  ).toBe("€ 12,50");
  await client.turnCompleted(turnId);
});

test("a queued message returns to the member when a restart removes the selected effort", async () => {
  const entry = testModel("large", "Large", 400_000);
  const before = scriptedModel();
  const first = await host.startHost(before.model, {
    models: [{ ...entry, efforts: ["high"] }],
  });
  await first.client.request("agent/update", {
    agentId: first.agentId,
    selection: { modelId: entry.id, effort: "high" },
  });
  const { threadId, turnId } = await send(first.client, first.agentId, "First");
  await before.nextCall();
  await follow(first.client, threadId, turnId, "Then the VAT", { queue: true });
  await first.runner.close();
  const { client } = await host.startHost(scriptedModel().model, {
    models: [entry],
  });
  const snapshot = await snapshotOf(client, threadId);
  expect(snapshot.turns).toHaveLength(1);
  expect(snapshot.turns[0]?.items).toContainEqual(
    expect.objectContaining({
      type: "followUp",
      status: "returned",
      text: "Then the VAT",
    }),
  );
});

test("a follow-up waiting when the runner stops starts its turn once the runner starts again", async () => {
  const before = scriptedModel();
  const first = await startHost(before.model);
  const { threadId, turnId } = await send(
    first.client,
    first.agentId,
    "File my taxes",
  );
  await before.nextCall();
  await follow(first.client, threadId, turnId, "Then the VAT", { queue: true });
  await first.client.close();
  await first.runner.close();

  const { model, nextCall } = scriptedModel();
  const { client } = await startHost(model);
  const snapshot = await snapshotOf(client, threadId);
  expect(snapshot.turns.find(({ id }) => id === turnId)).toMatchObject({
    status: "interrupted",
    reason: "process_lost",
  });
  const own = snapshot.thread.activeTurnId;
  expect(own).toEqual(expect.any(String));
  const call = await reply(nextCall, "VAT next.");
  expect(userTexts(call.prompt).at(-1)).toBe("Then the VAT");
  await client.turnCompleted(String(own));
});

// A follow-up belongs to the reply the member saw running, so a stale view or a send
// that arrives late never steers another reply.
test("a message sent to a reply that ended before the runner had it goes back after Stop, starts its own turn otherwise, and waits behind a reply its sender did not see", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  await nextCall();
  await client.request("turn/interrupt", { threadId, turnId });
  await client.turnCompleted(turnId);

  // Sent to the stopped reply: given back, live until an app takes it, and no turn starts.
  expect(await follow(client, threadId, turnId, "Use 2026")).toEqual({
    threadId,
    turnId,
  });
  // Another one given back the same way leaves the first offered back too.
  await follow(client, threadId, turnId, "Use 2025");
  const snapshot = await snapshotOf(client, threadId);
  expect(snapshot.live).toMatchObject([
    { turnId, item: { text: "Use 2026", status: "returned" } },
    { turnId, item: { text: "Use 2025", status: "returned" } },
  ]);
  expect(snapshot.thread.activeTurnId).toBeNull();

  // A reply that completed: as if just sent.
  const next = await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    text: "Start again",
  });
  // A new message settles what was offered back.
  expect(followUpsOf(client, threadId)).toMatchObject([
    { text: "Use 2026", status: "dismissed" },
    { text: "Use 2025", status: "dismissed" },
  ]);
  await reply(nextCall, "Started.");
  await client.turnCompleted(next.turnId);
  const own = await follow(client, threadId, next.turnId, "And the VAT?");
  expect(own.turnId).not.toBe(next.turnId);
  const ownCall = await nextCall();
  expect(userTexts(ownCall.prompt).at(-1)).toBe("And the VAT?");

  // While a reply runs that the sender did not see, it waits for a turn of its own after it.
  const late = await follow(client, threadId, next.turnId, "Then payroll");
  expect(late.turnId).toBe(own.turnId);
  expect(followUpsOf(client, threadId).at(-1)).toMatchObject({
    text: "Then payroll",
    mode: "queue",
    status: "waiting",
  });
  shell(ownCall);
  const second = await reply(nextCall, "VAT done.");
  expect(userTexts(second.prompt)).not.toContain("Then payroll");
  const payroll = await client.otherTurn(threadId, [
    turnId,
    next.turnId,
    own.turnId,
  ]);
  const third = await reply(nextCall, "Payroll.");
  expect(userTexts(third.prompt).at(-1)).toBe("Then payroll");
  await client.turnCompleted(payroll);
  await expect(follow(client, threadId, "nope", "Lost")).rejects.toMatchObject({
    code: errorCodes.not_found,
  });
});

test("a reply holds at most 20 follow-ups and 200,000 characters of them, and refuses more saying so", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const call = await nextCall();
  // Two of 90,000 characters, each saved as a file and counted whole, fit 200,000; withdrawn, they
  // still count in the reply that holds them, so a third does not fit, though none is live.
  for (const letter of "ab")
    await follow(client, threadId, turnId, letter.repeat(90_000), {
      queue: true,
    });
  for (const item of followUpsOf(client, threadId))
    await client.request("followUp/withdraw", { threadId, itemId: item.id });
  await expect(
    follow(client, threadId, turnId, "c".repeat(90_000), { queue: true }),
  ).rejects.toMatchObject({
    code: errorCodes.follow_ups_full,
    message: expect.stringContaining("20 messages or 200000 characters"),
  });
  // The count bound too: 18 more make 20 in the reply, of which 18 are live.
  for (let index = 2; index < 20; index++)
    await follow(client, threadId, turnId, `Note ${index}`, { queue: true });
  await expect(
    follow(client, threadId, turnId, "One more", { queue: true }),
  ).rejects.toMatchObject({ code: errorCodes.follow_ups_full });
  expect(followUpsOf(client, threadId)).toHaveLength(20);
  for (const item of followUpsOf(client, threadId))
    if (item.status === "waiting")
      await client.request("followUp/withdraw", { threadId, itemId: item.id });
  call.text("Done.");
  call.finish();
  await client.turnCompleted(turnId);
});

// The step allowance counts characters, and a long steer is saved as a file of UTF-8 bytes: one of
// two-byte characters is admitted and applied by the same count.
test("a long steer of characters that take two bytes each joins at the next step", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();
  const accents = "é".repeat(60_000);
  await follow(client, threadId, turnId, accents);
  shell(first);
  const second = await reply(nextCall, "Read.");
  expect(userTexts(second.prompt).at(-1)).toMatch(
    /^é{60000}\n\n\(This message is also saved as a file at /,
  );
  await client.turnCompleted(turnId);
});

// Stop is final for a steer that still waits, also when it came while the steer's files were being
// copied for the step that would apply it.
test("Stop while a steer's files are copied gives it back, and it never joins the reply", async () => {
  const { model, nextCall } = scriptedModel();
  const local = localComputers(join(home, "computers"));
  const held = Promise.withResolvers<void>();
  const copying = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const computers = {
    ...local,
    forAgent: async (agentId: string) => {
      const computer = await local.forAgent(agentId);
      return new Proxy(computer, {
        get(target, key, receiver) {
          if (key !== "writeFile") return Reflect.get(target, key, receiver);
          return async (path: string, data: Uint8Array) => {
            if (!path.endsWith("receipt.txt"))
              return target.writeFile(path, data);
            copying.resolve();
            await held.promise;
            await target.writeFile(path, data);
            written.resolve();
          };
        },
      });
    },
  };
  const { client, agentId } = await startHost(model, computers);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const first = await nextCall();
  const { file } = await client.request("file/upload", {
    agentId,
    name: "receipt.txt",
    mediaType: "text/plain",
    data: Buffer.from("12,50").toString("base64"),
  });
  await follow(client, threadId, turnId, "Add this one", {
    attachments: [file.id],
  });
  first.toolCall("ask_user", {
    questions: [
      { header: "Question", question: "Which year?", options: ["2026"] },
    ],
  });
  shell(first);
  await copying.promise;
  // An answer that came while the copy ran is not claimed by the turn Stop ends either.
  const card = await client.until(
    () =>
      client.events.find(
        ({ event }) =>
          event.type === "item/completed" && event.item.type === "request",
      )?.event,
  );
  if (!("item" in card)) throw new Error("no card");
  await client.request("request/answer", {
    threadId,
    requestId: card.item.id,
    answer: { type: "option", optionId: "1" },
  });
  await client.request("turn/interrupt", { threadId, turnId });
  held.resolve();
  await client.turnCompleted(turnId);
  // The answer waits for a turn of its own, which it wakes.
  await client.otherTurn(threadId, [turnId]);
  const woken = await reply(nextCall, "Noted.");
  expect(JSON.stringify(woken.prompt.at(-1))).toContain(card.item.id);
  // The copy ends after Stop, and the claim that waited for it applies nothing; a request's
  // answer comes after it.
  await written.promise;
  await snapshotOf(client, threadId);
  expect(followUpsOf(client, threadId)).toMatchObject([
    { text: "Add this one", status: "returned" },
  ]);
  expect(
    itemsOf(await client.endedTurn(turnId)).filter(
      ([type]) => type === "userMessage",
    ),
  ).toEqual([["userMessage", "File my taxes", false]]);
});

test("a follow-up keeps the language of the app that sent it, also for a turn it starts after a restart", async () => {
  const before = scriptedModel();
  const first = await startHost(before.model);
  await first.client.request("runner/setLanguage", { language: "nl" });
  const { threadId, turnId } = await send(
    first.client,
    first.agentId,
    "File my taxes",
  );
  await before.nextCall();
  await follow(first.client, threadId, turnId, "Then the VAT", {
    queue: true,
  });
  await first.client.close();
  await first.runner.close();

  const { model, nextCall } = scriptedModel();
  const { client } = await startHost(model);
  const call = await reply(nextCall, "De btw.");
  const { turns } = await snapshotOf(client, threadId);
  expect(
    turns
      .find(({ id }) => id === turnId)
      ?.items.find((item) => item.type === "followUp"),
  ).toMatchObject({ language: "nl", status: "sent" });
  expect(JSON.stringify(call.prompt[0])).toContain(
    "Help the user in the language they chose in the app",
  );
});

test("a message sent during the reply settles one offered back, as any new message does", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await startHost(model);
  const { threadId, turnId } = await send(client, agentId, "File my taxes");
  const running = await nextCall();
  await follow(client, threadId, turnId, "Return this", { queue: true });
  await client.request("followUp/return", {
    threadId,
    itemId: await followUpId(client, threadId, "Return this"),
  });
  await follow(client, threadId, turnId, "And this");
  expect(followUpsOf(client, threadId)).toMatchObject([
    { text: "Return this", status: "dismissed" },
    { text: "And this", status: "waiting" },
  ]);
  await client.request("followUp/withdraw", {
    threadId,
    itemId: await followUpId(client, threadId, "And this"),
  });
  running.text("Done.");
  running.finish();
  await client.turnCompleted(turnId);
});
