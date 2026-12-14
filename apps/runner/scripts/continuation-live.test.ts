// The live continuation test spends real money under a cap, so a route whose price is unknown must
// not run: the proxy's models have no price, and pricing them at zero would let a metered proxy
// pass the cap unseen. A route pinned to an OpenRouter host runs at that host's published prices.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

// Before the script loads, fetch answers OpenRouter's catalogue with no models and every model's
// endpoints with one priced on `test-host`; a model request is written to stdout as `request
// <url> <model> <provider routing>` and refused, so the run is offline and no model call goes out.
const offline = `data:text/javascript,${encodeURIComponent(`
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === "https://openrouter.ai/api/v1/models")
    return new Response(JSON.stringify({ data: [] }));
  if (url.endsWith("/endpoints"))
    return new Response(JSON.stringify({ data: { endpoints: [
      { tag: "test-host", pricing: { prompt: "0.000002", completion: "0.00001" } },
    ] } }));
  const body = JSON.parse(init.body);
  process.stdout.write("request " + url + " " + body.model + " " + JSON.stringify(body.provider) + "\\n");
  return new Response(JSON.stringify({ error: { message: "offline" } }), { status: 400 });
};`)}`;

/**
 * The script's output and exit code, run offline with only the keys in `keys`. A run takes about a
 * second; one still going after 20 s is killed (spawnSync kills the child it started), and the test
 * fails at once with what the script printed, rather than hold its worker.
 */
function run(args: string[], keys: Record<string, string>) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      offline,
      join(import.meta.dirname, "continuation-live.ts"),
      ...args,
    ],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...keys },
      timeout: 20_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.error !== undefined)
    throw new Error(
      `continuation-live.ts (pid ${result.pid}) did not finish: ${result.error.message}\n${result.stdout}${result.stderr}`,
    );
  return { stdout: result.stdout, status: result.status };
}

test("the default run skips the proxy's unpriced route, spends nothing and passes", () => {
  const { stdout, status } = run([], { CLIPROXY_API_KEY: "test" });

  expect(stdout).toContain("SKIP the proxy: no price is known for its models");
  expect(stdout).toContain("spent about US$0.00 of US$10; 0 passed, 0 failed");
  expect(status).toBe(0);
});

const pinned = [
  "--route",
  "OpenRouter Claude",
  "--case",
  "multi-step and next turn",
  "--host",
  "test-host",
];

test("a route pinned to an OpenRouter host sends its requests to that host alone", () => {
  const { stdout } = run(pinned, { OPENROUTER_API_KEY: "test" });

  expect(stdout).toContain(
    'request https://openrouter.ai/api/v1/chat/completions anthropic/claude-haiku-5.5 {"order":["test-host"],"allow_fallbacks":false}',
  );
});

test("a route pinned to an OpenRouter host reserves at that host's prices", () => {
  const { stdout } = run([...pinned, "--cap", "0.05"], {
    OPENROUTER_API_KEY: "test",
  });

  // At a zero price the bound would fit any cap; at the host's price it passes US$0.05.
  expect(stdout).toMatch(
    /STOP a call to anthropic\/claude-haiku-5\.5 could cost up to US\$(?!0\.00)\d+\.\d\d, past the cap of US\$0\.05/,
  );
  expect(stdout).not.toContain("request ");
});
