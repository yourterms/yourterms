// A stand-in for GitHub's releases and for an installed release, so the end-to-end flows can run
// the app's own update on Linux, where no release updates itself (apps/desktop/README.md#tests).
// A build that is not packaged, started with YOURTERMS_UPDATE_STAND_IN naming a folder, updates
// itself as an installed release does on Windows, with the version, release list and release keys
// that folder gives. A packaged app ignores it (main.ts), so an installed app only ever takes
// GitHub's releases, signed with release-key.json's keys.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Channel } from "@yourterms/protocol/release";

export type StandIn = {
  /** The version the app runs as: the folder's `version` file, which an installer rewrites. */
  version: string;
  /** The release list's address, read as GitHub's is. */
  releases: string;
  /** The keys the releases' signed lists carry, by channel, `ssh-ed25519 …` lines. */
  keys: Record<Channel, string[]>;
  /** Starts the installer, as `runInstaller` in updates.ts does on Windows. */
  install: (installer: string, quit: () => void) => Promise<void>;
};

/**
 * The stand-in in `folder`: its `version` file and its `stand-in.json`, which holds `releases`,
 * `keys` and `reopen`, the command line that opens the app again once the installer has run.
 */
export function readStandIn(folder: string): StandIn {
  const { releases, keys, reopen } = JSON.parse(
    readFileSync(path.join(folder, "stand-in.json"), "utf8"),
  ) as { releases: string; keys: StandIn["keys"]; reopen: string[] };
  const version = readFileSync(path.join(folder, "version"), "utf8").trim();
  return {
    version,
    releases,
    keys,
    install: (installer, quit) => runStandIn(installer, reopen, quit),
  };
}

// As PowerShell does on Windows: a detached shell waits for this process to end, runs the
// installer, a shell script here, and opens the app again with `reopen`, whether the script
// succeeded or not. `quit` runs only once the shell has started; when it cannot start, this
// rejects and the app stays open.
function runStandIn(
  installer: string,
  reopen: string[],
  quit: () => void,
): Promise<void> {
  const script =
    'while kill -0 "$YOURTERMS_PID" 2>/dev/null; do sleep 0.1; done; sh "$YOURTERMS_INSTALLER"; exec "$@"';
  const shell = spawn("sh", ["-c", script, "sh", ...reopen], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      YOURTERMS_PID: String(process.pid),
      YOURTERMS_INSTALLER: installer,
    },
  });
  return new Promise((resolve, reject) => {
    shell.once("error", reject);
    shell.once("spawn", () => {
      shell.unref();
      resolve();
      quit();
    });
  });
}
