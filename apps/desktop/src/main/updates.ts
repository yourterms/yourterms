// The app's own updater (docs/releasing.md#the-windows-app), Signal's pattern: it reads the
// release list on GitHub Releases for the member's channel, announces a newer version, and only
// with the member's consent, or by itself if they turned on automatic updates, downloads it, checks
// it against the release's SHA-256 list signed with our release key, and hands the installer over,
// never while an agent is working. Free of Electron, so it runs under test: main.ts passes the
// fetch, the folders and what installing does.
import { createHash } from "node:crypto";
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

/** Why a download did not end in a checked installer. */
class UpdateFailure extends Error {
  readonly reason: "download" | "verify";
  constructor(reason: "download" | "verify") {
    super(reason);
    this.reason = reason;
  }
}

export function createUpdater(options: {
  /** This app's version. */
  version: string;
  /** False where the app does not update itself; it then never checks. */
  supported: boolean;
  /** Where the member's choices are saved. */
  settingsFile: string;
  /** Where releases are downloaded; emptied as the updater starts. */
  folder: string;
  /** The release key's public half, which signs each release's SHA-256 list. */
  publicKey: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Seconds since the member last used the computer. */
  idleSeconds: () => number;
  /** Runs the checked installer and closes the app. */
  install: (installer: string) => void;
  onChange: (updates: Updates) => void;
}) {
  let settings = readSettings(options.settingsFile);
  let status: UpdateStatus = { state: "current" };
  let checking = false;
  /** The release found, while it is the one on offer. */
  let found: Release | null = null;
  let consented = false;
  let installer: string | null = null;
  // Until the window says otherwise, so a version found at start waits for the agents' state.
  let busy = true;
  const cleared = rm(options.folder, { recursive: true, force: true });

  function state(): Updates {
    return {
      version: options.version,
      supported: options.supported,
      channel: settings.channel,
      automatic: settings.automatic,
      checking,
      status,
    };
  }

  function set(next: UpdateStatus): void {
    status = next;
    options.onChange(state());
  }

  function save(next: Settings): void {
    settings = next;
    writeFileSync(options.settingsFile, `${JSON.stringify(settings)}\n`);
    options.onChange(state());
  }

  /** Whether the updater has a version on its way in, which a check must leave alone. */
  const underWay = () =>
    status.state === "downloading" ||
    status.state === "waiting" ||
    status.state === "installing";

  async function check(): Promise<void> {
    if (!options.supported || checking || underWay()) return;
    checking = true;
    options.onChange(state());
    const channel = settings.channel;
    const release = await readReleases(options.fetch, channel);
    checking = false;
    // The channel changed, or a download started, while the list was on its way.
    if (channel !== settings.channel || underWay())
      return options.onChange(state());
    if (release === "failed") return checkFailed();
    offer(
      release && isNewer(release.version, options.version) ? release : null,
    );
  }

  /** A version already on offer stays on offer when a later check fails. */
  function checkFailed(): void {
    if (status.state === "available") options.onChange(state());
    else set({ state: "failed", version: null, reason: "check" });
  }

  /** Offers `release`, or nothing when null; consented to or automatic, it downloads at once. */
  function offer(release: Release | null): void {
    if (!release) {
      found = null;
      set({ state: "current" });
      return;
    }
    if (found?.version !== release.version) consented = false;
    found = release;
    set({ state: "available", version: release.version });
    if (consented || settings.automatic) void download();
  }

  async function download(): Promise<void> {
    const release = found;
    if (!release || underWay()) return;
    set({ state: "downloading", version: release.version });
    try {
      installer = await fetchChecked(release);
    } catch (error) {
      console.error(`updates: ${release.version} was not installed`, error);
      const reason = error instanceof UpdateFailure ? error.reason : "download";
      return set({ state: "failed", version: release.version, reason });
    }
    set({
      state: "waiting",
      version: release.version,
      whenAway: !consented,
    });
    if (!consented) setInterval(installWhenIdle, AWAY_CHECK_MS);
    installWhenIdle();
  }

  /** Downloads the release's installer and returns its path, once it matches the signed list. */
  async function fetchChecked(release: Release): Promise<string> {
    const name = installerName(release.version);
    const get = async (file: string) => {
      const url = release.files.get(file);
      if (!url) throw new UpdateFailure(file === name ? "download" : "verify");
      const response = await options.fetch(url);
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
      expected = readSignedSums(sums, signature, options.publicKey).get(name);
    } catch (error) {
      console.error("updates: the signed list does not check", error);
    }
    if (!expected) throw new UpdateFailure("verify");

    await cleared;
    await mkdir(options.folder, { recursive: true });
    const file = path.join(options.folder, name);
    const partial = `${file}.part`;
    const response = await get(name);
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
    if (hash.digest("hex") !== expected) {
      await rm(partial, { force: true });
      throw new UpdateFailure("verify");
    }
    await rename(partial, file);
    return file;
  }

  // The app never restarts while an agent works. With the member's consent it restarts as soon as
  // none does; by itself, with Automatic updates still on, only once they have also been away.
  function installWhenIdle(): void {
    if (status.state !== "waiting" || busy || !installer) return;
    const away = settings.automatic && options.idleSeconds() >= AWAY_S;
    if (!consented && !away) return;
    set({ state: "installing", version: status.version });
    options.install(installer);
  }

  return {
    state,
    /** Checks at once, then every few hours. */
    start(): void {
      if (!options.supported) return;
      void check();
      setInterval(() => void check(), CHECK_EVERY_MS);
    },
    check: () => void check(),
    setChannel(channel: UpdateChannel): void {
      if (channel === settings.channel) return;
      save({ ...settings, channel });
      void check();
    },
    setAutomatic(automatic: boolean): void {
      save({ ...settings, automatic });
      if (automatic && status.state === "available") void download();
    },
    install(): void {
      consented = true;
      if (status.state === "waiting") {
        set({ ...status, whenAway: false });
        installWhenIdle();
      } else if (status.state === "available" || status.state === "failed")
        void download();
    },
    setBusy(next: boolean): void {
      busy = next;
      installWhenIdle();
    },
  };
}
