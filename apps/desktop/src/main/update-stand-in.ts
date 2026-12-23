// A stand-in for GitHub's releases and for Electron's built-in updater, so the end-to-end flows can
// run the app's own update on Linux, where no release updates itself (apps/desktop/README.md#tests).
// A build that is not packaged, started with YOURTERMS_UPDATE_STAND_IN naming a folder, updates
// itself as an installed release does, from the feed its platform makes, with the version,
// release list and release keys that folder gives. A packaged app ignores it (main.ts), so an installed app only ever takes
// GitHub's releases, signed with release-key.json's keys.
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { Channel } from "@yourterms/protocol/release";
import type { BuiltIn } from "./updates.ts";

export type StandIn = {
  /** The version the app runs as: the folder's `version` file, which an update rewrites. */
  version: string;
  /** The release list's address, read as GitHub's is. */
  releases: string;
  /** The keys the releases' signed lists carry, by channel, `ssh-ed25519 …` lines. */
  keys: Record<Channel, string[]>;
  builtIn: BuiltIn;
};

/**
 * The stand-in that `env`'s YOURTERMS_UPDATE_STAND_IN names, or null when it names none or the app
 * is `packaged`, which never takes one. The folder holds a `version` file and `stand-in.json`, with
 * `releases`, `keys` and `reopen`, the command line that opens the app again once the update has
 * run. `quit` closes the app, as the built-in updater's restart does.
 */
export function updateStandIn(
  packaged: boolean,
  quit: () => void,
  env: NodeJS.ProcessEnv = process.env,
): StandIn | null {
  const folder = env.YOURTERMS_UPDATE_STAND_IN;
  if (packaged || !folder) return null;
  const { releases, keys, reopen } = JSON.parse(
    readFileSync(path.join(folder, "stand-in.json"), "utf8"),
  ) as { releases: string; keys: StandIn["keys"]; reopen: string[] };
  const version = readFileSync(path.join(folder, "version"), "utf8").trim();
  /** The package the stand-in took from the last feed, as Squirrel copies it into `packages`. */
  const taken = path.join(folder, "installed.sh");
  let ready = false;
  return {
    version,
    releases,
    keys,
    builtIn: {
      // The feed offers the checked update, a shell script here: on Windows and Linux a folder
      // holding it, on a Mac a JSON entry naming its address (mac-update.ts). The stand-in takes
      // it, as Squirrel does, before the feed goes. While the stand-in's folder holds `hold`, it
      // is not ready yet, as a built-in updater slow to unpack, so a flow can act meanwhile.
      prepare: async (url) => {
        while (existsSync(path.join(folder, "hold")))
          await new Promise((resolve) => setTimeout(resolve, 100));
        if (url.startsWith("http:")) {
          const entry = (await (await fetch(url)).json()) as { url: string };
          const zip = await fetch(entry.url);
          writeFileSync(taken, Buffer.from(await zip.arrayBuffer()));
        } else {
          const update = readdirSync(url).find((name) =>
            name.endsWith(".nupkg"),
          );
          if (!update) throw new Error("the feed holds no package");
          copyFileSync(path.join(url, update), taken);
        }
        ready = true;
      },
      // As the built-in updater's restart: a detached shell waits for this process to end, runs
      // the update, and opens the app again with `reopen`: the new version, or, when the script
      // failed, the one that was there.
      restart: () =>
        new Promise<void>((_, reject) => {
          if (!ready) return reject(new Error("no update is ready"));
          const script = [
            'while kill -0 "$YOURTERMS_PID" 2>/dev/null; do sleep 0.1; done',
            'sh "$YOURTERMS_UPDATE"',
            'exec "$@"',
          ].join("; ");
          spawn("sh", ["-c", script, "sh", ...reopen], {
            detached: true,
            stdio: "ignore",
            env: {
              ...process.env,
              YOURTERMS_PID: String(process.pid),
              YOURTERMS_UPDATE: taken,
            },
          }).unref();
          quit();
        }),
    },
  };
}
