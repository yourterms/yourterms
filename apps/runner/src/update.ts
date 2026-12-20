#!/opt/yourterms/current/node/bin/node
// Updates an installed agent host to the newest release of its channel, with the owner's consent
// (docs/install.md#updating-the-agent-host). As root:
//
//   sudo yourterms-host-update           says what is new, asks, then updates
//   sudo yourterms-host-update --check   only says whether a newer release exists
//   sudo yourterms-host-update --yes     updates without asking, as the nightly timer does
//
// An update takes the steps docs/releasing.md#the-host lists: it checks the download against the
// signed list, stops the host, which drains first (main.ts), backs up the host's data, runs the new
// release's installer, which puts it in place and waits for it to answer, and when that fails puts
// the data back and runs the previous version's installer. One update runs at a time.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { readSignedSums } from "@yourterms/protocol/release";

const RELEASES = "https://github.com/yourterms/yourterms/releases";
const RELEASES_API =
  "https://api.github.com/repos/yourterms/yourterms/releases";

/** A release GitHub offers, with its notes (`body`), which may carry its Stable signature. */
export type Release = { version: string; tag: string; notes: string };

export type Host = {
  /** Each version's folder, and `current`, the link to the one the service runs. */
  versions: string;
  /** The host's data, which an update backs up and, when it fails, puts back. */
  data: string;
  /** Where an update keeps its backup, apart from the data, which the service alone can write. */
  backups: string;
  /** Names the channel, `latest` or `stable`; Stable, the default, when it is missing. */
  channelFile: string;
  /** The update lock's file: one update runs at a time. */
  lockFile: string;
  /** The body of a GET of `url`; throws unless the answer is 200. */
  get: (url: string) => Promise<Buffer>;
  /** Stops the host's service, which drains first; settles once it has stopped. */
  stop: () => Promise<void>;
  /** What systemd reports of the host's service, such as `active` or `failed`. */
  state: () => string;
  log: (line: string) => void;
};

/**
 * The host's service and where it is, as the installer (release/install.py, `SERVICE` and
 * `Machine`) puts them, which owns them; a test holds the two to the same values. The backups, the
 * channel and the update lock are the update's own.
 */
export const SERVICE = "yourterms-host.service";
export const INSTALLED = {
  versions: "/opt/yourterms",
  data: "/var/lib/yourterms",
  backups: "/var/lib/yourterms-backups",
  channelFile: "/etc/yourterms/channel",
  lockFile: "/run/lock/yourterms-update",
};

export const installedVersion = (host: Host) =>
  readFileSync(join(host.versions, "current/VERSION"), "utf8").trim();

export function channelOf(host: Host): "latest" | "stable" {
  const channel = existsSync(host.channelFile)
    ? readFileSync(host.channelFile, "utf8").trim()
    : "stable";
  if (channel !== "latest" && channel !== "stable")
    throw new Error(
      `${host.channelFile} says ${JSON.stringify(channel)}; write latest or stable`,
    );
  return channel;
}

/** The newest release on the host's channel when it is newer than the installed one, else null. */
export async function newerRelease(host: Host): Promise<Release | null> {
  // The one release the channel offers, as docs/releasing.md#the-signed-list says: on Stable the
  // one GitHub marks latest, on Latest the newest published, pre-releases too (GitHub lists the
  // newest first). An older one never comes back as an update, since GitHub's flags are unsigned.
  const stable = channelOf(host) === "stable";
  const body = JSON.parse(
    (
      await host.get(
        stable ? `${RELEASES_API}/latest` : `${RELEASES_API}?per_page=1`,
      )
    ).toString(),
  );
  const offered: { tag_name: string; body: string | null } | undefined = stable
    ? body
    : body[0];
  const version = /^v(\d{4}\.\d{1,2}\.\d{1,4})$/.exec(
    offered?.tag_name ?? "",
  )?.[1];
  if (
    offered === undefined ||
    version === undefined ||
    !newer(version, installedVersion(host))
  )
    return null;
  return { version, tag: offered.tag_name, notes: offered.body ?? "" };
}

/** Whether calendar version `a` (`YYYY.M.N`) comes after `b`. */
function newer(a: string, b: string): boolean {
  // Each part padded to four digits, so that they compare as text in their numbers' order.
  const key = (version: string) =>
    version
      .split(".")
      .map((part) => part.padStart(4, "0"))
      .join(".");
  return key(a) > key(b);
}

/**
 * Puts `release` in place of the installed version, unless the host already runs it or a newer
 * one, such as after the timer's update; returns true once it runs, and false once the version
 * before runs again on the data as it was. Throws when another update runs; before it changes
 * anything when the download fails its check or the disk lacks room for the backup; and when the
 * backup fails, or going back fails, saying what systemd reports of the host and where the data is.
 */
export async function update(host: Host, release: Release): Promise<boolean> {
  const unlock = await lock(host.lockFile);
  const unpacked = mkdtempSync(join(tmpdir(), "yourterms-update-"));
  try {
    const was = installedVersion(host);
    if (!newer(release.version, was)) {
      host.log(`update: the host already runs ${was}`);
      return true;
    }
    const folder = await download(host, release, unpacked);
    roomForBackup(host);
    const previous = join(host.versions, was);
    host.log(
      `update: stopping the host ${was}; running work has up to a minute to finish`,
    );
    await host.stop();
    const backup = backUp(host, was, previous);
    if (installer(folder)) {
      keepOnly(host.versions, ["current", was, release.version]);
      host.log(`update: the host runs ${release.version}`);
      return true;
    }
    host.log(
      `update: ${release.version} did not start; going back to ${was} and the data as it was`,
    );
    await host.stop();
    // Renamed, not copied, so going back needs no room and cannot stop halfway.
    const failed = `${host.data}.failed`;
    rmSync(failed, { recursive: true, force: true });
    renameSync(host.data, failed);
    renameSync(backup, host.data);
    if (!installer(previous))
      throw new Error(
        `${was} did not start again either; systemd reports the host as ${host.state()}. The data as it was before the update is in ${host.data}, the data ${release.version} left in ${failed}`,
      );
    rmSync(failed, { recursive: true, force: true });
    keepOnly(host.versions, ["current", was]);
    host.log(`update: the host runs ${was} again, on the data as it was`);
    return false;
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
    unlock();
  }
}

/**
 * Downloads the release's archive into `into` and unpacks it there once the signed list vouches for
 * it, in the order docs/releasing.md#the-signed-list gives; returns the release's folder.
 */
async function download(
  host: Host,
  release: Release,
  into: string,
): Promise<string> {
  const name = `yourterms-host-${release.version}-linux-x64`;
  const base = `${RELEASES}/download/${release.tag}`;
  // Checked for the channel the host is on now: Stable takes only a stable key's signature in the
  // notes, Latest that or SHA256SUMS.sig, which only Latest downloads.
  const channel = channelOf(host);
  const sums = readSignedSums(channel, await host.get(`${base}/SHA256SUMS`), {
    notes: release.notes,
    signature:
      channel === "latest"
        ? (await host.get(`${base}/SHA256SUMS.sig`)).toString()
        : undefined,
  });
  const sum = sums.get(`${name}.tar.gz`);
  if (sum === undefined)
    throw new Error(
      `the signed list of ${release.tag} names no ${name}.tar.gz`,
    );
  const archive = await host.get(`${base}/${name}.tar.gz`);
  if (createHash("sha256").update(archive).digest("hex") !== sum)
    throw new Error(`${name}.tar.gz is not the file the signed list gives`);
  writeFileSync(join(into, `${name}.tar.gz`), archive);
  execFileSync("tar", ["xzf", `${name}.tar.gz`], { cwd: into });
  return join(into, name);
}

/**
 * Stops the update before the host stops unless the backups' folder is on the data's file system,
 * so going back is a rename, and has room for a copy of the data once the earlier backup is gone.
 */
function roomForBackup(host: Host): void {
  mkdirSync(host.backups, { recursive: true, mode: 0o700 });
  if (statSync(host.backups).dev !== statSync(host.data).dev)
    throw new Error(
      `${host.backups} is on another file system than ${host.data}; an update needs both on one`,
    );
  const { bavail, bsize } = statfsSync(host.backups);
  const needed = bytesIn(host.data) - bytesIn(host.backups);
  if (needed > bavail * bsize)
    throw new Error(
      `the backup needs ${Math.ceil(needed / 1e6)} MB free beside ${host.data}, and ${Math.floor((bavail * bsize) / 1e6)} MB are; nothing was changed`,
    );
}

/** The bytes the files under `folder` take on the disk. */
function bytesIn(folder: string): number {
  let bytes = 0;
  for (const entry of readdirSync(folder, {
    recursive: true,
    encoding: "utf8",
  }))
    bytes += lstatSync(join(folder, entry)).blocks * 512;
  return bytes;
}

/**
 * Copies the data to the backup of version `was`, the only one kept, so the disk holds one copy
 * beside the data. It is written under another name first, so a backup by its name is whole. When
 * it fails, such as on a disk that filled meanwhile, the host starts again as it was and the
 * update stops.
 */
function backUp(host: Host, was: string, previous: string): string {
  const backup = join(host.backups, was);
  const partial = `${backup}.partial`;
  try {
    keepOnly(host.backups, []);
    execFileSync("cp", ["-a", host.data, partial]);
    renameSync(partial, backup);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      installer(previous)
        ? `the backup failed, so nothing was updated; the host runs ${was} again: ${reason}`
        : `the backup failed and ${was} did not start again; systemd reports the host as ${host.state()}, its data untouched in ${host.data}: ${reason}`,
    );
  }
  host.log(`update: backed up the host's data to ${backup}`);
  return backup;
}

/** Deletes every entry of `folder` but those named in `keep`. */
function keepOnly(folder: string, keep: string[]): void {
  for (const entry of readdirSync(folder))
    if (!keep.includes(entry))
      rmSync(join(folder, entry), { recursive: true, force: true });
}

/**
 * Takes the update lock, a kernel lock (flock) on `path` that a child process holds for as long as
 * this one runs, since Node has no flock of its own: the kernel drops it when either ends, so no lock
 * outlives its update. Each install.sh takes the install lock, another file, which an update never
 * holds, so the installers it runs wait for no lock of its own. Returns what releases it.
 */
async function lock(path: string): Promise<() => void> {
  const holder = spawn(
    "python3",
    [
      "-c",
      "import fcntl, sys\nf = open(sys.argv[1], 'a')\ntry:\n    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError:\n    sys.exit(75)\nprint('held', flush=True)\nsys.stdin.read()",
      path,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const held = await new Promise<boolean>((resolve, reject) => {
    holder.stdout.once("data", () => resolve(true));
    holder.once("exit", (code) =>
      code === 75
        ? resolve(false)
        : reject(new Error(`the update lock ${path} failed`)),
    );
    holder.once("error", reject);
  });
  if (!held)
    throw new Error("another update runs; try again once it has ended");
  return () => holder.stdin.end();
}

/** Runs a version's install.sh, which starts it; whether the host then answered. */
function installer(version: string): boolean {
  return (
    spawnSync(join(version, "install.sh"), { stdio: "inherit" }).status === 0
  );
}

async function get(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { "user-agent": "yourterms-host-update" },
  });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function main(args: string[]): Promise<number> {
  if (args.some((arg) => arg !== "--check" && arg !== "--yes")) {
    console.error("usage: yourterms-host-update [--check | --yes]");
    return 2;
  }
  if (process.getuid?.() !== 0) {
    console.error("update: run it as root, with sudo");
    return 1;
  }
  const host: Host = {
    ...INSTALLED,
    get,
    stop: async () => {
      execFileSync("systemctl", ["stop", SERVICE]);
    },
    // `is-active` exits non-zero for every state but active, and prints it either way.
    state: () =>
      spawnSync("systemctl", ["is-active", SERVICE], {
        encoding: "utf8",
      }).stdout.trim(),
    log: console.log,
  };
  const release = await newerRelease(host);
  if (release === null) {
    console.log(
      `update: no release on the ${channelOf(host)} channel is newer than ${installedVersion(host)}, which this host runs`,
    );
    return 0;
  }
  console.log(
    `update: ${release.version} is out (this host runs ${installedVersion(host)}): ${RELEASES}/tag/${release.tag}`,
  );
  if (args.includes("--check")) return 0;
  if (!args.includes("--yes")) {
    const prompt = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const answer = await prompt.question(
      `Update to ${release.version} now? [y/N] `,
    );
    prompt.close();
    if (answer.trim().toLowerCase() !== "y") return 0;
  }
  return (await update(host, release)) ? 0 : 1;
}

if (import.meta.main)
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    console.error(`update: ${error instanceof Error ? error.message : error}`);
    return 1;
  });
