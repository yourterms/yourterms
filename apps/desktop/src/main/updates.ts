// The app's own updater (docs/releasing.md#the-windows-app), Signal's pattern: it reads the
// release list on GitHub Releases for the member's channel, announces a newer version whose SHA-256
// list a key of that channel signed, and only with the member's consent, or by itself if they
// turned on automatic updates, downloads its installer, checks it against that list, and hands it
// over, never while an agent is working. Free of Electron, so it runs under test: main.ts passes the
// fetch, the folders and what installing does.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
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
/** How long the member has been away before an automatic update restarts the app: Claude's and
 * Grok Bot's 10 minutes without input. */
const AWAY_S = 10 * 60;
/**
 * How often a waiting download tries to install: the member may have gone away or the host's work
 * ended. Each try that may install asks the host once.
 */
const TRY_INSTALL_MS = 30_000;

/** A release as the updater uses it: its version, its notes and its files' download URLs by name. */
type Release = { version: string; notes: string; files: Map<string, string> };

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
  const { tag_name, draft, assets, body } = json as Record<string, unknown>;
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
  return { version, notes: typeof body === "string" ? body : "", files };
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
): Promise<Release | null | "failed"> {
  try {
    const url =
      channel === "stable" ? `${RELEASES}/latest` : `${RELEASES}?per_page=30`;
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
): Promise<string | null | "failed"> {
  const get = async (file: string) => {
    const url = release.files.get(file);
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
    const signed = readSignedSums(channel, sums, {
      notes: release.notes,
      signature,
    });
    return signed.get(installerName(release.version)) ?? null;
  } catch (error) {
    console.error(
      `updates: ${release.version} is refused on ${channel}`,
      error,
    );
    return null;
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

/** Where an offer's download stands. */
type Download =
  | { state: "downloading" }
  | { state: "ready"; installer: string }
  | { state: "installing" }
  | { state: "failed"; reason: FailureReason };

/**
 * A release on offer, with everything that belongs to it alone: the member's consent, which is for
 * this version, its download, what aborts that download, and its own folder. A newer release or
 * another channel replaces the whole offer, so nothing of it can reach the next one.
 */
type Offer = {
  release: Release;
  /** The installer's SHA-256 from the release's signed list, as checked for the channel. */
  sum: string;
  consented: boolean;
  download: Download | null;
  abort: AbortController;
  folder: string;
};

export function createUpdater(options: {
  /** This app's version. */
  version: string;
  /** False where the app does not update itself; it then never checks or touches `folder`. */
  supported: boolean;
  /** Where the member's choices are saved. */
  settingsFile: string;
  /**
   * Where releases are downloaded, each offer in a folder of its own. The updater is its one owner
   * (main.ts lets one app run per profile): it empties it at start and removes an offer's folder
   * when its download fails or the offer is replaced.
   */
  folder: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Seconds since the member last used the computer. */
  idleSeconds: () => number;
  /**
   * The agent host's answer, asked as the app would restart: whether it runs work now, or null
   * when it gives none.
   */
  hostWorking: () => Promise<boolean | null>;
  /**
   * Starts the checked installer, which takes over once the app has closed, and closes the app;
   * rejects, leaving the app open, when it could not start it.
   */
  install: (installer: string) => Promise<void>;
  onChange: (updates: Updates) => void;
}) {
  let settings = readSettings(options.settingsFile);
  let offer: Offer | null = null;
  let checkFailed = false;
  /** The version Try again consented to, until the check it started has offered it again. */
  let retry: string | null = null;
  /** The number of the newest check; only its answer applies. */
  let checks = 0;
  let checking = false;
  /** A question to the host is on its way. */
  let asking = false;

  // What the window shows is worked out from the offer and the settings each time.
  function status(): UpdateStatus {
    if (!offer)
      return checkFailed
        ? { state: "failed", version: null, reason: "check" }
        : { state: "current" };
    const { version } = offer.release;
    const download = offer.download;
    switch (download?.state) {
      case "downloading":
      case "installing":
        return { state: download.state, version };
      case "failed":
        return { state: "failed", version, reason: download.reason };
      case "ready":
        // Automatic updates turned off since it came leave it to the member's consent.
        if (offer.consented || settings.automatic)
          return { state: "waiting", version, whenAway: !offer.consented };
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

  async function remove(folder: string): Promise<void> {
    await rm(folder, { recursive: true, force: true }).catch((error) =>
      console.error("updates: could not remove", folder, error),
    );
  }

  /** Puts `release` on offer in place of the current offer, or nothing when null. */
  function replaceOffer(
    verified: { release: Release; sum: string } | null,
  ): void {
    if (offer) {
      offer.abort.abort();
      void remove(offer.folder);
    }
    offer = verified && {
      ...verified,
      consented: false,
      download: null,
      abort: new AbortController(),
      folder: path.join(options.folder, randomUUID()),
    };
  }

  const installing = () => offer?.download?.state === "installing";

  // Each check works the offer out again (docs/releasing.md#the-signed-list). A list GitHub did not
  // give changes nothing, since nothing was learned. The release it gives is checked again, the same
  // version included: a newer version withdraws the offer at once, before its own files are read,
  // and one whose signed list is refused or cannot be read leaves nothing on offer, with no older
  // release in its place. Once the installer is handed over, nothing a check finds changes anything.
  async function check(): Promise<void> {
    if (!options.supported || installing()) return;
    const mine = ++checks;
    checking = true;
    changed();
    const channel = settings.channel;
    const release = await readReleases(options.fetch, channel);
    if (mine !== checks) return;
    if (release === "failed" || installing())
      return settle(release === "failed");
    await verifyFound(mine, channel, newerThanApp(release));
  }

  const newerThanApp = (release: Release | null) =>
    release && isNewer(release.version, options.version) ? release : null;

  /** Checks the signed list of `newer`, the release the check found, and offers what passes. */
  async function verifyFound(
    mine: number,
    channel: UpdateChannel,
    newer: Release | null,
  ): Promise<void> {
    if (newer?.version !== offer?.release.version) replaceOffer(null);
    const sum =
      newer && (await signedInstallerSum(options.fetch, newer, channel));
    if (mine !== checks) return;
    if (installing()) return settle(false);
    offerChecked(newer, sum);
  }

  function settle(failed: boolean): void {
    checking = false;
    checkFailed = failed;
    changed();
  }

  /** Puts on offer what the check verified, or nothing, and goes on as the member chose. */
  function offerChecked(
    newer: Release | null,
    sum: string | null | "failed",
  ): void {
    if (!newer || sum === null || sum === "failed") replaceOffer(null);
    else if (offer?.sum !== sum) replaceOffer({ release: newer, sum });
    // Try again's consent, given before this check, holds only for the version it still offers.
    if (offer && offer.release.version === retry) offer.consented = true;
    retry = null;
    settle(sum === "failed");
    if (offer && (offer.consented || settings.automatic))
      void fetchOffer(offer);
  }

  /** Downloads and checks `target`'s release, unless it is downloaded, on its way or replaced. */
  async function fetchOffer(target: Offer): Promise<void> {
    if (target !== offer) return;
    if (target.download !== null && target.download.state !== "failed") return;
    target.download = { state: "downloading" };
    changed();
    let download: Download;
    try {
      const installer = await fetchChecked(target);
      download = { state: "ready", installer };
    } catch (error) {
      console.error(
        `updates: ${target.release.version} was not downloaded`,
        error,
      );
      const reason = error instanceof UpdateFailure ? error.reason : "download";
      download = { state: "failed", reason };
      await remove(target.folder);
    }
    // A replaced offer's download goes, whatever it came to.
    if (target !== offer) return remove(target.folder);
    target.download = download;
    changed();
    void tryInstall();
  }

  /**
   * Downloads the offer's installer into its folder and returns its path. It is written under a
   * temporary name and takes the installer's name only once its SHA-256 matches the signed list,
   * so no file under that name was ever refused.
   */
  async function fetchChecked({
    release,
    sum,
    abort,
    folder,
  }: Offer): Promise<string> {
    const name = installerName(release.version);
    const url = release.files.get(name);
    if (!url) throw new UpdateFailure("download");
    const response = await options.fetch(url, { signal: abort.signal });
    if (!response.ok || !response.body) throw new UpdateFailure("download");

    await mkdir(folder, { recursive: true });
    const partial = path.join(folder, `${name}.part`);
    const hash = createHash("sha256");
    const out = await open(partial, "w");
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
        await out.write(chunk);
      }
    } finally {
      await out.close();
    }
    if (hash.digest("hex") !== sum) throw new UpdateFailure("verify");
    const file = path.join(folder, name);
    await rename(partial, file);
    return file;
  }

  /** Whether the offer may restart the app as far as the member is concerned. */
  const allowed = (target: Offer) =>
    target.consented || (settings.automatic && options.idleSeconds() >= AWAY_S);

  // The app never restarts while an agent works. With the member's consent it restarts as soon as
  // the host says none does; by itself, with Automatic updates still on, only once they have also
  // been away. The host is asked at that moment, and no answer counts as work.
  async function tryInstall(): Promise<void> {
    const target = offer;
    const download = target?.download;
    if (!target || download?.state !== "ready" || asking || !allowed(target))
      return;
    asking = true;
    const working = await options.hostWorking();
    asking = false;
    if (working !== false || target !== offer || target.download !== download)
      return;
    if (!allowed(target)) return;
    target.download = { state: "installing" };
    changed();
    options.install(download.installer).catch((error: unknown) => {
      console.error("updates: could not start the installer", error);
      target.download = { state: "failed", reason: "install" };
      changed();
    });
  }

  return {
    state,
    /**
     * Empties the download folder and checks, then checks every few hours and, while a download
     * waits, tries to install it every half minute; resolves after the first check.
     */
    start(): Promise<void> {
      if (!options.supported) return Promise.resolve();
      setInterval(() => void check(), CHECK_EVERY_MS);
      setInterval(() => void tryInstall(), TRY_INSTALL_MS);
      return remove(options.folder).then(check);
    },
    check: () => void check(),
    /** A new channel drops the old one's offer, download included, and checks the new one. */
    setChannel(channel: UpdateChannel): void {
      if (
        channel === settings.channel ||
        offer?.download?.state === "installing"
      ) {
        changed();
        return;
      }
      if (!save({ ...settings, channel })) return;
      replaceOffer(null);
      checkFailed = false;
      void check();
    },
    setAutomatic(automatic: boolean): void {
      if (!save({ ...settings, automatic })) return;
      if (automatic && offer) void fetchOffer(offer);
      void tryInstall();
    },
    /** The member's consent to `version`, the one they saw on offer; any other is ignored. */
    install(version: string): void {
      if (!offer || offer.release.version !== version) {
        changed();
        return;
      }
      // After a failed download, Try again checks the release again first.
      if (offer.download?.state === "failed") {
        retry = version;
        void check();
        return;
      }
      offer.consented = true;
      changed();
      void fetchOffer(offer);
      void tryInstall();
    },
  };
}
