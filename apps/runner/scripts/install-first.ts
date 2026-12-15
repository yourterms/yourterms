// Loaded by `just up` before the host on each start: installs the dependencies when the lockfile
// differs from the one pnpm last installed (its copy in node_modules/.pnpm), so a host that
// `node --watch-path` restarts after a merge that added a dependency starts on it instead of
// failing with ERR_MODULE_NOT_FOUND (apps/runner/README.md, "The stack").
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const installed = "node_modules/.pnpm/lock.yaml";
// Without the variable watch mode gives the host: pnpm's own workers would inherit it and send
// their loaded files to pnpm as watch mode's children do, which pnpm reads as a broken reply.
const { WATCH_REPORT_DEPENDENCIES: _, ...env } = process.env;
if (
  !existsSync(installed) ||
  readFileSync("pnpm-lock.yaml", "utf8") !== readFileSync(installed, "utf8")
)
  execFileSync("pnpm", ["install", "--frozen-lockfile"], {
    stdio: "inherit",
    env,
  });
