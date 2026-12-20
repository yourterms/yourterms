// The machine test's update (machine_test.py): the installed host's own updater, its update()
// as `sudo yourterms-host-update --yes` runs it, but offered a release from a folder instead of
// GitHub and checking it with a throwaway key instead of release-key.json's, which it puts in the
// key list the updater reads, as update.test.ts does. Nothing it changes is written to a file.
//
//   sudo /opt/yourterms/current/node/bin/node machine-update.ts <version> <folder> <public key>
//
// <folder> holds the release <version> as GitHub would serve it: the host's archive, SHA256SUMS
// and SHA256SUMS.sig, signed with the key whose public half is in the file <public key>. The host
// must be on the Latest channel. Exits as the command does: 0 once <version> runs, 1 once the
// version before runs again; 2 when the update stopped with an error.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const [version, folder, publicKey] = process.argv.slice(2);
if (!version || !folder || !publicKey) {
  console.error(
    "usage: machine-update.ts <version> <folder> <public key file>",
  );
  process.exit(2);
}
// The installed release's modules, those the update command loads, resolved as Node resolves
// them, so the key list here is the one its signature check reads.
const app = join(realpathSync("/opt/yourterms/current"), "app");
const load = (path: string, json = false) =>
  import(
    pathToFileURL(join(app, path)).href,
    json ? { with: { type: "json" } } : undefined
  );
const keys: Record<"latest" | "stable", string[]> = (
  await load("packages/protocol/src/release-key.json", true)
).default;
keys.latest = [readFileSync(publicKey, "utf8")];
keys.stable = [];
const updater: typeof import("../src/update.ts") = await load(
  "apps/runner/src/update.ts",
);

const tag = `v${version}`;
// The two addresses the updater asks GitHub at (RELEASES and RELEASES_API in update.ts).
const listed = "https://api.github.com/repos/yourterms/yourterms/releases";
const downloads = `https://github.com/yourterms/yourterms/releases/download/${tag}/`;
const host = {
  ...updater.INSTALLED,
  get: async (url: string) => {
    if (url === `${listed}?per_page=1`)
      return Buffer.from(JSON.stringify([{ tag_name: tag, body: "" }]));
    if (url.startsWith(downloads))
      return readFileSync(join(folder, basename(url)));
    throw new Error(`${url}: 404`);
  },
  // As the command's own host (main() in update.ts).
  stop: async () => {
    execFileSync("systemctl", ["stop", updater.SERVICE]);
  },
  state: () =>
    spawnSync("systemctl", ["is-active", updater.SERVICE], {
      encoding: "utf8",
    }).stdout.trim(),
  log: console.log,
};

try {
  const release = await updater.newerRelease(host);
  if (release === null)
    throw new Error(`${version} is not newer than the installed host`);
  process.exitCode = (await updater.update(host, release)) ? 0 : 1;
} catch (error) {
  console.error(`update: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 2;
}
