// Continuation data: what a host's turns send back of what each catalogue route's provider
// returned for continuing the chat, through the real configured adapters (config.ts) at the
// stand-in model server (src/fixtures/model-server.ts). The stand-in imitates one provider
// behaviour, which a recording cannot test: Anthropic's check that a thinking block is bound to
// everything before it, so every test also requires that Anthropic dropped nothing. What is sent
// back is worked out from the providers' documentation and live runs against them; the signatures
// this file expects are the ones the stand-in gave, never read from what the runner sent. Where
// each provider really puts its data is the live test's (scripts/continuation-live.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, type MockInstance, test, vi } from "vitest";
import { config, configuredModels } from "./config.ts";
import { Client, manualClock } from "./fixtures/client.ts";
import { home, replyOf, setModel, useHost } from "./fixtures/host.ts";
import {
  type ModelServer,
  type ScriptedReply,
  startModelServer,
} from "./fixtures/model-server.ts";
import { loadPrompts } from "./prompt.ts";

let server: ModelServer;
let log: MockInstance<typeof console.error>;
beforeEach(async () => {
  server = await startModelServer();
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
const host = useHost("continuation-test", async () => {
  await server.close();
  try {
    // The runner's own rule leaves Anthropic nothing to drop, so a gap in the rule shows here.
    expect(server.dropped).toEqual([]);
    expect(logged("continuation data dropped")).toEqual([]);
  } finally {
    log.mockRestore();
  }
});

const prompts = loadPrompts(config.promptSlots);

/** The runner's log lines that start with `start`. */
const logged = (start: string) =>
  log.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith(start));

type Message = { role: string; content: unknown; [field: string]: unknown };
type Body = { model: string; messages: Message[]; [field: string]: unknown };

/** The reasoning of the test's `n`th scripted reply. */
const thought = (n: number) => `Thought ${n}.`;
/** The value Google documents for a function call without a signature, which skips the check. */
const SKIP = "skip_thought_signature_validator";

/**
 * A catalogue route with a reasoning model: two of its models (`a`, and `b` for a switch), how a
 * request carries continuation data back with each assistant message (`sentBack`: the
 * signatures, or a reasoning text that comes without one), what a reply's data is sent back as
 * (`given`, by the reply's place), whether a rewrite deletes it (`bound`) and what a tool call
 * sent back without data carries (`unsigned`).
 */
type Route = {
  name: string;
  a: string;
  b: string;
  bound: boolean;
  unsigned: string[];
  given: (reply: number) => string[];
  sentBack: (message: Message) => string[];
};

const signature = (reply: number) => server.signatures[reply] as string;

/** OpenRouter's reasoning details: each entry's signature, encrypted data or text. */
const reasoningDetails = (message: Message) =>
  ((message.reasoning_details ?? []) as Record<string, string>[]).map(
    (entry) => entry.signature ?? entry.data ?? entry.text ?? "",
  );

const ANTHROPIC: Route = {
  name: "Anthropic's API",
  a: "claude-haiku-5-5",
  b: "claude-sonnet-5-5",
  bound: true,
  unsigned: [],
  given: (reply) => [signature(reply)],
  // Its thinking blocks.
  sentBack: (message) =>
    (message.content as { type: string; signature?: string }[])
      .filter(({ type }) => type === "thinking")
      .map(({ signature }) => signature as string),
};
const GOOGLE: Route = {
  name: "Google's compatible endpoint",
  a: "gemini-3.8-flash",
  b: "gemini-4-neon",
  bound: false,
  unsigned: [SKIP],
  given: (reply) => [signature(reply)],
  // On a model call's first tool call, and on a reply without one.
  sentBack: (message) => {
    type Signed = {
      extra_content?: { google?: { thought_signature?: string } };
    };
    const [first] = (message.tool_calls ?? []) as Signed[];
    return [first, message as Signed].flatMap(
      (signed) => signed?.extra_content?.google?.thought_signature ?? [],
    );
  },
};
const OPENROUTER_CLAUDE: Route = {
  name: "OpenRouter, Claude",
  a: "anthropic/claude-haiku-5.5",
  b: "anthropic/claude-sonnet-5.5",
  bound: true,
  unsigned: [],
  given: (reply) => [signature(reply)],
  sentBack: reasoningDetails,
};
const ROUTES: Route[] = [
  ANTHROPIC,
  GOOGLE,
  OPENROUTER_CLAUDE,
  {
    name: "OpenRouter, Gemini",
    a: "google/gemini-3.8-flash",
    b: "google/gemini-4-neon",
    bound: false,
    unsigned: [],
    given: (reply) => [thought(reply), signature(reply)],
    sentBack: reasoningDetails,
  },
  {
    name: "OpenRouter, another model",
    a: "deepseek/deepseek-v4.1-flash-1017",
    b: "deepseek/deepseek-v4-pro-0813",
    bound: true,
    unsigned: [],
    given: (reply) => [thought(reply)],
    sentBack: reasoningDetails,
  },
  {
    // The proxy keeps nothing: what it returns as reasoning text is not sent back.
    name: "the proxy",
    a: "gpt-6-luna",
    b: "gpt-6.2-sol",
    bound: true,
    unsigned: [],
    given: () => [],
    sentBack: (message) =>
      message.reasoning_content === undefined
        ? []
        : [String(message.reasoning_content)],
  },
];
/** One route of each rule, for what does not differ by route but by rule. */
const RULES = [ANTHROPIC, GOOGLE];

/** A message's text, given as a string or as text parts. */
const textOf = (message: Message) =>
  typeof message.content === "string"
    ? message.content
    : (message.content as { text?: string }[])
        .map(({ text }) => text ?? "")
        .join("");

/** The continuation data a request sends back, per assistant message, as the route carries it. */
const sentBack = (route: Route, request: unknown) =>
  (request as Body).messages
    .filter(({ role }) => role === "assistant")
    .map(route.sentBack);

/** `value` without its cache breakpoints, which move to the newest message at each call. */
const withoutBreakpoints = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, field) =>
      key === "cache_control" ? undefined : field,
    ),
  );

/** A reply with reply `n`'s reasoning that runs each command in the agent's shell. */
const calls = (n: number, ...commands: string[]): ScriptedReply => ({
  reasoning: thought(n),
  toolCalls: commands.map((command) => ({
    name: "shell",
    arguments: { command, description: "Look it up" },
  })),
});
/** A reply with reply `n`'s reasoning and then `text`. */
const answer = (n: number, text: string): ScriptedReply => ({
  reasoning: thought(n),
  text,
});

/**
 * A host on the tests' plain-process computers, every route's key set and every call at the
 * stand-in; with `threadId`, a host started again on the same home, going on with that chat; with
 * `window`, Anthropic's Haiku with that window and a 2,000-token output cap, so a chat reaches
 * its limit in a few steps.
 */
async function start(threadId?: string, window?: number) {
  const clock = manualClock();
  const models = configuredModels({
    CLIPROXY_API_KEY: "k",
    ANTHROPIC_API_KEY: "k",
    GOOGLE_API_KEY: "k",
    OPENROUTER_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  const runner = await host.launch(
    {
      ...models,
      list: models.list.map((entry) =>
        entry.id === ANTHROPIC.a && window !== undefined
          ? { ...entry, contextWindow: window, maxTokens: 2_000 }
          : entry,
      ),
    },
    { clock },
  );
  const client = await Client.connect(runner.socketPath);
  const [agent] = (await client.request("agent/list", {})).agents;
  if (agent === undefined) throw new Error("the host made no first agent");
  const agentId = agent.id;
  const chat = threadId ?? agent.chatId;
  await client.request("thread/subscribe", { threadId: chat, afterSeq: null });
  /** Sends a message on `modelId` without waiting, the stand-in's next replies queued. */
  const begin = async (
    modelId: string,
    text: string,
    replies: ScriptedReply[],
  ) => {
    server.replies.push(...replies);
    await setModel(client, agentId, modelId);
    const sent = await client.request("turn/start", {
      submissionId: crypto.randomUUID(),
      threadId: chat,
      text,
    });
    return sent.turnId;
  };
  /** Sends a message and waits for its turn's end. */
  const send = async (
    modelId: string,
    text: string,
    replies: ScriptedReply[],
  ) => client.endedTurn(await begin(modelId, text, replies));
  const stop = async () => {
    await client.close();
    await runner.close();
  };
  return {
    runner,
    client,
    clock,
    agentId,
    begin,
    send,
    stop,
    threadId: () => chat as string,
  };
}

/** Turn 1 of the live test: alpha's call, beta's call, then the sum. */
const TURN_1 = [calls(0, "echo 17"), calls(1, "echo 25"), answer(2, "42.")];

test.each(ROUTES)(
  "$name: each model call of a turn, and the next turn, send back what every earlier call returned",
  async (route) => {
    const { send } = await start();
    await send(route.a, "Look up alpha and beta and add them.", TURN_1);
    await send(route.a, "And gamma?", [answer(3, "50.")]);
    const [, second, third, next] = server.requests;
    const g = route.given;
    expect(sentBack(route, second)).toEqual([g(0)]);
    expect(sentBack(route, third)).toEqual([g(0), g(1)]);
    expect(sentBack(route, next)).toEqual([g(0), g(1), g(2)]);
  },
);

test("a branch and its child inherit a routine's work without its instructions or thinking bound to them", async () => {
  const { send, client, agentId } = await start();
  const instruction = "List each open invoice.";
  await send(ANTHROPIC.a, "List open invoices every Monday.", [
    {
      toolCalls: [
        {
          name: "call_tool",
          arguments: {
            id: "save_routine",
            input: {
              name: "Invoices",
              instruction,
              when: "Mondays at nine",
              schedule: "0 9 * * 1",
              report: "every",
            },
          },
        },
      ],
    },
    { text: "Scheduled." },
  ]);
  const [routine] = (await client.request("routine/list", { agentId }))
    .routines;
  if (!routine?.threadId) throw new Error("Missing routine");
  await client.request("thread/subscribe", {
    threadId: routine.threadId,
    afterSeq: null,
  });
  server.replies.push(
    calls(0, "echo $((700+42))"),
    answer(1, "One invoice is open."),
  );
  const { run } = await client.request("routine/run", {
    routineId: routine.id,
  });
  const reply = replyOf(await client.endedTurn(String(run.turnId)));
  const source = server.requests.at(-1) as Body;
  const notices = source.messages.map(textOf).join("\n");
  expect(notices).toContain(prompts.routine);
  expect(notices).toContain(instruction);
  expect(notices).toContain(prompts.routineRun);
  expect(sentBack(ANTHROPIC, source)).toEqual([ANTHROPIC.given(0)]);

  const branch = async (threadId: string, itemId: string, text: string) => {
    const index = server.requests.length;
    const started = await client.request("thread/start", {
      submissionId: crypto.randomUUID(),
      agentId,
      parent: { threadId, itemId },
      text,
    });
    await client.request("thread/subscribe", {
      threadId: started.threadId,
      afterSeq: null,
    });
    const turn = await client.endedTurn(started.turnId);
    const request = server.requests[index] as Body;
    const history = request.messages.map(textOf).join("\n");
    expect(request.messages[0]?.role).toBe("user");
    expect(history).toContain(routine.id);
    expect(history).not.toContain(prompts.routine);
    expect(history).not.toContain(instruction);
    expect(history).not.toContain(prompts.routineRun);
    expect(history).toContain("One invoice is open.");
    expect(request.messages.slice(-1).map(textOf)).toEqual([
      prompts.fork + text,
    ]);
    const work = JSON.stringify(request.messages);
    expect(work).toContain("echo $((700+42))");
    expect(work).toContain("742");
    return { threadId: started.threadId, turn, request };
  };
  server.replies.push(
    answer(2, "Invoice 742."),
    {
      toolCalls: [
        { name: "post_to_chat", arguments: { text: "Invoice 742 is open." } },
      ],
    },
    { text: "Posted." },
  );
  const first = await branch(routine.threadId, reply.id, "Which one?");
  expect(sentBack(ANTHROPIC, first.request)).toEqual([[], []]);
  const next = await branch(
    first.threadId,
    replyOf(first.turn).id,
    "Share it.",
  );
  expect(sentBack(ANTHROPIC, next.request)).toEqual([
    [],
    [],
    ANTHROPIC.given(2),
  ]);
  expect(
    next.turn.items.find((item) => item.type === "toolCall"),
  ).toMatchObject({
    tool: "post_to_chat",
    status: "completed",
  });
});

// Claude 5.5 shows no thinking by default: its blocks come empty, signed, and may come in a row.
// Anthropic's check refuses a block sent anywhere else than after what it came after.
test("Anthropic's API: thinking blocks without text, several in a row, and one that ends a reply all go back in their places", async () => {
  const { send, client, threadId } = await start();
  await send(ANTHROPIC.a, "Look up alpha.", [
    {
      reasoning: ["", "Alpha it is.", ""],
      toolCalls: [
        {
          name: "shell",
          arguments: { command: "echo 17", description: "Look it up" },
        },
      ],
    },
    { text: "17.", reasoning: "", reasoningLast: true },
  ]);
  await send(ANTHROPIC.a, "Thanks.", [{ text: "You are welcome." }]);
  const [first, alpha, last, ending] = server.signatures;
  const [call] = (
    await client.request("thread/calls", { threadId: threadId() })
  ).calls;
  expect(call?.confirmed).toMatchObject({
    model: ANTHROPIC.a,
    provider: null,
    effort: null,
  });
  if (!call || !alpha) throw new Error("Missing call");
  const context = await client.request("thread/call", {
    threadId: threadId(),
    callId: call.id,
  });
  expect(JSON.stringify(context)).not.toContain(alpha);
  expect(JSON.stringify(context)).not.toContain("Alpha it is.");
  expect(sentBack(ANTHROPIC, server.requests[2])).toEqual([
    [first, alpha, last],
    [ending],
  ]);
});

// A reply of signed reasoning alone once stayed in every later request as an assistant message
// without text, which a provider may refuse, and as one without content in a summary request.
test("Anthropic's API: a reply of reasoning alone sends no assistant message in later requests", async () => {
  const { send } = await start();
  await send(ANTHROPIC.a, "Think about it.", [{ reasoning: thought(0) }]);
  await send(ANTHROPIC.a, "And?", [{ text: "Done." }]);
  const roles = (server.requests[1] as Body).messages.map(({ role }) => role);
  expect(roles.filter((role) => role === "assistant")).toEqual([]);
});

// The live test's pointer case: Anthropic refuses a block whose earlier content changed and takes
// the blocks before the change (c2); Gemini's signatures are bound to nothing before them. Blocks
// made after the pass go back with those kept before it, none between (plan, section 4).
test.each(ROUTES)(
  "$name: after a pointer pass the data of the calls before the change goes back, only Gemini's after it, and new data after the pass",
  async (route) => {
    const { send, clock } = await start();
    // Alpha's output, 3,000 characters, becomes a pointer once five newer outputs follow it.
    await send(route.a, "Look up alpha, then the rest.", [
      calls(0, "head -c 3000 /dev/zero | tr '\\0' a"),
      calls(1, "echo 1", "echo 2", "echo 3", "echo 4", "echo 5"),
      answer(2, "Done."),
    ]);
    // The member's first message after an hour without a model call runs the pass.
    clock.advance(2 * 60 * 60 * 1000);
    await send(route.a, "And now gamma?", [
      calls(3, "echo 8"),
      answer(4, "8."),
    ]);
    const [passed, after] = server.requests.slice(3) as Body[];
    expect(JSON.stringify(passed?.messages)).toContain("is not shown here");
    const g = route.given;
    expect(sentBack(route, passed)).toEqual(
      route.bound ? [g(0), [], []] : [g(0), g(1), g(2)],
    );
    expect(sentBack(route, after)).toEqual(
      route.bound ? [g(0), [], [], g(3)] : [g(0), g(1), g(2), g(3)],
    );
  },
);

/** A summary as `prompts/compact.en.md` asks for it, every heading present, so it is accepted. */
const summary = (prompts.compact.match(/^## .+$/gm) ?? [])
  .map((heading) => `${heading}\n- (none)`)
  .join("\n\n");

/** Turn 1 with alpha's output of 32,000 characters, past the 15,000 tokens a kept part holds. */
const LONG_TURN_1 = [
  calls(0, "head -c 32000 /dev/zero | tr '\\0' a"),
  calls(1, "echo 25"),
  answer(2, "42."),
];

// The live test's summary cases: what came before the checkpoint goes nowhere, Anthropic refuses
// the kept round's blocks (s1) and Gemini needs its signatures, the round being its current turn.
test.each(ROUTES)(
  "$name: a summary request sends no continuation data, and after it only Gemini's kept round keeps its own",
  async (route) => {
    const { send, client, threadId } = await start();
    // The summary replaces alpha's round and keeps beta's and the answer.
    await send(route.a, "Look up alpha and beta and add them.", LONG_TURN_1);
    server.replies.push({ text: summary });
    const { turnId } = await client.request("thread/compact", {
      threadId: threadId(),
    });
    await client.endedTurn(turnId);
    const summaryRequest = server.requests[3] as Body;
    expect(textOf(summaryRequest.messages.at(-1) as Message)).toBe(
      prompts.compact,
    );
    // The chat before the kept part: alpha's call, which carries what a call without data does.
    expect(sentBack(route, summaryRequest)).toEqual([route.unsigned]);
    await send(route.a, "And gamma?", [answer(3, "50.")]);
    const g = route.given;
    expect(sentBack(route, server.requests[4])).toEqual(
      route.bound ? [[], []] : [g(1), g(2)],
    );
  },
);

// Alpha's output lies before the cut, in the cut's turn: no request sends it, so no pass rewrites
// it, and data made after the summary is not deleted on its account.
test("Anthropic's API: a pointer pass after a summary leaves what lies before the cut, and the data made since", async () => {
  const { send, client, clock, threadId } = await start();
  await send(ANTHROPIC.a, "Look up alpha and beta and add them.", LONG_TURN_1);
  server.replies.push({ text: summary });
  await client.endedTurn(
    (await client.request("thread/compact", { threadId: threadId() })).turnId,
  );
  // Five newer outputs, so alpha's would be a pointer if a request still sent it.
  await send(ANTHROPIC.a, "And gamma?", [
    calls(3, "echo 1", "echo 2", "echo 3", "echo 4", "echo 5"),
    answer(4, "8."),
  ]);
  clock.advance(2 * 60 * 60 * 1000);
  await send(ANTHROPIC.a, "And now?", [answer(5, "Still 8.")]);
  expect(sentBack(ANTHROPIC, server.requests.at(-1))).toEqual([
    [],
    [],
    ANTHROPIC.given(3),
    ANTHROPIC.given(4),
  ]);
});

// The live test's mid-turn case: a rewrite while the turn's tool round is open. Recovery after the
// provider's "too long" summarises; the kept rounds are Gemini's current turn, so they keep their
// signatures (s1), and Anthropic's lose their blocks (s2).
test.each(RULES)(
  "$name: a rewrite with the turn's tool round open sends back only Gemini's kept data",
  async (route) => {
    const { send } = await start();
    const tooLong = {
      error: {
        status: 413,
        body: JSON.stringify({ error: { message: "Request too large" } }),
      },
    };
    await send(route.a, `Figures: ${"1234567890 ".repeat(4000)}`, [
      calls(0, "echo 17"),
      calls(1, "echo 25"),
      tooLong,
      { text: summary },
      answer(2, "42."),
    ]);
    const [summaryRequest, again] = server.requests.slice(3);
    expect(sentBack(route, summaryRequest)).toEqual([]);
    const g = route.given;
    expect(sentBack(route, again)).toEqual(
      route.bound ? [[], []] : [g(0), g(1)],
    );
  },
);

// A summary at the limit rebuilds the system messages, with today's date: its reply's rows are
// bound to the request that was sent, so the next call keeps them.
test("Anthropic's API: after a summary at the limit rebuilt the system messages, the next calls send back the data made since", async () => {
  const { send, clock } = await start(undefined, 60_000);
  await send(ANTHROPIC.a, "Hello.", [answer(0, "Hello.")]);
  clock.advance(24 * 60 * 60 * 1000);
  // Two outputs of 28,000 characters, each within a step's allowance of 29,000, pass the limit of
  // 41,449 tokens together.
  await send(ANTHROPIC.a, "Look up alpha and beta.", [
    calls(1, "head -c 28000 /dev/zero | tr '\\0' a"),
    calls(2, "head -c 28000 /dev/zero | tr '\\0' b"),
    { text: summary },
    calls(3, "echo 8"),
    answer(4, "Done."),
  ]);
  const summaryRequest = server.requests[3] as Body;
  expect(textOf(summaryRequest.messages.at(-1) as Message)).toBe(
    prompts.compact,
  );
  const [afterSummary, next] = server.requests.slice(4) as Body[];
  expect(afterSummary?.system).not.toEqual((server.requests[1] as Body).system);
  expect(sentBack(ANTHROPIC, next).at(-1)).toEqual(ANTHROPIC.given(3));
});

// A language the member fixes rebuilds the chat's system messages at the next turn's start:
// Claude's blocks bound to the old ones go, and the new turn's own go back.
test("Anthropic's API: after a language change rebuilt the system messages, the turn's calls send back their own data and nothing stale", async () => {
  const { send, client } = await start();
  await send(ANTHROPIC.a, "Look up alpha and beta and add them.", TURN_1);
  await client.request("runner/setLanguage", { language: "fr" });
  await send(ANTHROPIC.a, "Et gamma ?", [calls(3, "echo 8"), answer(4, "50.")]);
  const [first, second] = server.requests.slice(3) as Body[];
  expect(first?.system).not.toEqual((server.requests[2] as Body).system);
  expect(sentBack(ANTHROPIC, first)).toEqual([[], [], []]);
  expect(sentBack(ANTHROPIC, second)).toEqual([[], [], [], ANTHROPIC.given(3)]);
});

// A to B to A: what A returned was bound to a chat B has since added to.
test.each(ROUTES)(
  "$name: a chat's first call on another model sends none of what earlier models returned, and back on the first neither",
  async (route) => {
    const { send } = await start();
    await send(route.a, "Look up alpha.", [
      calls(0, "echo 17"),
      answer(1, "17."),
    ]);
    await send(route.b, "And beta?", [answer(2, "25.")]);
    await send(route.a, "And gamma?", [calls(3, "echo 8"), answer(4, "8.")]);
    const [onB, backOnA, nextOnA] = server.requests.slice(2);
    expect(sentBack(route, onB)).toEqual([route.unsigned, []]);
    expect(sentBack(route, backOnA)).toEqual([route.unsigned, [], []]);
    // The turn's own calls send theirs back.
    expect(sentBack(route, nextOnA)).toEqual([
      route.unsigned,
      [],
      [],
      route.given(3),
    ]);
  },
);

// A review sends the chat's request as it is, none of the chat's stored data with it; within the
// review the AI SDK sends back what the review's own calls returned.
test.each(RULES)(
  "$name: a background review sends none of the chat's continuation data, and its own calls' data within it",
  async (route) => {
    const { send } = await start();
    // Ten tool-calling model calls make a review due once the turn ends.
    const ten = Array.from({ length: 10 }, (_, n) => calls(n, `echo ${n}`));
    server.replies.push(...ten, answer(10, "Ten."), {
      reasoning: thought(11),
      toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }],
    });
    await send(route.a, "Count to ten.", []);
    // The review asks once its turn has ended, and ends at the stand-in's plain reply.
    await vi.waitFor(() => expect(server.requests).toHaveLength(13));
    const [review, reviewAgain] = server.requests.slice(11) as Body[];
    expect(textOf(review?.messages.at(-1) as Message)).toContain(
      prompts.review,
    );
    expect(sentBack(route, review)).toEqual([
      ...Array.from({ length: 10 }, () => route.unsigned),
      [],
    ]);
    expect(sentBack(route, reviewAgain).at(-1)).toEqual(route.given(11));
  },
);

// The way out when a block is refused all the same, such as one whose signature is corrupt:
// Claude's 400. The bodies are as measured in live runs: Anthropic's text, and OpenRouter's
// envelope with the host's reply as text in `metadata.raw`.
test.each([
  {
    route: ANTHROPIC,
    error: {
      status: 400,
      headers: { "anthropic-thinking-prefix-mismatch": "kind=blocks_modified" },
      body: JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
        },
      }),
    },
  },
  {
    route: OPENROUTER_CLAUDE,
    error: {
      status: 400,
      body: JSON.stringify({
        error: {
          message: "Provider returned error",
          code: 400,
          metadata: {
            raw: JSON.stringify({
              type: "error",
              error: {
                type: "invalid_request_error",
                message:
                  "messages.1.content.0: Invalid `signature` in `thinking` block",
              },
            }),
            provider_name: "Claude Platform on AWS",
          },
        },
      }),
    },
  },
])(
  "$route.name: a refusal of the data as altered sends the call again without any, once, and logs it",
  async ({ route, error }) => {
    const { send } = await start();
    await send(route.a, "Look up alpha.", [
      calls(0, "echo 17"),
      answer(1, "17."),
    ]);
    const turn = await send(route.a, "And beta?", [
      { error },
      answer(2, "25."),
    ]);
    expect(turn.status).toBe("completed");
    const [refused, again] = server.requests.slice(2);
    expect(sentBack(route, refused)).toEqual([route.given(0), route.given(1)]);
    expect(sentBack(route, again)).toEqual([[], []]);
    expect(logged("continuation data refused")).toHaveLength(1);
    // Refused again, the call is not sent a third time: the turn fails.
    const failing = await send(route.a, "And gamma?", [{ error }, { error }]);
    expect(failing.status).toBe("failed");
    expect(server.requests).toHaveLength(6);
    expect(logged("continuation data refused")).toHaveLength(2);
  },
);

// A question's call returns at once and its turn goes on; the answer wakes a turn of its own.
test("Google's endpoint: a question's call keeps its signature in the turn that goes on and after the answer wakes the agent", async () => {
  const { send, client, threadId } = await start();
  const asked = await send(GOOGLE.a, "Pick a year.", [
    {
      reasoning: thought(0),
      toolCalls: [
        {
          name: "ask_user",
          arguments: {
            questions: [
              {
                header: "Question",
                question: "Which year?",
                options: ["2025", "2026"],
              },
            ],
          },
        },
      ],
    },
    answer(1, "I'll wait for the year."),
  ]);
  const request = asked.items.find(({ type }) => type === "request");
  server.replies.push(answer(2, "2026 then."));
  await client.request("request/answer", {
    threadId: threadId(),
    requestId: request?.id ?? "",
    answer: { type: "option", optionId: "2" },
  });
  const woken = await client.otherTurn(threadId(), [asked.id]);
  expect((await client.endedTurn(woken)).status).toBe("completed");
  expect(sentBack(GOOGLE, server.requests[1])).toEqual([[signature(0)]]);
  expect(sentBack(GOOGLE, server.requests[2])).toEqual([
    [signature(0)],
    [signature(1)],
  ]);
});

// Anthropic binds a block to the tools before it too, and a member adds MCP servers mid-chat.
// The connector bridge keeps the tool definitions and the system messages of a chat as they were,
// so an MCP server added mid-chat reaches the model in the conversation and no longer deletes the
// thinking bound to them, as it did before the bridge.
test("Anthropic's API: an MCP server added mid-chat changes neither the tools nor the system text, so the data bound to them is sent back", async () => {
  const { send, client, agentId } = await start();
  await send(ANTHROPIC.a, "Look up alpha.", [
    calls(0, "echo 17"),
    answer(1, "17."),
  ]);
  await addLocal(client, agentId);
  await send(ANTHROPIC.a, "And beta?", [calls(2, "echo 25"), answer(3, "25.")]);
  const [first, , next] = server.requests as Body[];
  expect(next?.tools).toEqual(first?.tools);
  expect(next?.system).toEqual(first?.system);
  expect(JSON.stringify(next?.messages)).toContain("local.read_env(");
  expect(sentBack(ANTHROPIC, next)).toEqual([
    ANTHROPIC.given(0),
    ANTHROPIC.given(1),
  ]);
});

/** Puts the stdio fixture server in the agent's computer and adds it as `local`. */
async function addLocal(client: Client, agentId: string) {
  writeFileSync(
    join(home, "computers", agentId, "workspace", "server.cjs"),
    readFileSync(join(import.meta.dirname, "fixtures", "mcp-stdio-server.cjs")),
  );
  const { server: added } = await client.request("mcpServer/add", {
    agentId,
    name: "local",
    transport: {
      type: "stdio",
      command: "node",
      args: ["server.cjs"],
      env: {},
    },
  });
  return added;
}

// Google's route merges every system message into the first, so a connector change sent as one
// would change it; it goes in the user's role, and the tools stay as they were.
test("Google's compatible endpoint: a server connected mid-chat and a tool switched off change neither the tools nor the merged system message, and reach the model in user messages", async () => {
  const { send, client, agentId } = await start();
  await send(GOOGLE.a, "Look up alpha.", [answer(0, "17.")]);
  const added = await addLocal(client, agentId);
  await send(GOOGLE.a, "And beta?", [answer(1, "25.")]);
  await client.request("mcpServer/setTool", {
    serverId: added.id,
    tool: "read_env",
    enabled: false,
  });
  await send(GOOGLE.a, "And gamma?", [answer(2, "8.")]);
  const [first, second, third] = server.requests as Body[];
  for (const later of [second, third]) {
    expect(later?.tools).toEqual(first?.tools);
    expect(later?.messages.filter(({ role }) => role === "system")).toEqual(
      first?.messages.filter(({ role }) => role === "system"),
    );
  }
  const told = (body: Body | undefined) =>
    (body?.messages ?? [])
      .filter(({ role }) => role === "user")
      .map(textOf)
      .filter((text) => text.includes("your connectors changed"));
  expect(told(second)).toHaveLength(1);
  expect(told(second)[0]).toContain("- local.read_env(");
  expect(told(third)).toHaveLength(2);
  expect(told(third)[1]).not.toContain("read_env");
});

// A change the rule missed, made here by hand in the store: Anthropic drops the blocks after it,
// the runner logs each drop and stops sending what was dropped.
test("Anthropic's API: a block the provider drops is logged and not sent again", async () => {
  const first = await start();
  await first.send(ANTHROPIC.a, "Look up alpha and beta and add them.", TURN_1);
  const threadId = first.threadId();
  await first.stop();
  const db = new DatabaseSync(join(home, "runner.db"));
  db.prepare(
    "UPDATE tool_results SET content = 'Changed.' WHERE rowid = (SELECT min(rowid) FROM tool_results)",
  ).run();
  db.close();
  const { send } = await start(threadId);
  await send(ANTHROPIC.a, "And gamma?", [answer(3, "50.")]);
  expect(server.dropped.map(({ path }) => path)).toEqual([
    "messages.3.content.0",
    "messages.5.content.0",
  ]);
  expect(logged("continuation data dropped")).toHaveLength(2);
  server.dropped.splice(0);
  log.mockClear();
  await send(ANTHROPIC.a, "Thanks.", [{ text: "You are welcome." }]);
  expect(sentBack(ANTHROPIC, server.requests.at(-1))).toEqual([
    [],
    [],
    [],
    ANTHROPIC.given(3),
  ]);
});

// OpenRouter's details come with the reply's end, which the AI SDK reports only after the call's
// tools have run: a runner stopped while one runs keeps them all the same.
test("OpenRouter: a call's reasoning details are kept before its tool runs, so a runner stopped then sends them on after it starts again", async () => {
  const first = await start();
  await first.begin(OPENROUTER_CLAUDE.a, "Look up alpha.", [
    calls(0, "echo started; sleep 30"),
  ]);
  await first.client.delta(({ delta }) => delta === "started\n");
  const threadId = first.threadId();
  await first.stop();
  const again = await start(threadId);
  await again.send(OPENROUTER_CLAUDE.a, "Go on.", [answer(1, "17.")]);
  expect(sentBack(OPENROUTER_CLAUDE, server.requests.at(-1))).toEqual([
    OPENROUTER_CLAUDE.given(0),
  ]);
});

// OpenRouter's maintainers' example (OpenRouterTeam/ai-sdk-provider issue 519): a streamed
// summary and an encrypted block all at index 0, which go back as the two blocks a reply that is
// not streamed holds.
test("OpenRouter: reasoning details streamed at one index go back as the blocks they are", async () => {
  const { send } = await start();
  await send("openai/gpt-6-luna", "Look up alpha.", [
    {
      details: [
        { type: "reasoning.summary", summary: " reading", index: 0 },
        { type: "reasoning.summary", summary: " it", index: 0 },
        { type: "reasoning.summary", summary: ".", index: 0 },
        {
          type: "reasoning.encrypted",
          data: "gAAAAA",
          id: "rs_1",
          index: 0,
        },
      ],
      toolCalls: [
        {
          name: "shell",
          arguments: { command: "echo 17", description: "Look it up" },
        },
      ],
    },
    { text: "17." },
  ]);
  const [call] = (server.requests[1] as Body).messages.filter(
    ({ role }) => role === "assistant",
  );
  expect(call?.reasoning_details).toEqual([
    { type: "reasoning.summary", summary: " reading it.", index: 0 },
    { type: "reasoning.encrypted", data: "gAAAAA", id: "rs_1", index: 1 },
  ]);
});

test.each(RULES)(
  "$name: a runner started again sends the chat as the one before it would have",
  async (route) => {
    const first = await start();
    await first.send(route.a, "Look up alpha and beta and add them.", TURN_1);
    const threadId = first.threadId();
    await first.stop();
    const again = await start(threadId);
    await again.send(route.a, "And gamma?", [answer(3, "50.")]);
    const before = server.requests[2] as Body;
    const after = server.requests[3] as Body;
    expect(
      withoutBreakpoints(after.messages.slice(0, before.messages.length)),
    ).toEqual(withoutBreakpoints(before.messages));
  },
);
