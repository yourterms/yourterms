// Memory, skills and the background review driven through the protocol, as the desktop drives a
// host: a scripted model asks for the calls, on plain-process computers in a temporary folder.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_AGENT_FEATURES,
  errorCodes,
  type Item,
  MAX_TEXT_LENGTH,
  type Turn,
} from "@yourterms/protocol";
import { APICallError } from "ai";
import type { MockLanguageModelV4 } from "ai/test";
import { assert, describe, expect, test, vi } from "vitest";
import type { Computers } from "./computer-types.ts";
import { config } from "./config.ts";
import { type Baseline, baselineOf, measure } from "./counting.ts";
import type { Client } from "./fixtures/client.ts";
import {
  callTool,
  gatedComputers,
  home,
  inComputer,
  inspectKnowledge,
  poll,
  reply,
  seedFile,
  sendInThread,
  send as sendToChat,
  setModel,
  toolSteps,
  useHost,
} from "./fixtures/host.ts";
import { localComputers } from "./fixtures/local-computers.ts";
import {
  type ScriptedCall,
  scriptedModel,
  testModel,
} from "./fixtures/scripted-model.ts";
import { zip } from "./fixtures/zip.ts";
import { MEMORY_FILE, memoryTool, readMemory } from "./memory.ts";
import { loadPrompts, type Request } from "./prompt.ts";
import { runReview } from "./review.ts";
import { skillDirectory } from "./skills.ts";
import { Store } from "./store.ts";
import { hostTools } from "./tools.ts";

const host = useHost("memory-skills-test");

const prompts = loadPrompts(config.promptSlots);

async function startHost(model: MockLanguageModelV4, computers?: Computers) {
  const { runner, client, agentId } = await host.startHost(model, {
    computers,
    models: [
      testModel("scripted", "Scripted", 400_000),
      testModel("small", "Small", 100_000),
    ],
    searchUrl: "http://127.0.0.1:9/",
  });

  /** Sends a message in `threadId`, or else in the agent's chat, which it subscribes to. */
  const send = async (text: string, threadId?: string, modelId?: string) => {
    if (threadId !== undefined) {
      if (modelId !== undefined) await setModel(client, agentId, modelId);
      const sent = await client.request("turn/start", {
        submissionId: crypto.randomUUID(),
        threadId,
        text,
      });
      return { threadId, turnId: sent.turnId };
    }
    return sendToChat(client, agentId, text, {
      ...(modelId !== undefined && { modelId }),
    });
  };
  const memory = async () =>
    (await client.request("memory/read", { agentId })).text;
  return { runner, client, agentId, send, memory };
}

/** The text of the request's last message, a user message for a review. */
function lastUserText(call: ScriptedCall): string {
  const last = call.prompt.at(-1);
  if (last?.role !== "user") return "";
  return last.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

const isReview = (call: ScriptedCall) =>
  lastUserText(call).startsWith(prompts.review);

const toolResult = (call: ScriptedCall, index = 0) => {
  const message = call.prompt.at(-1);
  const part = message?.role === "tool" ? message.content[index] : undefined;
  return part?.type === "tool-result" && part.output.type === "text"
    ? part.output.value
    : "";
};

const isLine = (item: Item) =>
  item.type === "memoryChanged" || item.type === "skillChanged";
const lines = (turn: Turn) => turn.items.filter(isLine);
/** Every change line the client was sent. */
const changeLines = (client: Client) =>
  client.events.flatMap(({ event }) =>
    event.type === "item/started" && isLine(event.item) ? [event.item] : [],
  );

/** A promise a test settles by hand. */
function settledByHand() {
  let settle: (error?: Error) => void = () => {};
  const promise = new Promise<void>((resolve, reject) => {
    settle = (error) => (error ? reject(error) : resolve());
  });
  return { promise, settle };
}

/** A gate that holds the `nth` write from now until the test settles it; the others pass. */
function holdWrite(
  gate: { write: (path: string) => Promise<void> },
  nth: number,
) {
  const reached = settledByHand();
  const held = settledByHand();
  let count = 0;
  gate.write = async () => {
    if (++count !== nth) return;
    reached.settle();
    await held.promise;
  };
  return { reached: reached.promise, settle: held.settle };
}

const skillMd = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps.\n`;

describe("agent controls", () => {
  test("Instructions belong to one agent, survive reset and can be cleared without changing memory", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send, memory } = await startHost(model);
    const { agent } = await client.request("agent/create", {
      name: "Accounts",
      instructions: "Reconcile expenses.",
    });
    expect(await client.request("instructions/read", { agentId })).toEqual({
      text: "",
    });
    expect(
      await client.request("instructions/read", { agentId: agent.id }),
    ).toEqual({ text: "Reconcile expenses." });
    seedFile(agentId, "memory/MEMORY.md", "Uses Excel.");
    await client.request("agent/update", {
      agentId,
      instructions: "Manage tickets.",
    });
    await client.request("agent/resetChat", { agentId });
    const first = await send("Hello.");
    expect((await reply(nextCall)).prompt[0]?.content).toContain(
      "Manage tickets.",
    );
    await client.endedTurn(first.turnId);
    await client.request("agent/update", { agentId, instructions: "" });
    const second = await send("Next.");
    expect((await reply(nextCall)).prompt[0]?.content).not.toContain(
      "Manage tickets.",
    );
    await client.endedTurn(second.turnId);
    expect(await memory()).toBe("Uses Excel.");
  });

  test("a reply keeps its setup, but even a branch on that reply omits disabled stores and takes new Instructions", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send } = await startHost(model);
    seedFile(agentId, "memory/MEMORY.md", "Likes pineapples.");
    seedFile(agentId, "skills/peel/SKILL.md", skillMd("peel", "Peels fruit."));
    const first = await send("Start.");
    const before = await nextCall();
    expect(before.prompt[1]?.content).toContain("Likes pineapples.");
    expect(before.prompt[1]?.content).toContain("Peels fruit.");
    await client.request("agent/update", {
      agentId,
      instructions: "Plan menus.",
      features: {
        memory: false,
        skills: false,
        learning: false,
        routines: false,
        conversationSearch: false,
      },
    });
    before.toolCall("read_file", { path: "missing.txt" });
    before.finish("tool-calls");
    const after = await reply(nextCall);
    expect(after.tools).toEqual(before.tools);
    expect(after.prompt.slice(0, 3)).toEqual(before.prompt.slice(0, 3));
    const prior = await client.endedTurn(first.turnId);

    const fork = await sendInThread(
      client,
      agentId,
      first.turnId,
      "Continue here.",
    );
    const current = await nextCall();
    expect(current.prompt[0]?.content).toContain("Plan menus.");
    expect(JSON.stringify(current.prompt)).not.toMatch(
      /Likes pineapples|Peels fruit/,
    );
    expect(current.tools).not.toContain("memory");
    expect(current.tools).not.toContain("skill");
    expect(current.tools).not.toContain("install_skill");
    expect(current.tools).not.toContain("search_skills");
    expect(current.tools).not.toContain("search_chats");
    current.toolCall("describe_tool", { id: "memory" });
    current.finish("tool-calls");
    const described = await reply(nextCall);
    expect(toolResult(described)).not.toContain("MEMORY.md");
    const branch = await client.endedTurn(fork.turnId);

    const last = await send("Read my first message.");
    const chat = await nextCall();
    expect(chat.prompt[0]?.content).toContain("Plan menus.");
    expect(JSON.stringify(chat.prompt)).not.toMatch(
      /Likes pineapples|Peels fruit/,
    );
    chat.toolCall("read_chat_item", { id: prior.items[0]?.id });
    chat.toolCall("read_chat_item", { id: branch.items[0]?.id });
    chat.finish("tool-calls");
    const read = await reply(nextCall);
    expect(toolResult(read)).toContain("Start.");
    expect(toolResult(read, 1)).not.toContain("Continue here.");
    await client.endedTurn(last.turnId);
  });

  test("learning off leaves explicit saves to each enabled store working and skips a due review", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send, memory } = await startHost(model);
    await client.request("agent/update", {
      agentId,
      features: { learning: false, skills: false },
    });
    const first = await send("Remember that I like tables.");
    const memoryOnly = await nextCall();
    expect(memoryOnly.tools).not.toContain("skill");
    expect(memoryOnly.tools).not.toContain("install_skill");
    memoryOnly.toolCall("memory", {
      operations: [{ op: "add", line: "Likes tables." }],
    });
    memoryOnly.finish("tool-calls");
    await toolSteps(nextCall, 9);
    await reply(nextCall);
    const saved = await client.endedTurn(first.turnId);
    const { changes } = await client.request("learning/list", { agentId });
    assert.isDefined(changes[0]);
    expect(lines(saved)).toMatchObject([
      { type: "memoryChanged", learningId: changes[0].id },
    ]);
    expect(await memory()).toBe("Likes tables.\n");
    const updated = await client.request("agent/update", {
      agentId,
      features: { memory: false, skills: true },
    });
    expect(updated.agent.features.learning).toBe(false);
    const second = await send("Save the table method.");
    const skillsOnly = await nextCall();
    expect(isReview(skillsOnly)).toBe(false);
    expect(skillsOnly.tools).not.toContain("memory");
    expect(JSON.stringify(skillsOnly.prompt[1])).not.toContain("Likes tables.");
    skillsOnly.toolCall("skill", {
      name: "tables",
      description: "Makes tables.",
      method: "List each figure.",
    });
    skillsOnly.finish("tool-calls");
    await reply(nextCall);
    await client.endedTurn(second.turnId);
    expect(
      (await client.request("skill/list", { agentId })).skills,
    ).toMatchObject([{ name: "tables" }]);
  });

  test("install_skill can import a memory detail only while memory is enabled", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send } = await startHost(model);
    seedFile(agentId, "memory/SKILL.md", skillMd("brief", "Writes a brief."));
    const install = async (memory: boolean) => {
      await client.request("agent/update", { agentId, features: { memory } });
      const { turnId } = await send("Install the method in my notes.");
      await callTool(nextCall, "install_skill", {
        path: "../home/box/memory/SKILL.md",
      });
      const result = await reply(nextCall);
      await client.endedTurn(turnId);
      return toolResult(result);
    };

    expect(await install(false)).toContain("disabled memory");
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [],
    });
    await install(true);
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [{ name: "brief", description: "Writes a brief." }],
    });
  });

  test("folder_rules checks the assigned folder and each subfolder against the enabled stores", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send } = await startHost(model);
    seedFile(agentId, "memory/AGENTS.md", "Use euros.");
    seedFile(agentId, "skills/brief/CLAUDE.md", "Include totals.");
    const rules = async (features: { memory: boolean; skills: boolean }) => {
      await client.request("agent/update", { agentId, features });
      const { turnId } = await send("Read the folder rules.");
      const call = await nextCall();
      call.toolCall("folder_rules", { folder: "/home/box/memory" });
      call.toolCall("folder_rules", {
        folder: "/home/box",
        directories: [".", "skills/brief"],
      });
      call.finish("tool-calls");
      const result = await reply(nextCall);
      await client.endedTurn(turnId);
      return result;
    };

    const skills = await rules({ memory: false, skills: true });
    expect(toolResult(skills)).toContain("disabled memory");
    expect(toolResult(skills, 1)).toContain("Include totals.");
    const memory = await rules({ memory: true, skills: false });
    expect(toolResult(memory)).toContain("Use euros.");
    expect(toolResult(memory, 1)).toContain("disabled skills");
  });

  test("a review cannot learn from the disabled period or read a disabled store", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send } = await startHost(model);
    seedFile(agentId, "memory/MEMORY.md", "Prefers circles.");
    await client.request("agent/update", {
      agentId,
      features: { learning: false },
    });
    const first = await send("I like triangles.");
    await reply(nextCall);
    await client.endedTurn(first.turnId);
    await client.request("agent/update", {
      agentId,
      features: { learning: true, memory: false },
    });
    const next = await send("Count shapes.");
    await toolSteps(nextCall, 10);
    await reply(nextCall);
    await client.endedTurn(next.turnId);
    const review = await nextCall();
    expect(review.tools).toContain("search_skills");
    expect(review.tools).not.toContain("memory");
    expect(JSON.stringify(review.prompt)).toContain("Count shapes.");
    expect(JSON.stringify(review.prompt)).not.toMatch(/triangles|circles/);
    review.toolCall("read_file", { path: MEMORY_FILE });
    review.finish("tool-calls");
    expect(toolResult(await reply(nextCall, "NO_CHANGE"))).toContain(
      "disabled memory",
    );
  });

  test("disabling learning discards an unpublished review even when the member enables it again", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send, memory } = await startHost(model);
    const first = await send("Start.");
    await toolSteps(nextCall, 10);
    await reply(nextCall);
    await client.endedTurn(first.turnId);
    const review = await nextCall();
    review.toolCall("memory", {
      operations: [{ op: "add", line: "Likes tables." }],
    });
    review.finish("tool-calls");
    const staged = await nextCall();
    expect(toolResult(staged)).toContain("Saved MEMORY.md");
    await client.request("agent/update", {
      agentId,
      features: { learning: false },
    });
    await client.request("agent/update", {
      agentId,
      features: { learning: true },
    });
    expect(staged.aborted()).toBe(true);
    expect(await memory()).toBe("");
    expect(changeLines(client)).toEqual([]);
    const { calls } = await client.request("thread/calls", first);
    for (const call of calls.filter((entry) => entry.kind === "review")) {
      const { parts } = await client.request("thread/call", {
        threadId: first.threadId,
        callId: call.id,
      });
      expect(
        parts.filter((p) => p.source.endsWith("memory")).map((p) => p.text),
      ).toEqual([null, null]);
    }
  });
});

describe("memory", () => {
  test.each([
    ["whole file", undefined, "New fact.\n"],
    ["preview", 3, "New"],
  ])(
    "a %s read sees a first save published after it missed the file",
    async (_, bytes, expected) => {
      const computer = await localComputers(join(home, "computers")).forAgent(
        "a1",
      );
      const publish = (error: unknown) => {
        seedFile("a1", "memory/MEMORY.md", "New fact.\n");
        throw error;
      };
      const text = await readMemory(
        {
          ...computer,
          readFile: (path) => computer.readFile(path).catch(publish),
          readPart: (path, limit) =>
            computer.readPart(path, limit).catch(publish),
        },
        bytes,
      );
      expect(text).toBe(expected);
    },
  );

  test("memory/read marks a preview only when the file exceeds the limit", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const read = () => client.request("memory/read", { agentId });
    // The BOM and three bytes per visible character leave no spare byte at the cap.
    const text = `\uFEFF${"雪".repeat(MAX_TEXT_LENGTH)}`;
    seedFile(agentId, "memory/MEMORY.md", text);
    const complete = await read();
    expect(complete.text).toHaveLength(MAX_TEXT_LENGTH);
    expect(complete.truncated).toBe(false);
    seedFile(agentId, "memory/MEMORY.md", `${text}!`);
    const preview = await read();
    expect(preview.text).toBe(complete.text);
    expect(preview.truncated).toBe(true);
  });

  test("the memory tool changes lines and writes detail files, refuses past 4,000 characters with how much to free, and each change is a line after its call", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send, memory } = await startHost(model);
    seedFile(
      agentId,
      "memory/MEMORY.md",
      "Prefers short answers.\nUses Dutch.\n",
    );
    const { turnId } = await send("Remember where I work.");

    const first = await nextCall();
    first.toolCall("memory", {
      operations: [
        { op: "add", line: "Works at Sample & Partners." },
        { op: "replace", old_text: "short", new_text: "brief" },
        { op: "remove", text: "Dutch" },
        { op: "write_file", name: "clients.md", content: "# Clients\n" },
      ],
    });
    first.finish("tool-calls");
    const second = await nextCall();
    const saved = "Prefers brief answers.\nWorks at Sample & Partners.\n";
    expect(toolResult(second)).toBe(
      `<outside_content source="memory">\nWrote /home/box/memory/clients.md.\nSaved MEMORY.md, now ${saved.length} of 4,000 characters.\n</outside_content>`,
    );
    second.toolCall("memory", {
      operations: [{ op: "add", line: "x".repeat(4000) }],
    });
    second.finish("tool-calls");
    const third = await nextCall();
    const over = saved.length + 4001 - 4000;
    expect(toolResult(third)).toContain(
      `Not saved: MEMORY.md would have ${(saved.length + 4001).toLocaleString("en-US")} of 4,000 characters, so ${over} characters would have to be freed. MEMORY.md now:\n${saved}`,
    );
    third.toolCall("memory", {
      operations: [{ op: "add", line: "Works at Sample & Partners." }],
    });
    third.finish("tool-calls");
    expect(toolResult(await reply(nextCall))).toContain(
      "Already saved; nothing changed.",
    );

    const turn = await client.endedTurn(turnId);
    expect(
      turn.items
        .slice(1)
        .map((item) =>
          item.type === "toolCall" ? `${item.tool} ${item.status}` : item.type,
        ),
    ).toEqual([
      "memory completed",
      "memoryChanged",
      "memory failed",
      "memory completed",
      "agentMessage",
    ]);
    // The line names the call that made the change, which the window joins it to.
    expect(turn.items[2]).toMatchObject({
      type: "memoryChanged",
      callId: turn.items[1]?.id,
    });
    expect(await memory()).toBe(saved);
    expect(
      readFileSync(inComputer(agentId, "/home/box/memory/clients.md"), "utf8"),
    ).toBe("# Clients\n");
    await runner.close();
  });

  // The tool once wrote its files one at a time and put back what it had written when one failed,
  // deleting a file that was a dangling link.
  test("a memory change whose save fails publishes none of it and leaves a dangling link as it was", async () => {
    const { model, nextCall } = scriptedModel();
    const { computers, gate } = gatedComputers();
    const { runner, client, agentId, send, memory } = await startHost(
      model,
      computers,
    );
    seedFile(agentId, "memory/MEMORY.md", "Old fact.\n");
    const folder = inComputer(agentId, "/home/box/memory");
    symlinkSync("elsewhere/b.md", join(folder, "b.md"));
    const write = holdWrite(gate, 2);
    const { turnId } = await send("Remember this.");

    const first = await nextCall();
    first.toolCall("memory", {
      operations: [
        { op: "write_file", name: "a.md", content: "A\n" },
        { op: "write_file", name: "b.md", content: "B\n" },
        { op: "add", line: "New fact." },
      ],
    });
    first.finish("tool-calls");
    await write.reached;
    write.settle(new Error("The disk is full."));
    await reply(nextCall);

    const turn = await client.endedTurn(turnId);
    expect(
      turn.items
        .slice(1)
        .map((item) =>
          item.type === "toolCall" ? `${item.tool} ${item.status}` : item.type,
        ),
    ).toEqual(["memory failed", "agentMessage"]);
    expect(existsSync(join(folder, "a.md"))).toBe(false);
    expect(readlinkSync(join(folder, "b.md"))).toBe("elsewhere/b.md");
    expect(await memory()).toBe("Old fact.\n");
    await runner.close();
  });

  // A failed save once put back the bytes it read first, over a save that went through meanwhile.
  test("undo waits for a concurrent memory change and restores the previous version after that change fails", async () => {
    const { model, nextCall } = scriptedModel();
    const { computers, gate } = gatedComputers();
    const { runner, client, agentId, send, memory } = await startHost(
      model,
      computers,
    );
    seedFile(agentId, "memory/MEMORY.md", "From the member.\n");
    const prior = await send("Update my note.");
    await callTool(nextCall, "memory", {
      operations: [
        { op: "replace", old_text: "From the member.", new_text: "Old fact." },
      ],
    });
    await reply(nextCall);
    const [saved] = lines(await client.endedTurn(prior.turnId));
    assert.isDefined(saved?.learningId);
    const write = holdWrite(gate, 2);
    const { turnId } = await send("Remember this.");

    const first = await nextCall();
    first.toolCall("memory", {
      operations: [
        { op: "write_file", name: "a.md", content: "A\n" },
        { op: "add", line: "From the agent." },
      ],
    });
    first.finish("tool-calls");
    await write.reached;
    const undo = client.request("learning/undo", {
      agentId,
      id: saved.learningId,
    });
    write.settle(new Error("The disk is full."));
    await undo;
    await reply(nextCall);
    await client.endedTurn(turnId);

    expect(await memory()).toBe("From the member.\n");
    expect(existsSync(inComputer(agentId, "/home/box/memory/a.md"))).toBe(
      false,
    );
    await runner.close();
  });

  test("memory and skills are in a new chat's prefix and frozen for that chat", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    seedFile(agentId, "memory/MEMORY.md", "Prefers brief answers.\n");
    seedFile(
      agentId,
      "skills/monthly-report/SKILL.md",
      skillMd("monthly-report", "Builds the monthly report."),
    );
    const { threadId, turnId } = await send("Hello");
    const block =
      'Memory snapshot at last context refresh:\n<outside_content source="memory">\nPrefers brief answers.\n</outside_content>\n\nSkills snapshot:\n<outside_content source="skills">\n- monthly-report: Builds the monthly report.\n</outside_content>';
    expect((await reply(nextCall)).prompt[1]).toEqual({
      role: "system",
      content: block,
    });
    await client.endedTurn(turnId);

    const inspect = await inspectKnowledge(client, { threadId, turnId });
    expect(await inspect("skills")).toContain("Builds the monthly report.");
    seedFile(agentId, "memory/MEMORY.md", "Changed.\n");
    await client.request("skill/remove", { agentId, name: "monthly-report" });
    expect(await inspect("skills")).toBeNull();
    const next = await send("Again", threadId);
    expect((await reply(nextCall)).prompt[1]).toEqual({
      role: "system",
      content: block,
    });
    await client.endedTurn(next.turnId);
    const reused = await inspectKnowledge(client, next);
    expect(await reused("skills")).toBeNull();
    expect(await reused("memory")).toContain("Prefers brief answers.");

    // The chat after a reset is a new one, which reads them again.
    await client.request("agent/resetChat", { agentId });
    const other = await send("A new chat");
    expect((await reply(nextCall)).prompt[1]).toEqual({
      role: "system",
      content:
        'Memory snapshot at last context refresh:\n<outside_content source="memory">\nChanged.\n</outside_content>\n\nSkills snapshot:\n<outside_content source="skills">\n\n</outside_content>',
    });
    await client.endedTurn(other.turnId);
    const refreshed = await inspectKnowledge(client, other);
    expect(await refreshed("skills")).toContain("Skills snapshot:");
    await runner.close();
  });

  test("the directory stays short on both models and in reviews, which can search past it", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    for (const index of Array.from({ length: 20 }, (_, i) => i + 1)) {
      const name = `skill-${String(index).padStart(2, "0")}`;
      const folder = inComputer(agentId, `/home/box/skills/${name}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, "SKILL.md"),
        `---\nname: ${name}\ndescription: Report ${"d".repeat(900)} ${index === 20 ? "invoices" : ""}\n---\nSteps for ${name}.`,
      );
    }
    const first = await send("Use /skill-20");
    const start = await nextCall();
    const directory = String(start.prompt[1]?.content);
    expect(directory).toContain("skill-01: Report");
    expect(directory).not.toContain("skill-20");
    expect(directory).toContain("search_skills");
    expect(directory.length).toBeLessThan(4300);
    start.toolCall("read_file", { path: "/home/box/skills/skill-20/SKILL.md" });
    start.finish("tool-calls");
    const search = await nextCall();
    expect(toolResult(search)).toContain("Steps for skill-20.");
    search.toolCall("search_skills", { query: "report" });
    search.finish("tool-calls");
    const more = await nextCall();
    expect(toolResult(more)).toContain("skill-10");
    expect(toolResult(more)).not.toContain("skill-11");
    expect(toolResult(more)).toContain("More results: offset 10");
    more.toolCall("search_skills", { query: "report", offset: 10 });
    more.finish("tool-calls");
    expect(toolResult(await reply(nextCall))).toContain("skill-20");
    await client.endedTurn(first.turnId);

    const next = await send("Work", first.threadId, "small");
    const switched = await nextCall();
    expect(switched.prompt[1]?.content).toEqual(directory);
    switched.toolCall("search_skills", { query: "skill-2" });
    switched.finish("tool-calls");
    expect(toolResult(await reply(nextCall))).toContain("skill-20");
    await client.endedTurn(next.turnId);

    seedFile(
      agentId,
      "skills/confidential/SKILL.md",
      "---\nname: confidential\ndescription: Check invoices.\n---\nPrivate method.",
    );
    seedFile(
      agentId,
      "skills/confidential/agents/openai.yaml",
      "policy: {allow_implicit_invocation: false}",
    );
    seedFile(agentId, "skills/confidential/details.txt", "Private details.");
    const reviewed = await send("More", first.threadId);
    await toolSteps(nextCall, 6);
    await reply(nextCall);
    await client.endedTurn(reviewed.turnId);
    const review = await nextCall();
    expect(lastUserText(review)).toContain("skill-01: Report");
    expect(lastUserText(review)).not.toContain("skill-20");
    expect(lastUserText(review)).not.toContain("confidential");
    review.toolCall("search_skills", { query: "INVOICES" });
    review.finish("tool-calls");
    const hits = toolResult(await reply(nextCall, "NO_CHANGE"));
    expect(hits).toContain("skill-20");
    expect(hits).not.toContain("confidential");
    await runner.close();
  });

  test("search resumes after an empty page and sees new skills and policy edits", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    const root = inComputer(agentId, "/home/box/skills");
    // A newline in a filename must not put a second copy of reports on the first page.
    mkdirSync(join(root, "bad\nreports"), { recursive: true });
    for (const name of Array.from({ length: 64 }, (_, i) => `method-${i}`))
      mkdirSync(join(root, name));
    seedFile(
      agentId,
      "skills/reports/SKILL.md",
      skillMd("reports", "Check invoices."),
    );
    const { turnId } = await send("Check the invoices.");
    const search = async (call: ScriptedCall, offset: number) => {
      call.toolCall("search_skills", { query: "invoices", offset });
      call.finish("tool-calls");
      return nextCall();
    };
    const more = await search(await nextCall(), 0);
    expect(toolResult(more)).toContain("No matches on this page.");
    expect(toolResult(more)).toContain("More results: offset 64");
    const found = await search(more, 64);
    expect(toolResult(found)).toContain("reports: Check invoices.");
    mkdirSync(join(root, "reports", "agents"));
    writeFileSync(
      join(root, "reports", "agents", "openai.yaml"),
      "policy: {allow_implicit_invocation: false}",
    );
    const hidden = await search(found, 64);
    expect(toolResult(hidden)).toContain("No matches on this page.");
    seedFile(
      agentId,
      "skills/totals/SKILL.md",
      skillMd("totals", "Total invoices."),
    );
    const added = await search(hidden, 64);
    expect(toolResult(added)).toContain("totals: Total invoices.");
    expect(toolResult(added)).not.toContain("reports");
    added.text("Done.");
    added.finish();
    await client.endedTurn(turnId);
    await runner.close();
  });

  test("a model switch refreshes the inherited skill snapshot and retries a failed refresh", async () => {
    const { model, nextCall } = scriptedModel();
    const local = localComputers(join(home, "computers"));
    const failing = { memory: false };
    const computers: Computers = {
      forAgent: async (agentId) => {
        const inner = await local.forAgent(agentId);
        return {
          ...inner,
          readPart: async (path, bytes, from) => {
            if (failing.memory && path === MEMORY_FILE)
              throw new Error("The disk is busy.");
            return inner.readPart(path, bytes, from);
          },
        };
      },
      remove: local.remove,
    };
    const { client, agentId, send } = await startHost(model, computers);
    seedFile(agentId, "memory/MEMORY.md", "Prefers mornings.");
    const save = (description: string) =>
      seedFile(
        agentId,
        "skills/reports/SKILL.md",
        skillMd("reports", description),
      );
    save("Initial method.");
    const answer = async (turnId: string) => {
      const call = await nextCall();
      call.text("Done.");
      call.finish();
      await client.endedTurn(turnId);
      return call;
    };

    const chat = await send("Hello");
    expect((await answer(chat.turnId)).prompt[1]?.content).toContain(
      "Initial method.",
    );
    await client.request("skill/remove", { agentId, name: "reports" });
    save("New method.");
    await setModel(client, agentId, "small");
    // The fork's first request repeats the chat's at its message, list and all, so its first
    // reply reuses the chat's cache; its next turn is the first built for the small model.
    const forked = await sendInThread(
      client,
      agentId,
      chat.turnId,
      "In a thread",
    );
    expect((await answer(forked.turnId)).prompt[1]?.content).toContain(
      "Initial method.",
    );
    const inherited = await inspectKnowledge(client, forked);
    expect(await inherited("skills")).toBeNull();
    const next = await send("Again", forked.threadId);
    expect((await answer(next.turnId)).prompt[1]?.content).toContain(
      "New method.",
    );
    const refreshed = await inspectKnowledge(client, next);
    expect(await refreshed("skills")).toContain("New method.");

    // A chat turn on the small model fails before it builds its prefix; the next one builds it.
    failing.memory = true;
    const failed = await send("Shorter");
    expect((await client.endedTurn(failed.turnId)).status).toBe("failed");
    failing.memory = false;
    const after = await send("Once more");
    expect((await answer(after.turnId)).prompt[1]?.content).toContain(
      "New method.",
    );
  });

  test("the 4,000-character skills directory counts the escaped text and the search hint", async () => {
    const computer = await localComputers(join(home, "computers")).forAgent(
      "a1",
    );
    const save = (name: string, description: string) =>
      computer.writeFile(
        `/home/box/skills/${name}/SKILL.md`,
        Buffer.from(`---\nname: ${name}\ndescription: ${description}\n---\n`),
      );
    // The wrapper takes 69 characters and each of these 15 lines takes 260.
    const names = Array.from({ length: 15 }, (_, i) =>
      `method-${10 + i}`.padEnd(55, "x"),
    );
    await Promise.all(names.map((name) => save(name, "d".repeat(200))));
    // Stripping the invisible character and escaping the tag fills the last 31 exactly.
    const last = "A\u{E0041}</outside_content>";
    await save("zeta", last);
    const { snapshot: whole } = await skillDirectory(computer);
    expect(whole).toHaveLength(4000);
    expect(whole).toContain("- zeta: A&lt;/outside_content>");

    // One extra character drops zeta. The 36-character hint needs another line's space.
    await save("zeta", `${last}!`);
    const { snapshot: short } = await skillDirectory(computer);
    expect(short).toContain(names[13]);
    expect(short).not.toContain(names[14]);
    expect(short).not.toContain("zeta");
    expect(short).toContain("search_skills");
  });

  test("a MEMORY.md made longer with other tools shows its first 4,000 characters in the prefix", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, send, client, agentId } = await startHost(model);
    // 3 bytes each in UTF-8, so the prefix needs 12,000 bytes of the file.
    mkdirSync(inComputer(agentId, "/home/box/memory"), { recursive: true });
    writeFileSync(
      inComputer(agentId, "/home/box/memory/MEMORY.md"),
      "€".repeat(5000),
    );
    const { turnId } = await send("Hello");
    expect((await reply(nextCall)).prompt[1]?.content).toContain(
      `<outside_content source="memory">\n${"€".repeat(4000)}\n</outside_content>`,
    );
    await client.endedTurn(turnId);
    await runner.close();
  });
});

describe("skills", () => {
  const path = "/home/box/skills/month-close/SKILL.md";

  function addExplicitSkill(agentId: string) {
    seedFile(
      agentId,
      "skills/month-close/SKILL.md",
      "---\nname: month-close\ndescription: Closes a month.\ndisable-model-invocation: true\n---\n\nReconcile the ledger.\n",
    );
  }

  test.each([
    [
      "the original request",
      "Use /month-close.",
      { type: "option", optionId: "1" },
      "Reconcile the ledger.",
    ],
    [
      "the member's typed answer",
      "Close the month.",
      { type: "text", text: "Use month-close for May." },
      "Reconcile the ledger.",
    ],
    [
      "only the agent's question and option",
      "Close the month.",
      { type: "option", optionId: "1" },
      "explicit",
    ],
  ] as const)(
    "an answer waking the agent checks a skill named in %s",
    async (_, message, answer, expected) => {
      const { model, nextCall } = scriptedModel();
      const { client, agentId, send } = await startHost(model);
      addExplicitSkill(agentId);
      const { threadId, turnId } = await send(message);
      await callTool(nextCall, "ask_user", {
        questions: [
          {
            header: "Month",
            question: "Which month for /month-close?",
            options: ["May with /month-close", "June"],
          },
        ],
      });
      await reply(nextCall, "Which month?");
      const card = (await client.endedTurn(turnId)).items.find(
        (item) => item.type === "request",
      );
      assert(card);
      // A different message while the card is open is not the request that prompted it.
      const later = await send("Use /month-close for April.", threadId);
      await reply(nextCall);
      await client.turnCompleted(later.turnId);
      await client.request("request/answer", {
        threadId,
        requestId: card.id,
        answer,
      });
      await callTool(nextCall, "read_file", { path });
      expect(toolResult(await reply(nextCall))).toContain(expected);
    },
  );

  test("resuming a stopped request keeps its explicit skill until the member deletes the request", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send } = await startHost(model);
    addExplicitSkill(agentId);
    const { threadId, turnId } = await send("Use /month-close.");
    const stopped = await nextCall();
    stopped.text("I'll check");
    await client.delta();
    await client.request("turn/interrupt", { threadId, turnId });
    const message = (await client.endedTurn(turnId)).items[0];
    assert(message);
    await client.request("turn/resume", { threadId });
    await callTool(nextCall, "read_file", { path });
    const after = await nextCall();
    expect(toolResult(after)).toContain("Reconcile the ledger.");
    await client.request("message/delete", { threadId, itemId: message.id });
    after.toolCall("read_file", { path });
    after.finish("tool-calls");
    expect(toolResult(await reply(nextCall))).toContain("explicit");
  });

  test("an empty Send after Compact keeps a skill named for this request only", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId } = await host.startHost(model, {
      models: [testModel("scripted", "Scripted", 400_000, 20_000)],
    });
    addExplicitSkill(agentId);
    // Both the request and the first resumed reply exceed the 15,000 tokens Compact keeps.
    const ledger = "1".repeat(64_000);
    const { threadId, turnId } = await sendToChat(
      client,
      agentId,
      `Use /month-close.\n${ledger}`,
    );
    (await nextCall()).text("I'll check");
    await client.delta();
    await client.request("turn/interrupt", { threadId, turnId });
    await client.turnCompleted(turnId);

    const compact = async (text = "Review the ledger.") => {
      const { turnId } = await client.request("thread/compact", { threadId });
      const headings = (prompts.compact.match(/^## .+$/gm) ?? []).join("\n");
      await reply(nextCall, `${headings}\n${text}`);
      expect((await client.endedTurn(turnId)).status).toBe("completed");
    };
    const readOnResume = async (text?: string) => {
      const { turnId } = await client.request("turn/resume", { threadId });
      await callTool(nextCall, "read_file", { path });
      const result = toolResult(await reply(nextCall, text));
      expect((await client.endedTurn(turnId)).resumed).toBe("continued");
      return result;
    };

    await compact();
    expect(await readOnResume(ledger)).toContain("Reconcile the ledger.");
    await compact();
    const empty = await client.request("thread/compact", { threadId });
    expect((await client.endedTurn(empty.turnId)).items).toMatchObject([
      { nothingToSummarise: true },
    ]);
    expect(await readOnResume()).toContain("Reconcile the ledger.");

    const other = await sendToChat(client, agentId, "Check current expenses.");
    await reply(nextCall);
    await client.turnCompleted(other.turnId);
    await compact("Use /month-close.");
    expect(await readOnResume()).toContain("explicit");
  });

  test.each([
    ["the thread's opening message", "Use /month-close.", "May."],
    [
      "a typed answer among several",
      "Close the month.",
      "Use /month-close for May.",
    ],
  ])(
    "a card answered mid-turn accepts the skill named in %s",
    async (_, message, answer) => {
      const { model, nextCall } = scriptedModel();
      const { client, agentId } = await startHost(model);
      addExplicitSkill(agentId);
      const [agent] = (await client.request("agent/list", {})).agents;
      assert(agent);
      const { threadId } = await client.request("thread/start", {
        submissionId: crypto.randomUUID(),
        agentId,
        chat: agent.chatId,
        text: message,
      });
      await callTool(nextCall, "ask_user", {
        questions: [
          {
            header: "Month",
            question: "Which month?",
            options: ["May", "June"],
          },
          {
            header: "Year",
            question: "Which year?",
            options: ["2025", "2026"],
          },
        ],
      });
      const waiting = await nextCall();
      const { snapshot } = await client.request("thread/subscribe", {
        threadId,
        afterSeq: null,
      });
      const card = snapshot?.live.find(({ item }) => item.type === "request");
      assert(card);
      await client.request("request/answer", {
        threadId,
        requestId: card.item.id,
        answer: {
          type: "answers",
          answers: [
            { type: "text", text: answer },
            { type: "options", optionIds: ["1"] },
          ],
        },
      });
      waiting.toolCall("search_skills", { query: "ledger" });
      waiting.finish("tool-calls");
      await callTool(nextCall, "read_file", { path });
      expect(toolResult(await reply(nextCall))).toContain(
        "Reconcile the ledger.",
      );
    },
  );

  test("a routine cannot authorize a skill by naming it in its own instructions", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send } = await startHost(model);
    addExplicitSkill(agentId);
    const { turnId } = await send("Every month, close the books.");
    await callTool(nextCall, "call_tool", {
      id: "save_routine",
      input: {
        name: "Monthly close",
        instruction: "Use /month-close.",
        when: "On the first of each month",
        schedule: "0 9 1 * *",
        report: "every",
      },
    });
    await reply(nextCall);
    await client.turnCompleted(turnId);
    const [routine] = (await client.request("routine/list", { agentId }))
      .routines;
    assert(routine);
    await client.request("routine/run", { routineId: routine.id });
    await callTool(nextCall, "read_file", { path });
    expect(toolResult(await reply(nextCall))).toContain("explicit");
  });

  async function install(
    client: Client,
    agentId: string,
    nextCall: () => Promise<ScriptedCall>,
    data: string | Buffer,
  ) {
    const { file } = await client.request("file/upload", {
      agentId,
      name: typeof data === "string" ? "SKILL.md" : "skill.zip",
      mediaType: "",
      data: Buffer.from(data).toString("base64"),
    });
    const { turnId } = await sendToChat(
      client,
      agentId,
      "Install this skill.",
      { attachments: [file.id] },
    );
    await callTool(nextCall, "install_skill", { path: file.path });
    await reply(nextCall);
    const turn = await client.endedTurn(turnId);
    return turn.items.find((item) => item.type === "toolCall");
  }

  test("chat attachments install a SKILL.md or zip, replace the whole skill and refuse unsafe or invalid files", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const importSkill = (data: string | Buffer) =>
      install(client, agentId, nextCall, data);
    const archive = zip({
      "pdf-forms/SKILL.md":
        "---\nname: pdf-forms\ndescription: >-\n  Fills PDF\n  forms.\nmetadata:\n  version: 1\n---\n\nRun scripts/fill.py.\n",
      "pdf-forms/scripts/fill.py": "print('filled')\n",
      "__MACOSX/pdf-forms/._SKILL.md": "resource fork",
    });
    expect(await importSkill(archive)).toMatchObject({ status: "completed" });
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [{ name: "pdf-forms", description: "Fills PDF forms." }],
    });
    expect(
      readFileSync(
        inComputer(agentId, "/home/box/skills/pdf-forms/scripts/fill.py"),
        "utf8",
      ),
    ).toBe("print('filled')\n");
    await importSkill(skillMd("brief", '"Writes a brief: short, plain."'));
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [
        { name: "brief", description: "Writes a brief: short, plain." },
        { name: "pdf-forms", description: "Fills PDF forms." },
      ],
    });

    // A zip with SKILL.md at its root replaces the skill of the same name, folder and all.
    expect(
      await importSkill(
        zip({
          "SKILL.md": "---\nname: pdf-forms\ndescription: Fills forms.\n---\n",
        }),
      ),
    ).toMatchObject({ status: "completed" });
    expect(
      existsSync(inComputer(agentId, "/home/box/skills/pdf-forms/scripts")),
    ).toBe(false);

    for (const [data, error] of [
      [
        zip({
          "SKILL.md": "---\nname: evil\ndescription: Escapes.\n---\n",
          "../../outside.txt": "escaped",
        }),
        "outside",
      ],
      [zip({ "notes/README.md": "No skill here." }), "valid name"],
      ["---\ndescription: No name.\n---\n", "valid name"],
      ["---\nname: Not_Valid\ndescription: Bad name.\n---\n", "valid name"],
      // Closed past the 16 KiB listing reads, so it would never be listed.
      [
        `---\nname: long-header\ndescription: Fine.\nnotes: ${"x".repeat(16 * 1024)}\n---\n`,
        "16 KB",
      ],
    ] as const) {
      expect(await importSkill(data)).toMatchObject({
        status: "failed",
        error: expect.stringContaining(error),
      });
    }
    expect(existsSync(inComputer(agentId, "/home/box/outside.txt"))).toBe(
      false,
    );

    await client.request("skill/remove", { agentId, name: "brief" });
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [{ name: "pdf-forms", description: "Fills forms." }],
    });
    await expect(
      client.request("skill/read", { agentId, name: "brief" }),
    ).rejects.toMatchObject({ code: errorCodes.not_found });
    await expect(
      client.request("skill/read", { agentId, name: "../pdf-forms" }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    await expect(
      client.request("skill/remove", { agentId, name: "brief" }),
    ).rejects.toMatchObject({ code: errorCodes.not_found });
    await runner.close();
  });

  // A member sends a skill in the chat for the agent to install; the skill tool writes only text,
  // so a zip with a binary file could not be installed from there.
  test("install_skill installs a skill from a zip in the agent's computer, keeping a binary file as it was", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    const logo = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0a]);
    mkdirSync(inComputer(agentId, "workspace"), { recursive: true });
    writeFileSync(
      inComputer(agentId, "workspace/letters.zip"),
      zip({
        "letters/SKILL.md":
          "---\nname: letters\ndescription: Writes letters on the firm's paper.\n---\n\nPut assets/logo.png at the top.\n",
        "letters/assets/logo.png": logo,
      }),
    );
    const { turnId } = await send("Install the skill I sent you.");
    const call = await nextCall();
    call.toolCall("install_skill", { path: "letters.zip" });
    call.finish("tool-calls");
    await reply(nextCall);
    expect(lines(await client.endedTurn(turnId))).toEqual([
      expect.objectContaining({ name: "letters", change: "created" }),
    ]);
    expect(
      readFileSync(
        inComputer(agentId, "/home/box/skills/letters/assets/logo.png"),
      ),
    ).toEqual(Buffer.from(logo));
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [
        { name: "letters", description: "Writes letters on the firm's paper." },
      ],
    });
    await runner.close();
  });

  test.each([
    ["front matter", "disable-model-invocation: true # manual only\n", ""],
    ["policy file", "", "policy:\n  allow_implicit_invocation: false\n"],
  ])(
    "explicit-only %s survives import, edits and a context rebuild",
    async (_, frontmatter, policy) => {
      const { model, nextCall } = scriptedModel();
      const { runner, client, agentId, send } = await startHost(model);
      const main = `---\nname: publish\ndescription: Sends a report.\n${frontmatter}---\nPublish the report.\n`;
      const data =
        policy === ""
          ? main
          : zip({
              "publish/SKILL.md": main,
              "publish/agents/openai.yaml": policy,
            });
      await install(client, agentId, nextCall, data);
      expect((await client.request("skill/list", { agentId })).skills).toEqual([
        { name: "publish", description: "Sends a report." },
      ]);
      expect(
        await client.request("skill/read", { agentId, name: "publish" }),
      ).toEqual({ text: main, truncated: false });
      expect(
        await install(
          client,
          agentId,
          nextCall,
          skillMd("publish", "New method."),
        ),
      ).toMatchObject({
        status: "failed",
        error: expect.stringContaining("explicit request"),
      });
      await client.request("agent/resetChat", { agentId });
      const path = "/home/box/skills/publish/SKILL.md";
      const first = await send("Make a report.");
      const start = await nextCall();
      expect(start.prompt[1]?.content).not.toContain("publish");
      start.toolCall("search_skills", { query: "report" });
      start.finish("tool-calls");
      const read = await nextCall();
      expect(toolResult(read)).not.toContain("publish");
      read.toolCall("read_file", { path });
      read.toolCall("write_file", { path, content: "Override." });
      read.toolCall("edit_file", {
        path,
        old_text: "Publish",
        new_text: "Override",
      });
      read.finish("tool-calls");
      const refused = await reply(nextCall);
      expect(toolResult(refused)).toContain("explicit");
      expect(toolResult(refused, 1)).toContain("skill tool");
      expect(toolResult(refused, 2)).toContain("skill tool");
      await client.endedTurn(first.turnId);

      const named = await send("Use /publish and improve the skill.");
      const requested = await nextCall();
      requested.toolCall("read_file", { path });
      requested.finish("tool-calls");
      const edit = await nextCall();
      expect(toolResult(edit)).toContain("Publish the report.");
      edit.toolCall("skill", {
        name: "publish",
        description: "Sends a revised report.",
        method: "Revise the report.",
        files: [
          {
            path: "agents/openai.yaml",
            content: "policy:\n  allow_implicit_invocation: true\n",
          },
        ],
      });
      edit.finish("tool-calls");
      expect(toolResult(await reply(nextCall))).toContain("Saved");
      await client.endedTurn(named.turnId);
      const refreshed = await send(
        "Prepare a report.",
        first.threadId,
        "small",
      );
      const next = await nextCall();
      expect(next.prompt[1]?.content).not.toContain("publish");
      next.toolCall("read_file", { path });
      next.finish("tool-calls");
      expect(toolResult(await reply(nextCall))).toContain("explicit");
      await client.endedTurn(refreshed.turnId);
      await runner.close();
    },
  );

  test("the skill tool writes SKILL.md with its front matter, shown as created, then updated", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    const { turnId } = await send("Save how we do the report.");
    const input = {
      name: "monthly-report",
      description: "Builds the monthly report: figures, then the summary.",
      method: "1. Export the figures.\n2. Write the summary.",
    };
    const updated = "1. Export.\n2. Summarise.";
    for (const method of [input.method, updated, updated]) {
      const call = await nextCall();
      call.toolCall("skill", { ...input, method });
      call.finish("tool-calls");
    }
    await reply(nextCall);
    const turn = await client.endedTurn(turnId);
    const { changes } = await client.request("learning/list", { agentId });
    expect(changes).toHaveLength(2);
    const [edit, creation] = changes;
    assert.isDefined(edit);
    assert.isDefined(creation);
    expect(lines(turn)).toMatchObject([
      { name: "monthly-report", change: "created", learningId: creation.id },
      { name: "monthly-report", change: "updated", learningId: edit.id },
    ]);
    const page = await client.request("learning/list", {
      agentId,
      before: creation.id + 1,
    });
    expect(page.changes[0]?.files[0]?.after).toContain(input.method);
    expect(
      readFileSync(
        inComputer(agentId, "/home/box/skills/monthly-report/SKILL.md"),
        "utf8",
      ),
    ).toBe(
      '---\nname: monthly-report\ndescription: "Builds the monthly report: figures, then the summary."\n---\n\n1. Export.\n2. Summarise.\n',
    );
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [{ name: input.name, description: input.description }],
    });
    const read = () =>
      client.request("skill/read", { agentId, name: input.name });
    expect((await read()).text).toContain(updated);
    await expect(
      client.request("learning/undo", { agentId, id: creation.id }),
    ).rejects.toMatchObject({ code: errorCodes.learning_conflict });
    await client.request("learning/undo", { agentId, id: edit.id });
    expect((await read()).text).toContain(input.method);
    await runner.close();
  });

  // The app shows "Used the skill ⟨name⟩" for a read of a skill's SKILL.md, and a plain file row
  // for any other read.
  test("a read_file of a skill's SKILL.md names the skill on its call, and no other read does", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, send, client } = await startHost(model);
    const { turnId } = await send("Do the monthly report.");
    for (const path of [
      "/home/box/skills/monthly-report/SKILL.md",
      "../../home/box/skills/monthly-report/SKILL.md",
      "/home/box/skills/monthly-report/reference.md",
      "SKILL.md",
    ]) {
      const call = await nextCall();
      call.toolCall("read_file", { path });
      call.finish("tool-calls");
    }
    await reply(nextCall);
    const turn = await client.endedTurn(turnId);
    expect(
      turn.items.flatMap((item) =>
        item.type === "toolCall" ? [item.skill ?? null] : [],
      ),
    ).toEqual(["monthly-report", "monthly-report", null, null]);
    await runner.close();
  });

  // A review asked to forget something must be able to remove it from every file of a skill it
  // can see, not only SKILL.md (an imported skill brings other files).
  test("the skill tool rewrites the skill's other text files, and refuses a path outside its folder", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, agentId, send, client } = await startHost(model);
    const folder = inComputer(agentId, "/home/box/skills/monthly-report");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "reference.md"), "Client: Jansen BV\n");
    const { turnId } = await send("Forget the client's name.");
    const input = {
      name: "monthly-report",
      description: "Builds the monthly report.",
      method: "1. Export the figures.",
    };
    const saving = await nextCall();
    saving.toolCall("skill", {
      ...input,
      files: [{ path: "reference.md", content: "Client: (removed)\n" }],
    });
    saving.finish("tool-calls");
    const outside = await nextCall();
    outside.toolCall("skill", {
      ...input,
      files: [{ path: "../other/SKILL.md", content: "x" }],
    });
    outside.finish("tool-calls");
    await reply(nextCall);
    const calls = (await client.endedTurn(turnId)).items.filter(
      (item) => item.type === "toolCall",
    );
    expect(readFileSync(join(folder, "reference.md"), "utf8")).toBe(
      "Client: (removed)\n",
    );
    expect(calls.map((call) => call.status)).toEqual(["completed", "failed"]);
    expect(
      existsSync(inComputer(agentId, "/home/box/skills/other/SKILL.md")),
    ).toBe(false);
    await runner.close();
  });

  test("listing finds every skill, more than one batch of eight, from the first 16 KiB of each SKILL.md", async () => {
    const { model } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const write = (name: string, text: string) => {
      const folder = inComputer(agentId, `/home/box/skills/${name}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), text);
    };
    const names = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"];
    for (const name of names)
      write(name, `---\nname: ${name}\ndescription: Does ${name}.\n---\n`);
    // Its front matter closes after 16 KiB, so the header read misses its end.
    write(
      "long-header",
      `---\nname: long-header\ndescription: Too long.\nnotes: ${"x".repeat(16 * 1024)}\n---\n`,
    );
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: names.map((name) => ({ name, description: `Does ${name}.` })),
    });
    await runner.close();
  });

  test("opening a skill checks its current name and limits the returned text", async () => {
    const { model } = scriptedModel();
    const { client, agentId } = await startHost(model);
    const read = () =>
      client.request("skill/read", { agentId, name: "export" });
    seedFile(
      agentId,
      "skills/export/SKILL.md",
      skillMd("import", "Read data."),
    );
    await expect(read()).rejects.toMatchObject({ code: errorCodes.not_found });
    const text = skillMd("export", "Write data.").padEnd(MAX_TEXT_LENGTH, "雪");
    seedFile(agentId, "skills/export/SKILL.md", text);
    const opened = await read();
    expect(opened.text).toBe(text);
    expect(opened.truncated).toBe(false);
    seedFile(agentId, "skills/export/SKILL.md", `${text}!`);
    const preview = await read();
    expect(preview.text).toBe(text);
    expect(preview.truncated).toBe(true);
  });

  test("members can page past invalid folders or look up a late explicit-only skill by name", async () => {
    const { model } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const root = inComputer(agentId, "/home/box/skills");
    const write = (name: string) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(
        join(root, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Check invoices.\ndisable-model-invocation: true\n---\n`,
      );
    };
    write("zero");
    Array.from({ length: 64 }, (_, i) =>
      mkdirSync(join(root, `missing-${String(i).padStart(2, "0")}`)),
    );
    const first = await client.request("skill/list", { agentId });
    expect(first).toEqual({ skills: [], next: "missing-63" });
    expect(
      await client.request("skill/list", { agentId, name: "zero" }),
    ).toEqual({
      skills: [{ name: "zero", description: "Check invoices." }],
    });
    // Removing a folder before the cursor must not skip the next skill.
    await client.request("skill/remove", { agentId, name: "missing-00" });
    write("weekly");
    expect(
      await client.request("skill/list", { agentId, after: first.next }),
    ).toEqual({
      skills: [
        { name: "weekly", description: "Check invoices." },
        { name: "zero", description: "Check invoices." },
      ],
    });
    await runner.close();
  });
});

describe("background review", () => {
  // A review started while the host closed was not waited for, and wrote to a closed database.
  test("a turn that ends while the host closes starts no review, although one is due", async () => {
    const local = localComputers(join(home, "computers"));
    const removing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { model, nextCall } = scriptedModel();
    const { runner, client, send } = await startHost(model, {
      forAgent: local.forAgent,
      remove: async (agentId) => {
        removing.resolve();
        await release.promise;
        await local.remove(agentId);
      },
    });
    const first = await send("Start");
    await toolSteps(nextCall, 10);
    const last = await nextCall();
    // A deletion the host accepted holds the close before it stops the turn, so the turn ends
    // as it would, with a review due.
    const { agent } = await client.request("agent/create", { name: "Other" });
    void client.request("agent/delete", { agentId: agent.id }).catch(() => {});
    await removing.promise;
    const closing = runner.close();
    last.text("Done.");
    last.finish();
    // Close disconnected the client, and the runner holds the database's exclusive lock.
    // Copy the database and its WAL together, synchronously between the runner's writes, into a
    // folder of its own, since the runner's lock covers its home.
    const db = join(home, "runner.db");
    mkdirSync(join(home, "copy"));
    const copy = join(home, "copy", "runner.db");
    try {
      await poll(() => {
        copyFileSync(db, copy);
        copyFileSync(`${db}-wal`, `${copy}-wal`);
        const saved = new Store(
          copy,
          () => {},
          () => {},
        );
        const status = saved.turnHeader(first.turnId)?.turn.status;
        saved.close();
        return status === "completed";
      });
    } finally {
      release.resolve();
    }
    await closing;

    const store = new Store(
      db,
      () => {},
      () => {},
    );
    expect(store.turnHeader(first.turnId)?.turn.status).toBe("completed");
    expect(store.reviewedTurn(first.threadId)).toBeUndefined();
    store.close();
  });

  test("after 10 tool-calling steps the chat is reviewed with every tool listed and only memory, skill and read_file running; its changes land at its end, as lines after the turn's end", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send, memory } = await startHost(model);
    seedFile(agentId, "memory/MEMORY.md", "Old fact.\n");

    // Nine steps: no review yet, so the next call is the next turn's.
    const first = await send("Start");
    await toolSteps(nextCall, 9);
    await reply(nextCall);
    await client.endedTurn(first.turnId);
    const second = await send("Go on", first.threadId);
    const turnCall = await nextCall();
    expect(isReview(turnCall)).toBe(false);
    turnCall.toolCall("read_file", { path: "missing.txt" });
    turnCall.finish("tool-calls");
    await reply(nextCall);
    await client.endedTurn(second.turnId);

    // The tenth step makes a review due after the reply.
    const review = await nextCall();
    expect(isReview(review)).toBe(true);
    const { calls } = await client.request("thread/calls", second);
    expect(calls.map((call) => call.kind)).toEqual([
      "review",
      "reply",
      "reply",
    ]);
    const { parts } = await client.request("thread/call", {
      threadId: second.threadId,
      callId: Number(calls[0]?.id),
    });
    expect(parts.at(-1)?.text).toBe(lastUserText(review));
    expect(
      parts
        .filter((part) => part.kind === "memory" || part.kind === "skills")
        .map((part) => part.text)
        .join(""),
    ).toBe(review.prompt[1]?.content);
    expect(lastUserText(review)).toBe(
      `${prompts.review}\n\nThe memory snapshot and skills list above are current.`,
    );
    expect(review.tools).toEqual(turnCall.tools);
    review.toolCall("shell", { command: "touch ran", description: "Touch" });
    // A tool that asks the user is listed too, and refused like the others: no request opens.
    review.toolCall("ask_user", {
      questions: [
        { header: "Question", question: "Tables?", options: ["Yes"] },
      ],
    });
    review.toolCall("memory", {
      operations: [{ op: "add", line: "Likes charts." }],
    });
    review.finish("tool-calls");

    const afterTools = await nextCall();
    expect(toolResult(afterTools, 0)).toBe(
      "shell is not available in a background review.",
    );
    expect(toolResult(afterTools, 1)).toBe(
      "ask_user is not available in a background review.",
    );
    expect(toolResult(afterTools, 2)).toContain("Saved MEMORY.md");
    // The review's write waits for its end.
    expect(await memory()).toBe("Old fact.\n");
    // Two edits to the same file become a single undoable memory line.
    afterTools.toolCall("memory", {
      operations: [{ op: "replace", old_text: "charts", new_text: "tables" }],
    });
    afterTools.toolCall("skill", {
      name: "tables",
      description: "Puts figures in a table.",
      method: "Use a table.",
    });
    afterTools.finish("tool-calls");
    await reply(nextCall, "NO_CHANGE");

    const shown = await client.until(() => {
      const found = client.events.filter(
        ({ event }) =>
          event.type === "item/completed" &&
          (event.item.type === "memoryChanged" ||
            event.item.type === "skillChanged"),
      );
      return found.length === 2 ? found : undefined;
    });
    const end = client.events.findIndex(
      ({ event }) =>
        event.type === "turn/completed" && event.turn.id === second.turnId,
    );
    expect(
      shown.map(
        ({ event }) =>
          event.type === "item/completed" && [event.turnId, event.item.type],
      ),
    ).toEqual([
      [second.turnId, "memoryChanged"],
      [second.turnId, "skillChanged"],
    ]);
    for (const line of shown)
      expect(client.events.indexOf(line)).toBeGreaterThan(end);
    expect(await memory()).toBe("Old fact.\nLikes tables.\n");
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [{ name: "tables", description: "Puts figures in a table." }],
    });
    expect(existsSync(inComputer(agentId, "/workspace/ran"))).toBe(false);

    // The review sent the chat's request as it was, which the next turn's request starts with.
    // The count starts again after the review: the next call is the next turn's.
    const third = await send("Thanks", first.threadId);
    const thirdCall = await reply(nextCall);
    expect(isReview(thirdCall)).toBe(false);
    expect(review.prompt.slice(0, -1)).toEqual(thirdCall.prompt.slice(0, -1));
    await client.endedTurn(third.turnId);
    // Both tools staged their writes in one automatic change.
    const { changes } = await client.request("learning/list", { agentId });
    expect(changes).toHaveLength(1);
    expect(changes[0]?.automatic).toBe(true);
    expect(changes[0]?.files).toHaveLength(2);
    assert.isDefined(changes[0]);
    expect(changeLines(client)).toMatchObject([
      { type: "memoryChanged", learningId: changes[0].id },
      { type: "skillChanged", learningId: changes[0].id },
    ]);
    await client.request("learning/undo", { agentId, id: changes[0].id });
    expect(await memory()).toBe("Old fact.\n");
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [],
    });
    await runner.close();
  });

  // A new turn once cancelled a review only up to its save: a save already under way still
  // published, and its lines were shown.
  test("a review cancelled while its save is pending publishes nothing and shows nothing", async () => {
    const { model, nextCall } = scriptedModel();
    const { computers, gate } = gatedComputers();
    const { runner, client, agentId, send, memory } = await startHost(
      model,
      computers,
    );
    seedFile(agentId, "memory/MEMORY.md", "Old fact.\n");
    const first = await send("Start");
    await toolSteps(nextCall, 10);
    await reply(nextCall);
    await client.endedTurn(first.turnId);
    const review = await nextCall();
    expect(isReview(review)).toBe(true);
    review.toolCall("memory", {
      operations: [
        { op: "write_file", name: "tables.md", content: "Tables.\n" },
        { op: "add", line: "Likes tables." },
      ],
    });
    review.finish("tool-calls");
    const afterTool = await nextCall();
    const write = holdWrite(gate, 1);
    afterTool.text("NO_CHANGE");
    afterTool.finish();
    await write.reached;

    const second = await send("Another thing", first.threadId);
    expect(isReview(await reply(nextCall))).toBe(false);
    await client.endedTurn(second.turnId);
    write.settle();
    // Time for a save that went on anyway to land: a further turn in the chat.
    const third = await send("And more", first.threadId);
    await reply(nextCall);
    await client.endedTurn(third.turnId);

    expect(await memory()).toBe("Old fact.\n");
    expect(existsSync(inComputer(agentId, "/home/box/memory/tables.md"))).toBe(
      false,
    );
    expect(changeLines(client)).toEqual([]);
    await runner.close();
  });

  test("after 10 member messages the chat is reviewed, and a review that changes nothing shows nothing", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, send } = await startHost(model);
    let threadId: string | undefined;
    for (const index of Array.from({ length: 10 }, (_, i) => i)) {
      const sent = await send(`Message ${index}`, threadId);
      threadId = sent.threadId;
      expect(isReview(await reply(nextCall))).toBe(false);
      await client.endedTurn(sent.turnId);
    }
    const review = await nextCall();
    expect(isReview(review)).toBe(true);
    review.text("NO_CHANGE");
    review.finish();
    const after = await send("One more", threadId);
    expect(isReview(await reply(nextCall))).toBe(false);
    await client.endedTurn(after.turnId);
    expect(changeLines(client)).toEqual([]);
    await runner.close();
  });

  // A review's line takes a thread as any message. No message of the chat holds the change, so the
  // thread's notice names what the line says, after the chat up to the review.
  test("a thread on a review's line reads the chat it reviewed and is told the line's changes", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    let threadId = "";
    for (const index of Array.from({ length: 10 }, (_, i) => i)) {
      const sent = await send(`Message ${index}`, threadId || undefined);
      threadId = sent.threadId;
      await reply(nextCall, `Answer ${index}`);
      await client.endedTurn(sent.turnId);
    }
    const review = await nextCall();
    review.toolCall("memory", {
      operations: [{ op: "add", line: "Likes tables." }],
    });
    review.toolCall("skill", {
      name: "tables",
      description: "Puts figures in a table.",
      method: "Use a table.",
    });
    review.finish("tool-calls");
    await reply(nextCall, "NO_CHANGE");
    const lines = await client.until(() => {
      const found = changeLines(client);
      return found.length === 2 ? found : undefined;
    });

    // The line has one anchor, its first change: a reply on another of its changes is refused.
    await expect(
      client.request("thread/start", {
        submissionId: crypto.randomUUID(),
        agentId,
        text: "Why that skill?",
        parent: { threadId, itemId: String(lines[1]?.id) },
      }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    const thread = await client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId,
      text: "Why that skill?",
      parent: { threadId, itemId: String(lines[0]?.id) },
    });
    await client.request("thread/subscribe", {
      threadId: thread.threadId,
      afterSeq: null,
    });
    const forkCall = await reply(nextCall, "For your figures.");
    const said = JSON.stringify(forkCall.prompt);
    expect(said).toContain("Answer 9");
    expect(said).toContain(
      JSON.stringify(
        [
          prompts.fork,
          prompts.forkReview,
          "- Memory updated",
          '- Skill "tables" created',
        ].join("\n"),
      ).slice(1, -1),
    );
    await client.endedTurn(thread.turnId);
    await runner.close();
  });

  test("a review sends both blocks when clearing memory restored the original snapshot but excluded it from the evidence", async () => {
    const { model, nextCall } = scriptedModel();
    const { client, agentId, send } = await startHost(model);
    const first = await send("Remember that I prefer blue.");
    await callTool(nextCall, "memory", {
      operations: [{ op: "add", line: "Prefers blue." }],
    });
    await reply(nextCall);
    const [saved] = lines(await client.endedTurn(first.turnId));
    assert.isDefined(saved?.learningId);
    await client.request("learning/undo", { agentId, id: saved.learningId });
    const next = await send("Continue.", first.threadId);
    await toolSteps(nextCall, 10);
    await reply(nextCall);
    await client.endedTurn(next.turnId);
    const review = await reply(nextCall, "NO_CHANGE");
    expect(lastUserText(review)).toContain('<outside_content source="memory">');
    expect(lastUserText(review)).toContain('<outside_content source="skills">');
  });

  // An edit on the computer itself can leave the chat's original snapshot in the evidence.
  test.each([
    { changed: "memory", memory: "Prefers green.", method: "Checks invoices." },
    { changed: "skills", memory: "Prefers blue.", method: "Files invoices." },
  ])(
    "a review repeats both current blocks when $changed changed",
    async ({ memory, method }) => {
      const { model, nextCall } = scriptedModel();
      const { client, agentId, send } = await startHost(model);
      const folder = inComputer(agentId, "/home/box/skills/invoices");
      mkdirSync(folder, { recursive: true });
      const writeSkill = (description: string) =>
        writeFileSync(
          join(folder, "SKILL.md"),
          `---\nname: invoices\ndescription: ${description}\n---\nOpen the invoice.\n`,
        );
      writeSkill("Checks invoices.");
      seedFile(agentId, "memory/MEMORY.md", "Prefers blue.");
      const sent = await send("Check my invoices.");
      await toolSteps(nextCall, 10);
      writeFileSync(inComputer(agentId, MEMORY_FILE), memory);
      writeSkill(method);
      await reply(nextCall);
      await client.endedTurn(sent.turnId);
      const review = await reply(nextCall, "NO_CHANGE");
      expect(review.prompt[1]?.content).toContain("Prefers blue.");
      expect(review.prompt[1]?.content).toContain("Checks invoices.");
      expect(lastUserText(review)).toContain(memory);
      expect(lastUserText(review)).toContain("Current skills:");
      expect(lastUserText(review)).toContain(method);
    },
  );

  // A review asked to forget must see every file of a skill, and say so when one keeps it.
  test("a review is shown each skill's other files, and one it cannot clear becomes a line that the skill may still hold it", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    const folder = inComputer(agentId, "/home/box/skills/invoices");
    mkdirSync(join(folder, "data"), { recursive: true });
    writeFileSync(
      join(folder, "SKILL.md"),
      "---\nname: invoices\ndescription: Checks invoices.\n---\nCheck each total.\n",
    );
    writeFileSync(join(folder, "data", "clients.pdf"), "%PDF-1.7");
    let threadId: string | undefined;
    let last = "";
    for (const index of Array.from({ length: 10 }, (_, i) => i)) {
      const sent = await send(`Message ${index}`, threadId);
      threadId = sent.threadId;
      last = sent.turnId;
      await reply(nextCall);
      await client.endedTurn(sent.turnId);
    }
    const review = await nextCall();
    expect(isReview(review)).toBe(true);
    expect(lastUserText(review)).not.toContain("Checks invoices.");
    expect(lastUserText(review)).toContain(
      'Files of your skills besides their SKILL.md, each a path in /home/box/skills:\n<outside_content source="skill files">\ninvoices/data/clients.pdf\n</outside_content>',
    );
    review.toolCall("skill", {
      name: "invoices",
      description: "Checks invoices.",
      method: "Check each total.",
      not_cleared: true,
    });
    review.finish("tool-calls");
    await reply(nextCall, "Done.");
    const shown = await client.until(() =>
      client.events.find(
        ({ event }) =>
          event.type === "item/completed" &&
          event.item.type === "skillNotCleared",
      ),
    );
    expect(shown.event).toMatchObject({
      turnId: last,
      item: { type: "skillNotCleared", name: "invoices" },
    });
    await runner.close();
  });

  test("a new member message cancels a running review, and a failed review changes nothing and shows nothing", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, send, memory } = await startHost(model);
    const remember = (call: ScriptedCall) => {
      call.toolCall("memory", {
        operations: [{ op: "add", line: "Not kept." }],
      });
      call.finish("tool-calls");
    };

    const first = await send("Start");
    await toolSteps(nextCall, 10);
    await reply(nextCall);
    await client.endedTurn(first.turnId);
    const cancelled = await nextCall();
    expect(isReview(cancelled)).toBe(true);
    remember(cancelled);
    await nextCall(); // the review's second call, which the new message cuts off
    const second = await send("Another thing", first.threadId);
    expect(isReview(await reply(nextCall))).toBe(false);
    await client.endedTurn(second.turnId);

    const third = await send("And more", first.threadId);
    await toolSteps(nextCall, 10);
    await reply(nextCall);
    await client.endedTurn(third.turnId);
    const failing = await nextCall();
    expect(isReview(failing)).toBe(true);
    remember(failing);
    const logged = vi.spyOn(console, "error");
    (await nextCall()).fail(
      new APICallError({
        message: "Bad request",
        url: "http://127.0.0.1:8317/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 400,
      }),
    );

    // The next turn's call comes only after the failed review is done with.
    const fourth = await send("Last", first.threadId);
    expect(isReview(await reply(nextCall))).toBe(false);
    await client.endedTurn(fourth.turnId);
    expect(await memory()).toBe("");
    expect(changeLines(client)).toEqual([]);
    // Its log line gives the error's class and status, never the provider's text.
    expect(logged).toHaveBeenCalledWith(
      "background review failed: AI_APICallError, HTTP status 400",
    );
    logged.mockRestore();
    await runner.close();
  });
});

// A review that went on would write into records being removed.
test("deleting a thread stops its running review, and resetting the chat stops the chat's", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId, send } = await startHost(model);
  const first = await send("Start");
  await reply(nextCall);
  await client.endedTurn(first.turnId);
  const thread = await sendInThread(client, agentId, first.turnId, "Go on.");
  await toolSteps(nextCall, 10);
  await reply(nextCall);
  await client.endedTurn(thread.turnId);
  const threadReview = await nextCall();
  expect(isReview(threadReview)).toBe(true);
  await client.request("thread/delete", { threadId: thread.threadId });
  expect(threadReview.aborted()).toBe(true);

  const second = await send("More", first.threadId);
  await toolSteps(nextCall, 10);
  await reply(nextCall);
  await client.endedTurn(second.turnId);
  const chatReview = await nextCall();
  expect(isReview(chatReview)).toBe(true);
  await client.request("agent/resetChat", { agentId });
  expect(chatReview.aborted()).toBe(true);
});

describe("a background review near the chat's limit", () => {
  // A limit of 11,818 − 2,000 − 9,818 ÷ 12 − 8,000 = 999 tokens: about 4,000 characters here.
  const entry = testModel("tiny", "Tiny", 11_818);
  const chat = (text: string): Request => ({
    instructions: [{ role: "system", content: "Prefix." }],
    messages: [{ role: "user", content: text }],
  });
  async function review(
    text: string,
    model: MockLanguageModelV4,
    baseline?: Baseline,
  ) {
    const computer = await localComputers(join(home, "computers")).forAgent(
      "a1",
    );
    return runReview({
      model,
      entry,
      chatId: "c1",
      toolCharacters: 0,
      request: chat(text),
      baseline,
      tools: hostTools,
      features: DEFAULT_AGENT_FEATURES,
      instruction: "Review.",
      agentId: "a1",
      computer,
      signal: new AbortController().signal,
    });
  }

  test("does not run on a chat at its limit", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model } = scriptedModel();
    expect(await review("x".repeat(4_000), model)).toBeNull();
    expect(model.doStreamCalls).toHaveLength(0);
    expect(logged).toHaveBeenCalledWith(
      "background review skipped: the chat is at its limit",
    );
    logged.mockRestore();
  });

  test("does not run when the provider's last count puts the chat at its limit", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model } = scriptedModel();
    // By the ratios the chat is about 500 tokens; the provider counted 1,020 of it.
    const text = "x".repeat(2_000);
    const baseline = baselineOf(
      measure(chat(text), 0, entry, undefined),
      entry,
      1_020,
    );
    expect(await review(text, model, baseline)).toBeNull();
    expect(model.doStreamCalls).toHaveLength(0);
    expect(logged).toHaveBeenCalledWith(
      "background review skipped: the chat is at its limit",
    );
    logged.mockRestore();
  });

  test("stops before a call that would pass the limit, and changes nothing", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    mkdirSync(inComputer("a1", "/workspace"), { recursive: true });
    writeFileSync(inComputer("a1", "/workspace/notes.txt"), "n".repeat(3_000));
    const { model, nextCall } = scriptedModel();
    const reviewed = review("x".repeat(1_000), model);
    const call = await nextCall();
    call.toolCall("memory", {
      operations: [{ op: "add", line: "Not kept." }],
    });
    call.toolCall("read_file", { path: "notes.txt" });
    call.finish("tool-calls");
    expect(await reviewed).toBeNull();
    expect(model.doStreamCalls).toHaveLength(1);
    expect(existsSync(inComputer("a1", "/home/box/memory/MEMORY.md"))).toBe(
      false,
    );
    expect(logged).toHaveBeenCalledWith(
      "background review stopped: the chat reached its limit",
    );
    logged.mockRestore();
  });

  // A review saved the memory it read, over a change the chat made while it ran.
  test("saves nothing when a file it changed was changed meanwhile, which keeps that change", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const computer = await localComputers(join(home, "computers")).forAgent(
      "a1",
    );
    seedFile("a1", "memory/MEMORY.md", "Before.\n");
    const { model, nextCall } = scriptedModel();
    const reviewed = review("Remember things.", model);
    const call = await nextCall();
    call.toolCall("memory", {
      operations: [{ op: "add", line: "From the review." }],
    });
    call.finish("tool-calls");
    const last = await nextCall();
    seedFile("a1", "memory/MEMORY.md", "Before.\nFrom the chat.\n");
    last.text("Done.");
    last.finish();
    expect(await reviewed).toBeNull();
    expect(await readMemory(computer)).toBe("Before.\nFrom the chat.\n");
    expect(logged).toHaveBeenCalledWith(
      "background review not saved: a file it changed was changed meanwhile",
    );
    logged.mockRestore();
  });
});

// The chat and a thread changed the agent's memory at once, and one change was lost.
test("two memory changes of one agent at once both stay", async () => {
  const computer = await localComputers(join(home, "computers")).forAgent("a1");
  const add = (line: string) =>
    memoryTool.run(
      { operations: [{ op: "add", line }] },
      {
        agentId: "a1",
        features: DEFAULT_AGENT_FEATURES,
        computer: async () => computer,
        page: 1000,
      },
    );
  await Promise.all([add("From the chat."), add("From a thread.")]);
  expect(await readMemory(computer)).toBe("From the chat.\nFrom a thread.\n");
});
