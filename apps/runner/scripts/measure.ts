// Measures the catalogue's numbers on the real routes, by hand and never in CI, because it sends
// requests to real models: the window a route enforces, and how the family's characters-per-token
// ratios compare with the provider's own counts. Run from the repository root with the endpoint's
// key:
//
//   just secret exec --env CLIPROXY_API_KEY=cliproxy/api_key -- \
//     node apps/runner/scripts/measure.ts calibrate gpt-6-luna
//   just secret exec --env OPENROUTER_API_KEY=openrouter/api_key -- \
//     node apps/runner/scripts/measure.ts window deepseek/deepseek-v4.1-flash-1017 \
//     --low 900000 --high 1100000
//   just secret exec --env ANTHROPIC_API_KEY=anthropic/api_key -- \
//     node apps/runner/scripts/measure.ts calibrate claude-haiku-5-5
//   just secret exec --env MISTRAL_API_KEY=mistral/api_key -- \
//     node apps/runner/scripts/measure.ts calibrate mistral-small-2603
//
// OpenAI's, Google's and Mistral's own APIs take OPENAI_API_KEY, GOOGLE_API_KEY and MISTRAL_API_KEY
// from `openai/api_key`, `google/api_key` and `mistral/api_key`.
//
// `calibrate <id>...` sends each sample in the folder `SAMPLES` names once as chat text and once
// as a tool's output, plus an image of 1024 and one of 4096 pixels square, each against a request without it, and prints the
// provider's count next to the catalogue's estimate. On Anthropic's endpoint it asks Anthropic's
// token-counting endpoint, which counts a request without running it and is free. On an
// OpenRouter model it then checks OpenRouter's character limit: dense text just under and just
// over 4 characters a token of the listed context length, which OpenRouter should take and refuse
// before any provider counts it. `window <id>` searches for the largest input the
// route accepts with the entry's output cap sent, between `--low` and `--high` tokens; Anthropic's
// windows are published, so it measures the OpenAI-compatible routes only. On OpenRouter both
// print the estimated cost first and refuse to run above `--max-usd` (default 1), and print the
// cost OpenRouter reports for every call; the other routes list no prices, so there they print
// the tokens only.
import { readdirSync, readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import {
  type CatalogueEntry,
  catalogue,
  leastEffort,
  routeModelId,
} from "../src/catalogue.ts";
import { endpointOf } from "../src/config.ts";
import { estimate, imageCap, tokensAt } from "../src/counting.ts";

const SAMPLES = "apps/runner/scripts/samples";

type Message = Record<string, unknown>;
type Usage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};
type Reply =
  | {
      ok: true;
      usage: Usage;
      finish: string | undefined;
      provider: string | undefined;
    }
  | { ok: false; status: number; message: string };

const args = process.argv.slice(2);
const [command, ...rest] = args;
const option = (name: string, fallback: number) => {
  const at = rest.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(rest[at + 1]);
};
const ids = rest.filter(
  (arg, i) => !arg.startsWith("--") && !rest[i - 1]?.startsWith("--"),
);
let spent = 0;

async function send(
  model: CatalogueEntry,
  messages: Message[],
  maxTokens: number,
): Promise<Reply> {
  const { baseURL, apiKey } = endpointOf(model.endpoint, process.env);
  if (apiKey === undefined)
    throw new Error(`no key for ${model.endpoint}: see the comment at the top`);
  if (model.endpoint === "anthropic") return counted(model, messages, apiKey);
  const response = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: routeModelId(model),
      messages,
      // OpenAI's own API takes the cap only as `max_completion_tokens`; the least reasoning keeps
      // a reply as short as the cap asks (config.ts).
      ...(model.endpoint === "openai"
        ? {
            max_completion_tokens: maxTokens,
            reasoning_effort: leastEffort(model),
          }
        : { max_tokens: maxTokens }),
      stream: false,
      // The entry's pinned host, as the runner sends it; else the cheapest provider first: the
      // same one for a sample and its base request, and the least spent on a window search.
      ...(model.endpoint === "openrouter" && {
        provider:
          model.host === undefined
            ? { sort: "price" }
            : { order: [model.host], allow_fallbacks: false },
      }),
    }),
  });
  const text = await response.text();
  if (!response.ok)
    return {
      ok: false,
      status: response.status,
      message: text.replace(/\s+/g, " ").slice(0, 400),
    };
  const body = JSON.parse(text) as {
    usage?: Usage;
    choices?: { finish_reason?: string }[];
    provider?: string;
  };
  const usage = body.usage ?? {};
  if (usage.cost !== undefined) spent += usage.cost;
  return {
    ok: true,
    usage,
    finish: body.choices?.[0]?.finish_reason,
    provider: body.provider,
  };
}

/**
 * Anthropic's count of the request, in Messages API form, from its token-counting endpoint. The
 * tool is declared in every request, because one that holds a tool call must declare it; it adds
 * the same to a sample's request and to its base request.
 */
async function counted(
  model: CatalogueEntry,
  messages: Message[],
  apiKey: string,
): Promise<Reply> {
  const { baseURL } = endpointOf(model.endpoint, process.env);
  const response = await fetch(`${baseURL}/messages/count_tokens`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: model.id,
      messages: messages.map(anthropicMessage),
      tools: [
        {
          name: "read_file",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
    }),
  });
  const text = await response.text();
  if (!response.ok)
    return {
      ok: false,
      status: response.status,
      message: text.replace(/\s+/g, " ").slice(0, 400),
    };
  const { input_tokens } = JSON.parse(text) as { input_tokens: number };
  return {
    ok: true,
    usage: { prompt_tokens: input_tokens },
    finish: undefined,
    provider: "anthropic",
  };
}

/** A message of this script's Chat Completions form in the Messages API's form. */
function anthropicMessage(message: Message): Message {
  if (message.role === "tool")
    return {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: message.tool_call_id,
          content: message.content,
        },
      ],
    };
  if (Array.isArray(message.tool_calls))
    return {
      role: "assistant",
      content: (
        message.tool_calls as {
          id: string;
          function: { name: string; arguments: string };
        }[]
      ).map((call) => ({
        type: "tool_use",
        id: call.id,
        name: call.function.name,
        input: JSON.parse(call.function.arguments),
      })),
    };
  if (Array.isArray(message.content))
    return {
      role: message.role,
      content: (message.content as Message[]).map((part) =>
        part.type === "image_url"
          ? {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: (part.image_url as { url: string }).url.split(",")[1],
              },
            }
          : part,
      ),
    };
  return message;
}

/** The input count of a request, failing loudly when the provider refused it or reported none. */
async function inputOf(model: CatalogueEntry, messages: Message[]) {
  const reply = await send(model, messages, 16);
  if (!reply.ok) throw new Error(`HTTP ${reply.status}: ${reply.message}`);
  if (reply.usage.prompt_tokens === undefined)
    throw new Error("the provider reported no input count");
  return reply;
}

/** The price of an OpenRouter model's input, in US dollars per token, from its public catalogue. */
async function inputPrice(model: CatalogueEntry): Promise<number> {
  if (model.endpoint !== "openrouter") return 0;
  const response = await fetch("https://openrouter.ai/api/v1/models");
  const { data } = (await response.json()) as {
    data: { id: string; pricing: { prompt: string } }[];
  };
  const entry = data.find(({ id }) => id === routeModelId(model));
  if (entry === undefined) throw new Error(`${model.id} is not on OpenRouter`);
  return Number(entry.pricing.prompt);
}

function guard(model: CatalogueEntry, tokens: number, price: number) {
  const usd = tokens * price;
  const limit = option("max-usd", 1);
  console.log(
    `${model.id}: about ${tokens.toLocaleString("en")} input tokens${model.endpoint === "openrouter" ? `, estimated US$${usd.toFixed(3)}` : ""}`,
  );
  if (usd > limit)
    throw new Error(`above --max-usd ${limit}; raise it to run this`);
}

const question = (extra = "") => ({
  role: "user",
  content: `Reply with OK only.${extra}`,
});
const toolTurn = (output: string): Message[] => [
  question(),
  {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "read_file", arguments: '{"path":"sample"}' },
      },
    ],
  },
  { role: "tool", tool_call_id: "call_1", content: output },
];

async function calibrate(model: CatalogueEntry) {
  const samples = readdirSync(SAMPLES)
    .sort()
    .map((name) => ({
      name,
      text: readFileSync(`${SAMPLES}/${name}`, "utf8"),
    }));
  const characters = samples.reduce((sum, { text }) => sum + text.length, 0);
  const gate = gateSizes(model);
  guard(
    model,
    2 * tokensAt(characters, 1.3) +
      2 * imageCap(model.image) +
      // The request just under the limit is the one a provider counts and charges.
      (gate === undefined ? 0 : tokensAt(gate.under, FILLER_PER_TOKEN)),
    await inputPrice(model),
  );
  const chatBase = await inputOf(model, [question()]);
  const toolBase = await inputOf(model, toolTurn("x"));
  if (model.endpoint !== "anthropic")
    console.log(
      `max_tokens 16 answered with ${chatBase.usage.completion_tokens} output tokens, finish ${chatBase.finish}, provider ${chatBase.provider}`,
    );
  console.log(
    "sample, characters, kind: provider tokens, characters per token, catalogue estimate ÷ provider count",
  );
  for (const { name, text } of samples) {
    const chat = await inputOf(model, [question(`\n\n${text}`)]);
    const tool = await inputOf(model, toolTurn(text));
    for (const [kind, reply, base, ratio] of [
      ["chat", chat, chatBase, model.ratios.chat],
      ["tool", tool, toolBase, model.ratios.tool],
    ] as const) {
      const counted =
        (reply.usage.prompt_tokens ?? 0) - (base.usage.prompt_tokens ?? 0);
      console.log(
        `${name}, ${text.length}, ${kind}: ${counted}, ${(text.length / counted).toFixed(2)}, ${(tokensAt(text.length, ratio) / counted).toFixed(2)}${reply.provider === chatBase.provider ? "" : `, provider ${reply.provider}`}`,
      );
    }
  }
  console.log(
    "image: provider tokens, catalogue estimate (the larger may be refused)",
  );
  for (const size of [1024, 4096]) {
    const png = patternPng(size);
    const reply = await send(
      model,
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Reply with OK only." },
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${png}` },
            },
          ],
        },
      ],
      16,
    );
    const counted = reply.ok
      ? `${(reply.usage.prompt_tokens ?? 0) - (chatBase.usage.prompt_tokens ?? 0)}`
      : `HTTP ${reply.status}: ${reply.message}`;
    const estimated = estimate(
      {
        instructions: [],
        messages: [{ role: "user", content: [{ type: "image", image: png }] }],
      },
      0,
      model,
      undefined,
    );
    console.log(`${size}×${size}: ${counted}, ${estimated}`);
  }
  await checkGate(model);
}

/**
 * Dense text's characters per token, measured on the filler below, so a request at OpenRouter's
 * limit stays well inside every provider's own window.
 */
const FILLER_PER_TOKEN = 4.75;

/**
 * The sizes, in characters, of the requests that check OpenRouter's character limit on `model`: 2%
 * under and 2% over 4 characters a token of its listed context length; undefined off OpenRouter.
 */
function gateSizes(model: CatalogueEntry) {
  if (model.characterLimit === undefined) return undefined;
  const listed = (model.characterLimit / 4 + model.maxTokens) * 4;
  return {
    listed,
    under: Math.floor(listed * 0.98),
    over: Math.ceil(listed * 1.02),
  };
}

/**
 * Checks the measured rule behind `characterTrigger` (src/counting.ts): OpenRouter takes dense
 * text just under 4 characters a token of the listed length and refuses it just over, with its own
 * "maximum context length" wording, before any provider counts it.
 */
async function checkGate(model: CatalogueEntry) {
  const gate = gateSizes(model);
  if (gate === undefined) return;
  const under = await send(model, [question(`\n\n${filler(gate.under)}`)], 16);
  const over = await send(model, [question(`\n\n${filler(gate.over)}`)], 16);
  const refusedByOpenRouter =
    !over.ok && /maximum context length/i.test(over.message);
  console.log(
    `OpenRouter's character limit, listed length × 4 = ${gate.listed} characters: ${gate.under} ${under.ok ? `accepted (${under.usage.prompt_tokens} provider tokens)` : `refused, HTTP ${under.status}: ${under.message}`}; ${gate.over} ${over.ok ? "accepted" : `refused, HTTP ${over.status}: ${over.message}`}`,
  );
  console.log(
    under.ok && refusedByOpenRouter
      ? "the rule holds"
      : "THE RULE DOES NOT HOLD: check characterTrigger in src/counting.ts and the catalogue",
  );
}

/** Text of English words from a fixed list, the same every run, of about `characters`. */
function filler(characters: number): string {
  const words =
    "the of and to in is that for it as was with be by on not he this are or his from at which but have an they you were her she there been one all we their has would when if more no out so said what up its about into than them can only other new some could time these two may then do first any my now such like our over man me even most made after also did many before must through back years where much your way well down should because each just those people how too little state good very make world still own see men work long get here between both life being under never day same another know while last might us great old year off come since against go came right used take three".split(
      " ",
    );
  let seed = 12345;
  const parts: string[] = [];
  let length = 0;
  while (length < characters) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const word = words[seed % words.length] as string;
    parts.push(word);
    length += word.length + 1;
  }
  return parts.join(" ");
}

async function window(model: CatalogueEntry) {
  if (model.endpoint === "anthropic")
    throw new Error(
      "Anthropic's windows are published; see the comment at the top",
    );
  let low = option("low", 100_000);
  let high = option("high", 1_100_000);
  let accepted: number | null = null;
  const price = await inputPrice(model);
  const base = await inputOf(model, [question()]);
  const probe = await inputOf(model, [question(`\n\n${filler(40_000)}`)]);
  const perCharacter =
    ((probe.usage.prompt_tokens ?? 0) - (base.usage.prompt_tokens ?? 0)) /
    40_000;
  console.log(
    `filler: ${perCharacter.toFixed(4)} tokens per character; output cap sent ${model.maxTokens}`,
  );
  // The search takes about log2((high − low) ÷ 2,000) probes, half of them accepted on average.
  guard(
    model,
    Math.ceil(Math.log2((high - low) / 2_000) / 2 + 1) * high,
    price,
  );
  while (high - low > Math.max(2_000, low * 0.002)) {
    const tokens = Math.round((low + high) / 2);
    const reply = await send(
      model,
      [question(`\n\n${filler(Math.round(tokens / perCharacter))}`)],
      model.maxTokens,
    );
    if (reply.ok) {
      const counted = reply.usage.prompt_tokens ?? 0;
      console.log(
        `${tokens}: accepted, provider counted ${counted} (${reply.provider})`,
      );
      low = tokens;
      accepted = Math.max(accepted ?? 0, counted);
    } else {
      console.log(`${tokens}: HTTP ${reply.status}: ${reply.message}`);
      // OpenRouter answers 404 when no provider of the model takes a request that long.
      if (![400, 404, 413].includes(reply.status))
        throw new Error("not a length refusal; stopping");
      high = tokens;
    }
  }
  console.log(
    accepted === null
      ? `nothing accepted above ${low}`
      : `largest input accepted: ${accepted} tokens as the provider counted it, refused from about ${high}; window = that + the output cap = ${accepted + model.maxTokens}`,
  );
}

function patternPng(size: number): string {
  // A grey pattern: routes count an image by its pixels, and a pattern keeps a large one small.
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(size + 1);
    for (let x = 1; x <= size; x++) row[x] = (x ^ y) & 0xff;
    rows.push(row);
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const run = { calibrate, window }[command as "calibrate" | "window"];
if (run === undefined || ids.length === 0) {
  console.error(
    "usage: measure.ts calibrate <id>... | window <id> [--low N] [--high N] [--max-usd N]",
  );
  process.exit(2);
}
for (const id of ids) {
  const model = catalogue.find((entry) => entry.id === id);
  if (model === undefined) throw new Error(`${id} is not in the catalogue`);
  await run(model);
}
if (spent > 0) console.log(`OpenRouter reported US$${spent.toFixed(4)} in all`);
