import type { Item } from "@yourterms/protocol";
import { expect, test } from "vitest";
import {
  type Change,
  iconsToRead,
  learningSaves,
  outcomeOf,
  placeChanges,
  runEntries,
  runNow,
  runSummary,
  runTime,
  type ToolCall,
  toolRow,
  type Work,
} from "./toolRows.ts";

let next = 0;
const call = (
  tool: string,
  input: Record<string, unknown> = {},
  status: ToolCall["status"] = "completed",
): ToolCall => ({
  type: "toolCall",
  id: `c${next++}`,
  tool,
  title: `Use ${tool}`,
  input,
  status,
  output: "",
  result: null,
  error: null,
});
const reasoning: Work = { type: "reasoning", id: "r", text: "Hmm" };

// Each built-in tool's row names the call in its tense and what it worked on, as OpenClaw's
// display table and Hermes desktop's titles do; a file tool's verb takes the file as its object
// ("Reading notes.md"), any other target follows after `·` (design review).
test.each([
  [
    "shell",
    { command: "pandoc a.md -o a.pdf", description: "Convert the report" },
    "Running a command",
    "Ran a command",
    "Command failed",
    "Convert the report",
  ],
  [
    "folder_rules",
    { folder: "reports" },
    "Reading folder rules",
    "Read folder rules",
    "Couldn’t read folder rules",
    "reports",
  ],
  [
    "read_file",
    { path: "/workspace/notes.md" },
    "Reading",
    "Read",
    "Couldn’t read",
    "notes.md",
  ],
  [
    "write_file",
    { path: "out/report.md", content: "x" },
    "Writing",
    "Wrote",
    "Couldn’t write",
    "report.md",
  ],
  [
    "edit_file",
    { path: "a.txt", old_text: "a", new_text: "b" },
    "Editing",
    "Edited",
    "Couldn’t edit",
    "a.txt",
  ],
  [
    "share_file",
    { path: "summary.pdf" },
    "Sharing",
    "Shared",
    "Couldn’t share",
    "summary.pdf",
  ],
  [
    "view_image",
    { path: "chart.png" },
    "Viewing",
    "Viewed",
    "Couldn’t view",
    "chart.png",
  ],
  [
    "web_search",
    { query: "VAT rates 2026" },
    "Searching the web",
    "Searched the web",
    "Couldn’t search the web",
    "VAT rates 2026",
  ],
  [
    "search_chats",
    { query: "invoice" },
    "Searching chats",
    "Searched chats",
    "Couldn’t search chats",
    "invoice",
  ],
  [
    "search_skills",
    { query: "invoice" },
    "Searching skills",
    "Searched skills",
    "Couldn’t search skills",
    "invoice",
  ],
  [
    "read_chat_item",
    { id: "x1" },
    "Reading from a chat",
    "Read from a chat",
    "Couldn’t read from a chat",
    null,
  ],
  [
    "post_to_chat",
    { text: "Done" },
    "Posting to the chat",
    "Posted to the chat",
    "Couldn’t post to the chat",
    null,
  ],
  [
    "ask_user",
    {},
    "Asking a question",
    "Asked a question",
    "Couldn’t ask a question",
    null,
  ],
  [
    "withdraw_card",
    { id: "q1" },
    "Withdrawing a question",
    "Withdrew a question",
    "Couldn’t withdraw a question",
    null,
  ],
  [
    "connect_server",
    { name: "linear" },
    "Proposing a connection",
    "Proposed a connection",
    "Couldn’t propose a connection",
    "linear",
  ],
  [
    "describe_tool",
    { id: "shell" },
    "Reading how a tool works",
    "Read how a tool works",
    "Couldn’t read how a tool works",
    "shell",
  ],
  [
    "help",
    { page: "installing.md" },
    "Reading the YourTerms help",
    "Read the YourTerms help",
    "Couldn’t read the YourTerms help",
    "installing.md",
  ],
  [
    "stop_task",
    { id: "t1" },
    "Stopping a background task",
    "Stopped a background task",
    "Couldn’t stop a background task",
    null,
  ],
  [
    "memory",
    { operations: [] },
    "Updating memory",
    "Updated memory",
    "Couldn’t update memory",
    null,
  ],
  [
    "skill",
    { name: "invoices", description: "d", method: "m" },
    "Saving a skill",
    "Saved a skill",
    "Couldn’t save a skill",
    "invoices",
  ],
  [
    "install_skill",
    { path: "pdf.zip" },
    "Installing a skill",
    "Installed a skill",
    "Couldn’t install a skill",
    "pdf.zip",
  ],
])(
  "%s %j: %s, then %s, or %s, on %s",
  (tool, input, running, done, failed, target) => {
    // The runner names the target (`target`); the row shows it as given.
    const named = (status: ToolCall["status"]) => ({
      ...call(tool, input, status),
      ...(target !== null && { target }),
    });
    expect(toolRow(named("running"))).toMatchObject({
      label: running,
      target,
      joined: target !== null && !running.includes(" "),
    });
    expect(toolRow(named("completed"))).toMatchObject({ label: done, target });
    // A failure never reads as done (design review).
    expect(toolRow(named("failed"))).toMatchObject({ label: failed, target });
  },
);

// A stopped or interrupted call says so in its label, never in the done tense (design review).
test.each([
  ["cancelled", "Stopped reading"],
  ["interrupted", "Interrupted while reading"],
] as const)("a %s call reads %s", (status, label) => {
  expect(
    toolRow({ ...call("read_file", {}, status), target: "notes.md" }),
  ).toMatchObject({ label, target: "notes.md" });
});

test("a file tool without a target names the file in general", () => {
  expect(toolRow(call("read_file", {}, "running"))).toMatchObject({
    label: "Reading a file",
    target: null,
    joined: false,
  });
});

// A refused call keeps the name the model gave, which can be an inherited property's (code review).
test.each(["future_tool", "constructor", "toString"])(
  "a tool without a display entry, %s, shows the runner's title and names no target",
  (tool) => {
    expect(toolRow(call(tool, { path: "a.txt" }))).toMatchObject({
      label: `Use ${tool}`,
      target: null,
    });
  },
);

// A finished run says only how long it worked, whatever it holds, as Codex's "Worked for 2m 5s";
// never a list of its kinds, and no "· 1 failed" or "· 1 cancelled": the row inside says that.
test.each([
  [[reasoning, reasoning], "3s", "Worked for 3s"],
  [
    [
      call("read_file", { path: "a" }),
      call("shell", { command: "x", description: "X" }),
      { ...call("memory"), result: "Memory updated" },
    ],
    "1m 9s",
    "Worked for 1m 9s",
  ],
  [
    [
      call("shell", { command: "x", description: "X" }, "failed"),
      { ...call("web_search"), result: "5 results" },
    ],
    "25s",
    "Worked for 25s",
  ],
  [
    [call("read_file"), call("read_file", {}, "cancelled")],
    "4s",
    "Worked for 4s",
  ],
  // Work stored before items carried when they started.
  [[call("web_search", { query: "a" })], undefined, "Worked"],
])(
  "a finished run says only how long it worked (case %#)",
  (items, time, said) => {
    expect(runSummary(items, time).label).toBe(said);
  },
);

// A connector's call carries the connector's own name and icon with the tool's title, as
// ChatGPT labels an app's call.
test("a connector's call shows its name, the tool's title and its icon, or the plug until it has one", () => {
  const linear = (tool: string) => ({
    ...call("linear__x"),
    server: { id: "s1", name: "Linear", title: "Linear", tool },
  });
  const icon = "data:image/png;base64,AAAA";
  const servers = [
    {
      id: "s1",
      agentId: "a1",
      name: "linear",
      transport: {
        type: "http" as const,
        url: "https://mcp.linear.app/mcp",
        headerNames: [],
        oauthClientId: null,
      },
      icon,
      state: "connected" as const,
      error: null,
      tools: [],
      createdAt: 1,
    },
  ];
  expect(toolRow(linear("Search issues"), servers)).toMatchObject({
    label: "Called Linear · Search issues",
    icon,
    target: null,
  });
  // A running call reads as running, and a failed one as failed (design review).
  expect(toolRow({ ...linear("Search issues"), status: "running" }).label).toBe(
    "Calling Linear · Search issues",
  );
  // The server's own status text when it gives one (the Apps SDK's invoking and invoked), but
  // never before "Stopped".
  const statused = (status: ToolCall["status"]) => ({
    ...linear("Search issues"),
    server: {
      id: "s1",
      name: "Linear",
      title: "Linear",
      tool: "Search issues",
      invoking: "Searching issues…",
      invoked: "Issues found",
    },
    status,
  });
  expect(toolRow(statused("running")).label).toBe("Linear · Searching issues…");
  expect(toolRow(statused("completed")).label).toBe("Linear · Issues found");
  expect(toolRow(statused("cancelled")).label).toBe(
    "Stopped calling Linear · Search issues",
  );
  expect(toolRow({ ...linear("Search issues"), status: "failed" }).label).toBe(
    "Couldn’t call Linear · Search issues",
  );
  // The member's name for it shows beside a title that differs, so look-alikes stay apart.
  expect(
    toolRow({
      ...call("work__x"),
      server: {
        id: "s2",
        name: "work",
        title: "Linear",
        tool: "Search issues",
      },
    }).label,
  ).toBe("Called Linear (work) · Search issues");
  // Any difference keeps both, as names alike in letters are still two connectors (code review 2).
  expect(
    toolRow({
      ...call("linear_work__x"),
      server: {
        id: "s3",
        name: "linear_work",
        title: "Linear Work",
        tool: "Search issues",
      },
    }).label,
  ).toBe("Called Linear Work (linear_work) · Search issues");
  expect(
    toolRow({
      ...call("work__x"),
      server: { id: "s2", name: "work", tool: "Search issues" },
    }).label,
  ).toBe("Called work · Search issues");
  expect(toolRow(linear("Search issues")).icon).toBe(
    toolRow(call("unknown")).icon,
  );
});

// Reading a skill's SKILL.md is a row of its own, Using then Used the skill, not "Read a file".
test("a read of a skill's SKILL.md is Using, then Used, the skill", () => {
  const read = (skill: string, status: ToolCall["status"] = "completed") => ({
    ...call(
      "read_file",
      { path: `/home/box/skills/${skill}/SKILL.md` },
      status,
    ),
    skill,
  });
  expect(toolRow(read("monthly-report", "running"))).toMatchObject({
    label: "Using the skill monthly-report",
    target: null,
  });
  expect(toolRow(read("monthly-report")).label).toBe(
    "Used the skill monthly-report",
  );
});

// A row's outcome after `·`: the result, or nothing where the label says it already; a failure's
// error, else Failed.
test.each([
  [{ ...call("read_file"), result: "12 lines" }, "12 lines"],
  [{ ...call("shell"), result: "Exit code 0" }, null],
  [{ ...call("memory"), result: "Memory updated" }, null],
  [{ ...call("shell", {}, "failed"), error: "Exit code 1" }, "Exit code 1"],
  [call("web_search", {}, "failed"), "Failed"],
  [call("read_file", {}, "cancelled"), null],
  // Its label says "Posted to the chat" already, so the outcome does not say it twice.
  [{ ...call("post_to_chat"), result: "Posted to the chat" }, null],
])("the outcome of call %# is %j", (item, outcome) => {
  expect(outcomeOf(item)).toBe(outcome);
});

// Design review: a save to memory that changed nothing (the tool's "No change") never reads as an
// update in its row; code review: a skill that may still hold what the member asked to forget is
// said on the closed line, from the run's own change lines, a warning the member acts on.
test("a save's row follows its own outcome, and the run's line keeps a skill's warning", () => {
  const memory = (result: string) => ({ ...call("memory"), result });
  expect(toolRow(memory("No change")).label).toBe("Memory unchanged");
  const save = call("skill", { name: "invoices" });
  const skill = [
    save,
    {
      type: "skillChanged",
      id: "s1",
      callId: save.id,
      name: "invoices",
      change: "created",
    },
    { type: "skillNotCleared", id: "s2", callId: save.id, name: "invoices" },
  ] satisfies (Work | Change)[];
  expect(runSummary(skill, "2s")).toMatchObject({
    label: "Worked for 2s",
    notCleared: ["invoices"],
  });
});

// Code review: calls of one step end in any order, so a change joins the call the host names
// (`callId`), never the latest call before it; a change without one, as a background review's,
// keeps a line of its own.
test("an opened run joins each change to the call that made it", () => {
  const saving = call("memory");
  const noop = { ...call("memory"), result: "No change" };
  const changed: Change = {
    type: "memoryChanged",
    id: "m1",
    callId: saving.id,
  };
  const review: Change = { type: "memoryChanged", id: "m2" };
  expect(runEntries([saving, noop, changed, review])).toEqual([
    { item: saving, changes: [changed] },
    { item: noop, changes: [] },
    { item: review, changes: [] },
  ]);
});

test("requested saves keep separate actions outside a run and leave their calls available", () => {
  const memory = call("memory");
  const skill = call("skill", { name: "invoices" });
  const first: Change = {
    type: "memoryChanged",
    id: "m",
    learningId: 7,
    callId: memory.id,
  };
  const second: Change = {
    type: "skillChanged",
    id: "s",
    learningId: 9,
    callId: skill.id,
    change: "created",
    name: "invoices",
  };
  const run = [memory, first, skill, second];
  expect([...learningSaves(run)]).toEqual([
    [7, [first]],
    [9, [second]],
  ]);
  expect(runEntries(run)).toEqual([
    { item: memory, changes: [] },
    { item: skill, changes: [] },
  ]);
});

test("one automatic save has one Undo, even with multiple files and a warning", () => {
  const review = { after: "t1" };
  const memory: Change = {
    type: "memoryChanged",
    id: "m",
    learningId: 8,
    review,
  };
  const skill: Change = {
    type: "skillChanged",
    id: "s",
    learningId: 8,
    review,
    change: "updated",
    name: "invoices",
  };
  const warning: Change = {
    type: "skillNotCleared",
    id: "w",
    name: "invoices",
    review,
  };
  expect([...learningSaves([memory, skill, warning])]).toEqual([
    [8, [memory, skill]],
  ]);
  expect(
    learningSaves([{ type: "memoryChanged", id: "old" }, warning]).size,
  ).toBe(0);
});

// A background job is one row, in the words it has everywhere.
test("an opened run shows a background task in the row of the call that started it", () => {
  const start = call("shell", { command: "sleep 9", run_in_background: true });
  const task: Extract<Item, { type: "task" }> = {
    type: "task",
    id: "t1",
    kind: "command",
    title: "Watch the prices",
    log: "/workspace/outputs/t1.log",
    status: "running",
    stoppedBy: null,
    exitCode: null,
    startedAt: 0,
    endedAt: null,
    callId: start.id,
  };
  const search = call("web_search");
  expect(runEntries([start, task, search])).toEqual([
    { item: start, changes: [], task },
    { item: search, changes: [] },
  ]);
});

// Code review: a card can open between a save's start and its end, which its change follows; the
// change still joins its call's run and row.
test("a turn's changes move to just after the call that made them", () => {
  const save = call("memory");
  const question: Item = {
    type: "request",
    id: "q",
    request: { kind: "question", question: "Which?", options: [] },
    status: "open",
    answer: null,
  };
  const changed: Change = { type: "memoryChanged", id: "m", callId: save.id };
  const review: Change = { type: "memoryChanged", id: "r" };
  expect(placeChanges([save, question, changed, review])).toEqual([
    save,
    changed,
    question,
    review,
  ]);
});

// Code review: a call can share a file before another call of its step moves to the background;
// the task follows the call that started it (`callId`), so it stays in that call's run.
test("a background task moves to just after the call that started it, past a shared file", () => {
  const export_ = call("shell");
  const share = call("share_file");
  const file: Item = {
    type: "sharedFile",
    id: "f",
    file: {
      id: "file",
      name: "a.pdf",
      path: "/workspace/a.pdf",
      size: 1,
      mediaType: "application/pdf",
    },
  };
  const task: Item = {
    type: "task",
    id: "t",
    kind: "command",
    title: "Export",
    log: "/workspace/outputs/t.log",
    status: "running",
    stoppedBy: null,
    exitCode: null,
    startedAt: 0,
    endedAt: null,
    callId: export_.id,
  };
  expect(placeChanges([export_, share, file, task])).toEqual([
    export_,
    task,
    share,
    file,
  ]);
});

// The turn's first run, once the turn has ended, says how long the turn worked; a later run
// says its own time, from its first item's start to the start of what follows it, or the turn's end.
test("a run's time is the turn's for the first run, else from its start to what follows it", () => {
  const read = { ...call("read_file"), at: 1_000 };
  const text: Item = { type: "agentMessage", id: "t", text: "So.", at: 9_000 };
  const search = { ...call("web_search"), at: 10_000 };
  const answer: Item = {
    type: "agentMessage",
    id: "a",
    text: "Done.",
    at: 22_000,
  };
  const check = { ...call("shell"), at: 23_000 };
  const shown = [read, text, search, answer, check];
  const turn = {
    id: "u",
    submissionId: "s",
    modelId: "m",
    startedAt: 0,
    items: shown,
  };
  const ended = { ...turn, status: "completed" as const, completedAt: 30_000 };
  const running = { ...turn, status: "inProgress" as const };
  expect(
    [[read], [search], [check]].map((run) => runTime(run, shown, ended)),
  ).toEqual(["30s", "12s", "7s"]);
  expect([[read], [check]].map((run) => runTime(run, shown, running))).toEqual([
    "8s",
    undefined,
  ]);
  const { at: _, ...unknown } = search;
  expect(
    runTime([unknown], [read, text, unknown, answer], ended),
  ).toBeUndefined();
});

// A live run's one line names what happens now, its words changing in place.
test("a live run's line names the first call still running, else its latest item", () => {
  const done = call("read_file");
  const running = call("shell", {}, "running");
  const later = call("web_search", {}, "running");
  expect(runNow([done, running, later])).toBe(running);
  expect(runNow([done, reasoning])).toBe(reasoning);
  expect(runNow([reasoning, done])).toBe(done);
  expect(runNow([])).toBeUndefined();
});

// A run reads the servers again while a connector of its calls has no icon in the list, each time
// such a call starts or ends, by when the host has stored the icon (code review 2).
test("a run asks for the servers as its calls to a connector without an icon start and end", () => {
  const of = (id: string, server: string, status: ToolCall["status"]) => ({
    ...call(`${server}__x`, {}, status),
    id,
    server: { id: server, name: server, tool: "X" },
  });
  const listed = (id: string, icon: string | null) => ({
    id,
    agentId: "a1",
    name: id,
    transport: {
      type: "http" as const,
      url: "https://mcp.example.com/mcp",
      headerNames: [],
      oauthClientId: null,
    },
    icon,
    state: "connected" as const,
    error: null,
    tools: [],
    createdAt: 1,
  });
  const icon = "data:image/png;base64,AAAA";
  const running = [
    of("c1", "b", "running"),
    call("read_file"),
    of("c2", "a", "running"),
  ];
  expect(iconsToRead(running, undefined)).toBe("c1:running c2:running");
  const servers = [listed("a", icon), listed("b", null)];
  expect(iconsToRead(running, servers)).toBe("c1:running");
  // The call ending changes it, so the run reads again.
  expect(iconsToRead([of("c1", "b", "completed")], servers)).toBe(
    "c1:completed",
  );
  expect(iconsToRead([of("c1", "b", "completed")], [listed("b", icon)])).toBe(
    "",
  );
  expect(iconsToRead([call("read_file")], undefined)).toBe("");
});
