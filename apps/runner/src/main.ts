// Starts the runner, the agent host of the stack YOURTERMS_STACK names, as `just up` starts it: it
// listens on its socket and on TCP, on the port its first start saved in its home, and its agents'
// computers are that stack's containers. It runs in the foreground until Ctrl-C; started with
// --background, it stops after 60 seconds with no client attached and no turn running.
// SIGTERM and SIGINT stop its running turns, which keep their text and end as a lost process's do,
// so Ctrl-C or a restart keeps the half-written reply and the model is not told that the member
// stopped it; the same signal again ends it at once. SIGQUIT, which the installed host's service
// stops it with, first drains: running work gets up to `DRAIN_MS` to finish, and what still runs
// then stops the same way. nginx too stops gracefully on SIGQUIT and at once on SIGTERM.
// SIGUSR2 runs each active agent's scheduled routines now, for trying routines.
import { writeFileSync } from "node:fs";
import { dockerComputers } from "./computer.ts";
import { config, configuredModels } from "./config.ts";
import { hostListen, hostPortPath, runnerHome, vaultKeyFile } from "./paths.ts";
import { type HostOptions, startRunner } from "./runner.ts";
import { agentSubnetBlock } from "./subnets.ts";

const background = process.argv.includes("--background");
/** How long a drain lets running work finish; the service's TimeoutStopSec leaves room for it. */
const DRAIN_MS = 60_000;

try {
  const home = runnerHome();
  const stack = process.env.YOURTERMS_STACK;
  if (!stack)
    throw new Error(
      "YOURTERMS_STACK is not set: start the agent host with `just up` (apps/runner/README.md#the-stack)",
    );
  const host: HostOptions = {
    listen: hostListen(process.env, home),
    computers: dockerComputers({
      stack,
      subnets: agentSubnetBlock(process.env),
    }),
    searchUrl: config.searchUrl,
  };
  const runner = await startRunner({
    home,
    models: (savedKey) => configuredModels(process.env, savedKey),
    promptSlots: config.promptSlots,
    idleTimeoutMs: background ? 60_000 : null,
    host,
    vaultKey: vaultKeyFile(process.env),
  });
  process.on("SIGUSR2", () => runner.routinesDueNow());
  let stoppedBy = "idle";
  for (const signal of ["SIGTERM", "SIGINT", "SIGQUIT"] as const)
    process.once(signal, () => {
      stoppedBy = signal;
      void runner.close(signal === "SIGQUIT" ? DRAIN_MS : 0);
    });
  console.log(`runner ${process.pid} listening on ${runner.socketPath}`);
  writeFileSync(hostPortPath(home), `${runner.port}\n`);
  console.log(
    `host listening on ${host.listen.addresses.map((address) => `${address}:${runner.port}`).join(", ")}`,
  );
  await runner.closed;
  console.log(`runner ${process.pid} stopped: ${stoppedBy}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
