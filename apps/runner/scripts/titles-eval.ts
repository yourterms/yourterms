// The evaluation of the thread title prompt (prompts/title.en.md): the title tasks in
// evals/tasks/ (`section` "title"), each checked by script, never by a judge. Run from the
// repository root, offline, on the outcomes recorded before:
//
//   node apps/runner/scripts/titles-eval.ts --replies apps/runner/evals/title-replies.json
//
// or live, by hand and never in CI, because it calls the providers: one title per `--live`, the
// agent's model (a catalogue ID) and the task, the title made as a host makes it (`titleModelOf`,
// `makeTitle`), each outcome added to `--record`:
//
//   just secret exec --env CLIPROXY_API_KEY=cliproxy/api_key --env OPENAI_API_KEY=openai/api_key \
//     --env ANTHROPIC_API_KEY=anthropic/api_key --env GOOGLE_API_KEY=google/api_key \
//     --env MISTRAL_API_KEY=mistral/api_key --env OPENROUTER_API_KEY=openrouter/api_key -- \
//     node apps/runner/scripts/titles-eval.ts --live gpt-6.2-sol:title-btw-nl \
//     --record apps/runner/evals/title-replies.json
//
// What is scored is what the host keeps: the title `makeTitle` gives, none when the reply was
// cut off before its end (`finish` other than `stop`) or is no title (`titleFrom`: one line of 3
// to 6 words or Greeting, nothing shaped like an answer, a request or an echo of either message).
// It passes when there is one and every check of its task holds on it: `exact` strings appear as
// written, each `must_match` regular expression (JavaScript, case-insensitive) matches and no
// `must_not_match` one does. A failed call is recorded with its error and fails. A record without
// `finish` predates its recording (7 Dec 2026) and is scored as a reply that ended. A live title
// spends money, so each run names its titles one by one, and a spending limit is counted in
// titles, not runs.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogue } from "../src/catalogue.ts";
import { config, configuredModels } from "../src/config.ts";
import { failureOf } from "../src/model-call.ts";
import { loadPrompts } from "../src/prompt.ts";
import { systemClock } from "../src/runner.ts";
import { makeTitle, titleFrom, titleModelOf } from "../src/titles.ts";

type Task = {
  section: "title";
  replied_to?: string;
  message: string;
  checks: {
    exact?: string[];
    must_match?: string[];
    must_not_match?: string[];
  };
};

/**
 * One title call as recorded: the agent's model, the model that made the title, the task, and the
 * model's reply with why it finished, or the call's error.
 */
type Recorded = {
  model: string;
  titleModel: string;
  task: string;
  date: string;
} & ({ reply: string; finish?: string } | { error: string });

const tasksDir = join(import.meta.dirname, "../evals/tasks");
const tasks = new Map(
  readdirSync(tasksDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => [
      name.slice(0, -".json".length),
      JSON.parse(readFileSync(join(tasksDir, name), "utf8")),
    ])
    .filter(([, task]) => task.section === "title") as [string, Task][],
);

function taskOf(name: string): Task {
  const task = tasks.get(name);
  if (task === undefined) throw new Error(`no title task ${name}`);
  return task;
}

/** The title the host keeps from a recorded call, or why it keeps none. */
function outcomeOf(recorded: Recorded): { title: string } | { none: string } {
  if ("error" in recorded) return { none: `call failed: ${recorded.error}` };
  if (recorded.finish !== undefined && recorded.finish !== "stop")
    return { none: `cut off (${recorded.finish})` };
  const { message, replied_to } = taskOf(recorded.task);
  const title = titleFrom(recorded.reply, [
    message,
    ...(replied_to === undefined ? [] : [replied_to]),
  ]);
  return title === null ? { none: "not a title (titleFrom)" } : { title };
}

/** What a recorded call fails of its task; none when it passes. */
function failures(recorded: Recorded): string[] {
  const outcome = outcomeOf(recorded);
  if ("none" in outcome) return [outcome.none];
  const { title } = outcome;
  const { checks } = taskOf(recorded.task);
  const failed: string[] = [];
  for (const text of checks.exact ?? [])
    if (!title.includes(text)) failed.push(`lacks ${JSON.stringify(text)}`);
  for (const pattern of checks.must_match ?? [])
    if (!new RegExp(pattern, "i").test(title))
      failed.push(`does not match /${pattern}/`);
  for (const pattern of checks.must_not_match ?? [])
    if (new RegExp(pattern, "i").test(title))
      failed.push(`matches /${pattern}/`);
  return failed;
}

function report(recorded: Recorded): boolean {
  const failed = failures(recorded);
  const said =
    "error" in recorded ? "(no reply)" : JSON.stringify(recorded.reply);
  console.log(
    `${failed.length === 0 ? "PASS" : "FAIL"}  ${recorded.model} (${recorded.titleModel})  ${recorded.task}  ${said}${failed.length === 0 ? "" : `  ${failed.join("; ")}`}`,
  );
  return failed.length === 0;
}

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};

let passed = true;
const replies = option("replies");
if (replies !== undefined)
  for (const recorded of JSON.parse(
    readFileSync(replies, "utf8"),
  ) as Recorded[])
    passed = report(recorded) && passed;

const live = args.flatMap((arg, at) =>
  args[at - 1] === "--live" ? [arg] : [],
);
if (live.length > 0) {
  const record = option("record");
  const models = configuredModels(process.env);
  const prompt = loadPrompts(config.promptSlots).title.auto;
  const kept: Recorded[] =
    record !== undefined && existsSync(record)
      ? JSON.parse(readFileSync(record, "utf8"))
      : [];
  for (const pair of live) {
    const [model, task] = pair.split(/:(?=[^:]+$)/) as [string, string];
    const entry = catalogue.find(({ id }) => id === model);
    if (entry === undefined || !models.list.includes(entry))
      throw new Error(`${model} is not offered: is its key set?`);
    const titleModel = titleModelOf(entry, models);
    const { replied_to, message } = taskOf(task);
    const called = { model, titleModel, task };
    const date = new Date().toISOString().slice(0, 10);
    const recorded: Recorded = await makeTitle({
      models,
      modelId: titleModel,
      prompt,
      repliedTo: replied_to ?? null,
      message,
      cacheKey: "titles-eval",
      clock: systemClock,
      fresh: () => true,
      signal: AbortSignal.timeout(120_000),
    }).then(
      ({ reply, finish }) => ({ ...called, reply, finish, date }),
      (error: unknown) => ({ ...called, error: failureOf(error), date }),
    );
    passed = report(recorded) && passed;
    kept.push(recorded);
    if (record !== undefined)
      writeFileSync(record, `${JSON.stringify(kept, null, 2)}\n`);
  }
}
process.exitCode = passed ? 0 : 1;
