// The app's own updater on Windows and macOS (docs/releasing.md#what-the-updates-promise), Signal's
// pattern: it reads the release list on GitHub Releases for the member's channel, downloads its
// platform's file of a newer version whose SHA-256 list a key of that channel signed, checks it
// against that list (on macOS, unpacks the app and checks it too, mac-update.ts), and hands it over
// on the member's click, or by itself once they are away if they turned on automatic updates.
// update-core.ts makes every decision; this file carries them out and turns what comes back into
// the core's events, one at a time. Free of Electron, so it runs under test: main.ts passes the
// fetch, the release list's address, the folders and what preparing and installing do.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { type Channel, readSignedSums } from "@yourterms/protocol/release";
import type { UpdateChannel, Updates } from "../preload/bridge.ts";
import {
  CHECK_EVERY_MS,
  checkDue,
  type Effect,
  type Event,
  initial,
  isNewer,
  isRelease,
  polls,
  type Saved,
  type State,
  step,
  view,
} from "./update-core.ts";

/** The public repository's releases, read without a login. */
export const RELEASES =
  "https://api.github.com/repos/yourterms/yourterms/releases";
/**
 * A release as the updater uses it: its version, its notes and its files by name, each with its
 * download URL and its size in bytes, null when GitHub does not give it.
 */
type Release = {
  version: string;
  notes: string;
  files: Map<string, { url: string; size: number | null }>;
};

/** The platforms whose app updates itself. */
export type Platform = "win32" | "darwin";

/**
 * The file a release carries for this app's update, by its name in the signed list: the installer
 * on Windows, the zip of the app on macOS (docs/releasing.md#the-windows-app, #the-macos-app).
 */
export const installerName = (version: string, platform: Platform) =>
  platform === "darwin"
    ? `YourTerms-${version}-mac-arm64.zip`
    : `YourTerms-Setup-${version}-x64.exe`;

/** Where macOS's preparing unpacks the app from the zip `file` (`prepare`). */
export const unpacked = (file: string) => `${file}.unpacked`;

/** A release from GitHub's release JSON, or null for a draft or a tag that is not a version. */
function readRelease(json: unknown): Release | null {
  if (typeof json !== "object" || json === null) return null;
  const { tag_name, draft, assets, body } = json as Record<string, unknown>;
  if (draft !== false || typeof tag_name !== "string") return null;
  const version = tag_name.replace(/^v/, "");
  if (!isRelease(version) || !Array.isArray(assets)) return null;
  const files: Release["files"] = new Map();
  for (const asset of assets as unknown[]) {
    const {
      name,
      browser_download_url: url,
      size,
    } = (asset ?? {}) as Record<string, unknown>;
    if (typeof name === "string" && typeof url === "string")
      files.set(name, { url, size: bytes(size) });
  }
  return { version, notes: typeof body === "string" ? body : "", files };
}

/** A file's size in bytes as GitHub gives it, or null for anything but a whole number above 0. */
const bytes = (size: unknown) =>
  Number.isSafeInteger(size) && (size as number) > 0 ? (size as number) : null;

/**
 * The newest release on `channel`, from GitHub's answer: Stable reads the release GitHub marks
 * latest, Latest the newest of every published release, pre-releases included.
 */
export function newestRelease(
  channel: UpdateChannel,
  json: unknown,
): Release | null {
  if (channel === "stable") return readRelease(json);
  if (!Array.isArray(json)) return null;
  let newest: Release | null = null;
  for (const each of json) {
    const release = readRelease(each);
    if (release && (!newest || isNewer(release.version, newest.version)))
      newest = release;
  }
  return newest;
}

/** The newest release on `channel`: null when there is none, "failed" when GitHub did not answer. */
async function readReleases(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  releases: string,
  channel: UpdateChannel,
): Promise<Release | null | "failed"> {
  try {
    const url =
      channel === "stable" ? `${releases}/latest` : `${releases}?per_page=30`;
    // A request a sleeping computer cut off would otherwise hold every later check.
    const response = await fetch(url, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(30_000),
    });
    // A repository with no release yet answers Stable's request 404.
    if (response.status === 404) return null;
    if (!response.ok) return "failed";
    return newestRelease(channel, await response.json());
  } catch (error) {
    console.error("updates: could not read the release list", error);
    return "failed";
  }
}

/**
 * The SHA-256 that `release`'s signed list gives its installer, once `readSignedSums` accepted the
 * list for `channel` (docs/releasing.md#the-signed-list): its `SHA256SUMS` with the release's notes,
 * and on Latest its `SHA256SUMS.sig`. Null when it refuses the list or the list names no installer,
 * so the release is not offered; "failed" when GitHub did not answer.
 */
async function signedInstallerSum(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  release: Release,
  channel: UpdateChannel,
  keys: Record<Channel, readonly string[]> | undefined,
  name: string,
): Promise<string | null | "failed"> {
  const get = async (file: string) => {
    const url = release.files.get(file)?.url;
    if (!url) return null;
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
    return response;
  };
  let sums: Uint8Array | null;
  let signature: string | undefined;
  try {
    const list = await get("SHA256SUMS");
    sums = list && new Uint8Array(await list.arrayBuffer());
    if (channel === "latest")
      signature = await (await get("SHA256SUMS.sig"))?.text();
  } catch (error) {
    console.error("updates: could not read the signed list", error);
    return "failed";
  }
  if (!sums) return null;
  try {
    const signed = readSignedSums(
      channel,
      sums,
      { notes: release.notes, signature },
      keys,
    );
    return signed.get(name) ?? null;
  } catch (error) {
    console.error(
      `updates: ${release.version} is refused on ${channel}`,
      error,
    );
    return null;
  }
}

/**
 * The member's choices and unresolved installs, saved in `file`: Stable and asking first until
 * they choose otherwise, and none unresolved when there is no file yet. Null when the file is
 * there and cannot be read, as while another program holds it: the updater then waits and reads
 * it again, and never writes over it. Whatever the file holds that is not this updater's object,
 * anything from text cut off by 2026.12.1 (the first release, whose writes were not whole and which
 * recorded no installs) to valid JSON of another shape, such as `null`, reads as the defaults: this
 * updater only ever writes that object whole, so such a file holds no record of its to lose. A
 * field of the wrong type reads as its default.
 */
function readSaved(file: string): Saved | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("updates: could not read", file, error);
      return null;
    }
    text = "{}";
  }
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(text);
  } catch {}
  const saved: Record<string, unknown> =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  return {
    channel: saved.channel === "latest" ? "latest" : "stable",
    automatic: saved.automatic === true,
    unresolved: Array.isArray(saved.unresolved)
      ? saved.unresolved.filter(
          (each): each is string => typeof each === "string" && isRelease(each),
        )
      : [],
  };
}

/** Writes `saved` whole under a temporary name and puts it in place, so a cut write leaves the last one. */
function writeSaved(file: string, saved: Saved): boolean {
  try {
    writeFileSync(`${file}.tmp`, `${JSON.stringify(saved)}\n`);
    renameSync(`${file}.tmp`, file);
    return true;
  } catch (error) {
    console.error("updates: could not save", error);
    return false;
  }
}

/** Why a download did not end in a checked installer. */
class UpdateFailure extends Error {
  readonly reason: "download" | "verify";
  constructor(reason: "download" | "verify") {
    super(reason);
    this.reason = reason;
  }
}

/** A download that sends nothing for this long has stalled, and fails. */
const STALL_MS = 60_000;

/**
 * Downloads `version`'s installer from `url` into `folder` and returns its path. It is written
 * under a temporary name and takes the installer's name only once the SHA-256 of what was written
 * matches `sum`, so no file under that name was ever refused. `progress` hears the whole
 * percentage of `size` received each time it changes, so at most 101 times.
 */
async function fetchChecked(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  { url, sum, size }: { url: string; sum: string; size: number | null },
  name: string,
  folder: string,
  abort: AbortSignal,
  progress: (percent: number) => void,
): Promise<string> {
  const stalled = new AbortController();
  let timer = setTimeout(() => stalled.abort(), STALL_MS);
  const signal = AbortSignal.any([abort, stalled.signal]);
  try {
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) throw new UpdateFailure("download");
    await mkdir(folder, { recursive: true });
    const partial = path.join(folder, `${name}.part`);
    const hash = createHash("sha256");
    // Opened before the first byte is read, as the folder's owner leaves it.
    const out = await open(partial, "w");
    let received = 0;
    let told = -1;
    await pipeline(
      response.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          clearTimeout(timer);
          timer = setTimeout(() => stalled.abort(), STALL_MS);
          hash.update(chunk);
          received += chunk.byteLength;
          const percent =
            size && Math.min(100, Math.floor((received * 100) / size));
          if (size && percent !== told) {
            told = percent as number;
            progress(told);
          }
          yield chunk;
        }
      },
      out.createWriteStream(),
      { signal },
    );
    if (hash.digest("hex") !== sum) throw new UpdateFailure("verify");
    const file = path.join(folder, name);
    await rename(partial, file);
    return file;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The record of update attempts, in the updater's folder beside `handover`, where the installer
 * finds it too: a line, with the time in UTC, for each start of the app while it exists, each
 * installer the app starts and how that went, and each step the installer takes, with its exit
 * code. It names files and arguments, never paths or argument values, which can hold the account's
 * name or a host's address, so a member can send it as it is. An attempt that finds it over 64 KB
 * starts it over.
 */
export const RECORD = "update.log";

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Adds `line` to the record at `file`, or with `first`, the first line of an attempt, starts the
 * record over when it is too long; a record that cannot be written stops nothing.
 */
export function note(file: string, line: string, first = false): void {
  const text = `${new Date().toISOString().slice(0, 19).replace("T", " ")}Z ${line}\r\n`;
  try {
    if (first && sizeOf(file) > 64 * 1024) writeFileSync(file, text);
    else appendFileSync(file, text);
  } catch (error) {
    console.error("updates: could not write", file, error);
  }
}

/**
 * An argument as the record names it: a switch (`--name`, `--name=value`, `-n` or `/S`) by its name
 * without its value, anything else, such as a path, only as given.
 */
export const named = (arg: string) =>
  /^--?[A-Za-z][\w-]*(=|$)/.test(arg)
    ? arg.split("=")[0]
    : /^\/[A-Za-z]$/.test(arg)
      ? arg
      : "<argument>";

/** The file operations `removeReplaced` uses: Electron's original-fs in the app. */
type ReplacedFs = {
  existsSync: (file: string) => boolean;
  openSync: (file: string, flags: string) => number;
  closeSync: (fd: number) => void;
  unlinkSync: (file: string) => void;
  promises: {
    rm: (
      file: string,
      options: { recursive: true; force: true; maxRetries: number },
    ) => Promise<void>;
  };
};

/**
 * Removes the version the installer replaced (installer.nsi), `<install folder>.old`, which it
 * keeps until the new version has started, this start being the proof. Only for an app running from
 * `installFolder` whose own copy is complete (holds its mark, the uninstaller), never while a
 * process runs the copy it removes, and that copy's mark first, so a removal cut off never leaves a
 * gutted copy that looks complete. What it did, for the record; null when there was nothing to do.
 */
export async function removeReplaced(
  execPath: string,
  installFolder: string,
  fs: ReplacedFs,
): Promise<string | null> {
  const own = path.dirname(execPath);
  const earlier = `${installFolder}.old`;
  const mark = "Uninstall YourTerms.exe";
  if (
    path.resolve(own).toLowerCase() !==
    path.resolve(installFolder).toLowerCase()
  )
    return null;
  if (!fs.existsSync(earlier) || !fs.existsSync(path.join(own, mark)))
    return null;
  const exe = path.join(earlier, "YourTerms.exe");
  if (fs.existsSync(exe)) {
    try {
      fs.closeSync(fs.openSync(exe, "r+"));
    } catch (error) {
      return `left the version it replaced, which a process runs (${(error as NodeJS.ErrnoException).code}); the next start tries again`;
    }
  }
  if (fs.existsSync(path.join(earlier, mark)))
    fs.unlinkSync(path.join(earlier, mark));
  await fs.promises.rm(earlier, {
    recursive: true,
    force: true,
    maxRetries: 5,
  });
  return "removed the version it replaced";
}

/** The longest arguments the app hands the installer, to start it with again (installer.nsi). */
const ARGUMENTS_MAX = 900;

/** How long the installer has to say it took over before the app gives up on it and stays open. */
const TAKEOVER_MS = 60_000;

// The installer replaces the app's files, so the app hands over to it
// (docs/releasing.md#installing-an-update), as Signal's and electron-builder's updaters do: it
// starts the installer itself with `/S`, an attempt id, `--updated` and the arguments this app was
// started with, which Electron's own relaunch would give too, and the installer waits until none
// of the app's processes runs, installs, and starts the app again: the new version, or the one that
// was there when it could not install. Detached, because Node puts every child it does not detach
// in a job that ends it with the app. A started process proves nothing (2026.12.1's detached
// PowerShell, which had no console, ended at once without running a line, and the app quit into
// silence), so this resolves only once this attempt's installer has said it took over, with a file
// named for the attempt in its folder, and still runs: then it waits for this app to close, having
// changed nothing, and the stop this resolves with ends it. When it cannot start, ends first or
// says nothing within a minute, it is stopped, this rejects and the app stays open.
export function runInstaller(installer: string): Promise<() => void> {
  const folder = path.dirname(installer);
  const record = path.join(folder, "..", RECORD);
  const attempt = randomUUID().slice(0, 8);
  const args = [
    "/S",
    `--attempt=${attempt}`,
    "--updated",
    ...process.argv.slice(1),
  ];
  note(
    record,
    `app: attempt ${attempt}: starting ${path.basename(installer)} ${args.map(named).join(" ")}`,
    true,
  );
  // The installer keeps the arguments in NSIS strings, of 1024 characters with its own: longer
  // ones would come back cut, and start the app on another profile.
  const length = process.argv.slice(1).join(" ").length;
  if (length > ARGUMENTS_MAX) {
    const why = `the app's arguments are too long to hand over (${length} characters)`;
    note(record, `app: attempt ${attempt}: ${why}; staying open`);
    return Promise.reject(new Error(why));
  }
  const child = spawn(installer, args, {
    cwd: folder,
    detached: true,
    stdio: "ignore",
  });
  return takeOver(child, folder, attempt, record);
}

/**
 * Waits for `child`, an installer started for `attempt`, to say it took over, with
 * `<attempt>.taken` in `folder`, and claims that, as `runInstaller` says; the record is `record`.
 * Shared by the Windows installer and the Mac's (mac-update.ts).
 */
export function takeOver(
  child: ChildProcess,
  folder: string,
  attempt: string,
  record: string,
): Promise<() => void> {
  const taken = path.join(folder, `${attempt}.taken`);
  return new Promise((resolve, reject) => {
    const since = performance.now();
    let settled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const fail = (why: string) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      child.kill();
      note(record, `app: attempt ${attempt}: ${why}; staying open`);
      reject(new Error(why));
    };
    // The code only: Node's message holds the installer's path, and with it the account's name.
    child.once("error", (error: NodeJS.ErrnoException) =>
      fail(`could not start the installer (${error.code ?? "no code"})`),
    );
    child.once("exit", (code) =>
      fail(`the installer ended, exit code ${code}, before it took over`),
    );
    // The app claims the installer's word by renaming its file, which the installer can no longer
    // withdraw once it is claimed, and only while that installer still runs; a file it withdrew,
    // as it gave up, cannot be claimed.
    const claim = () => {
      try {
        renameSync(taken, path.join(folder, `${attempt}.accepted`));
      } catch {
        return false;
      }
      try {
        // Exact on Windows, where a process that has ended no longer counts.
        process.kill(child.pid ?? 0, 0);
      } catch {
        fail("the installer ended as it took over");
        return true;
      }
      settled = true;
      clearInterval(timer);
      child.removeAllListeners("exit");
      child.unref();
      note(record, `app: attempt ${attempt}: the installer took over`);
      resolve(() => {
        child.kill();
        note(record, `app: attempt ${attempt}: stopped the waiting installer`);
      });
      return true;
    };
    child.once("spawn", () => {
      timer = setInterval(() => {
        if (!claim() && performance.now() - since > TAKEOVER_MS)
          fail("the installer said nothing within a minute");
      }, 100);
    });
  });
}

/**
 * The newest checked installer an earlier start downloaded and did not install, by its folder: the
 * first download of its version takes it up after checking its SHA-256 again (`take`), and a check
 * that withdraws its release removes it, as rule 1 says of the download (`withdraw`).
 */
function keptDownload(
  running: string,
  remove: (folder: string) => Promise<void>,
) {
  let kept: { version: string; folder: string } | null = null;
  return {
    /** Keeps the download in `folder` of `version`, if it is newer than the app. */
    keep(version: string, folder: string): boolean {
      if (!isNewer(version, running)) return false;
      kept = { version, folder };
      return true;
    },
    /** Removes it unless it is of `version`, which the check goes on to verify. */
    withdraw(version: string | null): void {
      if (!kept || kept.version === version) return;
      void remove(kept.folder);
      kept = null;
    },
    /** Its folder, if it is of `version`, for that download to take up; another is removed. */
    take(version: string): string | null {
      const earlier = kept;
      kept = null;
      if (earlier && earlier.version !== version) void remove(earlier.folder);
      return earlier?.version === version ? earlier.folder : null;
    },
  };
}

/**
 * Where the last download that ended ready is, in the updater's folder: `{ version, folder }`, the
 * folder's name beside it. A start reads only this to find the installer it keeps, whatever else
 * the folder holds; its SHA-256 is checked again before it is used.
 */
const READY = "ready.json";

/** The download `READY` names, or null when there is none or the file is not the updater's. */
function readReady(
  folder: string,
  platform: Platform,
): { version: string; folder: string } | null {
  try {
    const { version, folder: name } = JSON.parse(
      readFileSync(path.join(folder, READY), "utf8"),
    );
    if (typeof version !== "string" || !isRelease(version)) return null;
    if (typeof name !== "string" || path.basename(name) !== name) return null;
    if (!existsSync(path.join(folder, name, installerName(version, platform))))
      return null;
    return { version, folder: name };
  } catch {
    return null;
  }
}

/** Whether the file at `file` has the SHA-256 `sum`. */
async function hasSum(file: string, sum: string): Promise<boolean> {
  const hash = createHash("sha256");
  try {
    await pipeline(createReadStream(file), hash);
  } catch (error) {
    console.error("updates: could not read", file, error);
    return false;
  }
  return hash.digest("hex") === sum;
}

/** How often a download waiting for the member to be away looks whether they are. */
const POLL_MS = 30_000;

/** A download under way or done, with what it needs to stop and remove it. */
/**
 * A download under way or done, with what it needs to stop and remove it. What owns each file:
 * `Updates/<id>/` belongs to the one download that made it, and goes once that download has ended
 * and the core dropped it. `Updates/handover/<installer>` belongs to the attempt that last handed
 * that version over (`handed`, with the file's identity): it goes when that attempt's launch fails,
 * only if it is still that attempt's file; when a new download of the version starts, as the
 * attempt before is over; or at a later start, once its version is no longer recorded.
 */
type Job = {
  folder: string;
  abort: AbortController;
  /** The checked installer, once there. */
  file?: string;
  /** Where its installer was handed over, and that file's identity. */
  handed?: { file: string; ino: number };
  /** Ends its installer, which took over and waits for the app to close. */
  stop?: () => void;
  ended: boolean;
  /** The core dropped it: its folder goes once it has ended. */
  discarded: boolean;
};

// Of an earlier start's downloads, only the one `READY` names stays, if it is newer than this
// version, for the next download of its version, so a ready update is not downloaded twice; the
// others go unread. An installer it handed over stays while its version is recorded and newer
// than this one, as it may still be waiting for the app to close when the app is opened again,
// with what macOS's preparing unpacked from it. The record of attempts stays. What cannot be
// listed is not removed.
async function cleanUp(
  options: UpdaterOptions,
  stored: ReturnType<typeof keptDownload>,
  remove: (folder: string) => Promise<void>,
  keep: string[],
): Promise<void> {
  const removed = await options
    .removeEarlier()
    .catch(
      (error: NodeJS.ErrnoException) =>
        `could not remove the version it replaced (${error.code}); the next start tries again`,
    );
  if (removed) {
    await mkdir(options.folder, { recursive: true });
    note(
      path.join(options.folder, RECORD),
      `app ${options.version}: ${removed}`,
    );
  }
  const kept = new Set(
    keep
      .map((version) => installerName(version, options.platform))
      .flatMap((name) => [name, unpacked(name)]),
  );
  const ready = readReady(options.folder, options.platform);
  const readyFolder =
    ready && stored.keep(ready.version, path.join(options.folder, ready.folder))
      ? ready.folder
      : null;
  for (const entry of await readdir(options.folder).catch(() => [])) {
    if (["handover", RECORD, READY, readyFolder].includes(entry)) continue;
    await remove(path.join(options.folder, entry));
  }
  const handover = path.join(options.folder, "handover");
  for (const file of await readdir(handover).catch(() => [...kept])) {
    if (!kept.has(file)) await remove(path.join(handover, file));
  }
}

/** What the updater needs from the app (main.ts), and what it carries out the core's decisions with. */
export type UpdaterOptions = {
  /** This app's version. */
  version: string;
  /** Which file of a release it takes. */
  platform: Platform;
  /**
   * Anything but true where the app does not update itself; it then never checks or touches
   * `folder`. A Mac release that cannot replace its bundle says why, for the window:
   * "location" outside an Applications folder, "permission" in one this account cannot change.
   */
  supported: boolean | "location" | "permission";
  /** Where the member's choices and unresolved installs are saved. */
  settingsFile: string;
  /** The release list's address: GitHub's (`RELEASES`), or a stand-in's. */
  releases: string;
  /** The keys a release's signed list must carry; release-key.json's unless a stand-in's. */
  keys?: Record<Channel, readonly string[]>;
  /**
   * Where releases are downloaded, each download in a folder of its own. The updater is its one
   * owner (main.ts lets one app run per profile): it empties it at start, keeping an installer
   * handed over that may still be running, the newest checked download, which the next download
   * of its version takes up, and the record of update attempts, and removes a download's folder
   * once it is dropped.
   */
  folder: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Seconds since the member last used the computer. */
  idleSeconds: () => number;
  /**
   * Starts the checked installer and resolves, with what stops it, once it has taken over: it then
   * waits for the app to close, having changed nothing; rejects or throws when it did not take over.
   */
  install: (installer: string) => Promise<() => void>;
  /**
   * macOS: unpacks the checked zip beside it, into `<zip>.unpacked`, and checks the app in it,
   * as part of its download (update-core.ts, `Phase`); rejects when that does not hold, which
   * fails the download as a mismatch. The installer then takes the app from there.
   */
  prepare?: (zip: string, version: string) => Promise<void>;
  /** Removes a folder and all in it: Electron's own fs reads an app's app.asar as a folder. */
  rm?: (folder: string) => Promise<void>;
  /** Closes the app, for the installer that took over. */
  quit: () => void;
  /**
   * Removes the version the installer replaced, as `removeReplaced` does, and says what it did for
   * the record; null when there was nothing to do.
   */
  removeEarlier: () => Promise<string | null>;
  onChange: (updates: Updates) => void;
};

export function createUpdater(options: UpdaterOptions) {
  let state: State = initial(options.version, options.supported === true);
  const fileName = (version: string) =>
    installerName(version, options.platform);
  /** Where the installer goes when it is handed over: one file per version, which a new start keeps. */
  const handover = path.join(options.folder, "handover");
  const queue: Event[] = [];
  let busy = false;
  let published = "";
  /** The release the last check's list found, whose signed list `fetchList` reads. */
  let found: Release | null = null;
  const jobs = new Map<number, Job>();
  const stored = keptDownload(options.version, remove);
  let timer: { at: number; handle: ReturnType<typeof setTimeout> } | null =
    null;
  let poll: ReturnType<typeof setInterval> | null = null;

  // One event at a time, in order: an event that an effect gives at once waits for the step
  // before it to finish. Then the timers and the window follow the state.
  function dispatch(event: Event): void {
    queue.push(event);
    if (busy) return;
    busy = true;
    try {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const sample = { now: Date.now(), idle: options.idleSeconds() };
        const result = step(state, next, sample);
        state = result.state;
        for (const effect of result.effects) perform(effect);
      }
    } finally {
      busy = false;
    }
    schedule();
    publish();
  }

  function schedule(): void {
    const at = checkDue(state);
    if (timer?.at !== at) {
      clearTimeout(timer?.handle);
      timer = null;
      if (at !== null) {
        // Never longer than an interval, whichever way the clock moved since the check started.
        const delay = Math.min(at - Date.now(), CHECK_EVERY_MS[state.channel]);
        const handle = setTimeout(() => {
          timer = null;
          dispatch({ type: "due" });
        }, delay);
        timer = { at, handle };
      }
    }
    if (polls(state) === (poll !== null)) return;
    if (poll) clearInterval(poll);
    poll = poll ? null : setInterval(() => dispatch({ type: "poll" }), POLL_MS);
  }

  // What the window shows, with why a Mac app does not update itself.
  const shown = (): Updates => ({
    ...view(state),
    supported: options.supported,
  });

  function publish(): void {
    const updates = shown();
    const json = JSON.stringify(updates);
    if (json === published) return;
    published = json;
    try {
      options.onChange(updates);
    } catch (error) {
      console.error("updates: could not tell the window", error);
    }
  }

  function perform(effect: Effect): void {
    switch (effect.type) {
      case "load":
        dispatch({ type: "loaded", saved: readSaved(options.settingsFile) });
        break;
      case "save":
        if (!writeSaved(options.settingsFile, effect.saved)) break;
        // Another channel withdraws the old one's offer, a kept download included (rule 1),
        // whatever its first check then gets.
        if (effect.saved.channel !== state.channel) stored.withdraw(null);
        dispatch({ type: "saved", choices: effect.saved });
        break;
      case "cleanUp":
        void cleanUp(options, stored, remove, effect.keep)
          .catch((error) => console.error("updates: could not clean up", error))
          .then(() => dispatch({ type: "cleanedUp" }));
        break;
      case "fetchRelease":
        void released(effect.g, effect.channel);
        break;
      case "fetchList":
        void listed(effect.g, effect.channel);
        break;
      case "download":
        download(effect);
        break;
      case "discard":
        discard(effect.job);
        break;
      case "handOver":
        handOver(effect.job, effect.saved);
        break;
      case "quit":
        options.quit();
        break;
      case "stop":
        stop(effect.job);
        break;
      case "takeBack":
        if (writeSaved(options.settingsFile, effect.saved))
          dispatch({ type: "takenBack", job: effect.job });
        break;
    }
  }

  async function released(g: number, channel: UpdateChannel): Promise<void> {
    const release = await readReleases(
      options.fetch,
      options.releases,
      channel,
    );
    found = release === "failed" ? null : release;
    if (state.check?.g === g && release !== "failed")
      stored.withdraw(release?.version ?? null);
    const result =
      release === "failed"
        ? "unknown"
        : release && { version: release.version };
    dispatch({ type: "release", g, result });
  }

  async function listed(g: number, channel: UpdateChannel): Promise<void> {
    const release = found;
    const sum =
      release &&
      (await signedInstallerSum(
        options.fetch,
        release,
        channel,
        options.keys,
        fileName(release.version),
      ));
    const file = release?.files.get(fileName(release.version));
    if (state.check?.g === g && !(sum && sum !== "failed" && file))
      stored.withdraw(null);
    dispatch({
      type: "list",
      g,
      result:
        sum === "failed"
          ? "unreadable"
          : sum && file
            ? { sum, url: file.url, size: file.size }
            : "refused",
    });
  }

  function download(effect: Extract<Effect, { type: "download" }>): void {
    // A new attempt ends the one before it: one installer per version at most. At once, so it
    // can never remove the installer this attempt moves there later.
    try {
      rmSync(path.join(handover, fileName(effect.version)), {
        force: true,
      });
      void remove(unpacked(path.join(handover, fileName(effect.version))));
    } catch (error) {
      console.error("updates: could not remove the earlier installer", error);
    }
    // A download an earlier start kept is taken up if it is of this version and its SHA-256 is
    // still the signed one.
    const reused = stored.take(effect.version);
    const job: Job = {
      folder: reused ?? path.join(options.folder, randomUUID()),
      abort: new AbortController(),
      ended: false,
      discarded: false,
    };
    jobs.set(effect.job, job);
    const progress = (percent: number) =>
      dispatch({ type: "progress", job: effect.job, percent });
    const name = fileName(effect.version);
    void (async () => {
      const file = path.join(job.folder, name);
      if (!reused || !(await hasSum(file, effect.sum))) {
        if (reused) await remove(job.folder);
        await fetchChecked(
          options.fetch,
          effect,
          name,
          job.folder,
          job.abort.signal,
          progress,
        );
      }
      await prepared(file, effect.version);
      return file;
    })()
      .then(
        (file) => {
          job.file = file;
          return "ready" as const;
        },
        (error: unknown) => {
          console.error(`updates: ${effect.version} was not downloaded`, error);
          return error instanceof UpdateFailure ? error.reason : "download";
        },
      )
      .then((result) => {
        job.ended = true;
        if (job.discarded) void forget(effect.job);
        else if (result === "ready") noteReady(effect.version, job.folder);
        dispatch({ type: "transfer", job: effect.job, result });
      });
  }

  // On macOS the download ends ready only once the app in it is unpacked and checked.
  async function prepared(file: string, version: string): Promise<void> {
    await options.prepare?.(file, version).catch((error: unknown) => {
      console.error(`updates: ${version} did not pass its checks`, error);
      throw new UpdateFailure("verify");
    });
  }

  // A download dropped while under way may still be writing: its folder goes once it has ended,
  // whatever it came to.
  function discard(id: number): void {
    const job = jobs.get(id);
    if (!job) return;
    job.discarded = true;
    job.abort.abort();
    if (job.ended) void forget(id);
  }

  async function forget(id: number): Promise<void> {
    const job = jobs.get(id);
    jobs.delete(id);
    if (!job) return;
    // At once, before any later attempt can put its own installer there.
    if (job.handed) removeHanded(job.handed);
    await remove(job.folder);
  }

  function removeHanded({ file, ino }: { file: string; ino: number }): void {
    try {
      if (statSync(file).ino !== ino) return;
      rmSync(file);
      void remove(unpacked(file));
    } catch (error) {
      console.error("updates: could not remove", file, error);
    }
  }

  // The version is recorded before the installer starts, so an install that fails, or that the
  // app never sees running, waits for the member's Try again, after a restart too; the installer
  // moves to `handover`, where the next start keeps it. All in one turn, before the launch.
  function handOver(id: number, saved: Saved): void {
    const job = jobs.get(id);
    const handed = (result: "started" | "failed" | "unrecorded") =>
      dispatch({ type: "handedOver", job: id, result });
    if (!job?.file || !writeSaved(options.settingsFile, saved)) {
      handed("unrecorded");
      return;
    }
    let started: Promise<() => void>;
    try {
      mkdirSync(handover, { recursive: true });
      // A handover the core took back left its installer there.
      const file = path.join(handover, path.basename(job.file));
      if (file !== job.file) {
        renameSync(job.file, file);
        // What preparing unpacked from it goes with it, for the installer.
        if (existsSync(unpacked(job.file)))
          renameSync(unpacked(job.file), unpacked(file));
      }
      job.handed = { file, ino: statSync(file).ino };
      started = options.install(file);
    } catch (error) {
      started = Promise.reject(error);
    }
    started.then(
      (stop) => {
        job.stop = stop;
        handed("started");
      },
      (error: unknown) => {
        console.error("updates: could not start the installer", error);
        handed("failed");
      },
    );
  }

  // The core took the handover back: the installer, which has changed nothing, ends, and the
  // download waits in `handover` for the next one.
  function stop(id: number): void {
    const job = jobs.get(id);
    if (!job?.handed) return;
    job.stop?.();
    job.stop = undefined;
    job.file = job.handed.file;
  }

  /** Writes `READY` for the download that just ended ready; a write that fails stops nothing. */
  function noteReady(version: string, folder: string): void {
    const ready = { version, folder: path.basename(folder) };
    try {
      writeFileSync(path.join(options.folder, READY), JSON.stringify(ready));
    } catch (error) {
      console.error("updates: could not note the ready download", error);
    }
  }

  async function remove(folder: string): Promise<void> {
    const removing = options.rm
      ? options.rm(folder)
      : rm(folder, { recursive: true, force: true });
    await removing.catch((error) =>
      console.error("updates: could not remove", folder, error),
    );
  }

  return {
    state: shown,
    /**
     * Empties the download folder and checks, then checks again 15 minutes on Latest or 4 hours on
     * Stable after each check, and, while a download waits for the member to be away, looks every
     * half minute.
     */
    start: () => {
      const record = path.join(options.folder, RECORD);
      if (options.supported === true && existsSync(record))
        note(record, `app ${options.version}: started`);
      dispatch({ type: "started" });
    },
    check: () => dispatch({ type: "checkNow" }),
    setChannel: (channel: UpdateChannel) =>
      dispatch({ type: "choose", choice: { channel } }),
    setAutomatic: (automatic: boolean) =>
      dispatch({ type: "choose", choice: { automatic } }),
    /** Whether a draft or a recovery copy in the window holds attached files. */
    setFilesHeld: (held: boolean) => dispatch({ type: "filesHeld", held }),
    /** The member's consent to `version` and `action`, the ones the window showed. */
    install: (version: string, action: number) =>
      dispatch({ type: "click", version, action }),
    /** The member's Cancel on the question for `version` and `action`. */
    cancel: (version: string, action: number) =>
      dispatch({ type: "cancel", version, action }),
  };
}
