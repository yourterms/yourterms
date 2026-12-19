// The app's own updater (docs/releasing.md#the-windows-app), Signal's pattern: it reads the
// release list on GitHub Releases for the member's channel, announces a newer version, and only
// with the member's consent, or by itself if they turned on automatic updates, downloads it, checks
// it against the release's SHA-256 list signed with our release key, and hands the installer over,
// never while an agent is working. Free of Electron, so it runs under test: main.ts passes the
// fetch, the folders and what installing does.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { readSignedSums } from "@yourterms/protocol/release";
import type {
  UpdateChannel,
  UpdateStatus,
  Updates,
} from "../preload/bridge.ts";

/** The public repository's releases, read without a login. */
const RELEASES = "https://api.github.com/repos/yourterms/yourterms/releases";
/** How often the app looks for a new version while it runs, besides at its start. */
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
/**
 * How long the member has been away before an automatic update restarts the app, and how often it
 * looks: Claude's and Grok Bot's 10 minutes without input.
 */
const AWAY_S = 10 * 60;
const AWAY_CHECK_MS = 60_000;

/** A release as the updater uses it: its version and its files' download URLs by name. */
type Release = { version: string; files: Map<string, string> };

/** The installer a release carries for this app (docs/releasing.md#the-windows-app). */
export const installerName = (version: string) =>
  `YourTerms-Setup-${version}-x64.exe`;

/** `[year, month, n]` of a release version `YYYY.M.N`; null for anything else, `0.0.0` included. */
function versionParts(version: string): [number, number, number] | null {
  const match = /^([1-9][0-9]{3})\.([1-9]|1[0-2])\.([1-9][0-9]*)$/.exec(
    version,
  );
  return match && [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `version` is a release's, which a checkout's `0.0.0` is not. */
export const isRelease = (version: string) => versionParts(version) !== null;

/** Whether release version `a` is newer than `b`; any release is newer than a checkout's `0.0.0`. */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [versionParts(a), versionParts(b)];
  if (!x) return false;
  if (!y) return true;
  for (const i of [0, 1, 2] as const) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** A release from GitHub's release JSON, or null for a draft or a tag that is not a version. */
function readRelease(json: unknown): Release | null {
  if (typeof json !== "object" || json === null) return null;
  const { tag_name, draft, assets } = json as Record<string, unknown>;
  if (draft !== false || typeof tag_name !== "string") return null;
  const version = tag_name.replace(/^v/, "");
  if (!versionParts(version) || !Array.isArray(assets)) return null;
  const files = new Map<string, string>();
  for (const asset of assets as unknown[]) {
    const { name, browser_download_url: url } = (asset ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof name === "string" && typeof url === "string")
      files.set(name, url);
  }
  return { version, files };
}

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
  channel: UpdateChannel,
  signal: AbortSignal,
): Promise<Release | null | "failed"> {
  try {
    const url =
      channel === "stable" ? `${RELEASES}/latest` : `${RELEASES}?per_page=30`;
    // A request a sleeping computer cut off would otherwise hold every later check.
    const response = await fetch(url, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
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

type Settings = { channel: UpdateChannel; automatic: boolean };

/** The member's choices, saved in `file`: Stable and asking first until they choose otherwise. */
function readSettings(file: string): Settings {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<Settings>;
    return {
      channel: saved.channel === "latest" ? "latest" : "stable",
      automatic: saved.automatic === true,
    };
  } catch {
    return { channel: "stable", automatic: false }; // none saved yet
  }
}

type FailureReason = "download" | "verify" | "install";

/** Why a download did not end in a checked installer. */
class UpdateFailure extends Error {
  readonly reason: FailureReason;
  constructor(reason: FailureReason) {
    super(reason);
    this.reason = reason;
  }
}

/** Where the download of the release on offer stands. */
type Download =
  | { state: "downloading" }
  | { state: "ready"; installer: string }
  | { state: "installing" }
  | { state: "failed"; reason: FailureReason };

export function createUpdater(options: {
  /** This app's version. */
  version: string;
  /** False where the app does not update itself; it then never checks or touches `folder`. */
  supported: boolean;
  /** Where the member's choices are saved. */
  settingsFile: string;
  /**
   * Where releases are downloaded. The updater is its one owner (main.ts lets one app run per
   * profile): it empties it at start, before each download, and whenever a download fails or its
   * release stops being the one on offer.
   */
  folder: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Seconds since the member last used the computer. */
  idleSeconds: () => number;
  /**
   * Starts the checked installer, which takes over once the app has closed, and closes the app;
   * rejects, leaving the app open, when it could not start it.
   */
  install: (installer: string) => Promise<void>;
  onChange: (updates: Updates) => void;
}) {
  let settings = readSettings(options.settingsFile);
  let checking = false;
  let checkFailed = false;
  /** The newest release on the channel, newer than this app, as the last check that answered found it. */
  let found: Release | null = null;
  let consented = false;
  let download: Download | null = null;
  // Until the window says otherwise, so a version found at start waits for the agents' state.
  let busy = true;
  // A new channel starts a new generation: what is on its way for the old one is aborted, and its
  // answers are dropped.
  let generation = 0;
  let abort = new AbortController();

  // What the window shows is worked out from the facts above each time, never kept beside them.
  function status(): UpdateStatus {
    if (!found)
      return checkFailed
        ? { state: "failed", version: null, reason: "check" }
        : { state: "current" };
    const { version } = found;
    switch (download?.state) {
      case "downloading":
      case "installing":
        return { state: download.state, version };
      case "failed":
        return { state: "failed", version, reason: download.reason };
      case "ready":
        // Automatic updates turned off since it came leave it to the member's consent.
        if (consented || settings.automatic)
          return { state: "waiting", version, whenAway: !consented };
    }
    return { state: "available", version };
  }

  function state(): Updates {
    return {
      version: options.version,
      supported: options.supported,
      channel: settings.channel,
      automatic: settings.automatic,
      checking,
      status: status(),
    };
  }

  const changed = () => options.onChange(state());

  /** Saves the member's choice first, so what the app does is always what it will read next time. */
  function save(next: Settings): boolean {
    try {
      writeFileSync(options.settingsFile, `${JSON.stringify(next)}\n`);
      settings = next;
      return true;
    } catch (error) {
      console.error("updates: could not save the settings", error);
      return false;
    } finally {
      changed();
    }
  }

  // The folder's changes run one after another, so emptying it for a dropped offer never lands
  // in the middle of the next download. A failure is logged and leaves the queue going, so the
  // next download tries again.
  let folderWork = Promise.resolve();
  function clearFolder(): Promise<void> {
    folderWork = folderWork.then(() =>
      rm(options.folder, { recursive: true, force: true }).catch(
        (error: unknown) => console.error("updates: could not clear", error),
      ),
    );
    return folderWork;
  }

  /** Forgets the offer and everything on its way for it. */
  function drop(): void {
    generation += 1;
    abort.abort();
    abort = new AbortController();
    checking = false;
    checkFailed = false;
    found = null;
    consented = false;
    download = null;
    void clearFolder();
  }

  /** A download on its way, ready or installing, which a check leaves alone. */
  const underWay = () => download !== null && download.state !== "failed";

  async function check(): Promise<void> {
    if (!options.supported || checking || underWay()) return;
    const current = generation;
    checking = true;
    changed();
    const release = await readReleases(
      options.fetch,
      settings.channel,
      abort.signal,
    );
    if (current !== generation) return;
    checking = false;
    checkFailed = release === "failed";
    if (release !== "failed") await offer(release);
    changed();
    if (consented || settings.automatic) void fetchOffer();
  }

  /** Puts `release` on offer, or nothing when it is not newer than this app; a new one starts over. */
  async function offer(release: Release | null): Promise<void> {
    const newer =
      release && isNewer(release.version, options.version) ? release : null;
    if (newer?.version === found?.version) return;
    found = newer;
    consented = false;
    download = null;
    await clearFolder();
  }

  /** Downloads and checks the release on offer, unless it is already downloaded or on its way. */
  async function fetchOffer(): Promise<void> {
    const release = found;
    if (!release || underWay()) return;
    const current = generation;
    download = { state: "downloading" };
    changed();
    let next: Download;
    try {
      next = {
        state: "ready",
        installer: await fetchChecked(release, abort.signal),
      };
    } catch (error) {
      console.error(`updates: ${release.version} was not downloaded`, error);
      const reason = error instanceof UpdateFailure ? error.reason : "download";
      next = { state: "failed", reason };
      if (current === generation) await clearFolder();
    }
    if (current !== generation) return;
    download = next;
    changed();
    installWhenIdle();
  }

  /** Downloads the release's installer and returns its path, once it matches the signed list. */
  async function fetchChecked(
    release: Release,
    signal: AbortSignal,
  ): Promise<string> {
    const name = installerName(release.version);
    const get = async (file: string) => {
      const url = release.files.get(file);
      if (!url) throw new UpdateFailure(file === name ? "download" : "verify");
      const response = await options.fetch(url, { signal });
      if (!response.ok || !response.body) throw new UpdateFailure("download");
      return response;
    };
    let expected: string | undefined;
    const [sums, signature] = await Promise.all([
      get("SHA256SUMS").then(
        async (r) => new Uint8Array(await r.arrayBuffer()),
      ),
      get("SHA256SUMS.sig").then((r) => r.text()),
    ]);
    try {
      expected = readSignedSums(sums, signature).get(name);
    } catch (error) {
      console.error("updates: the signed list does not check", error);
    }
    if (!expected) throw new UpdateFailure("verify");

    // Each download starts from an empty folder, so nothing of an earlier one is left over.
    await clearFolder();
    await mkdir(options.folder, { recursive: true });
    const file = path.join(options.folder, name);
    const response = await get(name);
    const hash = createHash("sha256");
    const out = await open(file, "w");
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
        await out.write(chunk);
      }
    } finally {
      await out.close();
    }
    if (hash.digest("hex") !== expected) throw new UpdateFailure("verify");
    return file;
  }

  // The app never restarts while an agent works. With the member's consent it restarts as soon as
  // none does; by itself, with Automatic updates still on, only once they have also been away.
  function installWhenIdle(): void {
    if (download?.state !== "ready" || busy) return;
    const away = settings.automatic && options.idleSeconds() >= AWAY_S;
    if (!consented && !away) return;
    const { installer } = download;
    download = { state: "installing" };
    changed();
    options.install(installer).catch((error: unknown) => {
      console.error("updates: could not start the installer", error);
      download = { state: "failed", reason: "install" };
      changed();
    });
  }

  return {
    state,
    /** Empties the download folder, checks, then checks every few hours; resolves after the first check. */
    start(): Promise<void> {
      if (!options.supported) return Promise.resolve();
      setInterval(() => void check(), CHECK_EVERY_MS);
      setInterval(installWhenIdle, AWAY_CHECK_MS);
      return clearFolder().then(check);
    },
    check: () => void check(),
    /** A new channel drops the old one's offer, download included, and checks the new one. */
    setChannel(channel: UpdateChannel): void {
      if (channel === settings.channel || download?.state === "installing") {
        changed();
        return;
      }
      if (!save({ ...settings, channel })) return;
      drop();
      void check();
    },
    setAutomatic(automatic: boolean): void {
      if (!save({ ...settings, automatic })) return;
      if (automatic) void fetchOffer();
      installWhenIdle();
    },
    install(): void {
      consented = true;
      changed();
      void fetchOffer();
      installWhenIdle();
    },
    setBusy(next: boolean): void {
      busy = next;
      installWhenIdle();
    },
  };
}
