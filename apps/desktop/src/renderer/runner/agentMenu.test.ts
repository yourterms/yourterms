import {
  type ClientMethod,
  errorCodes,
  MAX_ROUTINE_RUNS,
  type McpServer,
  type Routine,
  type RoutineRun,
} from "@yourterms/protocol";
import { expect, test } from "vitest";
import type { RunnerBridge, RunnerReply } from "../../preload/bridge.ts";
import { createAgentMenu } from "./agentMenu.ts";

type Sent = {
  method: ClientMethod;
  params: unknown;
  answer: (reply: RunnerReply<ClientMethod>) => void;
};

// Stands in for window.host's requests and the preload's sign-in: records each request for the
// test to answer, and lets the test end the sign-in either way.
function fakeHost() {
  const sent: Sent[] = [];
  const request: RunnerBridge["request"] = (method, params) =>
    new Promise((resolve) => {
      sent.push({ method, params, answer: resolve as Sent["answer"] });
    });
  let finishSignIn: (failed: boolean) => void = () => {};
  const menu = createAgentMenu(
    request,
    () =>
      new Promise<void>((resolve, reject) => {
        finishSignIn = (failed) => (failed ? reject(new Error()) : resolve());
      }),
    () => ({ models: [], aliases: [] }),
  );
  return {
    menu,
    sent: (method: ClientMethod) => sent.filter((s) => s.method === method),
    finishSignIn: (failed: boolean) => finishSignIn(failed),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const skill = (name: string) => ({ name, description: `About ${name}` });

test("a late instructions read leaves a newer save in place", async () => {
  const host = fakeHost();
  const read = host.menu.loadInstructions("a1");
  const saved = host.menu.beginInstructions("a1");
  saved("Check the ticket board");
  host.sent("instructions/read")[0]?.answer({
    outcome: "result",
    result: { text: "Old job" },
  });
  expect(await read).toBeNull();
  expect(host.menu.getState().instructions.a1).toBe("Check the ticket board");
});

test("the latest visit reads another client's edit even if the previous read comes back first", async () => {
  const { menu, sent } = fakeHost();
  const first = menu.loadInstructions("a1");
  const second = menu.loadInstructions("a1");
  sent("instructions/read")[0]?.answer({
    outcome: "result",
    result: { text: "Old job" },
  });
  await first;
  sent("instructions/read")[1]?.answer({
    outcome: "result",
    result: { text: "New job" },
  });
  await second;
  expect(menu.getState().instructions.a1).toBe("New job");
});

test("a late save keeps the instructions read on a later visit", async () => {
  const { menu, sent } = fakeHost();
  const saved = menu.beginInstructions("a1");
  const read = menu.loadInstructions("a1");
  sent("instructions/read")[0]?.answer({
    outcome: "result",
    result: { text: "Changed elsewhere" },
  });
  await read;
  saved("Earlier save");
  expect(menu.getState().instructions.a1).toBe("Changed elsewhere");
});

function server(id: string, change: Partial<McpServer> = {}): McpServer {
  return {
    id,
    agentId: "a1",
    name: `server-${id}`,
    transport: {
      type: "http",
      url: "https://mcp.example.com/mcp",
      headerNames: [],
      oauthClientId: null,
    },
    icon: null,
    state: "connected",
    error: null,
    tools: [{ name: "send_mail", description: "Sends mail", enabled: true }],
    createdAt: 1,
    ...change,
  };
}

test("Show more during a refresh appends to the new first page", async () => {
  const { menu, sent } = fakeHost();
  const first = menu.loadSkills("a1");
  sent("skill/list")[0]?.answer({
    outcome: "result",
    result: { skills: [skill("draft")], next: "draft" },
  });
  await first;
  const refresh = menu.loadSkills("a1");
  const more = menu.loadSkills("a1", "draft");
  sent("skill/list")[1]?.answer({
    outcome: "result",
    result: { skills: [skill("audit"), skill("draft")], next: "draft" },
  });
  await refresh;
  sent("skill/list")[2]?.answer({
    outcome: "result",
    result: { skills: [skill("letters")] },
  });
  await more;
  expect(menu.getState().skills.a1?.skills.map(({ name }) => name)).toEqual([
    "audit",
    "draft",
    "letters",
  ]);
});

test("a removal keeps earlier skill pages and discards a read it overtook", async () => {
  const { menu, sent } = fakeHost();
  const load = menu.loadSkills("a1");
  sent("skill/list")[0]?.answer({
    outcome: "result",
    result: { skills: [skill("draft")], next: "draft" },
  });
  await load;
  const page = menu.loadSkills("a1", menu.getState().skills.a1?.next);
  expect(sent("skill/list")[1]?.params).toEqual({
    agentId: "a1",
    after: "draft",
  });
  sent("skill/list")[1]?.answer({
    outcome: "result",
    result: { skills: [skill("letters"), skill("tax")], next: "tax" },
  });
  await page;
  const late = menu.loadSkills("a1", "tax");
  const remove = menu.removeSkill("a1", "letters");
  sent("skill/remove")[0]?.answer({ outcome: "result", result: {} });
  await remove;
  sent("skill/list")[2]?.answer({
    outcome: "result",
    result: { skills: [skill("vat")] },
  });
  await late;
  expect(menu.getState().skills.a1).toEqual({
    skills: [skill("draft"), skill("tax")],
    next: "tax",
  });
});

// The member asked for it gone; a host that no longer has it agrees.
test.each([
  [{ outcome: "result", result: {} }],
  [
    {
      outcome: "error",
      error: { code: errorCodes.not_found, message: "gone" },
    },
  ],
] as const)(
  "a skill and a server removed with %o leave their lists",
  async (reply) => {
    const host = fakeHost();
    void host.menu.loadSkills("a1");
    host.sent("skill/list")[0]?.answer({
      outcome: "result",
      result: { skills: [skill("drafting"), skill("review")] },
    });
    void host.menu.loadServers("a1");
    host.sent("mcpServer/list")[0]?.answer({
      outcome: "result",
      result: { servers: [server("s1"), server("s2")] },
    });
    await settle();

    const late = host.menu.loadSkills("a1");
    const removingSkill = host.menu.removeSkill("a1", "drafting");
    host.sent("skill/remove")[0]?.answer(reply);
    const removingServer = host.menu.removeServer("a1", "s1");
    host.sent("mcpServer/remove")[0]?.answer(reply);

    expect(await removingSkill).toBeNull();
    expect(await removingServer).toBeNull();
    host.sent("skill/list")[1]?.answer({
      outcome: "result",
      result: { skills: [skill("drafting"), skill("review")] },
    });
    await late;
    const state = host.menu.getState();
    expect(state.skills.a1?.skills.map(({ name }) => name)).toEqual(["review"]);
    expect(state.servers.a1?.map(({ id }) => id)).toEqual(["s2"]);
  },
);

test("a server that fails to remove stays, and says why", async () => {
  const host = fakeHost();
  void host.menu.loadServers("a1");
  host.sent("mcpServer/list")[0]?.answer({
    outcome: "result",
    result: { servers: [server("s1")] },
  });
  await settle();

  const removing = host.menu.removeServer("a1", "s1");
  host.sent("mcpServer/remove")[0]?.answer({ outcome: "noReply" });

  expect(await removing).toBe("host.noAnswer");
  expect(host.menu.getState().servers.a1?.map(({ id }) => id)).toEqual(["s1"]);
});

test("an added server joins the list as the host saved it, and a tool switch shows the host's answer", async () => {
  const host = fakeHost();
  void host.menu.loadServers("a1");
  host.sent("mcpServer/list")[0]?.answer({
    outcome: "result",
    result: { servers: [server("s1")] },
  });
  await settle();

  // The host saves a server whatever happens, so one that failed to connect is listed too.
  const failed = server("s2", { state: "failed", error: "Refused", tools: [] });
  const adding = host.menu.addServer({
    agentId: "a1",
    name: "server-s2",
    transport: {
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer secret" },
      oauthClient: null,
    },
  });
  host.sent("mcpServer/add")[0]?.answer({
    outcome: "result",
    result: { server: failed },
  });
  expect(await adding).toEqual(failed);

  const switching = host.menu.setTool("s1", "send_mail", false);
  const off = server("s1", {
    tools: [{ name: "send_mail", description: "Sends mail", enabled: false }],
  });
  host.sent("mcpServer/setTool")[0]?.answer({
    outcome: "result",
    result: { server: off },
  });
  expect(await switching).toBeNull();

  expect(host.menu.getState().servers.a1).toEqual([off, failed]);
});

test("a server whose name the host refuses says to check the name and address", async () => {
  const host = fakeHost();

  const adding = host.menu.addServer({
    agentId: "a1",
    name: "mail",
    transport: { type: "stdio", command: "npx", args: [], env: {} },
  });
  host.sent("mcpServer/add")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.invalid_params, message: "name taken" },
  });

  expect(await adding).toBe("connections.invalid");
});

// A sign-in the host took whose connection then failed said nothing, so the member saw no reason
// the request stayed open.
test.each([
  ["connections", false, "connected", null],
  ["connections", true, "needs_sign_in", "connections.signInFailed"],
  // The host refused and marked the server failed, its row saying why, such as to add it again.
  ["connections", true, "failed", null],
  // Activity has no server row to say why Reconnect failed.
  ["activity", true, "failed", "connections.failed"],
] as const)(
  "a sign-in from %s (failed: %s) reads the servers again (%s) and says why unless the row does",
  async (from, failed, serverState, reason) => {
    const host = fakeHost();

    const signingIn = host.menu.signIn("a1", "s1", from);
    await settle();
    expect(host.sent("mcpServer/list")).toHaveLength(0);
    host.finishSignIn(failed);
    await settle();
    const listed = server("s1", { state: serverState });
    host.sent("mcpServer/list")[0]?.answer({
      outcome: "result",
      result: { servers: [listed] },
    });

    expect(await signingIn).toBe(reason);
    expect(host.menu.getState().servers.a1).toEqual([listed]);
  },
);

test("a missing skill and an interrupted read explain why the viewer could not open the file", async () => {
  const { menu, sent } = fakeHost();
  const skill = menu.readKnowledge("a1", "invoices");
  sent("skill/read")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.not_found, message: "gone" },
  });
  expect(await skill).toBe("skills.gone");
  const memory = menu.readKnowledge("a1");
  sent("memory/read")[0]?.answer({ outcome: "noReply" });
  expect(await memory).toBe("host.noAnswer");
});

test("a read started before Undo cannot bring back a discarded skill", async () => {
  const { menu, sent } = fakeHost();
  const skills = menu.loadSkills("a1");
  const undo = menu.undoLearning("a1", 42);
  sent("learning/undo")[0]?.answer({ outcome: "result", result: {} });
  expect(await undo).toBeNull();
  sent("skill/list")[0]?.answer({
    outcome: "result",
    result: { skills: [skill("invoices")] },
  });
  await skills;
  expect(menu.getState().skills.a1).toBeUndefined();
});

test("Undo drops just the agent's old skill list once the host confirms", async () => {
  const { menu, sent } = fakeHost();
  const other = menu.loadSkills("a2");
  sent("skill/list")[0]?.answer({
    outcome: "result",
    result: { skills: [skill("letters")] },
  });
  const list = menu.loadSkills("a1");
  sent("skill/list")[1]?.answer({
    outcome: "result",
    result: { skills: [skill("invoices")] },
  });
  await Promise.all([other, list]);

  const undo = menu.undoLearning("a1", 42);
  const request = sent("learning/undo")[0];
  expect(request?.params).toEqual({ agentId: "a1", id: 42 });
  expect(menu.getState().skills.a1?.skills).toEqual([skill("invoices")]);
  request?.answer({ outcome: "result", result: {} });
  expect(await undo).toBeNull();
  expect(menu.getState().skills.a2?.skills).toEqual([skill("letters")]);
  expect(menu.getState().skills.a1).toBeUndefined();
});

test("a conversation link retrieves the exact save and preserves its Undone status", async () => {
  const { menu, sent } = fakeHost();
  const read = menu.learningChange("a1", 42);
  const request = sent("learning/list")[0];
  expect(request?.params).toEqual({ agentId: "a1", before: 43 });
  const change = {
    id: 42,
    at: 1,
    automatic: true,
    undone: true,
    files: [{ path: "memory/MEMORY.md", before: null, after: "Use euros." }],
  };
  request?.answer({
    outcome: "result",
    result: { changes: [change], next: null },
  });
  expect(await read).toEqual(change);
});

test("a missing save never exposes the next older change", async () => {
  const { menu, sent } = fakeHost();
  const read = menu.learningChange("a1", 42);
  sent("learning/list")[0]?.answer({
    outcome: "result",
    result: {
      changes: [
        {
          id: 41,
          at: 1,
          automatic: false,
          undone: false,
          files: [
            { path: "memory/MEMORY.md", before: null, after: "Use pounds." },
          ],
        },
      ],
      next: null,
    },
  });
  expect(await read).toBe("learning.gone");
});

test.each([
  [errorCodes.learning_conflict, "learning.conflict"],
  [errorCodes.not_found, "learning.gone"],
] as const)(
  "a refused Undo (%i) distinguishes a later edit from a missing change",
  async (code, reason) => {
    const { menu, sent } = fakeHost();
    const undo = menu.undoLearning("a1", 42);
    sent("learning/undo")[0]?.answer({
      outcome: "error",
      error: { code, message: "refused" },
    });
    expect(await undo).toBe(reason);
  },
);

// Every connector run of a chat asks for the servers when it shows (code review): asks while one
// read is on its way share it, and a later ask reads again, for an icon the host learned since.
test("reads of an agent's servers share the one on its way, and a later one reads again", async () => {
  const host = fakeHost();
  const first = host.menu.loadServers("a1");
  const second = host.menu.loadServers("a1");
  expect(host.sent("mcpServer/list")).toHaveLength(1);
  host.sent("mcpServer/list")[0]?.answer({
    outcome: "result",
    result: { servers: [server("s1")] },
  });
  expect(await first).toBeNull();
  expect(await second).toBeNull();

  void host.menu.loadServers("a1");
  expect(host.sent("mcpServer/list")).toHaveLength(2);
  host.sent("mcpServer/list")[1]?.answer({
    outcome: "result",
    result: { servers: [server("s1", { icon: "data:image/png;base64,AAAA" })] },
  });
  await settle();
  expect(host.menu.getState().servers.a1?.[0]?.icon).toBe(
    "data:image/png;base64,AAAA",
  );
});

function routine(id: string, change: Partial<Routine> = {}): Routine {
  return {
    id,
    agentId: "a1",
    threadId: null,
    name: `Routine ${id}`,
    instruction: "List the open invoices.",
    when: "Every Monday at 9:00",
    schedule: "0 9 * * 1",
    timeZone: "Europe/Brussels",
    report: "every",
    paused: false,
    createdAt: 1,
    nextRunAt: 100,
    lastRun: null,
    ...change,
  };
}

function run(id: string, change: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id,
    routineId: "r1",
    at: 50,
    status: "completed",
    result: "Nothing is overdue.",
    threadId: null,
    turnId: null,
    message: null,
    ...change,
  };
}

// The host names the run each change is about (`routine/updated`'s `run`): an open history shows a
// run as it starts and as it ends without reading the list again, and holds one routine's only.
test("a routine's update keeps its list and its history current, its run once however often it changes", async () => {
  const host = fakeHost();
  host.menu.watchRoutines("a1");
  host.sent("routine/list")[0]?.answer({
    outcome: "result",
    result: { routines: [routine("r1"), routine("r2")] },
  });
  void host.menu.loadRuns("r1");
  host.sent("routine/runs")[0]?.answer({
    outcome: "result",
    result: { runs: [run("old")], more: false },
  });
  await settle();

  const running = run("new", { status: "running", result: null });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1", { nextRunAt: 200 }), run: running },
  });
  // A time missed while the run still runs is the routine's newest line, and the run ends after it.
  const missed = run("missed", { status: "missed", result: "Not run." });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1", { lastRun: missed }), run: missed },
  });
  const ended = run("new", { result: "3 invoices are open." });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1", { lastRun: missed }), run: ended },
  });

  const state = host.menu.getState();
  expect(state.runs.r1).toEqual([missed, ended, run("old")]);
  expect(
    state.routines.a1?.map(({ id, nextRunAt }) => [id, nextRunAt]),
  ).toEqual([
    ["r1", 100],
    ["r2", 100],
  ]);
});

test("the chat and a different agent's Routines tab keep their lists through updates and deletes", async () => {
  const host = fakeHost();
  host.menu.watchRoutines("a1");
  const chat = routine("r1");
  host.sent("routine/list")[0]?.answer({
    outcome: "result",
    result: { routines: [chat] },
  });
  await settle();
  const closeTab = host.menu.watchRoutines("a2");
  const tab = routine("r3", { agentId: "a2" });
  host.sent("routine/list")[1]?.answer({
    outcome: "result",
    result: { routines: [tab] },
  });
  await settle();
  expect(host.menu.getState().routines).toEqual({ a1: [chat], a2: [tab] });

  const paused = { ...chat, paused: true };
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: paused },
  });
  expect(host.menu.getState().routines).toEqual({ a1: [paused], a2: [tab] });

  host.menu.onNotification({
    method: "routine/deleted",
    params: { agentId: "a2", routineId: "r3" },
  });
  expect(host.menu.getState().routines).toEqual({ a1: [paused], a2: [] });
  closeTab();
  expect(host.menu.getState().routines).toEqual({ a1: [paused] });
});

// The history is read a page at a time; Show more reads the page after the last run held,
// and a run that started meanwhile stays on top, never twice.
test("Show more adds the page after the runs held, until none follow", async () => {
  const host = fakeHost();
  void host.menu.loadRuns("r1");
  host.sent("routine/runs")[0]?.answer({
    outcome: "result",
    result: { runs: [run("b", { at: 200 })], more: true },
  });
  await settle();
  expect(host.menu.getState().moreRuns.r1).toBe(true);
  const started = run("c", { status: "running", result: null, at: 300 });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1"), run: started },
  });

  void host.menu.loadMoreRuns("r1");
  const more = host.sent("routine/runs")[1];
  expect(more?.params).toEqual({ routineId: "r1", before: "b" });
  more?.answer({
    outcome: "result",
    result: { runs: [run("a", { at: 100 })], more: false },
  });
  await settle();
  expect(host.menu.getState().runs.r1?.map(({ id }) => id)).toEqual([
    "c",
    "b",
    "a",
  ]);
  expect(host.menu.getState().moreRuns.r1).toBe(false);
});

// The last page can arrive after new missed times fill the history. Like the host,
// keep a running entry even when its start is older than every missed time.
test("Show more and live updates keep the running line in a full history", async () => {
  const host = fakeHost();
  void host.menu.loadRuns("r1");
  const started = run("active", { at: 1, status: "running", result: null });
  host.sent("routine/runs")[0]?.answer({
    outcome: "result",
    result: { runs: [started], more: true },
  });
  await settle();
  void host.menu.loadMoreRuns("r1");
  for (let n = 0; n < MAX_ROUTINE_RUNS; n++) {
    host.menu.onNotification({
      method: "routine/updated",
      params: {
        routine: routine("r1"),
        run: run(`m${n}`, {
          at: n + 2,
          status: "missed",
          missed: "busy",
          result: null,
        }),
      },
    });
  }
  expect(host.menu.getState().runs.r1?.at(-1)).toEqual(started);
  host.sent("routine/runs")[1]?.answer({
    outcome: "result",
    result: { runs: [run("older", { at: 0 })], more: false },
  });
  await settle();
  const lines = host.menu.getState().runs.r1;
  expect(lines).toHaveLength(MAX_ROUTINE_RUNS);
  expect(lines?.at(-2)?.id).toBe("m1");
  expect(lines?.at(-1)).toEqual(started);
});

// A missed line that stands for several times ends at its last (`until`), so it lists above a Test
// that ran between its first time and its last, as the host orders the history.
test("a missed line standing for times up to after a Test lists above it", async () => {
  const host = fakeHost();
  void host.menu.loadRuns("r1");
  const tested = run("test", { status: "completed", at: 200, manual: "test" });
  host.sent("routine/runs")[0]?.answer({
    outcome: "result",
    result: { runs: [tested], more: false },
  });
  await settle();
  const missed = run("missed", {
    status: "missed",
    missed: "off",
    result: null,
    at: 100,
    until: 300,
  });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1"), run: missed },
  });
  expect(host.menu.getState().runs.r1).toEqual([missed, tested]);
});

// Show more took its cursor from the last line shown, which a notification could have added or
// moved, such as an old missed line Run now marked, so it skipped pages. Joining the page to
// the runs held before the request also lost any updates that arrived while it loaded.
test("Show more follows the last page read and keeps a run that completed while it loaded", async () => {
  const host = fakeHost();
  void host.menu.loadRuns("r1");
  host.sent("routine/runs")[0]?.answer({
    outcome: "result",
    result: {
      runs: [run("r50", { at: 500 }), run("r31", { at: 310 })],
      more: true,
    },
  });
  await settle();
  // Another window starts a run for a missed time on an older page.
  const started = run("r51", {
    at: 600,
    manual: "runNow",
    status: "running",
    result: null,
  });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1"), run: started },
  });
  const missed = run("r3", {
    status: "missed",
    result: null,
    at: 30,
    rerun: started.id,
  });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1"), run: missed },
  });
  void host.menu.loadMoreRuns("r1");
  const more = host.sent("routine/runs")[1];
  expect(more?.params).toEqual({ routineId: "r1", before: "r31" });
  const completed = run("r51", { at: 600, manual: "runNow" });
  host.menu.onNotification({
    method: "routine/updated",
    params: { routine: routine("r1"), run: completed },
  });
  more?.answer({
    outcome: "result",
    result: { runs: [run("r30", { at: 300 })], more: true },
  });
  await settle();
  expect(host.menu.getState().runs.r1).toEqual([
    completed,
    run("r50", { at: 500 }),
    run("r31", { at: 310 }),
    run("r30", { at: 300 }),
    missed,
  ]);
});

test("a routine explains when its chosen alias was removed before the switch", async () => {
  const host = fakeHost();
  const switching = host.menu.setRoutineModel("r1", {
    modelId: "small",
    aliasId: "reports",
  });
  host.sent("routine/setModel")[0]?.answer({
    outcome: "error",
    error: { code: errorCodes.model_unavailable, message: "refused" },
  });
  expect(await switching).toBe("alias.reselect");
});

test.each([
  [errorCodes.text_too_long, "settings.modelReadsLess"],
  [errorCodes.thread_archived, "error.routineModelArchived"],
] as const)(
  "a routine explains why the host refused a model change with %i",
  async (code, key) => {
    const host = fakeHost();
    const switching = host.menu.setRoutineModel("r1", { modelId: "small" });
    host.sent("routine/setModel")[0]?.answer({
      outcome: "error",
      error: { code, message: "Refused" },
    });
    expect(await switching).toBe(key);
  },
);

// QA of 8 Dec: Resume on a routine whose stored schedule no longer reads said only that something
// unexpected went wrong; the host refuses it, and the app says to ask the agent.
test("resuming a routine whose schedule no longer reads says to ask the agent", async () => {
  const host = fakeHost();
  const resumed = host.menu.pauseRoutine("r1", false);
  host.sent("routine/update")[0]?.answer({
    outcome: "error",
    error: {
      code: errorCodes.invalid_params,
      message:
        "This routine's schedule can't be read any more. Ask the agent in chat to set it again.",
    },
  });
  expect(await resumed).toBe("routines.scheduleUnreadable");
});

test("reconnecting refreshes the chat and retries another agent's interrupted first read", async () => {
  const host = fakeHost();
  host.menu.watchRoutines("a1");
  host.menu.watchRoutines("a2");
  host.sent("routine/list")[0]?.answer({
    outcome: "result",
    result: { routines: [routine("r1")] },
  });
  host.sent("routine/list")[1]?.answer({ outcome: "noReply" });
  await settle();
  expect(host.menu.getState().routineErrors.a2).toBe("host.noAnswer");
  host.menu.onReady();
  const again = host.sent("routine/list").slice(2);
  const tab = routine("r2", { agentId: "a2" });
  const refresh = (agentId: string) =>
    again.find(
      ({ params }) => (params as { agentId: string }).agentId === agentId,
    );
  refresh("a2")?.answer({ outcome: "result", result: { routines: [tab] } });
  refresh("a1")?.answer({ outcome: "result", result: { routines: [] } });
  await settle();
  expect(host.menu.getState().routines).toEqual({ a1: [], a2: [tab] });
  expect(host.menu.getState().routineErrors.a2).toBeNull();
});

test("closing the last view drops a pending list, even if the same agent is opened again", async () => {
  const host = fakeHost();
  const closeChat = host.menu.watchRoutines("a1");
  const closePane = host.menu.watchRoutines("a1");
  expect(host.sent("routine/list")).toHaveLength(1);
  host
    .sent("routine/list")[0]
    ?.answer({ outcome: "result", result: { routines: [routine("r1")] } });
  await settle();
  closePane();
  expect(host.menu.getState().routines.a1).toEqual([routine("r1")]);
  host.menu.onReady();
  const pending = host.sent("routine/list")[1];
  expect(pending?.params).toEqual({ agentId: "a1" });
  closeChat();
  host.menu.watchRoutines("a1");
  pending?.answer({ outcome: "result", result: { routines: [routine("r1")] } });
  await settle();
  expect(host.menu.getState().routines.a1).toBeUndefined();
  host
    .sent("routine/list")[2]
    ?.answer({ outcome: "result", result: { routines: [] } });
  await settle();
  expect(host.menu.getState().routines.a1).toEqual([]);
});
