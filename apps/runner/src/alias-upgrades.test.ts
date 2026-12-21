import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  errorCodes,
  MAX_ALIAS_IMPACT,
  type ModelAlias,
} from "@yourterms/protocol";
import { afterEach, expect, test, vi } from "vitest";
import type { Client } from "./fixtures/client.ts";
import {
  callTool,
  home,
  inComputer,
  reply,
  send,
  sendInThread,
  setModel,
  useHost,
  userTexts,
} from "./fixtures/host.ts";
import { scriptedModel, testModel } from "./fixtures/scripted-model.ts";
import { newThread, Store } from "./store.ts";

const host = useHost("alias-upgrades");
const original = {
  name: "Design",
  description: "",
  modelId: "large",
  effort: "high" as const,
};
const weeklyCheck = {
  instruction: "List overdue invoices.",
  when: "Mondays at nine",
  schedule: "0 9 * * 1",
  report: "every",
};
const draftQuestion = {
  questions: [{ header: "Draft", question: "Include?", options: ["All"] }],
};

async function open() {
  const { model, nextCall } = scriptedModel();
  const started = await host.startHost(model, {
    models: [
      { ...testModel("large", "Large", 400_000), efforts: ["high"] },
      {
        ...testModel("small", "Small", 30_000),
        provider: { id: "another", name: "Another" },
        readsImages: false,
      },
    ],
  });
  return { ...started, nextCall };
}

async function start() {
  const { client, agentId, runner, nextCall } = await open();
  const { alias } = await client.request("model/createAlias", original);
  const selection = {
    aliasId: alias.id,
    modelId: alias.modelId,
    effort: alias.effort,
  };
  const { agent } = await client.request("agent/update", {
    agentId,
    selection,
  });
  return {
    client,
    runner,
    agentId,
    agent,
    nextCall,
    selection,
    alias: {
      id: alias.id,
      name: "Writing",
      description: "For drafts",
      modelId: "small",
    },
  };
}

// The last two drafts and the main chat are on the second page.
const draftCount = MAX_ALIAS_IMPACT + 2;
const draftId = (index: number) => `-${String(index).padStart(4, "0")}`;
const lastDraft = draftId(draftCount - 1);
const previousDraft = draftId(draftCount - 2);

async function manyThreads(count = draftCount) {
  const first = await start();
  await first.runner.close();
  const store = new Store(
    join(home, "runner.db"),
    () => {},
    () => {},
  );
  store.transaction(() => {
    for (let i = 0; i < count; i++) {
      const id = draftId(i);
      const thread = newThread(
        {
          id,
          title: "Draft",
          agentId: first.agentId,
          ownerChatId: first.agent.chatId,
          ...first.selection,
          archived: false,
          parent: null,
        },
        first.agent.createdAt,
      );
      store.append(id, { type: "thread/updated", thread });
    }
  });
  store.close();
  return { ...(await open()), alias: first.alias };
}

async function reviewed(client: Client, alias: ModelAlias) {
  let page = await client.request("model/previewAlias", { alias });
  while (page.next)
    page = await client.request("model/previewAlias", {
      alias,
      after: page.next,
    });
  return { alias, revision: page.revision };
}

// Hold the yield between pages while requests on the real socket finish, including
// any file removal before a deletion commits. The list request follows the first page.
async function beginUpgrade(
  client: Client,
  alias: ModelAlias,
  includeThreads = true,
) {
  const change = { ...(await reviewed(client, alias)), includeThreads };
  vi.useFakeTimers({ toFake: ["setImmediate"], fakeNodeBuiltins: true });
  const upgrading = client.request("model/upgradeAlias", change);
  expect((await client.request("model/list", {})).aliases[0]?.modelId).toBe(
    "large",
  );
  return {
    change,
    finish() {
      resumePages();
      return upgrading;
    },
  };
}

function resumePages() {
  if (!vi.isFakeTimers()) return;
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
}

afterEach(resumePages);

function publish(client: Client, alias: ModelAlias) {
  vi.runOnlyPendingTimers();
  return client.until(() =>
    client.modelLists
      .at(-1)
      ?.aliases.find(
        (current) =>
          current.id === alias.id && current.modelId === alias.modelId,
      ),
  );
}

async function workingDraft() {
  const opened = await manyThreads();
  const { client } = opened;
  const threadId = draftId(0);
  await client.request("thread/subscribe", { threadId, afterSeq: null });
  const { turnId } = await client.request("turn/start", {
    threadId,
    submissionId: crypto.randomUUID(),
    text: "First draft",
  });
  return { ...opened, threadId, turnId };
}

test("a reply finishing on a reviewed thread leaves the upgrade valid", async () => {
  const { client, alias, nextCall, turnId } = await workingDraft();
  const call = await nextCall();
  const upgrade = await beginUpgrade(client, alias);
  call.text("Done.");
  call.finish();
  await client.turnCompleted(turnId);
  expect((await client.request("model/list", {})).aliases[0]?.modelId).toBe(
    "large",
  );
  await upgrade.finish();
  expect((await client.request("model/list", {})).aliases[0]?.modelId).toBe(
    "small",
  );
});

test("a short answer, a routine pause and another agent's rename leave the review intact", async () => {
  const { client, agentId, alias, nextCall } = await manyThreads();
  const { agent } = await client.request("agent/create", {
    name: "Separate",
    selection: { modelId: "large" },
  });
  const { threadId } = await send(client, agentId, "Save the weekly check.");
  const call = await nextCall();
  call.toolCall("call_tool", {
    id: "save_routine",
    input: { name: "Weekly", ...weeklyCheck },
  });
  call.toolCall("ask_user", draftQuestion);
  call.finish("tool-calls");
  await nextCall();
  const { requests } = await client.request("request/list", {
    threadIds: [threadId],
  });
  const { routines } = await client.request("routine/list", { agentId });
  const upgrade = await beginUpgrade(client, alias);
  await Promise.all([
    client.request("request/answer", {
      threadId,
      requestId: requests[0]?.item.id ?? "",
      answer: { type: "text", text: "All" },
    }),
    client.request("routine/update", {
      routineId: routines[0]?.id ?? "",
      paused: true,
    }),
    client.request("agent/update", { agentId: agent.id, name: "Renamed" }),
  ]);
  await upgrade.finish();
  expect((await client.request("model/list", {})).aliases[0]?.modelId).toBe(
    "small",
  );
});

test.each(["queue", "answer"] as const)(
  "new oversized text in the %s of an already reviewed thread stops the upgrade",
  async (kind) => {
    const { client, alias, nextCall, threadId, turnId } = await workingDraft();
    await callTool(nextCall, "ask_user", draftQuestion);
    await nextCall();
    const { requests } = await client.request("request/list", {
      threadIds: [threadId],
    });
    const text = "q".repeat(15_000);
    const sendText = {
      queue: () =>
        client.request("turn/start", {
          threadId,
          turnId,
          text,
          queue: true,
          submissionId: crypto.randomUUID(),
        }),
      answer: () =>
        client.request("request/answer", {
          threadId,
          requestId: requests[0]?.item.id ?? "",
          answer: { type: "text", text },
        }),
    };
    const upgrade = await beginUpgrade(client, alias);
    await sendText[kind]();
    await expect(upgrade.finish()).rejects.toMatchObject({
      code: errorCodes.submission_conflict,
    });
    const { items } = await client.request("model/previewAlias", { alias });
    expect(items[0]).toMatchObject({
      id: threadId,
      blocked: kind === "queue",
      adaptAnswer: kind === "answer",
    });
  },
);

test("returning a waiting message invalidates review, removing the returned copy leaves it valid", async () => {
  const { client, alias, nextCall, threadId, turnId } = await workingDraft();
  await nextCall();
  await client.request("turn/start", {
    threadId,
    turnId,
    text: "q".repeat(15_000),
    queue: true,
    submissionId: crypto.randomUUID(),
  });
  const { snapshot } = await client.request("thread/subscribe", {
    threadId,
    afterSeq: null,
  });
  const message = { threadId, itemId: snapshot?.live[0]?.item.id ?? "" };
  const first = await beginUpgrade(client, alias);
  await client.request("followUp/return", message);
  await expect(first.finish()).rejects.toMatchObject({
    code: errorCodes.submission_conflict,
  });
  const second = await beginUpgrade(client, alias);
  await client.request("followUp/withdraw", message);
  await second.finish();
  const after = await client.request("thread/subscribe", {
    threadId,
    afterSeq: null,
  });
  expect(after.snapshot?.thread.modelId).toBe("small");
});

test.each(["selection change", "rename", "deletion"] as const)(
  "a thread %s behind the verification cursor invalidates the whole review",
  async (kind) => {
    const { client, alias } = await manyThreads();
    const threadId = draftId(0);
    const edit = {
      "selection change": () =>
        client.request("thread/setModel", {
          threadId,
          selection: { modelId: "large" },
        }),
      rename: () =>
        client.request("thread/update", { threadId, title: "Revised" }),
      deletion: () => client.request("thread/delete", { threadId }),
    };
    const upgrade = await beginUpgrade(client, alias);
    await edit[kind]();
    await expect(upgrade.finish()).rejects.toMatchObject({
      code: errorCodes.submission_conflict,
    });
    expect((await client.request("model/list", {})).aliases[0]?.modelId).toBe(
      "large",
    );
    expect(
      client.events.some(
        ({ event }) =>
          event.type === "thread/updated" && event.thread.modelId === "small",
      ),
    ).toBe(false);
  },
);

test("a large upgrade serves other requests during review and writing, preserving new choices and queued work", async () => {
  const { client, alias, agentId, nextCall } = await manyThreads();
  const { threadId, turnId } = await send(client, agentId, "First");
  await nextCall();
  const upgrade = await beginUpgrade(client, alias);
  await publish(client, alias);
  const [fresh] = await Promise.all([
    client.request("thread/start", {
      agentId,
      submissionId: crypto.randomUUID(),
      text: "Another draft",
    }),
    client.request("thread/setModel", {
      threadId: lastDraft,
      selection: { modelId: "large" },
    }),
    client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId,
      turnId,
      queue: true,
      text: "q".repeat(15000),
    }),
    expect(
      client.request("model/upgradeAlias", upgrade.change),
    ).rejects.toMatchObject({
      code: errorCodes.alias_busy,
    }),
    expect(
      client.request("model/updateAlias", {
        id: alias.id,
        name: "Editing",
        description: "",
      }),
    ).rejects.toMatchObject({ code: errorCodes.alias_busy }),
    expect(
      client.request("model/deleteAlias", { id: alias.id }),
    ).rejects.toMatchObject({
      code: errorCodes.alias_busy,
    }),
  ]);
  await upgrade.finish();
  const snapshot = async (id: string) =>
    (await client.request("thread/subscribe", { threadId: id, afterSeq: null }))
      .snapshot?.thread;
  expect(await snapshot(draftId(0))).toMatchObject({
    modelId: "small",
    aliasId: alias.id,
  });
  const kept = await Promise.all(
    [lastDraft, fresh.threadId, threadId].map(snapshot),
  );
  expect(kept.map((thread) => [thread?.modelId, thread?.aliasId])).toEqual([
    ["large", undefined],
    ["large", undefined],
    ["large", undefined],
  ]);
  const switched = client.events.flatMap(({ event }) =>
    event.type === "thread/updated" && event.thread.modelId === "small"
      ? [event.thread.id]
      : [],
  );
  expect(new Set(switched).size).toBe(draftCount - 1);
});

test("a restart discards an interrupted verification and accepts a different review", async () => {
  const { client, runner, alias } = await manyThreads(2 * MAX_ALIAS_IMPACT);
  await beginUpgrade(client, alias);
  // Stage the second page, leaving the main chat to be verified.
  vi.runOnlyPendingTimers();
  expect((await client.request("model/list", {})).aliases[0]?.modelId).toBe(
    "large",
  );
  const closing = runner.close();
  resumePages();
  await closing;
  const { client: back } = await open();
  expect((await back.request("model/list", {})).aliases[0]?.modelId).toBe(
    "large",
  );
  await back.request("model/upgradeAlias", {
    ...(await reviewed(back, alias)),
    includeThreads: false,
  });
  const last = await back.request("thread/subscribe", {
    threadId: lastDraft,
    afterSeq: null,
  });
  expect(last.snapshot?.thread.modelId).toBe("large");
  expect(last.snapshot?.thread.aliasId).toBeUndefined();
});

test("a restart finishes the approved exclusions and preserves a later explicit choice", async () => {
  const { client, runner, alias } = await manyThreads();
  await beginUpgrade(client, alias, false);
  await publish(client, alias);
  const [before] = await Promise.all([
    client.request("thread/subscribe", {
      threadId: previousDraft,
      afterSeq: null,
    }),
    client.request("thread/setModel", {
      threadId: lastDraft,
      selection: { aliasId: alias.id, modelId: alias.modelId },
    }),
  ]);
  expect(before.snapshot?.thread.aliasId).toBe(alias.id);
  const closing = runner.close();
  resumePages();
  await closing;
  const { client: back } = await open();
  const excluded = await back.request("thread/subscribe", {
    threadId: previousDraft,
    afterSeq: null,
  });
  expect(excluded.snapshot?.thread.modelId).toBe("large");
  expect(excluded.snapshot?.thread.aliasId).toBeUndefined();
  const after = await back.request("thread/subscribe", {
    threadId: lastDraft,
    afterSeq: null,
  });
  expect(after.snapshot?.thread).toMatchObject({
    modelId: "small",
    aliasId: alias.id,
  });
  expect((await back.request("agent/list", {})).agents[0]?.modelId).toBe(
    "small",
  );
});

test.each([
  ["alias", "model"],
  ["default", "model"],
  ["alias", "effort"],
  ["default", "effort"],
] as const)(
  "changing the %s delivers an answer that waited through a restart without its %s",
  async (change, missing) => {
    const first = await start();
    const { client, agentId, alias } = first;
    const { threadId } = await send(client, agentId, "Draft it.");
    await callTool(first.nextCall, "ask_user", {
      questions: [
        { header: "Style", question: "How long?", options: ["Brief"] },
      ],
    });
    await first.nextCall();
    const { requests } = await client.request("request/list", {
      threadIds: [threadId],
    });
    await client.request("request/answer", {
      threadId,
      requestId: requests[0]?.item.id ?? "",
      answer: { type: "text", text: "Two paragraphs." },
    });
    await first.runner.close();

    const { model, nextCall } = scriptedModel();
    const target = missing === "model" ? "small" : "large";
    const { client: back } = await host.startHost(model, {
      models: [
        { ...testModel(target, "Available", 400_000), efforts: ["low"] },
      ],
    });
    const chat = { threadId, afterSeq: null };
    const before = await back.request("thread/subscribe", chat);
    expect(before.snapshot?.thread.activeTurnId).toBeNull();
    expect(before.snapshot?.turns).toHaveLength(1);
    const selection = { modelId: target, effort: "low" } as const;
    const switchModel = {
      alias: async () => {
        const replacement = { ...alias, ...selection };
        const { revision } = await back.request("model/previewAlias", {
          alias: replacement,
        });
        await back.request("model/upgradeAlias", {
          alias: replacement,
          revision,
        });
      },
      default: () => back.request("agent/update", { agentId, selection }),
    };
    await switchModel[change]();
    const woken = back.startedTurns(threadId);
    expect(woken).toHaveLength(1);
    const call = await reply(nextCall);
    expect(call.effort).toBe("low");
    expect(userTexts(call.prompt).at(-1)).toContain("Two paragraphs.");
    await back.turnCompleted(String(woken[0]));
    const after = await back.request("thread/subscribe", chat);
    expect(after.snapshot?.turns.map((turn) => turn.modelId)).toEqual([
      "large",
      target,
    ]);
  },
);

test.each([true, false])(
  "upgrading one alias preserves archived work and its authorship, include threads = %s",
  async (includeThreads) => {
    const { client, agentId, nextCall, alias, selection } = await start();
    const { alias: other } = await client.request("model/createAlias", {
      ...original,
      name: "Other",
    });
    const { agent: separate } = await client.request("agent/create", {
      name: "Separate",
      selection: { ...selection, aliasId: other.id },
    });
    const { agent: direct } = await client.request("agent/create", {
      name: "Direct",
      selection: { modelId: "large" },
    });
    const chat = await send(client, agentId, "Draft it.");
    await reply(nextCall);
    await client.turnCompleted(chat.turnId);
    const branch = await sendInThread(
      client,
      agentId,
      chat.turnId,
      "An alternative.",
    );
    await reply(nextCall);
    await client.turnCompleted(branch.turnId);
    const threadId = branch.threadId;
    await client.request("thread/setModel", { threadId, selection });
    await client.request("thread/update", { threadId, archived: true });
    const preview = await client.request("model/previewAlias", { alias });
    expect(preview).toMatchObject({
      providerChange: true,
      smallerContext: true,
      losesImages: true,
      next: null,
    });
    expect(preview.items).toHaveLength(2);
    expect(preview.items).toContainEqual(
      expect.objectContaining({ kind: "thread", id: threadId, archived: true }),
    );
    await client.request("model/upgradeAlias", {
      alias,
      revision: preview.revision,
      includeThreads,
    });
    expect(client.modelLists.at(-1)?.aliases).toEqual(
      expect.arrayContaining([alias, other]),
    );
    const { agents } = await client.request("agent/list", {});
    expect(agents).toEqual(expect.arrayContaining([separate, direct]));
    const changed = agents.find(({ id }) => id === agentId);
    expect(changed).toMatchObject({ modelId: "small", aliasId: alias.id });
    expect(changed?.effort).toBeUndefined();
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    expect(snapshot?.thread.archived).toBe(true);
    expect(snapshot?.thread.modelId).toBe(includeThreads ? "small" : "large");
    expect(snapshot?.thread.aliasId).toBe(
      includeThreads ? alias.id : undefined,
    );
    expect(snapshot?.thread.effort).toBe(includeThreads ? undefined : "high");
    expect(snapshot?.turns.at(-1)?.modelId).toBe("large");
  },
);

test("inherited and explicit routine choices appear in the preview, and inheritance survives the upgrade", async () => {
  const { client, agentId, nextCall, alias, selection } = await start();
  const { turnId } = await send(client, agentId, "Save both weekly checks.");
  const call = await nextCall();
  call.toolCall("call_tool", {
    id: "save_routine",
    input: { name: "Weekly", ...weeklyCheck },
  });
  call.toolCall("call_tool", {
    id: "save_routine",
    input: {
      name: "Fridays",
      ...weeklyCheck,
      when: "Fridays at nine",
      schedule: "0 9 * * 5",
    },
  });
  call.finish("tool-calls");
  await reply(nextCall);
  await client.turnCompleted(turnId);
  const { routines } = await client.request("routine/list", { agentId });
  const routineId = routines.find(({ name }) => name === "Fridays")?.id;
  if (!routineId) throw new Error("No Friday routine");
  await client.request("routine/setModel", { routineId, selection });
  const { items, revision } = await client.request("model/previewAlias", {
    alias,
  });
  expect(items.filter(({ kind }) => kind === "routine")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "Weekly", inherited: true }),
      expect.objectContaining({ id: routineId, inherited: false }),
    ]),
  );
  await client.request("model/upgradeAlias", { alias, revision });
  const after = await client.request("routine/list", { agentId });
  expect(
    after.routines.find(({ name }) => name === "Weekly")?.selection,
  ).toBeUndefined();
  expect(after.routines.find(({ id }) => id === routineId)?.selection).toEqual({
    modelId: "small",
    aliasId: alias.id,
  });
});

test("a queue that grew after preview requires review, then only its own conversation keeps its old choice", async () => {
  const { client, agentId, nextCall, alias, selection } = await start();
  const { agent: ready } = await client.request("agent/create", {
    name: "Ready",
    selection,
  });
  const { threadId, turnId } = await send(client, agentId, "First");
  const call = await nextCall();
  const before = await client.request("model/previewAlias", { alias });
  const text = "q".repeat(15_000);
  await client.request("turn/start", {
    submissionId: crypto.randomUUID(),
    threadId,
    turnId,
    text,
    queue: true,
  });
  await expect(
    client.request("model/upgradeAlias", { alias, revision: before.revision }),
  ).rejects.toMatchObject({ code: errorCodes.submission_conflict });
  const preview = await client.request("model/previewAlias", { alias });
  expect(
    preview.items.filter(({ blocked }) => blocked).map(({ id }) => id),
  ).toEqual([agentId]);
  await client.request("model/upgradeAlias", {
    alias,
    revision: preview.revision,
  });
  const { agents } = await client.request("agent/list", {});
  expect(agents.find(({ id }) => id === ready.id)).toMatchObject({
    modelId: "small",
    aliasId: alias.id,
  });
  const kept = agents.find(({ id }) => id === agentId);
  expect(kept).toMatchObject({ modelId: "large", effort: "high" });
  expect(kept?.aliasId).toBeUndefined();
  call.text("Done.");
  call.finish();
  const queued = await reply(nextCall);
  expect(userTexts(queued.prompt)).toContain(text);
});

test("confirmation covers every page, agent names and the reviewed destination", async () => {
  const { client, alias, selection } = await start();
  const created = await Promise.all(
    Array.from({ length: MAX_ALIAS_IMPACT }, (_, i) =>
      client.request("agent/create", { name: `Assistant ${i}`, selection }),
    ),
  );
  const first = await client.request("model/previewAlias", { alias });
  expect(first.items).toHaveLength(MAX_ALIAS_IMPACT);
  if (!first.next) throw new Error("No second page");
  const last = await client.request("model/previewAlias", {
    alias,
    after: first.next,
  });
  expect(last.items).toHaveLength(1);
  expect(last.next).toBeNull();
  await expect(
    client.request("model/upgradeAlias", { alias, revision: first.revision }),
  ).rejects.toMatchObject({ code: errorCodes.submission_conflict });
  await expect(
    client.request("model/upgradeAlias", {
      alias: { ...alias, modelId: "large" },
      revision: last.revision,
    }),
  ).rejects.toMatchObject({ code: errorCodes.submission_conflict });
  await Promise.all([
    expect(
      client.request("model/upgradeAlias", { alias, revision: last.revision }),
    ).rejects.toMatchObject({ code: errorCodes.submission_conflict }),
    client.request("agent/update", {
      agentId: first.items[0]?.agentId ?? "",
      name: "Revised",
    }),
  ]);
  await client.request("model/upgradeAlias", await reviewed(client, alias));
  const { agents } = await client.request("agent/list", {});
  expect(agents.filter(({ modelId }) => modelId === "small")).toHaveLength(
    created.length + 1,
  );
});

test("switching to a text model marks the original image as omitted and switching back restores it", async () => {
  const { client, agentId, nextCall, alias } = await start();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  mkdirSync(inComputer(agentId, "/workspace"), { recursive: true });
  writeFileSync(inComputer(agentId, "/workspace/chart.png"), png);
  const { turnId } = await send(client, agentId, "Check the chart.");
  const call = await nextCall();
  call.toolCall("view_image", { path: "chart.png" });
  call.finish("tool-calls");
  await reply(nextCall);
  await client.turnCompleted(turnId);
  const preview = await client.request("model/previewAlias", { alias });
  await client.request("model/upgradeAlias", {
    alias,
    revision: preview.revision,
  });
  const next = await send(client, agentId, "What happened?");
  const small = await reply(nextCall);
  expect(JSON.stringify(small.prompt)).not.toContain(png.toString("base64"));
  expect(userTexts(small.prompt).join(" ")).toContain(
    "this model cannot read it",
  );
  await client.turnCompleted(next.turnId);
  const { calls } = await client.request("thread/calls", next);
  const main = calls.find((c) => c.kind === "reply");
  if (!main) throw new Error("Missing main reply");
  const detail = await client.request("thread/call", {
    threadId: next.threadId,
    callId: main.id,
  });
  expect(detail.parts.find((part) => part.kind === "cut")?.text).toContain(
    "this model cannot read it",
  );
  await setModel(client, agentId, "large");
  await send(client, agentId, "And now?");
  expect(JSON.stringify((await reply(nextCall)).prompt)).toContain(
    png.toString("base64"),
  );
});
