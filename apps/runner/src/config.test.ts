// The configured models as the runner reaches them: which the composer offers for the keys that
// are set, and what each request carries, checked at the local stand-in server. What they send
// back of a provider's continuation data is continuation.test.ts's.
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReasoningEffort } from "@yourterms/protocol";
import { streamText, type ToolSet, tool } from "ai";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { cacheLifetime, catalogue } from "./catalogue.ts";
import { checkKey, configuredModels, ERROR_BODY_LIMIT } from "./config.ts";
import { callSettings } from "./counting.ts";
import { type ModelServer, startModelServer } from "./fixtures/model-server.ts";
import { hostTools, sdkTools } from "./tools.ts";
import { Secret } from "./vault.ts";

let server: ModelServer;
beforeEach(async () => {
  server = await startModelServer();
});
afterEach(() => server.close());

// Any one key starts a usable host, so an outside developer needs neither CLIProxyAPI nor all keys.
test.each([
  {
    keys: "the proxy's key only",
    env: { CLIPROXY_API_KEY: "k" },
    endpoints: ["proxy"],
    ready: true,
    defaultModelId: "gpt-6.3-astra",
  },
  {
    keys: "OpenAI's key only",
    env: { OPENAI_API_KEY: "k" },
    endpoints: ["openai"],
    ready: true,
    defaultModelId: "gpt-6-luna@openai",
  },
  {
    keys: "no key",
    env: {},
    endpoints: [] as string[],
    ready: false,
    defaultModelId: null,
  },
])(
  "with $keys, the models offered, readiness and default follow the keys set",
  ({ env, endpoints, ready, defaultModelId }) => {
    const models = configuredModels(env);
    expect(models.list).toEqual(
      catalogue.filter(({ endpoint }) => endpoints.includes(endpoint)),
    );
    expect(models.ready).toBe(ready);
    expect(models.defaultModelId).toBe(defaultModelId);
  },
);

test("a route's models are offered only once its key is set", () => {
  expect(
    configuredModels({ CLIPROXY_API_KEY: "k", MISTRAL_API_KEY: "k" }).list,
  ).toEqual(
    catalogue.filter(({ endpoint }) => ["proxy", "mistral"].includes(endpoint)),
  );
  const all = configuredModels({
    CLIPROXY_API_KEY: "k",
    OPENROUTER_API_KEY: "k",
    ANTHROPIC_API_KEY: "k",
    OPENAI_API_KEY: "k",
    GOOGLE_API_KEY: "k",
    MISTRAL_API_KEY: "k",
  });
  expect(all.list).toEqual(catalogue);
});

test("a request carries the chat's ID as its cache key, the output cap and a request for usage", async () => {
  const models = configuredModels({
    CLIPROXY_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  const result = streamText({
    model: models.languageModel("gpt-6-luna", "chat-1"),
    prompt: "Hello",
    maxOutputTokens: 32_000,
  });
  await result.consumeStream();
  expect(server.requests).toMatchObject([
    {
      model: "gpt-6-luna",
      prompt_cache_key: "chat-1",
      max_tokens: 32_000,
      stream_options: { include_usage: true },
    },
  ]);
});

// The key the owner entered in the app is the one a call carries, also on a development checkout
// whose environment has another, in the header each kind of route takes it in; a key saved or
// removed takes effect without a restart.
test.each([
  { route: "Anthropic's", endpoint: "anthropic", model: "claude-haiku-5-5" },
  { route: "OpenAI's", endpoint: "openai", model: "gpt-6-luna@openai" },
])(
  "a call on $route route carries the key saved in the app before the environment's",
  async ({ endpoint, model }) => {
    let saved: Secret<string> | undefined;
    const models = configuredModels(
      { YOURTERMS_MODEL_BASE_URL: server.url },
      (asked) => (asked === endpoint ? saved : undefined),
    );
    expect(models.ready).toBe(false);
    saved = new Secret("saved-key");
    await streamText({
      model: models.languageModel(model, "chat-1"),
      prompt: "Hello",
    }).consumeStream();
    const withEnvironment = configuredModels(
      {
        YOURTERMS_MODEL_BASE_URL: server.url,
        ANTHROPIC_API_KEY: "environment-key",
        OPENAI_API_KEY: "environment-key",
      },
      (asked) => (asked === endpoint ? saved : undefined),
    );
    await streamText({
      model: withEnvironment.languageModel(model, "chat-1"),
      prompt: "Hello",
    }).consumeStream();
    expect(server.keys).toEqual(["saved-key", "saved-key"]);
  },
);

// A provider's address that redirects elsewhere must not take the key with it: the SDK's fetch
// would carry Anthropic's `x-api-key` to the second origin.
test.each([
  { route: "Anthropic's", endpoint: "anthropic", model: "claude-haiku-5-5" },
  { route: "OpenAI's", endpoint: "openai", model: "gpt-6-luna@openai" },
])(
  "a call on $route route follows no redirect to another origin with the key",
  async ({ endpoint, model }) => {
    const elsewhere = new URL(server.url).origin;
    const redirect = createServer((request, response) =>
      response.writeHead(307, { location: `${elsewhere}${request.url}` }).end(),
    );
    redirect.listen(0, "127.0.0.1");
    await once(redirect, "listening");
    const { port } = redirect.address() as AddressInfo;
    const models = configuredModels(
      { YOURTERMS_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1` },
      (asked) => (asked === endpoint ? new Secret("saved-key") : undefined),
    );
    await streamText({
      model: models.languageModel(model, "chat-1"),
      prompt: "Hello",
      maxRetries: 0,
      onError: () => {},
    }).consumeStream();
    redirect.close();
    expect(server.keys).toEqual([]);
  },
);

test.each([
  ["gpt-6.3-astra", "xhigh", { reasoning_effort: "xhigh" }],
  ["openai/gpt-6.3-astra", "max", { reasoning_effort: "max" }],
  ["deepseek/deepseek-v4.1-flash-1017", "none", { reasoning_effort: "none" }],
  ["gemini-4-neon", "low", { reasoning_effort: "low" }],
  ["mistral-large-4-0", "medium", { reasoning_effort: "medium" }],
  [
    "claude-opus-5-5",
    "max",
    { output_config: { effort: "max" }, thinking: { type: "adaptive" } },
  ],
] as const)(
  "on %s a tool-using request sends the chosen effort and a switch to Default leaves it to the provider",
  async (id, effort, expected) => {
    const models = configuredModels({
      CLIPROXY_API_KEY: "k",
      OPENROUTER_API_KEY: "k",
      ANTHROPIC_API_KEY: "k",
      GOOGLE_API_KEY: "k",
      MISTRAL_API_KEY: "k",
      YOURTERMS_MODEL_BASE_URL: server.url,
    });
    const entry = models.list.find((model) => model.id === id);
    if (entry === undefined) throw new Error(`no ${id}`);
    const send = (override?: ReasoningEffort) =>
      streamText({
        model: models.languageModel(id, "chat-1"),
        prompt: "Hello",
        tools: {
          read_file: tool({ inputSchema: z.object({ path: z.string() }) }),
        },
        ...callSettings(entry, override),
      }).consumeStream();
    await send(effort);
    await send();
    const [chosen, plain] = server.requests;
    expect(chosen).toMatchObject(expected);
    expect(plain).not.toHaveProperty("reasoning_effort");
    expect(plain).not.toHaveProperty("reasoning");
    expect(plain).not.toHaveProperty("output_config.effort");
  },
);

test.each([
  ["gpt-6-luna@openai", "high"],
  ["openai/gpt-6.3-astra", "none"],
  ["deepseek/deepseek-v4.1-flash-1017", "medium"],
  ["mistralai/mistral-large-4-0", "medium"],
] as const)(
  "a stored %s selection cannot send unsupported effort %s",
  (id, effort) => {
    const entry = catalogue.find((model) => model.id === id);
    if (entry === undefined) throw new Error(`no ${id}`);
    expect(() => callSettings(entry, effort)).toThrow("unsupported effort");
  },
);

test("a request to OpenAI's own API names the model by OpenAI's ID, carries the output cap as max_completion_tokens, and turns reasoning off only with tools, which OpenAI's models need", async () => {
  const models = configuredModels({
    OPENAI_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  const send = (tools?: ToolSet) =>
    streamText({
      model: models.languageModel("gpt-6-luna@openai", "chat-1"),
      prompt: "Hello",
      maxOutputTokens: 32_000,
      tools,
    }).consumeStream();
  await send();
  await send({
    read_file: tool({ inputSchema: z.object({ path: z.string() }) }),
  });
  const [local, host] = server.requests as Record<string, unknown>[];
  expect(local).toMatchObject({
    model: "gpt-6-luna",
    max_completion_tokens: 32_000,
    prompt_cache_key: "chat-1",
    stream_options: { include_usage: true },
  });
  expect(local).not.toHaveProperty("max_tokens");
  expect(local).not.toHaveProperty("reasoning_effort");
  expect(host).toMatchObject({ reasoning_effort: "none" });
});

test("a provider that caches only at breakpoints gets one at the end of the prompt's stable start and one on the newest message", async () => {
  const models = configuredModels({
    OPENROUTER_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  await streamText({
    model: models.languageModel("qwen/qwen4-max", "chat-1"),
    instructions: [
      { role: "system", content: "Base." },
      { role: "system", content: "Memory." },
    ],
    messages: [
      { role: "user", content: "Hello" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c",
            toolName: "read_file",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c",
            toolName: "read_file",
            output: { type: "text", value: "Result." },
          },
        ],
      },
    ],
    maxRetries: 0,
    onError: () => {},
  }).consumeStream();
  const cache_control = { type: "ephemeral" };
  const [body] = server.requests as { messages: BodyMessage[] }[];
  expect(body?.messages.map(({ role, content }) => [role, content])).toEqual([
    ["system", "Base."],
    ["system", [{ type: "text", text: "Memory.", cache_control }]],
    ["user", "Hello"],
    // An assistant message with only tool calls has no content to mark.
    ["assistant", null],
    ["tool", [{ type: "text", text: "Result.", cache_control }]],
  ]);
});

test("a request to a model that caches without breakpoints carries none", async () => {
  const models = configuredModels({
    CLIPROXY_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  await streamText({
    model: models.languageModel("gpt-6-luna", "chat-1"),
    system: "Base.",
    prompt: "Hello",
  }).consumeStream();
  expect(JSON.stringify(server.requests)).not.toContain("cache_control");
});

test("a request to Anthropic sends the leading system messages as its system and a notice after the user message it preceded, with breakpoints on the last of those and the newest message", async () => {
  const models = configuredModels({
    ANTHROPIC_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  await streamText({
    model: models.languageModel("claude-haiku-5-5", "chat-1"),
    instructions: [
      { role: "system", content: "Base." },
      { role: "system", content: "Memory." },
    ],
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi." },
      { role: "system", content: "Today's date: 1 December 2026." },
      { role: "user", content: "And today?" },
    ],
    allowSystemInMessages: true,
    maxOutputTokens: 32_000,
    maxRetries: 0,
    onError: () => {},
  }).consumeStream();
  const cache_control = { type: "ephemeral" };
  const [body] = server.requests as Record<string, unknown>[];
  expect(body).toMatchObject({
    model: "claude-haiku-5-5",
    max_tokens: 32_000,
  });
  expect(body?.system).toEqual([
    { type: "text", text: "Base." },
    { type: "text", text: "Memory.", cache_control },
  ]);
  expect(body?.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "Hello" }] },
    { role: "assistant", content: [{ type: "text", text: "Hi." }] },
    { role: "user", content: [{ type: "text", text: "And today?" }] },
    {
      role: "system",
      content: [
        { type: "text", text: "Today's date: 1 December 2026.", cache_control },
      ],
    },
  ]);
});

// The tools, the same for every chat on the host, cache on their own, ahead of each chat's
// system text; and no tool carries the `$schema` key the SDK's conversion adds, which no model uses
// and every request would pay for.
test("a request to Anthropic carries a breakpoint on its last tool, and no tool's schema names its JSON Schema dialect", async () => {
  const models = configuredModels({
    ANTHROPIC_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  await streamText({
    model: models.languageModel("claude-haiku-5-5", "chat-1"),
    instructions: "Base.",
    prompt: "Hello",
    tools: sdkTools(hostTools),
    maxRetries: 0,
    onError: () => {},
  }).consumeStream();
  const [body] = server.requests as { tools: Record<string, unknown>[] }[];
  const tools = body?.tools ?? [];
  expect(tools.map(({ name }) => name)).toEqual(Object.keys(hostTools).sort());
  expect(tools.map(({ cache_control }) => cache_control ?? null)).toEqual([
    ...tools.slice(1).map(() => null),
    { type: "ephemeral" },
  ]);
  expect(
    tools.filter(({ input_schema }) => "$schema" in (input_schema as object)),
  ).toEqual([]);
});

// The same breakpoint on Claude through OpenRouter, which passes a tool's `cache_control` on; no
// other OpenRouter model gets one.
test("a request to Claude on OpenRouter carries a breakpoint on its last tool, and another OpenRouter model's carries none", async () => {
  const models = configuredModels({
    OPENROUTER_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  for (const id of [
    "anthropic/claude-haiku-5.5",
    "deepseek/deepseek-v4.1-flash-1017",
  ])
    await streamText({
      model: models.languageModel(id, "chat-1"),
      prompt: "Hello",
      tools: sdkTools(hostTools),
      maxRetries: 0,
      onError: () => {},
    }).consumeStream();
  const [claude, other] = server.requests as {
    tools: { function: { name: string }; cache_control?: unknown }[];
  }[];
  expect(
    claude?.tools.map((tool) => [
      tool.function.name,
      tool.cache_control ?? null,
    ]),
  ).toEqual(
    Object.keys(hostTools)
      .sort()
      .map((name, index, all) => [
        name,
        index === all.length - 1 ? { type: "ephemeral" } : null,
      ]),
  );
  expect(other?.tools.filter((tool) => "cache_control" in tool)).toEqual([]);
});

test("every OpenRouter request carries the chat's cache key and switches OpenRouter's context compression off, and a proxy request has no plugins", async () => {
  const models = configuredModels({
    CLIPROXY_API_KEY: "k",
    OPENROUTER_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  for (const id of ["deepseek/deepseek-v4.1-flash-1017", "gpt-6-luna"])
    await streamText({
      model: models.languageModel(id, "chat-1"),
      prompt: "Hello",
    }).consumeStream();
  const [openRouter, proxy] = server.requests as Record<string, unknown>[];
  expect(openRouter?.prompt_cache_key).toBe("chat-1");
  expect(openRouter?.plugins).toEqual([
    { id: "context-compression", enabled: false },
  ]);
  expect(proxy).not.toHaveProperty("plugins");
});

// Without it a host accepts a block whose earlier content changed (measured in a live run).
test("a request to Claude on OpenRouter asks for drop_block with its beta header, as on Anthropic's API, and another OpenRouter model's does not", async () => {
  const fetched = vi.spyOn(globalThis, "fetch");
  const models = configuredModels({
    CLIPROXY_API_KEY: "k",
    OPENROUTER_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  for (const id of [
    "anthropic/claude-haiku-5.5",
    "deepseek/deepseek-v4.1-flash-1017",
  ])
    await streamText({
      model: models.languageModel(id, "chat-1"),
      prompt: "Hello",
    }).consumeStream();
  const [claude, other] = server.requests as Record<string, unknown>[];
  expect(claude?.thinking).toEqual({
    type: "adaptive",
    display: "omitted",
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  });
  expect(other).not.toHaveProperty("thinking");
  expect(
    fetched.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("x-anthropic-beta"),
    ),
  ).toEqual(["thinking-binding-controls-2026-08-01", null]);
  fetched.mockRestore();
});

// A thread's title call asks for no thinking (titles.ts); the adapters once put adaptive thinking
// back on both Claude routes.
test("a call asked not to think, as a thread's title call, reaches Claude with thinking off on Anthropic's API and without adaptive thinking on OpenRouter", async () => {
  const models = configuredModels({
    ANTHROPIC_API_KEY: "k",
    OPENROUTER_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  for (const id of [
    "claude-haiku-5-5",
    "anthropic/claude-haiku-5.5",
    "anthropic/claude-opus-5.5",
  ])
    await streamText({
      model: models.languageModel(id, "chat-1"),
      prompt: "Hello",
      reasoning: "none",
      maxRetries: 0,
      onError: () => {},
    }).consumeStream();
  const [haiku, routedHaiku, routedOpus] = server.requests as Record<
    string,
    unknown
  >[];
  expect(haiku?.thinking).toEqual({ type: "disabled" });
  for (const routed of [routedHaiku, routedOpus]) {
    expect(routed).not.toHaveProperty("thinking");
    expect(routed?.reasoning_effort).toBe("none");
  }
});

test("an entry pinned to a host sends OpenRouter's routing with only that host and no fallback, under the model's own ID", async () => {
  const models = configuredModels({
    OPENROUTER_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  for (const id of [
    "qwen/qwen3.8-27b@deepinfra",
    "deepseek/deepseek-v4.1-flash-1017",
  ])
    await streamText({
      model: models.languageModel(id, "chat-1"),
      prompt: "Hello",
    }).consumeStream();
  const [pinned, unpinned] = server.requests as Record<string, unknown>[];
  expect(pinned).toMatchObject({
    model: "qwen/qwen3.8-27b",
    provider: { order: ["deepinfra"], allow_fallbacks: false },
  });
  // An entry that pins no host lets OpenRouter route it.
  expect(unpinned).not.toHaveProperty("provider");
});

test("a request to Google's Gemini API carries no cache key, a field it refuses", async () => {
  const models = configuredModels({
    GOOGLE_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  await streamText({
    model: models.languageModel("gemini-3.8-flash", "chat-1"),
    prompt: "Hello",
  }).consumeStream();
  const [body] = server.requests as Record<string, unknown>[];
  expect(body).toMatchObject({ model: "gemini-3.8-flash" });
  expect(body).not.toHaveProperty("prompt_cache_key");
});

// Each provider's answer to a wrong key on the model list `checkKey` asks for, as the real
// endpoints gave it on 19 Dec 2026: Google's is a 400 with the status INVALID_ARGUMENT, which was
// once taken for a key that could not be checked.
test.each([
  {
    endpoint: "openrouter",
    status: 401,
    body: '{"error":{"message":"Unauthorized","code":401}}',
  },
  {
    endpoint: "anthropic",
    status: 401,
    body: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_011CiBLKnt44RVj6FcA15Xdc"}',
  },
  {
    endpoint: "openai",
    status: 401,
    body: '{ "error": { "message": "Incorrect API key provided: sk-test-************************0000. You can find your API key at https://platform.openai.com/account/api-keys.", "type": "invalid_request_error", "param": null, "code": "invalid_api_key" } }',
  },
  {
    endpoint: "google",
    status: 400,
    body: '{ "error": { "code": 400, "message": "Please pass a valid API key", "status": "INVALID_ARGUMENT" } }',
  },
  { endpoint: "mistral", status: 401, body: '{"detail":"Invalid API Key"}' },
] as const)(
  "$endpoint's answer to a wrong key, $status, is a refused key",
  async ({ endpoint, status, body }) => {
    expect(await checkKeyAnswered(endpoint, status, body)).toBe("refused");
  },
);

// A 400 that names the key while it is about something else is no refusal: only Google's answer
// to a wrong key, read by its status field, is.
test.each([
  {
    endpoint: "openai",
    body: '{"error":{"message":"Invalid page size. The maximum for this API key is 50.","type":"invalid_request_error"}}',
  },
  {
    endpoint: "google",
    body: '{ "error": { "code": 400, "message": "User location is not supported for the API use with this API key.", "status": "FAILED_PRECONDITION" } }',
  },
] as const)(
  "$endpoint's 400 about something else, which names the key, is a key that could not be checked",
  async ({ endpoint, body }) => {
    expect(await checkKeyAnswered(endpoint, 400, body)).toBe("unchecked");
  },
);

// The status decides before the body is read, so a body that never ends changes nothing and holds
// no later key change up for the check's 10 seconds.
test.each([
  { endpoint: "openai", status: 401, checked: "refused" },
  { endpoint: "google", status: 403, checked: "refused" },
  { endpoint: "google", status: 503, checked: "unchecked" },
] as const)(
  "$endpoint's $status with a body that never ends is $checked at once",
  async ({ endpoint, status, checked }) => {
    const started = Date.now();
    expect(
      await checkKeyAnswered(endpoint, status, (response) =>
        response.writeHead(status).write('{"error":'),
      ),
    ).toBe(checked);
    expect(Date.now() - started).toBeLessThan(2_000);
  },
);

test("Google's 400 longer than the limit is not read whole, and is a key that could not be checked", async () => {
  const refusal =
    '{ "error": { "code": 400, "message": "Please pass a valid API key", "status": "INVALID_ARGUMENT" } }';
  const body = refusal.replace("{", `{${" ".repeat(ERROR_BODY_LIMIT)}`);
  expect(await checkKeyAnswered("google", 400, body)).toBe("unchecked");
});

/**
 * What `checkKey` makes of a model list answered with `status` and `body`, or by `body` when it is
 * a function; the provider's connections are closed once the check is done.
 */
async function checkKeyAnswered(
  endpoint: Parameters<typeof checkKey>[0],
  status: number,
  body: string | ((response: ServerResponse) => void),
) {
  const provider = createServer((_, response) =>
    typeof body === "function"
      ? body(response)
      : response
          .writeHead(status, { "content-type": "application/json" })
          .end(body),
  );
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const { port } = provider.address() as AddressInfo;
  const checked = await checkKey(endpoint, new Secret("k"), {
    YOURTERMS_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
  });
  provider.closeAllConnections();
  provider.close();
  return checked;
}

// Google's endpoint keeps only the last system message and drops the others without an error, as a
// code word in the first of two system messages showed: the model answered that it had none.
test("a request to Google's Gemini API sends every system message, the first one's code word included, as one at the start", async () => {
  const models = configuredModels({
    GOOGLE_API_KEY: "k",
    YOURTERMS_MODEL_BASE_URL: server.url,
  });
  await streamText({
    model: models.languageModel("gemini-3.8-flash", "chat-1"),
    instructions: [
      { role: "system", content: "Base. The code word is PLUM." },
      { role: "system", content: "Today's date: 2026-11-30, Monday" },
    ],
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi." },
      { role: "system", content: "Today's date: 2026-12-01, Tuesday" },
      { role: "user", content: "What is the code word?" },
    ],
    allowSystemInMessages: true,
    maxRetries: 0,
  }).consumeStream();
  const [body] = server.requests as { messages: BodyMessage[] }[];
  const system = body?.messages.filter(({ role }) => role === "system");
  expect(system).toEqual([
    {
      role: "system",
      content:
        "Base. The code word is PLUM.\n\nToday's date: 2026-11-30, Monday\n\nToday's date: 2026-12-01, Tuesday",
    },
  ]);
  expect(body?.messages.map(({ role }) => role)).toEqual([
    "system",
    "user",
    "assistant",
    "user",
  ]);
});

type BodyMessage = { role: string; content: unknown };

test("a route's cache lifetime is 5 minutes where it caches at breakpoints, an hour elsewhere", () => {
  const breakpoints = catalogue.find((entry) => entry.cacheBreakpoints);
  const keyed = catalogue.find((entry) => !entry.cacheBreakpoints);
  expect(cacheLifetime(breakpoints?.id ?? "")).toBe(5 * 60_000);
  expect(cacheLifetime(keyed?.id ?? "")).toBe(60 * 60_000);
  expect(cacheLifetime("not-in-the-catalogue")).toBe(60 * 60_000);
});
