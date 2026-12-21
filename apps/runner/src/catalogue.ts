// The model catalogue: every model the runner offers, with where its requests go and the numbers
// counting works from (counting.ts). Some numbers were measured on our route, with
// apps/runner/scripts/measure.ts, and the rest are published figures; change an entry with a new
// measurement from that script.
import type { ReasoningEffort } from "@yourterms/protocol";
import type { ConfiguredModel } from "./counting.ts";

export type CatalogueEntry = ConfiguredModel & {
  /**
   * Where its requests go: the local proxy, OpenRouter with the secret `openrouter/api_key`,
   * Anthropic's own Messages API with the secret `anthropic/api_key`, or the OpenAI-compatible
   * Chat Completions of OpenAI's, Google's and Mistral's own APIs, with the secrets
   * `openai/api_key`, `google/api_key` and `mistral/api_key`.
   */
  endpoint:
    | "proxy"
    | "openrouter"
    | "anthropic"
    | "openai"
    | "google"
    | "mistral";
  /** Whether each request carries the chat's ID as `prompt_cache_key`, one fixed key per chat. */
  cacheKey: boolean;
  /**
   * Whether its provider caches only at explicit `cache_control` breakpoints, which each request
   * then carries (config.ts): Claude and Qwen on OpenRouter, and Claude on Anthropic's own API.
   */
  cacheBreakpoints: boolean;
  /**
   * Behind OpenRouter, the one host every request goes to, with no fallback to another (provider
   * routing, config.ts): so a firm knows where its data goes. The entry's ID is then the model's
   * with `@` and the host, as `qwen/qwen3.8-27b@deepinfra`.
   */
  host?: string;
};

/** Each endpoint's provider as the member reads it, the app's model picker's section headings. */
const PROVIDER_NAMES: Record<CatalogueEntry["endpoint"], string> = {
  proxy: "ChatGPT subscription (local proxy)",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  mistral: "Mistral",
};

/** The provider `model/list` names for an endpoint: its ID is the endpoint's. */
export const providerOf = (endpoint: CatalogueEntry["endpoint"]) => ({
  id: endpoint,
  name: PROVIDER_NAMES[endpoint],
});

/**
 * How long a route's cache stays warm after a call, as the runner's README says per provider: 5
 * minutes where it caches at breakpoints (Anthropic's ephemeral cache, which the runner marks), an
 * hour elsewhere (OpenAI's in-memory cache at most); an hour for a model the catalogue lacks.
 */
export function cacheLifetime(modelId: string): number {
  const breakpoints = catalogue.find(
    ({ id }) => id === modelId,
  )?.cacheBreakpoints;
  return breakpoints ? 5 * 60_000 : 60 * 60_000;
}

/**
 * The model's ID as its route knows it: without what follows an `@`, a pinned host or the route
 * that tells the entry apart from the same model on another route (`gpt-6-luna@openai`).
 */
export function routeModelId(entry: CatalogueEntry): string {
  return entry.id.split("@")[0] as string;
}

/**
 * The least reasoning a model takes, for a call that wants none: `none`, or `low` for a model that
 * refuses `none` (`reasoningOff`).
 */
export function leastEffort(model: ConfiguredModel | undefined) {
  return model?.reasoningOff === false ? "low" : "none";
}

/**
 * Characters per token for chat text and tool output, per family, measured on our route except
 * Qwen's, which comes from counting sample texts with its published tokenizer.
 */
const RATIOS = {
  // `densest` is the family's densest measured text as measured, to two decimals and never
  // rounded up, which sizes the reserve (`contextLimit`) on the safe side.
  openai: { chat: 4.0, tool: 2.0, densest: 1.47 },
  claude: { chat: 2.0, tool: 1.5, densest: 1.04 },
  gemini: { chat: 3.5, tool: 1.5, densest: 1.43 },
  deepseek: { chat: 3.2, tool: 2.0, densest: 1.44 },
  qwen: { chat: 3.5, tool: 1.5, densest: 1.36 },
  mistral: { chat: 4.0, tool: 2.0, densest: 1.53 },
  /**
   * Mistral Small counts denser than Mistral Large 4 (measured on Mistral's own API), and a
   * semicolon ledger at 1.08 characters a token (an OpenRouter run of 30 Nov 2026).
   */
  mistralSmall: { chat: 3.3, tool: 1.5, densest: 1.08 },
  kimi: { chat: 2.8, tool: 2.0, densest: 1.49 },
  glm: { chat: 3.2, tool: 2.0, densest: 1.4 },
  grok: { chat: 3.6, tool: 2.0, densest: 1.47 },
  /** Llama 4 Maverick on Parasail: prose about 4.2, JSON 3.1–3.4, a ledger 2.2, base64 1.49. */
  llama: { chat: 4.0, tool: 2.5, densest: 1.49 },
  /**
   * A family not measured: default values set low, so its count errs high, and densest
   * text at 1.0, below anything measured, so the reserve holds whatever the tokenizer.
   */
  unmeasured: { chat: 2.8, tool: 1.3, densest: 1.0 },
};

/** How images count, per family: patches of `patch` pixels a side, times `multiplier`, up to `cap`. */
const IMAGES = {
  openai: { patch: 32, multiplier: 1.2, cap: 36_000 },
  claude: { patch: 28, multiplier: 1, cap: 4_784 },
  qwen: { patch: 32, multiplier: 1, cap: 16_384 },
  /** A family without a published rule: small patches, and the largest cap seen on any route. */
  unmeasured: { patch: 28, multiplier: 1, cap: 36_000 },
  /** Llama 4 Maverick on Parasail: 2,467 tokens for an image of any size (measured). */
  llama: { fixed: 2_467 },
};

/**
 * The output cap sent to every model but the proxy's. The proxy ignores the cap it is sent, so its
 * models count the model's own maximum instead.
 */
const OUTPUT_CAP = 32_000;

// Fixed levels only. CLIProxyAPI lists these under each Codex model's thinking.levels
// (https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/registry/models/models.json).
// The proxy maps Chat Completions' reasoning_effort to Codex's reasoning.effort.
const LOW_TO_HIGH: ReasoningEffort[] = ["low", "medium", "high"];
const LOW_TO_XHIGH: ReasoningEffort[] = [...LOW_TO_HIGH, "xhigh"];
const LOW_TO_MAX: ReasoningEffort[] = [...LOW_TO_XHIGH, "max"];

/** A GPT model through the proxy, which takes at most 922,000 input tokens: 1,050,000 − 128,000. */
const proxy = (id: string, displayName: string): CatalogueEntry => ({
  id,
  displayName,
  provider: providerOf("proxy"),
  endpoint: "proxy",
  efforts: LOW_TO_MAX,
  contextWindow: 1_050_000,
  maxTokens: 128_000,
  ratios: RATIOS.openai,
  image: IMAGES.openai,
  readsImages: true,
  cacheKey: true,
  cacheBreakpoints: false,
});

/**
 * A model through OpenRouter whose endpoints list `contextLength` (the pinned host's, with
 * `host`): its window is that length, or `measured` where the route takes less. OpenRouter refuses
 * a request whose characters ÷ 4 pass the listed length, the reply's room included, before any
 * provider counts it (measured), so the entry also has that character limit (`characterTrigger`).
 * Effort choices are the model list's `reasoning.supported_efforts`, least first. A model
 * whose list starts at `low` requires reasoning even for a title
 * (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#discovering-per-model-reasoning-options).
 */
const openRouter = (
  model: string,
  displayName: string,
  contextLength: number,
  ratios: ConfiguredModel["ratios"],
  image: ConfiguredModel["image"],
  {
    readsImages = true,
    host,
    measured,
    efforts,
  }: {
    readsImages?: boolean;
    host?: string;
    measured?: number;
    efforts?: ReasoningEffort[];
  } = {},
): CatalogueEntry => ({
  id: host === undefined ? model : `${model}@${host}`,
  displayName,
  provider: providerOf("openrouter"),
  endpoint: "openrouter",
  // An aggregator's hundreds of models start switched off, so the app's pickers stay usable.
  startsHidden: true,
  contextWindow: Math.min(contextLength, measured ?? contextLength),
  ...(measured !== undefined && { publishedWindow: contextLength }),
  characterLimit: (contextLength - OUTPUT_CAP) * 4,
  maxTokens: OUTPUT_CAP,
  ratios,
  image,
  readsImages,
  // OpenRouter routes a chat's requests to the same provider by this key (sticky routing).
  cacheKey: true,
  // Published: OpenRouter's Claude and Qwen endpoints cache only at breakpoints.
  cacheBreakpoints: /^(anthropic|qwen)\//.test(model),
  // OpenRouter's reasoning details (config.ts): Gemini's carry its thought signatures; every other
  // model's are kept by Claude's rule, the only one measured to pass on providers that bind them.
  continuation: /^google\/gemini/.test(model) ? "unbound" : "bound",
  ...(host !== undefined && { host }),
  efforts,
  ...(efforts?.[0] === "low" && { reasoningOff: false }),
});

/**
 * A Claude model through Anthropic's own Messages API, with the published window of 1,000,000, the
 * output cap of OpenRouter's models (its published maximum is 128,000), and the ratios and image
 * rule measured on OpenRouter's Claude. It has no cache key; it caches only at breakpoints.
 */
const anthropic = (id: string, displayName: string): CatalogueEntry => ({
  id,
  displayName,
  provider: providerOf("anthropic"),
  endpoint: "anthropic",
  // https://platform.claude.com/docs/en/build-with-claude/effort
  efforts: LOW_TO_MAX,
  contextWindow: 1_000_000,
  maxTokens: OUTPUT_CAP,
  ratios: RATIOS.claude,
  image: IMAGES.claude,
  readsImages: true,
  cacheKey: false,
  cacheBreakpoints: true,
  continuation: "bound",
});

/**
 * A model through one provider's own OpenAI-compatible API, with the window the provider
 * publishes and its family's ratios and image rule. Google's and OpenAI's publish a maximum
 * input, which takes the output cap on top, Mistral's a context length, which holds the reply too.
 * All three cache a repeated prefix by themselves.
 */
const direct = (
  endpoint: "openai" | "google" | "mistral",
  id: string,
  displayName: string,
  contextWindow: number,
  family: "openai" | "gemini" | "mistral" | "mistralSmall",
  {
    publishedWindow,
    efforts,
  }: {
    publishedWindow?: number;
    efforts?: ReasoningEffort[];
  },
): CatalogueEntry => ({
  id,
  displayName,
  provider: providerOf(endpoint),
  endpoint,
  efforts,
  contextWindow,
  ...(publishedWindow !== undefined && { publishedWindow }),
  maxTokens: OUTPUT_CAP,
  ratios: RATIOS[family],
  image: family === "openai" ? IMAGES.openai : IMAGES.unmeasured,
  // Published: every one takes images (OpenAI's model pages, Mistral's `vision` capability,
  // Google's Gemini as on OpenRouter).
  readsImages: true,
  // Google's endpoint refuses the field ("Unknown name \"prompt_cache_key\"", measured).
  cacheKey: endpoint !== "google",
  cacheBreakpoints: false,
  // Gemini's thought signatures; OpenAI's Chat Completions and Mistral's return nothing to keep.
  ...(endpoint === "google" && { continuation: "unbound" as const }),
});

export const catalogue: CatalogueEntry[] = [
  // GPT-6.3 Astra's published window 1,050,000, maximum input 922,000 and output 128,000, images
  // in (https://developers.openai.com/api/docs/models/gpt-6.3-astra), as Sol's.
  proxy("gpt-6.3-astra", "GPT-6.3 Astra"),
  proxy("gpt-6.2-sol", "GPT-6.2 Sol"),
  proxy("gpt-6.1-terra", "GPT-6.1 Terra"),
  proxy("gpt-6-luna", "GPT-6 Luna"),
  proxy("gpt-5.6-luna", "GPT-5.6 Luna"),
  // Claude's text is at most 3.4 characters per token on our samples, so its token limit comes
  // before OpenRouter's character limit.
  openRouter(
    "anthropic/claude-opus-5.5",
    "Claude Opus 5.5",
    1_000_000,
    RATIOS.claude,
    IMAGES.claude,
    { efforts: LOW_TO_MAX },
  ),
  openRouter(
    "anthropic/claude-sonnet-5.5",
    "Claude Sonnet 5.5",
    1_000_000,
    RATIOS.claude,
    IMAGES.claude,
    { efforts: LOW_TO_MAX },
  ),
  openRouter(
    "anthropic/claude-haiku-5.5",
    "Claude Haiku 5.5",
    1_000_000,
    RATIOS.claude,
    IMAGES.claude,
    { efforts: ["none", ...LOW_TO_MAX] },
  ),
  anthropic("claude-opus-5-5", "Claude Opus 5.5"),
  anthropic("claude-sonnet-5-5", "Claude Sonnet 5.5"),
  anthropic("claude-haiku-5-5", "Claude Haiku 5.5"),
  // Published maximum input 922,000, of a published window of 1,050,000. Astra and Sol answer only
  // local turns here: OpenAI's Chat Completions takes function tools only with reasoning off, which
  // both refuse (config.ts; https://developers.openai.com/api/docs/guides/reasoning#reasoning-effort).
  direct(
    "openai",
    "gpt-6-luna@openai",
    "GPT-6 Luna",
    922_000 + OUTPUT_CAP,
    "openai",
    { publishedWindow: 1_050_000 },
  ),
  {
    ...direct(
      "openai",
      "gpt-6.3-astra@openai",
      "GPT-6.3 Astra",
      922_000 + OUTPUT_CAP,
      "openai",
      { publishedWindow: 1_050_000 },
    ),
    // So no agent runs on it: every agent request has tools.
    forAgents: false,
    reasoningOff: false,
  },
  {
    ...direct(
      "openai",
      "gpt-6.2-sol@openai",
      "GPT-6.2 Sol",
      922_000 + OUTPUT_CAP,
      "openai",
      { publishedWindow: 1_050_000 },
    ),
    // So no agent runs on it: every agent request has tools.
    forAgents: false,
    reasoningOff: false,
  },
  // Published maximum input 1,048,576 (Google's models endpoint, `inputTokenLimit`), which is also
  // the window Google and OpenRouter publish: the reply comes on top of it on Google's own API.
  // Efforts on the OpenAI-compatible route: https://ai.google.dev/gemini-api/docs/openai
  direct(
    "google",
    "gemini-3.8-flash",
    "Gemini 3.8 Flash",
    1_048_576 + OUTPUT_CAP,
    "gemini",
    { publishedWindow: 1_048_576, efforts: LOW_TO_HIGH },
  ),
  direct(
    "google",
    "gemini-4-neon",
    "Gemini 4 Neon",
    1_048_576 + OUTPUT_CAP,
    "gemini",
    { publishedWindow: 1_048_576, efforts: LOW_TO_XHIGH },
  ),
  // Published context lengths (Mistral's models endpoint, `max_context_length`).
  // Efforts: https://docs.mistral.ai/inference/conversations/reasoning
  direct(
    "mistral",
    "mistral-small-2603",
    "Mistral Small",
    262_144,
    "mistralSmall",
    { efforts: ["none", "high"] },
  ),
  direct(
    "mistral",
    "mistral-large-4-0",
    "Mistral Large 4",
    1_048_576,
    "mistral",
    { efforts: LOW_TO_HIGH },
  ),
  openRouter(
    "google/gemini-4-neon",
    "Gemini 4 Neon",
    1_048_576,
    RATIOS.gemini,
    IMAGES.unmeasured,
    { efforts: LOW_TO_XHIGH },
  ),
  openRouter(
    "google/gemini-3.8-flash",
    "Gemini 3.8 Flash",
    1_048_576,
    RATIOS.gemini,
    IMAGES.unmeasured,
    { efforts: LOW_TO_HIGH },
  ),
  // The one zero-retention endpoint (Azure) takes 922,000 input tokens (published), so its window
  // is that and the output cap, below the listed 1,050,000.
  openRouter(
    "openai/gpt-6-luna",
    "GPT-6 Luna",
    1_050_000,
    RATIOS.openai,
    IMAGES.openai,
    { measured: 922_000 + OUTPUT_CAP, efforts: ["none", ...LOW_TO_MAX] },
  ),
  // Its zero-retention endpoints (OpenAI's and Azure) take 922,000 input tokens (published,
  // https://openrouter.ai/api/v1/models/openai/gpt-6.3-astra/endpoints), so its window is that and
  // the output cap, below the listed 1,050,000.
  openRouter(
    "openai/gpt-6.3-astra",
    "GPT-6.3 Astra",
    1_050_000,
    RATIOS.openai,
    IMAGES.openai,
    { measured: 922_000 + OUTPUT_CAP, efforts: LOW_TO_MAX },
  ),
  openRouter(
    "openai/gpt-6.2-sol",
    "GPT-6.2 Sol",
    1_050_000,
    RATIOS.openai,
    IMAGES.openai,
    { measured: 922_000 + OUTPUT_CAP, efforts: LOW_TO_MAX },
  ),
  openRouter(
    "deepseek/deepseek-v4.1-flash-1017",
    "DeepSeek V4.1 Flash",
    1_048_576,
    RATIOS.deepseek,
    IMAGES.unmeasured,
    { efforts: ["none", "low", "high", "max"] },
  ),
  openRouter(
    "deepseek/deepseek-v4-pro-0813",
    "DeepSeek V4 Pro",
    1_048_576,
    RATIOS.deepseek,
    IMAGES.unmeasured,
    // Published: text only.
    { readsImages: false, efforts: ["none", "low", "high", "max"] },
  ),
  // Not reachable with our OpenRouter account, which takes only zero-retention endpoints (it has
  // none): its tokenizer is unmeasured, so it counts at the values for a family not measured.
  openRouter(
    "qwen/qwen4-max",
    "Qwen4 Max",
    1_000_000,
    RATIOS.unmeasured,
    IMAGES.qwen,
    { efforts: ["none", "low", "high", "xhigh"] },
  ),
  // Its one zero-retention endpoint (Featherless) lists 262,144, not the model's 1,000,000.
  openRouter(
    "qwen/qwen3.8-flash",
    "Qwen3.8 Flash",
    262_144,
    RATIOS.qwen,
    IMAGES.qwen,
  ),
  openRouter(
    "moonshotai/kimi-k3.1-pro",
    "Kimi K3.1 Pro",
    1_048_576,
    RATIOS.kimi,
    IMAGES.unmeasured,
    { efforts: ["none", "low", "high", "max"] },
  ),
  openRouter(
    "z-ai/glm-5.3",
    "GLM 5.3",
    1_048_576,
    RATIOS.glm,
    IMAGES.unmeasured,
    // Published: text only.
    { readsImages: false, efforts: ["low", "high", "max"] },
  ),
  openRouter(
    "z-ai/glm-5.3-flash",
    "GLM 5.3 Flash",
    1_048_576,
    RATIOS.glm,
    IMAGES.unmeasured,
    { efforts: ["low", "high", "max"] },
  ),
  openRouter(
    "mistralai/mistral-large-4-0",
    "Mistral Large 4",
    1_048_576,
    RATIOS.mistral,
    IMAGES.unmeasured,
    { efforts: ["none", "high"] },
  ),
  openRouter(
    "x-ai/grok-4.7",
    "Grok 4.7",
    500_000,
    RATIOS.grok,
    IMAGES.unmeasured,
    { efforts: LOW_TO_XHIGH },
  ),
  // Added 30 Nov 2026 from OpenRouter's published figures, none measured on our route yet.
  openRouter(
    "x-ai/grok-4.3",
    "Grok 4.3",
    1_000_000,
    RATIOS.grok,
    IMAGES.unmeasured,
    { efforts: ["none", ...LOW_TO_HIGH] },
  ),
  // Qwen 3.8's tokenizer, as Qwen3.8 Flash's, carried.
  openRouter(
    "qwen/qwen3.8-27b",
    "Qwen3.8 27B (Alibaba)",
    1_000_000,
    RATIOS.qwen,
    IMAGES.qwen,
    { host: "alibaba", efforts: ["none", "low", "medium", "xhigh"] },
  ),
  openRouter(
    "qwen/qwen3.8-27b",
    "Qwen3.8 27B (DeepInfra)",
    262_144,
    RATIOS.qwen,
    IMAGES.qwen,
    { host: "deepinfra", efforts: ["none", "low", "medium", "xhigh"] },
  ),
  openRouter(
    "deepseek/deepseek-v4.1-flash-1017",
    "DeepSeek V4.1 Flash (DeepSeek)",
    1_048_576,
    RATIOS.deepseek,
    IMAGES.unmeasured,
    // No effort override until this host appears in OpenRouter's endpoints for this model.
    { host: "deepseek" },
  ),
  openRouter(
    "deepseek/deepseek-v4.1-flash-1017",
    "DeepSeek V4.1 Flash (DeepInfra)",
    1_048_576,
    RATIOS.deepseek,
    IMAGES.unmeasured,
    { host: "deepinfra", efforts: ["none", "low", "high", "max"] },
  ),
  // OpenAI's tokenizer family, carried from the proxy's measurement; text only.
  openRouter(
    "openai/gpt-oss-120b",
    "GPT-OSS 120B",
    131_072,
    RATIOS.openai,
    IMAGES.unmeasured,
    { readsImages: false, efforts: LOW_TO_HIGH },
  ),
  // Gemma shares Gemini's tokenizer.
  openRouter(
    "google/gemma-4-26b-a4b-it",
    "Gemma 4 26B A4B",
    262_144,
    RATIOS.gemini,
    IMAGES.unmeasured,
  ),
  openRouter(
    "mistralai/mistral-small-2603",
    "Mistral Small 2603",
    262_144,
    // The same model's ratios, measured on Mistral's own API.
    RATIOS.mistralSmall,
    IMAGES.unmeasured,
    { efforts: ["none", "high"] },
  ),
  // Calibrated on Parasail with `scripts/measure.ts calibrate`. Parasail's cap is 32,768.
  openRouter(
    "meta-llama/llama-4-maverick",
    "Llama 4 Maverick (Parasail)",
    524_288,
    RATIOS.llama,
    IMAGES.llama,
    { host: "parasail" },
  ),
];
