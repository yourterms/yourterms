// Starts the runner, the agent host of the stack YOURTERMS_STACK names, as `just up` starts it: it
// listens on its socket and on TCP, on the port its first start saved in its home, and its agents'
// computers are that stack's containers. It runs in the foreground until Ctrl-C; started with
// --background, it stops after 60 seconds with no client attached and no turn running.
// SIGTERM and SIGINT stop its running turns, which keep their text and end as a lost process's do,
// so an update or Ctrl-C keeps the half-written reply and the model is not told that the member
// stopped it; the same signal again ends it at once. SIGUSR2 runs every routine not paused now, as
// its schedule would, for trying routines without waiting for their time.
import { writeFileSync } from "node:fs";
import { dockerComputers } from "./computer.ts";
import { config, configuredModels } from "./config.ts";
import { hostListen, hostPortPath, runnerHome } from "./paths.ts";
import { type HostOptions, startRunner } from "./runner.ts";

const background = process.argv.includes("--background");
const models = configuredModels(process.env);

try {
  const home = runnerHome();
  const stack = process.env.YOURTERMS_STACK;
  if (!stack)
    throw new Error(
      "YOURTERMS_STACK is not set: start the agent host with `just up` (apps/runner/README.md#the-stack)",
    );
  const host: HostOptions = {
    listen: hostListen(process.env, home),
    computers: dockerComputers({ stack }),
    searchUrl: config.searchUrl,
  };
  const runner = await startRunner({
    home,
    models,
    promptSlots: config.promptSlots,
    idleTimeoutMs: background ? 60_000 : null,
    host,
  });
  process.on("SIGUSR2", () => runner.routinesDueNow());
  let stoppedBy = "idle";
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      stoppedBy = signal;
      void runner.close();
    });
  console.log(`runner ${process.pid} listening on ${runner.socketPath}`);
  writeFileSync(hostPortPath(home), `${runner.port}\n`);
  console.log(
    `host listening on ${host.listen.addresses.map((address) => `${address}:${runner.port}`).join(", ")}`,
  );
  if (!models.ready)
    console.log(
      `no model can run: set at least one model key, ${Object.values(
        config.endpoints,
      )
        .map(({ apiKeyVariable }) => apiKeyVariable)
        .join(", ")}`,
    );
  await runner.closed;
  console.log(`runner ${process.pid} stopped: ${stoppedBy}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
