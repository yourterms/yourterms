// The app's own updater (docs/releasing.md#the-windows-app), Signal's pattern: it reads the
// release list on GitHub Releases for the member's channel, downloads the installer of a newer
// version whose SHA-256 list a key of that channel signed, checks it against that list, and hands
// it over on the member's click, or by itself once they are away if they turned on automatic
// updates. update-core.ts makes every decision; this file carries them out and turns what comes
// back into the core's events, one at a time. Free of Electron, so it runs under test: main.ts
// passes the fetch, the release list's address, the folders and what installing does.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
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

/** The installer a release carries for this app (docs/releasing.md#the-windows-app). */
export const installerName = (version: string) =>
  `YourTerms-Setup-${version}-x64.exe`;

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
    return signed.get(installerName(release.version)) ?? null;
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
  {
    version,
    url,
    sum,
    size,
  }: { version: string; url: string; sum: string; size: number | null },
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
    const name = installerName(version);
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

// The installer replaces the app's files, so it runs once the app has closed
// (docs/releasing.md#installing-an-update): a hidden PowerShell waits for this process to end and
// runs the installer silently, up to 30 times a second apart while it exits 2 because the app's
// last processes still hold its files. When it succeeds PowerShell opens the new version; when it
// does not, it opens the installer in view, so the member sees why and can finish it. `quit` runs
// only once PowerShell has started; when it cannot start, this rejects or throws and the app stays
// open. The paths reach PowerShell as environment variables, so no path is quoted into the script.
export function runInstaller(
  installer: string,
  quit: () => void,
): Promise<void> {
  const script = [
    "Wait-Process -Id $env:YOURTERMS_PID -ErrorAction SilentlyContinue",
    "for ($i = 0; $i -lt 30; $i++) { $run = Start-Process -FilePath $env:YOURTERMS_INSTALLER -ArgumentList '/S' -Wait -PassThru; if ($run.ExitCode -ne 2) { break }; Start-Sleep -Seconds 1 }",
    "if ($run.ExitCode -eq 0) { Start-Process -FilePath $env:YOURTERMS_APP } else { Start-Process -FilePath $env:YOURTERMS_INSTALLER }",
  ].join("; ");
  const powershell = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      script,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        YOURTERMS_PID: String(process.pid),
        YOURTERMS_INSTALLER: installer,
        YOURTERMS_APP: process.execPath,
      },
    },
  );
  return new Promise((resolve, reject) => {
    powershell.once("error", reject);
    powershell.once("spawn", () => {
      powershell.unref();
      resolve();
      quit();
    });
  });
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
  ended: boolean;
  /** The core dropped it: its folder goes once it has ended. */
  discarded: boolean;
};

export function createUpdater(options: {
  /** This app's version. */
  version: string;
  /** False where the app does not update itself; it then never checks or touches `folder`. */
  supported: boolean;
  /** Where the member's choices and unresolved installs are saved. */
  settingsFile: string;
  /** The release list's address: GitHub's (`RELEASES`), or a stand-in's. */
  releases: string;
  /** The keys a release's signed list must carry; release-key.json's unless a stand-in's. */
  keys?: Record<Channel, readonly string[]>;
  /**
   * Where releases are downloaded, each download in a folder of its own. The updater is its one
   * owner (main.ts lets one app run per profile): it empties it at start, keeping an installer
   * handed over that may still be running and the newest checked download, which the next
   * download of its version takes up, and removes a download's folder once it is dropped.
   */
  folder: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Seconds since the member last used the computer. */
  idleSeconds: () => number;
  /**
   * Starts the checked installer, which takes over once the app has closed, and closes the app;
   * rejects or throws, leaving the app open, when it could not start it.
   */
  install: (installer: string) => Promise<void>;
  onChange: (updates: Updates) => void;
}) {
  let state: State = initial(options.version, options.supported);
  /** Where the installer goes when it is handed over: one file per version, which a new start keeps. */
  const handover = path.join(options.folder, "handover");
  const queue: Event[] = [];
  let busy = false;
  let published = "";
  /** The release the last check's list found, whose signed list `fetchList` reads. */
  let found: Release | null = null;
  const jobs = new Map<number, Job>();
  /**
   * The newest checked installer an earlier start downloaded and did not install, by its folder,
   * which the next download of that version takes up after checking its SHA-256 again.
   */
  let kept: { version: string; folder: string } | null = null;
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
        if (writeSaved(options.settingsFile, effect.saved))
          dispatch({ type: "saved", choices: effect.saved });
        break;
      case "cleanUp":
        void cleanUp(effect.keep).then(() => dispatch({ type: "cleanedUp" }));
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
    }
  }

  async function released(g: number, channel: UpdateChannel): Promise<void> {
    const release = await readReleases(
      options.fetch,
      options.releases,
      channel,
    );
    found = release === "failed" ? null : release;
    const result =
      release === "failed"
        ? "unknown"
        : release && { version: release.version };
    dispatch({ type: "release", g, result });
  }

  // Of an earlier start's downloads, only the newest checked installer newer than this version
  // stays, for the next download of its version, so a ready update is not downloaded twice. An
  // installer it handed over stays while its version is recorded and newer than this one, as
  // PowerShell may still be waiting to run it when the app is opened again. What cannot be listed
  // is not removed.
  async function cleanUp(keep: string[]): Promise<void> {
    const kept = new Set(keep.map(installerName));
    for (const entry of await readdir(options.folder).catch(() => [])) {
      if (entry !== "handover")
        await keepNewest(path.join(options.folder, entry));
    }
    for (const file of await readdir(handover).catch(() => [...kept])) {
      if (!kept.has(file)) await remove(path.join(handover, file));
    }
  }

  /** Keeps `folder` as `kept` if it holds a checked installer newer than both, else removes it. */
  async function keepNewest(folder: string): Promise<void> {
    const name = (await readdir(folder).catch(() => [])).find((each) =>
      /^YourTerms-Setup-.*-x64\.exe$/.test(each),
    );
    const version = name?.slice("YourTerms-Setup-".length, -"-x64.exe".length);
    if (
      version === undefined ||
      !isNewer(version, options.version) ||
      (kept && !isNewer(version, kept.version))
    )
      return remove(folder);
    if (kept) await remove(kept.folder);
    kept = { version, folder };
  }

  async function listed(g: number, channel: UpdateChannel): Promise<void> {
    const release = found;
    const sum =
      release &&
      (await signedInstallerSum(options.fetch, release, channel, options.keys));
    const file = release?.files.get(installerName(release.version));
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
      rmSync(path.join(handover, installerName(effect.version)), {
        force: true,
      });
    } catch (error) {
      console.error("updates: could not remove the earlier installer", error);
    }
    // A download an earlier start kept is taken up if it is of this version and its SHA-256 is
    // still the signed one; any other is of no use now.
    const earlier = kept;
    kept = null;
    const reused = earlier?.version === effect.version ? earlier : null;
    if (earlier && !reused) void remove(earlier.folder);
    const job: Job = {
      folder: reused?.folder ?? path.join(options.folder, randomUUID()),
      abort: new AbortController(),
      ended: false,
      discarded: false,
    };
    jobs.set(effect.job, job);
    const progress = (percent: number) =>
      dispatch({ type: "progress", job: effect.job, percent });
    const file = path.join(job.folder, installerName(effect.version));
    void (async () => {
      if (reused && (await hasSum(file, effect.sum))) return file;
      if (reused) await remove(job.folder);
      return fetchChecked(
        options.fetch,
        effect,
        job.folder,
        job.abort.signal,
        progress,
      );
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
    if (!job) return;
    // At once, before any later attempt can put its own installer there.
    if (job.handed) removeHanded(job.handed);
    await remove(job.folder);
  }

  function removeHanded({ file, ino }: { file: string; ino: number }): void {
    try {
      if (statSync(file).ino === ino) rmSync(file);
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
    let started: Promise<void>;
    try {
      mkdirSync(handover, { recursive: true });
      const file = path.join(handover, path.basename(job.file));
      renameSync(job.file, file);
      job.handed = { file, ino: statSync(file).ino };
      started = options.install(file);
    } catch (error) {
      started = Promise.reject(error);
    }
    started.then(
      () => handed("started"),
      (error: unknown) => {
        console.error("updates: could not start the installer", error);
        handed("failed");
      },
    );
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
  };
}
