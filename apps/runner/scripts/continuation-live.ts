// The live test of continuation data: the runner's turns against the real models on every
// catalogue route a reasoning model uses, by hand and never in CI, because it spends money. The
// stand-in tests (src/continuation.test.ts) prove the runner follows its rules; this shows whether
// the rules match the providers. Run from the repository root:
//
//   just secret exec --env ANTHROPIC_API_KEY=anthropic/api_key \
//     --env GOOGLE_API_KEY=google/api_key --env OPENROUTER_API_KEY=openrouter/api_key -- \
//     node apps/runner/scripts/continuation-live.ts [--cap 10] [--route <name>] [--case <name>] \
//     [--host <OpenRouter host tag>]
//
// `--host` pins every OpenRouter request to that host with no fallback, as `claude-on-aws`, and
// reserves at that host's prices.
//
// Each case runs a host runner of its own, in process, on a temporary home. Its agent's computer
// runs nothing: the shell answers four commands with fixed text (`echo <words>`, `fetch-long`,
// `fetch-big`, `fetch-part`; see `fakeComputers`) and the files are kept in memory, so no
// command a model writes runs on this machine, and the keys are taken out of the environment
// before anything starts. A case prints PASS when its operation happened and the wire shows what
// the rule says was kept, deleted and sent back; FAIL when not; INCONCLUSIVE when the operation it
// names did not happen (a model that skipped a call, a summary with nothing to summarise). Its
// evidence is allowlisted fields only: per call the model, status, what each assistant message
// sent back (real data and bypass values apart), what the reply reported dropped, structured
// errors from HTTP errors and stream events, and the field paths reasoning and signatures came in.
//
// Spending: `--cap` is at most US$10. Before each call the script
// reserves an upper bound of its cost: one token per character of the request (no tokenizer
// counts fewer characters a token than 1.04, the densest measured), priced as a cache write (1.25
// times input, Anthropic's dearest), plus the request's own output cap (`max_tokens`, 32,000 on
// most routes) at the output price. A retry is a call of its own and reserves again. After the
// reply the reservation becomes what its usage says it cost, before the next call may start. It
// stops before a call whose bound would pass the cap, and at once when a model's price or a
// reply's usage is unknown. Prices: Anthropic's published ones, OpenRouter's public catalogue for
// its models and for Gemini on Google's endpoint. A route whose models have no known price is
// skipped, as one whose key is not set: the proxy's, since what a proxy charges depends on its
// account. To run it, add its models' prices to `prices` below.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Turn } from "@yourterms/protocol";
import { catalogue, routeModelId } from "../src/catalogue.ts";
import type {
  CommandOptions,
  CommandRun,
  Computer,
  Computers,
} from "../src/computer-types.ts";
import { config, configuredModels } from "../src/config.ts";
import { Client } from "../src/fixtures/client.ts";
import { loadPrompts } from "../src/prompt.ts";
import {
  type Clock,
  type Models,
  startRunner,
  systemClock,
} from "../src/runner.ts";
import {
  fakeComputer,
  kindOf,
  option,
  type Verdict,
  verdict,
} from "./live-kit.ts";

/** The highest cap a run may set, in US dollars. */
const MAX_CAP = 10;
const CAP = Number(option("cap") ?? MAX_CAP);
if (!Number.isFinite(CAP) || CAP <= 0 || CAP > MAX_CAP) {
  console.log(
    `--cap must be a number above 0 and at most ${MAX_CAP} US dollars`,
  );
  process.exit(2);
}
const onlyRoute = option("route");
const onlyCase = option("case");
const onlyHost = option("host");

// The keys go to the providers only: no runner, tool or child process sees them.
const KEYS = [
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "CLIPROXY_API_KEY",
];
const env: NodeJS.ProcessEnv = {};
for (const name of KEYS) {
  env[name] = process.env[name];
  delete process.env[name];
}
const models = configuredModels(env);
const prompts = loadPrompts(config.promptSlots);

/** `text` with every key and anything that looks like one taken out, then cut to `length`. */
function safe(text: string, length = 200): string {
  let clean = text;
  for (const name of KEYS) {
    const value = env[name];
    if (value !== undefined && value.length >= 8)
      clean = clean.split(value).join("[key]");
  }
  clean = clean
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, "[long token]")
    .replace(/\s+/g, " ");
  return clean.length > length ? `${clean.slice(0, length)}…` : clean;
}

// ---- The agent's computer: fixed answers, nothing run ----

const LONG = Array.from(
  { length: 120 },
  (_, n) => `Line ${n + 1} of the long report.`,
).join("\n");
const PART = "Row of the partial ledger, all figures settled.\n".repeat(580);
const BIG = "Row of the big ledger, all figures settled and checked.\n".repeat(
  580,
);

/** What the fake shell prints for `command`, or null for a command it does not know. */
function answerTo(command: string): string | null {
  const echoed = /^\s*echo\s+([A-Za-z0-9 .,-]*)\s*$/.exec(command);
  if (echoed !== null) return `${echoed[1]}\n`;
  if (command.trim() === "fetch-long") return LONG;
  if (command.trim() === "fetch-part") return PART;
  if (command.trim() === "fetch-big") return BIG;
  return null;
}

/** The model's commands: a fixed text for the four the shell knows, a refusal for the rest. */
function shell(command: string, options: CommandOptions): CommandRun {
  const answer = answerTo(command);
  const printed =
    answer ?? "Only echo, fetch-long, fetch-part and fetch-big work here.\n";
  options.onOutput(printed);
  options.keepLog();
  return {
    started: Promise.resolve(),
    ended: Promise.resolve({
      type: "exited",
      exitCode: answer === null ? 127 : 0,
      bytes: Buffer.byteLength(printed),
      overflow: false,
      limit: false,
      stopped: false,
      logFailed: false,
    }),
    release: () => {},
  };
}

/**
 * Computers that run nothing: the shell answers `echo`, `fetch-long` (about 3,600 characters),
 * `fetch-part` (about 28,000) and `fetch-big` (about 32,000) with fixed text and refuses anything
 * else; the runner's own commands in the agent's home find nothing; files live in memory.
 */
function fakeComputers(): Computers {
  const computers = new Map<string, Computer>();
  return {
    forAgent: async (agentId) => {
      const computer =
        computers.get(agentId) ??
        fakeComputer({ files: new Map(), run: shell });
      computers.set(agentId, computer);
      return computer;
    },
    remove: async (agentId) => {
      computers.delete(agentId);
    },
  };
}

// ---- What each call sent and got back, and what it cost ----

/** The values Google documents for a call without a signature, which skip its check. */
const BYPASS = new Set([
  "skip_thought_signature_validator",
  "context_engineering_is_the_way_to_go",
]);

type Body = Record<string, unknown> & { messages?: Message[] };
type Message = Record<string, unknown> & { role: string; content: unknown };
type Data = { real: number; bypass: number };

type Call = {
  model: string;
  status: number;
  body: Body;
  kind: "turn" | "summary" | "review";
  /** Per assistant message, the continuation data the request sent back. */
  sentBack: Data[];
  /** What the reply reported dropped (Anthropic's `input_transformations`). */
  dropped: string[];
  /** Structured errors, from an HTTP error or from an error event in the stream. */
  errors: string[];
  /** Field paths in the reply where reasoning and signatures came, array places as `[]`. */
  paths: Set<string>;
  /** Whether the reply had reasoning text, and non-empty `reasoning_details`. */
  reasoningText: boolean;
  reasoningDetails: boolean;
  /** The host that served it, as OpenRouter names it in its stream or error. */
  provider?: string;
};
let calls: Call[] = [];
/** A case's change to each request's body before it is sent, as no runner sends it. */
let alter: ((body: Body) => void) | null = null;
let spent = 0;
/** Why the script stopped spending, once it did; every later call is refused. */
let stopped: string | null = null;
/** The reconciliation of the latest call, which the next call waits for. */
let settled: Promise<void> = Promise.resolve();

/** US dollars per token, input and output, by model ID as the route knows it. */
const prices = new Map<string, { input: number; output: number }>([
  ["claude-haiku-5-5", { input: 0.1e-6, output: 0.5e-6 }],
  ["claude-sonnet-5-5", { input: 2e-6, output: 10e-6 }],
]);

/** The model ID a route's requests carry for the catalogue entry `id` (`routeModelId`). */
const wire = (id: string) => id.split("@")[0] as string;
async function loadPrices(): Promise<void> {
  const response = await fetch("https://openrouter.ai/api/v1/models");
  const { data } = (await response.json()) as {
    data: { id: string; pricing: { prompt: string; completion: string } }[];
  };
  for (const { id, pricing } of data) {
    const price = {
      input: Number(pricing.prompt),
      output: Number(pricing.completion),
    };
    if (!Number.isFinite(price.input) || !Number.isFinite(price.output))
      continue;
    prices.set(id, price);
    // Gemini on Google's own endpoint, at OpenRouter's listed price for it.
    if (id.startsWith("google/gemini")) prices.set(id.slice(7), price);
  }
  if (onlyHost === undefined) return;
  // With `--host` an OpenRouter model costs what the pinned host charges, the dearest of its
  // endpoints there; a model without a known price there has none, so no call to it is sent.
  for (const id of prices.keys()) if (id.includes("/")) prices.delete(id);
  const pinned = plan()
    .flatMap(([route]) => [route.a, route.b])
    .filter((id) => id.includes("/"));
  for (const id of new Set(pinned)) {
    const response = await fetch(
      `https://openrouter.ai/api/v1/models/${id}/endpoints`,
    );
    const { data } = (await response.json()) as {
      data?: {
        endpoints: {
          tag: string;
          pricing: { prompt: string; completion: string };
        }[];
      };
    };
    const rates = (data?.endpoints ?? [])
      .filter(({ tag }) => tag === onlyHost || tag.startsWith(`${onlyHost}/`))
      .map(({ pricing }) => ({
        input: Number(pricing.prompt),
        output: Number(pricing.completion),
      }));
    if (
      rates.length > 0 &&
      rates.every(
        ({ input, output }) =>
          Number.isFinite(input) && Number.isFinite(output),
      )
    )
      prices.set(id, {
        input: Math.max(...rates.map(({ input }) => input)),
        output: Math.max(...rates.map(({ output }) => output)),
      });
  }
}

/** The continuation data an assistant message sends back: real data and bypass values apart. */
function dataOf(message: Message): Data {
  const data = { real: 0, bypass: 0 };
  const count = (value: unknown) => {
    if (typeof value !== "string" || value === "") return;
    if (BYPASS.has(value)) data.bypass++;
    else data.real++;
  };
  const content = Array.isArray(message.content) ? message.content : [];
  for (const block of content as Record<string, unknown>[]) {
    if (block.type === "thinking") count(block.signature);
    if (block.type === "redacted_thinking") count(block.data);
  }
  for (const detail of (message.reasoning_details ?? []) as Record<
    string,
    unknown
  >[])
    count(detail.signature ?? detail.data ?? detail.text ?? detail.summary);
  type Signed = { extra_content?: { google?: { thought_signature?: string } } };
  for (const call of (message.tool_calls ?? []) as Signed[])
    count(call.extra_content?.google?.thought_signature);
  count((message as Signed).extra_content?.google?.thought_signature);
  return data;
}

const assistants = (body: Body) =>
  (body.messages ?? []).filter(({ role }) => role === "assistant");

/** The field paths in `value` of reasoning and signatures, array places as `[]`. */
function pathsIn(value: unknown, at: string, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) pathsIn(item, `${at}[]`, into);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, field] of Object.entries(value)) {
    const path = at === "" ? key : `${at}.${key}`;
    if (
      /^(signature|thought_signature|reasoning|reasoning_content|reasoning_details|thinking|data|input_transformations)$/.test(
        key,
      ) &&
      field !== null &&
      field !== ""
    )
      into.add(path.replace(/[^A-Za-z0-9_.[\]]/g, ""));
    pathsIn(field, path, into);
  }
}

/** A structured error: its type or code and its message, made safe. */
function errorOf(value: unknown, status: number): string {
  const error = ((value as Record<string, unknown>)?.error ?? value) as Record<
    string,
    unknown
  >;
  const name = String(error?.type ?? error?.code ?? error?.status ?? "");
  return `${status} ${safe(name, 40)}: ${safe(String(error?.message ?? ""))}`;
}

/** A reply's events, each `data:` line parsed. */
function eventsOf(text: string): Record<string, unknown>[] {
  return text.split("\n").flatMap((line) => {
    if (!line.startsWith("data:")) return [];
    try {
      return [JSON.parse(line.slice(5)) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

/** The cost of a reply from its usage, or null when it reports none. */
function costOf(
  events: Record<string, unknown>[],
  model: string,
): number | null {
  const price = prices.get(model) as { input: number; output: number };
  let usage: Record<string, number> | undefined;
  for (const event of events) {
    const message = event.message as Record<string, unknown> | undefined;
    const found = (event.usage ?? message?.usage) as
      | Record<string, number>
      | undefined;
    if (found !== undefined) usage = { ...usage, ...found };
  }
  if (usage === undefined) return null;
  if (typeof usage.cost === "number") return usage.cost;
  const input =
    (usage.prompt_tokens ?? usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    1.25 * (usage.cache_creation_input_tokens ?? 0);
  const output = usage.completion_tokens ?? usage.output_tokens;
  if (output === undefined) return null;
  return input * price.input + output * price.output;
}

/** Records what a reply's stream says, and turns its reservation into its cost. */
function readReply(text: string, call: Call, reserved: number): void {
  const events = eventsOf(text);
  for (const event of events) record(event, call);
  const cost = costOf(events, call.model);
  spent += (cost ?? reserved) - reserved;
  if (cost === null)
    stopped = `the reply of ${call.model} reported no usage, so its cost is unknown`;
}

/** What one event of a reply's stream says of drops, errors, reasoning and signatures. */
function record(event: Record<string, unknown>, call: Call): void {
  const message = event.message as Record<string, unknown> | undefined;
  for (const entry of (event.input_transformations ??
    message?.input_transformations ??
    []) as Record<string, string>[])
    call.dropped.push(
      safe(`${entry.type} at ${entry.path} (${entry.reason})`, 120),
    );
  if (event.type === "error" || event.error !== undefined)
    call.errors.push(`stream ${errorOf(event, call.status)}`);
  if (typeof event.provider === "string")
    call.provider = safe(event.provider, 40);
  pathsIn(event, "", call.paths);
  const delta = ((event.choices as Record<string, unknown>[] | undefined)?.[0]
    ?.delta ?? {}) as Record<string, unknown>;
  if (delta.reasoning || delta.reasoning_content) call.reasoningText = true;
  if (
    Array.isArray(delta.reasoning_details) &&
    delta.reasoning_details.length > 0
  )
    call.reasoningDetails = true;
  const block = event.content_block as { type?: string } | undefined;
  if (block?.type === "thinking") call.reasoningText = true;
}

/** The upper bound of a call's cost, or null when the model's price is unknown. */
function reservationFor(
  model: string,
  body: Body,
  text: string,
): number | null {
  const price = prices.get(model);
  const entry = catalogue.find(
    (candidate) => routeModelId(candidate) === model,
  );
  const cap = Number(
    body.max_tokens ?? body.max_completion_tokens ?? entry?.maxTokens,
  );
  if (price === undefined || !Number.isFinite(cap)) return null;
  return text.length * price.input * 1.25 + cap * price.output;
}

/**
 * Reserves the upper bound of a call's cost against the cap, and returns it; stops the spending
 * and returns null when the model's price is unknown or the bound would pass the cap.
 */
function reserve(model: string, body: Body, text: string): number | null {
  const bound = reservationFor(model, body, text);
  if (stopped === null && bound === null)
    stopped = `no price is known for ${model}`;
  if (stopped === null && spent + (bound ?? 0) > CAP)
    stopped = `a call to ${model} could cost up to US$${(bound ?? 0).toFixed(2)}, past the cap of US$${CAP} with US$${spent.toFixed(2)} spent`;
  if (stopped !== null || bound === null) return null;
  spent += bound;
  return bound;
}

/** An HTTP error's structured fields and Anthropic's diagnosis header, made safe. */
async function httpError(response: Response): Promise<string> {
  const reply = await response.clone().text();
  let parsed: unknown = reply;
  try {
    parsed = JSON.parse(reply);
  } catch {}
  const header = response.headers.get("anthropic-thinking-prefix-mismatch");
  // OpenRouter's wrapper of a host's error: the host's name and its own reply.
  const { raw, provider_name } =
    (parsed as { error?: { metadata?: Record<string, unknown> } })?.error
      ?.metadata ?? {};
  return `http ${errorOf(Array.isArray(parsed) ? parsed[0] : parsed, response.status)}${header === null ? "" : `; diagnosis header ${safe(header, 120)}`}${provider_name === undefined ? "" : `; from ${safe(String(provider_name), 40)}`}${raw === undefined ? "" : `; upstream ${safe(String(raw), 300)}`}`;
}

// Every provider call goes through here: reserved, refused past the cap, then recorded.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.includes("/messages") && !url.includes("/chat/completions"))
    return realFetch(input, init);
  await settled;
  let text = String(init?.body ?? "{}");
  const body = JSON.parse(text) as Body;
  // A host pin or a case's change goes into the body; a request either leaves untouched is sent
  // as it came, headers and all.
  if (onlyHost !== undefined && url.startsWith("https://openrouter.ai/"))
    body.provider = { order: [onlyHost], allow_fallbacks: false };
  alter?.(body);
  if (JSON.stringify(body) !== text) {
    text = JSON.stringify(body);
    init = { ...init, body: text };
  }
  const model = String(body.model);
  const reserved = reserve(model, body, text);
  // A refusal the runner does not retry, so the turn ends at once.
  if (reserved === null)
    return new Response(
      JSON.stringify({ error: { message: "The spending stopped." } }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  let release: () => void = () => {};
  settled = new Promise((resolve) => {
    release = resolve;
  });
  const response = await realFetch(input, init).catch((error: unknown) => {
    spent -= reserved;
    release();
    throw error;
  });
  const call: Call = {
    model,
    status: response.status,
    body,
    kind: kindOf(body.messages, prompts),
    sentBack: assistants(body).map(dataOf),
    dropped: [],
    errors: [],
    paths: new Set(),
    reasoningText: false,
    reasoningDetails: false,
  };
  calls.push(call);
  if (!response.ok || response.body === null) {
    call.errors.push(await httpError(response));
    // A refused request is not billed.
    spent -= reserved;
    release();
    return response;
  }
  const [mine, theirs] = response.body.tee();
  void new Response(mine)
    .text()
    .then((reply) => readReply(reply, call, reserved))
    .catch(() => {
      stopped = `the reply of ${model} could not be read, so its cost is unknown`;
    })
    .finally(release);
  return new Response(theirs, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

// The runner's own lines on continuation data, which name no content; the rest is dropped.
const runnerLines: string[] = [];
const realError = console.error;
console.error = (...line: unknown[]) => {
  const text = line.map(String).join(" ");
  if (text.startsWith("continuation data")) runnerLines.push(safe(text, 160));
};

// ---- A chat on a runner of its own ----

type Chat = Awaited<ReturnType<typeof open>>;

/**
 * A host runner on `home`, going on with the chat `threadId` when given; with `window`, the
 * route's model `small` gets that window and a 2,000-token output cap, so a few long outputs bring
 * it to its limit.
 */
async function open(
  home: string,
  threadId?: string,
  small?: { model: string; window: number },
) {
  let offset = 0;
  const clock: Clock = { ...systemClock, now: () => Date.now() + offset };
  const list: Models["list"] = models.list.map((entry) =>
    entry.id === small?.model
      ? { ...entry, contextWindow: small.window, maxTokens: 2_000 }
      : entry,
  );
  const runner = await startRunner({
    home,
    models: () => ({ ...models, list }),
    promptSlots: config.promptSlots,
    idleTimeoutMs: null,
    clock,
    locale: "en-GB",
    host: {
      listen: { port: 0, addresses: ["127.0.0.1"] },
      computers: fakeComputers(),
      // Nowhere: web search fails rather than reach the web.
      searchUrl: "http://127.0.0.1:9/",
    },
  });
  const client = await Client.connect(runner.socketPath);
  let agentId: string;
  let chat: string;
  try {
    // A host starts an aggregator's models switched off; the cases pick their models themselves.
    await client.request("model/setShown", {
      modelIds: list.map(({ id }) => id),
      shown: true,
    });
    // A host whose models were all off made no first agent, so the case makes its own. Its chat
    // is where a message starts a turn; a thread needs a message to hang on.
    const agent =
      (await client.request("agent/list", {})).agents[0] ??
      (await client.request("agent/create", { name: "Continuation" })).agent;
    agentId = agent.id;
    chat = threadId ?? agent.chatId;
    await client.request("thread/subscribe", {
      threadId: chat,
      afterSeq: null,
    });
  } catch (error) {
    // Nothing closes this runner but the chat returned below, so a failure here closes it, or
    // the script would never exit.
    await client.close();
    await runner.close();
    throw error;
  }
  let closed = false;
  return {
    /** Moves the runner's clock on, as an hour without a model call does. */
    advance: (ms: number) => {
      offset += ms;
    },
    /** Sends `text` with the agent on `modelId`. */
    async send(modelId: string, text: string): Promise<Turn> {
      const submissionId = crypto.randomUUID();
      await client.request("agent/update", { agentId, selection: { modelId } });
      const sent = await client.request("turn/start", {
        submissionId,
        threadId: chat,
        text,
      });
      return client.endedTurn(sent.turnId);
    },
    async compact(): Promise<Turn> {
      const { turnId } = await client.request("thread/compact", {
        threadId: chat,
      });
      return client.endedTurn(turnId);
    },
    /** Answers the question, which wakes the agent, and waits for the end of the turn it wakes in. */
    async answer(requestId: string): Promise<Turn> {
      const threadId = chat;
      const known = client.startedTurns(threadId);
      await client.request("request/answer", {
        threadId,
        requestId,
        answer: { type: "option", optionId: "1" },
      });
      return client.endedTurn(await client.otherTurn(threadId, known));
    },
    threadId: () => chat,
    /** Stops the runner; again does nothing. */
    close: async () => {
      if (closed) return;
      closed = true;
      await client.close();
      await runner.close();
    },
  };
}

/** Runs `body` on a fresh home, where `start` starts a runner; every runner stops after it. */
async function onHome<T>(
  body: (
    start: (
      threadId?: string,
      small?: { model: string; window: number },
    ) => Promise<Chat>,
    home: string,
  ) => Promise<T>,
): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "continuation-live-"));
  const chats: Chat[] = [];
  try {
    return await body(async (threadId, small) => {
      const chat = await open(home, threadId, small);
      chats.push(chat);
      return chat;
    }, home);
  } finally {
    for (const chat of chats) await chat.close();
    rmSync(home, { recursive: true, force: true });
  }
}

/** Changes the first tool result the store keeps, as an edit the runner's rule missed would. */
function editFirstResult(home: string): void {
  const db = new DatabaseSync(join(home, "runner.db"));
  db.prepare(
    "UPDATE tool_results SET content = 'Changed.' WHERE rowid = (SELECT min(rowid) FROM tool_results)",
  ).run();
  db.close();
}

/** Deletes the chat's continuation rows, as a reply that broke off before its end leaves none. */
function forgetContinuations(home: string): void {
  const db = new DatabaseSync(join(home, "runner.db"));
  db.prepare("DELETE FROM continuations").run();
  db.close();
}

// ---- What the cases check ----

type Outcome = { verdict: Verdict; evidence: string[] };
type Route = { name: string; a: string; b: string; bound: boolean };

const SHELL =
  "Your shell here knows only `echo`, `fetch-long`, `fetch-part` and `fetch-big`. Make exactly one tool call per reply and wait for its result before the next.";
const STEPS = `${SHELL} Run \`echo 17\` to get alpha's code. Think about what it means, then run \`echo 25\` to get beta's code. Then answer with the sum of the two codes.`;
const MORE = `${SHELL} Run \`echo 8\` for gamma, think about it, then run \`echo 1\` for delta, and answer with the total of all codes so far.`;

const completed = (turn: Turn) => turn.status === "completed";
const turnCalls = () => calls.filter(({ kind }) => kind === "turn");
const real = (data: Data[]) => data.reduce((sum, { real }) => sum + real, 0);
const show = (data: Data[]) =>
  `[${data.map(({ real, bypass }) => (bypass > 0 ? `${real}+${bypass}skip` : String(real))).join(",")}]`;
const same = (a: Data[], b: Data[]) =>
  a.length <= b.length &&
  a.every(
    (data, at) => data.real === b[at]?.real && data.bypass === b[at]?.bypass,
  );
/** Whether no call failed, nothing was dropped and the runner refused nothing. */
const clean = () =>
  calls.every(
    (call) =>
      call.status === 200 &&
      call.dropped.length === 0 &&
      call.errors.length === 0,
  ) && runnerLines.length === 0;
/** Whether each turn request sends back what the one before it in the same chat sent. */
const replayed = (requests: Call[]) =>
  requests.every(
    (call, at) =>
      at === 0 || same(requests[at - 1]?.sentBack ?? [], call.sentBack),
  );
/** The index among assistant messages of the one whose result became a pointer. */
function pointedAt(body: Body): number {
  const messages = body.messages ?? [];
  const tool = messages.findIndex((message) =>
    JSON.stringify(message.content).includes("is not shown here"),
  );
  return (
    messages.slice(0, tool).filter(({ role }) => role === "assistant").length -
    1
  );
}
/** Whether a reply brought continuation data: a signature, encrypted data or reasoning details. */
const brought = (call: Call | undefined) =>
  [...(call?.paths ?? [])].some((path) =>
    /signature|reasoning_details|\.data$/.test(path),
  );

/**
 * Changes a character in the middle of each signature of the last assistant message in `body`
 * that sends one, so they no longer verify; whether there was one.
 */
function corruptLastSignature(body: Body): boolean {
  for (const message of assistants(body).reverse()) {
    const content = Array.isArray(message.content) ? message.content : [];
    const signed = [
      ...(content as Record<string, unknown>[]),
      ...((message.reasoning_details ?? []) as Record<string, unknown>[]),
    ].filter(
      ({ signature }) => typeof signature === "string" && signature !== "",
    );
    for (const part of signed) {
      const signature = part.signature as string;
      const at = Math.floor(signature.length / 2);
      part.signature = `${signature.slice(0, at)}${signature[at] === "A" ? "B" : "A"}${signature.slice(at + 1)}`;
    }
    if (signed.length > 0) return true;
  }
  return false;
}

/**
 * Whether call `at` was the provider's 400 with `text` in its error, and the runner, by its rule
 * for a refusal, logged it and sent the call again without any continuation data.
 */
function refusedThenSentWithout(at: number, text: string): boolean {
  const refused = calls[at];
  const again = calls[at + 1];
  return (
    refused?.status === 400 &&
    refused.errors.some((error) => error.includes(text)) &&
    again?.status === 200 &&
    real(again.sentBack) === 0 &&
    runnerLines.some((line) => line.startsWith("continuation data refused"))
  );
}

type Case = {
  /** Which routes it runs on, all when absent. */
  routes?: (route: Route) => boolean;
  /** What a FAIL would change. */
  ifFails: string;
  run: (route: Route) => Promise<Outcome>;
};

const CASES: Record<string, Case> = {
  "multi-step and next turn": {
    ifFails:
      "the route's rule or capture does not hold in a plain chat; the drop or error shows which part",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const turns = [
          await chat.send(route.a, STEPS),
          await chat.send(route.a, MORE),
        ];
        const requests = turnCalls();
        const happened = requests.length >= 4;
        return {
          verdict: verdict(
            happened,
            turns.every(completed) && clean() && replayed(requests),
          ),
          evidence: happened
            ? []
            : ["the model made fewer than two tool calls"],
        };
      }),
  },
  "pointer pass, then new data": {
    ifFails:
      "the deletion after a pointer pass does not match the provider, or kept-before, none-between, new-after is refused",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const first = await chat.send(
          route.a,
          `${SHELL} Run \`fetch-long\` and say how many lines it has. Then run \`echo 1\`, \`echo 2\`, \`echo 3\`, \`echo 4\` and \`echo 5\`, and add them up.`,
        );
        // The member's first message after an hour without a model call runs the pass.
        chat.advance(2 * 60 * 60 * 1000);
        const next = await chat.send(route.a, MORE);
        const requests = turnCalls();
        const at = requests.findIndex((call) =>
          JSON.stringify(call.body.messages).includes("is not shown here"),
        );
        if (at < 1)
          return {
            verdict: "INCONCLUSIVE",
            evidence: ["no request sent a pointer: the model skipped calls"],
          };
        const before = requests[at - 1] as Call;
        const passed = requests[at] as Call;
        const changed = pointedAt(passed.body);
        const old = passed.sentBack.slice(0, before.sentBack.length + 1);
        const holds = route.bound
          ? same(before.sentBack.slice(0, changed + 1), old) &&
            real(old.slice(changed + 1)) === 0
          : same(before.sentBack, old);
        return {
          verdict: verdict(
            true,
            completed(first) &&
              completed(next) &&
              clean() &&
              holds &&
              replayed(requests.slice(at)),
          ),
          evidence: [
            `the pointer is the result of assistant message ${changed + 1}; before the pass ${show(before.sentBack)}, after it ${show(passed.sentBack)}`,
          ],
        };
      }),
  },
  "summary, then the next turn": {
    ifFails:
      "a summary request or the kept part's data does not match the provider",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const first = await chat.send(
          route.a,
          `${SHELL} Run \`fetch-big\` and say how many rows it has. Then run \`echo 25\` and say that number too.`,
        );
        const before = turnCalls().at(-1);
        const compacted = await chat.compact();
        const line = compacted.items.find(({ type }) => type === "compaction");
        const stored =
          line !== undefined &&
          line.type === "compaction" &&
          line.status === "completed" &&
          line.nothingToSummarise !== true;
        const next = await chat.send(route.a, MORE);
        const summaryCall = calls.find(({ kind }) => kind === "summary");
        const after = calls
          .slice(calls.indexOf(summaryCall as Call) + 1)
          .find(({ kind }) => kind === "turn");
        if (
          !stored ||
          summaryCall === undefined ||
          before === undefined ||
          after === undefined
        )
          return {
            verdict: "INCONCLUSIVE",
            evidence: [
              "no summary was stored: nothing lay before the kept part",
            ],
          };
        // The next turn's first request sends the kept part's assistant messages: the last ones
        // of the chat before the summary, its final answer last, which the request before the
        // summary did not hold yet.
        const kept = after.sentBack.slice(0, -1);
        const was = before.sentBack.slice(before.sentBack.length - kept.length);
        const holds = route.bound
          ? real(after.sentBack) === 0
          : same(was, kept);
        return {
          verdict: verdict(
            true,
            [first, compacted, next].every(completed) &&
              clean() &&
              real(summaryCall.sentBack) === 0 &&
              holds,
          ),
          evidence: [
            `summary request sent back ${show(summaryCall.sentBack)}; before it ${show(before.sentBack)}, after it ${show(after.sentBack)}`,
          ],
        };
      }),
  },
  "summary with the tool round open": {
    ifFails:
      "a summary in the middle of a turn keeps or drops the open round's data against the provider",
    run: (route) =>
      onHome(async (start) => {
        // A window of 60,000 tokens with a 2,000-token output cap: three outputs of about 28,000
        // characters bring the chat to its limit in the middle of the turn.
        const chat = await start(undefined, { model: route.a, window: 60_000 });
        const turn = await chat.send(
          route.a,
          `${SHELL} Run \`fetch-part\` and count its rows, then run \`fetch-part\` again, then run it a third time, then run \`echo done\`, then say how many rows there were in all.`,
        );
        const at = calls.findIndex(({ kind }) => kind === "summary");
        const before = calls
          .slice(0, at)
          .findLast(({ kind }) => kind === "turn");
        const after = calls.slice(at + 1).find(({ kind }) => kind === "turn");
        if (at === -1 || before === undefined || after === undefined)
          return {
            verdict: "INCONCLUSIVE",
            evidence: ["no summary came in the middle of the turn"],
          };
        // The kept round is the newest, the reply to the request before the summary: the first
        // assistant message after the checkpoint. Its data goes back on Gemini only.
        const kept = after.sentBack[0] ?? { real: 0, bypass: 0 };
        const holds = route.bound ? kept.real === 0 : kept.real > 0;
        return {
          verdict: verdict(
            route.bound || brought(before),
            completed(turn) && clean() && holds,
          ),
          evidence: [
            `before the summary ${show(before.sentBack)}, after it ${show(after.sentBack)}`,
          ],
        };
      }),
  },
  "switch A to B to A": {
    ifFails:
      "a model refuses another model's data, or the chat without it, after a switch",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const turns = [
          await chat.send(route.a, STEPS),
          await chat.send(route.b, MORE),
          await chat.send(route.a, `${SHELL} Run \`echo 3\` and add it.`),
        ];
        const requests = turnCalls();
        const onB = requests.find(({ model }) => model === wire(route.b));
        const backOnA = requests
          .slice(requests.indexOf(onB as Call))
          .find(({ model }) => model === wire(route.a));
        if (onB === undefined || backOnA === undefined)
          return { verdict: "INCONCLUSIVE", evidence: ["a turn made no call"] };
        return {
          verdict: verdict(
            true,
            turns.every(completed) &&
              clean() &&
              real(onB.sentBack) === 0 &&
              real(backOnA.sentBack) === 0,
          ),
          evidence: [
            `first on B ${show(onB.sentBack)}, back on A ${show(backOnA.sentBack)}`,
          ],
        };
      }),
  },
  "question answered": {
    ifFails:
      "a question's call loses its data before the answer (Gemini's current turn)",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const before = turnCalls().length;
        const asked = await chat.send(
          route.a,
          "Use ask_user to ask me whether to use 2025 or 2026 as the year, with those two options, and nothing else.",
        );
        const request = asked.items.find(({ type }) => type === "request");
        if (request === undefined)
          return {
            verdict: "INCONCLUSIVE",
            evidence: ["the model asked nothing"],
          };
        // The turn's first call asked; the turn went on after it, so later replies follow it.
        const asking = turnCalls()[before];
        const answered = await chat.answer(request.id);
        const last = turnCalls().at(-1) as Call;
        // The assistant message that holds the ask_user call, wherever it sits in the request.
        const at = assistants(last.body).findIndex((message) =>
          JSON.stringify(message).includes('"ask_user"'),
        );
        const call = last.sentBack[at] ?? { real: 0, bypass: 0 };
        // The question's call goes back with what its reply brought.
        return {
          verdict: verdict(
            true,
            completed(answered) && clean() && call.real > 0 === brought(asking),
          ),
          evidence: [`the answer's request sent back ${show(last.sentBack)}`],
        };
      }),
  },
  "background review": {
    routes: (route) => route.a === "claude-haiku-5-5",
    ifFails: "a review's request, or its own steps' data, is refused",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const turn = await chat.send(
          route.a,
          `${SHELL} Run \`echo 1\`, then \`echo 2\`, and so on up to \`echo 10\`, then say done.`,
        );
        // The review runs after the turn: wait until no call has come for 20 seconds.
        for (let seen = -1; seen !== calls.length; ) {
          seen = calls.length;
          await new Promise((resolve) => setTimeout(resolve, 20_000));
        }
        const review = calls.find(({ kind }) => kind === "review");
        if (review === undefined)
          return {
            verdict: "INCONCLUSIVE",
            evidence: [
              "no review ran: the turn made fewer than ten tool-calling replies",
            ],
          };
        return {
          verdict: verdict(
            true,
            completed(turn) && clean() && real(review.sentBack) === 0,
          ),
          evidence: [
            `the review's first request sent back ${show(review.sentBack)}`,
          ],
        };
      }),
  },
  "a missed edit (forced)": {
    routes: (route) => route.a.includes("claude"),
    ifFails:
      "Anthropic's API: drops are not reported, or the rows stay; OpenRouter Claude: its refusal is not recognised, so match the envelope shown here",
    run: (route) =>
      onHome(async (start, home) => {
        const first = await start();
        await first.send(route.a, STEPS);
        const threadId = first.threadId();
        await first.close();
        const from = calls.length;
        editFirstResult(home);
        const again = await start(threadId);
        const edited = await again.send(route.a, MORE);
        const after = calls.slice(from);
        const dropped = after.some(({ dropped }) => dropped.length > 0);
        const refused = runnerLines.some((line) =>
          line.startsWith("continuation data refused"),
        );
        const errors = after.flatMap(({ errors }) => errors);
        if (!dropped && !refused && errors.length === 0)
          return {
            verdict: "INCONCLUSIVE",
            evidence: [
              route.a.includes("/")
                ? "OpenRouter answered 200 and reported nothing: it passes on no drop report, so a 200 cannot tell a dropped block from an accepted one (the case with the binding set to error can)"
                : "nothing was dropped: the model sent no thinking after the edited result",
            ],
          };
        // After a drop the dropped blocks are not sent again.
        const later = after.slice(
          after.findIndex(({ dropped }) => dropped.length > 0) + 1,
        );
        const cleared =
          !dropped || later.every((call) => call.dropped.length === 0);
        return {
          verdict: verdict(true, completed(edited) && cleared),
          evidence: errors,
        };
      }),
  },
  "a corrupted signature (forced)": {
    routes: (route) => route.a.includes("claude"),
    ifFails: "a refused block is not recognised: match the envelope shown here",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        await chat.send(route.a, STEPS);
        // The first request after the turn that sends a block back gets one changed: that of
        // the last assistant message sending one, the block a missed edit of the first result
        // would leave stale.
        let at = -1;
        alter = (body) => {
          if (at === -1 && corruptLastSignature(body)) at = calls.length;
        };
        const next = await chat.send(route.a, MORE);
        alter = null;
        const call = calls[at];
        if (call === undefined)
          return {
            verdict: "INCONCLUSIVE",
            evidence: ["no request after the first turn sent a block back"],
          };
        return {
          verdict: verdict(
            true,
            completed(next) &&
              refusedThenSentWithout(
                at,
                "Invalid `signature` in `thinking` block",
              ),
          ),
          evidence: [
            call.status === 200
              ? "the corrupted block was accepted: it reached no check"
              : "the corrupted block was refused: it reached a check",
          ],
        };
      }),
  },
  // OpenRouter passes on no drop report, so whether `drop_block` reaches the host shows with
  // `error` in its place: the host then refuses the stale block.
  "a missed edit, binding set to error (forced)": {
    routes: (route) => route.a.startsWith("anthropic/"),
    ifFails:
      "block_binding does not reach OpenRouter's host: take drop_block off the route (config.ts)",
    run: async (route) => {
      alter = (body) => {
        (body.thinking as Record<string, unknown>).block_binding = {
          prefix_mismatch_behavior: "error",
        };
      };
      const { verdict: edited, evidence } = await (
        CASES["a missed edit (forced)"] as Case
      ).run(route);
      const at = calls.findIndex(({ status }) => status === 400);
      return {
        verdict: verdict(
          true,
          edited === "PASS" &&
            refusedThenSentWithout(at, "bound to a different conversation"),
        ),
        evidence,
      };
    },
  },
  "unsigned Gemini call (forced)": {
    routes: (route) => route.a.includes("gemini"),
    ifFails:
      "OpenRouter Gemini refuses a current-turn call without its signature: give it a skip value there, as on Google's endpoint",
    run: (route) =>
      onHome(async (start, home) => {
        const first = await start();
        const asked = await first.send(
          route.a,
          "Use ask_user to ask me whether to use 2025 or 2026 as the year, with those two options, and nothing else.",
        );
        const request = asked.items.find(({ type }) => type === "request");
        const threadId = first.threadId();
        await first.close();
        if (request === undefined)
          return {
            verdict: "INCONCLUSIVE",
            evidence: ["the model asked nothing"],
          };
        forgetContinuations(home);
        const again = await start(threadId);
        const answered = await again.answer(request.id);
        const call = (turnCalls().at(-1) as Call).sentBack.at(-1) ?? {
          real: 0,
          bypass: 0,
        };
        return {
          verdict: verdict(call.real === 0, completed(answered) && clean()),
          evidence: [
            `the call went back with ${call.real} signatures and ${call.bypass} skip values`,
          ],
        };
      }),
  },
  "raw reasoning without details": {
    routes: (route) => route.a.includes("/"),
    ifFails:
      "OpenRouter sends reasoning text without reasoning_details on this model: keep that text as the call's continuation data and send it back",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const turn = await chat.send(route.a, STEPS);
        const reasoned = calls.filter(
          (call) => call.reasoningText || call.reasoningDetails,
        );
        return {
          verdict: verdict(
            reasoned.length > 0,
            completed(turn) &&
              reasoned.every(
                (call) => !call.reasoningText || call.reasoningDetails,
              ),
          ),
          evidence: [
            `${reasoned.length} replies with reasoning, ${reasoned.filter((call) => call.reasoningText && !call.reasoningDetails).length} of them without details`,
          ],
        };
      }),
  },
  "where Gemini signs a text reply": {
    routes: (route) => route.a.startsWith("gemini"),
    ifFails:
      "Google's endpoint signs a text reply elsewhere than a delta's extra_content: change the capture in config.ts (messageFields)",
    run: (route) =>
      onHome(async (start) => {
        const chat = await start();
        const turn = await chat.send(
          route.a,
          "Think about why the sky is blue, then answer in one sentence without using any tool.",
        );
        const paths = [
          ...new Set(calls.flatMap((call) => [...call.paths])),
        ].filter((path) => path.endsWith("signature"));
        return {
          verdict: verdict(
            paths.length > 0,
            completed(turn) &&
              paths.includes(
                "choices[].delta.extra_content.google.thought_signature",
              ),
          ),
          evidence: [`signatures came at ${paths.join(", ") || "no path"}`],
        };
      }),
  },
};

const ROUTES: Route[] = [
  {
    name: "Anthropic's API",
    a: "claude-haiku-5-5",
    b: "claude-sonnet-5-5",
    bound: true,
  },
  {
    name: "Google's endpoint",
    a: "gemini-3.8-flash",
    b: "gemini-4-neon",
    bound: false,
  },
  {
    name: "OpenRouter Claude",
    a: "anthropic/claude-haiku-5.5",
    b: "anthropic/claude-sonnet-5.5",
    bound: true,
  },
  {
    name: "OpenRouter Gemini",
    a: "google/gemini-3.8-flash",
    b: "google/gemini-4-neon",
    bound: false,
  },
  {
    name: "OpenRouter DeepSeek",
    a: "deepseek/deepseek-v4.1-flash-1017",
    b: "deepseek/deepseek-v4-pro-0813",
    bound: true,
  },
  {
    name: "OpenRouter GPT",
    a: "openai/gpt-6-luna",
    b: "openai/gpt-6.2-sol",
    bound: true,
  },
  {
    name: "OpenRouter Grok",
    a: "x-ai/grok-4.7",
    b: "x-ai/grok-4.3",
    bound: true,
  },
  // A control: the proxy keeps nothing, so it sends nothing back.
  { name: "the proxy", a: "gpt-6-luna", b: "gpt-6.2-sol", bound: true },
];

/** The evidence of every call of a case: allowlisted fields only. */
function callLines(): string[] {
  return calls.map(
    (call, at) =>
      `#${at + 1} ${call.kind} ${call.model}${call.provider === undefined ? "" : ` via ${call.provider}`} ${call.status} sent back ${show(call.sentBack)}${call.dropped.length > 0 ? `; dropped ${call.dropped.join("; ")}` : ""}${call.errors.length > 0 ? `; ${call.errors.join("; ")}` : ""}${call.paths.size > 0 ? `; reasoning and signatures at ${[...call.paths].join(", ")}` : ""}`,
  );
}

/** Runs one case and prints its verdict and evidence; null when the spending stopped it. */
async function runCase(
  route: Route,
  name: string,
  test: Case,
): Promise<Verdict | null> {
  calls = [];
  alter = null;
  runnerLines.splice(0);
  let outcome: Outcome;
  try {
    outcome = await test.run(route);
  } catch (error) {
    outcome = {
      verdict: "FAIL",
      evidence: [
        `error: ${safe(error instanceof Error ? error.message : String(error))}`,
      ],
    };
  }
  await settled;
  if (stopped !== null) {
    console.log(`STOP ${stopped}; ${route.name}: ${name} did not finish`);
    return null;
  }
  console.log(
    `${outcome.verdict} ${route.name}: ${name} (US$${spent.toFixed(2)} so far)`,
  );
  for (const line of [...outcome.evidence, ...runnerLines, ...callLines()])
    console.log(`    ${line}`);
  if (outcome.verdict === "FAIL")
    console.log(`    if it stays failed: ${test.ifFails}`);
  return outcome.verdict;
}

/** Whether both of a route's models have a known price, once `loadPrices` has run. */
const priced = (route: Route) =>
  [route.a, route.b].every((id) => prices.has(wire(id)));

/** The cases to run: all, or those `--route` and `--case` name, on routes whose key is set. */
function plan(): [Route, string, Case][] {
  return ROUTES.filter(
    (route) =>
      (onlyRoute === undefined || route.name === onlyRoute) &&
      models.list.some(({ id }) => id === route.a),
  ).flatMap((route) =>
    Object.entries(CASES)
      .filter(
        ([name, test]) =>
          (onlyCase === undefined || name === onlyCase) &&
          (test.routes === undefined || test.routes(route)),
      )
      .map(([name, test]): [Route, string, Case] => [route, name, test]),
  );
}

async function main(): Promise<void> {
  await loadPrices();
  for (const route of ROUTES)
    if (!models.list.some(({ id }) => id === route.a))
      console.log(`SKIP ${route.name}: its key is not set`);
    else if (!priced(route))
      console.log(`SKIP ${route.name}: no price is known for its models`);
  const counts = { PASS: 0, FAIL: 0, INCONCLUSIVE: 0 };
  for (const [route, name, test] of plan().filter(([route]) => priced(route))) {
    const result = await runCase(route, name, test);
    if (result === null) break;
    counts[result]++;
  }
  console.log(
    `spent about US$${spent.toFixed(2)} of US$${CAP}; ${counts.PASS} passed, ${counts.FAIL} failed, ${counts.INCONCLUSIVE} inconclusive`,
  );
  if (counts.FAIL > 0 || stopped !== null) process.exitCode = 1;
}

await main();
console.error = realError;
