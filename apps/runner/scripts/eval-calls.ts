// Measure at the HTTP boundary so a retry, even before the first token, uses the same budget.
import type { CatalogueEntry } from "../src/catalogue.ts";
import { config } from "../src/config.ts";
import { loadPrompts } from "../src/prompt.ts";
import { kindOf, textOf } from "./live-kit.ts";

type Call = {
  kind: "turn" | "review" | "summary" | "title";
  requested: {
    provider: string;
    host: string | null;
    model: string;
    effort: string | null;
  };
  confirmed: {
    provider: string | null;
    model: string | null;
    effort: string | null;
  };
  status: number | null;
  ms: number;
  input: number | null;
  cached: number | null;
  output: number | null;
  error: string | null;
};

/** Keep only reported fields. A proxy or aggregator need not identify the upstream host. */
function record(call: Call, text: string) {
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:") || line.slice(5).trim() === "[DONE]")
      continue;
    const event = JSON.parse(line.slice(5));
    if (event.error) call.error = "provider stream error";
    if (typeof event.provider === "string")
      call.confirmed.provider = event.provider;
    if (typeof event.model === "string") call.confirmed.model = event.model;
    if (typeof event.reasoning_effort === "string")
      call.confirmed.effort = event.reasoning_effort;
    const number = (value: unknown) =>
      typeof value === "number" ? value : null;
    call.input = number(event.usage?.prompt_tokens) ?? call.input;
    call.output = number(event.usage?.completion_tokens) ?? call.output;
    call.cached =
      number(event.usage?.prompt_tokens_details?.cached_tokens) ?? call.cached;
  }
}

export async function measure<T>(
  max: number,
  entry: CatalogueEntry,
  run: () => Promise<T>,
) {
  const started = Date.now();
  const calls: Call[] = [];
  const pending: Promise<void>[] = [];
  let blocked = false;
  const prompts = loadPrompts(config.promptSlots);
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/chat/completions")) throw new Error("Offline tool");
    if (calls.length >= max) {
      blocked = true;
      return Response.json(
        { error: { message: "Call limit reached" } },
        { status: 400 },
      );
    }
    const start = Date.now();
    const body = JSON.parse(String(init?.body));
    const first = textOf(body.messages[0]);
    const call: Call = {
      kind: Object.values(prompts.title).some((title) => first === title)
        ? "title"
        : kindOf(body.messages, prompts),
      requested: {
        provider: entry.endpoint,
        host: body.provider?.order?.[0] ?? null,
        model: body.model,
        effort: body.reasoning_effort ?? null,
      },
      confirmed: { provider: null, model: null, effort: null },
      ms: 0,
      status: null,
      input: null,
      cached: null,
      output: null,
      error: null,
    };
    calls.push(call);
    const response = await original(input, init).catch((error: unknown) => {
      call.ms = Date.now() - start;
      call.error = "transport error";
      throw error;
    });
    call.status = response.status;
    if (response.ok) {
      pending.push(
        response
          .clone()
          .text()
          .then((text) => record(call, text))
          .catch(() => {
            call.error = "unreadable stream";
          })
          .finally(() => {
            call.ms = Date.now() - start;
          }),
      );
    } else {
      call.error = `HTTP ${response.status}`;
      call.ms = Date.now() - start;
    }
    return response;
  };
  try {
    const result = await run();
    await Promise.all(pending);
    if (!calls.length) throw new Error("No model call recorded");
    return {
      result,
      measurements: { started, ms: Date.now() - started, max, blocked, calls },
    };
  } finally {
    globalThis.fetch = original;
  }
}
