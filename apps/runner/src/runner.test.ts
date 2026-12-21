// The runner driven through the protocol over a real socket, as the desktop drives it, with a
// scripted model. Every message the runner sends is checked against the protocol's schemas.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, readdirSync, readFileSync, statSync } from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { join } from "node:path";
import {
  encodeMessage,
  errorCodes,
  LineSplitter,
  MAX_LINE_BYTES,
  MAX_TEXT_LENGTH,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type ThreadEventParams,
} from "@yourterms/protocol";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { Computers } from "./computer-types.ts";
import { config, configuredModels } from "./config.ts";
import type { ConfiguredModel } from "./counting.ts";
import { Client, manualClock, NOW } from "./fixtures/client.ts";
import { home, useHost } from "./fixtures/host.ts";
import { localComputers } from "./fixtures/local-computers.ts";
import { startModelServer } from "./fixtures/model-server.ts";
import { scriptedModel, testModel } from "./fixtures/scripted-model.ts";
import { runnerSocketPath } from "./paths.ts";
import { loadPrompts, NO_TOOL_RESULT } from "./prompt.ts";
import type { Runner } from "./runner.ts";
import { Store } from "./store.ts";

const runners = useHost("runner-test");

/** The prompt texts the runner sends. */
const prompts = loadPrompts(config.promptSlots);

/** A host that stops after a minute with no client and no turn. */
function start(model: MockLanguageModelV4, clock = manualClock()) {
  return runners.launch(model, {
    models: [
      testModel("scripted", "Scripted", 10_000_000),
      testModel("other", "Other", 10_000_000),
    ],
    idleTimeoutMs: 60_000,
    clock,
  });
}

/** The chat of the host's primary agent, its first. */
async function chatOf(client: Client): Promise<string> {
  const { agents } = await client.request("agent/list", {});
  const agent = agents.find(({ primary }) => primary);
  if (agent === undefined) throw new Error("no primary agent");
  return agent.chatId;
}

/** A message to the primary agent's chat. */
async function firstMessage(client: Client, text = "Hello") {
  return nextMessage(await chatOf(client), text);
}

/** A new thread's first message, as Start a thread sends it into the primary agent's chat. */
async function threadStart(client: Client, text = "Hello") {
  const { agents } = await client.request("agent/list", {});
  const agent = agents.find(({ primary }) => primary);
  if (agent === undefined) throw new Error("no primary agent");
  return {
    submissionId: crypto.randomUUID(),
    agentId: agent.id,
    chat: agent.chatId,
    text,
  };
}

function nextMessage(threadId: string, text: string) {
  return {
    submissionId: crypto.randomUUID(),
    threadId,
    text,
  };
}

function seqs(events: ThreadEventParams[]): number[] {
  return events.map((params) => params.seq);
}

describe("runner", () => {
  test("streams a reply to completion with contiguous sequence numbers", async () => {
    const { model, nextCall } = scriptedModel();
    chmodSync(home, 0o755); // a home that others can read, as an older install might leave it
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    // Only the user may reach the runner's home, and with it the socket.
    expect(statSync(home).mode & 0o777).toBe(0o700);

    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client, "Hi there"),
    );
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const call = await nextCall();
    call.text("Hel");
    call.text("lo");
    call.finish();
    const completed = await client.turnCompleted(turnId);
    await client.event(({ seq }) => seq === completed.seq + 1); // the thread's summary follows

    const live = client.events.filter(
      (params) =>
        params.threadId === threadId && params.seq > (snapshot?.asOfSeq ?? 0),
    );
    expect(seqs(live)).toEqual(
      live.map((_, index) => (snapshot?.asOfSeq ?? 0) + index + 1),
    );
    // The deltas come between the item's start and end, each from where the text was.
    expect(
      client.wire
        .map((streamed) =>
          streamed.method === "thread/delta"
            ? `${streamed.params.offset} ${streamed.params.delta}`
            : streamed.params.event.type,
        )
        .slice(-7),
    ).toEqual([
      "item/started",
      "0 Hel",
      "3 lo",
      "thread/updated", // the context meter, after the model call
      "item/completed",
      "turn/completed",
      "thread/updated",
    ]);
    // The turn's end says how it ended; its items came in their own events.
    expect(completed.event).toMatchObject({ turn: { status: "completed" } });
    expect(completed.event).not.toHaveProperty("turn.items");
    expect(completed.event).not.toHaveProperty("turn.incomplete");
    expect((await client.endedTurn(turnId)).items).toMatchObject([
      { type: "userMessage", text: "Hi there" },
      { type: "agentMessage", text: "Hello" },
    ]);
    const { threads } = await client.request("thread/list", {
      archived: false,
    });
    expect(threads).toMatchObject([{ id: threadId, activeTurnId: null }]);
  });

  test("sends the base prompt, the agent's memory and skills and the date before the chat, and appends a new day", async () => {
    const { model, nextCall } = scriptedModel();
    const time = manualClock();
    const runner = await start(model, time);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client, "Hi"),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const first = await nextCall();
    first.text("Hallo");
    first.finish();
    await client.turnCompleted(turnId);

    time.advance(24 * 60 * 60 * 1000);
    const next = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      text: "And today?",
    });
    const second = await nextCall();
    second.finish();
    await client.turnCompleted(next.turnId);

    const [base, agentPart, environment, ...chat] = first.prompt;
    expect(base?.role).toBe("system");
    expect(agentPart).toMatchObject({
      role: "system",
      content: expect.stringContaining(
        "Memory snapshot at last context refresh:",
      ),
    });
    expect(environment).toMatchObject({
      role: "system",
      content: expect.stringContaining("Today's date: 2026-11-26, Thursday"),
    });
    expect(chat).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);
    // The next day's request starts exactly as the first did; the new date is appended.
    expect(second.prompt.slice(0, 3)).toEqual(first.prompt.slice(0, 3));
    expect(second.prompt.slice(3)).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", content: [{ type: "text", text: "Hallo" }] },
      { role: "system", content: "Today's date: 2026-11-27, Friday" },
      { role: "user", content: [{ type: "text", text: "And today?" }] },
    ]);
  });

  // The base prompt's language part is the agent's choice until the member fixes a language.
  test("the language a member fixes is their connection's: it names itself in their next turn's base prompt, an open chat's included, and the same choice leaves the prompt as it was", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const other = await Client.connect(runner.socketPath);
    /** The messages a turn's request starts with; a new agent's chat when `threadId` is absent. */
    async function turn(by: Client, threadId?: string) {
      const chat =
        threadId ??
        (await by.request("agent/create", { name: "Chat" })).agent.chatId;
      const sent = await by.request(
        "turn/start",
        nextMessage(chat, threadId === undefined ? "Hi" : "And now?"),
      );
      await by.request("thread/subscribe", {
        threadId: sent.threadId,
        afterSeq: null,
      });
      const call = await nextCall();
      call.finish();
      await by.turnCompleted(sent.turnId);
      return { threadId: sent.threadId, prompt: call.prompt };
    }
    const base = (prompt: { content: unknown }[]) => String(prompt[0]?.content);
    const part = (language: string) =>
      `\n\n## Language\n\nHelp the user in the language they chose in the app: "${language}".\n\n${prompts.computer}`;

    const auto = await turn(client);
    expect(base(auto.prompt)).toBe(
      `${prompts.base}\n\n## Language\n\nHelp the user in the language that seems most helpful to them.\n\n${prompts.computer}`,
    );

    expect(
      await client.request("runner/setLanguage", { language: "nl" }),
    ).toEqual({});
    expect(base((await turn(client)).prompt)).toBe(
      `${prompts.base}${part("Dutch")}`,
    );
    // Another member's connection keeps its own choice.
    await other.request("runner/setLanguage", { language: "fr" });
    expect(base((await turn(other)).prompt)).toBe(
      `${prompts.base}${part("French")}`,
    );
    // The open chat gets the member's language at their next turn, and keeps those bytes while
    // the choice stays the same, also when it is set again.
    const rebuilt = await turn(client, auto.threadId);
    expect(base(rebuilt.prompt)).toBe(`${prompts.base}${part("Dutch")}`);
    await client.request("runner/setLanguage", { language: "nl" });
    const again = await turn(client, auto.threadId);
    expect(again.prompt.slice(0, 2)).toEqual(rebuilt.prompt.slice(0, 2));

    await client.request("runner/setLanguage", { language: "en" });
    expect(base((await turn(client)).prompt)).toBe(
      `${prompts.base}${part("English")}`,
    );
    await client.request("runner/setLanguage", { language: null });
    expect(base((await turn(client)).prompt)).toBe(base(auto.prompt));
  });

  // A rule added to the base prompt reaches chats begun before it: a prompt file changed since a
  // chat's prefix was built rebuilds that prefix at its next turn, as another language does.
  test("a chat whose prefix was built from an older base prompt gets the current one at its next turn", async () => {
    const { model, nextCall } = scriptedModel();
    const before = await start(model);
    const first = await Client.connect(before.socketPath);
    const sent = await first.request(
      "turn/start",
      await firstMessage(first, "Hi"),
    );
    await first.request("thread/subscribe", {
      threadId: sent.threadId,
      afterSeq: null,
    });
    (await nextCall()).finish();
    await first.turnCompleted(sent.turnId);
    await first.close();
    await before.close();
    const store = new Store(
      join(home, "runner.db"),
      () => {},
      () => {},
    );
    const [, ...rest] = store.prefix(sent.threadId)?.prefix ?? [];
    store.transaction(() =>
      store.replacePrefix(sent.threadId, "scripted", {
        prefix: [{ role: "system", content: "An older base prompt." }, ...rest],
        connectors: store.prefixConnectors(sent.threadId) ?? "",
        learningRevision: 0,
      }),
    );
    store.close();

    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    await client.request("thread/subscribe", {
      threadId: sent.threadId,
      afterSeq: null,
    });
    const next = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId: sent.threadId,
      text: "And now?",
    });
    const call = await nextCall();
    expect(String(call.prompt[0]?.content)).toBe(
      `${prompts.base}\n\n## Language\n\nHelp the user in the language that seems most helpful to them.\n\n${prompts.computer}`,
    );
    call.finish();
    await client.turnCompleted(next.turnId);
  });

  test("a client catching up after seq N gets exactly the events it missed, then live ones", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const watcher = await Client.connect(runner.socketPath); // stays subscribed throughout
    const { threadId, turnId } = await watcher.request(
      "turn/start",
      await firstMessage(watcher),
    );
    await watcher.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();

    const leaving = await Client.connect(runner.socketPath);
    await leaving.request("thread/subscribe", { threadId, afterSeq: null });
    call.text("one ");
    await leaving.delta();
    const lastSeen = leaving.events.at(-1)?.seq ?? 0;
    await leaving.close();

    // What streams meanwhile: the reply's end and the reasoning that follows, which is still open.
    call.text("two");
    call.reasoning("Thinking");
    await watcher.delta(({ delta }) => delta === "Thinking");
    const returning = await Client.connect(runner.socketPath);
    expect(
      await returning.request("thread/subscribe", {
        threadId,
        afterSeq: lastSeen,
      }),
      // The replay's two events, `item/completed` and `item/started`, end at `lastSeq`.
    ).toEqual({ snapshot: null, lastSeq: lastSeen + 2 });
    call.reasoning(" more");
    call.finish();
    const completed = await watcher.turnCompleted(turnId);
    await returning.turnCompleted(turnId);
    await watcher.event(({ seq }) => seq === completed.seq + 1);
    await returning.event(({ seq }) => seq === completed.seq + 1);

    const missedAndLive = watcher.events.filter(
      (params) => params.threadId === threadId && params.seq > lastSeen,
    );
    expect(
      returning.events.filter((params) => params.threadId === threadId),
    ).toEqual(missedAndLive);
    // The replay, then the open reasoning's text so far from offset 0, then what streams live.
    const started = missedAndLive[1]?.event;
    const itemId = started?.type === "item/started" ? started.item.id : "";
    expect(
      returning.wire
        .slice(0, 4)
        .map((streamed) =>
          streamed.method === "thread/delta"
            ? streamed.params
            : streamed.params.event.type,
        ),
    ).toEqual([
      "item/completed",
      "item/started",
      { threadId, turnId, itemId, offset: 0, delta: "Thinking" },
      { threadId, turnId, itemId, offset: 8, delta: " more" },
    ]);
    // Every subscriber gets each live delta.
    expect(watcher.deltas.at(-1)).toEqual(returning.deltas.at(-1));
  });

  test("a client that missed no event but some deltas gets the text so far as one delta from offset 0", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const watcher = await Client.connect(runner.socketPath);
    const { threadId } = await watcher.request(
      "turn/start",
      await firstMessage(watcher),
    );
    await watcher.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    call.text("Hel");
    call.text("lo");
    await watcher.delta(({ delta }) => delta === "lo");
    const lastSeq = watcher.events.at(-1)?.seq ?? 0;

    const returning = await Client.connect(runner.socketPath);
    expect(
      await returning.request("thread/subscribe", {
        threadId,
        afterSeq: lastSeq,
      }),
    ).toEqual({ snapshot: null, lastSeq });
    call.text("!");
    const live = await returning.delta(({ delta }) => delta === "!");
    expect(returning.wire.map(({ method }) => method)).toEqual([
      "thread/delta",
      "thread/delta",
    ]);
    expect(returning.deltas[0]).toMatchObject({ offset: 0, delta: "Hello" });
    expect(live).toMatchObject({ offset: 5 });
    call.finish();
  });

  // A replay of a long gap stalled the runner and every chat on it (performance review, Fable 5).
  test("a client more than 2,000 events behind gets a fresh snapshot with the running reply so far, then live events", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const watcher = await Client.connect(runner.socketPath);
    // The chat's events so far, from its agent's creation.
    const opened = await watcher.request("thread/subscribe", {
      threadId: await chatOf(watcher),
      afterSeq: null,
    });
    const at = opened.snapshot?.asOfSeq ?? 0;
    const { threadId, turnId } = await watcher.request(
      "turn/start",
      await firstMessage(watcher),
    );
    const call = await nextCall();
    // thread/updated and turn/started are at + 1 and at + 2; 1,001 items, text and reasoning in
    // turn, start and end from at + 3 to at + 2003, and the last is still open.
    for (let index = 0; index <= 1000; index++)
      if (index % 2 === 0) call.text("a");
      else call.reasoning("b");
    call.text("a");
    await watcher.delta(({ offset }) => offset === 1);

    const near = await Client.connect(runner.socketPath);
    expect(
      await near.request("thread/subscribe", { threadId, afterSeq: at + 3 }),
    ).toEqual({ snapshot: null, lastSeq: at + 2003 });
    const far = await Client.connect(runner.socketPath);
    const { snapshot } = await far.request("thread/subscribe", {
      threadId,
      afterSeq: at + 2,
    });
    expect(snapshot?.asOfSeq).toBe(at + 2003);
    expect(snapshot?.turns).toMatchObject([{ id: turnId }]);
    expect(snapshot?.turns[0]?.items.length).toBe(1002);
    expect(snapshot?.turns[0]?.items.at(-1)).toMatchObject({ text: "aa" });
    call.text("b");
    expect(await far.delta()).toMatchObject({ offset: 2, delta: "b" });
    call.finish();
    await far.turnCompleted(turnId);
    expect(far.wire[0]?.method).toBe("thread/delta");
    expect(Math.min(...seqs(far.events))).toBe(at + 2004);
  });

  test("a client whose missed events pass 4 MiB gets a fresh snapshot, however few they are", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    // A control character JSON escapes as six bytes: about 6 MB in the reply's `item/completed`.
    call.text("\u0001".repeat(MAX_TEXT_LENGTH));
    call.finish();
    await client.turnCompleted(turnId);
    const completed = await client.event(
      ({ event }) => event.type === "item/completed",
    );

    const behind = await Client.connect(runner.socketPath);
    const before = await behind.request("thread/subscribe", {
      threadId,
      afterSeq: completed.seq - 1,
    });
    const after = await behind.request("thread/subscribe", {
      threadId,
      afterSeq: completed.seq,
    });
    expect(before.snapshot?.asOfSeq).toBe(client.events.at(-1)?.seq);
    expect(after).toEqual({
      snapshot: null,
      lastSeq: before.snapshot?.asOfSeq,
    });
  });

  // A snapshot of the whole history would outgrow the codec's 16 MiB line, and the client would
  // drop the connection on every open of this chat.
  test("a chat of maximal replies opens with its latest turns and pages back to the first", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    // A control character JSON escapes as six bytes: about 6 MB of a reply on the wire, more than
    // a page holds. A member's message is at most the step allowance, so the reply is.
    const text = "\u0001".repeat(MAX_TEXT_LENGTH);
    const { threadId, turnId: firstId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const answer = async () => {
      const call = await nextCall();
      call.text(text);
      call.finish();
    };
    await answer();
    await client.turnCompleted(firstId);
    const { turnId: secondId } = await client.request(
      "turn/start",
      nextMessage(threadId, "Again."),
    );
    await answer();
    await client.turnCompleted(secondId);
    const { turnId: thirdId } = await client.request(
      "turn/start",
      nextMessage(threadId, "Again."),
    );
    await answer();
    await client.turnCompleted(thirdId);

    const reader = await Client.connect(runner.socketPath);
    const { snapshot } = await reader.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const before = await reader.request("thread/turns", {
      threadId,
      before: String(snapshot?.earlier),
    });
    const oldest = await reader.request("thread/turns", {
      threadId,
      before: String(before.earlier),
    });

    expect(snapshot?.turns.map((turn) => turn.id)).toEqual([thirdId]);
    expect(before.turns.map((turn) => turn.id)).toEqual([secondId]);
    expect(oldest).toMatchObject({
      turns: [{ id: firstId, items: [{ text: "Hello" }, { text }] }],
      earlier: null,
    });
  });

  test("a client that stops reading is dropped once its unread messages pass four of the longest lines, and a reading client stays", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    // Each snapshot of this chat is about 6 MB on the wire, as in the test above.
    const text = "\u0001".repeat(MAX_TEXT_LENGTH);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    call.text(text);
    call.finish();
    await client.turnCompleted(turnId);

    // Asks for more snapshots than four of the longest lines hold, without reading, then for an
    // agent's new name, which every client hears once the runner has answered all of them.
    const [agent] = (await client.request("agent/list", {})).agents;
    const asked = Math.ceil((4 * MAX_LINE_BYTES) / (6 * MAX_TEXT_LENGTH)) + 2;
    const stalled = connect(runner.socketPath);
    await new Promise((resolve) => stalled.once("connect", resolve));
    stalled.pause();
    stalled.write(
      Array.from({ length: asked }, (_, index) =>
        encodeMessage({
          jsonrpc: "2.0",
          id: index,
          method: "thread/subscribe",
          params: { threadId, afterSeq: null },
        }),
      ).join("") +
        encodeMessage({
          jsonrpc: "2.0",
          id: asked,
          method: "agent/update",
          params: { agentId: agent?.id, name: "Barrier" },
        }),
    );
    await client.until(() =>
      client.agents.find(({ name }) => name === "Barrier"),
    );

    const splitter = new LineSplitter();
    let answered = 0;
    const outcome = await new Promise<string>((resolve) => {
      stalled.on("data", (chunk) => {
        answered += splitter.push(chunk).length;
        if (answered > asked) resolve("all answered");
      });
      stalled.on("close", () => resolve("closed"));
      stalled.on("error", () => {});
      stalled.resume();
    });
    expect(outcome).toBe("closed");
    expect(answered).toBeLessThan(asked);
    // The reading client was sent the same events and is still served.
    expect(
      await client.request("thread/list", { archived: false }),
    ).toMatchObject({
      threads: [{ id: threadId }],
    });
  });

  // The model reads a member's message whole, so a longer one is to be attached as a file.
  test("a message longer than the model's step allowance is refused, in a new thread, in the chat and in a thread with turns", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    // The model's step allowance is 100,000 characters.
    await expect(
      client.request(
        "thread/start",
        await threadStart(client, "a".repeat(100_001)),
      ),
    ).rejects.toMatchObject({ code: errorCodes.text_too_long });
    await expect(
      client.request(
        "turn/start",
        await firstMessage(client, "a".repeat(100_001)),
      ),
    ).rejects.toMatchObject({ code: errorCodes.text_too_long });
    const { snapshot: untouched } = await client.request("thread/subscribe", {
      threadId: await chatOf(client),
      afterSeq: null,
    });
    expect(untouched?.turns).toEqual([]);
    const { threadId, turnId } = await client.request(
      "thread/start",
      await threadStart(client, "a".repeat(100_000)),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    // The model reads the whole message, which is also kept as a file in the agent's computer;
    // the thread's notice follows it.
    expect(call.prompt.at(-2)).toMatchObject({
      role: "user",
      content: [
        {
          type: "text",
          text: expect.stringMatching(
            /^a{100000}\n\n\(This message is also saved as a file/,
          ),
        },
      ],
    });
    call.finish();
    await client.turnCompleted(turnId);
    await expect(
      client.request("turn/start", nextMessage(threadId, "b".repeat(100_001))),
    ).rejects.toMatchObject({ code: errorCodes.text_too_long });
  });

  test("a repeated submission returns the first outcome and creates nothing", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const first = await threadStart(client);
    const started = await client.request("thread/start", first);
    expect(await client.request("thread/start", first)).toEqual(started);
    await expect(
      client.request("thread/start", { ...first, text: "Other" }),
    ).rejects.toMatchObject({ code: errorCodes.submission_conflict });
    await client.request("thread/subscribe", {
      threadId: started.threadId,
      afterSeq: null,
    });
    (await nextCall()).finish();
    await client.turnCompleted(started.turnId);

    const followUp = {
      submissionId: crypto.randomUUID(),
      threadId: started.threadId,
      text: "More",
    };
    const accepted = await client.request("turn/start", followUp);
    // Repeated while the turn runs: the same turn, not thread_busy.
    expect(await client.request("turn/start", followUp)).toEqual(accepted);
    await expect(
      client.request("turn/start", { ...followUp, text: "Other" }),
    ).rejects.toMatchObject({
      code: errorCodes.submission_conflict,
    });
    (await nextCall()).finish();
    await client.turnCompleted(accepted.turnId);

    // One thread, whose message went to the chat once.
    const { threads } = await client.request("thread/onChat", {
      chatId: first.chat,
      after: null,
    });
    expect(threads.map(({ id }) => id)).toEqual([started.threadId]);
    const { snapshot: chat } = await client.request("thread/subscribe", {
      threadId: first.chat,
      afterSeq: null,
    });
    expect(chat?.turns).toHaveLength(1);
    const { snapshot } = await client.request("thread/subscribe", {
      threadId: started.threadId,
      afterSeq: null,
    });
    expect(snapshot?.turns.map((turn) => turn.id)).toEqual([
      started.turnId,
      accepted.turnId,
    ]);
  });

  test("Stop ends the turn interrupted by the user, keeping the partial text", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    (await nextCall()).text("Partial");
    await client.delta();

    expect(
      await client.request("turn/interrupt", { threadId, turnId }),
    ).toEqual({ outcome: "stopping", threadId, turnId });
    const completed = await client.turnCompleted(turnId);

    expect(completed.event).toMatchObject({
      turn: { status: "interrupted", reason: "user_cancelled" },
    });
    expect((await client.endedTurn(turnId)).items).toMatchObject([
      { type: "userMessage" },
      { type: "agentMessage", text: "Partial" },
    ]);
    const ended = client.events.filter(
      ({ event }) =>
        event.type === "item/completed" || event.type === "turn/completed",
    );
    expect(ended.map(({ event }) => event.type)).toEqual([
      "item/completed",
      "turn/completed",
    ]);
  });

  test("an empty Send starts a turn without a message: after a finished reply it asks to continue, after a stopped one to go on where it stopped", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    // Not while a turn runs.
    await expect(
      client.request("turn/resume", { threadId }),
    ).rejects.toMatchObject({ code: errorCodes.thread_busy });
    const first = await nextCall();
    first.text("Done.");
    first.finish();
    await client.turnCompleted(turnId);

    const going = await client.request("turn/resume", { threadId });
    expect(going.threadId).toBe(threadId);
    const call = await nextCall();
    const messages = call.prompt.filter(({ role }) => role !== "system");
    expect(messages.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(JSON.stringify(messages.at(-1))).toContain(
      JSON.stringify(prompts.continued).slice(1, -1),
    );
    call.text("Partial");
    await client.delta();
    await client.request("turn/interrupt", {
      threadId,
      turnId: going.turnId,
    });
    expect((await client.turnCompleted(going.turnId)).event).toMatchObject({
      turn: { status: "interrupted", resumed: "continued" },
    });

    const resumed = await client.request("turn/resume", { threadId });
    const after = await nextCall();
    expect(JSON.stringify(after.prompt.at(-1))).toContain(
      JSON.stringify(prompts.resume).slice(1, -1),
    );
    after.text(" and the rest.");
    after.finish();
    const completed = await client.turnCompleted(resumed.turnId);
    expect(completed.event).toMatchObject({
      turn: { status: "completed", resumed: "stopped" },
    });
    expect((await client.endedTurn(resumed.turnId)).items).toMatchObject([
      { type: "agentMessage", text: " and the rest." },
    ]);
  });

  test("a message sent while an empty Send's turn runs is answered after it, as any message sent during a reply", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const first = await nextCall();
    first.text("Partial");
    await client.delta();
    await client.request("turn/interrupt", { threadId, turnId });
    await client.turnCompleted(turnId);
    await client.request("turn/resume", { threadId });
    const late = await client.request(
      "turn/start",
      nextMessage(threadId, "And then?"),
    );
    const going = await nextCall();
    expect(JSON.stringify(going.prompt.at(-1))).toContain(
      JSON.stringify(prompts.resume).slice(1, -1),
    );
    going.text(" and done.");
    going.finish();
    const next = await nextCall();
    expect(JSON.stringify(next.prompt.at(-1))).toContain("And then?");
    expect(JSON.stringify(next.prompt)).toContain(" and done.");
    next.text("Then this.");
    next.finish();
    await client.turnCompleted(late.turnId);
  });

  test("a reply cut off at the model's output limit ends completed and marked incomplete", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    call.text("The first half");
    call.finish("length");

    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "completed",
      incomplete: { reason: "output_limit" },
      items: [
        { type: "userMessage" },
        { type: "agentMessage", text: "The first half" },
      ],
    });
  });

  test("a reply the provider's content filter stops before any text fails the turn; one with text keeps it", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    (await nextCall()).finish("content-filter");
    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "failed",
      error: { code: "provider_error" },
      items: [{ type: "userMessage" }],
    });

    const next = await client.request(
      "turn/start",
      nextMessage(threadId, "Again"),
    );
    const call = await nextCall();
    call.text("The first half");
    call.finish("content-filter");
    expect(await client.endedTurn(next.turnId)).toMatchObject({
      status: "completed",
      items: [
        { type: "userMessage" },
        { type: "agentMessage", text: "The first half" },
      ],
    });
  });

  // A turn larger than a protocol line could never be opened again (16 MiB, codec.ts).
  test("a reply past the 2,000,000 characters a turn keeps stops there, cut off, and the turn still opens", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    const call = await nextCall();
    call.text("Short.");
    call.text("é".repeat(2_000_000));
    call.finish();
    await client.until(() =>
      client.events.find(
        ({ event }) =>
          event.type === "thread/updated" && event.thread.activeTurnId === null,
      ),
    );

    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const [turn] = snapshot?.turns ?? [];
    expect(turn).toMatchObject({
      id: turnId,
      status: "completed",
      incomplete: { reason: "output_limit" },
      items: [
        { type: "userMessage" },
        { type: "agentMessage", text: "Short." },
      ],
    });
    expect(JSON.stringify(turn).length).toBeLessThanOrEqual(2_000_000);
  });

  test("a Stop that reaches the runner before the submission withdraws it, also across a restart", async () => {
    const { model } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const first = await threadStart(client);

    expect(
      await client.request("turn/interrupt", {
        submissionId: first.submissionId,
      }),
    ).toEqual({ outcome: "withdrawn" });
    await expect(client.request("thread/start", first)).rejects.toMatchObject({
      code: errorCodes.submission_withdrawn,
    });
    await client.close();
    await runner.close();

    // The send arrives late, at the next runner: the fence still holds.
    const next = await start(model);
    const late = await Client.connect(next.socketPath);
    await expect(late.request("thread/start", first)).rejects.toMatchObject({
      code: errorCodes.submission_withdrawn,
    });
    expect(
      await late.request("turn/interrupt", {
        submissionId: first.submissionId,
      }),
    ).toEqual({ outcome: "withdrawn" });
    expect(late.events).toEqual([]);
    const { snapshot } = await late.request("thread/subscribe", {
      threadId: first.chat,
      afterSeq: null,
    });
    expect(snapshot?.turns).toEqual([]);
  });

  test("a Stop by submission that arrives after the runner accepted it stops that exact turn", async () => {
    const { model } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const first = await threadStart(client);

    // Sent back to back, as by a client that has no answer to its send yet.
    const [started, stopped] = await Promise.all([
      client.request("thread/start", first),
      client.request("turn/interrupt", { submissionId: first.submissionId }),
    ]);
    expect(stopped).toEqual({ outcome: "stopping", ...started });
    await client.event(
      ({ threadId, event }) =>
        threadId === started.threadId &&
        event.type === "thread/updated" &&
        event.thread.activeTurnId === null,
    );
    const { snapshot } = await client.request("thread/subscribe", {
      threadId: started.threadId,
      afterSeq: null,
    });

    expect(snapshot?.turns).toMatchObject([
      { id: started.turnId, status: "interrupted", reason: "user_cancelled" },
    ]);
  });

  test("an agent's chosen model, and its chat's with it, is kept across a runner restart", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    (await nextCall()).finish();
    await client.event(
      ({ event }) =>
        event.type === "thread/updated" && event.thread.activeTurnId === null,
    );

    const [agent] = (await client.request("agent/list", {})).agents;
    const agentId = agent?.id ?? "";
    await client.request("agent/update", {
      agentId,
      selection: { modelId: "other" },
    });
    await expect(
      client.request("agent/update", {
        agentId,
        selection: { modelId: "missing" },
      }),
    ).rejects.toMatchObject({ code: errorCodes.model_unavailable });
    await client.close();
    await runner.close();

    const next = await start(model);
    const after = await Client.connect(next.socketPath);
    expect((await after.request("agent/list", {})).agents).toMatchObject([
      { id: agentId, modelId: "other" },
    ]);
    expect(
      (await after.request("thread/list", { archived: false })).threads,
    ).toMatchObject([{ id: threadId, modelId: "other" }]);
  });

  // The first title is the message's first line, at most 48 grapheme clusters, cut at a word in
  // its second half or else at 47, with "…".
  test.each([
    [
      "the first line, its spaces as one",
      "  Hello   there\n\nThe rest of it.",
      "Hello there",
    ],
    [
      "a long line cut at its last word that fits",
      "Please check the VAT return of Brouwer BV for the second quarter of 2026",
      "Please check the VAT return of Brouwer BV for…",
    ],
    [
      "letters with combining accents count once each",
      "é".repeat(80),
      `${"é".repeat(47)}…`,
    ],
    [
      "emoji with a skin tone and a joiner count once each",
      "👩🏽‍💻".repeat(80),
      `${"👩🏽‍💻".repeat(47)}…`,
    ],
    ["a message of only spaces", " \n ", "New chat"],
  ])("the first title: %s", async (_, text, title) => {
    const runner = await start(scriptedModel().model);
    const client = await Client.connect(runner.socketPath);
    const [agent] = (await client.request("agent/list", {})).agents;

    // Start a thread: the thread's first message is its own.
    const { threadId } = await client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId: agent?.id ?? "",
      chat: agent?.chatId ?? "",
      text,
    });

    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(snapshot?.thread.title).toBe(title);
  });

  test("a turn whose runner was killed ends process_lost on restart, without the text it had streamed", async () => {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "fixtures", "held-host.ts"), home, "reply"],
      {
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const before = await Client.connect(runnerSocketPath(home));
    const { runnerId } = await before.request("runner/status", {});
    const { threadId, turnId } = await before.request(
      "turn/start",
      await firstMessage(before),
    );
    await before.request("thread/subscribe", { threadId, afterSeq: null });
    child.stdin.write("reply\n");
    await before.delta();
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));

    const runner = await start(scriptedModel().model);
    const after = await Client.connect(runner.socketPath);
    expect(await after.request("runner/status", {})).toMatchObject({
      runnerId,
    });
    const { snapshot } = await after.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });

    expect(snapshot?.thread.activeTurnId).toBeNull();
    expect(snapshot?.turns).toMatchObject([
      {
        id: turnId,
        status: "interrupted",
        reason: "process_lost",
        // Streamed text is never stored, so a crash loses it.
        items: [{ type: "userMessage" }, { type: "agentMessage", text: "" }],
      },
    ]);
    const log = await Client.connect(runner.socketPath);
    await log.request("thread/subscribe", { threadId, afterSeq: 0 });
    const replayed = await log.event(({ seq }) => seq === snapshot?.asOfSeq);
    expect(
      seqs(log.events.filter((params) => params.threadId === threadId)),
    ).toEqual(Array.from({ length: replayed.seq }, (_, index) => index + 1));
  });

  test("closing a runner mid-turn ends the turn as a lost process's, keeping its text, before the database closes", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    (await nextCall()).text("Partial");
    await client.delta();
    const logged = vi.spyOn(console, "error");
    await runner.close();
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();

    const again = await start(scriptedModel().model);
    const after = await Client.connect(again.socketPath);
    const { snapshot } = await after.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(snapshot?.turns).toMatchObject([
      {
        id: turnId,
        status: "interrupted",
        reason: "process_lost",
        items: [
          { type: "userMessage" },
          { type: "agentMessage", text: "Partial" },
        ],
      },
    ]);
  });

  test("a drain lets a running turn finish, and stops one still running when it ends", async () => {
    const time = manualClock();
    const { model, nextCall } = scriptedModel();
    const runner = await start(model, time);
    const client = await Client.connect(runner.socketPath);
    const finishing = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    const call = await nextCall();
    call.text("Partial");
    const closing = runner.close(45_000);
    await vi.waitFor(() => expect(time.pending()).toContain(45_000));
    call.text(" and the rest");
    call.finish();
    await closing;

    const again = await start(model, time);
    const other = await Client.connect(again.socketPath);
    const cut = await other.request("turn/start", await firstMessage(other));
    (await nextCall()).text("Partial");
    const stopping = again.close(45_000);
    await vi.waitFor(() => expect(time.pending()).toContain(45_000));
    time.advance(45_000);
    await stopping;

    const last = await start(scriptedModel().model);
    const after = await Client.connect(last.socketPath);
    const { snapshot } = await after.request("thread/subscribe", {
      threadId: cut.threadId,
      afterSeq: null,
    });
    expect(snapshot?.turns).toMatchObject([
      {
        id: finishing.turnId,
        status: "completed",
        items: [
          { type: "userMessage" },
          { type: "agentMessage", text: "Partial and the rest" },
        ],
      },
      {
        id: cut.turnId,
        status: "interrupted",
        reason: "process_lost",
        items: [
          { type: "userMessage" },
          { type: "agentMessage", text: "Partial" },
        ],
      },
    ]);
  });

  test("stops 60 seconds after the last client leaves, but never while a turn runs", async () => {
    const { model, nextCall } = scriptedModel();
    const time = manualClock();
    const runner = await start(model, time);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    const call = await nextCall();
    await client.close();

    time.advance(60_000); // no client, but the turn runs: the runner stays
    const back = await Client.connect(runner.socketPath);
    await back.request("thread/subscribe", { threadId, afterSeq: null });
    call.finish();
    await back.turnCompleted(turnId);
    await back.close();

    time.advance(59_999); // no client, no turn: not yet
    await (await Client.connect(runner.socketPath)).close();
    time.advance(60_000);
    await runner.closed;
    await expect(Client.connect(runner.socketPath)).rejects.toThrow();
  });

  // The provider's text can echo a key or the chat, and the runner's log is a plain file.
  test("a provider that refuses the key fails the turn with a safe message and logs none of its text", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const echo = "Incorrect API key provided: sk-echoed-1234";
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw new APICallError({
          message: echo,
          url: "http://127.0.0.1:8317/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 401,
          responseBody: JSON.stringify({ error: { message: echo } }),
        });
      },
    });
    const runner = await start(model);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    // Every client hears thread/updated, so this works whether or not the turn ended before a subscribe.
    await client.event(
      ({ event }) =>
        event.type === "thread/updated" && event.thread.activeTurnId === null,
    );
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });

    expect(snapshot?.turns).toMatchObject([
      {
        id: turnId,
        status: "failed",
        error: {
          code: "provider_auth_failed",
          message: "The model provider did not accept the key.",
        },
        items: [{ type: "userMessage" }],
      },
    ]);
    expect(logged.mock.calls).toEqual([
      [
        "model call failed: AI_APICallError, HTTP status 401, provider_auth_failed",
      ],
    ]);

    logged.mockRestore();
  });
});

// Each model names its provider, and the member switches models on and off for the app's pickers,
// kept in the runner's store.
// From the first release an app and its host update apart: the host serves an app down to the
// oldest protocol version it still speaks, newer ones included, and down to its minimum app
// release, which a release raises after a security fix; it refuses an older app with the code
// the app turns into "update the app".
test("runner/status refuses an app below the host's protocol window or minimum app release, and answers the rest", async () => {
  const configured = config.minAppVersion;
  config.minAppVersion = "2027.2.1"; // as a release raises it
  onTestFinished(() => {
    config.minAppVersion = configured;
  });
  const runner = await runners.launch(configuredModels({}));
  const client = await Client.connect(runner.socketPath);
  const status = (appVersion: string, protocolVersion = PROTOCOL_VERSION) =>
    client.request("runner/status", { appVersion, protocolVersion }).then(
      () => "answered",
      (error: { code: number }) => error.code,
    );

  expect({
    // The released app reads an unread flag and has no item for a routine's shared thread.
    separateRunThreads: await status("2027.2.1", 52),
    manualKnowledgeEdits: await status("2027.2.1", 56),
    belowWindow: await status("2027.2.1", MIN_PROTOCOL_VERSION - 1),
    newerProtocol: await status("2027.2.1", PROTOCOL_VERSION + 1),
    belowMinimum: await status("2027.1.9"),
    atMinimum: await status("2027.2.1"),
    aboveMinimum: await status("2027.10.1"), // by number, not by text
    checkout: await status("0.0.0"), // no release, so no minimum
  }).toEqual({
    separateRunThreads: errorCodes.app_outdated,
    manualKnowledgeEdits: errorCodes.app_outdated,
    belowWindow: errorCodes.app_outdated,
    newerProtocol: "answered",
    belowMinimum: errorCodes.app_outdated,
    atMinimum: "answered",
    aboveMinimum: "answered",
    checkout: "answered",
  });
});

test("model/list names each model's provider, window and available efforts, and model/setShown switches models on and off for every connection and across a restart", async () => {
  const models: ConfiguredModel[] = [
    testModel("own", "Own", 400_000),
    {
      ...testModel("aggregated", "Aggregated", 400_000),
      publishedWindow: 500_000,
      efforts: ["none", "high"],
      provider: { id: "openrouter", name: "OpenRouter" },
      readsImages: false,
      retiresOn: "2027-01-12",
      startsHidden: true,
    },
  ];
  const launch = () => runners.launch(scriptedModel().model, { models });
  const runner = await launch();
  const client = await Client.connect(runner.socketPath);
  const other = await Client.connect(runner.socketPath);
  const listed = (await client.request("model/list", {})).models;
  expect(
    listed.map(
      ({
        id,
        contextWindow,
        provider,
        efforts,
        readsImages,
        retiresOn,
        shown,
        forAgents,
      }) => ({
        id,
        contextWindow,
        provider,
        efforts,
        readsImages,
        retiresOn,
        shown,
        forAgents,
      }),
    ),
  ).toEqual([
    {
      id: "own",
      contextWindow: 400_000,
      provider: { id: "test", name: "Test" },
      efforts: undefined,
      readsImages: true,
      retiresOn: null,
      shown: true,
      forAgents: true,
    },
    {
      id: "aggregated",
      // The window as its maker publishes it, where the route takes less.
      contextWindow: 500_000,
      provider: { id: "openrouter", name: "OpenRouter" },
      efforts: ["none", "high"],
      readsImages: false,
      retiresOn: "2027-01-12",
      shown: false,
      forAgents: true,
    },
  ]);
  // The limit stays the route's: both have the same 400,000-token route and output cap.
  expect(listed[1]?.contextLimit).toBe(listed[0]?.contextLimit);
  expect(listed[0]?.contextLimit).toBeLessThan(400_000);

  const { models: changed } = await client.request("model/setShown", {
    modelIds: ["aggregated", "own"],
    shown: true,
  });
  expect(changed.map(({ id, shown }) => [id, shown])).toEqual([
    ["own", true],
    ["aggregated", true],
  ]);
  expect(await other.until(() => other.models[0])).toEqual(changed);
  await client.request("model/setShown", { modelIds: ["own"], shown: false });
  await expect(
    client.request("model/setShown", { modelIds: ["gone"], shown: true }),
  ).rejects.toMatchObject({ code: errorCodes.model_unavailable });
  await client.close();
  await other.close();
  await runner.close();

  const again = await launch();
  const after = await Client.connect(again.socketPath);
  expect(
    (await after.request("model/list", {})).models.map(({ id, shown }) => [
      id,
      shown,
    ]),
  ).toEqual([
    ["own", false],
    ["aggregated", true],
  ]);
});

// An agent is given only a model switched on for the pickers that can run an agent, also
// when the request was held through a reconnect; it keeps its own model when that is switched off.
test("agent/create, also with the default, and agent/update refuse a model switched off or unable to run an agent, an agent keeps its own, and an archived agent's model stays", async () => {
  const { client, agentId } = await runners.startHost(scriptedModel().model, {
    models: [
      testModel("own", "Own", 400_000),
      testModel("other", "Other", 400_000),
      { ...testModel("toolless", "Toolless", 400_000), forAgents: false },
    ],
  });
  await client.request("model/setShown", { modelIds: ["other"], shown: false });
  for (const modelId of ["other", "toolless"]) {
    await expect(
      client.request("agent/update", { agentId, selection: { modelId } }),
    ).rejects.toMatchObject({ code: errorCodes.model_unavailable });
    await expect(
      client.request("agent/create", { name: "New", selection: { modelId } }),
    ).rejects.toMatchObject({ code: errorCodes.model_unavailable });
  }
  await client.request("model/setShown", { modelIds: ["own"], shown: false });
  const { agent } = await client.request("agent/update", {
    agentId,
    selection: { modelId: "own" },
    name: "Renamed",
  });
  expect([agent.modelId, agent.name]).toEqual(["own", "Renamed"]);
  // A new agent takes the default, "own", which is off now; an archived agent keeps its model.
  await expect(
    client.request("agent/create", { name: "New" }),
  ).rejects.toMatchObject({ code: errorCodes.model_unavailable });
  await client.request("model/setShown", { modelIds: ["other"], shown: true });
  const { agent: other } = await client.request("agent/create", {
    name: "Other",
    selection: { modelId: "other" },
  });
  await client.request("agent/update", { agentId: other.id, archived: true });
  await client.request("model/setShown", { modelIds: ["own"], shown: true });
  await expect(
    client.request("agent/update", {
      agentId: other.id,
      selection: { modelId: "own" },
    }),
  ).rejects.toMatchObject({ code: errorCodes.thread_archived });
});

// An outsider's host starts with whatever keys they have: with none it listens and offers no
// model, and its first agent comes with the first start that has a model; a restart without keys
// keeps the agents and refuses a new one for having no model, not for a model switched off.
test("a host with no model key listens without an agent, makes its first at a start with a key, and refuses a new agent after a restart without keys", async () => {
  const noKey = await runners.launch(configuredModels({}));
  const client = await Client.connect(noKey.socketPath);
  expect((await client.request("runner/status", {})).modelReady).toBe(false);
  expect(await client.request("model/list", {})).toMatchObject({
    models: [],
    defaultModelId: null,
  });
  expect((await client.request("agent/list", {})).agents).toEqual([]);
  await expect(
    client.request("agent/create", { name: "New" }),
  ).rejects.toMatchObject({ code: errorCodes.model_unavailable });
  await client.close();
  await noKey.close();

  const keyed = await runners.launch(configuredModels({ OPENAI_API_KEY: "k" }));
  const again = await Client.connect(keyed.socketPath);
  expect((await again.request("agent/list", {})).agents).toMatchObject([
    { name: "Assistant", modelId: "gpt-6-luna@openai", primary: true },
  ]);
  await again.close();
  await keyed.close();

  const keyless = await runners.launch(configuredModels({}));
  const after = await Client.connect(keyless.socketPath);
  expect((await after.request("agent/list", {})).agents).toMatchObject([
    { name: "Assistant" },
  ]);
  await expect(
    after.request("agent/create", { name: "New" }),
  ).rejects.toMatchObject({
    code: errorCodes.model_unavailable,
    message: expect.stringContaining("No AI model is available"),
  });
});

// An installed host starts with no key and gets its first from the owner in the app: every
// window then offers the route's models at once, the host makes its first agent as a start with a
// key would, the key stays in the vault alone and across a restart, and removing it takes the
// models away.
test("a key saved in the app offers its route's models to every connection, makes the first agent, is kept only in the vault, and its removal takes the models away", async () => {
  const key = "sk-saved-in-the-app";
  const provider = await startModelServer();
  const launch = () =>
    runners.launch((savedKey) =>
      configuredModels({ YOURTERMS_MODEL_BASE_URL: provider.url }, savedKey),
    );
  const first = await launch();
  const owner = await Client.connect(first.socketPath);
  const other = await Client.connect(first.socketPath);
  expect((await owner.request("model/list", {})).providers).toEqual(
    ["openrouter", "anthropic", "openai", "google", "mistral"].map((id) =>
      expect.objectContaining({ id, key: null, environmentKey: false }),
    ),
  );
  await expect(
    owner.request("provider/setKey", { providerId: "proxy", key }),
  ).rejects.toMatchObject({ code: errorCodes.invalid_params });

  await owner.request("provider/setKey", { providerId: "openai", key });
  // The provider was asked about exactly the key sent, before it was saved.
  expect(provider.listKeys).toEqual([key]);
  expect(other.modelLists).toMatchObject([
    {
      modelReady: true,
      defaultModelId: "gpt-6-luna@openai",
      providers: expect.arrayContaining([
        { id: "openai", name: "OpenAI", key: "saved", environmentKey: false },
      ]),
    },
  ]);
  expect(other.modelLists[0]?.models.length).toBeGreaterThan(0);
  expect((await owner.request("agent/list", {})).agents).toMatchObject([
    { name: "Assistant", modelId: "gpt-6-luna@openai", primary: true },
  ]);
  // Nothing the host keeps in plain text or sent either client holds the key.
  const kept = readdirSync(home)
    .filter((name) => name.includes(".db"))
    .map((name) => readFileSync(join(home, name), "latin1"));
  expect(
    [...kept, ...owner.received, ...other.received].filter((text) =>
      text.includes(key),
    ),
  ).toEqual([]);
  await owner.close();
  await other.close();
  await first.close();

  const again = await launch();
  const client = await Client.connect(again.socketPath);
  expect((await client.request("runner/status", {})).modelReady).toBe(true);
  await client.request("provider/setKey", { providerId: "openai", key: null });
  expect((await client.request("runner/status", {})).modelReady).toBe(false);
  expect(await client.request("model/list", {})).toMatchObject({
    models: [],
    defaultModelId: null,
  });
  await provider.close();
});

// A key is saved only once its provider accepted it: one it refuses, or one it could not be asked
// about, leaves the provider without a key and tells why.
async function refusedSave(url: string, code: number) {
  const runner = await runners.launch((savedKey) =>
    configuredModels({ YOURTERMS_MODEL_BASE_URL: url }, savedKey),
  );
  const client = await Client.connect(runner.socketPath);
  await expect(
    client.request("provider/setKey", { providerId: "openai", key: "k" }),
  ).rejects.toMatchObject({ code });
  expect((await client.request("model/list", {})).providers).toContainEqual(
    expect.objectContaining({ id: "openai", key: null }),
  );
  expect(client.modelLists).toEqual([]);
}

test("a key its provider refuses is not saved", async () => {
  const provider = await startModelServer();
  provider.refuseKeys = true;
  await refusedSave(provider.url, errorCodes.key_refused);
  expect(provider.listKeys).toEqual(["k"]);
  await provider.close();
});

test("a key its provider cannot be asked about is not saved", async () => {
  // A loopback port that was just listened on and closed, so the connection is refused.
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const { port } = closed.address() as AddressInfo;
  closed.close();
  await once(closed, "close");
  await refusedSave(`http://127.0.0.1:${port}/v1`, errorCodes.key_unchecked);
});

// A replacement waits on its provider's check; a removal sent after it must not be undone by it.
test("key changes apply in the order they were sent, the provider's check included", async () => {
  const provider = await startModelServer();
  const runner = await runners.launch((savedKey) =>
    configuredModels({ YOURTERMS_MODEL_BASE_URL: provider.url }, savedKey),
  );
  const client = await Client.connect(runner.socketPath);
  await Promise.all([
    client.request("provider/setKey", { providerId: "openai", key: "k" }),
    client.request("provider/setKey", { providerId: "openai", key: null }),
  ]);
  expect((await client.request("model/list", {})).providers).toContainEqual(
    expect.objectContaining({ id: "openai", key: null }),
  );
  await provider.close();
});

// A save that went through stays one: when the first agent's computer cannot be made, the key is
// kept and its models offered, and the failure is logged as a start's is.
test("a key saved while the first agent's computer cannot be made is still saved, and the failure is logged", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const provider = await startModelServer();
  const runner = await runners.launch(
    (savedKey) =>
      configuredModels({ YOURTERMS_MODEL_BASE_URL: provider.url }, savedKey),
    {
      computers: {
        ...localComputers(join(home, "computers")),
        forAgent: () => Promise.reject(new Error("no computer")),
      },
    },
  );
  const client = await Client.connect(runner.socketPath);
  await client.request("provider/setKey", { providerId: "openai", key: "k" });
  expect((await client.request("model/list", {})).providers).toContainEqual(
    expect.objectContaining({ id: "openai", key: "saved" }),
  );
  expect((await client.request("agent/list", {})).agents).toEqual([]);
  expect(String(logged.mock.calls.at(-1)?.[0])).toContain(
    "could not create the first agent's computer",
  );
  logged.mockRestore();
  await provider.close();
});

// The default can be a route's model that starts switched off, as OpenRouter's do: an agent made
// without a model then takes the first model switched on that can run one, whichever keys are set.
test("a new agent without a model takes the first model switched on that can run an agent when the default is off", async () => {
  const both = await runners.launch(
    configuredModels({ OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "k" }),
  );
  const client = await Client.connect(both.socketPath);
  expect((await client.request("agent/list", {})).agents).toMatchObject([
    { modelId: "gpt-6-luna@openai" },
  ]);
  const { agent } = await client.request("agent/create", { name: "Second" });
  expect(agent.modelId).toBe("gpt-6-luna@openai");
});

// OpenRouter's models all start switched off, so the host makes no first agent on one, which would
// send the first message through a model `agent/create` refuses.
test("on OpenRouter alone, the host makes no first agent, and a new agent takes the model the member switched on", async () => {
  const router = await runners.launch(
    configuredModels({ OPENROUTER_API_KEY: "k" }),
  );
  const client = await Client.connect(router.socketPath);
  expect((await client.request("agent/list", {})).agents).toEqual([]);
  await expect(
    client.request("agent/create", { name: "None on" }),
  ).rejects.toMatchObject({
    code: errorCodes.model_unavailable,
    message: "That model is turned off on the Models page.",
  });
  await client.request("model/setShown", {
    modelIds: ["anthropic/claude-sonnet-5.5"],
    shown: true,
  });
  const { agent } = await client.request("agent/create", { name: "First" });
  expect(agent).toMatchObject({
    modelId: "anthropic/claude-sonnet-5.5",
    primary: true,
  });
});

// A model call has a time limit and retries, as Claude Code's.
describe("model calls", () => {
  const failure = (statusCode: number, responseBody?: string) =>
    new APICallError({
      message: "Failed",
      url: "http://127.0.0.1:8317/v1/chat/completions",
      requestBodyValues: {},
      statusCode,
      ...(responseBody !== undefined && { responseBody }),
    });

  /** A runner on a clock the test moves, with a chat whose first turn has started. */
  async function chat() {
    const time = manualClock();
    const { model, nextCall } = scriptedModel();
    const runner = await start(model, time);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    /** Moves the clock by `ms` once a timer for it is set. */
    const after = async (ms: number) => {
      await vi.waitFor(() => expect(time.pending()).toContain(ms));
      time.advance(ms);
    };
    return { runner, client, nextCall, threadId, turnId, after };
  }

  test("a transient failure is asked again after waits that double, and the turn goes on", async () => {
    const { client, nextCall, turnId, after } = await chat();
    (await nextCall()).refuse(failure(503));
    await after(500);
    (await nextCall()).refuse(failure(429));
    await after(1_000);
    const third = await nextCall();
    third.text("Hello.");
    third.finish();
    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "completed",
      items: [{ type: "userMessage" }, { type: "agentMessage" }],
    });
  });

  test("after 10 retries, at most 32 seconds apart, the turn fails with the provider's error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, nextCall, turnId, after } = await chat();
    for (const wait of [500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000]) {
      (await nextCall()).refuse(failure(429));
      await after(wait);
    }
    for (const _ of Array(3)) {
      (await nextCall()).refuse(failure(429));
      await after(32_000);
    }
    (await nextCall()).refuse(failure(429));
    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "failed",
      error: { code: "provider_rate_limited" },
    });
    logged.mockRestore();
  });

  // An exhausted credit balance showed as "returned an error" (Anthropic's 402) or was asked
  // again 10 times and shown as rate limiting (OpenAI's 429 credit_balance_exhausted); no wait cures
  // it, so it fails at once and names its cause and fix.
  test.each([
    { name: "a 402", refusal: () => failure(402) },
    {
      name: "a 429 for an exhausted balance",
      refusal: () =>
        failure(
          429,
          '{"error":{"code":"credit_balance_exhausted","message":"No credit"}}',
        ),
    },
    {
      name: "a 429 for a quota spelled with an escape",
      refusal: () =>
        failure(
          429,
          '{"error":{"code":"insufficient\\u005fquota","message":"Quota"}}',
        ),
    },
  ])("$name fails the turn at once as out of credit", async ({ refusal }) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, nextCall, turnId } = await chat();
    (await nextCall()).refuse(refusal());
    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "failed",
      error: {
        code: "provider_out_of_credit",
        message:
          "The model provider's account is out of credit. Add credit there, then try again.",
      },
    });
    logged.mockRestore();
  });

  // Google's 400 to a call with a wrong key, as it answered on 19 Dec 2026, carries only
  // INVALID_ARGUMENT, which every invalid argument shares, and words about a key decide nothing, so
  // it stays a provider error; `checkKey` refuses that key before it is saved.
  test("Google's 400 for a wrong key on a call fails the turn as a provider error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, nextCall, turnId } = await chat();
    (await nextCall()).refuse(
      failure(
        400,
        '[{ "error": { "code": 400, "message": "Please pass a valid API key", "status": "INVALID_ARGUMENT" } } ]',
      ),
    );
    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "failed",
      error: { code: "provider_error" },
    });
    logged.mockRestore();
  });

  // A rate limit whose body names a quota code outside its own error, or only in words, is a rate
  // limit: it is asked again and the turn goes on.
  test.each([
    '{"error":{"code":"rate_limit_exceeded","message":"Slow down"},"metadata":{"code":"insufficient_quota"}}',
    '{"error":{"code":"rate_limit_exceeded","message":"insufficient_quota, slow down"}}',
  ])(
    "a 429 whose own error code is a rate limit is asked again: %s",
    async (body) => {
      const { client, nextCall, turnId, after } = await chat();
      (await nextCall()).refuse(failure(429, body));
      await after(500);
      const second = await nextCall();
      second.text("Hello.");
      second.finish();
      expect(await client.endedTurn(turnId)).toMatchObject({
        status: "completed",
      });
    },
  );

  test("a call that sends nothing for 5 minutes is asked again once; a second stall fails the turn with a clear error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, nextCall, threadId, turnId, after } = await chat();
    await nextCall();
    await after(300_000);
    await after(500);
    (await nextCall()).finish();
    expect((await client.endedTurn(turnId)).status).toBe("completed");

    const next = await client.request(
      "turn/start",
      nextMessage(threadId, "Again"),
    );
    await nextCall();
    await after(300_000);
    await after(500);
    await nextCall();
    await after(300_000);
    expect(await client.endedTurn(next.turnId)).toMatchObject({
      status: "failed",
      error: {
        code: "provider_unreachable",
        message: "The model provider stopped responding.",
      },
    });
    expect(logged).toHaveBeenCalledWith(
      "model call failed: Stalled, HTTP status none, provider_unreachable",
    );
    logged.mockRestore();
  });

  test("an empty text block is no output: a stall after it is asked again", async () => {
    const { client, nextCall, turnId, after } = await chat();
    const first = await nextCall();
    first.text("");
    // The runner reads the empty block before the clock moves.
    await vi.waitFor(() => expect(first.unread()).toBe(0));
    await after(300_000);
    await after(500);
    const second = await nextCall();
    second.text("Hello.");
    second.finish();
    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "completed",
      items: [
        { type: "userMessage" },
        { type: "agentMessage", text: "Hello." },
      ],
    });
  });

  test("the time limit ends at the answer's finish, also when the stream stays open after it", async () => {
    const time = manualClock();
    const { model, nextCall } = scriptedModel();
    const runner = await start(model, time);
    const client = await Client.connect(runner.socketPath);
    const { threadId, turnId } = await client.request(
      "turn/start",
      await firstMessage(client),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    call.text("Hello.");
    call.finish("stop", undefined, { open: true });
    await vi.waitFor(() => expect(time.pending()).not.toContain(300_000));
    time.advance(300_000);
    call.close();
    expect((await client.endedTurn(turnId)).status).toBe("completed");
  });

  test("an error part that is retried aborts its attempt before the wait", async () => {
    const { client, nextCall, turnId, after } = await chat();
    const first = await nextCall();
    first.errorPart(failure(503));
    await vi.waitFor(() => expect(first.aborted()).toBe(true));
    await after(500);
    (await nextCall()).finish();
    expect((await client.endedTurn(turnId)).status).toBe("completed");
  });

  test("the wait the provider asks for is taken in seconds or as a date", async () => {
    const { client, nextCall, turnId, after } = await chat();
    const asking = (after: string) =>
      new APICallError({
        message: "Slow down",
        url: "http://127.0.0.1:8317/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: { "retry-after": after },
      });
    (await nextCall()).refuse(asking("3"));
    await after(3_000);
    (await nextCall()).refuse(
      asking(new Date(NOW + 3_000 + 20_000).toUTCString()),
    );
    await after(20_000);
    (await nextCall()).finish();
    expect((await client.endedTurn(turnId)).status).toBe("completed");
  });

  test("an answer that stops streaming for 5 minutes fails the turn, keeping what streamed", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, nextCall, turnId, after } = await chat();
    (await nextCall()).text("Part");
    await client.delta();
    await after(300_000);
    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "failed",
      error: { code: "provider_unreachable" },
      items: [{ type: "userMessage" }, { type: "agentMessage", text: "Part" }],
    });
    logged.mockRestore();
  });
});

describe("host", () => {
  /** A host on `computers`, the tests' plain-process computers unless given. */
  function startHost(
    model: MockLanguageModelV4,
    clock = manualClock(),
    computers: Computers = localComputers(join(home, "computers")),
  ) {
    return runners.launch(model, {
      models: [testModel("scripted", "Scripted", 10_000_000)],
      clock,
      computers,
    });
  }

  /** A message starting a thread of the agent, which runs on the agent's model. */
  function agentMessage(agentId: string, text: string) {
    return { submissionId: crypto.randomUUID(), agentId, text };
  }

  /**
   * Plain-process computers whose command `held` prints "started" and, once its call is stopped,
   * prints "late" before it returns, as a command that takes a moment to die does; and whose
   * removal of an agent's computer waits for `release`.
   */
  function heldComputers() {
    const local = localComputers(join(home, "computers"));
    const removing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const computers: Computers = {
      forAgent: async (agentId) => {
        const inner = await local.forAgent(agentId);
        const stopped = Promise.withResolvers<void>();
        return {
          ...inner,
          run: (command, options) => {
            if (command !== "held") return inner.run(command, options);
            options.onOutput("started\n");
            return {
              started: Promise.resolve(),
              ended: stopped.promise.then(() => {
                options.onOutput("late\n");
                options.keepLog();
                return {
                  type: "exited",
                  exitCode: null,
                  bytes: 13,
                  overflow: false,
                  limit: false,
                  stopped: true,
                  logFailed: false,
                };
              }),
              release: () => {},
            };
          },
          stopTask: async () => {
            // Stop answers before the last output and the command's end arrive.
            setImmediate(stopped.resolve);
            return true;
          },
        };
      },
      remove: async (agentId) => {
        removing.resolve();
        await release.promise;
        await local.remove(agentId);
      },
    };
    return { computers, removing: removing.promise, release: release.resolve };
  }

  /** A turn of the first agent whose shell call `held` runs, with the client that sent it. */
  async function heldTurn(
    nextCall: ReturnType<typeof scriptedModel>["nextCall"],
    runner: Runner,
  ) {
    const client = await Client.connect(runner.socketPath);
    const [agent] = (await client.request("agent/list", {})).agents;
    const { threadId, turnId } = await client.request(
      "turn/start",
      nextMessage(agent?.chatId ?? "", "Hold on"),
    );
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    call.toolCall("shell", { command: "held", description: "Hold" });
    call.finish("tool-calls");
    await client.delta(({ delta }) => delta === "started\n");
    return { client, threadId, turnId };
  }

  /** What the thread's events say of its shell call: each of its completions and what follows the turn's end. */
  function callEnds(events: ThreadEventParams[]) {
    const types = events.map(({ event }) =>
      event.type === "item/completed" && event.item.type === "toolCall"
        ? `call ${event.item.status} ${JSON.stringify(event.item.output)}`
        : event.type,
    );
    return types.filter(
      (type) => type.startsWith("call") || type === "turn/completed",
    );
  }

  // A stopped command's output once came after its turn had ended, and the call completed twice.
  test("Stop waits for a running tool to end, so its call completes once, with what it printed while it stopped, before the turn ends", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(
      model,
      manualClock(),
      heldComputers().computers,
    );
    const { client, threadId, turnId } = await heldTurn(nextCall, runner);

    await client.request("turn/interrupt", { threadId, turnId });
    await client.turnCompleted(turnId);
    expect(callEnds(client.events)).toEqual([
      'call cancelled "started\\nlate\\n"',
      "turn/completed",
    ]);
  });

  // No member stopped the call, so the model is not told one did.
  test("closing the host while a tool runs ends its call once, interrupted, before the database closes, and the model hears the call ended without a result", async () => {
    const logged = vi.spyOn(console, "error");
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(
      model,
      manualClock(),
      heldComputers().computers,
    );
    const { threadId } = await heldTurn(nextCall, runner);
    await runner.close();
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();

    const next = scriptedModel();
    const again = await startHost(next.model);
    const log = await Client.connect(again.socketPath);
    await log.request("thread/subscribe", { threadId, afterSeq: 0 });
    await log.until(() =>
      log.events.find(({ event }) => event.type === "turn/completed"),
    );
    expect(callEnds(log.events)).toEqual([
      'call interrupted "started\\nlate\\n"',
      "turn/completed",
    ]);
    await log.request("turn/start", nextMessage(threadId, "Go on."));
    const call = await next.nextCall();
    expect(JSON.stringify(call.prompt)).toContain(NO_TOOL_RESULT);
    expect(JSON.stringify(call.prompt)).not.toContain(
      "The user stopped this call.",
    );
    call.finish();
  });

  // A deletion's computer could go while its database record stayed, written after the close.
  test("closing the host waits for an agent's deletion it accepted, which then completes", async () => {
    const logged = vi.spyOn(console, "error");
    const held = heldComputers();
    const runner = await startHost(
      scriptedModel().model,
      manualClock(),
      held.computers,
    );
    const client = await Client.connect(runner.socketPath);
    const { agent } = await client.request("agent/create", { name: "Leaving" });
    void client.request("agent/delete", { agentId: agent.id }).catch(() => {});
    await held.removing;

    let closed = false;
    const closing = runner.close().then(() => {
      closed = true;
    });
    // It takes no connection any more, and still waits for the deletion.
    await expect(Client.connect(runner.socketPath)).rejects.toThrow();
    expect(closed).toBe(false);
    held.release();
    await closing;
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();

    const again = await startHost(scriptedModel().model);
    const after = await Client.connect(again.socketPath);
    const { agents } = await after.request("agent/list", {});
    expect(agents.map(({ id }) => id)).not.toContain(agent.id);
  });

  // A drain once started its minute only after the accepted requests had ended, past the service's
  // stop timeout, and a close without a drain meanwhile left the minute to run.
  test("a drain's time counts from the close, also while an accepted request runs, and a close without one ends it", async () => {
    const time = manualClock();
    const held = heldComputers();
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model, time, held.computers);
    const client = await Client.connect(runner.socketPath);
    const [primary] = (await client.request("agent/list", {})).agents;
    const { threadId, turnId } = await client.request(
      "turn/start",
      nextMessage(primary?.chatId ?? "", "Hello"),
    );
    (await nextCall()).text("Partial");
    const { agent } = await client.request("agent/create", { name: "Leaving" });
    void client.request("agent/delete", { agentId: agent.id }).catch(() => {});
    await held.removing;

    const closing = runner.close(45_000);
    expect(time.pending()).toContain(45_000);
    void runner.close();
    expect(time.pending()).not.toContain(45_000);
    held.release();
    await closing;

    const again = await startHost(scriptedModel().model);
    const after = await Client.connect(again.socketPath);
    const { snapshot } = await after.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(snapshot?.turns.at(-1)).toMatchObject({
      id: turnId,
      status: "interrupted",
      reason: "process_lost",
      items: [
        { type: "userMessage" },
        { type: "agentMessage", text: "Partial" },
      ],
    });
  });

  // A drain once waited past its minute for an accepted deletion, into the service's stop timeout.
  test("a drain bounds an accepted request too: at its end the host closes without waiting for it", async () => {
    const time = manualClock();
    const held = heldComputers();
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model, time, held.computers);
    const client = await Client.connect(runner.socketPath);
    const [primary] = (await client.request("agent/list", {})).agents;
    const { threadId, turnId } = await client.request(
      "turn/start",
      nextMessage(primary?.chatId ?? "", "Hello"),
    );
    (await nextCall()).text("Partial");
    const { agent } = await client.request("agent/create", { name: "Leaving" });
    void client.request("agent/delete", { agentId: agent.id }).catch(() => {});
    await held.removing;

    const closing = runner.close(45_000);
    time.advance(45_000);
    await closing;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    held.release();

    const again = await startHost(scriptedModel().model);
    const after = await Client.connect(again.socketPath);
    const { snapshot } = await after.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(snapshot?.turns.at(-1)).toMatchObject({
      id: turnId,
      status: "interrupted",
      reason: "process_lost",
      items: [
        { type: "userMessage" },
        { type: "agentMessage", text: "Partial" },
      ],
    });
    // The deletion it cut off left the agent, for the member to delete again.
    const { agents } = await after.request("agent/list", {});
    expect(agents.map(({ id }) => id)).toContain(agent.id);
    logged.mockRestore();
  });

  // Running work once went on while a close without a drain waited for an accepted request.
  test("a close without a drain stops running work before it waits for an accepted request", async () => {
    const held = heldComputers();
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model, manualClock(), held.computers);
    const client = await Client.connect(runner.socketPath);
    const [primary] = (await client.request("agent/list", {})).agents;
    await client.request(
      "turn/start",
      nextMessage(primary?.chatId ?? "", "Hello"),
    );
    const call = await nextCall();
    call.text("Partial");
    const { agent } = await client.request("agent/create", { name: "Leaving" });
    void client.request("agent/delete", { agentId: agent.id }).catch(() => {});
    await held.removing;

    const closing = runner.close();
    await vi.waitFor(() => expect(call.aborted()).toBe(true));
    held.release();
    await closing;
  });

  // The agent host is reached over TCP with the socket's messages; both reach the same runner.
  test("serves a client on its TCP port as on its socket", async () => {
    const runner = await startHost(scriptedModel().model);
    const remote = await Client.connect({
      host: "127.0.0.1",
      port: runner.port ?? 0,
    });
    const local = await Client.connect(runner.socketPath);

    const { agent } = await remote.request("agent/create", {
      name: "Research",
    });
    await local.request("runner/status", {}); // answered after every earlier notification

    expect(local.agents.map(({ id }) => id)).toContain(agent.id);
  });

  // Code review of 4 Dec 2026: a host listened while it made its first agent, so a client could
  // list agents with no primary among them.
  test("a host makes its first agent before it listens, so every client sees a primary", async () => {
    const local = localComputers(join(home, "computers"));
    const asked = Promise.withResolvers<void>();
    const made = Promise.withResolvers<void>();
    const starting = startHost(scriptedModel().model, manualClock(), {
      ...local,
      forAgent: async (agentId) => {
        asked.resolve();
        await made.promise;
        return local.forAgent(agentId);
      },
    });
    await asked.promise;
    expect(statSync(runnerSocketPath(home), { throwIfNoEntry: false })).toBe(
      undefined,
    );
    made.resolve();
    const runner = await starting;
    const client = await Client.connect(runner.socketPath);
    expect((await client.request("agent/list", {})).agents).toMatchObject([
      { name: "Assistant", primary: true },
    ]);
  });

  test("starts with a first agent and its computer, and agents created, renamed and deleted reach every client", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const one = await Client.connect(runner.socketPath);
    const other = await Client.connect(runner.socketPath);
    const [first] = (await one.request("agent/list", {})).agents;
    expect(first).toMatchObject({
      name: "Assistant",
      color: "amber",
      primary: true,
      unread: 0,
      failed: false,
    });

    const { agent } = await one.request("agent/create", {
      name: "  research  ",
    });
    // The next colour after the newest agent's, and its empty chat.
    expect(agent).toMatchObject({
      name: "research",
      color: "iris",
      primary: false,
      createdAt: NOW,
    });
    // Each agent has its computer.
    expect(readdirSync(join(home, "computers")).toSorted()).toEqual(
      [first?.id, agent.id].toSorted(),
    );
    const { snapshot } = await one.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });
    expect(snapshot).toMatchObject({
      thread: {
        title: "research",
        agentId: agent.id,
        modelId: "scripted",
        lastMessage: null,
      },
      turns: [],
    });
    await one.request("agent/update", {
      agentId: agent.id,
      name: "Market research",
    });
    await other.until(() =>
      other.agents.find((seen) => seen.name === "Market research"),
    );
    expect(other.agents.map(({ name }) => name)).toEqual([
      "research",
      "Market research",
    ]);
    await expect(
      one.request("agent/update", { agentId: agent.id, name: "x".repeat(65) }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });

    await one.request("turn/start", nextMessage(agent.chatId, "Hello"));
    const call = await nextCall();
    call.text("Hi");
    call.finish();
    await one.until(() => one.agents.find((seen) => seen.unread));
    await one.request("agent/delete", { agentId: agent.id });
    await other.until(() => other.deletedAgents.find((id) => id === agent.id));
    expect((await one.request("agent/list", {})).agents).toEqual([first]);
    expect(
      (await one.request("thread/list", { archived: false })).threads.map(
        ({ id }) => id,
      ),
    ).toEqual([first?.chatId]);
    // The deleted agent's computer went with it.
    expect(readdirSync(join(home, "computers"))).toEqual([first?.id]);

    // A restart with agents left creates no new one.
    await runner.close();
    const restarted = await startHost(model);
    const client = await Client.connect(restarted.socketPath);
    expect((await client.request("agent/list", {})).agents).toHaveLength(1);
  });

  test("an agent exists only with its computer: a failed creation leaves none, a failed removal keeps it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const local = localComputers(join(home, "computers"));
    const broken = { create: false, remove: false };
    const runner = await startHost(scriptedModel().model, manualClock(), {
      // A creation that fails once it has made part of the computer.
      forAgent: async (agentId) => {
        const computer = await local.forAgent(agentId);
        if (broken.create) throw new Error("no image");
        return computer;
      },
      remove: (agentId) =>
        broken.remove
          ? Promise.reject(new Error("in use"))
          : local.remove(agentId),
    });
    const client = await Client.connect(runner.socketPath);
    const [first] = (await client.request("agent/list", {})).agents;
    const { agent: spare } = await client.request("agent/create", {
      name: "Research",
    });
    const { agents } = await client.request("agent/list", {});

    broken.create = true;
    await expect(
      client.request("agent/create", { name: "Research" }),
    ).rejects.toMatchObject({ code: errorCodes.internal_error });
    expect((await client.request("agent/list", {})).agents).toEqual(agents);
    broken.remove = true;
    await expect(
      client.request("agent/delete", { agentId: spare.id }),
    ).rejects.toMatchObject({ code: errorCodes.internal_error });
    expect((await client.request("agent/list", {})).agents).toEqual(agents);
    expect(client.deletedAgents).toEqual([]);
    // What a failed creation made of its computer is removed again; a failed removal keeps it.
    expect(readdirSync(join(home, "computers")).toSorted()).toEqual(
      [first?.id, spare.id].toSorted(),
    );
    await runner.close();
    vi.restoreAllMocks();
  });

  // Before the fix, such a host printed its listening line with no agent to work with.
  test("a host that cannot create its first agent's computer does not start, and leaves its home free", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const local = localComputers(join(home, "computers"));
    const failing = startHost(scriptedModel().model, manualClock(), {
      forAgent: () => Promise.reject(new Error("no image")),
      remove: (agentId) => local.remove(agentId),
    });
    await expect(failing).rejects.toThrow(
      "could not create the first agent's computer",
    );

    const runner = await startHost(scriptedModel().model);
    const client = await Client.connect(runner.socketPath);
    expect((await client.request("agent/list", {})).agents).toMatchObject([
      { name: "Assistant" },
    ]);
    await client.close();
    await runner.close();
    vi.restoreAllMocks();
  });

  // Before the fix, the receipt outlived the agent, the user's text with it.
  test("deleting an agent deletes its submissions, so a resend of one finds no agent", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const { agent } = await client.request("agent/create", {
      name: "Research",
    });
    const message = nextMessage(agent.chatId, "A private matter");
    await client.request("turn/start", message);
    const call = await nextCall();
    call.text("Noted.");
    call.finish();
    await client.until(() =>
      client.agents.find(({ id, unread }) => id === agent.id && unread),
    );

    await client.request("agent/delete", { agentId: agent.id });
    await expect(client.request("turn/start", message)).rejects.toMatchObject({
      code: errorCodes.not_found,
    });
  });

  // An update that also asked Mark as unread on a chat with nothing to mark was refused after its
  // other changes were saved, so the agent was archived though the request failed.
  test("an update refused for a Mark as unread with nothing to mark changes nothing else", async () => {
    const { model } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const { agent } = await client.request("agent/create", {
      name: "Research",
    });
    await expect(
      client.request("agent/update", {
        agentId: agent.id,
        archived: true,
        unread: true,
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    const { agents } = await client.request("agent/list", {});
    expect(agents.find(({ id }) => id === agent.id)?.archived).toBe(false);
  });

  // The mark was written before the rest of the update was checked, so an archive of the primary
  // agent, refused, still marked its chat unread.
  test("an update whose other change is refused leaves its Mark as unread unwritten", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const [primary] = (await client.request("agent/list", {})).agents;
    const agentId = primary?.id ?? "";
    const chatId = primary?.chatId ?? "";
    await client.request("thread/subscribe", {
      threadId: chatId,
      afterSeq: null,
    });
    const hello = await client.request(
      "turn/start",
      nextMessage(chatId, "Hello"),
    );
    const call = await nextCall();
    call.text("Hi");
    call.finish();
    await client.endedTurn(hello.turnId);
    await client.request("agent/open", { agentId });
    await expect(
      client.request("agent/update", { agentId, archived: true, unread: true }),
    ).rejects.toMatchObject({ code: errorCodes.primary_agent });
    const { agents } = await client.request("agent/list", {});
    expect(agents.find(({ id }) => id === agentId)).toMatchObject({
      archived: false,
      unread: 0,
    });
  });

  // An agent's mark was set by any turn of it that ended, its threads' and a turn the member
  // stopped included; now it counts its chat's messages after the member's read position.
  test("an agent's unread count is its chat's messages after the read position: a thread's reply and a stopped turn add none, the member's message and opening read it, and Mark as unread counts the newest", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const { agent } = await client.request("agent/create", {
      name: "Research",
    });
    const unreadOf = async () =>
      (await client.request("agent/list", {})).agents.find(
        ({ id }) => id === agent.id,
      )?.unread;
    await expect(
      client.request("agent/update", { agentId: agent.id, unread: true }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    await client.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });

    const hello = await client.request(
      "turn/start",
      nextMessage(agent.chatId, "Hello"),
    );
    const call = await nextCall();
    await expect(
      client.request("agent/delete", { agentId: agent.id }),
    ).rejects.toMatchObject({ code: errorCodes.thread_busy });
    call.text("Hi");
    call.finish();
    const [, hi] = (await client.endedTurn(hello.turnId)).items;
    expect(await unreadOf()).toBe(1);

    // A reply in a thread is the thread's, not the chat's.
    const thread = await client.request("thread/start", {
      ...agentMessage(agent.id, "Look into it"),
      parent: { threadId: agent.chatId, itemId: hi?.id ?? "" },
    });
    await client.request("thread/subscribe", {
      threadId: thread.threadId,
      afterSeq: null,
    });
    const inThread = await nextCall();
    inThread.text("Done.");
    inThread.finish();
    await client.turnCompleted(thread.turnId);
    expect(await unreadOf()).toBe(1);

    // The member's own message reads the chat, and a turn they stopped says nothing to them.
    const stopped = await client.request(
      "turn/start",
      nextMessage(agent.chatId, "Write a long one"),
    );
    (await nextCall()).text("Partial");
    await client.delta();
    expect(await unreadOf()).toBe(0);
    await client.request("turn/interrupt", {
      threadId: agent.chatId,
      turnId: stopped.turnId,
    });
    await client.turnCompleted(stopped.turnId);
    expect(await unreadOf()).toBe(0);

    expect(
      (
        await client.request("agent/update", {
          agentId: agent.id,
          unread: true,
        })
      ).agent,
    ).toMatchObject({ unread: 1 });
    expect(
      (await client.request("agent/open", { agentId: agent.id })).agent,
    ).toMatchObject({ unread: 0 });
  });

  // A failure was once kept until the agent was opened, whatever the member saw; now the failed mark is
  // the newest unread message being a failure, so any read clears it.
  test("an agent is failed while its newest unread message is a failed turn: reading the chat or a later reply clears it, and a reset empties it", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const [agent] = (await client.request("agent/list", {})).agents;
    if (agent === undefined) throw new Error("no first agent");
    await client.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });
    const failed = (value: boolean) =>
      client.until(() =>
        client.agents.findLast(({ id }) => id === agent.id)?.failed === value
          ? true
          : undefined,
      );

    await client.request("turn/start", nextMessage(agent.chatId, "Hello"));
    (await nextCall()).finish("content-filter");
    await failed(true);
    expect(
      (
        await client.request("agent/update", {
          agentId: agent.id,
          unread: false,
        })
      ).agent,
    ).toMatchObject({ unread: 0, failed: false });

    await client.request("turn/start", nextMessage(agent.chatId, "Again"));
    (await nextCall()).finish("content-filter");
    await failed(true);
    const { turnId } = await client.request(
      "turn/start",
      nextMessage(agent.chatId, "Once more"),
    );
    await failed(false);
    const call = await nextCall();
    call.text("Hi");
    call.finish();
    await client.turnCompleted(turnId);
    expect(
      (await client.request("agent/list", {})).agents.find(
        ({ id }) => id === agent.id,
      ),
    ).toMatchObject({ unread: 1, failed: false });

    // Reset empties the chat, the failure with it.
    await client.request("turn/start", nextMessage(agent.chatId, "Fail again"));
    (await nextCall()).finish("content-filter");
    await failed(true);
    expect(
      (await client.request("agent/resetChat", { agentId: agent.id })).agent,
    ).toMatchObject({ unread: 0, failed: false });
  });

  // An archived agent's other threads stayed writable, and its chat could be restored without it;
  // renaming an agent restored a thread archived alone.
  test("archiving an agent archives every thread of it, which then take no message, restoring its chat restores the agent, and another edit leaves its threads as they are", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const { agent } = await client.request("agent/create", {
      name: "Research",
    });
    await client.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });
    const inChat = await client.request(
      "turn/start",
      nextMessage(agent.chatId, "Hello"),
    );
    (await nextCall()).finish();
    const [message] = (await client.endedTurn(inChat.turnId)).items;
    const other = await client.request("thread/start", {
      ...agentMessage(agent.id, "Another thread"),
      parent: { threadId: agent.chatId, itemId: message?.id ?? "" },
    });
    await client.request("thread/subscribe", {
      threadId: other.threadId,
      afterSeq: null,
    });
    const call = await nextCall();
    call.text("Done.");
    call.finish();
    await client.turnCompleted(other.turnId);
    const archivedOf = async (threadId: string) =>
      (await client.request("thread/subscribe", { threadId, afterSeq: null }))
        .snapshot?.thread.archived;
    // A thread archived alone stays so through another edit of its agent.
    await client.request("thread/update", {
      threadId: other.threadId,
      archived: true,
    });
    await client.request("agent/update", {
      agentId: agent.id,
      name: "Renamed",
    });
    expect(await archivedOf(other.threadId)).toBe(true);

    await client.request("agent/update", { agentId: agent.id, archived: true });
    expect(await archivedOf(agent.chatId)).toBe(true);
    expect(await archivedOf(other.threadId)).toBe(true);
    for (const request of [
      client.request("thread/start", agentMessage(agent.id, "A new one")),
      client.request("turn/start", nextMessage(other.threadId, "Again")),
      client.request("thread/update", {
        threadId: other.threadId,
        archived: false,
      }),
    ])
      await expect(request).rejects.toMatchObject({
        code: errorCodes.thread_archived,
      });

    await client.request("thread/update", {
      threadId: agent.chatId,
      archived: false,
    });
    const [restored] = (await client.request("agent/list", {})).agents;
    expect(restored?.archived).toBe(false);
    expect(await archivedOf(agent.chatId)).toBe(false);
    expect(await archivedOf(other.threadId)).toBe(false);
  });

  // Two agents made at once after the last was deleted both took the default; an archived default
  // kept it while the app started new messages elsewhere.
  test("exactly one agent is the primary: after agents made at once; it is never hidden, archived or deleted, and moves when another is made primary", async () => {
    const { model } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const [first] = (await client.request("agent/list", {})).agents;
    if (first === undefined) throw new Error("no first agent");
    const [a, b] = await Promise.all(
      ["A", "B"].map(
        async (name) =>
          (await client.request("agent/create", { name })).agent.id,
      ),
    );
    const primaries = async () =>
      (await client.request("agent/list", {})).agents.flatMap((agent) =>
        agent.primary ? [agent.id] : [],
      );
    expect(await primaries()).toEqual([first.id]);
    await expect(
      client.request("agent/update", { agentId: first.id, archived: true }),
    ).rejects.toMatchObject({ code: errorCodes.primary_agent });
    await expect(
      client.request("agent/delete", { agentId: first.id }),
    ).rejects.toMatchObject({ code: errorCodes.primary_agent });
    await expect(
      client.request("agent/update", { agentId: first.id, hidden: true }),
    ).rejects.toMatchObject({ code: errorCodes.primary_agent });

    // A hidden agent made primary shows again.
    await client.request("agent/update", { agentId: a ?? "", hidden: true });
    const { agent: promoted } = await client.request("agent/update", {
      agentId: a ?? "",
      primary: true,
    });
    expect(promoted).toMatchObject({ primary: true, hidden: false });
    expect(await primaries()).toEqual([a]);
    await client.until(() =>
      client.agents.findLast(({ id }) => id === first.id)?.primary === false
        ? true
        : undefined,
    );
    await client.request("agent/update", { agentId: first.id, archived: true });
    await expect(
      client.request("agent/update", { agentId: first.id, primary: true }),
    ).rejects.toMatchObject({ code: errorCodes.primary_agent });
    await client.request("agent/delete", { agentId: b ?? "" });
    expect(await primaries()).toEqual([a]);
  });

  test("a message to an agent's chat and its reply become the chat's last message, on one line and cut to its limit", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const [agent] = (await client.request("agent/list", {})).agents;
    if (agent === undefined) throw new Error("no first agent");
    const chat = (id: string) =>
      client.events.findLast(
        ({ threadId, event }) =>
          threadId === id && event.type === "thread/updated",
      )?.event;

    await client.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });
    const { turnId } = await client.request(
      "turn/start",
      nextMessage(agent.chatId, "Hello\n\n  there, agent"),
    );
    await client.until(() => chat(agent.chatId));
    expect(chat(agent.chatId)).toMatchObject({
      thread: { lastMessage: { author: "member", text: "Hello there, agent" } },
    });
    const call = await nextCall();
    call.text(`${"ab".repeat(150)} 🙂`);
    call.finish();
    await client.turnCompleted(turnId);
    const ended = await client.until(() => {
      const event = chat(agent.chatId);
      return event?.type === "thread/updated" &&
        event.thread.activeTurnId === null
        ? event.thread
        : undefined;
    });
    expect(ended.lastMessage).toEqual({
      author: "agent",
      text: "ab".repeat(100),
    });
  });

  test("an agent's chat goes only with the agent; archiving the agent archives its chat", async () => {
    const { model, nextCall } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    const [first] = (await client.request("agent/list", {})).agents;
    if (first === undefined) throw new Error("no first agent");
    const { agent } = await client.request("agent/create", {
      name: "Research",
      color: "berry",
    });
    expect(agent).toMatchObject({ color: "berry", primary: false });
    await expect(
      client.request("thread/delete", { threadId: agent.chatId }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });

    // A turn running in its chat keeps the agent from being archived.
    await client.request("thread/subscribe", {
      threadId: agent.chatId,
      afterSeq: null,
    });
    const { turnId } = await client.request(
      "turn/start",
      nextMessage(agent.chatId, "Hello"),
    );
    const call = await nextCall();
    await expect(
      client.request("agent/update", { agentId: agent.id, archived: true }),
    ).rejects.toMatchObject({ code: errorCodes.thread_busy });
    call.finish();
    await client.turnCompleted(turnId);

    const { agent: archived } = await client.request("agent/update", {
      agentId: agent.id,
      archived: true,
      pinned: true,
      hidden: true,
      name: "Old research",
      color: "orchid",
    });
    expect(archived).toMatchObject({
      archived: true,
      pinned: true,
      hidden: true,
      name: "Old research",
      color: "orchid",
    });
    expect(
      (await client.request("thread/list", { archived: true })).threads.map(
        ({ id }) => id,
      ),
    ).toEqual([agent.chatId]);
    await expect(
      client.request("turn/start", nextMessage(agent.chatId, "Again")),
    ).rejects.toMatchObject({ code: errorCodes.thread_archived });
    await client.request("agent/update", {
      agentId: agent.id,
      archived: false,
    });
    expect(
      (await client.request("thread/list", { archived: false })).threads.map(
        ({ id }) => id,
      ),
    ).toContain(agent.chatId);

    await client.request("agent/delete", { agentId: agent.id });
    expect(
      (await client.request("agent/list", {})).agents.map(({ id }) => id),
    ).toEqual([first.id]);
  });

  test("a host refuses an unknown method and sharing a fresh thread’s first message to the chat", async () => {
    const { model } = scriptedModel();
    const runner = await startHost(model);
    const client = await Client.connect(runner.socketPath);
    // A client of an older protocol may ask for a method this host no longer has.
    const socket = connect(runner.socketPath);
    await once(socket, "connect");
    socket.write(
      encodeMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "project/list",
        params: {},
      }),
    );
    const [line] = new LineSplitter().push((await once(socket, "data"))[0]);
    socket.destroy();
    expect(JSON.parse(String(line))).toMatchObject({
      id: 1,
      error: { code: errorCodes.method_not_found },
    });
    const [agent] = (await client.request("agent/list", {})).agents;
    await expect(
      client.request("thread/start", {
        ...agentMessage(agent?.id ?? "", "Hi"),
        alsoToChat: true,
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
  });

  // The app's search: Ctrl+F in one agent's chat and its threads, Ctrl+K across all agents.
  describe("message/search", () => {
    /** A host with two agents: the first with its chat and a thread of its own, the other with its chat. */
    async function searchable() {
      const { model, nextCall } = scriptedModel();
      const time = manualClock();
      const runner = await startHost(model, time);
      const client = await Client.connect(runner.socketPath);
      const [first] = (await client.request("agent/list", {})).agents;
      if (first === undefined) throw new Error("no first agent");
      const { agent: other } = await client.request("agent/create", {
        name: "Other",
      });
      for (const { chatId } of [first, other])
        await client.request("thread/subscribe", {
          threadId: chatId,
          afterSeq: null,
        });
      // Each reply comes a minute after its turn started.
      const reply = async (turnId: string, text: string) => {
        const call = await nextCall();
        time.advance(60_000);
        call.text(text);
        call.finish();
        await client.turnCompleted(turnId);
      };
      const say = async (threadId: string, text: string, answer: string) => {
        const { turnId } = await client.request(
          "turn/start",
          nextMessage(threadId, text),
        );
        await reply(turnId, answer);
        return turnId;
      };
      // The oldest message is long enough to be kept as a file with a preview, the word far past
      // the preview.
      const long = `${"Filler words before. ".repeat(1000)}The zebra crossing. ${"Filler words after. ".repeat(1000)}`;
      await say(first.chatId, long, "Noted.");
      const sighting = await say(
        first.chatId,
        "Another ZÉBRAS sighting at the café",
        "Zebras at the cafe, again.",
      );
      const [parent] = (await client.endedTurn(sighting)).items;
      const started = await client.request("thread/start", {
        ...agentMessage(first.id, "A zebra in a thread"),
        parent: { threadId: first.chatId, itemId: parent?.id ?? "" },
      });
      await client.request("thread/subscribe", {
        threadId: started.threadId,
        afterSeq: null,
      });
      await reply(started.turnId, "Seen.");
      await say(other.chatId, "A zebra elsewhere", "Noted elsewhere.");
      // A word only a tool's output holds is no message's.
      const { turnId } = await client.request(
        "turn/start",
        nextMessage(other.chatId, "Print the animal"),
      );
      const call = await nextCall();
      call.toolCall("shell", { command: "echo quagga", description: "Print" });
      call.finish("tool-calls");
      await reply(turnId, "Printed.");
      return { runner, client, first, other, thread: started.threadId };
    }

    test("finds every word as a word or its start, in any case and accent, in all of an agent's threads, newest first, page by page", async () => {
      const { client, first, thread } = await searchable();
      const query = { query: "zebra", agentId: first.id };

      const page = await client.request("message/search", {
        ...query,
        limit: 2,
      });
      expect(page).toMatchObject({
        total: 4,
        matches: [
          {
            threadId: thread,
            author: "member",
            excerpt: "A zebra in a thread",
            thread: "A zebra in a thread",
          },
          {
            threadId: first.chatId,
            author: "agent",
            excerpt: "Zebras at the cafe, again.",
            thread: null,
          },
        ],
      });
      expect(page.matches[0]?.agentId).toBe(first.id);
      expect(page.next).not.toBeNull();

      const last = await client.request("message/search", {
        ...query,
        limit: 2,
        before: page.next ?? "",
      });
      // Only the first page is counted.
      expect(last).toMatchObject({
        total: null,
        next: null,
        matches: [
          { author: "member", excerpt: "Another ZÉBRAS sighting at the café" },
          { author: "member" },
        ],
      });
      // A long message comes as a bounded excerpt around its match, past its preview.
      const excerpt = last.matches[1]?.excerpt ?? "";
      expect(excerpt).toMatch(/^….*The zebra crossing.*…$/);
      expect(excerpt.length).toBeLessThanOrEqual(242);

      // A page that holds the last match exactly has no next page.
      const whole = await client.request("message/search", {
        ...query,
        limit: 4,
      });
      expect(whole.next).toBeNull();
      // Ordered and dated by one clock: newest first, and a reply a minute into its turn newer
      // than the message that started it.
      const at = whole.matches.map((match) => match.at);
      expect(at).toEqual([...at].sort((a, b) => b - a));
      expect((at[1] ?? 0) - (at[2] ?? 0)).toBe(60_000);
      expect(whole.matches.map(({ itemId }) => itemId)).toEqual(
        [...page.matches, ...last.matches].map(({ itemId }) => itemId),
      );
    });

    test("needs every word, reaches every agent without agentId, and takes no query syntax", async () => {
      const { client, first, other } = await searchable();
      const search = (query: string, agentId?: string) =>
        client.request("message/search", {
          query,
          limit: 50,
          ...(agentId !== undefined && { agentId }),
        });

      expect(
        (await search("ZEB CAFÉ", first.id)).matches.map(
          ({ excerpt }) => excerpt,
        ),
      ).toEqual([
        "Zebras at the cafe, again.",
        "Another ZÉBRAS sighting at the café",
      ]);
      const everywhere = await search("zebra");
      expect(everywhere.total).toBe(5);
      expect(everywhere.matches[0]).toMatchObject({
        agentId: other.id,
        threadId: other.chatId,
        excerpt: "A zebra elsewhere",
      });
      expect(await search('zebra" OR "noted', first.id)).toMatchObject({
        total: 0,
      });
      expect(await search("!? *")).toEqual({
        matches: [],
        total: 0,
        next: null,
      });
      // A word shorter than two characters is left out, so it narrows nothing.
      expect((await search("a zebra", first.id)).total).toBe(4);
      expect(await search("a")).toMatchObject({ total: 0 });
      expect(await search("quagga")).toMatchObject({ total: 0 });
      await expect(search("zebra", "no-such-agent")).rejects.toMatchObject({
        code: errorCodes.not_found,
      });
    });

    test("a match far back opens with the page of turns that ends with its turn, and a turn that is gone says so", async () => {
      const { client, first } = await searchable();
      const [oldest] = (
        await client.request("message/search", {
          query: "crossing",
          agentId: first.id,
          limit: 1,
        })
      ).matches;
      const page = await client.request("thread/turns", {
        threadId: first.chatId,
        through: oldest?.turnId ?? "",
      });
      expect(page).toMatchObject({
        turns: [{ id: oldest?.turnId }],
        earlier: null,
      });
      await expect(
        client.request("thread/turns", {
          threadId: first.chatId,
          through: "no-such-turn",
        }),
      ).rejects.toMatchObject({ code: errorCodes.not_found });
    });

    test("refuses a page larger than 50, an empty or overlong query and a cursor it did not make", async () => {
      const { model } = scriptedModel();
      const runner = await startHost(model);
      const client = await Client.connect(runner.socketPath);
      for (const params of [
        { query: "zebra", limit: 51 },
        { query: "zebra", limit: 0 },
        { query: "", limit: 10 },
        { query: "z".repeat(501), limit: 10 },
        { query: "zebra", limit: 10, before: "0" },
        { query: "zebra", limit: 10, before: "1; DROP" },
      ])
        await expect(
          client.request("message/search", params),
        ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    });
  });
});
