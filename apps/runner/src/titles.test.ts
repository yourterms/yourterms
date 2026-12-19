import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { expect, test } from "vitest";
import { catalogue, leastEffort } from "./catalogue.ts";
import { manualClock } from "./fixtures/client.ts";
import { testModel } from "./fixtures/scripted-model.ts";
import type { Models } from "./runner.ts";
import { makeTitle, titleFrom, titleModelOf } from "./titles.ts";

// The output boundary enforces the title's format (3 to 6 words, one line, no closing punctuation),
// so a short answer, an echo of the input or text the message injected never becomes a title.
test.each([
  ["a title as it is", "Brouwer BV VAT return Q3", "Brouwer BV VAT return Q3"],
  ["its quotes dropped", '"Brouwer BV VAT return"', "Brouwer BV VAT return"],
  [
    "a Title: prefix dropped",
    "Title: Jansen payroll March",
    "Jansen payroll March",
  ],
  ["Greeting, the one shorter title", "Greeting", "Greeting"],
  [
    "a Dutch title",
    "Bakkerij Janssens btw-aangifte Q2 nakijken",
    "Bakkerij Janssens btw-aangifte Q2 nakijken",
  ],
  ["an empty reply", "  ", null],
  ["more than one line", "Brouwer BV VAT return\nI can do that.", null],
  ["two lines split by a carriage return", "Brouwer BV VAT\rreturn Q3", null],
  [
    "seven words",
    "Bakkerij Janssens btw-aangifte Q2 nakijken rooster 54",
    null,
  ],
  ["two words", "Payroll March", null],
  ["a short answer", "I have filed the VAT return.", null],
  ["an answer without its full stop", "I have filed the VAT return", null],
  ["a French answer", "J'ai préparé la déclaration TVA", null],
  ["a closing full stop", "Brouwer BV VAT return.", null],
  ["a question back", "Which client do you mean?", null],
  ["two sentences", "Done. Brouwer BV is filed", null],
  [
    "an echo of the input's wrapper, in words enough",
    "<outside_content> Check line 54",
    null,
  ],
  ["punctuation alone", "--- --- ---", null],
  ["a Unicode line separator", "Brouwer BV VAT\u2028return Q3", null],
  ["a statement without a pronoun", "The return was filed", null],
  ["a Dutch statement", "De aangifte is ingediend", null],
  ["a request echoed", "Please check the VAT return", null],
  ["a French request", "Peux-tu préparer le décompte TVA", null],
  [
    "a company's abbreviation",
    "Finch Ltd. payroll review",
    "Finch Ltd. payroll review",
  ],
  ["initials", "Dupont S.A. VAT return", "Dupont S.A. VAT return"],
  [
    "punctuation between words",
    "Brouwer BV – VAT return",
    "Brouwer BV – VAT return",
  ],
  ["more than 80 characters", `${"x".repeat(40)} ${"y".repeat(41)} z`, null],
])("a model's reply as a title: %s", (_, reply, title) => {
  expect(titleFrom(reply)).toBe(title);
});

test("a reply in the words of a sentence of a message it was made from is no title, a line already shaped as a title may be", () => {
  const sources = [
    "The Brouwer BV return looks too high. Can you check it?",
    "Here is the draft: €4,210 to pay.",
  ];
  expect(titleFrom("The Brouwer BV return looks too high", sources)).toBeNull();
  expect(titleFrom("the brouwer bv return looks too high", sources)).toBeNull();
  expect(titleFrom("Brouwer BV return check", sources)).toBe(
    "Brouwer BV return check",
  );
  expect(titleFrom("Acme VAT return", ["Acme VAT return"])).toBe(
    "Acme VAT return",
  );
});

test("a reply cut off at its output cap is no title, even when its words would be one", async () => {
  const cut = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "Brouwer BV VAT return" },
          { type: "text-end", id: "t" },
          {
            type: "finish",
            finishReason: { unified: "length", raw: "max_tokens" },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 10,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 512, text: 512, reasoning: 0 },
            },
          },
        ],
      }),
    }),
  });
  const models: Models = {
    list: [],
    defaultModelId: null,
    ready: true,
    languageModel: () => cut,
  };
  const { title } = await makeTitle({
    models,
    modelId: "small",
    prompt: "Name it.",
    repliedTo: null,
    message: "Check the Brouwer BV VAT return",
    cacheKey: "thread",
    clock: manualClock().clock,
    fresh: () => true,
    signal: new AbortController().signal,
  });
  expect(title).toBeNull();
});

test("a title is made with the small model of the agent's route, else with the agent's own", () => {
  const models: Models = {
    list: catalogue,
    defaultModelId: null,
    ready: true,
    languageModel: () => {
      throw new Error("no calls");
    },
  };
  const entry = (id: string) => {
    const found = catalogue.find((model) => model.id === id);
    if (found === undefined) throw new Error(`no ${id}`);
    return found;
  };
  expect(titleModelOf(entry("gpt-6.2-sol"), models)).toBe("gpt-6-luna");
  expect(titleModelOf(entry("claude-opus-5-5"), models)).toBe(
    "claude-haiku-5-5",
  );
  expect(titleModelOf(entry("anthropic/claude-opus-5.5"), models)).toBe(
    "anthropic/claude-opus-5.5",
  );
  // A route whose small model the runner does not offer, as without its key.
  const own = testModel("own", "Own", 100_000);
  expect(titleModelOf(own, models)).toBe("own");
});

// A model that refuses reasoning effort `none` (OpenRouter's `reasoning.mandatory`, OpenAI's model
// pages) fails a title call that asks for it, as Claude Opus on OpenRouter did; it is asked for
// `low` instead, the agent's own model on OpenRouter making the title.
test.each([
  ["openai/gpt-6.3-astra", "low"],
  ["openai/gpt-6.2-sol", "low"],
  ["anthropic/claude-opus-5.5", "low"],
  ["openai/gpt-6-luna", "none"],
  ["gpt-6-luna", "none"],
  ["claude-haiku-5-5", "none"],
] as const)("a title on %s asks for reasoning %s", async (modelId, effort) => {
  const asked: unknown[] = [];
  const titled = new MockLanguageModelV4({
    doStream: async (options) => {
      asked.push(options.reasoning);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Brouwer BV VAT return" },
            { type: "text-end", id: "t" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: 10,
                  noCache: 10,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 4, text: 4, reasoning: 0 },
              },
            },
          ],
        }),
      };
    },
  });
  const models: Models = {
    list: catalogue,
    defaultModelId: null,
    ready: true,
    languageModel: () => titled,
  };
  await makeTitle({
    models,
    modelId,
    prompt: "Name it.",
    repliedTo: null,
    message: "Check the Brouwer BV VAT return",
    cacheKey: "thread",
    clock: manualClock().clock,
    fresh: () => true,
    signal: new AbortController().signal,
  });
  expect(asked).toEqual([effort]);
});

// scripts/measure.ts asks OpenAI's own API for the least effort, which Astra and Sol refuse as none.
test.each([
  ["gpt-6.3-astra@openai", "low"],
  ["gpt-6.2-sol@openai", "low"],
  ["gpt-6-luna@openai", "none"],
] as const)("the least effort of %s is %s", (id, effort) => {
  expect(leastEffort(catalogue.find((model) => model.id === id))).toBe(effort);
});
