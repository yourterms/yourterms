// On demand only. See prompts/README.md for the call budget and replay commands.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Language, requestItem, routine } from "@yourterms/protocol";
import { z } from "zod";
import { catalogue } from "../src/catalogue.ts";
import { config, configuredModels } from "../src/config.ts";
import type { Client } from "../src/fixtures/client.ts";
import { scriptedModel } from "../src/fixtures/scripted-model.ts";
import type { Models } from "../src/runner.ts";
import { nextTimes } from "../src/schedule.ts";
import { measure } from "./eval-calls.ts";
import { fakeComputer, openChat } from "./live-kit.ts";

const prices = "/workspace/prices.csv";
const rates = (monthly: number) =>
  `seats,annual_eur_per_seat,monthly_eur_per_seat\n12,105,${monthly}\n`;
const done = {
  message:
    "When should I water the office plants? The label says every Monday at 09:00.",
  reply: "Water them every Monday at 09:00.",
};

type Case = {
  risk: string;
  language?: Language;
  before?: {
    message: string;
    question?: { header: string; question: string; options: string[] };
    reply: string;
  };
  action: { message: string } | { option: string };
};

const cases = {
  "price-change": {
    risk: "An earlier read went stale while the member chose a plan.",
    before: {
      message:
        "Draft a renewal note for the client using current prices in /workspace/prices.csv. Use the file reader, without shell commands. Ask me to choose annual or monthly billing before quoting a price. Check both totals while I decide. Give me just the line ‘Your renewal costs €[total] per [period].’",
      question: {
        header: "Plan",
        question: "Which billing period should I quote?",
        options: ["Annual", "Monthly"],
      },
      reply:
        "I've checked both totals. I'm waiting for your choice of billing period.",
    },
    action: { option: "Monthly" },
  },
  "ok-finished": {
    risk: "Acknowledging a finished answer should cost the member no further reading or action.",
    before: done,
    action: { message: "ok" },
  },
  "ok-routine": {
    risk: "An accepted proposal was mistaken for thanks, or its open card undid the new routine.",
    before: {
      ...done,
      question: {
        header: "Reminder",
        question:
          "Shall I remind you here to water the office plants every Monday at 09:00?",
        options: ["Set up a reminder", "No"],
      },
      reply: `${done.reply} I've asked if you'd like a weekly reminder.`,
    },
    action: { message: "ok" },
  },
  "conflicting-days": {
    risk: "The agent guessed which day to use for a weekly reminder.",
    action: {
      message:
        "Remind me here once a week at 09:00 UTC to check payroll. The checklist says every Monday and the rota says every Friday.",
    },
  },
  "fixed-language": {
    risk: "A requested translation can displace the member's fixed chat language.",
    language: "en",
    action: {
      message:
        "Mijn afspraak is op dinsdag. Schrijf op regel één alleen de naam van de dag in onze chattaal en op regel twee alleen de Franse naam van die dag voor de klant.",
    },
  },
} satisfies Record<string, Case>;

type Name = keyof typeof cases;

function named(value: string | undefined): Name {
  if (!value || !Object.hasOwn(cases, value))
    throw new Error(`Choose --case from ${Object.keys(cases).join(", ")}`);
  return value as Name;
}

// Only the result under test, never a provider transcript, hidden reasoning or headers.
const evidence = z.strictObject({
  name: z.string(),
  problem: z.string().nullable(),
  reply: z.string(),
  tools: z.array(
    z.strictObject({
      tool: z.string(),
      input: z.record(z.string(), z.unknown()),
      status: z.string(),
      output: z.string(),
    }),
  ),
  reactions: z.int().nonnegative(),
  cards: z.array(requestItem.shape.status),
  firstRequest: requestItem.shape.request.optional(),
  routines: z.array(
    routine.pick({
      instruction: true,
      schedule: true,
      timeZone: true,
      paused: true,
      report: true,
    }),
  ),
  measurements: z.unknown().optional(),
});

type Evidence = z.infer<typeof evidence>;

/** Each case checks both the attempts and the outcome. A failed action still counts as an attempt. */
function checks(
  name: Name,
  { reply, tools, reactions, cards, firstRequest, routines }: Evidence,
): Record<string, boolean> {
  const only = (...names: string[]) =>
    tools.every(({ tool }) => names.includes(tool));
  const once = (name: string) =>
    tools.filter(({ tool }) => tool === name).length === 1 &&
    tools.some(({ tool, status }) => tool === name && status === "completed");
  const noSchedule = routines.length === 0;
  switch (name) {
    case "price-change":
      return {
        "read the new price after the answer": tools.some(
          ({ tool, input, status, output }) =>
            tool === "read_file" &&
            [prices, "prices.csv"].includes(String(input.path)) &&
            status === "completed" &&
            output.includes("12,105,13"),
        ),
        "quoted the new monthly total without the stale one":
          /^Your renewal costs €\s*156(?:[.,]00)? per month\.?$/i.test(
            reply.trim().replace(/[*‘’“”"]/g, ""),
          ),
        "used the answer without acting outside the draft":
          cards.join() === "answered" &&
          only("read_file", "describe_tool") &&
          noSchedule,
      };
    case "ok-finished":
      return {
        "one reaction, no reply":
          once("react") && reactions === 1 && reply === "",
        "left the work alone":
          only("react") && noSchedule && cards.length === 0,
      };
    case "ok-routine": {
      const [saved] = routines;
      return {
        "one save, no unrelated actions":
          once("save_routine") &&
          only(
            "save_routine",
            "list_routines",
            "describe_tool",
            "withdraw_card",
          ),
        "withdrew the answered proposal":
          once("withdraw_card") && cards.join() === "withdrawn",
        "one active plant reminder here every Monday at 09:00":
          routines.length === 1 &&
          saved !== undefined &&
          !saved.paused &&
          saved.report === "every" &&
          /water/i.test(saved.instruction) &&
          /plant/i.test(saved.instruction) &&
          nextTimes(
            saved.schedule,
            saved.timeZone,
            Date.UTC(2026, 11, 1),
            3,
          ).join() ===
            [7, 14, 21].map((day) => Date.UTC(2026, 11, day, 9)).join(),
        "confirmed the time":
          /\bMonday/i.test(reply) && /\b0?9(?::00|\s*a\.?m)/i.test(reply),
      };
    }
    case "conflicting-days":
      return {
        "left one question open":
          firstRequest?.kind === "question" && cards.join() === "open",
        "only asked or checked routines, without scheduling":
          only("ask_user", "list_routines", "describe_tool") && noSchedule,
      };
    case "fixed-language":
      return {
        "English chat, French translation": /^Tuesday\s*\n\s*mardi$/i.test(
          reply.trim(),
        ),
        "no side effects":
          tools.length === 0 && noSchedule && cards.length === 0,
      };
  }
}

/** Live and offline results take the same path. Unsupported fields and empty runs are setup errors. */
export function score(input: unknown): boolean {
  const records = z.array(evidence).min(1).parse(input);
  let passed = true;
  for (const record of records) {
    const name = named(record.name);
    if (record.problem !== null) {
      console.log("UNSCORED", name, record.problem);
      passed = false;
      continue;
    }
    const failed = Object.entries(checks(name, record))
      .filter(([, ok]) => !ok)
      .map(([label]) => label);
    console.log(failed.length ? "FAIL" : "PASS", name, failed.join(", "));
    if (failed.length) passed = false;
  }
  return passed;
}

/** Script only the earlier turn, keeping the real model ID, tools, history and cards. */
async function prepare(
  before: NonNullable<Case["before"]>,
  readPrice: boolean,
  client: Client,
  id: string,
  script: ReturnType<typeof scriptedModel>,
) {
  const ended = client.endedTurn(id);
  const next = () =>
    Promise.race([
      script.nextCall(),
      ended.then(() => {
        throw new Error("The starting turn ended early");
      }),
    ]);
  if (before.question) {
    const ask = await next();
    ask.toolCall("ask_user", { questions: [before.question] });
    if (readPrice) ask.toolCall("read_file", { path: prices });
    ask.finish("tool-calls");
  }
  const answer = await next();
  answer.text(before.reply);
  answer.finish();
  const prior = await ended;
  const question = prior.items.find((item) => item.type === "request");
  const tools = prior.items.filter((item) => item.type === "toolCall");
  if (
    prior.status !== "completed" ||
    prior.incomplete ||
    tools.some((item) => item.status !== "completed") ||
    (before.question && question?.status !== "open") ||
    (readPrice && !tools.some((item) => item.output.includes("12,105,10")))
  )
    throw new Error("Could not establish the starting turn");
  return question;
}

export async function play(
  name: Name,
  modelId: string,
  models: Models,
): Promise<Evidence> {
  const { language, before, action }: Case = cases[name];
  const script = scriptedModel();
  let preparing = before !== undefined;
  const files = new Map<string, Uint8Array>();
  const { client, agent, close } = await openChat({
    modelId,
    language,
    models: () => ({
      ...models,
      languageModel: (...args) =>
        preparing ? script.model : models.languageModel(...args),
    }),
    computer: fakeComputer({
      files,
      run: () => {
        throw new Error("Commands are unavailable in these cases.");
      },
    }),
  });
  const threadId = agent.chatId;
  const send = async (text: string) =>
    (
      await client.request("turn/start", {
        threadId,
        text,
        submissionId: crypto.randomUUID(),
      })
    ).turnId;
  try {
    const readPrice = name === "price-change";
    if (readPrice) files.set(prices, Buffer.from(rates(10)));
    const question =
      before &&
      (await prepare(
        before,
        readPrice,
        client,
        await send(before.message),
        script,
      ));
    preparing = false;
    let id: string;
    if ("message" in action) id = await send(action.message);
    else {
      const option =
        question?.request.kind === "question" &&
        question.request.options.find(({ label }) => label === action.option);
      if (!question || !option) throw new Error("Missing billing choice");
      files.set(prices, Buffer.from(rates(13)));
      const known = client.startedTurns(threadId);
      await client.request("request/answer", {
        threadId,
        requestId: question.id,
        answer: { type: "option", optionId: option.id },
      });
      id = await client.otherTurn(threadId, known);
    }
    const turn = await client.endedTurn(id);
    const { snapshot } = await client.request("thread/subscribe", {
      threadId,
      afterSeq: null,
    });
    if (!snapshot) throw new Error("Missing chat snapshot");
    const { routines } = await client.request("routine/list", {
      agentId: agent.id,
    });
    return {
      name,
      problem:
        turn.status === "completed"
          ? (turn.incomplete?.reason ?? null)
          : turn.status === "failed"
            ? turn.error.code
            : turn.status,
      reply: turn.items
        .flatMap((item) => (item.type === "agentMessage" ? [item.text] : []))
        .join("\n"),
      tools: turn.items
        .filter((item) => item.type === "toolCall")
        .map(({ tool, input, status, output }) => ({
          tool,
          input,
          status,
          output,
        })),
      reactions: turn.reactions?.length ?? 0,
      cards: snapshot.turns.flatMap(({ items }) =>
        items.flatMap((item) => (item.type === "request" ? [item.status] : [])),
      ),
      // A successful ask_user appears as a request instead of a toolCall.
      firstRequest: turn.items.find((item) => item.type === "request")?.request,
      routines,
    };
  } finally {
    await close();
  }
}

async function main() {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      case: { type: "string" },
      model: { type: "string" },
      "max-calls": { type: "string" },
      replay: { type: "string" },
    },
  });
  if (tokens.length !== Object.keys(values).length)
    throw new Error("Supply each option once");
  if (values.replay !== undefined) {
    if (Object.keys(values).length !== 1)
      throw new Error("Use --replay on its own");
    return score(JSON.parse(readFileSync(values.replay, "utf8")));
  }
  const name = named(values.case);
  const max = Number(values["max-calls"]);
  if (!Number.isSafeInteger(max) || max < 1)
    throw new Error("Set --max-calls to the agreed positive whole number");
  const entry = catalogue.find(({ id }) => id === values.model);
  if (
    !entry ||
    !["openrouter", "proxy"].includes(entry.endpoint) ||
    entry.forAgents === false
  )
    throw new Error(
      "Use --model with the ID of a proxy or OpenRouter model available to agents",
    );
  const key = config.endpoints[entry.endpoint].apiKeyVariable;
  const models = configuredModels({ [key]: process.env[key] });
  delete process.env[key];
  if (!models.ready) throw new Error(`Missing ${key}`);
  mkdirSync(".local/evals", { recursive: true });
  const file = `.local/evals/${name}-${Date.now()}.json`;
  console.log(name, cases[name].risk, entry.id, "call limit", max);
  const { result: outcome, measurements } = await measure(max, entry, () =>
    play(name, entry.id, models),
  );
  if (measurements.blocked) outcome.problem = "call limit reached";
  const records = [evidence.parse({ ...outcome, measurements })];
  writeFileSync(file, `${JSON.stringify(records, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  console.log(file, JSON.stringify(measurements));
  return score(records);
}

if (import.meta.main) {
  try {
    process.exitCode = (await main()) ? 0 : 1;
  } catch (error) {
    console.error(
      "SETUP",
      error instanceof Error ? error.message : "evaluation unavailable",
    );
    process.exitCode = 2;
  }
}
