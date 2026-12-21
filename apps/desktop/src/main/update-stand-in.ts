// A stand-in for GitHub's releases and for an installed release, so the end-to-end flows can run
// the app's own update on Linux, where no release updates itself (apps/desktop/README.md#tests).
// A build that is not packaged, started with YOURTERMS_UPDATE_STAND_IN naming a folder, updates
// itself as an installed release does on Windows, with the version, release list and release keys
// that folder gives. A packaged app ignores it (main.ts), so an installed app only ever takes
// GitHub's releases, signed with release-key.json's keys.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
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
  install: (installer: string) => Promise<() => void>;
};

/**
 * The stand-in that `env`'s YOURTERMS_UPDATE_STAND_IN names, or null when it names none or the app
 * is `packaged`, which never takes one. The folder holds a `version` file and `stand-in.json`, with
 * `releases`, `keys` and `reopen`, the command line that opens the app again once the installer
 * has run.
 */
export function updateStandIn(
  packaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
): StandIn | null {
  const folder = env.YOURTERMS_UPDATE_STAND_IN;
  if (packaged || !folder) return null;
  const { releases, keys, reopen } = JSON.parse(
    readFileSync(path.join(folder, "stand-in.json"), "utf8"),
  ) as { releases: string; keys: StandIn["keys"]; reopen: string[] };
  const version = readFileSync(path.join(folder, "version"), "utf8").trim();
  return {
    version,
    releases,
    keys,
    install: (installer) => runStandIn(installer, reopen, folder),
  };
}

// As the installer does on Windows: a detached shell takes over, saying so with a file beside the
// installer that this app waits for, then waits for this process to end, runs the installer, a
// shell script here, and opens the app again with `reopen`, the new version or, when the script
// failed, the one that was there. While the stand-in's folder holds `hold`, the shell waits before
// it takes over, as an installer slow to start does, so a flow can act meanwhile. It resolves with
// what stops it once it has taken over, and rejects when it ends first, so the app stays open.
function runStandIn(
  installer: string,
  reopen: string[],
  folder: string,
): Promise<() => void> {
  const taken = `${installer}.taken`;
  rmSync(taken, { force: true });
  const script = [
    'while [ -e "$YOURTERMS_HOLD" ]; do sleep 0.1; done',
    ': > "$YOURTERMS_TAKEN"',
    'while kill -0 "$YOURTERMS_PID" 2>/dev/null; do sleep 0.1; done',
    'sh "$YOURTERMS_INSTALLER"',
    'exec "$@"',
  ].join("; ");
  const shell = spawn("sh", ["-c", script, "sh", ...reopen], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      YOURTERMS_PID: String(process.pid),
      YOURTERMS_INSTALLER: installer,
      YOURTERMS_TAKEN: taken,
      YOURTERMS_HOLD: path.join(folder, "hold"),
    },
  });
  return new Promise((resolve, reject) => {
    const look = setInterval(() => {
      if (!existsSync(taken)) return;
      clearInterval(look);
      shell.removeAllListeners("exit");
      shell.unref();
      resolve(() => shell.kill());
    }, 100);
    const fail = (error: Error) => {
      clearInterval(look);
      reject(error);
    };
    shell.once("error", fail);
    shell.once("exit", () => fail(new Error("the stand-in ended first")));
  });
}
