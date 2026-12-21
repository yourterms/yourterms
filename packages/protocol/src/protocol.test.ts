import { describe, expect, test } from "vitest";
import {
  clientRequests,
  type FollowUpItem,
  isEmoji,
  item,
  MAX_ICON_BYTES,
  MAX_TEXT_LENGTH,
  mcpServer,
  type RequestItem,
  runnerNotifications,
  submissionPayload,
  whenLive,
} from "./protocol.ts";

// Silently dropping a misplaced model ID could send work to another provider.
test.each([
  ["agent/create", { name: "Assistant" }],
  ["agent/update", { agentId: "a1" }],
] as const)("%s rejects a model ID outside its selection", (method, params) => {
  const schema = clientRequests[method].params;
  expect(schema.safeParse({ ...params, modelId: "m1" }).success).toBe(false);
  expect(
    schema.safeParse({ ...params, selection: { modelId: "m1" } }).success,
  ).toBe(true);
});

test("each model list must replace the aliases, even when none remain", () => {
  const list = { models: [], defaultModelId: null, providers: [] };
  expect(clientRequests["model/list"].result.safeParse(list).success).toBe(
    false,
  );
  expect(
    runnerNotifications["model/listChanged"].safeParse({
      ...list,
      modelReady: false,
    }).success,
  ).toBe(false);
});

test.each([
  { id: "m", type: "memoryChanged" },
  { id: "s", type: "skillChanged", name: "report", change: "created" },
])("$type accepts old lines and keeps the ID of an undoable save", (line) => {
  expect(item.parse(line)).toEqual(line);
  const saved = { ...line, learningId: 7 };
  expect(item.parse(saved)).toEqual(saved);
  expect(item.safeParse({ ...line, learningId: 0 }).success).toBe(false);
});

describe("thread/start params", () => {
  const valid = {
    submissionId: "s1",
    agentId: "a1",
    parent: { threadId: "c1", itemId: "i1" },
    text: "Hello",
  };
  const accepts = (params: object) =>
    clientRequests["thread/start"].params.safeParse(params).success;

  test("a message at the length limit is accepted", () => {
    expect(accepts({ ...valid, text: "a".repeat(MAX_TEXT_LENGTH) })).toBe(true);
  });

  test.each([
    [
      "a message over the length limit",
      { text: "a".repeat(MAX_TEXT_LENGTH + 1) },
    ],
    ["an empty message", { text: "" }],
    ["a submission ID over 128 characters", { submissionId: "s".repeat(129) }],
    ["a missing agent", { agentId: undefined }],
  ])("%s is rejected", (_, change) => {
    expect(accepts({ ...valid, ...change })).toBe(false);
  });

  // Files alone send as a message, as Slack's. schema.json is generated from these schemas,
  // which `just check` compares, so the inputs are tested here, against the schemas.
  test("files with an empty text are accepted, and an empty text alone is not", () => {
    expect(accepts({ ...valid, text: "", attachments: ["f1"] })).toBe(true);
    expect(
      clientRequests["turn/start"].params.safeParse({
        submissionId: "s1",
        threadId: "t1",
        text: "",
      }).success,
    ).toBe(false);
  });
});

describe("turn/start params with a forward", () => {
  const forward = {
    threadId: "t2",
    itemId: "i1",
    member: { name: "Anna", color: "teal" },
  };
  const base = { submissionId: "s1", threadId: "t1" };
  const parse = (params: object) =>
    clientRequests["turn/start"].params.safeParse(params);

  // A forward without a note sends as Slack sends one; with a note, the note keeps the forward.
  test.each([
    ["a forward without a note", { text: "", forward }],
    ["a forward with a note", { text: "Have a look", forward }],
    ["a forward sent again without a note", { text: "", forwardAgain: "i9" }],
  ])("%s is accepted whole", (_, params) => {
    expect(parse({ ...base, ...params }).data).toEqual({ ...base, ...params });
  });

  test.each([
    [
      "a forward without the member's look",
      { text: "", forward: { threadId: "t2", itemId: "i1" } },
    ],
    [
      "a forward without its message",
      { text: "", forward: { threadId: "t2", member: forward.member } },
    ],
    [
      "a member colour that is none",
      { text: "", forward: { ...forward, member: { name: "", color: "red" } } },
    ],
  ])("%s is refused", (_, params) => {
    expect(parse({ ...base, ...params }).success).toBe(false);
  });
});

describe("submissionPayload", () => {
  const start = {
    method: "thread/start" as const,
    params: { submissionId: "s1", agentId: "a1", text: "Hi" },
  };

  // A retry rebuilt by another code path may order its keys differently; it is still the same send.
  test("the same fields in another key order give the same payload", () => {
    const reordered = {
      text: "Hi",
      agentId: "a1",
      submissionId: "s1",
    };
    expect(
      submissionPayload({ method: "thread/start", params: reordered }),
    ).toBe(submissionPayload(start));
  });

  test.each([
    ["another agent", { agentId: "a2" }],
    [
      "a model choice",
      { selection: { modelId: "m", effort: "high" as const } },
    ],
    ["an attached file", { attachments: ["f1"] }],
    ["a message to hang on", { parent: { threadId: "c1", itemId: "i1" } }],
    ["also to the chat", { alsoToChat: true as const }],
    ["a chat to start the thread in", { chat: "c1" }],
    ["a trailing space in the text", { text: "Hi " }],
    // Joining the fields without structure would make these two equal.
    ["text moved into the agent ID", { agentId: "a1H", text: "i" }],
  ])("%s gives a different payload", (_, change) => {
    const changed = { ...start, params: { ...start.params, ...change } };
    expect(submissionPayload(changed)).not.toBe(submissionPayload(start));
  });

  test("a follow-up turn never matches a new thread with the same field values", () => {
    const forAgent = {
      ...start,
      params: { ...start.params, agentId: "x1" },
    };
    const followUp = {
      method: "turn/start" as const,
      params: { submissionId: "s1", threadId: "x1", text: "Hi" },
    };
    expect(submissionPayload(followUp)).not.toBe(submissionPayload(forAgent));
  });

  // A queued message is another send than the same text steered.
  test("queueing changes a message's payload", () => {
    const steer = {
      method: "turn/start" as const,
      params: { submissionId: "s1", threadId: "x1", text: "Hi" },
    };
    expect(
      submissionPayload({ ...steer, params: { ...steer.params, queue: true } }),
    ).not.toBe(submissionPayload(steer));
  });

  // The same note forwarding another message, or none, is another send; the key order is not.
  test("a forward is part of the payload, whatever the order of its keys", () => {
    const params = { submissionId: "s1", threadId: "x1", text: "Hi" };
    const member = { name: "Anna", color: "teal" as const };
    const payload = submissionPayload({
      method: "turn/start",
      params: { ...params, forward: { threadId: "t2", itemId: "i1", member } },
    });
    expect(payload).toBe(
      '["turn/start","x1","Hi",[],null,false,false,["forward","t2","i1","Anna","teal"]]',
    );
    const reordered = {
      member: { color: "teal" as const, name: "Anna" },
      itemId: "i1",
      threadId: "t2",
    };
    expect(
      submissionPayload({
        method: "turn/start",
        params: { ...params, forward: reordered },
      }),
    ).toBe(payload);
    expect(
      submissionPayload({
        method: "turn/start",
        params: { ...params, forwardAgain: "i9" },
      }),
    ).toBe(
      '["turn/start","x1","Hi",[],null,false,false,["forwardAgain","i9"]]',
    );
  });
});

// A connector call names its server by the name the member gave it, as the server list does; the
// server's own title goes in `title`.
test("a connector call's server name takes only what a server's name takes", () => {
  const call = (name: string) =>
    item.safeParse({
      type: "toolCall",
      id: "c1",
      tool: "notes.echo",
      title: "Echo",
      input: {},
      server: { id: "s1", name, tool: "Echo" },
      status: "completed",
      output: "",
      result: null,
      error: null,
    }).success;
  expect(call("team-notes")).toBe(true);
  expect(call("Team notes")).toBe(false);
});

// The key goes into an HTTP header of every model call, so a line break or space pasted with it
// is refused where it enters, not when the provider's library sends it.
test.each([
  { given: "a provider's key", key: "sk-ant-api03-Ab_9-xyz", accepted: true },
  { given: "null, which removes the key", key: null, accepted: true },
  { given: "an empty key", key: "", accepted: false },
  { given: "a key with a space", key: "sk ant", accepted: false },
  {
    given: "a key with a line break",
    key: "sk-ant\nX-Other: 1",
    accepted: false,
  },
  {
    given: "a key with a letter outside ASCII",
    key: "sk-ünt",
    accepted: false,
  },
])("provider/setKey with $given: accepted $accepted", ({ key, accepted }) => {
  expect(
    clientRequests["provider/setKey"].params.safeParse({
      providerId: "anthropic",
      key,
    }).success,
  ).toBe(accepted);
});

describe("turn/interrupt params", () => {
  const accepts = (params: object) =>
    clientRequests["turn/interrupt"].params.safeParse(params).success;

  // Stop before acceptance targets the submission, whose turn ID the client does not know yet.
  test.each([
    ["a turn", { threadId: "t1", turnId: "u1" }],
    ["a submission", { submissionId: "s1" }],
  ])("stopping %s is accepted", (_, params) => {
    expect(accepts(params)).toBe(true);
  });

  test.each([
    ["nothing", {}],
    ["a thread without its turn", { threadId: "t1" }],
    ["an empty submission ID", { submissionId: "" }],
  ])("stopping %s is rejected", (_, params) => {
    expect(accepts(params)).toBe(false);
  });
});

// Every item type answers `whenLive`, which the compiler checks: its `switch` ends in `unhandled`.
describe("whenLive", () => {
  const card: RequestItem = {
    type: "request",
    id: "r1",
    request: {
      kind: "question",
      question: "Which year?",
      options: [{ id: "1", label: "2025" }],
    },
    status: "open",
    answer: null,
  };

  test("a card is live while it is open", () => {
    expect(whenLive(card)).toBe(card);
    expect(whenLive({ ...card, status: "closed" })).toBeNull();
    expect(
      whenLive({
        ...card,
        status: "answered",
        answer: { type: "option", optionId: "1" },
      }),
    ).toBeNull();
  });

  test("a follow-up is live while it waits and once Stop gave it back, until the member settles it", () => {
    const waiting: FollowUpItem = {
      type: "followUp",
      id: "f1",
      submissionId: "s1",
      mode: "steer",
      language: null,
      text: "Use 2026",
      status: "waiting",
    };
    expect(whenLive(waiting)).toBe(waiting);
    // What Stop gave back stays live, offered back, until the member settles it.
    const returned = { ...waiting, status: "returned" as const };
    expect(whenLive(returned)).toBe(returned);
    expect(whenLive({ ...waiting, status: "sent" })).toBeNull();
    expect(whenLive({ ...waiting, status: "withdrawn" })).toBeNull();
    expect(whenLive({ ...waiting, status: "dismissed" })).toBeNull();
  });

  test("a running tool call is not live: its turn settles it", () => {
    expect(
      whenLive({
        type: "toolCall",
        id: "c1",
        tool: "shell",
        title: "Run ls",
        input: {},
        status: "running",
        output: "",
        result: null,
        error: null,
      }),
    ).toBeNull();
  });
});

// The icon a client shows is bounded by its decoded bytes, whatever its type's prefix length.
describe("an MCP server's icon", () => {
  const icon = (type: string, bytes: number) =>
    `data:${type};base64,${Buffer.alloc(bytes).toString("base64")}`;
  const accepts = (value: string) =>
    mcpServer.shape.icon.safeParse(value).success;

  test.each([
    ["a PNG of exactly the limit", icon("image/png", MAX_ICON_BYTES), true],
    ["a PNG one byte over", icon("image/png", MAX_ICON_BYTES + 1), false],
    ["an SVG one byte over", icon("image/svg+xml", MAX_ICON_BYTES + 1), false],
    ["base64 cut short", `${icon("image/png", 3)}A`, false],
    ["another type", icon("image/bmp", 3), false],
  ])("%s: accepted %s", (_, value, accepted) => {
    expect(accepts(value)).toBe(accepted);
  });
});

// The agent may react with any standard emoji, not a list of ours, and with nothing else.
describe("a reaction's emoji", () => {
  test.each([
    ["a thumbs up", "👍", true],
    ["a red heart, with its variation selector", "❤️", true],
    ["a skin tone", "👍🏽", true],
    ["a ZWJ sequence", "👩‍💻", true],
    ["a flag", "🇧🇪", true],
    ["a keycap", "1️⃣", true],
    ["a heart without its variation selector, which is text", "❤", false],
    ["two emoji", "👍👍", false],
    ["an emoji with a space", "👍 ", false],
    ["a word", "ok", false],
  ])("%s: %s", (_, emoji, accepted) => {
    expect(isEmoji(emoji)).toBe(accepted);
  });
});
