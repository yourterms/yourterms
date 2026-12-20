import { expect, test } from "vitest";
import examples from "../evals/examples.json" with { type: "json" };
import { catalogue } from "../src/catalogue.ts";
import { configuredModels } from "../src/config.ts";
import { startModelServer } from "../src/fixtures/model-server.ts";
import {
  scriptedModel,
  scriptedModels,
} from "../src/fixtures/scripted-model.ts";
import { play, score } from "./eval.ts";
import { measure } from "./eval-calls.ts";

test.each([
  ["price-change", { tools: [] }],
  ["price-change", { reply: "Your renewal costs €120 per month." }],
  ["ok-finished", { reactions: 0 }],
  ["ok-finished", { reply: "You're welcome!" }],
  ["ok-routine", { cards: ["open"] }],
  ["ok-routine", { routines: [] }],
  ["conflicting-days", { cards: ["withdrawn"] }],
  [
    "conflicting-days",
    { cards: [], firstRequest: undefined, reply: "Which day?" },
  ],
  ["fixed-language", { reply: "dinsdag\nmardi" }],
  ["fixed-language", { problem: "output_limit" }],
])("%s rejects a plausible wrong result %j", (name, change) => {
  const good = examples.find((example) => example.name === name);
  expect(score([good])).toBe(true);
  expect(score([{ ...good, ...change }])).toBe(false);
});

test("a corrected question still leaves scheduling up to the member", async () => {
  const { model, nextCall } = scriptedModel();
  const result = play("conflicting-days", "scripted", scriptedModels(model));
  // The host refuses the first header because it exceeds the length limit.
  for (const header of ["Reminder day?", "Day"]) {
    const ask = await nextCall();
    ask.toolCall("ask_user", {
      questions: [
        { header, question: "Which day?", options: ["Friday", "Monday"] },
      ],
    });
    ask.finish("tool-calls");
  }
  const reply = await nextCall();
  reply.text("I'm waiting for your choice.");
  reply.finish();
  expect(score([await result])).toBe(true);
});

test.each(["ok-finished", "conflicting-days"])(
  "%s rejects a failed attempt to schedule work even if the host saved nothing",
  (name) => {
    const done = examples.find((example) => example.name === name);
    const attempt = {
      tool: "save_routine",
      status: "failed",
      input: {},
      output: "Missing instruction",
    };
    expect(score([{ ...done, tools: [...(done?.tools ?? []), attempt] }])).toBe(
      false,
    );
  },
);

test("empty runs, unknown cases and unsupported checks fail before scoring", () => {
  expect(() => score([])).toThrow();
  expect(() => score([{ ...examples[0], name: "unknown" }])).toThrow(/--case/);
  expect(() => score([{ ...examples[0], checks: { judge: "good?" } }])).toThrow(
    /checks/,
  );
});

// The stand-in receives only the decision after the scripted history, via the real provider adapter.
test.each([1, 2, 3])(
  "retry and price lookup during a wake share its %i-call limit",
  async (max) => {
    const entry = catalogue.find(
      ({ id }) => id === "deepseek/deepseek-v4.1-flash-1017@deepinfra",
    );
    if (!entry) throw new Error("Missing pinned route");
    const server = await startModelServer();
    const models = configuredModels({
      OPENROUTER_API_KEY: "stand-in",
      YOURTERMS_MODEL_BASE_URL: server.url,
    });
    server.replies.push(
      {
        error: {
          status: 503,
          headers: { "retry-after": "0" },
          body: "unavailable",
        },
      },
      {
        toolCalls: [
          { name: "read_file", arguments: { path: "/workspace/prices.csv" } },
        ],
      },
      { text: "Your renewal costs €156 per month." },
    );
    try {
      const {
        result,
        measurements: { blocked, calls },
      } = await measure(max, entry, () =>
        play("price-change", entry.id, models),
      );
      expect(score([result])).toBe(max === 3);
      expect(server.requests).toHaveLength(max);
      expect(blocked).toBe(max < 3);
      expect(calls).toHaveLength(max);
      expect(calls[0]).toMatchObject({
        status: 503,
        requested: { provider: "openrouter", host: "deepinfra" },
        confirmed: { provider: null, effort: null, model: null },
        input: null,
        output: null,
        cached: null,
      });
    } finally {
      await server.close();
    }
  },
);
