// The runner's configuration: where model calls go, which models the composer offers, where a
// host searches the web, and the values the base prompt's slots take until space and user settings
// exist. Change them here; the models and their numbers are in catalogue.ts.
import { createAnthropic } from "@ai-sdk/anthropic";
import {
  createOpenAICompatible,
  type MetadataExtractor,
} from "@ai-sdk/openai-compatible";
import type { ModelProvider } from "@yourterms/protocol";
import {
  type JSONValue,
  type LanguageModelMiddleware,
  wrapLanguageModel,
} from "ai";
import {
  type CatalogueEntry,
  catalogue,
  providerOf,
  routeModelId,
} from "./catalogue.ts";
import type { Models } from "./runner.ts";
import { Secret } from "./vault.ts";

export const config = {
  /**
   * The endpoints a model's entry names, each with the environment variable a development
   * checkout's `just up` passes its key in; a saved key comes from the vault instead. The proxy is
   * CLIProxyAPI on the development machine, which speaks OpenAI's formats, as OpenRouter, OpenAI,
   * Google's Gemini API and Mistral do; Anthropic's is its own Messages API.
   */
  endpoints: {
    proxy: {
      baseURL: "http://127.0.0.1:8317/v1",
      apiKeyVariable: "CLIPROXY_API_KEY",
    },
    openrouter: {
      baseURL: "https://openrouter.ai/api/v1",
      apiKeyVariable: "OPENROUTER_API_KEY",
    },
    anthropic: {
      baseURL: "https://api.anthropic.com/v1",
      apiKeyVariable: "ANTHROPIC_API_KEY",
    },
    openai: {
      baseURL: "https://api.openai.com/v1",
      apiKeyVariable: "OPENAI_API_KEY",
    },
    google: {
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKeyVariable: "GOOGLE_API_KEY",
    },
    mistral: {
      baseURL: "https://api.mistral.ai/v1",
      apiKeyVariable: "MISTRAL_API_KEY",
    },
  },
  /** The environment variable that names another URL for every endpoint, such as a test server's. */
  baseURLVariable: "YOURTERMS_MODEL_BASE_URL",
  defaultModelId: "gpt-6.3-astra",
  /**
   * The small model a thread's title is made with, per route of the agent's model, on the
   * same route and key. OpenRouter has none: its models are the firm's own picks, some pinned to one
   * host, and a small model of another maker would send the message elsewhere, so a title there is
   * made with the agent's own model.
   */
  titleModels: {
    proxy: "gpt-6-luna",
    anthropic: "claude-haiku-5-5",
    openai: "gpt-6-luna@openai",
    google: "gemini-3.8-flash",
    mistral: "mistral-small-2603",
  },
  /**
   * How many runs an hour one routine, and all routines together, may start (Grok Bot's
   * limits); past either a run fails with a notice and is not retried.
   */
  routineCaps: { perRoutine: 200, all: 300 },
  /**
   * The oldest app release a host serves: a release raises it after a security fix in the app,
   * so an older app must update before it connects (docs/releasing.md, Versions). `0.0.0`, below
   * every release, sets no minimum.
   */
  minAppVersion: "0.0.0",
  /** Where a host's `web_search` goes: Exa's hosted MCP endpoint, which needs no key. */
  searchUrl: "https://mcp.exa.ai/mcp",
  /** None: the base prompt names no space or user until spaces exist. */
  promptSlots: {},
};

type Endpoint = CatalogueEntry["endpoint"];

/** The URL and key of an endpoint in `env`; the key is undefined when it is not set. */
export function endpointOf(
  endpoint: Endpoint,
  env: NodeJS.ProcessEnv,
): { baseURL: string; apiKey: string | undefined } {
  const { baseURL, apiKeyVariable } = config.endpoints[endpoint];
  return {
    baseURL: env[config.baseURLVariable] || baseURL,
    apiKey: env[apiKeyVariable] || undefined,
  };
}

/**
 * The endpoints whose key the owner sets in the app (`provider/setKey`): every one but the proxy,
 * which runs on a development machine only.
 */
export const appKeyEndpoints = (
  Object.keys(config.endpoints) as Endpoint[]
).filter((endpoint) => endpoint !== "proxy");

/** The key saved in the app for an endpoint, from the host's vault (`Store.modelKey`). */
export type SavedKey = (endpoint: Endpoint) => Secret<string> | undefined;

/**
 * The endpoint's key and where it is from: the one saved in the app before the environment's, so
 * a key the owner enters takes effect also on a development checkout, whose `just up` passes its
 * keys in the environment. An installed host is started with none there.
 */
function keyOf(
  endpoint: Endpoint,
  saved: SavedKey,
  env: NodeJS.ProcessEnv,
): { key: Secret<string>; source: "saved" | "environment" } | undefined {
  const own = saved(endpoint);
  if (own !== undefined) return { key: own, source: "saved" };
  const { apiKey } = endpointOf(endpoint, env);
  return apiKey === undefined
    ? undefined
    : { key: new Secret(apiKey), source: "environment" };
}

/** `fetch` that refuses a redirect, which would carry the key's header to another address. */
const noRedirect: typeof fetch = (input, init) =>
  fetch(input, { ...init, redirect: "error" });

/**
 * Asks the endpoint for its model list with `key`, which costs nothing and sends no prompt:
 * `accepted`, `refused` when it answers 401 or 403, or Google's 400 for a wrong key
 * (`googleRefused`), or `unchecked` when it cannot be reached in 10 seconds or answers anything
 * else. The status decides before any body is read, and only Google's 400 has its body read.
 * OpenRouter's own list needs no key, so its user's list, which does, is asked instead.
 */
export async function checkKey(
  endpoint: Endpoint,
  key: Secret<string>,
  env: NodeJS.ProcessEnv,
): Promise<"accepted" | "refused" | "unchecked"> {
  const path = endpoint === "openrouter" ? "/models/user" : "/models";
  const headers: Record<string, string> =
    endpoint === "anthropic"
      ? { "x-api-key": key.reveal(), "anthropic-version": "2023-06-01" }
      : { authorization: `Bearer ${key.reveal()}` };
  try {
    const response = await noRedirect(
      `${endpointOf(endpoint, env).baseURL}${path}`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    if (endpoint === "google" && response.status === 400)
      return (await googleRefused(response)) ? "refused" : "unchecked";
    await response.body?.cancel();
    if (response.ok) return "accepted";
    return response.status === 401 || response.status === 403
      ? "refused"
      : "unchecked";
  } catch {
    return "unchecked";
  }
}

/** The most of an error body `googleRefused` reads; Google's answer to a wrong key is 100 bytes. */
export const ERROR_BODY_LIMIT = 16_384;

/**
 * Whether Google's 400 to the model list refuses the key. Its Gemini API answers a wrong key with
 * 400 and the status `INVALID_ARGUMENT` (asked on 19 Dec 2026), which Google's error model defines
 * as "Client specified an invalid argument" (https://cloud.google.com/apis/design/errors); the list
 * is asked with no argument but the key, so that status can only be about the key. Its answer
 * carries no reason field to read instead. At most `ERROR_BODY_LIMIT` bytes are read, within the
 * check's time limit; a longer body is not that answer.
 */
async function googleRefused(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader !== undefined && size <= ERROR_BODY_LIMIT) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader?.cancel();
  if (size > ERROR_BODY_LIMIT) return false;
  try {
    const body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
    return body?.error?.status === "INVALID_ARGUMENT";
  } catch {
    return false;
  }
}

/**
 * The catalogue's models whose endpoint has a key (`keyOf`), each reached with that key, so any
 * one key is enough and none means no model can run. The keys are looked up on each read, so a
 * key saved or removed in the app takes effect at once. The default is `config.defaultModelId`
 * when its route has a key, else the first model offered, the catalogue listing each route's main
 * model first. A request carries the chat's ID as `prompt_cache_key` where the entry says so,
 * and cache breakpoints where it says the provider caches only with them. On Google's endpoint and
 * OpenRouter the replies' continuation fields the adapter drops are kept (`messageFields`).
 */
export function configuredModels(
  env: NodeJS.ProcessEnv,
  /** The keys saved in the app, which a host has and a script that measures models has not. */
  saved: SavedKey = () => undefined,
): Models {
  // Where a key is revealed besides `checkKey`: to the provider's SDK as the model is made for a
  // call, whose requests follow no redirect, so the key goes to the provider's address alone.
  const reach = (endpoint: Endpoint) => ({
    baseURL: endpointOf(endpoint, env).baseURL,
    apiKey: keyOf(endpoint, saved, env)?.key.reveal(),
    fetch: noRedirect,
  });
  const list = () => {
    const keyed = new Set(
      (Object.keys(config.endpoints) as Endpoint[]).filter(
        (endpoint) => keyOf(endpoint, saved, env) !== undefined,
      ),
    );
    return catalogue.filter(({ endpoint }) => keyed.has(endpoint));
  };
  return {
    get list() {
      return list();
    },
    get defaultModelId() {
      const offered = list();
      return offered.some(({ id }) => id === config.defaultModelId)
        ? config.defaultModelId
        : (offered[0]?.id ?? null);
    },
    get ready() {
      return list().length > 0;
    },
    get providers(): ModelProvider[] {
      return appKeyEndpoints.map((endpoint) => ({
        ...providerOf(endpoint),
        key: keyOf(endpoint, saved, env)?.source ?? null,
        environmentKey: endpointOf(endpoint, env).apiKey !== undefined,
      }));
    },
    checkKey: (provider, key) => checkKey(provider as Endpoint, key, env),
    languageModel: (id, chatId) => {
      const model = list().find((entry) => entry.id === id);
      if (model === undefined) throw new Error(`no model ${id}`);
      if (model.endpoint === "anthropic")
        return wrapLanguageModel({
          model: createAnthropic(reach("anthropic")).languageModel(id),
          middleware: forAnthropic,
        });
      const extractor = messageFields[model.endpoint];
      return createOpenAICompatible({
        name: model.endpoint,
        ...reach(model.endpoint),
        // Each reply's usage, which counting starts from (counting.ts).
        includeUsage: true,
        transformRequestBody: (body: Record<string, unknown>) =>
          requestBody(model, chatId, body),
        // The beta header of Claude's `block_binding` (requestBody), as OpenRouter takes it.
        ...(claudeOnOpenRouter(model) && {
          headers: {
            "x-anthropic-beta": "thinking-binding-controls-2026-08-01",
          },
        }),
        metadataExtractor: extractor ?? reportedSettings,
      }).chatModel(routeModelId(model));
    },
  };
}

/**
 * A request's body as `model`'s route gets it: with the chat's cache key and cache breakpoints
 * where the entry says so, OpenRouter's context compression off and Claude's `drop_block` on it,
 * on OpenAI's own API the output cap in the field it takes and, with tools, reasoning off, and on
 * Google's every system message in one and a thought signature on each model call's first tool
 * call.
 */
function requestBody(
  model: CatalogueEntry,
  chatId: string,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const routed =
    model.endpoint === "openai"
      ? forOpenAI(body)
      : model.endpoint === "google"
        ? forGoogle(body)
        : body;
  return {
    ...(model.cacheBreakpoints ? withBreakpoints(routed) : routed),
    // Claude caches only at breakpoints, and OpenRouter passes one on a tool through: the one after
    // the tools, so every chat on the host reuses them, as on Anthropic's API (forAnthropic).
    ...(claudeOnOpenRouter(model) &&
      Array.isArray(routed.tools) && { tools: withLastMarked(routed.tools) }),
    ...(model.cacheKey && { prompt_cache_key: chatId }),
    // OpenRouter's context compression is switched off explicitly: it would drop content
    // silently, change what the model saw, break the cache and can switch models.
    ...(model.endpoint === "openrouter" && {
      plugins: [{ id: "context-compression", enabled: false }],
    }),
    // A pinned host takes every request, and none falls back to another host.
    ...(model.host !== undefined && {
      provider: { order: [model.host], allow_fallbacks: false },
    }),
    // Claude's `drop_block`, as on Anthropic's API (forAnthropic): without it the host OpenRouter
    // chose accepted a block whose earlier content changed, and every host checks it once asked
    // (measured in a live run). `display` keeps the thinking without text, as when the field is
    // absent. A call asked to think not at all, a thread's title call on a model that takes it,
    // sends no thinking back and keeps the SDK's `reasoning_effort` alone.
    ...(claudeOnOpenRouter(model) &&
      body.reasoning_effort !== "none" && {
        thinking: {
          type: "adaptive",
          display: "omitted",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        },
      }),
  };
}

/** The tools with a cache breakpoint on the last, which ends the part every chat with them shares. */
function withLastMarked(tools: unknown[]): unknown[] {
  return tools.map((tool, index) =>
    index === tools.length - 1
      ? { ...(tool as object), cache_control: { type: "ephemeral" } }
      : tool,
  );
}

/** Whether `model` is Claude through OpenRouter, which passes Anthropic's `thinking` and beta header on. */
function claudeOnOpenRouter(model: CatalogueEntry): boolean {
  return model.endpoint === "openrouter" && model.id.startsWith("anthropic/");
}

/**
 * A body as OpenAI's own Chat Completions takes it from its reasoning models: the output cap as
 * `max_completion_tokens`, because they refuse `max_tokens`, and with tools reasoning off, because
 * they take function tools there only with `reasoning_effort` "none", which GPT-6.2 Sol refuses
 * (all measured, 30 Nov 2026), as GPT-6.3 Astra does (published). This route offers no effort
 * choice for agents. Luna requires `none` here, and Sol and Astra cannot run with tools.
 */
function forOpenAI({
  max_tokens,
  ...body
}: Record<string, unknown>): Record<string, unknown> {
  return {
    ...body,
    max_completion_tokens: max_tokens,
    ...(body.tools !== undefined && { reasoning_effort: "none" }),
  };
}

type BodyMessage = {
  role: string;
  content: unknown;
  tool_calls?: Record<string, unknown>[];
};

/**
 * A body as Google's OpenAI-compatible endpoint takes it: it keeps only the last system message
 * and drops the others without an error (a code word in the first of two went unseen), so the
 * base prompt would never reach the model. Every system message, the prefix's and a turn's
 * later notices, goes into one at the start, in order; Google takes system text apart from the
 * chat, so a notice keeps its system role, and a new notice changes what its cache can reuse once.
 *
 * Gemini refuses a call of the current turn whose model call's first function call has no thought
 * signature (Google's thought-signatures guide, and measured in a live test). A call the runner
 * kept none for, such as one made before a switch to this model, gets the value Google documents
 * for that, which skips the check (a live test passed with every signature replaced by it).
 */
function forGoogle(body: Record<string, unknown>): Record<string, unknown> {
  const messages = (body.messages as BodyMessage[]).map(signed);
  const system = messages.filter(({ role }) => role === "system");
  if (system.length === 0) return { ...body, messages };
  return {
    ...body,
    messages: [
      {
        role: "system",
        content: system.map(({ content }) => content).join("\n\n"),
      },
      ...messages.filter(({ role }) => role !== "system"),
    ],
  };
}

/** An assistant message whose first tool call has a thought signature, the skipping one if none. */
function signed(message: BodyMessage): BodyMessage {
  const [first, ...rest] = message.tool_calls ?? [];
  if (first === undefined || first.extra_content !== undefined) return message;
  return {
    ...message,
    tool_calls: [
      {
        ...first,
        extra_content: {
          google: { thought_signature: "skip_thought_signature_validator" },
        },
      },
      ...rest,
    ],
  };
}

/**
 * The request body with a cache breakpoint (`cache_control`, on the last part of a message's
 * content) at the end of the stable start of the prompt, its leading system messages, and on the
 * newest message, so a provider that caches only at breakpoints caches the chat's prefix.
 */
function withBreakpoints(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const messages = body.messages as BodyMessage[];
  const marked = breakpointsOf(messages);
  return {
    ...body,
    messages: messages.map((message, index) =>
      marked.has(index) ? withBreakpoint(message) : message,
    ),
  };
}

function withBreakpoint(message: BodyMessage): BodyMessage {
  const cache_control = { type: "ephemeral" };
  const { content } = message;
  if (typeof content === "string" && content !== "")
    return {
      ...message,
      content: [{ type: "text", text: content, cache_control }],
    };
  if (Array.isArray(content) && content.length > 0)
    return {
      ...message,
      content: [...content.slice(0, -1), { ...content.at(-1), cache_control }],
    };
  // An assistant message with only tool calls has no content to mark.
  return message;
}

/** Which messages carry a breakpoint: the last of the leading system messages, and the newest. */
function breakpointsOf(messages: { role: string }[]): Set<number> {
  const firstChat = messages.findIndex(({ role }) => role !== "system");
  return new Set([
    (firstChat === -1 ? messages.length : firstChat) - 1,
    messages.length - 1,
  ]);
}

/**
 * The provider-metadata key under which the transport hook hands the loop a reply's assistant
 * message fields (`messageFields`), which it keeps as a continuation row.
 */
export const MESSAGE_FIELDS = "continuation";

/**
 * The transport hook for replies, per endpoint that needs one: the fields of a reply's
 * assistant message that the OpenAI-compatible adapter drops, as provider metadata under
 * `MESSAGE_FIELDS`. Later requests send them back on the same message (prompt.ts), and the
 * adapter keeps the rest itself: Gemini's signature on a tool call.
 * - Google's endpoint puts the signature of a reply without tool calls on the message (live
 *   test), in a stream on a piece without text (Google's thought-signatures guide).
 * - OpenRouter streams the reasoning it passes back as `reasoning_details` pieces, to be sent back
 *   unchanged (https://openrouter.ai/docs/use-cases/reasoning-tokens), joined by block
 *   (`joinDetail`).
 */
const messageFields: Partial<
  Record<CatalogueEntry["endpoint"], MetadataExtractor>
> = {
  google: extractor(() => {
    let signature: string | undefined;
    return {
      take: (choice) => {
        const given = fieldsOf(
          fieldsOf(choice.extra_content)?.google,
        )?.thought_signature;
        if (typeof given === "string") signature = given;
      },
      fields: () =>
        signature === undefined
          ? undefined
          : { extra_content: { google: { thought_signature: signature } } },
    };
  }),
  openrouter: extractor(() => {
    const details: Record<string, JSONValue>[] = [];
    return {
      take: (choice) => {
        const pieces = choice.reasoning_details;
        if (Array.isArray(pieces))
          for (const piece of pieces) {
            const fields = fieldsOf(piece);
            if (fields !== undefined) joinDetail(details, fields);
          }
      },
      fields: () =>
        details.length === 0 ? undefined : { reasoning_details: details },
    };
  }),
};

/**
 * A metadata extractor from what `start` keeps of one reply: its `take` reads each streamed
 * choice's delta (a reply that is not streamed, its message as one piece), and its `fields` gives
 * the assistant message's fields kept.
 */
function extractor(
  start?: () => {
    take: (choice: Record<string, JSONValue>) => void;
    fields: () => Record<string, JSONValue> | undefined;
  },
): MetadataExtractor {
  const metadata = (message: Record<string, JSONValue> | undefined) =>
    message === undefined ? undefined : { [MESSAGE_FIELDS]: { message } };
  const choiceOf = (body: unknown, field: "delta" | "message") => {
    const choices = fieldsOf(body)?.choices;
    return Array.isArray(choices)
      ? fieldsOf(fieldsOf(choices[0])?.[field])
      : undefined;
  };
  return {
    extractMetadata: async ({ parsedBody }) => {
      const kept = start?.();
      const message = choiceOf(parsedBody, "message");
      if (message !== undefined) kept?.take(message);
      return metadata(kept?.fields());
    },
    createStreamExtractor: () => {
      const kept = start?.();
      const reported: Record<string, string> = {};
      return {
        processChunk: (chunk) => {
          const fields = fieldsOf(chunk);
          for (const name of ["provider", "reasoning_effort"]) {
            const value = fields?.[name];
            if (
              typeof value === "string" &&
              value.length > 0 &&
              value.length <= 256
            )
              reported[name] = value;
          }
          const delta = choiceOf(chunk, "delta");
          if (delta !== undefined) kept?.take(delta);
        },
        buildMetadata: () => ({
          ...metadata(kept?.fields()),
          ...(Object.keys(reported).length > 0 && { reported }),
        }),
      };
    },
  };
}

const reportedSettings = extractor();

/**
 * Adds a streamed piece of OpenRouter's reasoning details to `details`. A stream's pieces may all
 * carry `index` 0 whatever block they belong to (OpenRouterTeam/ai-sdk-provider issue 519), so a
 * piece continues the last entry only while it is the same block: text or summary of the same type
 * and `id`, a text not yet closed by its signature; an encrypted piece is a block of its own. Text
 * and summary are joined, other fields set, and a null never replaces a value. Each entry's
 * `index` is its place, as a reply that is not streamed numbers them.
 */
function joinDetail(
  details: Record<string, JSONValue>[],
  piece: Record<string, JSONValue>,
): void {
  const last = details.at(-1);
  const continues =
    last !== undefined &&
    piece.type === last.type &&
    (piece.type === "reasoning.text" || piece.type === "reasoning.summary") &&
    (piece.id == null || last.id == null || piece.id === last.id) &&
    !(
      piece.type === "reasoning.text" &&
      piece.text != null &&
      last.signature != null
    );
  const entry: Record<string, JSONValue> =
    continues && last !== undefined ? last : {};
  if (entry !== last) details.push(entry);
  for (const [field, value] of Object.entries(piece)) {
    const before = entry[field];
    if (value === null) continue;
    entry[field] =
      (field === "text" || field === "summary") &&
      typeof before === "string" &&
      typeof value === "string"
        ? before + value
        : value;
  }
  if ("index" in piece) entry.index = details.length - 1;
}

/** `value` as an object's fields, or undefined when it is none. */
function fieldsOf(value: unknown): Record<string, JSONValue> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, JSONValue>)
    : undefined;
}

/**
 * A request to Anthropic's Messages API as its rules take it. The leading system messages become
 * its `system`; a later one, a turn's notice, may follow only the user's side of the chat and come
 * before the model's next message, so each is sent just before the next assistant message, after
 * the user message it preceded, or last when none follows. Then the breakpoints of
 * `withBreakpoints` go on the same two messages, and one on the last tool, which comes first in
 * Anthropic's prompt, as `cache_control` the provider adds from each message's and tool's
 * provider options, because Anthropic caches only at breakpoints. The tool's lets every chat and
 * thread on the host reuse the cached tools, whatever its system text.
 *
 * Thinking blocks are sent back, and a block whose earlier content changed, which the
 * runner's rule should never send, is dropped and reported rather than refused with a 400:
 * thinking stays adaptive, every Claude 5.5 model's default, with `block_binding`'s
 * `drop_block`, for which the provider adds its beta header. A call asked to think not at all
 * (`reasoning: "none"`, a thread's title call) sends no thinking back, so the SDK turns thinking
 * off, or as low as the model allows.
 */
const forAnthropic: LanguageModelMiddleware = {
  transformParams: async ({ params }) => {
    const prompt: typeof params.prompt = [];
    let held: typeof params.prompt = [];
    let chatStarted = false;
    for (const message of params.prompt) {
      chatStarted ||= message.role !== "system";
      if (message.role === "system" && chatStarted) held.push(message);
      else if (message.role === "assistant") {
        prompt.push(...held, message);
        held = [];
      } else prompt.push(message);
    }
    prompt.push(...held);
    const marked = breakpointsOf(prompt);
    const cacheControl = { type: "ephemeral" };
    const lastTool = (params.tools?.length ?? 0) - 1;
    return {
      ...params,
      ...(params.tools !== undefined && {
        tools: params.tools.map((tool, index) =>
          // The runner sends only function tools; a provider's own has no options to carry it.
          index === lastTool && tool.type === "function"
            ? {
                ...tool,
                providerOptions: {
                  ...tool.providerOptions,
                  anthropic: {
                    ...tool.providerOptions?.anthropic,
                    cacheControl,
                  },
                },
              }
            : tool,
        ),
      }),
      ...(params.reasoning !== "none" && {
        providerOptions: {
          ...params.providerOptions,
          anthropic: {
            ...params.providerOptions?.anthropic,
            thinking: {
              type: "adaptive",
              blockBinding: { prefixMismatchBehavior: "drop_block" },
            },
          },
        },
      }),
      prompt: prompt.map((message, index) =>
        marked.has(index)
          ? {
              ...message,
              providerOptions: {
                ...message.providerOptions,
                anthropic: {
                  ...message.providerOptions?.anthropic,
                  cacheControl,
                },
              },
            }
          : message,
      ),
    };
  },
};
