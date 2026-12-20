import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { errorCodes } from "@yourterms/protocol";
import { assert, expect, test } from "vitest";
import {
  callTool,
  gatedComputers,
  inComputer,
  reply,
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
  await restarted.request("learning/undo", { agentId, id });
  expect(await restarted.request("memory/read", { agentId })).toEqual({
    text: "",
  });
  expect(
    (await restarted.request("learning/list", { agentId })).changes[0]?.undone,
  ).toBe(true);
  const fresh = await send(restarted, agentId, "Check today's invoices.");
  await toolSteps(nextCall, 10);
  const chat = await reply(nextCall);
  await restarted.endedTurn(fresh.turnId);
  expect(JSON.stringify(chat.prompt)).toContain("blue ledger");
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

test("a file edited while undo is staging keeps the entire multi-file save", async () => {
  const { model, nextCall } = scriptedModel();
  const { computers, gate } = gatedComputers();
  const { client, agentId } = await host.startHost(model, { computers });
  await client.request("memory/write", { agentId, text: "First.\n" });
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
  await client.request("skill/add", {
    agentId,
    data: Buffer.from(
      zip({
        "SKILL.md":
          "---\nname: letters\ndescription: Print letters.\n---\n\nPrint.\n",
        "old.png": logo,
      }),
    ).toString("base64"),
  });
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
  await client.endedTurn(turnId);
  const old = inComputer(agentId, "/home/box/skills/letters/old.png");
  expect(existsSync(old)).toBe(false);
  const { changes } = await client.request("learning/list", { agentId });
  expect(changes[0]?.files).toHaveLength(3);
  assert.isDefined(changes[0]);
  await client.request("learning/undo", { agentId, id: changes[0].id });
  expect(
    (await client.request("skill/list", { agentId })).skills[0]?.description,
  ).toBe("Print letters.");
  expect(readFileSync(old)).toEqual(logo);
  expect(
    existsSync(inComputer(agentId, "/home/box/skills/letters/new.png")),
  ).toBe(false);
});
