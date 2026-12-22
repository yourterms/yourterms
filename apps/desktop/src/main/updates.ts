// The app's own updater (docs/releasing.md#what-the-updates-promise), Signal's pattern: it reads the
// release list on GitHub Releases for the member's channel, downloads the update's files of a newer
// version whose SHA-256 list a key of that channel signed and checks them against that list. On the
// member's click, or by itself once they are away if they turned on automatic updates, it hands
// them to Electron's built-in updater, through a feed that offers those checked files alone
// (`Platform`), which gets the update ready and restarts the app into it. update-core.ts makes every
// decision; this file carries them out and turns what comes back into the core's events, one at a
// time. Free of Electron, so it runs under test: main.ts passes the fetch, the release list's
// address, the folders and the built-in updater.
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  copyFile,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { type Channel, readSignedSums } from "@yourterms/protocol/release";
import type { Unsupported, UpdateChannel, Updates } from "../preload/bridge.ts";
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
  type Verified,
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

/**
 * What Electron's built-in updater takes on one platform: the release files it installs from, and
 * the feed that offers it the checked copies of those files and nothing else, as `setFeedURL` reads
 * it. main.ts picks the platform's.
 */
export type Platform = {
  /** The release files the update installs from, by their names in `version`'s release. */
  files: (version: string) => string[];
  /**
   * The feed for the checked files (in the order `files` names them), each with the SHA-256 the
   * signed list gives it and the size it had when it matched, so the feed offers those bytes and no
   * others: it rejects with `Mismatch` when a file no longer is what the list signed. `folder` is a
   * new empty folder of the app's own for it. Gives the address the built-in updater reads, and
   * `close`, which ends serving it and removes what it made, once the built-in updater's work on it
   * has ended, whatever it came to. A feed that rejects has removed what it made itself.
   */
  feed: (
    files: Checked[],
    folder: string,
  ) => Promise<{ url: string; close: () => Promise<void> }>;
};

/** A downloaded file that matched the signed list: where it is, its signed SHA-256 and its size. */
export type Checked = { path: string; sum: string; size: number };

/** A file handed to a feed that is no longer what the signed list says. */
export class Mismatch extends Error {}

/**
 * A feed that cannot be made because the installation can no longer update itself, as when the app
 * is no longer in a place it can write: `reason` says why, as `Unsupported` does.
 */
export class CannotUpdate extends Error {
  readonly reason: "notWritable" | "readOnly";
  constructor(reason: "notWritable" | "readOnly") {
    super(reason);
    this.reason = reason;
  }
}

/** The SHA-256 and size of the file at `file`. */
async function sumOf(file: string): Promise<{ sum: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    createReadStream(file),
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        size += chunk.byteLength;
        yield chunk;
      }
    },
    hash,
  );
  return { sum: hash.digest("hex"), size };
}

/**
 * Windows: Squirrel.Windows takes a local folder as its feed, holding `RELEASES`, the list of the
 * packages it offers, and the full package that list names. The release carries the list under a
 * name with its version, so the feed gets a copy of the same bytes under Squirrel's name.
 */
export const windows: Platform = {
  files: (version) => [
    `YourTerms-${version}-x64-RELEASES`,
    `YourTerms-${version}-full.nupkg`,
  ],
  // Squirrel reads the copies, which are checked once they are in the feed's own folder; a feed
  // that cannot be made removes what it copied.
  feed: async (files, folder) => {
    try {
      for (const file of files) {
        const name = path.basename(file.path);
        const copy = path.join(
          folder,
          name.endsWith("-RELEASES") ? "RELEASES" : name,
        );
        await copyFile(file.path, copy);
        const { sum, size } = await sumOf(copy);
        if (sum !== file.sum || size !== file.size)
          throw new Mismatch(`${name} is no longer what the signed list says`);
      }
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
    return {
      url: folder,
      close: () => rm(folder, { recursive: true, force: true }),
    };
  },
};

/**
 * Electron's built-in updater, as this updater drives it: one operation at a time, which the shell
 * keeps to (`createUpdater`).
 */
export type BuiltIn = {
  /**
   * Reads the feed at `url` and gets its update ready (`update-downloaded`); rejects when it fails
   * or the feed offers nothing it would install. It settles only on the built-in updater's own end.
   */
  prepare: (url: string) => Promise<void>;
  /**
   * Closes the app and opens the version it got ready (`quitAndInstall`). It never resolves, as the
   * app quits; it rejects when the built-in updater refuses, at once or on a later turn, or when the
   * app has not quit within `RESTART_MS`, which ends the operation.
   */
  restart: () => Promise<void>;
};

/** What `builtIn` uses of Electron's `autoUpdater`. */
export type AutoUpdater = {
  on(event: string, listener: (error?: Error) => void): unknown;
  off(event: string, listener: (error?: Error) => void): unknown;
  setFeedURL(options: { url: string }): void;
  checkForUpdates(): unknown;
  quitAndInstall(): void;
};

/**
 * `BuiltIn` on Electron's `autoUpdater`, whose every call answers with events on the one object:
 * getting an update ready ends with `update-downloaded`, `error`, or `update-not-available` when
 * the feed offers nothing newer than what it installed; `quitAndInstall` tells of a refusal only by an
 * `error`, at once or later. Its listeners stay until that end, so an operation the
 * shell stopped waiting for still takes its own end, never the next operation's.
 */
export function builtIn(updater: AutoUpdater): BuiltIn {
  return {
    prepare: (url) =>
      new Promise((resolve, reject) => {
        const settle = (error?: Error) => {
          updater.off("update-downloaded", ready);
          updater.off("update-not-available", none);
          updater.off("error", settle);
          if (error) reject(error);
          else resolve();
        };
        const ready = () => settle();
        const none = () => settle(new Error("the feed offers no update"));
        updater.on("update-downloaded", ready);
        updater.on("update-not-available", none);
        updater.on("error", settle);
        try {
          updater.setFeedURL({ url });
          void updater.checkForUpdates();
        } catch (error) {
          settle(error as Error);
        }
      }),
    // A refusal can come at once or on a later turn, as on a Mac when the installer cannot save
    // the relaunch request, so the listener stays until the app quits, a refusal comes, or
    // `RESTART_MS` pass without the app quitting, which ends the operation with its listener.
    restart: () =>
      new Promise((_, reject) => {
        const end = (error?: Error) => {
          clearTimeout(timer);
          updater.off("error", end);
          reject(error ?? new Error("the built-in updater refused"));
        };
        const timer = setTimeout(
          () => end(new Error("the app did not quit for the restart")),
          RESTART_MS,
        );
        updater.on("error", end);
        try {
          updater.quitAndInstall();
        } catch (error) {
          end(error as Error);
        }
      }),
  };
}

/**
 * `built` with `reopen` called when a restart fails: the built-in updater's restart closes every
 * window before it can fail, at once or later, so the app would otherwise go on with no window, and
 * the failure and its Try again would show only once the member opened it again.
 */
export function reopenOnFailure(built: BuiltIn, reopen: () => void): BuiltIn {
  return {
    prepare: (url) => built.prepare(url),
    restart: () =>
      built.restart().catch((error: unknown) => {
        reopen();
        throw error;
      }),
  };
}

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
 * The files `names` of `release` with the SHA-256s its signed list gives them, once `readSignedSums`
 * accepted the list for `channel` (docs/releasing.md#the-signed-list): its `SHA256SUMS` with the
 * release's notes, and on Latest its `SHA256SUMS.sig`. Null when it refuses the list, or the list or
 * the release lacks one of them, so the release is not offered; "failed" when GitHub did not answer.
 */
async function signedFiles(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  release: Release,
  names: string[],
  channel: UpdateChannel,
  keys: Record<Channel, readonly string[]> | undefined,
): Promise<Verified[] | null | "failed"> {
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
    const files: Verified[] = [];
    for (const name of names) {
      const sum = signed.get(name);
      const file = release.files.get(name);
      if (!sum || !file) return null;
      files.push({ name, sum, ...file });
    }
    return files;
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

/** Why a download did not end in checked files. */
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
 * Downloads `file` into `folder` and returns its path. It is written under a temporary name and
 * takes its own only once the SHA-256 of what was written matches the signed one, so no file under
 * that name was ever refused. `received` hears the bytes of each chunk as it comes.
 */
async function fetchChecked(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  { name, url, sum }: Verified,
  folder: string,
  abort: AbortSignal,
  received: (bytes: number) => void,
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
    await pipeline(
      response.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          clearTimeout(timer);
          timer = setTimeout(() => stalled.abort(), STALL_MS);
          hash.update(chunk);
          received(chunk.byteLength);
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
 * The newest checked download an earlier start made and did not install, by its folder: the first
 * download of its version takes it up after checking its SHA-256s again (`take`), and a check that
 * withdraws its release removes it, as rule 1 says of the download (`withdraw`).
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
 * folder's name beside it. A start reads only this to find the download it keeps, whatever else
 * the folder holds; its SHA-256s are checked again before it is used.
 */
const READY = "ready.json";

/**
 * The download `READY` names, if it holds `platform`'s files, or null when there is none or the
 * file is not the updater's.
 */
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
    for (const file of platform.files(version))
      if (!existsSync(path.join(folder, name, file))) return null;
    return { version, folder: name };
  } catch {
    return null;
  }
}

/**
 * What hears each chunk's bytes of a download of `files` and tells `told` the whole percentage of
 * their size received each time it changes, so at most 101 times; nothing while a file's size is
 * unknown.
 */
function progressOf(files: Verified[], told: (percent: number) => void) {
  const sizes = files.map((each) => each.size);
  const size = sizes.every((each) => each !== null)
    ? sizes.reduce((a, b) => a + b, 0)
    : null;
  let received = 0;
  let last = -1;
  return (bytes: number) => {
    received += bytes;
    if (!size) return;
    const percent = Math.min(100, Math.floor((received * 100) / size));
    if (percent === last) return;
    last = percent;
    told(percent);
  };
}

/** How often a download waiting for the member to be away looks whether they are. */
const POLL_MS = 30_000;

/**
 * How long the built-in updater has to get an update ready. Squirrel.Windows copies and unpacks the
 * full package, which took some seconds on a CI runner (docs/releasing.md#installing-an-update).
 */
const PREPARE_MS = 5 * 60_000;

/** How long the app gives itself to quit for a restart, which takes a second or two. */
const RESTART_MS = 30_000;

/** `promise`, or a rejection saying `why` once `ms` have passed; it ends the wait, not the work. */
function within<T>(promise: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(why)), ms);
  });
  return Promise.race([promise, waited]).finally(() => clearTimeout(timer));
}

/**
 * A download under way or done, with what it needs to stop and remove it: `Updates/<id>/` belongs
 * to the one download that made it, the feeds its hand-overs gave the built-in updater included,
 * and goes once that download has ended and the core dropped it.
 */
type Job = {
  folder: string;
  abort: AbortController;
  /** The checked files, once there, in the order the platform names them. */
  files?: Checked[];
  version: string;
  ended: boolean;
  /** The core dropped it: its folder goes once it has ended. */
  discarded: boolean;
};

export function createUpdater(options: {
  /** This app's version. */
  version: string;
  /** Why this copy does not update itself, or null when it does: it then never checks or touches `folder`. */
  unsupported: Unsupported | null;
  /** Where the member's choices and unresolved installs are saved. */
  settingsFile: string;
  /** The release list's address: GitHub's (`RELEASES`), or a stand-in's. */
  releases: string;
  /** The keys a release's signed list must carry; release-key.json's unless a stand-in's. */
  keys?: Record<Channel, readonly string[]>;
  /**
   * Where releases are downloaded, each download in a folder of its own. The updater is its one
   * owner (main.ts lets one app run per profile): it empties it at start, keeping the newest
   * checked download, which the next download of its version takes up, and removes a download's
   * folder once it is dropped.
   */
  folder: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Seconds since the member last used the computer. */
  idleSeconds: () => number;
  /** The release files this platform's update installs from, and the feed that offers them. */
  platform: Platform;
  builtIn: BuiltIn;
  onChange: (updates: Updates) => void;
}) {
  let state: State = initial(options.version, options.unsupported);
  const queue: Event[] = [];
  let busy = false;
  let published = "";
  /** The release the last check's list found, whose signed list `fetchList` reads. */
  let found: Release | null = null;
  const jobs = new Map<number, Job>();
  const stored = keptDownload(options.version, remove);
  /** The built-in updater's operation under way, or the last one's end: one at a time. */
  let native: Promise<void> = Promise.resolve();
  const { platform } = options;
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

  function publish(): void {
    const updates = view(state);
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
        void cleanUp()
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
      case "restart":
        restart(effect.job);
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

  // Of an earlier start's downloads, only the one `READY` names stays, if it is newer than this
  // version, for the next download of its version, so a ready update is not downloaded twice; the
  // others go unread, a feed handed to the built-in updater included. What cannot be listed is not
  // removed.
  async function cleanUp(): Promise<void> {
    const ready = readReady(options.folder, platform);
    const readyFolder =
      ready &&
      stored.keep(ready.version, path.join(options.folder, ready.folder))
        ? ready.folder
        : null;
    for (const entry of await readdir(options.folder).catch(() => [])) {
      if ([READY, readyFolder].includes(entry)) continue;
      await remove(path.join(options.folder, entry));
    }
  }

  async function listed(g: number, channel: UpdateChannel): Promise<void> {
    const release = found;
    const files =
      release &&
      (await signedFiles(
        options.fetch,
        release,
        platform.files(release.version),
        channel,
        options.keys,
      ));
    if (state.check?.g === g && !(files && files !== "failed"))
      stored.withdraw(null);
    dispatch({
      type: "list",
      g,
      result: files === "failed" ? "unreadable" : files ? { files } : "refused",
    });
  }

  function download(effect: Extract<Effect, { type: "download" }>): void {
    // A download an earlier start kept is taken up if it is of this version and its SHA-256s are
    // still the signed ones.
    const reused = stored.take(effect.version);
    const job: Job = {
      folder: reused ?? path.join(options.folder, randomUUID()),
      version: effect.version,
      abort: new AbortController(),
      ended: false,
      discarded: false,
    };
    jobs.set(effect.job, job);
    const progress = progressOf(effect.files, (percent) =>
      dispatch({ type: "progress", job: effect.job, percent }),
    );
    void (async (): Promise<Checked[]> => {
      if (reused) {
        const kept = await Promise.all(
          effect.files.map(async (each) => {
            const file = path.join(job.folder, each.name);
            const found = await sumOf(file).catch(() => null);
            return found?.sum === each.sum
              ? { path: file, sum: each.sum, size: found.size }
              : null;
          }),
        );
        if (kept.every((each) => each !== null)) return kept as Checked[];
        await remove(job.folder);
      }
      const files: Checked[] = [];
      for (const each of effect.files) {
        const file = await fetchChecked(
          options.fetch,
          each,
          job.folder,
          job.abort.signal,
          progress,
        );
        files.push({
          path: file,
          sum: each.sum,
          size: (await stat(file)).size,
        });
      }
      return files;
    })()
      .then(
        (files) => {
          job.files = files;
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
    if (job) await remove(job.folder);
  }

  // The version is recorded before the built-in updater sees the update, so one that fails, or
  // that the app never sees running, waits for the member's Try again, after a restart too. Then
  // the built-in updater works on it, one operation at a time: a hand-over that comes while an
  // earlier operation is still under way, as after the app stopped waiting for it, waits for that
  // one to end first, and has nothing left to do when it installed this version. Each operation
  // gets a new feed, `Updates/feed-<id>`, holding copies of the checked files alone, which goes when
  // the operation ends; one a closed app left goes at the next start. The app waits `PREPARE_MS`
  // for it: that ends the wait, not the operation, whose end still tells what it installed.
  function handOver(id: number, saved: Saved): void {
    const job = jobs.get(id);
    const handed = (result: Extract<Event, { type: "handedOver" }>["result"]) =>
      dispatch({ type: "handedOver", job: id, result });
    const files = job?.files;
    if (!job || !files || !writeSaved(options.settingsFile, saved)) {
      handed("unrecorded");
      return;
    }
    const { version } = job;
    const operation = native.then(async () => {
      if (state.installed === version) return;
      const folder = path.join(options.folder, `feed-${randomUUID()}`);
      await mkdir(folder, { recursive: true });
      const feed = await platform.feed(files, folder);
      try {
        await options.builtIn.prepare(feed.url);
      } finally {
        await feed
          .close()
          .catch((error) =>
            console.error("updates: could not remove the feed", error),
          );
      }
      dispatch({ type: "installed", version });
    });
    native = operation.catch(() => {});
    within(operation, PREPARE_MS, "the built-in updater took too long").then(
      () => handed("started"),
      (error: unknown) => {
        console.error(
          "updates: the built-in updater could not get it ready",
          error,
        );
        handed(
          error instanceof Mismatch
            ? "verify"
            : error instanceof CannotUpdate
              ? error.reason
              : "failed",
        );
      },
    );
  }

  // The restart is one of the built-in updater's operations: it waits for the one under way to
  // end, so no other operation's answer reaches it. The app quits for it, so a restart that ends
  // here failed: the built-in updater refused, at once or later, or the app did not quit within
  // `RESTART_MS`, as when something cancelled the quit. The version stays installed.
  function restart(id: number): void {
    const operation = native.then(() => options.builtIn.restart());
    native = operation.catch(() => {});
    operation.catch((error: unknown) => {
      console.error("updates: the built-in updater did not restart", error);
      dispatch({ type: "handedOver", job: id, result: "failed" });
    });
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
    await rm(folder, { recursive: true, force: true }).catch((error) =>
      console.error("updates: could not remove", folder, error),
    );
  }

  return {
    state: () => view(state),
    /**
     * Empties the download folder and checks, then checks again 15 minutes on Latest or 4 hours on
     * Stable after each check, and, while a download waits for the member to be away, looks every
     * half minute.
     */
    start: () => dispatch({ type: "started" }),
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
