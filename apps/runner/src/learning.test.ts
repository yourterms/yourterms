import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { errorCodes } from "@yourterms/protocol";
import { assert, expect, test } from "vitest";
import {
  callTool,
  gatedComputers,
  inComputer,
  inspectKnowledge,
  reply,
  seedFile,
  send,
  toolSteps,
  useHost,
} from "./fixtures/host.ts";
import { scriptedModel } from "./fixtures/scripted-model.ts";
import { zip } from "./fixtures/zip.ts";
import { MEMORY_FILE } from "./memory.ts";

const host = useHost("learning-test");

test("a save survives restart and chat reset, belongs to one agent and expires", async () => {
  const { model, nextCall } = scriptedModel();
  const { runner, client, agentId, clock } = await host.startHost(model);
  const { turnId } = await send(
    client,
    agentId,
    "Remember I use the blue ledger.",
  );
  await callTool(nextCall, "memory", {
    operations: [{ op: "add", line: "Uses the blue ledger." }],
  });
  await reply(nextCall);
  await client.endedTurn(turnId);
  await client.request("agent/resetChat", { agentId });
  await runner.close();

  const { client: restarted } = await host.startHost(model, { clock });
  const { changes } = await restarted.request("learning/list", { agentId });
  expect(changes).toEqual([
    {
      id: expect.any(Number),
      at: clock.clock.now(),
      automatic: false,
      undone: false,
      files: [
        {
          path: "memory/MEMORY.md",
          before: null,
          after: "Uses the blue ledger.\n",
        },
      ],
    },
  ]);
  assert.isDefined(changes[0]);
  const id = changes[0].id;
  const { agent } = await restarted.request("agent/create", { name: "Other" });
  expect(
    await restarted.request("learning/list", { agentId: agent.id }),
  ).toEqual({ changes: [], next: null });
  await expect(
    restarted.request("learning/undo", { agentId: agent.id, id }),
  ).rejects.toMatchObject({ code: errorCodes.not_found });

  // An open chat keeps its original snapshot. A review of it must exclude both that old
  // snapshot and old user messages, including across restart.
  const old = await send(restarted, agentId, "Check the blue ledger.");
  await reply(nextCall);
  await restarted.endedTurn(old.turnId);
  const inspect = await inspectKnowledge(restarted, old);
  expect(await inspect("memory")).toContain("Uses the blue ledger.");
  await restarted.request("learning/undo", { agentId, id });
  expect(await inspect("memory")).toBeNull();
  expect(restarted.sourcesErased).toEqual([agentId]);
  expect(await restarted.request("memory/read", { agentId })).toEqual({
    text: "",
    truncated: false,
  });
  expect(
    (await restarted.request("learning/list", { agentId })).changes[0]?.undone,
  ).toBe(true);
  const fresh = await send(restarted, agentId, "Check today's invoices.");
  await toolSteps(nextCall, 10);
  const chat = await reply(nextCall);
  await restarted.endedTurn(fresh.turnId);
  expect(JSON.stringify(chat.prompt)).toContain("blue ledger");
  const reused = await inspectKnowledge(restarted, fresh);
  expect(await reused("memory")).toBeNull();
  const review = await reply(nextCall, "NO_CHANGE");
  expect(JSON.stringify(review.prompt)).toContain("today's invoices");
  expect(JSON.stringify(review.prompt)).not.toContain("blue ledger");
  clock.advance(30 * 24 * 60 * 60_000);
  expect(await restarted.request("learning/list", { agentId })).toEqual({
    changes: [],
    next: null,
  });
  await expect(
    restarted.request("learning/undo", { agentId, id }),
  ).rejects.toMatchObject({ code: errorCodes.not_found });
});

test("undo during a prefix read hides that snapshot across restart, but a review can read the same words afresh", async () => {
  const { model, nextCall } = scriptedModel();
  const { computers, gate } = gatedComputers();
  const { runner, client, agentId } = await host.startHost(model, {
    computers,
  });
  const save = await send(client, agentId, "Remember my colour.");
  await callTool(nextCall, "memory", {
    operations: [{ op: "add", line: "Prefers blue." }],
  });
  await reply(nextCall);
  await client.endedTurn(save.turnId);
  const { changes } = await client.request("learning/list", { agentId });
  assert.isDefined(changes[0]);
  await client.request("agent/resetChat", { agentId });

  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  gate.read = async (path) => {
    if (path !== MEMORY_FILE) return;
    read.resolve();
    await resume.promise;
  };
  const sent = await send(client, agentId, "Choose a colour.");
  await read.promise;
  await client.request("learning/undo", { agentId, id: changes[0].id });
  resume.resolve();
  expect((await reply(nextCall)).prompt[1]?.content).toContain("Prefers blue.");
  await client.endedTurn(sent.turnId);
  const inspect = await inspectKnowledge(client, sent);
  expect(await inspect("memory")).toBeNull();
  await runner.close();

  // The file on the agent's computer can change independently of the open conversation.
  writeFileSync(inComputer(agentId, MEMORY_FILE), "Prefers blue.\n");
  const { client: restarted } = await host.startHost(model);
  const again = await send(restarted, agentId, "Check the palette.");
  await toolSteps(nextCall, 10);
  await reply(nextCall);
  await restarted.endedTurn(again.turnId);
  await reply(nextCall, "NO_CHANGE");
  const reused = await inspectKnowledge(restarted, again);
  const current = await inspectKnowledge(restarted, again, "review");
  expect(await reused("memory")).toBeNull();
  expect(await current("memory")).toContain("Prefers blue.");
});

test("undoing a new skill and clearing memory in chat hide only the erased source in earlier calls", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await host.startHost(model);
  seedFile(agentId, "memory/MEMORY.md", "Prefers blue.");
  const save = await send(client, agentId, "Save this method.");
  await callTool(nextCall, "skill", {
    name: "letters",
    description: "Print letters.",
    method: "Print.",
  });
  await reply(nextCall);
  await client.endedTurn(save.turnId);
  const { changes } = await client.request("learning/list", { agentId });
  assert.isDefined(changes[0]);
  await client.request("agent/resetChat", { agentId });
  const old = await send(client, agentId, "Print today's letters.");
  await reply(nextCall);
  await client.endedTurn(old.turnId);
  const inspect = await inspectKnowledge(client, old);
  expect(await inspect("skills")).toContain("Print letters.");
  await client.request("learning/undo", { agentId, id: changes[0].id });
  expect(await inspect("skills")).toBeNull();
  expect(await inspect("memory")).toContain("Prefers blue.");
  expect(client.sourcesErased).toEqual([agentId]);

  const clear = await send(client, agentId, "Forget my colour preference.");
  await callTool(nextCall, "memory", {
    operations: [{ op: "remove", text: "Prefers blue." }],
  });
  await reply(nextCall);
  await client.endedTurn(clear.turnId);
  expect(await inspect("memory")).toBeNull();
  expect(client.sourcesErased).toEqual([agentId, agentId]);
});

test("a review clearing memory hides earlier snapshots only once it publishes", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await host.startHost(model);
  seedFile(agentId, "memory/MEMORY.md", "Prefers blue.");
  const sent = await send(client, agentId, "Please forget that colour.");
  await toolSteps(nextCall, 10);
  await reply(nextCall);
  await client.endedTurn(sent.turnId);
  await callTool(nextCall, "memory", {
    operations: [{ op: "replace", old_text: "Prefers blue.", new_text: " " }],
  });
  const staged = await nextCall();
  const inspect = await inspectKnowledge(client, sent);
  expect(await inspect("memory")).toContain("Prefers blue.");
  staged.text("Done.");
  staged.finish("stop");
  await client.event(
    ({ event }) =>
      event.type === "item/completed" && event.item.type === "memoryChanged",
  );
  expect(await inspect("memory")).toBeNull();
  expect(client.sourcesErased).toEqual([agentId]);
});

test("a file edited while undo is staging keeps the entire multi-file save", async () => {
  const { model, nextCall } = scriptedModel();
  const { computers, gate } = gatedComputers();
  const { client, agentId } = await host.startHost(model, { computers });
  seedFile(agentId, "memory/MEMORY.md", "First.\n");
  const { turnId } = await send(
    client,
    agentId,
    "Remember the office address.",
  );
  await callTool(nextCall, "memory", {
    operations: [
      { op: "write_file", name: "office.md", content: "14 Short Road" },
      { op: "add", line: "See office.md" },
    ],
  });
  await reply(nextCall);
  await client.endedTurn(turnId);
  const { changes } = await client.request("learning/list", { agentId });
  const began = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  gate.write = async () => {
    began.resolve();
    await resume.promise;
  };
  assert.isDefined(changes[0]);
  const undo = client.request("learning/undo", { agentId, id: changes[0].id });
  await began.promise;
  writeFileSync(inComputer(agentId, MEMORY_FILE), "Edited while staging.");
  resume.resolve();
  await expect(undo).rejects.toMatchObject({
    code: errorCodes.learning_conflict,
  });
  expect((await client.request("memory/read", { agentId })).text).toBe(
    "Edited while staging.",
  );
  expect(
    readFileSync(inComputer(agentId, "/home/box/memory/office.md"), "utf8"),
  ).toBe("14 Short Road");
  expect(
    (await client.request("learning/list", { agentId })).changes[0]?.undone,
  ).toBe(false);
});

test("undoing a chat installation restores omitted binary assets and removes new ones", async () => {
  const { model, nextCall } = scriptedModel();
  const { client, agentId } = await host.startHost(model);
  const logo = Buffer.from([0, 0xff, 0xaa]);
  seedFile(
    agentId,
    "skills/letters/SKILL.md",
    "---\nname: letters\ndescription: Print letters.\n---\n\nPrint.\n",
  );
  seedFile(agentId, "skills/letters/old.png", logo);
  writeFileSync(
    inComputer(agentId, "workspace/new.zip"),
    zip({
      "SKILL.md":
        "---\nname: letters\ndescription: Draft letters.\n---\n\nDraft.\n",
      "new.png": logo,
    }),
  );
  const { turnId } = await send(client, agentId, "Install this version.");
  await callTool(nextCall, "install_skill", { path: "new.zip" });
  await reply(nextCall);
  const turn = await client.endedTurn(turnId);
  const old = inComputer(agentId, "/home/box/skills/letters/old.png");
  expect(existsSync(old)).toBe(false);
  const { changes } = await client.request("learning/list", { agentId });
  expect(changes[0]?.files).toHaveLength(3);
  assert.isDefined(changes[0]);
  expect(turn.items.find((item) => item.type === "skillChanged")).toMatchObject(
    {
      name: "letters",
      learningId: changes[0].id,
    },
  );
  await client.request("agent/resetChat", { agentId });
  const oldCall = await send(client, agentId, "Draft a letter.");
  await reply(nextCall);
  await client.endedTurn(oldCall.turnId);
  const inspect = await inspectKnowledge(client, oldCall);
  await client.request("learning/undo", { agentId, id: changes[0].id });
  expect(await inspect("skills")).toContain("Draft letters.");
  expect(client.sourcesErased).toEqual([]);
  expect(
    (await client.request("skill/list", { agentId })).skills[0]?.description,
  ).toBe("Print letters.");
  expect(readFileSync(old)).toEqual(logo);
  expect(
    existsSync(inComputer(agentId, "/home/box/skills/letters/new.png")),
  ).toBe(false);
});
