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
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { readSignedSums } from "@yourterms/protocol/release";

const RELEASES = "https://github.com/yourterms/yourterms/releases";
const RELEASES_API =
  "https://api.github.com/repos/yourterms/yourterms/releases";

export type Release = { version: string; tag: string };

export type Host = {
  /** Each version's folder, and `current`, the link to the one the service runs. */
  versions: string;
  /** The host's data, which an update backs up and, when it fails, puts back. */
  data: string;
  /** Where an update keeps its backup, apart from the data, which the service alone can write. */
  backups: string;
  /** Names the channel, `latest` or `stable`; Stable, the default, when it is missing. */
  channelFile: string;
  /** Holds the ID of the process that updates, so that two updates never run at once. */
  lockFile: string;
  /** The body of a GET of `url`; throws unless the answer is 200. */
  get: (url: string) => Promise<Buffer>;
  /** Stops the host's service, which drains first; settles once it has stopped. */
  stop: () => Promise<void>;
  log: (line: string) => void;
};

/** Where install.sh puts the host. */
export const INSTALLED = {
  versions: "/opt/yourterms",
  data: "/var/lib/yourterms",
  backups: "/var/lib/yourterms-backups",
  channelFile: "/etc/yourterms/channel",
  lockFile: "/run/yourterms-host-update.pid",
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
  const channel = channelOf(host);
  // Stable takes the release GitHub marks as latest; Latest every published one, pre-releases too
  // (docs/releasing.md#where-releases-live-and-the-channels). GitHub lists the newest first.
  const body = await host.get(
    channel === "stable"
      ? `${RELEASES_API}/latest`
      : `${RELEASES_API}?per_page=30`,
  );
  const parsed = JSON.parse(body.toString());
  const listed: { tag_name: string }[] =
    channel === "stable" ? [parsed] : parsed;
  let newest: Release | null = null;
  for (const { tag_name: tag } of listed) {
    const version = /^v(\d{4}\.\d{1,2}\.\d{1,4})$/.exec(tag)?.[1];
    if (
      version !== undefined &&
      newer(version, newest?.version ?? installedVersion(host))
    )
      newest = { version, tag };
  }
  return newest;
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
 * anything when the download fails its check; and when the backup fails, or going back fails,
 * saying whether the host runs and where the backup is.
 */
export async function update(host: Host, release: Release): Promise<boolean> {
  const unlock = lock(host.lockFile);
  const unpacked = mkdtempSync(join(tmpdir(), "yourterms-update-"));
  try {
    const was = installedVersion(host);
    if (!newer(release.version, was)) {
      host.log(`update: the host already runs ${was}`);
      return true;
    }
    const folder = await download(host, release, unpacked);
    const previous = realpathSync(join(host.versions, "current"));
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
    restore(host, backup);
    if (!installer(previous))
      throw new Error(
        `${was} did not start again either: the host is stopped, on the data as it was before the update; the backup is in ${backup}`,
      );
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
  const sums = readSignedSums(
    await host.get(`${base}/SHA256SUMS`),
    (await host.get(`${base}/SHA256SUMS.sig`)).toString(),
  );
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
 * Copies the data to the backup of version `was`, the only one kept, so the disk holds one copy
 * beside the data. It is written under another name first, so a backup by its name is whole. When
 * it fails, such as on a full disk, the host starts again as it was and the update stops.
 */
function backUp(host: Host, was: string, previous: string): string {
  const backup = join(host.backups, was);
  const partial = `${backup}.partial`;
  try {
    mkdirSync(host.backups, { recursive: true, mode: 0o700 });
    keepOnly(host.backups, []);
    execFileSync("cp", ["-a", host.data, partial]);
    renameSync(partial, backup);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      installer(previous)
        ? `the backup failed, so nothing was updated; the host runs ${was} again: ${reason}`
        : `the backup failed and ${was} did not start again: the host is stopped, its data untouched: ${reason}`,
    );
  }
  host.log(`update: backed up the host's data to ${backup}`);
  return backup;
}

/** Puts the backup in place of the data, copied beside it first, so a copy that fails changes nothing. */
function restore(host: Host, backup: string): void {
  const restoring = `${host.data}.restoring`;
  rmSync(restoring, { recursive: true, force: true });
  execFileSync("cp", ["-a", backup, restoring]);
  rmSync(host.data, { recursive: true, force: true });
  renameSync(restoring, host.data);
}

/** Deletes every entry of `folder` but those named in `keep`. */
function keepOnly(folder: string, keep: string[]): void {
  for (const entry of readdirSync(folder))
    if (!keep.includes(entry))
      rmSync(join(folder, entry), { recursive: true, force: true });
}

/**
 * Takes the update lock: `path` created holding this process's ID. One left by a process that has
 * ended, such as after a power cut, is taken over. Returns what releases it.
 */
function lock(path: string): () => void {
  for (;;) {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
      return () => rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = Number(readFileSync(path, "utf8"));
    if (running(holder))
      throw new Error(
        `another update runs (process ${holder}); try again once it has ended`,
      );
    rmSync(path, { force: true });
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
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
      execFileSync("systemctl", ["stop", "yourterms-host.service"]);
    },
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
