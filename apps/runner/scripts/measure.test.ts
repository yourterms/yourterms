// measure.ts sends real requests, so its first request is caught before it leaves: on OpenAI's own
// API, GPT-6.3 Astra and GPT-6.2 Sol refuse reasoning effort `none`, which the script once sent
// them, failing both commands before they measured anything.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

// Before the script loads, fetch writes a model request to stdout as `request <model>
// <reasoning_effort>` and ends the run, so no model call goes out.
const offline = `data:text/javascript,${encodeURIComponent(`
globalThis.fetch = async (input, init) => {
  const body = JSON.parse(init.body);
  process.stdout.write("request " + body.model + " " + body.reasoning_effort + "\\n");
  process.exit(0);
};`)}`;

/**
 * What the script printed, run offline with a placeholder OpenAI key. One still going after 20 s
 * is killed, and the test fails with what it printed.
 */
function firstRequest(command: string, model: string): string {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      offline,
      join(import.meta.dirname, "measure.ts"),
      command,
      model,
    ],
    {
      encoding: "utf8",
      // The repository root, where the script finds its samples.
      cwd: join(import.meta.dirname, "../../.."),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OPENAI_API_KEY: "test",
      },
      timeout: 20_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.error !== undefined)
    throw new Error(
      `measure.ts (pid ${result.pid}) did not finish: ${result.error.message}\n${result.stdout}${result.stderr}`,
    );
  return result.stdout;
}

test.each([
  ["calibrate", "gpt-6.3-astra@openai", "request gpt-6.3-astra low"],
  ["window", "gpt-6.3-astra@openai", "request gpt-6.3-astra low"],
  ["calibrate", "gpt-6.2-sol@openai", "request gpt-6.2-sol low"],
  ["window", "gpt-6.2-sol@openai", "request gpt-6.2-sol low"],
  ["calibrate", "gpt-6-luna@openai", "request gpt-6-luna none"],
  ["window", "gpt-6-luna@openai", "request gpt-6-luna none"],
])(
  "%s on %s asks OpenAI's own API for the least effort the model takes",
  (command, model, request) => {
    expect(firstRequest(command, model)).toContain(request);
  },
);
