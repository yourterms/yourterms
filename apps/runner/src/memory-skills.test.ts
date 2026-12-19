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
import { errorCodes, type Item, type Turn } from "@yourterms/protocol";
import { APICallError } from "ai";
import type { MockLanguageModelV4 } from "ai/test";
import { describe, expect, test, vi } from "vitest";
import type { Computers } from "./computer-types.ts";
import { config } from "./config.ts";
import { type Baseline, baselineOf, measure } from "./counting.ts";
import type { Client } from "./fixtures/client.ts";
import {
  gatedComputers,
  home,
  inComputer,
  poll,
  reply,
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
import { MEMORY_FILE, memoryTool, readMemory, writeMemory } from "./memory.ts";
import { loadPrompts, type Request } from "./prompt.ts";
import { runReview } from "./review.ts";
import { skillsBlock } from "./skills.ts";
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

const skillMd = (name: string, description: string, body = "Steps.") =>
  Buffer.from(
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
  ).toString("base64");

describe("memory", () => {
  test("the memory tool changes lines and writes detail files, refuses past 4,000 characters with how much to free, and each change is a line after its call", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send, memory } = await startHost(model);
    await client.request("memory/write", {
      agentId,
      text: "Prefers short answers.\nUses Dutch.\n",
    });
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
    await expect(
      client.request("memory/write", { agentId, text: "x".repeat(4001) }),
    ).rejects.toMatchObject({ code: errorCodes.invalid_params });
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
    await client.request("memory/write", { agentId, text: "Old fact.\n" });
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
  test("a memory change whose save fails leaves the member's save sent meanwhile, which waits for it", async () => {
    const { model, nextCall } = scriptedModel();
    const { computers, gate } = gatedComputers();
    const { runner, client, agentId, send, memory } = await startHost(
      model,
      computers,
    );
    await client.request("memory/write", { agentId, text: "Old fact.\n" });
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
    // The member's save waits for the agent's change, which fails, and then goes in.
    const saving = client.request("memory/write", {
      agentId,
      text: "From the member.\n",
    });
    write.settle(new Error("The disk is full."));
    await saving;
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
    await client.request("memory/write", {
      agentId,
      text: "Prefers brief answers.\n",
    });
    await client.request("skill/add", {
      agentId,
      data: skillMd("monthly-report", "Builds the monthly report."),
    });
    const { threadId, turnId } = await send("Hello");
    const block =
      'Current memory:\n<outside_content source="memory">\nPrefers brief answers.\n</outside_content>\n\nCurrent skills:\n<outside_content source="skills">\n- monthly-report: Builds the monthly report. (/home/box/skills/monthly-report/SKILL.md)\n</outside_content>\n\nCurrent connector tools, which call_tool runs by ID:\n<outside_content source="connectors">\n\n</outside_content>';
    expect((await reply(nextCall)).prompt[1]).toEqual({
      role: "system",
      content: block,
    });
    await client.endedTurn(turnId);

    await client.request("memory/write", { agentId, text: "Changed.\n" });
    await client.request("skill/remove", { agentId, name: "monthly-report" });
    const next = await send("Again", threadId);
    expect((await reply(nextCall)).prompt[1]).toEqual({
      role: "system",
      content: block,
    });
    await client.endedTurn(next.turnId);

    // The chat after a reset is a new one, which reads them again.
    await client.request("agent/resetChat", { agentId });
    const other = await send("A new chat");
    expect((await reply(nextCall)).prompt[1]).toEqual({
      role: "system",
      content:
        'Current memory:\n<outside_content source="memory">\nChanged.\n</outside_content>\n\nCurrent skills:\n<outside_content source="skills">\n\n</outside_content>\n\nCurrent connector tools, which call_tool runs by ID:\n<outside_content source="connectors">\n\n</outside_content>',
    });
    await client.endedTurn(other.turnId);
    await runner.close();
  });

  // As Claude Code's, a chat's list takes at most 1% of the model's window.
  test("a chat's skills list takes at most 1% of its model's window, rebuilt at the first turn on another model, and the review lists every skill", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    const description = "d".repeat(1000);
    const names = Array.from(
      { length: 20 },
      (_, index) => `skill-${String(index + 1).padStart(2, "0")}`,
    );
    for (const name of names)
      await client.request("skill/add", {
        agentId,
        data: skillMd(name, description),
      });
    const lines = names.map(
      (name) => `- ${name}: ${description} (/home/box/skills/${name}/SKILL.md)`,
    );
    const list = (shown: number) =>
      `Current skills:\n<outside_content source="skills">\n${lines.slice(0, shown).join("\n")}\n</outside_content>\nThis list leaves out ${20 - shown} of the 20 skills to stay short; each skill is a folder in /home/box/skills with its SKILL.md.`;
    /** The memory and skills block of a turn's request. */
    const block = async (text: string, threadId?: string, modelId?: string) => {
      const sent = await send(text, threadId, modelId);
      const call = await nextCall();
      call.text("Done.");
      call.finish();
      await client.endedTurn(sent.turnId);
      return {
        threadId: sent.threadId,
        block: String(call.prompt[1]?.content),
      };
    };

    // 1% of 400,000 tokens at 4 characters a token is 16,000 characters: the block as sent, with
    // its frame and note, is 15,935 with 15 skills and 16,985 with 16.
    const first = await block("Hello");
    expect(first.block).toContain(list(15));
    // Small's 1% is 4,000 characters: 3,334 with 3 skills, 4,384 with 4.
    const switched = await block("Shorter", first.threadId, "small");
    expect(switched.block).toContain(list(3));
    expect((await block("Again", first.threadId, "small")).block).toBe(
      switched.block,
    );
    expect((await block("Back", first.threadId, "scripted")).block).toBe(
      first.block,
    );

    // A review lists every current skill: it is the one place the agent finds them all.
    const reviewed = await send("Work", first.threadId);
    await toolSteps(nextCall, 10);
    await reply(nextCall);
    await client.endedTurn(reviewed.turnId);
    const review = await nextCall();
    expect(lastUserText(review)).toContain(
      `Current skills:\n<outside_content source="skills">\n${lines.join("\n")}\n</outside_content>`,
    );
    review.text("NO_CHANGE");
    review.finish();
    await runner.close();
  });

  // The prefix is rebuilt by the model it was built for, not by the turn before, so a thread forked
  // from a reply on another model and a turn after one that never built a prefix both get the list
  // sized for their model.
  test("a fork from a reply on another model and a turn after a failed one rebuild the skills list for their model", async () => {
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
    await writeMemory(await local.forAgent(agentId), "Prefers mornings.");
    const description = "d".repeat(1000);
    for (const index of Array.from({ length: 20 }, (_, i) => i + 1))
      await client.request("skill/add", {
        agentId,
        data: skillMd(`skill-${String(index).padStart(2, "0")}`, description),
      });
    const shown = (call: ScriptedCall) =>
      (String(call.prompt[1]?.content).match(/\(\/home\/box\/skills\//g) ?? [])
        .length;
    const answer = async (turnId: string) => {
      const call = await nextCall();
      call.text("Done.");
      call.finish();
      await client.endedTurn(turnId);
      return call;
    };

    const chat = await send("Hello");
    expect(shown(await answer(chat.turnId))).toBe(15);
    await setModel(client, agentId, "small");
    // The fork's first request repeats the chat's at its message, list and all, so its first
    // reply reuses the chat's cache; its next turn is the first built for the small model.
    const forked = await sendInThread(
      client,
      agentId,
      chat.turnId,
      "In a thread",
    );
    expect(shown(await answer(forked.turnId))).toBe(15);
    const next = await send("Again", forked.threadId);
    expect(shown(await answer(next.turnId))).toBe(3);

    // A chat turn on the small model fails before it builds its prefix; the next one builds it.
    failing.memory = true;
    const failed = await send("Shorter");
    expect((await client.endedTurn(failed.turnId)).status).toBe("failed");
    failing.memory = false;
    const after = await send("Once more");
    expect(shown(await answer(after.turnId))).toBe(3);
  });

  // The room counts what the model receives, so escaping and stripping move the cut.
  test.each([
    [
      "an escaped tag makes a description longer",
      "Stops at </outside_content> here.",
      "Stops at &lt;/outside_content> here.",
    ],
    [
      "stripped tag characters make it shorter",
      "Plain\u{E0041}\u{E0042}\u{E0043}\u{E0044}\u{E0045} text.",
      "Plain text.",
    ],
  ])(
    "the skills list's room counts the list as sent: %s",
    (_, written, sent) => {
      const skills = [
        { name: "alpha", description: written },
        { name: "beta", description: "b".repeat(200) },
      ];
      const alpha = `- alpha: ${sent} (/home/box/skills/alpha/SKILL.md)`;
      const beta = `- beta: ${"b".repeat(200)} (/home/box/skills/beta/SKILL.md)`;
      const whole = `Current skills:\n<outside_content source="skills">\n${alpha}\n${beta}\n</outside_content>`;
      expect(skillsBlock(skills, whole.length)).toBe(whole);
      expect(skillsBlock(skills, whole.length - 1)).toBe(
        `Current skills:\n<outside_content source="skills">\n${alpha}\n</outside_content>\nThis list leaves out 1 of the 2 skills to stay short; each skill is a folder in /home/box/skills with its SKILL.md.`,
      );
    },
  );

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
  test("skills are added from a SKILL.md or a zip, listed, replaced and removed, and an unsafe or invalid one is refused", async () => {
    const { model } = scriptedModel();
    const { runner, client, agentId } = await startHost(model);
    const archive = zip({
      "pdf-forms/SKILL.md":
        "---\nname: pdf-forms\ndescription: >-\n  Fills PDF\n  forms.\nmetadata:\n  version: 1\n---\n\nRun scripts/fill.py.\n",
      "pdf-forms/scripts/fill.py": "print('filled')\n",
      "__MACOSX/pdf-forms/._SKILL.md": "resource fork",
    });
    expect(
      await client.request("skill/add", {
        agentId,
        data: archive.toString("base64"),
      }),
    ).toEqual({
      skill: { name: "pdf-forms", description: "Fills PDF forms." },
    });
    expect(
      readFileSync(
        inComputer(agentId, "/home/box/skills/pdf-forms/scripts/fill.py"),
        "utf8",
      ),
    ).toBe("print('filled')\n");
    await client.request("skill/add", {
      agentId,
      data: skillMd("brief", '"Writes a brief: short, plain."'),
    });
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [
        { name: "brief", description: "Writes a brief: short, plain." },
        { name: "pdf-forms", description: "Fills PDF forms." },
      ],
    });

    // A zip with SKILL.md at its root replaces the skill of the same name, folder and all.
    await client.request("skill/add", {
      agentId,
      data: zip({
        "SKILL.md": "---\nname: pdf-forms\ndescription: Fills forms.\n---\n",
      }).toString("base64"),
    });
    expect(
      existsSync(inComputer(agentId, "/home/box/skills/pdf-forms/scripts")),
    ).toBe(false);

    for (const data of [
      zip({
        "SKILL.md": "---\nname: evil\ndescription: Escapes.\n---\n",
        "../../outside.txt": "escaped",
      }),
      zip({ "notes/README.md": "No skill here." }),
      Buffer.from("---\ndescription: No name.\n---\n"),
      Buffer.from("---\nname: Not_Valid\ndescription: Bad name.\n---\n"),
      // Closed past the 16 KiB listing reads, so it would never be listed.
      Buffer.from(
        `---\nname: long-header\ndescription: Fine.\nnotes: ${"x".repeat(16 * 1024)}\n---\n`,
      ),
    ]) {
      await expect(
        client.request("skill/add", { agentId, data: data.toString("base64") }),
      ).rejects.toMatchObject({ code: errorCodes.invalid_params });
    }
    expect(existsSync(inComputer(agentId, "/home/box/outside.txt"))).toBe(
      false,
    );

    await client.request("skill/remove", { agentId, name: "brief" });
    expect(await client.request("skill/list", { agentId })).toEqual({
      skills: [{ name: "pdf-forms", description: "Fills forms." }],
    });
    await expect(
      client.request("skill/remove", { agentId, name: "brief" }),
    ).rejects.toMatchObject({ code: errorCodes.not_found });
    await runner.close();
  });

  // A member sends a skill in the chat for the agent to install; the skill tool writes only text,
  // so a zip with a binary file could not be installed from there.
  test("install_skill installs a skill from a zip in the agent's computer, a binary file as it was, as skill/add adds one", async () => {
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

  test("the skill tool writes SKILL.md with its front matter, shown as created, then updated", async () => {
    const { model, nextCall } = scriptedModel();
    const { runner, client, agentId, send } = await startHost(model);
    const { turnId } = await send("Save how we do the report.");
    const input = {
      name: "monthly-report",
      description: "Builds the monthly report: figures, then the summary.",
      method: "1. Export the figures.\n2. Write the summary.",
    };
    for (const method of [input.method, "1. Export.\n2. Summarise."]) {
      const call = await nextCall();
      call.toolCall("skill", { ...input, method });
      call.finish("tool-calls");
    }
    await reply(nextCall);
    const turn = await client.endedTurn(turnId);
    expect(lines(turn)).toEqual([
      expect.objectContaining({ name: "monthly-report", change: "created" }),
      expect.objectContaining({ name: "monthly-report", change: "updated" }),
    ]);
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
    await client.request("memory/write", { agentId, text: "Old fact.\n" });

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
    expect(lastUserText(review)).toBe(
      `${prompts.review}\n\nCurrent memory:\n<outside_content source="memory">\nOld fact.\n</outside_content>\n\nCurrent skills:\n<outside_content source="skills">\n\n</outside_content>`,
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
      operations: [{ op: "add", line: "Likes tables." }],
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
    await client.request("memory/write", { agentId, text: "Old fact.\n" });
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
    await writeMemory(computer, "Before.\n");
    const { model, nextCall } = scriptedModel();
    const reviewed = review("Remember things.", model);
    const call = await nextCall();
    call.toolCall("memory", {
      operations: [{ op: "add", line: "From the review." }],
    });
    call.finish("tool-calls");
    const last = await nextCall();
    await writeMemory(computer, "Before.\nFrom the chat.\n");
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
      { agentId: "a1", computer: async () => computer, page: 1000 },
    );
  await Promise.all([add("From the chat."), add("From a thread.")]);
  expect(await readMemory(computer)).toBe("From the chat.\nFrom a thread.\n");
});
