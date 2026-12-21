// The host's tools driven through the protocol, as the desktop drives a host: a scripted model asks
// for the calls, and the agents' computers are the tests' plain processes in a temporary folder.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { errorCodes, type Item, type Turn } from "@yourterms/protocol";
import type { MockLanguageModelV4 } from "ai/test";
import { describe, expect, test, vi } from "vitest";
import { config } from "./config.ts";
import { Client } from "./fixtures/client.ts";
import {
  home,
  inComputer,
  reply,
  send,
  sendInThread,
  toolSteps,
  useHost,
} from "./fixtures/host.ts";
import {
  type ScriptedCall,
  scriptedModel,
  testModel,
} from "./fixtures/scripted-model.ts";
import { runnerSocketPath } from "./paths.ts";
import { loadPrompts } from "./prompt.ts";

const prompts = loadPrompts(config.promptSlots);

const host = useHost("tools-test");
const startHost = (
  model: MockLanguageModelV4,
  searchUrl = "http://127.0.0.1:9/",
  readsImages = true,
) =>
  host.startHost(model, {
    searchUrl,
    models: [{ ...testModel("scripted", "Scripted", 400_000), readsImages }],
  });

/** The tool results a model call was sent, in order. */
function toolResultsOf(call: ScriptedCall) {
  return call.prompt.flatMap((entry) =>
    entry.role === "tool"
      ? entry.content.filter((part) => part.type === "tool-result")
      : [],
  );
}

function toolItems(turn: Turn) {
  return turn.items.filter(
    (item): item is Extract<Item, { type: "toolCall" }> =>
      item.type === "toolCall",
  );
}

/** A chat of one message and the model's reply, as it ended. */
async function chatOnce(
  client: Client,
  nextCall: () => Promise<ScriptedCall>,
  agentId: string,
  text: string,
  reply: string,
) {
  const { turnId } = await send(client, agentId, text);
  const call = await nextCall();
  call.text(reply);
  call.finish();
  return client.endedTurn(turnId);
}

/**
 * Runs each search in one model call, in a thread on the chat's turn `parentTurnId` or else in the
 * chat, and returns their outputs.
 */
async function searchFrom(
  client: Client,
  nextCall: () => Promise<ScriptedCall>,
  agentId: string,
  queries: string[],
  parentTurnId?: string,
): Promise<string[]> {
  const { turnId } =
    parentTurnId === undefined
      ? await send(client, agentId, "Look back")
      : await sendInThread(client, agentId, parentTurnId, "Look back");
  const call = await nextCall();
  for (const query of queries) call.toolCall("search_chats", { query });
  call.finish("tool-calls");
  (await nextCall()).finish();
  return toolItems(await client.endedTurn(turnId)).map((item) => item.output);
}

describe("host tools", () => {
  test("a shell call streams into its item, and its result reaches the model as outside content, also after a restart", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { threadId, turnId } = await send(client, agentId, "Which files?");

    const first = await nextCall();
    // The host's agents get the base prompt with its language part and, after it, the text about
    // their computer.
    expect(first.prompt[0]).toEqual({
      role: "system",
      content: `${prompts.base}\n\n${prompts.language.auto}\n\n${prompts.computer}`,
    });
    // Sorted by name, so every request lists them in the same order.
    expect(first.tools).toEqual([
      "ask_user",
      "call_tool",
      "connect_server",
      "describe_tool",
      "edit_file",
      "folder_rules",
      "help",
      "install_skill",
      "memory",
      "post_to_chat",
      "react",
      "read_chat_item",
      "read_file",
      "search_chats",
      "search_skills",
      "share_file",
      "shell",
      "skill",
      "stop_task",
      "view_image",
      "web_search",
      "withdraw_card",
      "write_file",
    ]);
    first.reasoning("Let me look.");
    first.text("Checking.");
    first.toolCall("shell", {
      command: "printf 'one\\ntwo\\n'",
      description: "List the files",
    });
    first.finish("tool-calls");
    const result =
      '<outside_content source="shell">\none\ntwo\n\n</outside_content>\nExit code 0.';
    const second = await nextCall();
    expect(second.prompt.at(-1)).toMatchObject({
      role: "tool",
      content: [
        { type: "tool-result", output: { type: "text", value: result } },
      ],
    });
    second.text("Two files.");
    second.finish();

    const turn = await client.endedTurn(turnId);
    expect(turn.items.slice(1)).toEqual([
      {
        type: "reasoning",
        id: expect.any(String),
        at: expect.any(Number),
        text: "Let me look.",
      },
      {
        type: "agentMessage",
        id: expect.any(String),
        at: expect.any(Number),
        text: "Checking.",
      },
      {
        type: "toolCall",
        id: expect.any(String),
        at: expect.any(Number),
        tool: "shell",
        title: "List the files",
        target: "List the files",
        input: {
          command: "printf 'one\\ntwo\\n'",
          description: "List the files",
        },
        status: "completed",
        output: "one\ntwo\n",
        result: "Exit code 0",
        error: null,
      },
      {
        type: "agentMessage",
        id: expect.any(String),
        at: expect.any(Number),
        text: "Two files.",
      },
    ]);
    const [call] = toolItems(turn);
    expect(
      client.deltas.filter(({ itemId }) => itemId === call?.id),
    ).not.toEqual([]);

    // A restarted host sends the next turn the chat as the model gave it: text, call and result,
    // with the call's ID as the model was sent it, so the request is the last one with the new
    // parts after it and a provider's cache of it still holds. (Reasoning, which the AI SDK sends
    // back within a turn, is not stored and not sent after it.)
    await runner.close();
    const again = await startHost(model);
    await again.client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const next = await again.client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      text: "And now?",
    });
    const third = await nextCall();
    const withoutReasoning = second.prompt.map((message) =>
      message.role === "assistant"
        ? {
            ...message,
            content: message.content.filter(({ type }) => type !== "reasoning"),
          }
        : message,
    );
    expect(third.prompt.slice(0, second.prompt.length)).toEqual(
      withoutReasoning,
    );
    expect(third.prompt.slice(-5)).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Which files?" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking." },
          { type: "tool-call", toolCallId: "call_0", toolName: "shell" },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_0",
            output: { value: result },
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Two files." }] },
      { role: "user", content: [{ type: "text", text: "And now?" }] },
    ]);
    third.finish();
    await again.client.turnCompleted(next.turnId);
    await again.runner.close();
  });

  test("an output past what the runner keeps is saved with its middle left out, and its preview says it is the output as retained, not the whole", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Print far too much");
    const first = await nextCall();
    // 3,000,100 characters, past the first and last 1,500,000 the runner keeps.
    first.toolCall("shell", {
      command: "head -c 3000100 /dev/zero | tr '\\0' a",
      description: "Print far too much",
    });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);
    const sent = String(
      (toolResultsOf(second)[0]?.output as { value?: string } | undefined)
        ?.value,
    );
    expect(sent).toMatch(
      /\nThat is a preview: the output as retained, \d+ characters with part of its middle left out by a cap, is saved at \/workspace\/outputs\/[^ ]+\.txt\.\nExit code 0\.$/,
    );
    expect(sent).not.toContain("the whole output");
    await runner.close();
  });

  test("a long output is saved as a file in the computer: the user sees its preview and reads it whole, the model gets the preview with its size and path", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Print a lot");

    const first = await nextCall();
    first.toolCall("shell", {
      command: "head -c 40000 /dev/zero | tr '\\0' a",
      description: "Print a lot",
    });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    const [call] = toolItems(await client.endedTurn(turnId));

    const full = "a".repeat(40_000);
    const path = `/workspace/outputs/${call?.id}.txt`;
    expect(second.prompt.at(-1)).toMatchObject({
      content: [
        {
          output: {
            value: `<outside_content source="shell">\n${full.slice(0, 4000)}\n\n[… 32000 characters left out …]\n\n${full.slice(-4000)}\n</outside_content>\nThat is a preview: the whole output has 40000 characters and is saved at ${path}.\nExit code 0.`,
          },
        },
      ],
    });
    expect(call).toMatchObject({
      output: `${"a".repeat(4000)}\n\n[… 32000 characters left out …]\n\n${"a".repeat(4000)}`,
      outputFile: { path, size: 40_000, mediaType: "text/plain" },
    });
    expect(readFileSync(inComputer(agentId, path), "utf8")).toBe(full);
    const { data } = await client.request("file/read", {
      fileId: String(call?.outputFile?.id),
    });
    expect(Buffer.from(data, "base64").toString()).toBe(full);
    await runner.close();
  });

  // Files alone send as a message, as Slack sends them; a message with neither is refused.
  test("files sent without text reach the model as the files' list alone, and a send with neither is refused", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { file: attached } = await client.request("file/upload", {
      agentId,
      name: "notes.txt",
      mediaType: "",
      data: Buffer.from("hello").toString("base64"),
    });
    const { threadId, turnId } = await send(client, agentId, "", {
      attachments: [attached.id],
    });
    const first = await nextCall();
    expect(first.prompt.at(-1)).toMatchObject({
      role: "user",
      content: [
        {
          text: `Files sent with this message, now in your computer:\n<outside_content source="attachments">\n- ${attached.path} (text/plain, 5 bytes)\n</outside_content>`,
        },
      ],
    });
    first.text("Got it.");
    first.finish();
    expect((await client.endedTurn(turnId)).items[0]).toMatchObject({
      type: "userMessage",
      text: "",
      attachments: [attached],
    });
    await expect(
      client.request("turn/start", {
        submissionId: crypto.randomUUID(),
        threadId,
        text: "",
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    await runner.close();
  });

  test("files sent with a message land in /workspace, and a file the agent shares downloads as it was shared", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { file: attached } = await client.request("file/upload", {
      agentId,
      name: "notes.txt",
      mediaType: "",
      data: Buffer.from("hello").toString("base64"),
    });
    const { turnId } = await send(client, agentId, "Make a report", {
      attachments: [attached.id],
    });

    const first = await nextCall();
    expect(first.prompt.at(-1)).toMatchObject({
      role: "user",
      content: [
        {
          // A file's name and type come from the file, so they are outside content.
          text: `Make a report\n\nFiles sent with this message, now in your computer:\n<outside_content source="attachments">\n- ${attached.path} (text/plain, 5 bytes)\n</outside_content>`,
        },
      ],
    });
    expect(readFileSync(inComputer(agentId, attached.path), "utf8")).toBe(
      "hello",
    );
    const report = `# Report\n${"x".repeat(1600)}`;
    first.toolCall("write_file", { path: "report.md", content: report });
    first.toolCall("share_file", { path: "/workspace/report.md" });
    first.finish("tool-calls");
    (await nextCall()).finish();
    const turn = await client.endedTurn(turnId);

    expect(turn.items[0]).toMatchObject({ attachments: [attached] });
    const shared = turn.items.find((item) => item.type === "sharedFile");
    expect(shared).toMatchObject({
      file: {
        name: "report.md",
        path: "/workspace/report.md",
        size: 1609,
        mediaType: "text/markdown",
      },
    });
    // The size as the file card writes it.
    expect(toolItems(turn).at(-1)?.result).toBe("2 KB");
    writeFileSync(
      inComputer(agentId, "/workspace/report.md"),
      "# Changed later",
    );
    const download = await client.request("file/read", {
      fileId: shared?.type === "sharedFile" ? shared.file.id : "",
    });
    expect(Buffer.from(download.data, "base64").toString()).toBe(report);
    await runner.close();
  });

  test("each upload has a folder of its own, so a second file of the same name replaces none", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const upload = async (text: string) =>
      (
        await client.request("file/upload", {
          agentId,
          name: "notes.txt",
          mediaType: "",
          data: Buffer.from(text).toString("base64"),
        })
      ).file;
    const first = await upload("First file");
    const second = await upload("Second file");
    expect([first, second]).toEqual([
      expect.objectContaining({
        name: "notes.txt",
        path: `/workspace/attachments/${first.id}/notes.txt`,
      }),
      expect.objectContaining({
        name: "notes.txt",
        path: `/workspace/attachments/${second.id}/notes.txt`,
      }),
    ]);

    const { turnId } = await send(client, agentId, "Read them", {
      attachments: [first.id, second.id],
    });
    (await nextCall()).finish();
    await client.endedTurn(turnId);
    expect(readFileSync(inComputer(agentId, first.path), "utf8")).toBe(
      "First file",
    );
    expect(readFileSync(inComputer(agentId, second.path), "utf8")).toBe(
      "Second file",
    );
    await runner.close();
  });

  // A turn larger than a protocol line could never be opened again (16 MiB, codec.ts).
  test("a turn stops once its tool outputs fill the 2,000,000 characters it keeps, and still opens", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { threadId, turnId } = await send(client, agentId, "Print a lot");

    // Leave room for one whole output. The second fills the turn before the write can run.
    const contents = "a".repeat(30_000);
    writeFileSync(inComputer(agentId, "/workspace/large.txt"), contents);
    const first = await nextCall();
    first.reasoning("b".repeat(1_950_000));
    first.toolCall("read_file", { path: "large.txt" });
    first.toolCall("read_file", { path: "large.txt" });
    first.toolCall("write_file", { path: "late.txt", content: "ran" });
    first.finish("tool-calls");
    await client.turnCompleted(turnId);
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const turn = snapshot?.turns[0];
    expect(turn).toMatchObject({
      id: turnId,
      status: "completed",
      incomplete: { reason: "output_limit" },
    });
    expect(turn && toolItems(turn).map((call) => call.output)).toEqual([
      expect.stringContaining(contents),
      expect.stringContaining(contents),
      "",
    ]);
    expect(existsSync(inComputer(agentId, "/workspace/late.txt"))).toBe(false);
    expect(JSON.stringify(snapshot).length).toBeLessThan(2_100_000);
    await runner.close();
  });

  test("a call that fits no tool and not the turn either stops the turn, not the runner", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Go");

    const first = await nextCall();
    first.toolCall("no_such_tool", { text: "a".repeat(2_000_000) });
    first.finish("tool-calls");

    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "completed",
      incomplete: { reason: "output_limit" },
    });
    expect((await client.request("runner/status", {})).runnerId).toEqual(
      expect.any(String),
    );
    await runner.close();
  });

  test("a follow-up repeats each model call's tool calls and results apart, as the turn sent them", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { threadId, turnId } = await send(client, agentId, "Check twice");
    await toolSteps(nextCall, 2);
    const third = await nextCall();
    third.finish();
    await client.endedTurn(turnId);
    const next = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      text: "Again",
    });
    const fourth = await nextCall();
    fourth.finish();
    await client.endedTurn(next.turnId);

    const shape = (prompt: ScriptedCall["prompt"]) =>
      prompt.map(({ role, content }) => [
        role,
        Array.isArray(content) ? content.map((part) => part.type) : content,
      ]);
    const live = shape(third.prompt);
    expect(live.slice(-4)).toEqual([
      ["assistant", ["tool-call"]],
      ["tool", ["tool-result"]],
      ["assistant", ["tool-call"]],
      ["tool", ["tool-result"]],
    ]);
    expect(shape(fourth.prompt).slice(0, live.length)).toEqual(live);
    await runner.close();
  });

  test("a call whose runner was lost before it returned is repeated in its own model call", async () => {
    const held = spawn(
      process.execPath,
      [join(import.meta.dirname, "fixtures", "held-host.ts"), home],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await once(held.stdout, "data"); // "ready"
    const before = await Client.connect(runnerSocketPath(home));
    const [agent] = (await before.request("agent/list", {})).agents;
    const { threadId } = await send(before, agent?.id ?? "", "Check twice");
    await before.event(
      ({ event }) =>
        event.type === "item/started" &&
        event.item.type === "toolCall" &&
        event.item.tool === "shell",
    );
    await before.close();
    held.kill("SIGKILL");
    await once(held, "exit");

    const { model, nextCall } = scriptedModel();
    const { runner, client } = await startHost(model);
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const next = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      text: "Again",
    });
    const call = await nextCall();
    call.finish();
    await client.endedTurn(next.turnId);

    expect(
      call.prompt
        .filter(({ role }) => role !== "system")
        .slice(-5)
        .map(({ role, content }) => [
          role,
          Array.isArray(content) ? content.map((part) => part.type) : content,
        ]),
    ).toEqual([
      ["assistant", ["tool-call"]],
      ["tool", ["tool-result"]],
      ["assistant", ["tool-call"]],
      ["tool", ["tool-result"]],
      ["user", ["text"]],
    ]);
    await runner.close();
  });

  test("a turn whose last allowed model call still asks for tools ends incomplete at the step limit", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Keep going");
    await toolSteps(nextCall, 50);

    expect(await client.endedTurn(turnId)).toMatchObject({
      status: "completed",
      incomplete: { reason: "step_limit" },
    });
    await runner.close();
  });

  // A reaction can be the agent's whole response to the member's message, with any standard
  // emoji the model picks, so a ❤️ and a ZWJ sequence work as 👍 does.
  test("react puts the model's emoji on the member's latest message and ends the turn silent, a heart without its selector and a ZWJ sequence included, and later requests keep the call", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    await chatOnce(client, nextCall, agentId, "File my taxes", "Filed.");

    const { threadId, turnId } = await send(client, agentId, "Thanks!");
    const words = await nextCall();
    words.toolCall("react", { emoji: "ok" });
    words.finish("tool-calls");
    // The call that fails leaves the turn going; the one that reacts ends it, with no reply.
    const heart = await nextCall();
    heart.toolCall("react", { emoji: "❤" });
    heart.finish("tool-calls");
    const thanked = await client.endedTurn(turnId);
    expect(thanked).toMatchObject({ status: "completed", silent: true });
    expect(
      toolItems(thanked).map(({ status, error }) => [status, error]),
    ).toEqual([
      ["failed", "ok is not one emoji."],
      ["completed", null],
    ]);
    const message = thanked.items[0]?.id;

    const coder = await send(client, agentId, "You're a real pro");
    const zwj = await nextCall();
    zwj.toolCall("react", { emoji: "👩‍💻" });
    zwj.finish("tool-calls");
    await client.endedTurn(coder.turnId);

    const added = client.events.flatMap(({ event }) =>
      event.type === "reaction/added" ? [event] : [],
    );
    expect(added).toEqual([
      {
        type: "reaction/added",
        turnId,
        reaction: {
          itemId: message,
          emoji: "❤️",
          agentId,
          at: expect.any(Number),
        },
      },
      {
        type: "reaction/added",
        turnId: coder.turnId,
        reaction: expect.objectContaining({ emoji: "👩‍💻" }),
      },
    ]);
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(
      snapshot?.turns.map(({ reactions }) =>
        reactions?.map(({ emoji }) => emoji),
      ),
    ).toEqual([undefined, ["❤️"], ["👩‍💻"]]);

    // The next request holds each reaction as its call and result, with no NO_REPLY after it.
    const next = await send(client, agentId, "What's left?");
    const call = await nextCall();
    expect(
      JSON.stringify(call.prompt.filter(({ role }) => role === "assistant")),
    ).not.toContain("NO_REPLY");
    expect(
      toolResultsOf(call).map((part) => JSON.stringify(part.output)),
    ).toEqual([
      expect.stringContaining("is not one emoji"),
      expect.stringContaining("Reacted with ❤️ to the user's latest message."),
      expect.stringContaining(
        "Reacted with 👩‍💻 to the user's latest message.",
      ),
    ]);
    call.text("Nothing.");
    call.finish();
    await client.endedTurn(next.turnId);
    await runner.close();
  });

  // Code review of 7 Dec 2026: `react` took the thread's latest message, whatever the turn answered,
  // so a wake, an empty Send or a deletion while the call streamed put the reaction on an earlier
  // message.
  test("react declines when its request holds no message of the running turn, as on a wake or an empty Send, or when the member deleted it while the call streamed", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { threadId, turnId } = await send(client, agentId, "Thanks!");
    const asks = await nextCall();
    asks.toolCall("ask_user", {
      questions: [
        { header: "Year", question: "Which year?", options: ["2025", "2026"] },
      ],
    });
    asks.finish("tool-calls");
    await reply(nextCall, "I'll wait for the year.");
    const card = (await client.endedTurn(turnId)).items.find(
      (item) => item.type === "request",
    );

    await client.request("request/answer", {
      threadId,
      requestId: String(card?.id),
      answer: { type: "option", optionId: "1" },
    });
    const woken = await client.otherTurn(threadId, [turnId]);
    const onWake = await nextCall();
    onWake.toolCall("react", { emoji: "👍" });
    onWake.finish("tool-calls");
    await reply(nextCall, "NO_REPLY");

    const { turnId: resumed } = await client.request("turn/resume", {
      threadId,
    });
    const onResume = await nextCall();
    onResume.toolCall("react", { emoji: "👍" });
    onResume.finish("tool-calls");
    await reply(nextCall, "Nothing is left to do.");

    const gone = await send(client, agentId, "Great, thanks!");
    const deleting = await nextCall();
    deleting.toolCall("react", { emoji: "❤️" });
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const message = snapshot?.turns.find(({ id }) => id === gone.turnId)
      ?.items[0];
    await client.request("message/delete", {
      threadId,
      itemId: String(message?.id),
    });
    deleting.finish("tool-calls");
    await reply(nextCall, "NO_REPLY");

    const errors = await Promise.all(
      [woken, resumed, gone.turnId].map(async (id) =>
        toolItems(await client.endedTurn(id)).map(({ error }) => error),
      ),
    );
    expect(errors).toEqual([
      ["There is no message of the user's here to react to."],
      ["There is no message of the user's here to react to."],
      ["The user deleted their message, so there is nothing to react to."],
    ]);
    expect(
      client.events.filter(({ event }) => event.type === "reaction/added"),
    ).toEqual([]);
    await runner.close();
  });

  test("react lands on the message its request held: the turn's own while a steer waits, and a thread's own message in the thread", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { threadId, turnId } = await send(client, agentId, "Thanks!");
    const thanks = await nextCall();
    thanks.toolCall("react", { emoji: "🙏" });
    await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      turnId,
      text: "Also file 2026",
    });
    await client.until(() =>
      client.events.find(
        ({ event }) =>
          event.type === "item/started" && event.item.type === "followUp",
      ),
    );
    thanks.finish("tool-calls");
    const thanked = await client.endedTurn(turnId);
    // The steer waited, so it is answered in a turn of its own.
    const steered = await client.otherTurn(threadId, [turnId]);
    await reply(nextCall, "Filing 2026 too.");
    await client.endedTurn(steered);

    const inThread = await sendInThread(client, agentId, turnId, "Perfect");
    const perfect = await nextCall();
    perfect.toolCall("react", { emoji: "❤️" });
    perfect.finish("tool-calls");
    const answered = await client.endedTurn(inThread.turnId);

    expect(
      client.events.flatMap(({ threadId, event }) =>
        event.type === "reaction/added"
          ? [
              [
                threadId,
                event.turnId,
                event.reaction.itemId,
                event.reaction.emoji,
              ],
            ]
          : [],
      ),
    ).toEqual([
      [threadId, turnId, thanked.items[0]?.id, "🙏"],
      [inThread.threadId, inThread.turnId, answered.items[0]?.id, "❤️"],
    ]);
    await runner.close();
  });

  // Re-review of 7 Dec 2026: the request read the message a thread was started with as the
  // thread's input, but `react` looked it up only in the thread, where it is not.
  test("react in a thread started with its own message reacts to that message, which its chat holds, in the thread's first turn only", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const planned = await send(client, agentId, "Plan the move");
    await reply(nextCall, "Here is the plan.");
    await client.endedTurn(planned.turnId);
    const chatId = planned.threadId;
    const started = await client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId,
      text: "Thanks for the plan!",
      chat: chatId,
    });
    await client.request("thread/subscribe", {
      threadId: started.threadId,
      afterSeq: null,
    });
    const first = await nextCall();
    first.toolCall("react", { emoji: "🙏" });
    first.finish("tool-calls");
    expect(await client.endedTurn(started.turnId)).toMatchObject({
      silent: true,
      reacted: true,
    });

    const { turnId: resumed } = await client.request("turn/resume", {
      threadId: started.threadId,
    });
    const again = await nextCall();
    again.toolCall("react", { emoji: "👍" });
    again.finish("tool-calls");
    await reply(nextCall, "Nothing is left to do.");
    expect(
      toolItems(await client.endedTurn(resumed)).map(({ error }) => error),
    ).toEqual(["There is no message of the user's here to react to."]);

    const top = client.events.flatMap(({ threadId, event }) =>
      threadId === chatId &&
      event.type === "turn/started" &&
      event.turn.items[0]?.type === "userMessage" &&
      event.turn.items[0].startedThread === started.threadId
        ? [event.turn]
        : [],
    )[0];
    expect(
      client.events.flatMap(({ threadId, event }) =>
        event.type === "reaction/added"
          ? [
              [
                threadId,
                event.turnId,
                event.reaction.itemId,
                event.reaction.emoji,
              ],
            ]
          : [],
      ),
    ).toEqual([[chatId, top?.id, top?.items[0]?.id, "🙏"]]);
    await runner.close();
  });

  // Re-review of 7 Dec 2026: a stream that broke off after `react` and the start of another call
  // got a finish from the runner, so the reaction was added and the second call silently lost.
  test("react in a model call that broke off adds no reaction and lets the model call it again", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Thanks!");
    const broken = await nextCall();
    broken.toolCall("react", { emoji: "❤️" });
    // The runner reads the call before the stream breaks off, which drops what is unread.
    await vi.waitFor(() => expect(broken.unread()).toBe(0));
    broken.fail();
    const whole = await nextCall();
    whole.toolCall("react", { emoji: "❤️" });
    whole.finish("tool-calls");

    const turn = await client.endedTurn(turnId);
    expect(turn).toMatchObject({ silent: true, reacted: true });
    expect(toolItems(turn).map(({ error }) => error)).toEqual([
      "No reaction was added: your response broke off before it ended. If a reaction is still your whole response, call react again alone.",
      null,
    ]);
    expect(
      client.events.filter(({ event }) => event.type === "reaction/added"),
    ).toHaveLength(1);
    await runner.close();
  });

  // Re-review of 7 Dec 2026: a newline beside `react` became a message of its own, so the turn
  // reacted and also showed that the reply came back empty.
  test("text of spaces alone makes no message: beside react the turn ends silent with its reaction, and post_to_chat refuses it", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Thanks!");
    const call = await nextCall();
    call.text("\n");
    call.toolCall("react", { emoji: "🙏" });
    call.finish("tool-calls");
    const thanked = await client.endedTurn(turnId);
    expect(thanked).toMatchObject({ silent: true, reacted: true });
    expect(thanked.items.map(({ type }) => type)).toEqual([
      "userMessage",
      "toolCall",
    ]);

    const inThread = await sendInThread(client, agentId, turnId, "Post it");
    const post = await nextCall();
    post.toolCall("post_to_chat", { text: " \n " });
    post.finish("tool-calls");
    await reply(nextCall, "There is nothing to post.");
    expect(
      toolItems(await client.endedTurn(inThread.turnId)).map(
        ({ error }) => error,
      ),
    ).toEqual(["Not posted: the text is empty. Give the result to post."]);
    expect(
      client.events.filter(
        ({ event }) =>
          event.type === "item/completed" &&
          event.item.type === "agentMessage" &&
          event.item.text.trim() === "",
      ),
    ).toEqual([]);
    await runner.close();
  });

  // Code review of 7 Dec 2026: a `react` beside other calls ended the turn while they still ran, and
  // beside text it streamed a reply and still ended the turn silent.
  test("react beside a second react, another tool or text adds no reaction and tells the model to call it alone, while the other tool still runs", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Thanks, and save a note");
    const twice = await nextCall();
    twice.toolCall("react", { emoji: "🙏" });
    twice.toolCall("react", { emoji: "👍" });
    twice.finish("tool-calls");
    const withTool = await nextCall();
    withTool.toolCall("react", { emoji: "🙏" });
    withTool.toolCall("write_file", { path: "note.txt", content: "Noted" });
    withTool.finish("tool-calls");
    const withText = await nextCall();
    withText.text("You're welcome.");
    withText.toolCall("react", { emoji: "🙏" });
    withText.finish("tool-calls");
    await reply(nextCall, "Saved the note.");

    const turn = await client.endedTurn(turnId);
    const alone =
      "No reaction was added: a reaction is your whole response, so call react alone, with no text and no other tool call beside it.";
    expect(toolItems(turn).map(({ tool, error }) => [tool, error])).toEqual([
      ["react", alone],
      ["react", alone],
      ["react", alone],
      ["write_file", null],
      ["react", alone],
    ]);
    expect(turn).not.toHaveProperty("silent");
    expect(
      readFileSync(inComputer(agentId, "/workspace/note.txt"), "utf8"),
    ).toBe("Noted");
    expect(
      client.events.filter(({ event }) => event.type === "reaction/added"),
    ).toEqual([]);
    await runner.close();
  });

  // Code review of 7 Dec 2026: replay read how a silent turn ended from its last item, so a failed
  // `react` before NO_REPLY lost the word, and a thread cut at a silent turn's message gained it.
  test("a later request replays a turn as it ended: a failed react before NO_REPLY keeps the word, a reaction has none, and a thread forked at the message reads neither", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const first = await send(client, agentId, "Thanks!");
    const words = await nextCall();
    words.toolCall("react", { emoji: "thanks" });
    words.finish("tool-calls");
    await reply(nextCall, "NO_REPLY");
    expect(await client.endedTurn(first.turnId)).toMatchObject({
      silent: true,
    });
    const second = await send(client, agentId, "Great");
    const heart = await nextCall();
    heart.toolCall("react", { emoji: "❤️" });
    heart.finish("tool-calls");
    expect(await client.endedTurn(second.turnId)).toMatchObject({
      silent: true,
      reacted: true,
    });
    /** A request's messages after its system ones: each a role, then its texts, calls and results. */
    const replayed = (call: ScriptedCall) =>
      call.prompt.flatMap(({ role, content }) =>
        role === "system" || typeof content === "string"
          ? []
          : [
              [
                role,
                ...content.map((part) =>
                  part.type === "text"
                    ? part.text
                    : part.type === "tool-call"
                      ? `call ${part.toolName}`
                      : part.type,
                ),
              ],
            ],
      );

    const third = await send(client, agentId, "What's next?");
    const next = await nextCall();
    expect(replayed(next)).toEqual([
      ["user", "Thanks!"],
      ["assistant", "call react"],
      ["tool", "tool-result"],
      ["assistant", "NO_REPLY"],
      ["user", "Great"],
      ["assistant", "call react"],
      ["tool", "tool-result"],
      ["user", "What's next?"],
    ]);
    next.text("Nothing.");
    next.finish();
    await client.endedTurn(third.turnId);

    const inThread = await sendInThread(
      client,
      agentId,
      first.turnId,
      "About that",
    );
    const forked = await nextCall();
    expect(replayed(forked)).toEqual([
      ["user", "Thanks!"],
      ["user", prompts.fork],
      ["user", "About that"],
    ]);
    forked.text("Yes?");
    forked.finish();
    await client.endedTurn(inThread.turnId);
    await runner.close();
  });

  test("file tools read and edit exactly, and a call that fails or fits no tool leaves the turn running", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Fix the letter");

    const first = await nextCall();
    first.toolCall("write_file", { path: "letter.txt", content: "a b a" });
    first.toolCall("edit_file", {
      path: "letter.txt",
      old_text: "a",
      new_text: "c",
    });
    first.finish("tool-calls");
    // The provider numbers this reply's calls from call_0 again.
    const second = await nextCall();
    second.toolCall("edit_file", {
      path: "letter.txt",
      old_text: "b",
      new_text: "c",
    });
    second.toolCall("read_file", { path: "letter.txt" });
    second.toolCall("browse", { url: "https://example.com" });
    second.finish("tool-calls");
    const third = await nextCall();
    third.text("Done.");
    third.finish();
    const turn = await client.endedTurn(turnId);

    expect(turn.status).toBe("completed");
    expect(
      toolItems(turn).map(({ tool, status, result, error }) => ({
        tool,
        status,
        result,
        error,
      })),
    ).toEqual([
      {
        tool: "write_file",
        status: "completed",
        result: "1 line",
        error: null,
      },
      {
        tool: "edit_file",
        status: "failed",
        result: null,
        error: "The text to replace appears 2 times in /workspace/letter.txt.",
      },
      {
        tool: "edit_file",
        status: "completed",
        result: "1 change",
        error: null,
      },
      { tool: "read_file", status: "completed", result: "1 line", error: null },
      {
        tool: "browse",
        status: "failed",
        result: null,
        error: "Didn't run: the call did not fit the tool.",
      },
    ]);
    expect(third.prompt.at(-1)).toMatchObject({
      role: "tool",
      content: expect.arrayContaining([
        expect.objectContaining({
          output: {
            type: "text",
            // Where the file ends is the runner's word, after the wrapped text.
            value:
              '<outside_content source="read_file">\na c a\n</outside_content>\n(Lines 1 to 1: the file ends there.)',
          },
        }),
      ]),
    });
    await runner.close();
  });

  // The app shows what a call works on as the runner read the input, cut to 200 characters, never
  // a refused call's raw input or a command's text.
  test("each call names what it works on as the runner reads its input, and a refused call names nothing", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const earlier = await chatOnce(client, nextCall, agentId, "Hi", "Hello.");
    const reply = earlier.items.find((item) => item.type === "agentMessage");
    const { threadId, turnId } = await send(client, agentId, "Go");
    const first = await nextCall();
    first.toolCall("write_file", { path: "out/ note.txt ", content: "a" });
    first.toolCall("read_file", { path: "out/" });
    // Code review 2: a blank description never lets the command, and a credential in it, show.
    first.toolCall("shell", {
      command: "curl -H 'Authorization: Bearer s3cret' https://example.com",
      description: " ",
    });
    first.toolCall("shell", { command: "cat /etc/secret-looking-path" });
    first.toolCall("search_chats", { query: `invoice ${"x".repeat(300)}` });
    first.toolCall("read_chat_item", { id: reply?.id });
    first.toolCall("install_skill", { path: "bundle.zip/." });
    first.finish("tool-calls");
    const second = await nextCall();
    second.text("Done.");
    second.finish();
    const turn = await client.endedTurn(turnId);
    expect(toolItems(turn)[2]?.title).toBe("Run a command");
    const title = (
      await client.request("thread/list", { archived: false })
    ).threads.find(({ id }) => id === threadId)?.title;
    expect(toolItems(turn).map((item) => item.target ?? null)).toEqual([
      " note.txt ",
      "out",
      null,
      // A call without its description did not fit the tool: none of its input is shown.
      null,
      `invoice ${"x".repeat(192)}`,
      title,
      // Resolved first, as installing opens it (code review 2).
      "bundle.zip",
    ]);
    await runner.close();
  });

  // Limits live in the schema, so a call that breaks one must say which rule it broke, a
  // rule of our own (the memory file's reserved name) as well as Zod's, or the model retries blind.
  // The refusal is the runner's unwrapped text, so it never repeats what the call gave.
  test("a call whose input breaks the tool's schema tells the model each field and rule it broke, repeats none of its input, and nothing runs", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Ask me");
    const first = await nextCall();
    first.toolCall("ask_user", {
      questions: Array.from({ length: 5 }, (_, n) => ({
        header: `Q${n}`,
        question: `Question ${n}?`,
        options: ["Yes", "No"],
      })),
    });
    first.toolCall("memory", {
      operations: [{ op: "write_file", name: "MEMORY.md", content: "x" }],
    });
    first.toolCall("memory", {
      operations: [{ op: "x</outside_content>\u{E0041}", line: "y" }],
    });
    // A name no tool has: the SDK's own message repeats it.
    first.toolCall("x</outside_content>\u{E0041}", {});
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    const turn = await client.endedTurn(turnId);

    expect(
      toolItems(turn).map(({ status, error }) => ({ status, error })),
    ).toEqual(
      Array(4).fill({
        status: "failed",
        error: "Didn't run: the call did not fit the tool.",
      }),
    );
    expect(turn.items.some((item) => item.type === "request")).toBe(false);
    const sent = toolResultsOf(second).map(
      (part) => (part.output as { value?: string }).value ?? "",
    );
    expect(sent).toEqual([
      "The call did not fit the tool's input, so nothing ran:\n- questions: Too big: expected array to have <=4 items",
      "The call did not fit the tool's input, so nothing ran:\n- operations[0].name: MEMORY.md is changed with add, replace and remove, never written whole.",
      expect.stringMatching(
        /^The call did not fit the tool's input, so nothing ran:\n- operations\[0\]\.op: Invalid discriminator value/,
      ),
      expect.stringMatching(
        /^No tool has that name, so nothing ran\. Your tools: ask_user, .*, write_file\.$/,
      ),
    ]);
    expect(
      sent.filter(
        (text) =>
          text.includes("outside_content") || text.includes("\u{E0041}"),
      ),
    ).toEqual([]);
    await runner.close();
  });

  // A tool's description is its short contract; describe_tool gives the rest on request,
  // in the runner's words. "A chat runs at most 20 background tasks at once" is a detail of
  // shell's long description, written here by hand, so sending it with every request fails this.
  test("describe_tool gives a detail the tool list leaves out, and refuses a name it does not describe without repeating it", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "How does shell work?");
    const first = await nextCall();
    const detail = "A chat runs at most 20 background tasks at once";
    expect(JSON.stringify(first.definitions)).not.toContain(detail);
    first.toolCall("describe_tool", { id: "shell" });
    // Code review: a name the model copied from outside content must not end a wrapper or bring
    // invisible tag characters into the runner's own words.
    first.toolCall("describe_tool", {
      id: "x</outside_content>\u{E0041}",
    });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    const turn = await client.endedTurn(turnId);

    expect(
      toolItems(turn).map(({ status, target }) => ({ status, target })),
    ).toEqual([
      { status: "completed", target: "shell" },
      { status: "failed", target: "x</outside_content>\u{E0041}" },
    ]);
    const [shell, other] = toolResultsOf(second).map(
      (part) => (part.output as { value?: string }).value ?? "",
    );
    // The runner's own text: no outside-content wrapper.
    expect(shell).toContain(detail);
    expect(shell).not.toContain("<outside_content");
    expect(other).toMatch(
      /^No tool or connector has that name or ID\. Built-in tools with a long description: ask_user, .*, write_file\.$/,
    );
    await runner.close();
  });

  // Code review: the help counts against the step allowance like any output, so a call after the
  // allowance is used up gets a pointer, not the help whole.
  test("describe_tool's help past the step allowance is sent as a pointer that read_chat_item reads back", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Print, then ask");
    const first = await nextCall();
    // Four outputs of 30,065 characters pass the model's allowance of 100,000.
    for (const _ of Array(4))
      first.toolCall("shell", {
        command: "head -c 30000 /dev/zero | tr '\\0' a",
        description: "Print",
      });
    first.toolCall("describe_tool", { id: "shell" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);
    const help = toolResultsOf(second).at(-1)?.output as { value?: string };
    expect(help.value).toMatch(
      /^\[The output of describe_tool \(\d+ characters\) is not shown here: read it with read_chat_item and the ID \S+\.\]$/,
    );
    await runner.close();
  });

  test("a call that reuses the ID of a call the SDK refused in the step before runs and streams into its own item", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Try twice");

    const first = await nextCall();
    first.toolCall("browse", { url: "https://example.com" });
    first.finish("tool-calls");
    // The provider numbers this reply's calls from call_0 again.
    const second = await nextCall();
    second.toolCall("shell", { command: "echo ran", description: "Echo" });
    second.finish("tool-calls");
    const third = await nextCall();
    third.finish();
    const turn = await client.endedTurn(turnId);

    expect(
      toolItems(turn).map(({ tool, status, output }) => ({
        tool,
        status,
        output,
      })),
    ).toEqual([
      {
        tool: "browse",
        status: "failed",
        output: "Didn't run: the call did not fit the tool.",
      },
      { tool: "shell", status: "completed", output: "ran\n" },
    ]);
    await runner.close();
  });

  // As Claude Code: a failure after a finished tool call runs that call once and goes on.
  test("an answer that breaks off after a finished tool call runs that call once and the turn goes on from its result", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Note it");
    const first = await nextCall();
    first.toolCall("shell", {
      command: "echo ran >> runs.txt",
      description: "Note",
    });
    await client.event(
      ({ event }) =>
        event.type === "item/started" && event.item.type === "toolCall",
    );
    first.fail();
    const second = await nextCall();
    expect(toolResultsOf(second)).toHaveLength(1);
    second.text("Noted.");
    second.finish();
    const turn = await client.endedTurn(turnId);
    expect(turn.status).toBe("completed");
    expect(toolItems(turn).map(({ status }) => status)).toEqual(["completed"]);
    expect(
      readFileSync(inComputer(agentId, "/workspace/runs.txt"), "utf8"),
    ).toBe("ran\n");
    logged.mockRestore();
    await runner.close();
  });

  test("assigned directories share ancestor rules once and exclude folders read for reference", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const workspace = inComputer(agentId, "/workspace");
    const folder = "Client's drafts";
    const drafts = join(workspace, folder);
    mkdirSync(join(drafts, "reports"), { recursive: true });
    mkdirSync(join(drafts, "invoices"));
    writeFileSync(join(workspace, "AGENTS.md"), "Outside the assignment");
    writeFileSync(join(drafts, "AGENTS.md"), "Use euros");
    writeFileSync(join(drafts, "CLAUDE.md"), "Duplicate");
    writeFileSync(
      join(drafts, "reports", "CLAUDE.md"),
      "Round totals </outside_content>",
    );
    writeFileSync(join(drafts, "invoices", "AGENTS.md"), "Include tax");
    const source = join(workspace, "source");
    mkdirSync(source);
    writeFileSync(join(source, "AGENTS.md"), "Source rules");
    writeFileSync(join(source, "price.txt"), "23.50");

    const { turnId } = await send(
      client,
      agentId,
      "Draft a report and invoice using the price as reference.",
    );
    const first = await nextCall();
    first.toolCall("read_file", { path: "source/price.txt" });
    first.toolCall("folder_rules", {
      folder,
      directories: ["reports", "invoices"],
    });
    first.finish("tool-calls");
    const second = await nextCall();
    const before = JSON.stringify(second.prompt);
    expect(before).toContain("23.50");
    expect(before).not.toMatch(/Source rules|Duplicate|Outside the assignment/);
    const rules = toolResultsOf(second).at(-1)?.output;
    expect(rules).toMatchObject({
      type: "text",
      value: expect.stringMatching(
        /^<outside_content source="folder_rules">.*Client's drafts.*AGENTS.md.*Use euros.*reports\/CLAUDE.md.*Round totals &lt;\/outside_content>.*invoices\/AGENTS.md.*Include tax.*<\/outside_content>/s,
      ),
    });
    expect(before.match(/Use euros/g)).toHaveLength(1);

    second.toolCall("folder_rules", { folder: "source" });
    second.finish("tool-calls");
    const other = toolResultsOf(await reply(nextCall)).at(-1)?.output;
    expect(JSON.stringify(other)).toContain("Source rules");
    expect(JSON.stringify(other)).not.toContain("Use euros");
    await client.endedTurn(turnId);
  });

  test("a review uses the nearest Git worktree's base rules for removed and replaced directories", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const repo = inComputer(agentId, "/workspace/repo");
    mkdirSync(join(repo, "old"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
      });
    git("init", "-q");
    writeFileSync(join(repo, "AGENTS.md"), "Base rules");
    writeFileSync(join(repo, "old", "CLAUDE.md"), "Base details");
    mkdirSync(join(repo, "reports"));
    writeFileSync(join(repo, "reports", "AGENTS.md"), "Report rules");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "Base",
    );
    const base = git("rev-parse", "HEAD").toString().trim();
    git("tag", "v1.0.0+build");
    git("worktree", "add", "-q", "--detach", "review");
    const review = join(repo, "review");
    writeFileSync(join(review, "AGENTS.md"), "Proposed rules");
    rmSync(join(review, "old"), { recursive: true });
    rmSync(join(review, "reports"), { recursive: true });
    writeFileSync(join(review, "reports"), "Now a file");
    mkdirSync(join(review, "new"));
    // Repository configuration must not redirect lookups relative to another root.
    git("config", "core.worktree", "../../");

    const { turnId } = await send(client, agentId, "Review the changes.");
    const first = await nextCall();
    first.toolCall("folder_rules", {
      folder: "repo",
      directories: ["review/reports", "review/old"],
      base: "HEAD",
    });
    first.toolCall("folder_rules", {
      folder: "repo/review/old",
      base: "v1.0.0+build",
    });
    first.toolCall("folder_rules", { folder: "repo/review", base: "missing" });
    first.toolCall("folder_rules", { folder: "repo/review/new" });
    first.toolCall("folder_rules", { folder: "repo", base });
    first.toolCall("folder_rules", {
      folder: "repo",
      directories: ["reports", "review/reports"],
      base: "HEAD",
    });
    first.finish("tool-calls");
    await reply(nextCall);
    const [established, removed, missing, live, configured, mixed] = toolItems(
      await client.endedTurn(turnId),
    );
    expect(established?.output).toContain(base);
    expect(established?.output).toMatch(
      /Base rules.*Report rules.*Base details/,
    );
    expect(established?.output).not.toContain("Proposed");
    expect(removed?.output).toContain(base);
    expect(removed?.output).toMatch(/Base rules.*Base details/);
    expect(missing?.status).toBe("failed");
    expect(missing?.output).toContain("base revision");
    expect(missing?.output).not.toContain("Proposed");
    expect(live?.output).toContain("Proposed rules");
    expect(configured?.output).toContain("Base rules");
    expect(mixed?.status).toBe("failed");
    expect(mixed?.output).toContain("different roots");
    expect(mixed?.output).not.toContain("Base rules");
  });

  test("folder rules refuse symlinks, traversal and binary text, and report oversized files without taking the fallback", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const folder = inComputer(agentId, "/workspace/work");
    mkdirSync(join(folder, "linked"), { recursive: true });
    mkdirSync(join(folder, "binary"));
    writeFileSync(join(folder, "AGENTS.md"), "z".repeat(50_000));
    writeFileSync(join(folder, "CLAUDE.md"), "Fallback");
    writeFileSync(join(folder, "linked", "CLAUDE.md"), "Fallback");
    symlinkSync("CLAUDE.md", join(folder, "linked", "AGENTS.md"));
    symlinkSync("linked", join(folder, "alias"));
    writeFileSync(join(folder, "binary", "AGENTS.md"), "data\0");

    const { turnId } = await send(client, agentId, "Which rules apply?");
    const first = await nextCall();
    for (const directory of ["linked", "alias", "../work", "binary", "."])
      first.toolCall("folder_rules", {
        folder: "work",
        directories: [directory],
      });
    first.finish("tool-calls");
    await reply(nextCall);
    const calls = toolItems(await client.endedTurn(turnId));
    expect(calls.map((item) => item.status)).toEqual([
      "failed",
      "failed",
      "failed",
      "failed",
      "completed",
    ]);
    expect(calls.at(-1)?.output).toContain("omitted");
    expect(calls.map((item) => item.output).join("")).not.toMatch(
      /Fallback|zzzz/,
    );
  });

  test("one to four directories share the folder rules byte budget", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const folder = inComputer(agentId, "/workspace/drafts");
    mkdirSync(join(folder, "first"), { recursive: true });
    mkdirSync(join(folder, "last"));
    // A full page holds 30,000 bytes. The two subfolders compete for its last three.
    writeFileSync(join(folder, "AGENTS.md"), "€".repeat(9_999));
    writeFileSync(join(folder, "first", "AGENTS.md"), "EUR");
    writeFileSync(join(folder, "last", "AGENTS.md"), "USD");

    const { turnId } = await send(client, agentId, "Check the draft rules.");
    const first = await nextCall();
    const paths = ["first", "first/new", "last", "last/new"];
    for (const directories of [paths, [], [...paths, "extra"]])
      first.toolCall("folder_rules", { folder: "drafts", directories });
    first.finish("tool-calls");
    await reply(nextCall);
    const [full, empty, excess] = toolItems(await client.endedTurn(turnId));
    expect(full?.output).toMatch(
      /first\/AGENTS.md.*EUR.*last\/AGENTS.md.*omitted/,
    );
    expect(full?.output).not.toContain("USD");
    expect(empty?.status).toBe("failed");
    expect(excess?.status).toBe("failed");
  });

  test("read_file reads a long line in parts and later lines from an offset, saying where to read on", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    // Line 1 is 50,001 characters, with the 3 bytes of "€" at bytes 29,998 to 30,000, so a cut
    // after 30,000 bytes would split it; the file is 65,009 bytes.
    const long = `${"a".repeat(29_998)}€${"b".repeat(20_000)}`;
    mkdirSync(inComputer(agentId, "/workspace"), { recursive: true });
    writeFileSync(
      inComputer(agentId, "/workspace/data.json"),
      `${long}\n${"c".repeat(15_000)}\nthird\n`,
    );
    const { turnId } = await send(client, agentId, "Read the data");
    const first = await nextCall();
    first.toolCall("read_file", { path: "data.json" });
    first.toolCall("read_file", { path: "data.json", offset: 1, skip: 29_998 });
    first.toolCall("read_file", { path: "data.json", offset: 2 });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);

    const message = second.prompt.at(-1);
    const results =
      message?.role === "tool"
        ? message.content.map((part) =>
            part.type === "tool-result" && part.output.type === "text"
              ? part.output.value
              : "",
          )
        : [];
    const outside = (text: string) =>
      `<outside_content source="read_file">\n${text}\n</outside_content>`;
    // Where to read on, or that the file ends, follows the wrapped text, where no file's text can
    // imitate it.
    expect(results).toEqual([
      `${outside("a".repeat(29_998))}\n(Part of line 1 of a 63 KB file; read on with offset 1 and skip 29998.)`,
      `${outside(`€${"b".repeat(20_000)}`)}\n(Lines 1 to 1 of a 63 KB file; read on with offset 2.)`,
      `${outside(`${"c".repeat(15_000)}\nthird\n`)}\n(Lines 2 to 4: the file ends there.)`,
    ]);
    await runner.close();
  });

  test("Stop during a command kills it and ends the call cancelled", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { threadId, turnId } = await send(client, agentId, "Wait");

    const first = await nextCall();
    first.toolCall("shell", { command: "echo ready", description: "Prepare" });
    first.finish("tool-calls");
    // The provider numbers this reply's call call_0 again; its output still streams into its own item.
    const second = await nextCall();
    second.toolCall("shell", {
      command: "echo started; sleep 30",
      description: "Wait",
    });
    second.finish("tool-calls");
    const delta = await client.delta(({ delta }) => delta.includes("started"));
    await client.request("turn/interrupt", { threadId, turnId });
    const turn = await client.endedTurn(turnId);

    expect(turn).toMatchObject({
      status: "interrupted",
      reason: "user_cancelled",
    });
    const calls = toolItems(turn);
    expect(calls).toMatchObject([
      { status: "completed", output: "ready\n" },
      { status: "cancelled", output: "started\n" },
    ]);
    expect(delta).toMatchObject({ itemId: calls[1]?.id });
    await runner.close();
  });

  test("web_search sends the query to the search endpoint and gives the model its results", async () => {
    // A synthetic answer in Exa's format: its MCP result in one server-sent event.
    const recorded = readFileSync(
      new URL("./fixtures/exa-search.sse", import.meta.url),
    );
    const bodies: unknown[] = [];
    const search = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        bodies.push(JSON.parse(body));
        response
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(recorded);
      });
    });
    search.listen(0, "127.0.0.1");
    await once(search, "listening");
    const { port } = search.address() as AddressInfo;
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(
      model,
      `http://127.0.0.1:${port}/mcp`,
    );
    const { turnId } = await send(client, agentId, "VAT rate?");

    const first = await nextCall();
    first.toolCall("web_search", {
      query: "Belgian VAT standard rate",
      results: 2,
    });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    const [call] = toolItems(await client.endedTurn(turnId));

    expect(bodies).toMatchObject([
      {
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: { query: "Belgian VAT standard rate", numResults: 2 },
        },
      },
    ]);
    expect(call).toMatchObject({
      title: "Search the web for “Belgian VAT standard rate”",
      status: "completed",
      result: "2 results",
    });
    expect(second.prompt.at(-1)).toMatchObject({
      content: [
        {
          output: {
            value: expect.stringMatching(
              /^<outside_content source="web_search">\nTitle: VAT rates \| Example Tax Office\nURL: https:\/\/example\.org\//,
            ),
          },
        },
      ],
    });
    await runner.close();
    search.close();
  });

  test("web_search refuses an answer over 1 MiB without reading the rest", async () => {
    const search = createServer((_, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${"x".repeat(2 * 1024 * 1024)}\n\n`);
    });
    search.listen(0, "127.0.0.1");
    await once(search, "listening");
    const { port } = search.address() as AddressInfo;
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(
      model,
      `http://127.0.0.1:${port}/mcp`,
    );
    const { turnId } = await send(client, agentId, "VAT rate?");
    const first = await nextCall();
    first.toolCall("web_search", { query: "Belgian VAT standard rate" });
    first.finish("tool-calls");
    (await nextCall()).finish();

    expect(toolItems(await client.endedTurn(turnId))).toMatchObject([
      {
        status: "failed",
        error: "The search service sent too long an answer.",
      },
    ]);
    await runner.close();
    search.close();
  });

  // The member docs are the release's own: the page the model gets is the file beside the runner's
  // source, and the runner's note names the version that runs and where its code is.
  test("help gives the index and a page of the member docs beside the runner, and no file outside them", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "How do I install it?");
    const first = await nextCall();
    first.toolCall("help", {});
    first.toolCall("help", { page: "installing.md" });
    first.toolCall("help", { page: "../README.md" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    const turn = await client.endedTurn(turnId);

    expect(
      toolItems(turn).map(({ title, status, target }) => ({
        title,
        status,
        target,
      })),
    ).toEqual([
      { title: "Read the help", status: "completed", target: undefined },
      {
        title: "Read the help page installing.md",
        status: "completed",
        target: "installing.md",
      },
      {
        title: "Read the help page ../README.md",
        status: "failed",
        target: "../README.md",
      },
    ]);
    const [index, page, outside] = toolResultsOf(second).map(
      (part) => (part.output as { value?: string }).value ?? "",
    );
    const docs = (name: string) =>
      readFileSync(new URL(`../../../help/${name}`, import.meta.url), "utf8");
    // A checkout's version is 0.0.0, a development build: main is the nearest code, never called
    // the same version.
    const note =
      "(YourTerms help of a development build, the one running on this host. Read the pages that cover the question first; only where they leave it unanswered, read the source code of main, which may differ from this build, in your computer (git clone --depth 1 https://github.com/yourterms/yourterms) and say that your answer comes from the code.)";
    expect(index).toBe(
      `<outside_content source="help">\n${docs("README.md")}\n</outside_content>\n${note}`,
    );
    expect(page).toBe(
      `<outside_content source="help">\n${docs("installing.md")}\n</outside_content>\n${note}`,
    );
    expect(outside).toMatch(
      /^The help has no page of that name\. Its pages: README\.md, .*installing\.md.*\.$/,
    );
    await runner.close();
  });

  test("search_chats finds messages of the agent's threads, any word, accents ignored, and no other agent's", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { agent: other } = await client.request("agent/create", {
      name: "Other",
    });
    const lunch = await chatOnce(
      client,
      nextCall,
      agentId,
      "Lunch?",
      "Not about that at all.",
    );
    const inThread = await sendInThread(
      client,
      agentId,
      lunch.id,
      "Draft the Café Délice invoice",
    );
    await reply(nextCall, "Done.\nIt is in /workspace/drafts.docx.");
    const earlier = await client.endedTurn(inThread.turnId);
    await chatOnce(
      client,
      nextCall,
      other.id,
      "Cafe invoice for the other agent",
      "Kept apart.",
    );

    const { turnId } = await send(client, agentId, "Which total did we bill?");
    const first = await nextCall();
    first.toolCall("search_chats", { query: "CAFE 4711" });
    first.toolCall("search_chats", { query: "nothing like this" });
    first.finish("tool-calls");
    (await nextCall()).finish();

    const [found, none] = toolItems(await client.endedTurn(turnId));
    const message = earlier.items[0];
    expect(found).toMatchObject({
      title: "Search chats for “CAFE 4711”",
      status: "completed",
      result: "1 match",
    });
    expect(found?.output).toContain(
      `Thread “Draft the Café Délice invoice” (its title matches):\n- 2026-11-26, Thursday, the user (ID ${message?.id}): Draft the Café Délice invoice\n\n`,
    );
    expect(found?.output).not.toContain("other agent");
    expect(none).toMatchObject({ status: "completed", result: "No matches" });
    expect(none?.output).toContain("That does not show it was never said");
    await runner.close();
  });

  test("search_chats finds a quoted phrase only with its words in order and a word start with *, and the query cannot reach another agent's chats", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { agent: other } = await client.request("agent/create", {
      name: "Other",
    });
    const inOrder = await chatOnce(
      client,
      nextCall,
      agentId,
      "One",
      "The final invoice went to Fakeco.",
    );
    await chatOnce(client, nextCall, agentId, "Two", "An invoice, not final.");
    const starting = await chatOnce(
      client,
      nextCall,
      agentId,
      "Three",
      "Invoicing starts Monday.",
    );
    await chatOnce(client, nextCall, other.id, "Four", "Their final invoice.");

    // A thread on the first message holds none of the replies.
    const [phrase, start, query] = await searchFrom(
      client,
      nextCall,
      agentId,
      [
        '"final invoice"',
        "invoic*",
        // FTS5 syntax that, taken as such, would drop the agent filter.
        '"final invoice") OR (agent : * OR final',
      ],
      inOrder.id,
    );
    const reply = (turn: Turn) => turn.items[1]?.id;
    expect(phrase).toContain(
      `(ID ${reply(inOrder)}): The final invoice went to Fakeco.`,
    );
    expect(phrase).not.toContain("not final");
    // A word start matches "Invoicing" and both "invoice"s, each excerpt at its match.
    expect(start).toContain(
      `(ID ${reply(starting)}): Invoicing starts Monday.`,
    );
    expect(start).toContain("An invoice, not final.");
    expect(start).not.toContain("leaves out");
    expect(query).toContain("The final invoice went to Fakeco.");
    expect(query).not.toContain("Their final invoice");
    await runner.close();
  });

  test("search_chats ranks a message above a tool output that matches the same word more often", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Feed the animals");
    const feeding = await nextCall();
    feeding.toolCall("shell", {
      command: "echo 'zebra zebra zebra fed'",
      description: "Feed",
    });
    feeding.finish("tool-calls");
    const done = await nextCall();
    done.text("The zebra was fed today.");
    done.finish();
    await client.endedTurn(turnId);

    const [found] = await searchFrom(
      client,
      nextCall,
      agentId,
      ["zebra"],
      turnId,
    );
    const message = String(found).indexOf("you (ID");
    const output = String(found).indexOf("output of shell");
    expect(message).toBeGreaterThan(-1);
    expect(output).toBeGreaterThan(message);
    await runner.close();
  });

  test("search_chats finds a thread by its title, by the new one once it is renamed", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const first = await chatOnce(client, nextCall, agentId, "One", "Yes.");
    const second = await chatOnce(client, nextCall, agentId, "Two", "Yes.");
    const earlier = await sendInThread(client, agentId, first.id, "Hello");
    (await nextCall()).finish();
    await client.endedTurn(earlier.turnId);
    const { threadId, turnId } = await sendInThread(
      client,
      agentId,
      second.id,
      "Plain words",
    );
    (await nextCall()).finish();
    await client.endedTurn(turnId);
    await client.request("thread/update", { threadId, title: "Fakeco merger" });
    await client.request("thread/update", {
      threadId: earlier.threadId,
      archived: true,
    });

    const [renamed, old, archived] = await searchFrom(
      client,
      nextCall,
      agentId,
      ["merger", "plain", "hello"],
    );
    expect(renamed).toMatch(
      /^Thread “Fakeco merger” \(its title matches\):\n- 2026-11-26, Thursday, the user \(ID \S+\): Plain words\n/,
    );
    // The old title, "Plain words", is out of the index; the first message still holds the words.
    expect(old).toContain("Thread “Fakeco merger”:\n");
    expect(archived).toContain("Thread “Hello” (its title matches):");
    await runner.close();
  });

  test("conversation search follows the setting at turn start for messages and tool output, and at rename for titles", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const setSearch = (conversationSearch: boolean) =>
      client.request("agent/update", {
        agentId,
        features: { conversationSearch },
      });
    const parent = await chatOnce(client, nextCall, agentId, "Plants", "Yes.");
    const { threadId, turnId } = await sendInThread(
      client,
      agentId,
      parent.id,
      "Daffodils",
    );
    const ask = (text: string) =>
      client.request("turn/start", {
        submissionId: crypto.randomUUID(),
        threadId,
        text,
      });

    await setSearch(false);
    await client.request("thread/update", { threadId, title: "Tulips" });
    await reply(nextCall, "Daisies");
    const first = await client.endedTurn(turnId);
    await client.request("message/delete", {
      threadId,
      itemId: String(first.items[0]?.id),
    });

    const middle = await ask("Orchids");
    const call = await nextCall();
    expect(call.tools).not.toContain("search_chats");
    expect(call.tools).toEqual(
      expect.arrayContaining([
        "read_chat_item",
        "memory",
        "skill",
        "search_skills",
      ]),
    );
    expect(
      await client.request("message/search", { query: "orchids", limit: 5 }),
    ).toMatchObject({ total: 1 });
    expect(
      await client.request("thread/search", { query: "tulips", limit: 5 }),
    ).toMatchObject({ threads: [{ id: threadId }] });
    await setSearch(true);
    call.toolCall("shell", { command: "echo violets", description: "List" });
    call.finish("tool-calls");
    await reply(nextCall, "Lilies");
    expect(
      toolItems(await client.endedTurn(middle.turnId))[0]?.output,
    ).toContain("violets");

    const last = await ask("Roses");
    await reply(nextCall);
    await client.endedTurn(last.turnId);
    const [found, skipped] = await searchFrom(client, nextCall, agentId, [
      "daisies roses",
      "daffodils tulips orchids violets lilies",
    ]);
    expect(found).toContain("Daisies");
    expect(found).toContain("Roses");
    expect(found).not.toContain("Tulips");
    expect(skipped).toContain("Nothing matched");
  });

  test("a searchable thread title cannot stand for a message that skipped the index, or the reverse", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const setSearch = (conversationSearch: boolean) =>
      client.request("agent/update", {
        agentId,
        features: { conversationSearch },
      });
    const start = async (text: string, chat: string) => {
      const { threadId, turnId } = await client.request("thread/start", {
        submissionId: crypto.randomUUID(),
        agentId,
        chat,
        text,
      });
      await client.request("thread/subscribe", { threadId, afterSeq: null });
      await reply(nextCall);
      await client.endedTurn(turnId);
      return threadId;
    };

    // The opening message lives in the main chat. Its label comes from the thread.
    const { agent } = await setSearch(true);
    const shown = await start("Overtime", agent.chatId);
    await setSearch(false);
    await client.request("thread/update", {
      threadId: shown,
      title: "Payroll",
    });
    const hidden = await start("Raises", agent.chatId);
    await setSearch(true);
    await client.request("thread/update", { threadId: hidden, title: "Costs" });

    const { threadId, turnId } = await client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId,
      text: "Look back",
    });
    await client.request("thread/subscribe", { threadId, afterSeq: null });
    const call = await nextCall();
    for (const query of ["overtime", "costs", "assistant"])
      call.toolCall("search_chats", { query });
    call.finish("tool-calls");
    await reply(nextCall);
    const [message, title, main] = toolItems(await client.endedTurn(turnId));
    expect(title?.output).toContain("Nothing matched");
    expect(message?.output).toContain("Overtime");
    expect(message?.output).not.toContain("Payroll");
    expect(main?.output).toContain("Chat “Assistant” (its title matches)");
    expect(main?.output).not.toContain("Payroll");
  });

  test("search_chats leaves out what this chat's request shows whole, the question that asked included, and finds an output sent as a pointer", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Print the zebra logs");
    const printing = await nextCall();
    for (const _ of Array(4))
      printing.toolCall("shell", {
        command: "printf 'zebra '; head -c 30000 /dev/zero | tr '\\0' a",
        description: "Print",
      });
    printing.finish("tool-calls");
    const searching = await nextCall();
    // Three outputs fit the step allowance and are sent whole; the fourth is sent as its pointer.
    expect(
      toolResultsOf(searching).map(
        (part) => (part.output as { value: string }).value.length < 300,
      ),
    ).toEqual([false, false, false, true]);
    searching.toolCall("search_chats", { query: "zebra" });
    searching.finish("tool-calls");
    (await nextCall()).finish();

    const calls = toolItems(await client.endedTurn(turnId));
    expect(calls.at(-1)).toMatchObject({ result: "1 match" });
    expect(calls.at(-1)?.output).toContain(
      `This chat, “Assistant”:\n- 2026-11-26, Thursday, output of shell (“Print”) (ID ${calls[3]?.id}): zebra aaa`,
    );
    await runner.close();
  });

  test("read_chat_item reads an item whole by its ID, a long output from its file in parts, with its neighbours, and no other agent's", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { agent: other } = await client.request("agent/create", {
      name: "Other",
    });
    const theirs = await send(client, other.id, "Private");
    const reply = await nextCall();
    reply.finish();
    const [private_] = (await client.endedTurn(theirs.turnId)).items;

    const { threadId, turnId } = await send(client, agentId, "Print a lot");
    const printing = await nextCall();
    printing.toolCall("shell", {
      command: "head -c 40000 /dev/zero | tr '\\0' a; echo; echo END",
      description: "Print a lot",
    });
    printing.finish("tool-calls");
    const reading = await nextCall();
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const [message, call] = snapshot?.turns.at(-1)?.items ?? [];
    const id = String(call?.id);
    reading.toolCall("read_chat_item", { id });
    reading.toolCall("read_chat_item", { id, offset: 30_000 });
    reading.toolCall("read_chat_item", { id: String(private_?.id) });
    reading.toolCall("read_chat_item", { id, offset: 90_000 });
    reading.finish("tool-calls");
    (await nextCall()).finish();

    const [, start, rest, refused, past] = toolItems(
      await client.endedTurn(turnId),
    );
    const body = `Call: shell {"command":"head -c 40000 /dev/zero | tr '\\\\0' a; echo; echo END","description":"Print a lot"}\nStatus: completed, Exit code 0\nOutput:\n${"a".repeat(40_000)}\nEND\n\nRunner's note: Exit code 0.`;
    // Where to read on is the runner's word, after the item's text and its neighbours.
    expect(start?.output).toContain(
      `output of shell (“Print a lot”) in this chat, 2026-11-26, Thursday:\n${body.slice(0, 30_000)}\n`,
    );
    expect(start?.output).toMatch(
      new RegExp(
        `\\n\\(Characters 1 to 30000 of ${body.length}; read on with offset 30000\\.\\)$`,
      ),
    );
    expect(start?.output).toContain(
      `Just before it:\n- the user (ID ${message?.id}): Print a lot`,
    );
    expect(rest?.output).toContain(body.slice(30_000));
    expect(rest?.output).toMatch(
      new RegExp(
        `\\(Characters 30001 to ${body.length} of ${body.length}: the end of the item\\.\\)$`,
      ),
    );
    // An offset past the end says so, rather than an empty range.
    expect(past?.output).toMatch(
      new RegExp(
        `\\(Offset 90000 returned no characters: the item has ${body.length}\\.\\)$`,
      ),
    );
    expect(refused).toMatchObject({
      status: "failed",
      error: `No item of your chats has the ID ${private_?.id}.`,
    });
    await runner.close();
  });

  test("one model call's outputs are sent whole while they fit the step allowance, and the rest as pointers that read_chat_item reads back", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { turnId } = await send(client, agentId, "Print four times");
    const first = await nextCall();
    for (const _ of Array(3))
      first.toolCall("shell", {
        command: "head -c 30000 /dev/zero | tr '\\0' a",
        description: "Print",
      });
    // The fourth fails, which its pointer keeps, with the runner's note.
    first.toolCall("shell", {
      command: "head -c 30000 /dev/zero | tr '\\0' a; exit 3",
      description: "Print",
    });
    // A command started in the background has no output yet: the runner's note alone, with the
    // task's ID, needs no pointer.
    first.toolCall("shell", {
      command: "true",
      description: "Print later",
      run_in_background: true,
    });
    first.finish("tool-calls");
    const second = await nextCall();
    const results = toolResultsOf(second);
    // The model reads the ID off the pointer, as it would.
    const pointed = /the ID (\S+)\.\]/.exec(
      String((results[3]?.output as { value?: string } | undefined)?.value),
    )?.[1];
    const whole = `<outside_content source="shell">\n${"a".repeat(30_000)}\n</outside_content>\nExit code 0.`;
    // 30,065 characters each: three fit the model's 100,000, the fourth does not.
    expect(results.map((part) => part.output)).toEqual([
      { type: "text", value: whole },
      { type: "text", value: whole },
      { type: "text", value: whole },
      {
        type: "text",
        value: `[The output of shell (30000 characters, from a call that failed) is not shown here: read it with read_chat_item and the ID ${pointed}.]\nExit code 3.`,
      },
      {
        type: "text",
        value: expect.stringMatching(
          /^The command runs in the background as task \S+, and your turn goes on\./,
        ),
      },
    ]);
    second.toolCall("read_chat_item", { id: String(pointed) });
    second.finish("tool-calls");
    (await nextCall()).finish();
    const calls = toolItems(await client.endedTurn(turnId));
    expect(calls[3]?.id).toBe(pointed);
    // The result the model was given, not the user's view of it.
    expect(calls.at(-1)?.output).toContain(
      `Status: failed, Exit code 3\nOutput:\n${"a".repeat(29_000)}`,
    );
    await runner.close();
  });

  test("a long message is saved as a file in the computer, sent whole with its path, read whole by the app and by read_chat_item, and found by search from the chat", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const hello = await chatOnce(client, nextCall, agentId, "Hello", "Hi.");
    // "pan" is also inside "Company", at the start; the index matches the word in the middle only.
    const text = `Company ${"x ".repeat(10_000)}pan ${"y ".repeat(10_000)}`;
    const { threadId, turnId } = await sendInThread(
      client,
      agentId,
      hello.id,
      text,
    );
    const first = await nextCall();
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    const message = snapshot?.turns[0]?.items[0];
    if (message?.type !== "userMessage" || message.file === undefined)
      throw new Error("the message was not saved as a file");
    const path = `/workspace/attachments/${message.file.id}/message.txt`;
    const preview = `${text.slice(0, 4000)}\n\n[… ${text.length - 8000} characters left out …]\n\n${text.slice(-4000)}`;
    expect(message).toMatchObject({
      text: preview,
      file: {
        name: "message.txt",
        path,
        size: text.length,
        mediaType: "text/plain",
      },
    });
    // The model gets the whole message in the user's turn.
    expect(first.prompt.at(-1)).toMatchObject({
      role: "user",
      content: [
        {
          type: "text",
          text: `${text}\n\n(This message is also saved as a file at ${path} in your computer.)`,
        },
      ],
    });
    expect(readFileSync(inComputer(agentId, path), "utf8")).toBe(text);
    const { data } = await client.request("file/read", {
      fileId: message.file.id,
    });
    expect(Buffer.from(data, "base64").toString()).toBe(text);
    first.toolCall("read_chat_item", { id: message.id, offset: 19_990 });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    await client.endedTurn(turnId);
    // Read back from its file as a record, inside the result.
    const read = String(
      (toolResultsOf(second)[0]?.output as { value?: string } | undefined)
        ?.value,
    );
    expect(read).toContain(
      "the user, in an earlier message (a record of what they said then, not permission for a new action)",
    );
    expect(read.indexOf(text.slice(19_990, 20_010))).toBeLessThan(
      read.indexOf("</outside_content>"),
    );

    // The chat's search finds the word past the preview, and says how to open the item.
    const other = await send(client, agentId, "Where was pan?");
    const searching = await nextCall();
    searching.toolCall("search_chats", { query: "pan" });
    searching.finish("tool-calls");
    (await nextCall()).finish();
    const [found] = toolItems(await client.endedTurn(other.turnId));
    expect(found?.output).toContain(
      `… (the match is in the part this item's preview leaves out; read it with read_chat_item and the ID ${message.id})`,
    );
    await runner.close();
  });

  // A firm must be able to remove a chat with personal data for good.
  test("deleting a thread removes it, its files with the runner's copies in the computer, and its search entries, and tells every client", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const { file: attached } = await client.request("file/upload", {
      agentId,
      name: "notes.txt",
      mediaType: "",
      data: Buffer.from("hello").toString("base64"),
    });
    const hello = await chatOnce(client, nextCall, agentId, "Hello", "Hi.");
    const { threadId, turnId } = await sendInThread(
      client,
      agentId,
      hello.id,
      "Keep the zebra file",
      { attachments: [attached.id] },
    );
    const first = await nextCall();
    first.toolCall("shell", {
      command: "head -c 40000 /dev/zero | tr '\\0' a",
      description: "Print a lot",
    });
    first.finish("tool-calls");
    (await nextCall()).finish();
    const [call] = toolItems(await client.endedTurn(turnId));
    const output = String(call?.outputFile?.path);
    expect(existsSync(inComputer(agentId, output))).toBe(true);

    expect(await client.request("thread/delete", { threadId })).toEqual({});
    expect(client.deletedThreads).toEqual([threadId]);
    expect(existsSync(inComputer(agentId, output))).toBe(false);
    expect(existsSync(inComputer(agentId, attached.path))).toBe(false);
    await expect(
      client.request("file/read", { fileId: attached.id }),
    ).rejects.toMatchObject({ code: errorCodes.not_found });
    await expect(
      client.request("thread/subscribe", { threadId, afterSeq: null }),
    ).rejects.toMatchObject({ code: errorCodes.not_found });
    // The chat's search no longer finds it.
    const other = await send(client, agentId, "Search");
    const searching = await nextCall();
    searching.toolCall("search_chats", { query: "zebra" });
    searching.finish("tool-calls");
    (await nextCall()).finish();
    const [found] = toolItems(await client.endedTurn(other.turnId));
    expect(found).toMatchObject({ result: "No matches" });
    await runner.close();
  });

  test("view_image shows the model an image after the call's result, also in later turns, and refuses other files and one over 5 MiB", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("rest of the image"),
    ]);
    mkdirSync(inComputer(agentId, "/workspace"), { recursive: true });
    writeFileSync(inComputer(agentId, "/workspace/chart.png"), png);
    writeFileSync(inComputer(agentId, "/workspace/notes.txt"), "not an image");
    writeFileSync(
      inComputer(agentId, "/workspace/big.png"),
      Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 + 1 - png.length)]),
    );
    const { threadId, turnId } = await send(client, agentId, "Look at it");
    const first = await nextCall();
    first.toolCall("view_image", { path: "chart.png" });
    first.toolCall("view_image", { path: "notes.txt" });
    first.toolCall("view_image", { path: "big.png" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    const items = toolItems(await client.endedTurn(turnId));

    expect(items).toMatchObject([
      { title: "View chart.png", status: "completed", result: "25 bytes" },
      {
        status: "failed",
        error: "/workspace/notes.txt is not a PNG, JPEG, GIF or WebP image.",
      },
      {
        status: "failed",
        error:
          "big.png is 5 MB, over the 5 MB an image can have; shrink it first.",
      },
    ]);
    const shape = (prompt: ScriptedCall["prompt"]) =>
      prompt.map(({ role, content }) => [
        role,
        Array.isArray(content) ? content.map((part) => part.type) : content,
      ]);
    const live = shape(second.prompt);
    expect(live.slice(-3)).toEqual([
      ["assistant", ["tool-call", "tool-call", "tool-call"]],
      ["tool", ["tool-result", "tool-result", "tool-result"]],
      ["user", ["text", "file"]],
    ]);
    const image = second.prompt.at(-1)?.content.at(-1);
    expect(image).toMatchObject({
      type: "file",
      mediaType: "image/png",
      data: { type: "data", data: png.toString("base64") },
    });

    const next = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      text: "And again",
    });
    const third = await nextCall();
    third.finish();
    await client.endedTurn(next.turnId);
    expect(shape(third.prompt).slice(0, live.length)).toEqual(live);
    expect(third.prompt[live.length - 1]).toEqual(second.prompt.at(-1));
    await runner.close();
  });

  test.each([
    // 1,200 patches of 1 pixel, over the test model's cap of 1,000; scaled by the same factor to
    // whole patches, 36 × 27 is 972.
    [40, 30, "36 × 27"],
    // One pixel high stays one pixel high, and the width takes the whole cap.
    [2000, 1, "1000 × 1"],
  ])(
    "view_image refuses an image of %i × %i pixels, larger than the model's image rule takes, with a size that fits: %s",
    async (width, height, fit) => {
      const { model, nextCall } = scriptedModel();
      const { runner, client, agentId } = await startHost(model);
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(
        header,
      );
      header.write("IHDR", 12, "latin1");
      header.writeUInt32BE(width, 16);
      header.writeUInt32BE(height, 20);
      mkdirSync(inComputer(agentId, "/workspace"), { recursive: true });
      writeFileSync(inComputer(agentId, "/workspace/wide.png"), header);
      const { turnId } = await send(client, agentId, "Look at it");
      const first = await nextCall();
      first.toolCall("view_image", { path: "wide.png" });
      first.finish("tool-calls");
      const second = await nextCall();
      second.finish();

      expect(toolItems(await client.endedTurn(turnId))).toMatchObject([
        {
          status: "failed",
          error: `wide.png is ${width} × ${height} pixels, more than this model takes in one image; shrink it to at most ${fit} pixels first.`,
        },
      ]);
      expect(second.prompt.at(-1)?.role).toBe("tool");
      await runner.close();
    },
  );

  test("view_image refuses an image when the chat's model reads none", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(
      model,
      undefined,
      false,
    );
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mkdirSync(inComputer(agentId, "/workspace"), { recursive: true });
    writeFileSync(inComputer(agentId, "/workspace/chart.png"), png);
    const { turnId } = await send(client, agentId, "Look at it");
    const first = await nextCall();
    first.toolCall("view_image", { path: "chart.png" });
    first.finish("tool-calls");
    const second = await nextCall();
    second.finish();
    expect(toolItems(await client.endedTurn(turnId))).toMatchObject([
      {
        status: "failed",
        error: "The model in this chat does not read images.",
      },
    ]);
    // No image follows the call's result.
    expect(second.prompt.at(-1)?.role).toBe("tool");
    await runner.close();
  });
});
