#!/opt/yourterms/current/node/bin/node
// Updates an installed agent host to the newest release of its channel, with the owner's consent
// (docs/install.md#updating-the-agent-host). As root:
//
//   sudo yourterms-host-update           says what is new, asks, then updates
//   sudo yourterms-host-update --check   only says whether a newer release exists
//   sudo yourterms-host-update --yes     updates without asking, as the nightly timer does
//
// An update takes the steps docs/releasing.md#the-host lists: it checks the download against the
// signed list, stops the host, which lets running work finish for up to a minute first (main.ts),
// backs up the host's data, runs the new release's installer, which puts it in place and waits for
// it to answer, and when that fails puts the data back and runs the previous version's installer.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
  /** The body of a GET of `url`; throws unless the answer is 200. */
  get: (url: string) => Promise<Buffer>;
  /** Stops the host's service, which drains first; settles once it has stopped. */
  stop: () => Promise<void>;
  /** The release key's public line; the one built in when absent. */
  publicKey?: string;
  log: (line: string) => void;
};

/** Where install.sh puts the host. */
export const INSTALLED = {
  versions: "/opt/yourterms",
  data: "/var/lib/yourterms",
  backups: "/var/lib/yourterms-backups",
  channelFile: "/etc/yourterms/channel",
};

export const installedVersion = (host: Host) =>
  readFileSync(join(host.versions, "current/VERSION"), "utf8").trim();

/** The newest release on the host's channel when it is newer than the installed one, else null. */
export async function newerRelease(host: Host): Promise<Release | null> {
  const channel = existsSync(host.channelFile)
    ? readFileSync(host.channelFile, "utf8").trim()
    : "stable";
  if (channel !== "latest" && channel !== "stable")
    throw new Error(
      `${host.channelFile} says ${JSON.stringify(channel)}; write latest or stable`,
    );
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
 * Puts `release` in place of the installed version; returns true once it runs, and false once the
 * version before runs again on the data as it was. Throws before it changes anything when the
 * download fails its check, after starting the host again when the backup fails, and when going
 * back fails too, naming the backup.
 */
export async function update(host: Host, release: Release): Promise<boolean> {
  const name = `yourterms-host-${release.version}-linux-x64`;
  const base = `${RELEASES}/download/${release.tag}`;
  const sums = readSignedSums(
    await host.get(`${base}/SHA256SUMS`),
    (await host.get(`${base}/SHA256SUMS.sig`)).toString(),
    host.publicKey,
  );
  const archive = await host.get(`${base}/${name}.tar.gz`);
  if (
    createHash("sha256").update(archive).digest("hex") !==
    sums.get(`${name}.tar.gz`)
  )
    throw new Error(`${name}.tar.gz is not the file the signed list gives`);

  const unpacked = mkdtempSync(join(tmpdir(), "yourterms-update-"));
  try {
    writeFileSync(join(unpacked, `${name}.tar.gz`), archive);
    execFileSync("tar", ["xzf", `${name}.tar.gz`], { cwd: unpacked });
    const previous = realpathSync(join(host.versions, "current"));
    const was = installedVersion(host);
    host.log(
      `update: stopping the host ${was}; running work has up to a minute to finish`,
    );
    await host.stop();
    // Named by the version that wrote it, which is the version an update goes back to.
    const backup = join(host.backups, was);
    try {
      mkdirSync(host.backups, { recursive: true, mode: 0o700 });
      rmSync(backup, { recursive: true, force: true });
      execFileSync("cp", ["-a", host.data, backup]);
    } catch (error) {
      // Such as a full disk: the host runs on as it was, and the update stops.
      installer(previous);
      throw error;
    }
    host.log(`update: backed up the host's data to ${backup}`);

    if (installer(join(unpacked, name))) {
      // What an update can go back to stays: the version before and its backup.
      for (const entry of readdirSync(host.versions))
        if (!["current", was, release.version].includes(entry))
          rmSync(join(host.versions, entry), { recursive: true, force: true });
      for (const entry of readdirSync(host.backups))
        if (entry !== was)
          rmSync(join(host.backups, entry), { recursive: true, force: true });
      host.log(`update: the host runs ${release.version}`);
      return true;
    }
    host.log(
      `update: ${release.version} did not start; going back to ${was} and the data as it was`,
    );
    await host.stop();
    rmSync(host.data, { recursive: true, force: true });
    execFileSync("cp", ["-a", backup, host.data]);
    if (!installer(previous))
      throw new Error(
        `${was} did not start again either; its data is in ${backup}`,
      );
    host.log(`update: the host runs ${was} again`);
    return false;
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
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
      `update: ${installedVersion(host)} is the newest release on this host's channel`,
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
